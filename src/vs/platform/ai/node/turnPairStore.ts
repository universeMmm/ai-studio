/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash, randomUUID } from 'crypto';
import { lstat } from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import { join } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { isUUID } from '../../../base/common/uuid.js';
import { sameSnapshot, type AttemptSide } from '../common/attemptComparison.js';
import { isAttemptText, maxAttemptTextLength } from '../common/attemptSelection.js';
import { readGitInputRange } from '../common/gitInput.js';
import { isVerifiableStart } from '../common/turnContents.js';
import { isTurnPairSource, isTurnPairStart, type TurnPairLocation, type TurnPairOperation, type TurnPairResponse, type TurnPairStart, type TurnPairVersions } from '../common/turnPair.js';
import { captureGitBaseline, runCheckoutGit, withWorktreeSnapshot, type WorktreeSnapshot } from './gitBaseline.js';
import { readNativeAIFile, writeNativeAIFile } from './nativeFile.js';
import type { SessionWorktrees } from './sessionWorktrees.js';
import { withVerifiedTurnInputs } from './turnSnapshot.js';
import type { LocalFileScope } from './worktreeGrants.js';

const sides = ['A', 'B'] as const;
const limit = 65536;
const changed = { ok: false, reason: 'changed' } as const;
const closed = { ok: false, reason: 'closed' } as const;
type Tree = Awaited<ReturnType<SessionWorktrees['copy']>>;
type State = {
	readonly owner: LocalFileScope;
	readonly lifetime: AbortController;
	unwatch(): void;
	busy: boolean;
	sealed?: boolean;
	next?: AttemptSide;
	readonly copies: Partial<Record<AttemptSide, Tree>>;
	readonly reserved: string[];
	readonly start: TurnPairStart;
	path?: string;
	definitions?: string;
	versions?: TurnPairVersions;
};

function check(value: unknown): asserts value {
	if (!value) { throw new Error('The comparison no longer matches its verified turn'); }
}

function hash(value: string | Uint8Array) {
	return createHash('sha256').update(value).digest('hex');
}

/** Freeze every saved file, mode, deletion and index entry except the bytes
 * of the one authorized target. A passing test cannot mask another edit. */
function definitions(snapshot: WorktreeSnapshot, path: string): string {
	const entries: Array<[string, number, string]> = [];
	for (const [name, { bytes, mode }] of snapshot.files) {
		entries.push([name, mode, name === path ? '' : hash(bytes)]);
	}
	return hash(JSON.stringify([snapshot.index, entries]));
}

function decode(bytes: Uint8Array) {
	check(bytes.byteLength <= limit);
	const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	check(isAttemptText(text) && text.length <= maxAttemptTextLength);
	return text;
}

function activeOwner(state: State, scope: LocalFileScope): boolean {
	return scope.sender === state.owner.sender && scope.workspace === state.owner.workspace && scope.roots.length === 1
		&& scope.roots[0].toString() === state.owner.roots[0].toString() && state.owner.isCurrent() && scope.isCurrent();
}

/** The host can create and patch two private, detached worktrees. It has no
 * operation to adopt a patch. Editing the source always goes through the
 * workbench's independent preview, editor and version checks. */
export class TurnPairStore {
	private readonly entries = new Map<string, State>();

	constructor(private readonly trees: SessionWorktrees, private readonly helper: string) { }

	private async create(state: State, scope: LocalFileScope, signal: AbortSignal, stillOpen: () => Promise<boolean>) {
		const { start } = state;
		const live = { roots: scope.roots, helper: this.helper, isCurrent: () => activeOwner(state, scope) && !signal.aborted };
		check(await stillOpen());
		await withVerifiedTurnInputs(live, signal, start.baseline, start.queries, async (baseline, snapshot, current, matches) => {
			check(isDeepStrictEqual(matches, start.matches));
			const names = [...snapshot.files.keys()].filter(name => hash(name) === start.queries[0].file);
			check(names.length === 1 && isTurnPairSource(names[0]));
			const path = state.path = names[0];
			const file = snapshot.files.get(path)!;
			check(!(file.mode & 0o111) && (file.mode & 0o200) && snapshot.index.split('\0').some(line => /^H 100644 /.test(line) && line.endsWith('\t' + path)));
			const text = decode(file.bytes);
			for (const query of start.queries.slice(0, 2)) {
				const part = readGitInputRange(text, query.range!);
				check(part && part.start < part.end);
			}
			state.definitions = definitions(snapshot, path);
			for (const side of sides) {
				current();
				check(await stillOpen());
				state.copies[side] = await this.trees.copy(scope, scope.roots[0].fsPath, baseline, snapshot, randomUUID(),
					signal, value => state.reserved.push(value), stillOpen);
				current();
			}
		});
	}

