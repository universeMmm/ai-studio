/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash, randomUUID } from 'crypto';
import { constants } from 'fs';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import { dirname, isAbsolute, join } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { isUUID } from '../../../base/common/uuid.js';
import type { GitBaseline } from '../common/gitBaseline.js';
import { type SessionWorktree, type SessionWorktreeRequest, type SessionWorktreeResult, worktreeIdPrefix } from '../common/sessionWorktree.js';
import { captureGitBaseline, GitBaselineUnavailable, type LinkedGitDirectory, runCheckoutGit, type WorktreeSnapshot, withWorktreeSnapshot } from './gitBaseline.js';
import { type LocalFileScope, overlapsWorkspace } from './worktreeGrants.js';

type Baseline = Extract<GitBaseline, { ok: true }>;
type Reason = Extract<SessionWorktreeResult, { ok: false }>['reason'];
interface Proposal {
	readonly scope: LocalFileScope;
	readonly baseline: Baseline;
	readonly id: string;
	readonly root: string;
	readonly expires: number;
}
interface Registration {
	readonly tree: SessionWorktree;
	readonly identity: string;
}

class Failure extends Error {
	constructor(readonly reason: Reason) { super(reason); }
}

function check(condition: unknown, reason: Reason = 'unsafe'): asserts condition {
	if (!condition) { throw new Failure(reason); }
}

function target(source: string, id: string): string {
	return source + '-studio-' + id.slice(0, 8);
}

function localRoots(scope: LocalFileScope) {
	return scope.roots.filter(uri => uri.scheme === 'file' && !uri.authority && !uri.fragment && !uri.query && isAbsolute(uri.fsPath));
}

async function exists(path: string): Promise<boolean> {
	try { await lstat(path); return true; }
	catch (error) { if (error.code !== 'ENOENT') { throw error; } return false; }
}

async function directory(path: string): Promise<string> {
	const info = await lstat(path, { bigint: true });
	check(info.isDirectory() && info.ino && await realpath(path) === path);
	return [info.dev, info.ino, info.birthtimeNs].join('/');
}

async function smallFile(path: string): Promise<string> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await handle.stat();
		check(info.isFile() && info.nlink === 1 && info.size <= 16384);
		const bytes = Buffer.alloc(info.size + 1);
		check((await handle.read(bytes)).bytesRead === info.size);
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, info.size));
	} finally { await handle.close(); }
}

// A display record is insufficient. Bind both directories and Git's forward
// and reverse links, including the registration in the original repository.
async function linkedIdentity({ source, path, id }: SessionWorktree): Promise<{ identity: string; linked: LinkedGitDirectory }> {
	check(isUUID(id) && path === target(source, id) && isAbsolute(source));
	const git = join(source, '.git');
	const parent = join(git, 'worktrees');
	const pointer = join(path, '.git');
	const ids = [await directory(source), await directory(git), await directory(parent), await directory(path)];
	const link = /^gitdir: ([^\r\n]+)\n$/.exec(await smallFile(pointer));
	check(link && dirname(link[1]) === parent);
	const registration = link[1];
	ids.push(await directory(registration));
	check(await smallFile(join(registration, 'gitdir')) === pointer + '\n');
	check(await smallFile(join(registration, 'commondir')) === '../..\n');
	return { identity: createHash('sha256').update(ids.join('\0')).digest('hex'), linked: { common: git, admin: registration } };
}

