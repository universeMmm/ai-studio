/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import type { Event } from '../../../../../base/common/event.js';
import { hashAsync } from '../../../../../base/common/hash.js';
import type { IMarkdownString } from '../../../../../base/common/htmlContent.js';
import { CodePointIterator, isHighSurrogate } from '../../../../../base/common/strings.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize } from '../../../../../nls.js';
import { rememberSessionPath, SessionBatchError, sessionBatchLimits, type SessionAnchor, type SessionMessage, type SessionSelection, type SessionSnapshot } from '../../../../../platform/ai/common/sessionBatch.js';
import type { IChatService } from '../chatService/chatService.js';
import { ChatAgentLocation } from '../constants.js';
import type { IChatRequestModel } from '../model/chatModel.js';
import { LocalChatSessionUri } from '../model/chatUri.js';
import { type IChatRequestSessionReferenceVariableEntry, OmittedState } from './chatVariableEntries.js';

export const MAX_STUDIO_ATTACHMENT_BYTES = 24 * 1024;
export const MAX_STUDIO_SESSION_CHARS = sessionBatchLimits.maxText;

type Excerpt = NonNullable<IChatRequestSessionReferenceVariableEntry['excerpt']>;

export interface IStudioSessionSource {
	readonly current: URI;
	readonly chat: Pick<IChatService, 'getLocalSessionHistory' | 'acquireOrLoadSession' | 'isLocalSessionDeleted' | 'studioPeers'>;
	readonly plainText: (markdown: IMarkdownString) => string;
}

export interface IStudioSessionMessage {
	readonly requestId: string;
	readonly role: Excerpt['role'];
	readonly turn: number;
	readonly timestamp: number;
	readonly text: string;
}

export interface StudioPeerSessions {
	readonly onDidInvalidate: Event<readonly URI[]>;
	workspaces(): Promise<readonly { id: string; name: string }[]>;
	list(workspace: string): Promise<readonly { sessionResource: URI; title: string; lastMessageDate: number }[]>;
	read(resource: URI, token: CancellationToken): Promise<readonly PeerMessage[] | undefined>;
	allow(resource: URI, id: string): void;
	includes(resource: URI, id: string): boolean;
	isDeleted(resource: URI): boolean;
	isUnavailable(resource: URI): boolean;
	/** Local, display-only hints for nested reads. Neither method grants access. */
	sourceDigest(resource: URI): string | undefined;
	hasDeletedSource(digests: readonly string[]): boolean;
}

export function peerSession(workspace: string, session: string): URI | undefined {
	if (!/^[a-f0-9]{32}$/.test(workspace) || !/^[a-zA-Z0-9_-]{1,256}$/.test(session)) { return undefined; }
	return URI.from({ scheme: 'ai-studio-session', authority: workspace, path: '/' + session });
}

export function isPeerSession(resource: URI): boolean {
	return URI.isUri(resource) && resource.scheme === 'ai-studio-session' && !resource.query && !resource.fragment
		&& resource.path.startsWith('/') && !!peerSession(resource.authority, resource.path.slice(1));
}

function permitted(source: IStudioSessionSource, pointer: Pointer): boolean {
	return localResource(pointer.value) || !!source.chat.studioPeers?.includes(pointer.value, pointer.id);
}

export function sessionWorkspaceName(entry: IChatRequestSessionReferenceVariableEntry): string | undefined {
	if (!isPeerSession(entry.value)) { return undefined; }
	const name = entry.studioWorkspaceName;
	return typeof name === 'string' && name.length > 0 && name.length <= 80 && !/[\\/\p{Cc}\p{Bidi_Control}]/u.test(name)
		? name : localize('studio.excerpt.peer', '其他工作区');
}

/** Keep a prepared excerpt valid through discovery and subsequent tool requests.
 * Ordinary model disposal fires the same event, so require a positive deletion record. */