	private async observe(state: State, scope: LocalFileScope, side: TurnPairLocation, signal: AbortSignal, review = false) {
		const copy = side === 'source' ? undefined : state.copies[side];
		check(side === 'source' || copy);
		const root = copy?.tree.path ?? scope.roots[0].fsPath;
		const expected = copy?.start ?? state.start.baseline;
		const local = {
			roots: [URI.file(root)], helper: this.helper, isCurrent: () => activeOwner(state, scope) && !signal.aborted,
			linkedDirectory: copy ? () => this.trees.verifyTemporary(copy) : undefined,
		};
		const path = state.path;
		check(path && isVerifiableStart(expected));
		return withWorktreeSnapshot(local, signal, expected.repository, async (baseline, snapshot) => {
			check(isVerifiableStart(baseline) && baseline.commit === expected.commit && baseline.index === expected.index
				&& baseline.sourceIdentity === expected.sourceIdentity && definitions(snapshot, path) === state.definitions);
			if (!state.versions || !copy && !review) { check(sameSnapshot(baseline, expected)); }
			const data = snapshot.files.get(path);
			check(data);
			const file = await readNativeAIFile(root, path, limit, signal, this.helper);
			check(file.ok);
			try {
				check(local.isCurrent() && data.bytes.equals(file.bytes));
				const revision = hash(JSON.stringify([baseline, state.definitions, file.identity, file.version]));
				return { baseline, revision, identity: file.identity, version: file.version, content: hash(file.bytes) };
			} finally { file.bytes.fill(0); }
		});
	}

	private async inspect(state: State, scope: LocalFileScope, signal: AbortSignal, review = false) {
		const settled = await Promise.allSettled((['source', ...sides] as const).map(side => this.observe(state, scope, side, signal, review)));
		const [source, A, B] = settled.map(item => {
			if (item.status === 'rejected') { throw item.reason; }
			return item.value;
		});
		check(new Set([source.baseline.repository, A.baseline.repository, B.baseline.repository]).size === 3);
		check(new Set([source.baseline.sourceIdentity, A.baseline.sourceIdentity, B.baseline.sourceIdentity]).size === 3);
		if (!state.versions) { check(A.content === source.content && B.content === source.content); }
		else {
			for (const side of ['source', ...sides] as const) {
				if (review && side === 'source') { continue; }
				check(state.versions[side].revision === ({ source, A, B })[side].revision);
			}
		}
		return { source, A, B };
	}

	private response(state: State, current: Awaited<ReturnType<TurnPairStore['inspect']>>, review = false): TurnPairResponse {
		const version = ({ baseline, revision }: typeof current.A) => ({ baseline, revision });
		const versions = { source: version(current.source), A: version(current.A), B: version(current.B) };
		// A review may observe an edit to the same source identity only after
		// both runs. Never promote that observation to the original baseline.
		const sourceEdited = review && state.versions?.source.revision !== versions.source.revision;
		if (!review) { state.versions = versions; }
		return { ok: true, versions, definitions: state.definitions!, ...(sourceEdited && { sourceEdited: true }),
			roots: { source: state.owner.roots[0].fsPath, A: state.copies.A!.tree.path, B: state.copies.B!.tree.path } };
	}

	private async patch(state: State, scope: LocalFileScope, request: Extract<TurnPairOperation, { type: 'patch' }>,
		current: Awaited<ReturnType<TurnPairStore['inspect']>>, signal: AbortSignal, stillOpen: () => Promise<boolean>): Promise<TurnPairResponse> {
		const { side, text, revision } = request;
		const path = state.path;
		check(path && state.next && side === state.next && current[side].revision === revision && isAttemptText(text)
			&& text.length <= maxAttemptTextLength && Buffer.byteLength(text) <= limit);
		const root = state.copies[side]!.tree.path;
		const file = await readNativeAIFile(root, path, limit, signal, this.helper);
		check(file.ok);
		try {
			check(file.identity === current[side].identity && file.version === current[side].version);
			const before = decode(file.bytes);
			const selection = readGitInputRange(before, state.start.queries[side === 'A' ? 0 : 1].range!);
			check(selection && text.length >= before.length - selection.text.length
				&& text.startsWith(before.slice(0, selection.start)) && text.endsWith(before.slice(selection.end)));
			// Preserve the original byte-order mark. The editor and Git
			// attachment bindings see the decoded text without it.
			const bytes = Buffer.from((file.bytes[0] === 0xef && file.bytes[1] === 0xbb && file.bytes[2] === 0xbf ? '\uFEFF' : '') + text);
			try {
				check(bytes.byteLength <= limit && await stillOpen() && activeOwner(state, scope) && !signal.aborted);
				if (text !== before) {
					state.sealed = true;
					const result = await writeNativeAIFile(root, path, bytes, { identity: file.identity, version: file.version }, signal, this.helper);
					check(result.ok);
					result.bytes.fill(0);
					const after = await this.observe(state, scope, side, signal);
					check(after.identity === result.identity && after.version === result.version && after.content === hash(bytes));
					current[side] = after;
					state.sealed = false;
				}
			} finally { bytes.fill(0); }
		} finally { file.bytes.fill(0); }
		state.next = side === 'A' ? 'B' : undefined;
		return this.response(state, current);
	}

