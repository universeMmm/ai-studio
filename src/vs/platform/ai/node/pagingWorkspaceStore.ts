/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isUUID } from '../../../base/common/uuid.js';
import { pagingComparison } from '../common/pagingComparison.js';
import type { PagingLocation, PagingOperation, PagingResponse, PagingVersions } from '../common/pagingWorkspace.js';
import { PagingRepositories, type PagingState } from './pagingRepositories.js';

type States = Record<PagingLocation, PagingState>;
type Entry = {
	owner: object;
	lifetime: AbortController;
	unwatch: () => void;
	busy: boolean;
	repos?: PagingRepositories;
	states?: States;
	next?: 'A' | 'B';
	applied?: string;
	sealed?: boolean;
};

async function readAll(repos: PagingRepositories, signal: AbortSignal): Promise<States> {
	const [source, A, B] = await Promise.allSettled((['source', 'A', 'B'] as const).map(key => repos.observe(key, signal)));
	if (source.status === 'rejected' || A.status === 'rejected' || B.status === 'rejected') { throw new Error('Cannot verify all repositories'); }
	return { source: source.value, A: A.value, B: B.value };
}

function pendingWrite(operation: PagingOperation, entry: Entry, states: States): { side: PagingLocation; text: string } | undefined {
	let side: PagingLocation;
	let text: string;
	if (operation.type === 'patch') {
		if (!entry.next || operation.side !== entry.next || typeof operation.text !== 'string' || !operation.text
			|| operation.text.length > 65536 || Buffer.byteLength(operation.text) > 65536 || operation.text.includes('\0')) { return undefined; }
		side = entry.next;
		text = operation.text;
	} else if (operation.type === 'adopt') {
		if (entry.next || entry.applied || typeof operation.proposal !== 'string' || !isUUID(operation.proposal)
			|| (operation.side !== 'A' && operation.side !== 'B') || operation.revision !== states[operation.side].revision) { return undefined; }
		side = 'source';
		text = states[operation.side].text;
		if (text === pagingComparison.before) { return undefined; }
	} else if (operation.type === 'undo' && entry.applied && operation.proposal === entry.applied) {
		side = 'source';
		text = pagingComparison.before;
	} else { return undefined; }
	return { side, text };
}

function versions(states: States): PagingVersions {
	const version = ({ baseline, revision }: PagingState) => ({ baseline, revision });
	return { source: version(states.source), A: version(states.A), B: version(states.B) };
}

const conflict = { ok: false, reason: 'conflict' } as const;
const closed = { ok: false, reason: 'closed' } as const;

/** Temporary built-in exercise only. Each capability belongs to one window
 * and document lifetime, independently of the real workspace file grants. */
export class PagingWorkspaceStore {
	private readonly entries = new Map<string, Entry>();
	constructor(private readonly tempDir: string, private readonly helper: string) { }

	private async close(id: string, entry: Entry): Promise<void> {
		if (this.entries.get(id) !== entry) { return; }
		entry.lifetime.abort();
		if (entry.busy) { return; }
		this.entries.delete(id);
		entry.unwatch();
		await entry.repos?.discardIfClean().catch(() => false);
	}

	async run(owner: object, watch: (close: () => void) => () => void, id: string, operation: PagingOperation, signal: AbortSignal): Promise<PagingResponse> {
		if (typeof id !== 'string' || !isUUID(id) || !operation || signal.aborted) { return closed; }
		let entry = this.entries.get(id);
		if (operation.type === 'create') {
			if (entry) { return conflict; }
			const fresh: Entry = { owner, lifetime: new AbortController(), next: 'A', busy: false, unwatch: () => {} };
			fresh.unwatch = watch(() => { void this.close(id, fresh); });
			this.entries.set(id, fresh);
			entry = fresh;
		}
		if (!entry || entry.owner !== owner || entry.lifetime.signal.aborted) { return closed; }
		if (operation.type === 'release') { await this.close(id, entry); return closed; }
		if (entry.busy) { return { ok: false, reason: 'busy' }; }
		entry.busy = true;
		const active = AbortSignal.any([signal, entry.lifetime.signal]);
		let writing = false;
		try {
			if (operation.type === 'create') {
				entry.repos = await PagingRepositories.create(this.tempDir, id, this.helper, active);
			}
			const { repos, states } = entry;
			if (!repos || entry.sealed) { return closed; }
			const pending = states && pendingWrite(operation, entry, states);
			if (operation.type !== 'create' && operation.type !== 'inspect' && !pending) { return conflict; }
			const current = await readAll(repos, active);
			active.throwIfAborted();
			if (operation.type === 'create' && Object.values(current).some(state => state.text !== pagingComparison.before || state.baseline.changed)) { return conflict; }
			if (states && (['source', 'A', 'B'] as const).some(side => current[side].revision !== states[side].revision)) { return conflict; }
			if (operation.type === 'create' || operation.type === 'inspect') {
				entry.states = current;
				return { ok: true, directory: repos.directory, versions: versions(current) };
			}
			if (!states) { return closed; }
			if (!pending) { return conflict; }
			const { side, text } = pending;
			if (states[side].text !== text) {
				writing = true;
				const result = await repos.replace(side, states[side].revision, text, active);
				if (result === 'conflict') { return conflict; }
				if (result !== 'applied') { throw new Error('Uncertain write'); }
				const observed = await repos.observe(side, active);
				if (observed.text !== text) { throw new Error('Changed after write'); }
				current[side] = observed;
			}
			if (operation.type === 'patch') { entry.next = side === 'A' ? 'B' : undefined; }
			else if (operation.type === 'adopt') { entry.applied = operation.proposal; }
			else { entry.sealed = true; }
			entry.states = current;
			return { ok: true, directory: repos.directory, versions: versions(current) };
		} catch {
			if (writing) { entry.sealed = true; return { ok: false, reason: 'incomplete' }; }
			return operation.type === 'create' ? { ok: false, reason: 'unavailable' } : conflict;
		} finally {
			entry.busy = false;
			if (!entry.states || entry.lifetime.signal.aborted || operation.type === 'create' && signal.aborted) { await this.close(id, entry); }
		}
	}
}
