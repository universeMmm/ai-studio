/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import { lstat, mkdir, opendir, realpath, rmdir, unlink } from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import { isAbsolute, join } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { isUUID } from '../../../base/common/uuid.js';
import { sameSnapshot } from '../common/attemptComparison.js';
import { type GitInputQuery, selectGitInput } from '../common/gitInput.js';
import { pagingComparison } from '../common/pagingComparison.js';
import type { TurnBaseline } from '../common/turnBaseline.js';
import { isVerifiableStart } from '../common/turnContents.js';
import { captureGitBaseline, captureGitInputs, runCheckoutGit } from './gitBaseline.js';
import { isNativeAIFileAvailable, readNativeAIFile, removeNativeAIFile, writeNativeAIFile, type NativeFileRevision } from './nativeFile.js';
import { createTurnCheckouts } from './turnCheckouts.js';

const sides = ['source', 'A', 'B'] as const;
type Side = typeof sides[number];
const { file, before, testChange } = pagingComparison;
const files = [[file, before], [testChange.file, testChange.before]] as const;
const fixturePaths = new Set(['src', 'test', file, testChange.file, '.git', '.git/branches', '.git/config', '.git/HEAD', '.git/index',
	'.git/logs', '.git/logs/HEAD', '.git/refs', '.git/refs/heads', '.git/refs/tags', '.git/objects', '.git/objects/info', '.git/objects/pack']);
const limit = 64 * 1024;
type Stamp = { directory: boolean; identity: string; version: string };
type Inventory = Map<string, Stamp>;
type Initial = { entries: Inventory; repository: string; revision: string };

export interface PagingState {
	readonly baseline: Extract<TurnBaseline, { ok: true }>;
	readonly revision: string;
	readonly text: string;
}

function check(valid: unknown): asserts valid {
	if (!valid) { throw new Error('无法确认分页案例的临时目录或文件版本。'); }
}

async function stamp(path: string): Promise<Stamp> {
	const info = await lstat(path, { bigint: true });
	check(info.uid === BigInt(process.getuid!()) && info.ino && (info.isDirectory() || info.isFile() && info.nlink === 1n));
	const identity = [info.dev, info.ino, info.birthtimeNs, info.mode].join('/');
	return { directory: info.isDirectory(), identity, version: info.isDirectory() ? identity : [identity, info.size, info.mtimeNs, info.ctimeNs].join('/') };
}

// Git does not list empty or internal directories. Inventory the complete
// bounded fixture, including its private Git metadata, before trusting Git.
async function inventory(root: string, signal: AbortSignal, expected?: Inventory): Promise<Inventory> {
	const entries: Inventory = new Map();
	async function visit(relative: string): Promise<void> {
		signal.throwIfAborted();
		check(entries.size < 64 && (!expected || expected.has(relative)));
		const path = join(root, relative);
		const current = await stamp(path);
		const prior = expected?.get(relative);
		if (prior) {
			check(current.identity === prior.identity && (relative === file || current.version === prior.version));
		}
		entries.set(relative, current);
		if (current.directory) {
			for await (const entry of await opendir(path)) {
				const child = relative ? relative + '/' + entry.name : entry.name;
				check(fixturePaths.has(child) || /^\.git\/objects\/[0-9a-f]{2}(?:\/[0-9a-f]{38})?$/.test(child));
				await visit(child);
			}
		}
	}
	check(await realpath(root) === root);
	await visit('');
	check(!expected || entries.size === expected.size);
	return entries;
}

async function initialize(root: string, helper: string, signal: AbortSignal): Promise<void> {
	await mkdir(root, { mode: 0o700 });
	// Keep the administrative directory private even with a group-writable umask.
	await mkdir(join(root, '.git'), { mode: 0o700 });
	await runCheckoutGit(root, signal, ['init', '--quiet', '--template=']);
	for (const [path, text] of files) {
		const created = await writeNativeAIFile(root, path, Buffer.from(text), { create: true }, signal, helper);
		check(created.ok);
	}
	await seedObjects(root, signal);
	await runCheckoutGit(root, signal, ['update-ref', '--no-deref', 'HEAD', pagingComparison.evidence.A.source.commit]);
}