export function watchSessionExcerpt(chat: Pick<IChatService, 'isLocalSessionDeleted' | 'onDidDisposeSession'>, resource: URI, revoke: () => void) {
	let active = true;
	const check = () => {
		if (active && chat.isLocalSessionDeleted?.(resource)) {
			active = false;
			revoke();
		}
	};
	const listener = chat.onDidDisposeSession(event => {
		if (event.sessionResources.some(item => item.toString() === resource.toString())) { check(); }
	});
	check();
	return listener;
}

function localResource(resource: URI): boolean {
	try {
		return URI.isUri(resource) && !resource.query && !resource.fragment && LocalChatSessionUri.isLocalSession(resource);
	} catch { return false; }
}

export async function listExcerptSessions(source: IStudioSessionSource) {
	return (await source.chat.getLocalSessionHistory())
		.filter(item => localResource(item.sessionResource) && item.sessionResource.toString() !== source.current.toString()
			&& !source.chat.isLocalSessionDeleted?.(item.sessionResource))
		.sort((a, b) => b.lastMessageDate - a.lastMessageDate);
}

function visibleAnswer(source: IStudioSessionSource, markdown: string): string {
	// renderAsPlaintext silently clips beyond 100,000 UTF-16 units. Only split
	// plain prose: a Markdown link, HTML block, emphasis or fence can span cuts.
	if (markdown.length <= 100_000) { return source.plainText({ value: markdown }).replace(/\r\n?/g, '\n'); }
	if (markdown.length > MAX_STUDIO_SESSION_CHARS || /[[\]<>\\\x60*~|#&]|(?:^|\s)_(?=\S)|^[ \t]*(?:[-+]\s|[-=]{3,}|\d+[.)]\s)/mu.test(markdown)) {
		throw new SessionBatchError('size');
	}
	const normalized = markdown.replace(/\r\n?/g, '\n');
	for (let start = 0; start < normalized.length;) {
		let end = Math.min(start + 100_000, normalized.length);
		if (isHighSurrogate(normalized.charCodeAt(end - 1))) { end--; }
		if (start >= end) { throw new SessionBatchError('size'); }
		const value = normalized.slice(start, end);
		// Fail closed if the renderer found any additional markup. Preserve
		// whitespace at internal boundaries instead of trimming each piece.
		if (source.plainText({ value }).trim() !== value.trim()) { throw new SessionBatchError('size'); }
		start = end;
	}
	return normalized.trim();
}

/** Share the visibility filter between the picker and every level of a batch read. */
function visitMessages(source: IStudioSessionSource, requests: readonly IChatRequestModel[], selected: Excerpt | undefined,
	visit: (message: IStudioSessionMessage, request: IChatRequestModel, length: number) => void): void {
	for (const [index, request] of requests.entries()) {
		if (selected && selected.requestId !== request.id) { continue; }
		if (request.isSystemInitiated || request.shouldBeRemovedOnSend || request.shouldBeBlocked.get()) { continue; }
		const meta = { requestId: request.id, turn: index + 1, timestamp: request.timestamp };
		if ((!selected || selected.role === 'user') && request.message.text.trim()) {
			const text = request.message.text.replace(/\r\n?/g, '\n');
			visit({ ...meta, role: 'user', text }, request, text.length);
		}
		if (selected?.role === 'user') { continue; }
		const response = request.response;
		if (!response?.isComplete || response.isCanceled || response.shouldBeRemovedOnSend || response.shouldBeBlocked.get() || response.result?.errorDetails) { continue; }
		// Use the displayed view only. Never serialize the response, tool calls, hidden
		// thinking, inline references, command arguments, or provider metadata.
		const markdown = response.response.value.map(part => part.kind === 'markdownContent' ? part.content.value : '').join('');
		if (!markdown || /<\/?(?:think|thinking|analysis|reasoning)\b/i.test(markdown)) { continue; }
		// A fragment from the question must not parse unrelated answers.
		let plain: string | undefined;
		visit({ ...meta, role: 'assistant', get text() { return plain ??= visibleAnswer(source, markdown); } }, request, markdown.length);
	}
}

/** Only open a local session still listed in this workspace. Never resolve a provider from a saved URI. */
export async function readExcerptMessages(source: IStudioSessionSource, resource: URI, token: CancellationToken, selected?: Excerpt): Promise<IStudioSessionMessage[]> {
	if (token.isCancellationRequested) { throw new CancellationError(); }
	if (isPeerSession(resource)) {
		const messages = await source.chat.studioPeers?.read(resource, token);
		if (!messages || token.isCancellationRequested || source.chat.isLocalSessionDeleted?.(resource)) { return []; }
		return messages.map(item => item.visible).filter(m => (!selected || selected.role === m.role && selected.requestId === m.requestId) && m.text.trim());
	}
	if (!localResource(resource) || source.chat.isLocalSessionDeleted?.(resource)) { return []; }
	const session = (await listExcerptSessions(source)).find(item => item.sessionResource.toString() === resource.toString());
	if (!session || token.isCancellationRequested || source.chat.isLocalSessionDeleted?.(resource)) { return []; }
	const ref = await source.chat.acquireOrLoadSession(session.sessionResource, ChatAgentLocation.Chat, token, 'studio.sessionExcerpt');
	if (!ref) { return []; }
	try {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (ref.object.sessionResource.toString() !== resource.toString() || source.chat.isLocalSessionDeleted?.(resource)) { return []; }
		const messages: IStudioSessionMessage[] = [];
		visitMessages(source, ref.object.getRequests(), selected, message => {
			if (message.text.trim()) { messages.push({ ...message }); }
		});
		return messages;
	} finally { ref.dispose(); }
}

export function excerptLabel(message: IStudioSessionMessage): string {
	return localize('studio.excerpt.label', '第 {0} 轮 · {1}', message.turn,
		message.role === 'user' ? localize('studio.excerpt.user', '提问') : localize('studio.excerpt.assistant', '回答'));
}

export function excerptText(text: string, start: number, end: number): string | undefined {
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > text.length
		|| isHighSurrogate(text.charCodeAt(start - 1)) || isHighSurrogate(text.charCodeAt(end - 1))) { return undefined; }
	const fragment = text.slice(start, end);
	return fragment.trim() ? fragment : undefined;
}

