/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { MarkdownString, MarkdownStringTextNewlineStyle } from '../../../../../base/common/htmlContent.js';
import { URI } from '../../../../../base/common/uri.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { ChatAgentLocation } from '../constants.js';
import type { IChatModel, ISerializableChatData } from './chatModel.js';
import { LocalChatSessionUri } from './chatUri.js';
import { studioHistoryProvider } from './studioHistoryProvider.js';
import { ruleIntent } from '../../../../../platform/ai/common/ruleRequest.js';

export const studioBranchStorageKey = 'aiStudio.localBranches.v1';

/** Workspace-local navigation hints only. No titles, directories, prompts, or grants. */
export interface StudioBranch {
	readonly child: string;
	readonly parent: string;
	readonly requestId: string;
	readonly turn: number;
}

export function readStudioBranches(value: string | undefined): Map<string, StudioBranch> {
	const links = new Map<string, StudioBranch>();
	if (!value) { return links; }
	let parsed: unknown;
	try { parsed = JSON.parse(value); } catch { return links; }
	if (!Array.isArray(parsed)) { return links; }
	for (const row of parsed) {
		if (!row || typeof row !== 'object') { continue; }
		const { child, parent, requestId, turn } = row;
		if (typeof child !== 'string' || typeof parent !== 'string' || child === parent || typeof requestId !== 'string'
			|| !requestId || !Number.isSafeInteger(turn) || turn < 1) { continue; }
		try {
			if (LocalChatSessionUri.isLocalSession(URI.parse(child)) && LocalChatSessionUri.isLocalSession(URI.parse(parent))) {
				links.set(child, { child, parent, requestId, turn });
			}
		} catch { /* Ignore malformed records, never resolve stored URIs. */ }
	}
	return links;
}

/** Most recently active family first, with parents preceding their descendants.
 * Keep a single level of visual indentation even for a fork of a fork. */
export function studioHistoryRows<T extends { sessionResource: URI; title: string }>(recentFirst: readonly T[], links: ReadonlyMap<string, StudioBranch>, filter: string) {
	const byKey = new Map(recentFirst.map(item => [item.sessionResource.toString(), item]));
	const visited = new Set<string>();
	const roots: T[] = [];
	const children = new Map<string, T[]>();
	for (const match of recentFirst) {
		if (filter && !match.title.toLocaleLowerCase().includes(filter)) { continue; }
		const chain: T[] = [];
		let current: T | undefined = match;
		while (current) {
			const key: string = current.sessionResource.toString();
			if (visited.has(key)) { break; }
			visited.add(key);
			chain.push(current);
			const parent: string | undefined = links.get(key)?.parent;
			current = parent ? byKey.get(parent) : undefined;
		}
		for (const item of chain.reverse()) {
			const key = item.sessionResource.toString();
			const branch = links.get(key);
			// Only link to an already placed parent. Broken cycles start a new tree.
			const siblings = branch && children.get(branch.parent);
			(siblings ?? roots).push(item);
			children.set(key, []);
		}
	}
	// Keep each subtree contiguous, even if another conversation was active
	// between two siblings. Avoid recursion for deeply nested local histories.
	const rows: { item: T; branch?: StudioBranch; parent?: T }[] = [];
	const stack = roots.reverse();
	while (stack.length) {
		const item = stack.pop()!;
		const key = item.sessionResource.toString();
		const branch = links.get(key);
		rows.push({ item, branch, parent: branch ? byKey.get(branch.parent) : undefined });
		const nested = children.get(key)!;
		for (let i = nested.length - 1; i >= 0; i--) { stack.push(nested[i]); }
	}
	return rows;
}

export function isStudioConversation(model: IChatModel, links: ReadonlyMap<string, StudioBranch>): boolean {
	if (!LocalChatSessionUri.isLocalSession(model.sessionResource) || model.initialLocation !== ChatAgentLocation.Chat) { return false; }
	const agents = model.getRequests().flatMap(item => item.response?.agent?.id ? [item.response.agent.id] : []);
	return (agents.length > 0 || links.has(model.sessionResource.toString())) && agents.every(id => id === 'ai-studio.chat');
}

export interface StudioForkTurn {
	readonly id: string;
	readonly turn: number;
	readonly question: string;
	readonly answer: string;
	readonly cancelled: boolean;
	readonly provider?: string;
}

export function studioForkTurns(model: Pick<IChatModel, 'getRequests'>): StudioForkTurn[] {
	const turns: StudioForkTurn[] = [];
	for (const [index, request] of model.getRequests().entries()) {
		const response = request.response;
		if (request.shouldBeRemovedOnSend || request.shouldBeBlocked.get() || !response?.isComplete
			|| response.shouldBeRemovedOnSend || response.shouldBeBlocked.get()) { break; }
		const error = response.result?.errorDetails;
		if (request.isSystemInitiated || request.confirmation || error?.responseIsFiltered || error?.code === 'studio.notSent' || error?.restoreInput) { continue; }
		if (response.result?.metadata?.studioRuleChange === true || ruleIntent(request.message.text)) { continue; }
		// Only the displayed answer is inherited. In particular, never copy a tool
		// invocation, checkpoint, pending confirmation, model reasoning or input log.
		const answer = response.response.value.map(part => part.kind === 'markdownContent' ? part.content.value : '').join('');
		const provider = studioHistoryProvider(response.result?.metadata, request.session.sessionResource.toString(), request.id);
		turns.push({ id: request.id, turn: index + 1, question: request.message.text, answer, cancelled: response.isCanceled, provider });
	}
	return turns;
}

export function createStudioBranch(turns: readonly StudioForkTurn[], requestId: string, title: string, plainText: (markdown: MarkdownString) => string): ISerializableChatData | undefined {
	const end = turns.findIndex(turn => turn.id === requestId);
	if (end < 0) { return undefined; }
	const now = Date.now();
	return {
		version: 3, sessionId: generateUuid(), creationDate: now, customTitle: title,
		initialLocation: ChatAgentLocation.Chat, responderUsername: 'AI Studio',
		requests: turns.slice(0, end + 1).map(turn => {
			// Do not import the parent's draft, queued inputs, attachments or its
			// actionable Markdown. Use text parts and fresh local message identities.
			const answer = turn.answer.replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
			// The workbench Markdown-to-text renderer clips at 100,000 characters.
			const text = answer.length > 100_000 ? answer : plainText(new MarkdownString(answer));
			return {
				requestId: generateUuid(), responseId: generateUuid(), timestamp: now, isCanceled: turn.cancelled,
				message: turn.question, variableData: { variables: [] },
				response: [new MarkdownString().appendText(text, MarkdownStringTextNewlineStyle.Break)],
				// The new identities invalidate the parent's input record. Keep only
				// its provider so that continuing the branch still checks for a switch.
				...(turn.provider && { result: { metadata: { studioHistoryProvider: turn.provider } } }),
			};
		}),
	};
}