async function seedObjects(root: string, signal: AbortSignal): Promise<void> {
	const git = async (args: string[], input?: string) => (await runCheckoutGit(root, signal, args, input)).trim();
	for (const [path, text] of files) {
		const blob = await git(['hash-object', '-w', '--stdin'], text);
		await git(['update-index', '--add', '--cacheinfo', '100644', blob, path]);
	}
	const author = 'Fixture <fixture@example.invalid> 1234567890 +0000\n';
	const commit = 'tree ' + await git(['write-tree']) + '\nauthor ' + author + 'committer ' + author + '\npagination\n';
	const id = await git(['hash-object', '-t', 'commit', '-w', '--stdin'], commit);
	check(id === pagingComparison.evidence.A.source.commit);
}

async function createCopies(directory: string, helper: string, signal: AbortSignal) {
	const source = join(directory, 'source');
	await initialize(source, helper, signal);
	const scope = { roots: [URI.file(source)], isCurrent: () => !signal.aborted };
	const queries: GitInputQuery[] = (['A', 'B'] as const).map(side => {
		const { delivered, ...range } = pagingComparison.evidence[side].inputs.selections[0];
		const { path, startLine, startColumn, endLine, endColumn } = range;
		const coordinates = [startLine, startColumn, endLine, endColumn] as const;
		const text = selectGitInput(before, coordinates);
		check(path === file && text && createHash('sha256').update(JSON.stringify([range, text])).digest('hex') === delivered);
		return { file: createHash('sha256').update(file).digest('hex'), range: coordinates };
	});
	const { baseline, matches } = await captureGitInputs(scope, signal, queries);
	check(isVerifiableStart(baseline) && sameSnapshot(baseline, pagingComparison.evidence.A.source));
	const inputs = queries.map((query, i) => {
		const match = matches[i];
		check(match && !match.prefix);
		return { query, version: match.version, binding: match.binding };
	});
	const copies = await createTurnCheckouts(scope, signal, baseline, { directory, helper, seedObjects, inputs });
	return { source: baseline, ...copies };
}

/** A private, non-reopenable set of synthetic checkouts. Never accepts a
 * workspace, a path to edit, a repository to copy or a command to run. */
export class PagingRepositories {
	private readonly initial = new Map<Side, Initial>();
	private busy = false;

	private constructor(readonly directory: string, private readonly identity: string, private readonly helper: string) { }

	static async create(tempDir: string, id: string, helper: string, signal: AbortSignal): Promise<PagingRepositories> {
		check(typeof id === 'string' && isUUID(id) && isAbsolute(tempDir) && isAbsolute(helper) && await isNativeAIFileAvailable(helper));
		const directory = join(await realpath(tempDir), 'ai-studio-paging-' + id);
		signal.throwIfAborted();
		await mkdir(directory, { mode: 0o700 });
		const instance = new PagingRepositories(directory, (await stamp(directory)).identity, helper);
		// Finish constructing a verifiable tree on cancellation. An unknown
		// partial checkout must never be recursively removed.
		const setup = AbortSignal.timeout(15000);
		await instance.checkDirectory();
		const starts = await createCopies(directory, helper, setup);
		for (const side of sides) {
			const { state, entries } = await instance.snapshot(side, setup);
			check(isDeepStrictEqual(state.baseline, starts[side]) && !state.baseline.changed && state.text === before);
			instance.initial.set(side, { entries, repository: state.baseline.repository, revision: state.revision });
		}
		if (signal.aborted) { await instance.discardIfClean(); signal.throwIfAborted(); }
		return instance;
	}

	private async checkDirectory(): Promise<void> {
		check(await realpath(this.directory) === this.directory && (await stamp(this.directory)).identity === this.identity);
	}

