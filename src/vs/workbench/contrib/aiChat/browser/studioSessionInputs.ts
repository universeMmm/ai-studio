/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { hash } from '../../../../base/common/hash.js';
import type { DisposableStore } from '../../../../base/common/lifecycle.js';
import { deepClone, equals } from '../../../../base/common/objects.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import type { InputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { sessionInputVersion, sessionSourceKey } from '../../../../platform/ai/common/sessionInputVersion.js';
import type { IChatRequestSessionReferenceVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { type IStudioSessionSource, isPeerSession, listExcerptSessions, resolveSessionSelections } from '../../chat/common/attachments/studioSessionExcerpt.js';
import type { IChatService } from '../../chat/common/chatService/chatService.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';

export interface SessionInputCheck {
	warning(): string | undefined;
	compare(token: CancellationToken): Promise<'same' | 'different' | 'unavailable'>;
}

const unavailable = localize('studio.sessions.unavailable', '无法确认会话来源');
const deleted = localize('studio.sessions.deleted', '会话来源已删除');
const nestedDeleted = localize('studio.sessions.nestedDeleted', '嵌套来源已删除');
const updated = localize('studio.sessions.updated', '会话来源有更新，请重新核对');

/** Validate the reference and local index without opening any session. The
 * deletion cache is bounded, so absence of a marker cannot establish access. */
export async function watchSessionInputs(chat: IChatService, request: IChatRequestModel, record: InputRecord | undefined,
	lifetime: DisposableStore, invalidate: (warning: string) => void, plainText: IStudioSessionSource['plainText']): Promise<SessionInputCheck | undefined> {
	const inputs = record?.sources.filter(source => source.kind === 'excerpt' && source.treatment !== 'omitted');
	if (!inputs?.length || !record) { return; }
	const current = request.session.sessionResource;
	const session = current.toString();
	const id = request.id;
	const sessionVersion = deepClone(record.sessionVersion);
	const sessionRead = deepClone(record.sessionRead);
	const entries: IChatRequestSessionReferenceVariableEntry[] = [];
	const pointers = () => inputs.map(source => {
		const entry = source.variable === undefined ? undefined : request.variableData.variables[source.variable];
		if (entry?.kind !== 'sessionReference' || !URI.isUri(entry.value) || hash(entry.id) !== source.identity) { return; }
		return { uri: entry.value.toString(), id: entry.id, whole: entry.whole, excerpt: entry.excerpt && { ...entry.excerpt }, omitted: entry.omittedState };
	});
	const initial = pointers();
	for (const source of inputs) {
		const entry = source.variable === undefined ? undefined : request.variableData.variables[source.variable];
		if (entry?.kind === 'sessionReference' && URI.isUri(entry.value)) { entries.push(entry); }
	}
	const allowed = new Map<string, URI>();
	let problem: string | undefined;
	const warning = () => {
		if (entries.some(entry => chat.isLocalSessionDeleted?.(entry.value))) { return deleted; }
		if (chat.hasDeletedNestedSource?.(current, id) || [...allowed.values()].some(uri => chat.isLocalSessionDeleted?.(uri))) { return nestedDeleted; }
		if (entries.some(entry => isPeerSession(entry.value))) {
			return localize('studio.sessions.peer', '暂时无法核对跨工作区的会话来源');
		}
		if (!equals(record.sessionVersion, sessionVersion) || !equals(record.sessionRead, sessionRead)) { return unavailable; }
		if (problem || initial.includes(undefined) || !equals(initial, pointers())) { return problem ?? unavailable; }
		return undefined;
	};
	const recheck = () => {
		const reason = warning();
		if (reason && !lifetime.isDisposed) { invalidate(reason); }
	};
	lifetime.add(chat.onDidDisposeSession(recheck));
	if (chat.studioPeers) { lifetime.add(chat.studioPeers.onDidInvalidate(recheck)); }
	const source = { current, chat, plainText };
	if (sessionVersion && !warning()) {
		try {
			const items = await listExcerptSessions(source);
			const keys = new Set(sessionVersion.sources);
			// Bound concurrent crypto work even when the local index is large.
			for (let index = 0; index < items.length && keys.size && !lifetime.isDisposed; index += 32) {
				await Promise.all(items.slice(index, index + 32).map(async ({ sessionResource }) => {
					const uri = sessionResource.toString();
					if (keys.delete(await sessionSourceKey(session, id, uri))) { allowed.set(uri, sessionResource); }
				}));
			}
			if (keys.size || entries.some(entry => !allowed.has(entry.value.toString()))) { problem = unavailable; }
		} catch { problem = unavailable; }
	}
	const changed = () => { problem = updated; recheck(); };
	if (allowed.size && !lifetime.isDisposed) {
		lifetime.add(chat.onDidSubmitRequest(event => {
			if (allowed.has(event.chatSessionResource.toString())) { changed(); }
		}));
		for (const uri of allowed.values()) {
			const model = chat.getSession(uri);
			if (model) { lifetime.add(model.onDidChange(changed)); }
		}
	}
	return {
		warning,
		async compare(token) {
			const stopped = () => lifetime.isDisposed || token.isCancellationRequested || !!warning();
			if (!sessionVersion || !sessionRead || stopped()) { return 'unavailable'; }
			try {
				// Only an explicit user action reaches here. Newly linked sessions
				// cannot expand this read, even if the historical graph has changed.
				const frozen = await resolveSessionSelections({ ...source, chat: {
					isLocalSessionDeleted: uri => !!chat.isLocalSessionDeleted?.(uri),
					getLocalSessionHistory: async () => (await chat.getLocalSessionHistory()).filter(item => allowed.has(item.sessionResource.toString())),
					acquireOrLoadSession: async (uri, location, cancellation, owner) => {
						if (stopped() || !allowed.has(uri.toString())) { return; }
						const reference = await chat.acquireOrLoadSession(uri, location, cancellation, owner);
						if (stopped()) { reference?.dispose(); return; }
						return reference;
					},
				} }, entries, token, new Set(allowed.keys()));
				if (stopped()) { return 'unavailable'; }
				if (frozen.roots.length !== entries.length || frozen.snapshots.length !== allowed.size) { return 'unavailable'; }
				const resources = new Map([...frozen.resources].map(([key, uri]) => [key, uri.toString()]));
				const version = await sessionInputVersion(session, id, { ...frozen, resources }, sessionRead);
				if (stopped()) { return 'unavailable'; }
				return equals(version, sessionVersion) ? 'same' : 'different';
			} catch { return 'unavailable'; }
		},
	};
}
