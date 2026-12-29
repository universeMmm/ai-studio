/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { DisposableStore } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { autorun } from '../../../../base/common/observable.js';
import type { NativeHistoryTurn } from '../../../../platform/ai/common/conversationMemory.js';
import { ruleIntent } from '../../../../platform/ai/common/ruleRequest.js';
import { historySnapshot, historyTextBytes, historyVersion } from '../../../../platform/ai/common/historyInput.js';
import type { InputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { historyInputBinding } from '../../../../platform/ai/common/startReview.js';
import type { IChatProgressResponseContent, IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import type { IChatAgentHistoryEntry, IChatAgentResult } from '../../chat/common/participants/chatAgents.js';
import { getPromptText } from '../../chat/common/requestParser/chatParserTypes.js';

export function includedInHistory(result: IChatAgentResult | undefined, message: string): boolean {
	// A declined, superseded, or deleted rule must never return in ordinary history.
	return result?.metadata?.studioRuleChange !== true && !ruleIntent(message)
		&& result?.errorDetails?.code !== 'studio.notSent' && !result?.errorDetails?.restoreInput;
}

/** Keep the same markdown boundaries on dispatch and on review. */
export function historyAnswer(parts: IChatAgentHistoryEntry['response'] | readonly IChatProgressResponseContent[]): string {
	return parts.map(part => part.kind === 'markdownContent' ? part.content.value : '').filter(Boolean).join('\n');
}

type Binding = NonNullable<ReturnType<typeof historyInputBinding>>;
export interface HistoryCheck {
	readonly state: 'same' | 'different' | 'unavailable';
	current(): boolean;
}

function snapshot(request: IChatRequestModel, binding: Binding) {
	const model = request.session;
	if (!LocalChatSessionUri.isLocalSession(model.sessionResource)) { return; }
	const all = model.getRequests();
	const end = all.indexOf(request);
	if (end < binding.turns) { return; }
	const turns: NativeHistoryTurn[] = [];
	for (let i = 0; i < end; i++) {
		const prior = all[i];
		const reply = prior.response;
		if (!reply || !includedInHistory(reply.result, prior.message.text)) { continue; }
		if (turns.length >= binding.turns || prior.id === request.id || prior.session !== model || reply.requestId !== prior.id
			|| reply.session !== model || !reply.isComplete || reply.result?.errorDetails?.responseIsFiltered
			|| prior.shouldBeRemovedOnSend || reply.shouldBeRemovedOnSend || prior.shouldBeBlocked.get() || reply.shouldBeBlocked.get()
			|| (reply.agent && reply.agent.id !== 'ai-studio.chat') || prior.message.parts.some(part => typeof part.promptText !== 'string')
			|| prior.message.parts.map(part => part.text).join('') !== prior.message.text) { return; }
		turns.push({ requestId: prior.id, userMessage: getPromptText(prior.message).message, assistantMessage: historyAnswer(reply.response.value) });
	}
	return turns.length === binding.turns ? historySnapshot(turns) : undefined;
}

/** Earlier responses can change without an event on the last request. */
export function watchHistoryInput(request: IChatRequestModel, lifetime: DisposableStore, invalidate: () => void): void {
	const all = request.session.getRequests();
	const earlier = all.slice(0, Math.max(0, all.indexOf(request)));
	for (const item of earlier) {
		if (item.response) { lifetime.add(item.response.onDidChange(invalidate)); }
	}
	let initial = true;
	lifetime.add(autorun(reader => {
		for (const item of earlier) {
			item.shouldBeBlocked.read(reader);
			item.response?.shouldBeBlocked.read(reader);
		}
		if (!initial) { invalidate(); }
		initial = false;
	}));
}

/** No archive loads. Read only the active model and invalidate the result
 * if it changes while hashing, reading Git or displaying the review. */
export async function checkHistoryInput(request: IChatRequestModel, record: InputRecord | undefined): Promise<HistoryCheck | undefined> {
	const binding = historyInputBinding(record);
	if (!binding) { return; }
	try {
		const original = snapshot(request, binding);
		const current = () => {
			try {
				return request.response?.result?.metadata?.studioInput === record && equals(binding, historyInputBinding(record))
					&& equals(original?.entries, snapshot(request, binding)?.entries);
			} catch { return false; }
		};
		if (!original) { return { state: 'unavailable', current }; }
		const version = await historyVersion(original, binding.question);
		const bytes = historyTextBytes(original);
		return { state: version !== binding.version ? 'different' : binding.bytes === bytes ? 'same' : 'unavailable', current };
	} catch { return { state: 'unavailable', current: () => false }; }
}