	private async snapshot(side: Side, signal: AbortSignal) {
		check(sides.includes(side));
		signal.throwIfAborted();
		await this.checkDirectory();
		const names = new Set<string>(sides);
		for await (const child of await opendir(this.directory)) { check(names.delete(child.name)); }
		check(names.size === 0);
		const root = join(this.directory, side);
		const initial = this.initial.get(side);
		const entries = await inventory(root, signal, initial?.entries);
		const baseline = await captureGitBaseline({ roots: [URI.file(root)], isCurrent: () => !signal.aborted }, signal, initial?.repository);
		const expected = pagingComparison.evidence.A.source;
		check(baseline.ok && baseline.tracked === 2 && !baseline.staged && !baseline.untracked && !baseline.ignored
			&& baseline.commit === expected.commit && baseline.index === expected.index);
		const script = await readNativeAIFile(root, file, limit, signal, this.helper);
		const tests = await readNativeAIFile(root, testChange.file, limit, signal, this.helper);
		check(script.ok && tests.ok && Buffer.from(tests.bytes).equals(Buffer.from(testChange.before)));
		const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(script.bytes);
		check(baseline.changed === Number(text !== before));
		const latest = await inventory(root, signal, entries);
		check(entries.get(file)?.version === latest.get(file)?.version);
		await this.checkDirectory();
		const revision = createHash('sha256').update([script.identity, script.version, tests.identity, tests.version].join('/')).digest('hex');
		const state: PagingState = { baseline, revision, text };
		return { state, entries, script, tests };
	}

	async observe(side: Side, signal: AbortSignal): Promise<PagingState> {
		return (await this.snapshot(side, signal)).state;
	}

	async replace(side: Side, expectedRevision: string, text: string, signal: AbortSignal): Promise<'applied' | 'conflict' | 'incomplete'> {
		if (this.busy || typeof text !== 'string' || Buffer.byteLength(text) > limit || Buffer.from(text).toString() !== text) { return 'conflict'; }
		this.busy = true;
		let dispatched = false;
		try {
			const { state, script } = await this.snapshot(side, signal);
			if (signal.aborted || state.revision !== expectedRevision) { return 'conflict'; }
			if (text === state.text) { return 'applied'; }
			dispatched = true;
			const result = await writeNativeAIFile(join(this.directory, side), file, Buffer.from(text), script, signal, this.helper);
			if (!result.ok) { return result.reason === 'incomplete' || result.reason === 'io' ? 'incomplete' : 'conflict'; }
			const current = await this.snapshot(side, signal);
			if (current.script.version !== result.version || current.state.text !== text) { return 'incomplete'; }
			if (text === before) {
				// Only our own exact undo may refresh the clean-up revision.
				this.initial.set(side, { entries: current.entries, repository: state.baseline.repository, revision: current.state.revision });
			}
			return 'applied';
		} catch { return dispatched ? 'incomplete' : 'conflict'; }
		finally { this.busy = false; }
	}

	/** No recursive delete. Validate all three first, then remove only
	 * enumerated entries. Unexpected additions keep their parent alive. */
	async discardIfClean(): Promise<boolean> {
		if (this.busy) { return false; }
		this.busy = true;
		try {
			const signal = AbortSignal.timeout(15000);
			const clean = new Map<Side, Record<string, NativeFileRevision>>();
			for (const side of sides) {
				const { state, script, tests } = await this.snapshot(side, signal);
				if (state.baseline.changed || state.revision !== this.initial.get(side)?.revision) { return false; }
				clean.set(side, { [file]: script, [testChange.file]: tests });
			}
			for (const [side, versions] of clean) {
				await this.checkDirectory();
				const root = join(this.directory, side);
				const entries = this.initial.get(side)!.entries;
				for (const [relative, expected] of [...entries].reverse()) {
					const path = join(root, relative);
					check((await stamp(path)).version === expected.version && await realpath(path) === path);
					if (expected.directory) { await rmdir(path); }
					else if (versions[relative]) { check((await removeNativeAIFile(root, relative, versions[relative], signal, this.helper)).ok); }
					else { await unlink(path); }
				}
			}
			await this.checkDirectory();
			await rmdir(this.directory);
			return true;
		} catch { return false; }
		finally { this.busy = false; }
	}
}