/** Format an already validated UTF-16 range for the picker and attachment only. */
export function excerptRangeLabel(text: string, start: number, end: number): string {
	const points = new CodePointIterator(text);
	let first = 1;
	let last = 0;
	while (!points.eol() && points.offset < end) {
		if (points.offset < start) { first++; }
		points.nextCodePoint();
		last++;
	}
	return first === last ? localize('studio.excerpt.singleCharacter', '第 {0} 个字符', first)
		: localize('studio.excerpt.characters', '第 {0} 至 {1} 个字符', first, last);
}

/** A history label is untrusted. Only expose the exact location format emitted here. */
export function excerptDisplayRange(name: string, compact = false): string | undefined {
	if (typeof name !== 'string') { return undefined; }
	const match = /^会话片段 · (第 ([1-9][0-9]{0,6}) 轮 · (提问|回答) · 第 ([1-9][0-9]{0,6})(?: 至 ([1-9][0-9]{0,6}))? 个字符)$/.exec(name);
	if (!match || (match[5] && Number(match[5]) <= Number(match[4]))) { return undefined; }
	if (compact) {
		const [, , turn, role, first, last] = match;
		return localize('studio.excerpt.compact', '第 {0} 轮{1} · {2} 字', turn, role, last ? first + '–' + last : first);
	}
	return match[1];
}

function excerptDigest(resource: URI, message: IStudioSessionMessage, start: number, end: number, fragment: string) {
	return hashAsync(JSON.stringify([resource.toString(), message.requestId, message.role, start, end, fragment]));
}