// Git only registers the worktree. Populate a fresh index from stage 0,
// then write the separately captured disk bytes without running a checkout,
// clean/smudge filters or hooks. Missing files stay missing.
async function materialize(tree: SessionWorktree, snapshot: WorktreeSnapshot, signal: AbortSignal, current: () => void): Promise<string> {
	const { source, path, commit } = tree;
	const reserved = await directory(path);
	current();
	await runCheckoutGit(source, signal, ['worktree', 'add', '--detach', '--no-checkout', path, commit]);
	current();
	check(await directory(path) === reserved, 'changed');
	const { identity, linked } = await linkedIdentity(tree);
	const git = (args: string[], input?: string) => runCheckoutGit(path, signal, args, input, linked);
	check((await git(['rev-parse', '--verify', 'HEAD'])).trim() === commit, 'changed');
	const index = snapshot.index.replace(/(^|\0)H /g, '$1');
	if (index) { await git(['update-index', '-z', '--index-info'], index); }
	else { await git(['read-tree', '--empty']); }
	check(await git(['ls-files', '--stage', '-v', '-z']) === snapshot.index, 'changed');
	const directories = new Map([[path, reserved]]);
	for (const [name, { bytes, mode }] of snapshot.files) {
		current();
		const parts = name.split('/');
		let folder = path;
		for (const part of parts.slice(0, -1)) {
			folder = join(folder, part);
			if (!directories.has(folder)) {
				await mkdir(folder, { mode: 0o700 });
				directories.set(folder, await directory(folder));
			}
		}
		check(await directory(folder) === directories.get(folder), 'changed');
		current();
		const file = await open(join(path, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		try {
			await file.writeFile(bytes, { signal });
			await file.chmod(mode);
			const info = await file.stat();
			check(info.size === bytes.length && info.nlink === 1, 'changed');
		} finally { await file.close(); }
	}
	current();
	check(identity === (await linkedIdentity(tree)).identity, 'changed');
	return identity;
}

async function verifyCopy(tree: SessionWorktree, identity: string, baseline: Baseline, scope: LocalFileScope, signal: AbortSignal): Promise<void> {
	// Re-read what was actually written, including mode, missing entries
	// and the fresh index. Directory/file identities differ by definition.
	const copy = await captureGitBaseline({
		roots: [URI.file(tree.path)], isCurrent: scope.isCurrent,
		linkedDirectory: async () => {
			const result = await linkedIdentity(tree);
			return result.identity === identity ? result.linked : undefined;
		},
	}, signal);
	check(copy.ok && copy.commit === baseline.commit && copy.index === baseline.index && copy.fingerprint === baseline.fingerprint
		&& copy.tracked === baseline.tracked && !copy.untracked && !copy.ignored, 'changed');
}

/** Manual worktrees belong to the user. Unlike short-lived delegate grants,
 * they open as their own workspace and are never removed on chat disposal. */
export class SessionWorktrees {
	private readonly proposals = new WeakMap<LocalFileScope['sender'], Proposal>();

	constructor(private readonly storage: string) { }

	/** Called by the baseline reader for .git files, never for ordinary
	 * directories. Only previously registered worktrees may share metadata. */
	async linkedDirectory(scope: LocalFileScope): Promise<LinkedGitDirectory | undefined> {
		if (scope.roots.length !== 1 || !scope.isCurrent()) { return undefined; }
		const prefix = worktreeIdPrefix(scope.roots[0].fsPath);
		if (!prefix) { return undefined; }
		const { current } = await this.find(scope, undefined, prefix);
		if (!current || !scope.isCurrent()) { return undefined; }
		const { identity, linked } = await linkedIdentity(current);
		const registration = JSON.parse(await smallFile(join(this.storage, current.id + '.json'))) as Registration;
		return scope.isCurrent() && registration.identity === identity && isDeepStrictEqual(registration.tree, current) ? linked : undefined;
	}

	private async find(scope: LocalFileScope, requestedId?: string, prefix?: string): Promise<Extract<SessionWorktreeResult, { kind: 'list' }>> {
		const result: Extract<SessionWorktreeResult, { kind: 'list' }> = { ok: true, kind: 'list', trees: [] };
		const roots = localRoots(scope).map(uri => uri.fsPath);
		if (!roots.length || !await exists(this.storage)) { return result; }
		check((await lstat(this.storage)).isDirectory());
		const files = requestedId ? [requestedId + '.json'] : await readdir(this.storage);
		for (const file of files) {
			if ((prefix && !file.startsWith(prefix)) || !file.endsWith('.json') || !isUUID(file.slice(0, -5))) { continue; }
			check(scope.isCurrent(), 'scope');
			try {
				const { tree: record, identity } = JSON.parse(await smallFile(join(this.storage, file))) as Registration;
				const { id, source: origin, path, commit, createdAt } = record;
				if (typeof id !== 'string' || id + '.json' !== file || typeof origin !== 'string' || typeof path !== 'string'
					|| !Number.isSafeInteger(createdAt) || typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) { continue; }
				const tree = { id, source: origin, path, commit, createdAt };
				if (!isDeepStrictEqual(record, tree)) { continue; }
				const source = roots.includes(tree.source);
				const current = roots.length === 1 && roots[0] === tree.path;
				if ((!source && !current) || identity !== (await linkedIdentity(tree)).identity) { continue; }
				if (source) { result.trees.push(tree); }
				if (current) { result.current = tree; }
			} catch { /* A missing or replaced checkout must not block unrelated sessions. */ }
		}
		result.trees.sort((a, b) => b.createdAt - a.createdAt);
		return result;
	}

	async run(scope: LocalFileScope, request: SessionWorktreeRequest, signal: AbortSignal, stillOpen?: () => Promise<boolean>): Promise<SessionWorktreeResult> {
		let retainedPath: string | undefined;
		const current = () => {
			check(!signal.aborted, 'cancelled');
			check(scope.isCurrent(), 'scope');
		};
		try {
			current();
			check(['darwin', 'linux'].includes(process.platform), 'unsupported');
			check(request && typeof request === 'object', 'scope');
			if (request.kind === 'list' || request.kind === 'open') {
				const id = request.kind === 'open' ? request.id : undefined;
				check(request.kind === 'list' || typeof id === 'string' && isUUID(id), 'scope');
				const result = await this.find(scope, id);
				current();
				if (!id) { return result; }
				const tree = result.trees.find(tree => tree.id === id);
				check(tree, 'missing');
				check(!stillOpen || await stillOpen(), 'scope');
				return { ok: true, kind: 'open', tree };
			}
			const pending = this.proposals.get(scope.sender);
			check(request.kind === 'create' || request.kind === 'preview', 'scope');
			if (request.kind === 'create') {
				check(pending && pending.id === request.proposal, 'expired');
				this.proposals.delete(scope.sender);
				check(pending.scope.workspace === scope.workspace && pending.scope.isCurrent() && pending.expires > Date.now(), 'expired');
			}
			const selected = request.kind === 'preview' ? request.root : pending?.root;
			const roots = localRoots(scope).filter(root => root.toString() === selected);
			check(roots.length === 1, 'scope');
			const source = roots[0].fsPath;
			const selectedScope = { roots, isCurrent: scope.isCurrent };
			const id = pending && request.kind === 'create' ? pending.id : randomUUID();
			check(!await overlapsWorkspace(scope.roots, target(source, id)), 'overlap');
			if (request.kind === 'preview') {
				this.proposals.delete(scope.sender);
				const baseline = await captureGitBaseline(selectedScope, signal);
				if (!baseline.ok) { return { ok: false, reason: baseline.reason }; }
				current();
				this.proposals.set(scope.sender, { scope, root: request.root, id, baseline, expires: Date.now() + 5 * 60_000 });
				return { ok: true, kind: 'preview', proposal: id, path: target(source, id), source, baseline };
			}
			check(pending, 'expired');
			return await withWorktreeSnapshot(selectedScope, signal, pending.baseline.repository, async (baseline, snapshot): Promise<SessionWorktreeResult> => {
				check(isDeepStrictEqual(pending.baseline, baseline), 'changed');
				const path = target(source, pending.id);
				const tree = { id: pending.id, source, path, commit: baseline.commit, createdAt: Date.now() };
				const metadata = join(source, '.git', 'worktrees');
				if (await exists(metadata)) { await directory(metadata); }
				await mkdir(this.storage, { recursive: true, mode: 0o700 });
				check((await lstat(this.storage)).isDirectory());
				check(!stillOpen || await stillOpen(), 'scope');
				check(!await overlapsWorkspace(scope.roots, path), 'overlap');
				current();
				try { await mkdir(path, { mode: 0o700 }); }
				catch (error) { if (error.code === 'EEXIST') { throw new Failure('exists'); } throw error; }
				// Never delete a partial tree. An interrupted creation may already
				// contain user work. Tell the user exactly where it was retained.
				retainedPath = path;
				const identity = await materialize(tree, snapshot, AbortSignal.any([signal, AbortSignal.timeout(30000)]), current);
				await verifyCopy(tree, identity, baseline, scope, signal);
				const after = await captureGitBaseline(selectedScope, signal, baseline.repository);
				check(isDeepStrictEqual(after, baseline), 'changed');
				check(!stillOpen || await stillOpen(), 'scope');
				current();
				await writeFile(join(this.storage, tree.id + '.json'), JSON.stringify({ tree, identity }), { flag: 'wx', mode: 0o600 });
				current();
				return { ok: true, kind: 'open', tree };
			});
		} catch (error) {
			const reason = signal.aborted ? 'cancelled' : !scope.isCurrent() ? 'scope' :
				error instanceof Failure || error instanceof GitBaselineUnavailable ? error.reason :
					error.code === 'EACCES' || error.code === 'EPERM' ? 'permission' : 'git';
			return { ok: false, reason, ...(retainedPath && { retainedPath }) };
		}
	}
}