	private async discard(state: State, copy: Tree, signal: AbortSignal) {
		// A dirty starting point is useful work too. Never use --force,
		// recurse over a target, or prune worktrees belonging to other users.
		if (!state.owner.isCurrent() || copy.start.changed || copy.start.staged) { return false; }
		const { tree } = copy;
		const source = await captureGitBaseline({ ...state.owner, helper: this.helper }, signal, state.start.baseline.repository);
		if (!source.ok || source.commit !== tree.commit) { return false; }
		const local = {
			roots: [URI.file(tree.path)], helper: this.helper, isCurrent: state.owner.isCurrent,
			linkedDirectory: () => this.trees.verifyTemporary(copy),
		};
		const fresh = await captureGitBaseline(local, signal, copy.start.repository);
		if (!isDeepStrictEqual(fresh, copy.start)) { return false; }
		// Baseline counts deliberately omit Studio metadata. Its existence
		// still prevents disposal, as does an externally configured filter.
		if (await lstat(join(tree.path, '.ai-studio')).then(() => true, error => error.code !== 'ENOENT')) { return false; }
		const keys = await runCheckoutGit(tree.source, signal, ['config', '--file', join(tree.source, '.git', 'config'), '--no-includes', '--name-only', '--list', '-z']);
		if (keys.split('\0').some(key => /^(?:filter|include|includeif|submodule)\./i.test(key))) { return false; }
		await this.trees.verifyTemporary(copy);
		if (!state.owner.isCurrent()) { return false; }
		await runCheckoutGit(tree.source, signal, ['worktree', 'remove', '--', tree.path]);
		return true;
	}

	private async close(id: string, state: State, inspect: boolean): Promise<TurnPairResponse> {
		if (this.entries.get(id) !== state) { return closed; }
		state.lifetime.abort();
		if (state.busy) { return closed; }
		this.entries.delete(id);
		state.unwatch();
		const retained = new Set(state.reserved);
		for (const side of sides) {
			const tree = state.copies[side];
			if (!tree || !inspect || !state.owner.isCurrent()) { continue; }
			if (await this.discard(state, tree, AbortSignal.timeout(12000)).catch(() => false)) { retained.delete(tree.tree.path); }
			else if (state.owner.isCurrent()) { await this.trees.retain(tree).catch(() => undefined); }
		}
		return retained.size ? { ...closed, retained: [...retained] } : closed;
	}

	async run(scope: LocalFileScope, id: string, operation: TurnPairOperation, signal: AbortSignal,
		stillOpen: () => Promise<boolean> = async () => scope.isCurrent()): Promise<TurnPairResponse> {
		if (!operation || typeof id !== 'string' || !isUUID(id) || !scope.isCurrent() || scope.roots.length !== 1
			|| signal.aborted || scope.roots[0].scheme !== 'file' || scope.roots[0].authority) { return closed; }
		let state = this.entries.get(id);
		if (operation.type === 'create') {
			if (state || !isTurnPairStart(operation) || this.entries.size >= 16
				|| [...this.entries.values()].filter(entry => entry.owner.sender === scope.sender).length >= 4) { return changed; }
			const fresh: State = {
				owner: scope, start: structuredClone(operation), copies: {}, reserved: [], next: 'A',
				lifetime: new AbortController(), busy: false, unwatch: () => {},
			};
			const events = ['destroyed', 'did-start-loading', 'render-process-gone'];
			const stop = () => { void this.close(id, fresh, false); };
			for (const event of events) { scope.sender.once(event, stop); }
			fresh.unwatch = () => { for (const event of events) { scope.sender.removeListener(event, stop); } };
			this.entries.set(id, fresh);
			state = fresh;
		}
		if (!state || !activeOwner(state, scope) || state.lifetime.signal.aborted) { return closed; }
		if (operation.type === 'release' || operation.type === 'revoke') {
			return this.close(id, state, operation.type === 'release' && await stillOpen());
		}
		if (state.busy) { return { ok: false, reason: 'busy' }; }
		if (state.sealed) { return { ok: false, reason: 'incomplete' }; }
		state.busy = true;
		const active = AbortSignal.any([signal, state.lifetime.signal, AbortSignal.timeout(90000)]);
		try {
			const request = structuredClone(operation);
			if (request.type === 'create') { await this.create(state, scope, active, stillOpen); }
			check(activeOwner(state, scope) && !active.aborted && await stillOpen());
			const review = request.type === 'review';
			if (review) { check(state.versions && !state.next); }
			const current = await this.inspect(state, scope, active, review);
			check(activeOwner(state, scope) && !active.aborted && await stillOpen());
			if (request.type === 'skip') {
				check(state.start.compareModels && state.next && request.side === state.next);
				state.next = request.side === 'A' ? 'B' : undefined;
				return this.response(state, current);
			}
			if (request.type === 'patch') { return await this.patch(state, scope, request, current, active, stillOpen); }
			check(request.type === 'create' || request.type === 'inspect' || review);
			return this.response(state, current, review);
		} catch {
			return { ok: false, reason: state.sealed ? 'incomplete' : 'changed',
				...(operation.type === 'create' && state.reserved.length ? { retained: [...state.reserved] } : {}) };
		} finally {
			state.busy = false;
			if (!state.versions || state.lifetime.signal.aborted) { await this.close(id, state, false); }
		}
	}
}