export async function createSessionExcerpt(resource: URI, message: IStudioSessionMessage, start: number, end: number, allowBatch = false): Promise<IChatRequestSessionReferenceVariableEntry | undefined> {
	const fragment = excerptText(message.text, start, end);
	if (!fragment || (allowBatch ? fragment.length > MAX_STUDIO_SESSION_CHARS : new TextEncoder().encode(fragment).length > MAX_STUDIO_ATTACHMENT_BYTES)) { return undefined; }
	const digest = await excerptDigest(resource, message, start, end, fragment);
	return {
		kind: 'sessionReference', value: resource, icon: Codicon.comment,
		id: 'studio.sessionExcerpt.' + digest,
		name: localize('studio.excerpt.attachment', '会话片段 · {0} · {1}', excerptLabel(message), excerptRangeLabel(message.text, start, end)),
		excerpt: { requestId: message.requestId, role: message.role, start, end, digest }
	};
}

export async function resolveSessionExcerpt(source: IStudioSessionSource, entry: IChatRequestSessionReferenceVariableEntry, token: CancellationToken, budget: number) {
	const selection = entry.excerpt;
	if (!selection || entry.whole !== undefined || !URI.isUri(entry.value) || !selection.requestId || (selection.role !== 'user' && selection.role !== 'assistant')) { return undefined; }
	if (isPeerSession(entry.value) && (!capture(entry) || !permitted(source, entry))) { return undefined; }
	const messages = await readExcerptMessages(source, entry.value, token, selection);
	if (messages.length !== 1) { return undefined; }
	const message = messages[0];
	const { start, end, digest } = selection;
	const fragment = excerptText(message.text, start, end);
	if (!fragment) { return undefined; }
	if (fragment.length > budget || new TextEncoder().encode(fragment).length > budget) { return 'overBudget' as const; }
	if (digest !== await excerptDigest(entry.value, message, start, end, fragment)
		|| token.isCancellationRequested || source.chat.isLocalSessionDeleted?.(entry.value)) { return undefined; }
	return { message, fragment };
}

export async function createWholeSessionReference(resource: URI): Promise<IChatRequestSessionReferenceVariableEntry> {
	if (!localResource(resource) && !isPeerSession(resource)) { throw new SessionBatchError('invalidSelection'); }
	return {
		kind: 'sessionReference', value: resource, icon: Codicon.comment, whole: true,
		id: 'studio.wholeSession.' + await hashAsync(JSON.stringify(['whole', resource.toString()])),
		name: localize('studio.excerpt.whole', '整个会话'),
	};
}

type Reference = IChatRequestSessionReferenceVariableEntry;
type Pointer = Pick<Reference, 'value' | 'id' | 'whole' | 'excerpt'> & { readonly original?: URI };
export interface PeerMessage {
	readonly visible: IStudioSessionMessage;
	readonly children: readonly Anchor[];
}
interface Anchor {
	readonly start: number;
	readonly end: number;
	readonly entry: Pointer;
}
interface Candidate {
	readonly visible: IStudioSessionMessage;
	readonly children: Anchor[];
	readonly references: SessionAnchor[];
	included: boolean;
}

/** Copy only the explicit pointer before awaiting any history or model load.
 * A change to an attachment must not turn a previously selected range into a whole session. */
function capture(entry: Reference): Pointer | undefined {
	if (entry?.kind !== 'sessionReference' || (!localResource(entry.value) && !isPeerSession(entry.value))
		|| (entry.omittedState !== undefined && entry.omittedState !== OmittedState.NotOmitted)) { return undefined; }
	const { id, value, whole, excerpt } = entry;
	if (whole === true) {
		return Object.hasOwn(entry, 'whole') && excerpt === undefined ? { id, value, whole } : undefined;
	}
	if (whole !== undefined || !excerpt) { return undefined; }
	const { requestId, role, start, end, digest } = excerpt;
	if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(requestId)
		|| (role !== 'user' && role !== 'assistant') || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
		|| start < 0 || end <= start || typeof digest !== 'string' || !/^[0-9a-f]{40}$/.test(digest)
		|| id !== 'studio.sessionExcerpt.' + digest) { return undefined; }
	return { id, value, excerpt: { requestId, role, start, end, digest } };
}

/** Reconstruct a fresh attachment from a prior turn. Never copy a cached
 * body, inline prompt offsets, label or other metadata into the next draft. */
export async function reuseSessionReference(source: IStudioSessionSource, entry: Reference, token: CancellationToken): Promise<Reference | undefined> {
	const pointer = capture(entry);
	if (!pointer || !permitted(source, pointer) || token.isCancellationRequested || pointer.value.toString() === source.current.toString()
		|| source.chat.isLocalSessionDeleted?.(pointer.value)) { return undefined; }
	let copy: Reference | undefined;
	if (pointer.whole) {
		if (isPeerSession(pointer.value)) {
			if (!(await source.chat.studioPeers?.read(pointer.value, token))?.length) { return undefined; }
		} else {
			const sessions = await listExcerptSessions(source);
			if (!sessions.some(session => session.sessionResource.toString() === pointer.value.toString())) { return undefined; }
		}
		copy = await createWholeSessionReference(pointer.value);
	} else if (pointer.excerpt) {
		const { start, end } = pointer.excerpt;
		const [message] = await readExcerptMessages(source, pointer.value, token, pointer.excerpt);
		if (message) { copy = await createSessionExcerpt(pointer.value, message, start, end, true); }
	}
	if (!copy || copy.id !== pointer.id || token.isCancellationRequested || source.chat.isLocalSessionDeleted?.(pointer.value)) { return undefined; }
	return isPeerSession(copy.value) ? { ...copy, studioWorkspaceName: entry.studioWorkspaceName } : copy;
}

/** Native inline offsets index the original prompt. An unpositioned attachment
 * belongs only to the complete user message, never to its answer or a substring. */
function anchorOf(entry: Reference, raw: string, text: string): Anchor | undefined {
	const pointer = capture(entry);
	if (!pointer) { return undefined; }
	if (entry.range === undefined) { return { entry: pointer, start: 0, end: text.length }; }
	if (!entry.range) { return undefined; }
	const { start, endExclusive: end } = entry.range;
	if (!excerptText(raw, start, end)
		|| (raw[start - 1] === '\r' && raw[start] === '\n') || (raw[end - 1] === '\r' && raw[end] === '\n')) { return undefined; }
	const offset = (n: number) => raw.length === text.length ? n : raw.slice(0, n).replace(/\r\n?/g, '\n').length;
	return { entry: pointer, start: offset(start), end: offset(end) };
}

/** The source window owns loading. Only visible text and the small set of
 * fields needed for range checks can cross to the requesting workbench. */
export async function exportPeerMessages(source: IStudioSessionSource, resource: URI, token: CancellationToken) {
	if (!localResource(resource) || source.chat.isLocalSessionDeleted?.(resource)) { return undefined; }
	const listed = await listExcerptSessions(source);
	if (token.isCancellationRequested || !listed.some(s => s.sessionResource.toString() === resource.toString())) { return undefined; }
	const ref = await source.chat.acquireOrLoadSession(resource, ChatAgentLocation.Chat, token, 'studio.peerSession');
	if (!ref) { return undefined; }
	try {
		if (token.isCancellationRequested || ref.object.sessionResource.toString() !== resource.toString() || source.chat.isLocalSessionDeleted?.(resource)) { return undefined; }
		const result: { visible: IStudioSessionMessage; children: { start: number; end: number; entry: Omit<Pointer, 'value' | 'original'> & { value: string } }[] }[] = [];
		let characters = 0;
		let links = 0;
		visitMessages(source, ref.object.getRequests(), undefined, (visible, request, length) => {
			characters += length;
			if (result.length >= sessionBatchLimits.maxMessages || characters > MAX_STUDIO_SESSION_CHARS) { throw new SessionBatchError('size'); }
			const children: typeof result[number]['children'] = [];
			if (visible.role === 'user') {
				for (const variable of request.variableData?.variables ?? []) {
					if (variable?.kind !== 'sessionReference') { continue; }
					if (++links > sessionBatchLimits.maxSelections) { throw new SessionBatchError('size'); }
					const anchor = anchorOf(variable, request.message.text, visible.text);
					if (anchor && permitted(source, anchor.entry)) {
						children.push({ start: anchor.start, end: anchor.end, entry: { ...anchor.entry, value: anchor.entry.value.toString() } });
					}
				}
			}
			result.push({ visible: { ...visible }, children });
		});
		return result;
	} finally { ref.dispose(); }
}

export function decodePeerMessages(workspace: string, payload: unknown): PeerMessage[] {
	const invalid = () => new SessionBatchError('invalidSnapshot');
	if (!Array.isArray(payload) || payload.length > sessionBatchLimits.maxMessages) { throw invalid(); }
	let characters = 0;
	let links = 0;
	return payload.map(item => {
		const { visible, children } = item ?? {};
		const { role, text, turn, timestamp, requestId } = visible ?? {};
		if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(requestId)
			|| (role !== 'user' && role !== 'assistant') || !Number.isSafeInteger(turn) || turn < 1 || !Number.isFinite(timestamp)
			|| typeof text !== 'string' || (characters += text.length) > MAX_STUDIO_SESSION_CHARS || !text.isWellFormed() || text.includes('\r')
			|| !Array.isArray(children) || (links += children.length) > sessionBatchLimits.maxSelections || (role === 'assistant' && children.length)) { throw invalid(); }
		const anchors: Anchor[] = [];
		for (const child of children) {
			const { start, end, entry } = child ?? {};
			if (!excerptText(text, start, end) || typeof entry?.value !== 'string' || entry.value.length > 384) { throw invalid(); }
			const original = URI.parse(entry.value, true);
			const pointer = capture({ ...entry, kind: 'sessionReference', value: original });
			if (!pointer || original.toString() !== entry.value) { throw invalid(); }
			// Resolve the source's own local pointers in its workspace. Check
			// their original digests against their original URI only.
			const value = isPeerSession(original) ? original : peerSession(workspace, original.path.slice(1));
			if (!value) { throw invalid(); }
			anchors.push({ start, end, entry: { ...pointer, original, value } });
		}
		return { visible: { role, text, turn, timestamp, requestId }, children: anchors };
	});
}

interface PendingReference {
	readonly entry: Pointer;
	readonly ancestors: readonly URI[];
	readonly rootIndex?: number;
	readonly parent?: { readonly message: Candidate; readonly anchor: Anchor };
}

/** Freeze one explicit use, never a persisted cache. Missing pointers remain
 * addressable for the inspector, with no message body to fall back to. */
export async function resolveSessionSelections(source: IStudioSessionSource, entries: readonly Reference[], token: CancellationToken,
	reviewSources?: ReadonlySet<string>): Promise<{
	roots: SessionSelection[]; rootIndices: number[]; snapshots: SessionSnapshot[]; resources: Map<string, URI>;
}> {
	const check = () => { if (token.isCancellationRequested) { throw new CancellationError(); } };
	check();
	if (entries.length > sessionBatchLimits.maxSelections) { throw new SessionBatchError('size'); }
	const roots: SessionSelection[] = [];
	const rootIndices: number[] = [];
	const resources = new Map<string, URI>();
	const ids = new Map<string, string>();
	const loaded = new Map<string, Candidate[]>();
	const expanded = new Map<string, (readonly string[])[]>();
	const queued = new Map<Anchor, (readonly string[])[]>();
	const linked = new Set<Anchor>();
	const queue: PendingReference[] = [];
	for (const [rootIndex, original] of entries.entries()) {
		const entry = capture(original);
		if (entry && (permitted(source, entry) || source.chat.isLocalSessionDeleted?.(entry.value))) { queue.push({ entry, rootIndex, ancestors: [] }); }
	}
	const revoked = new Set<string>();
	const deleted = (uri: URI) => {
		const key = uri.toString();
		if (!revoked.has(key) && source.chat.isLocalSessionDeleted?.(uri)) { revoked.add(key); }
		return revoked.has(key);
	};
	let listed: Map<string, URI> | undefined;
	let characters = 0;
	let count = 0;
	let links = entries.length;

	const load = async (resource: URI): Promise<Candidate[]> => {
		const key = resource.toString();
		const cached = loaded.get(key);
		if (cached) { return cached; }
		if (loaded.size === sessionBatchLimits.maxSources) { throw new SessionBatchError('size'); }
		const messages: Candidate[] = [];
		loaded.set(key, messages);
		if (isPeerSession(resource)) {
			const visible = await source.chat.studioPeers?.read(resource, token);
			check();
			for (const item of visible ?? []) {
				characters += item.visible.text.length;
				links += item.children.length;
				if (++count > sessionBatchLimits.maxMessages || characters > MAX_STUDIO_SESSION_CHARS || links > sessionBatchLimits.maxSelections) { throw new SessionBatchError('size'); }
				messages.push({ visible: item.visible, children: [...item.children], references: [], included: false });
			}
			return messages;
		}
		if (!listed) {
			const available = await raceCancellationError(listExcerptSessions(source), token);
			check();
			listed = new Map(available.map(item => [item.sessionResource.toString(), item.sessionResource]));
		}
		const local = listed.get(key);
		if (!local || deleted(local)) { return messages; }
		// Local acquisition may finish after cancellation. Attach cleanup to the
		// acquisition itself so a late reference is always released exactly once.
		const reading = source.chat.acquireOrLoadSession(local, ChatAgentLocation.Chat, token, 'studio.sessionBatch').then(ref => {
			if (!ref) { return; }
			try {
				check();
				if (ref.object.sessionResource.toString() !== key || deleted(local)) { return; }
				visitMessages(source, ref.object.getRequests(), undefined, (visible, request, length) => {
					check();
					characters += length;
					if (++count > sessionBatchLimits.maxMessages || characters > MAX_STUDIO_SESSION_CHARS) { throw new SessionBatchError('size'); }
					const children: Anchor[] = [];
					if (visible.role === 'user') {
						for (const variable of request.variableData?.variables ?? []) {
							if (variable?.kind !== 'sessionReference') { continue; }
							if (++links > sessionBatchLimits.maxSelections) { throw new SessionBatchError('size'); }
							const anchor = anchorOf(variable, request.message.text, visible.text);
							// Historical review must notice a new peer edge even when
							// it lacks access. Check the allowlist only for selected spans.
							if (anchor && (reviewSources || permitted(source, anchor.entry) || deleted(anchor.entry.value))) { children.push(anchor); }
						}
					}
					messages.push({ visible, children, references: [], included: false });
				});
			} finally { ref.dispose(); }
		});
		try { await raceCancellationError(reading, token); }
		catch (error) {
			check();
			if (error instanceof SessionBatchError) { throw error; }
			// Failed acquisition cannot authorize any subset of a partially read session.
			messages.length = 0;
		}
		return messages;
	};

	// A pending edge remembers its first path. If that path disappears, another
	// explicit root may still authorize it. Traverse the same captured pointers
	// and cached messages again, never re-open a session. Each restart retires
	// at least one more source permanently for this send.
	const initial = queue.length;
	let cursor = 0;
	const restart = () => {
		cursor = 0;
		queue.length = initial;
		roots.length = rootIndices.length = 0;
		resources.clear();
		ids.clear();
		expanded.clear();
		queued.clear();
		linked.clear();
		for (const candidates of loaded.values()) {
			for (const message of candidates) {
				message.included = false;
				message.references.length = 0;
			}
		}
	};
	const staleRanges = new Map<string, boolean>();
	while (cursor < queue.length) {
		const { entry, ancestors, rootIndex, parent } = queue[cursor++];
		check();
		if (entry.value.toString() === source.current.toString()
			|| (entry.whole && entry.id !== (await createWholeSessionReference(entry.original ?? entry.value)).id)) { continue; }
		check();
		if (ancestors.some(deleted)) { restart(); continue; }
		const resource = entry.value;
		const key = resource.toString();
		if (ancestors.length >= sessionBatchLimits.maxDepth) { throw new SessionBatchError('depth'); }
		if (reviewSources && (!localResource(resource) || !reviewSources.has(key))) { throw new SessionBatchError('invalidSelection'); }
		const candidates = deleted(resource) ? [] : await load(resource);
		check();
		const range = entry.excerpt;
		const messages = range ? candidates.filter(item => item.visible.requestId === range.requestId && item.visible.role === range.role) : candidates;
		const fingerprint = range && JSON.stringify([key, entry.original?.toString(), range.requestId, range.role, range.start, range.end, range.digest]);
		let stale = fingerprint ? staleRanges.get(fingerprint) : false;
		if (range && fingerprint && candidates.length && stale === undefined) {
			const message = messages.length === 1 ? messages[0].visible : undefined;
			const fragment = message && excerptText(message.text, range.start, range.end);
			stale = !message || !fragment || range.digest !== await excerptDigest(entry.original ?? resource, message, range.start, range.end, fragment);
			staleRanges.set(fingerprint, stale);
		}
		check();
		if (ancestors.some(deleted)) { restart(); continue; }
		// A stale selection must not inherit valid text from a sibling pointing
		// at the same session, even if the offsets are still in bounds.
		const identity = stale ? key + '#' + entry.id : key;
		let id = ids.get(identity);
		if (!id) {
			if (resources.size === sessionBatchLimits.maxSources) { throw new SessionBatchError('size'); }
			id = 's' + (resources.size + 1);
			ids.set(identity, id);
			resources.set(id, resource);
		}
		const selection: SessionSelection = range
			? { source: id, requestId: range.requestId, role: range.role, start: range.start, end: range.end }
			: { source: id, whole: true };
		if (parent && !linked.has(parent.anchor)) {
			linked.add(parent.anchor);
			const { start, end } = parent.anchor;
			parent.message.references.push({ start, end, selection });
		} else if (rootIndex !== undefined) {
			roots.push(selection);
			rootIndices.push(rootIndex);
		}
		if (stale || deleted(resource)) { continue; }
		const path = ancestors.map(uri => uri.toString());
		if (!rememberSessionPath(expanded, key + '#' + entry.id, path)) { continue; }
		const nextPath = [...path, key];
		const nextAncestors = [...ancestors, resource];
		for (const message of messages) {
			message.included = true;
			for (const anchor of message.children) {
				if (range && (anchor.start < range.start || anchor.end > range.end)) { continue; }
				// Never acquire a wider selection through a back reference. Another
				// path to this same message may still authorize the child.
				if (nextPath.includes(anchor.entry.value.toString()) || !rememberSessionPath(queued, anchor, nextPath)) { continue; }
				if (queue.length >= sessionBatchLimits.maxSelections) { throw new SessionBatchError('size'); }
				queue.push({ entry: anchor.entry, ancestors: nextAncestors, parent: { message, anchor } });
			}
		}
	}
	check();
	const snapshots: SessionSnapshot[] = [];
	for (const [key, candidates] of loaded) {
		const id = ids.get(key);
		if (!id || deleted(resources.get(id)!)) { continue; }
		const messages: SessionMessage[] = [];
		for (const { included, visible, references } of candidates) {
			if (!included || !visible.text.trim()) { continue; }
			const message = { requestId: visible.requestId, role: visible.role, text: visible.text, references };
			Object.defineProperty(message, 'text', { enumerable: false });
			messages.push(message);
		}
		if (messages.length) { snapshots.push({ source: id, messages }); }
	}
	return { roots, rootIndices, snapshots, resources };
}
