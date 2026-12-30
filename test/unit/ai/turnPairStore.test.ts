/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { GitInputMatch, GitInputQuery } from '../../../src/vs/platform/ai/common/gitInput.js';
import { isVerifiableStart } from '../../../src/vs/platform/ai/common/turnContents.js';
import { isTurnPairSource, isTurnPairStart, type TurnPairOperation, type TurnPairStart } from '../../../src/vs/platform/ai/common/turnPair.js';
import { captureGitInputs } from '../../../src/vs/platform/ai/node/gitBaseline.js';
import { nativeFileHelperName } from '../../../src/vs/platform/ai/node/nativeFile.js';
import { SessionWorktrees } from '../../../src/vs/platform/ai/node/sessionWorktrees.js';
import { TurnPairStore } from '../../../src/vs/platform/ai/node/turnPairStore.js';
import { windowsGitInstallation, windowsGitPath } from '../../../src/vs/platform/ai/node/windowsGit.js';
import type { LocalFileScope } from '../../../src/vs/platform/ai/node/worktreeGrants.js';

suite('Explicit comparison worktrees from a live turn', function () {
	this.timeout(90000);
	const helper = resolve('.build', 'ai-file', nativeFileHelperName);
	const path = 'src/分页.ts', tests = 'page.test.mjs';
	const source = '\uFEFFconst limit = 10;\r\nreturn limit;\r\n';
	const version = (n: number) => source.replace('10', String(n));
	const windows = process.platform === 'win32';
	let root: string, temp: string, id: string, scope: LocalFileScope, sender: EventEmitter;
	let live: boolean, store: TurnPairStore, trees: SessionWorktrees, start: TurnPairStart;
	let installation: Awaited<ReturnType<typeof windowsGitInstallation>> | undefined;
	const git = (cwd: string, ...args: string[]) => {
		assert.equal(dirname(cwd), temp);
		return execFileSync(installation?.git ?? '/usr/bin/git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false',
			'-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
			cwd, timeout: 10000, shell: false, windowsHide: true, stdio: 'pipe',
			env: { ...(installation?.env ?? { PATH: '/usr/bin:/bin' }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' },
		}).toString('utf8');
	};
	const count = () => git(root, 'worktree', 'list', '--porcelain').split('\n').filter(s => s.startsWith('worktree ')).length;
	const run = (operation: TurnPairOperation, owner = scope) => store.run(owner, id, operation, new AbortController().signal);
	const read = (folder: string) => readFile(join(folder, path), 'utf8');
	async function capture() {
		const file = createHash('sha256').update(path).digest('hex');
		const queries: GitInputQuery[] = [{ file, range: [1, 15, 1, 17] }, { file, range: [1, 1, 1, 18] }, { file }];
		const { baseline, matches } = await captureGitInputs({ ...scope, helper }, new AbortController().signal, queries);
		assert.ok(isVerifiableStart(baseline), JSON.stringify(baseline));
		assert.ok(matches.every(Boolean));
		start = { type: 'create', baseline, queries, matches: matches as GitInputMatch[] };
		assert.ok(isTurnPairStart(start));
	}

	async function create() {
		const created = await run(start);
		assert.ok(created.ok, JSON.stringify(created));
		assert.equal(count(), 3);
		const { roots, versions } = created;
		assert.equal(roots.source, root);
		assert.notEqual(roots.A, roots.B);
		assert.equal(new Set(Object.values(versions).map(value => value.baseline.repository)).size, 3);
		assert.equal(new Set(Object.values(versions).map(value => value.baseline.sourceIdentity)).size, 3);
		assert.equal(new Set(Object.values(versions).map(value => value.baseline.index)).size, 1);
		assert.equal(new Set(Object.values(versions).map(value => value.baseline.fingerprint)).size, 1);
		assert.doesNotMatch(JSON.stringify(created), /const limit|page\.test|return limit|分页\.ts/);
		return created;
	}

	setup(async function () {
		if (windows ? process.arch !== 'x64' : !['linux', 'darwin'].includes(process.platform)) { this.skip(); }
		if (windows) { installation = await windowsGitInstallation(); }
		const base = await realpath(await mkdtemp(join(tmpdir(), 'turn-compare-')));
		temp = windows ? windowsGitPath(base)! : base;
		root = join(temp, '仓库 A');
		await mkdir(join(root, 'src'), { recursive: true });
		git(root, 'init', '--quiet', '--template=', '--initial-branch=main');
		await writeFile(join(root, path), source);
		await writeFile(join(root, tests), 'import test from "node:test";\n');
		git(root, 'add', '--', '.');
		git(root, 'commit', '-qm', 'initial');
		id = randomUUID();
		sender = new EventEmitter();
		live = true;
		scope = { sender, workspace: 'single', roots: [URI.file(root)], isCurrent: () => live };
		trees = new SessionWorktrees(join(temp, 'private'), helper);
		store = new TurnPairStore(trees, helper);
		await capture();
	});

	teardown(async () => {
		sender?.emit('destroyed');
		if (temp) { await rm(temp, { recursive: true, force: true }); }
	});

	test('creates two independent indices from one staged and saved snapshot, patches in order and retains both branches', async () => {
		await writeFile(join(root, path), version(11));
		git(root, 'add', '--', path);
		await writeFile(join(root, path), version(12));
		await capture();
		const index = await readFile(join(root, '.git/index'));
		const { roots, versions } = await create();
		for (const side of ['A', 'B'] as const) {
			assert.equal(git(roots[side], 'show', ':' + path), version(11));
			assert.equal(await read(roots[side]), version(12));
		}
		const A = { type: 'patch', side: 'A', text: version(13).slice(1), revision: versions.A.revision } as const;
		const B = { type: 'patch', side: 'B', text: version(14).slice(1), revision: versions.B.revision } as const;
		for (const invalid of [B, { ...A, revision: versions.B.revision }, { ...A, text: 'unrelated code' }, { ...A, text: A.text + 'other' }]) {
			assert.equal((await run(invalid)).ok, false);
			assert.equal(await read(roots.A), version(12));
		}
		assert.ok((await run(A)).ok);
		assert.equal((await run(A)).ok, false);
		assert.equal(await read(roots.A), version(13));
		assert.equal(await read(roots.B), version(12));
		assert.ok((await run(B)).ok);
		assert.ok((await run({ type: 'inspect' })).ok);
		assert.equal(await read(roots.B), version(14));
		assert.equal(await read(root), version(12));
		assert.deepEqual(await readFile(join(root, '.git/index')), index);
		const release = await run({ type: 'release' });
		assert.ok(!release.ok);
		assert.deepEqual(release.retained, [roots.A, roots.B]);
		const list = await trees.run(scope, { kind: 'list' }, new AbortController().signal);
		assert.ok(list.ok && list.kind === 'list' && list.trees.length === 2);
		assert.equal(sender.listenerCount('destroyed'), 0);
	});

	test('rejects a forged range, binding, full file, unrelated file, extra target or repeated selection before creating a directory', async () => {
		const [a, b, c] = start.queries;
		const [x, y, z] = start.matches;
		for (const value of [{ ...start, queries: [a, b] }, { ...start, queries: [a, a, c] }, { ...start, queries: [a, b, { ...c, prefixBytes: 3 }] },
			{ ...start, queries: [a, { ...b, file: 'a'.repeat(64) }, c] }, { ...start, matches: [x, { ...y, binding: z.binding }, z] },
			{ ...start, path: tests }, { ...start, matches: [x, y, { ...z, version: x.version }] }]) {
			assert.equal((await run(value)).ok, false);
			assert.equal(count(), 1);
		}
		for (const file of ['test/rewrite.ts', 'src/tests/a.ts', '../a.ts', '.git/a.ts', 'a.test.js', 'tests.js', 'vite.config.js', 'a.key', 'package.json']) {
			assert.equal(isTurnPairSource(file), false, file);
		}
	});

	test('uses identical authorized ranges only for a model pair and permits a skipped model without a write', async () => {
		const [, current, full] = start.queries;
		const [, selection, file] = start.matches;
		assert.ok(!isTurnPairStart({ ...start, compareModels: true }));
		const identical = { ...start, queries: [current, current, full], matches: [selection, selection, file] };
		assert.equal(isTurnPairStart(identical), false);
		start = { ...identical, compareModels: true };
		assert.ok(isTurnPairStart(start));
		const { roots, versions } = await create();
		assert.ok((await run({ type: 'skip', side: 'A' })).ok);
		assert.ok(!(await run({ type: 'skip', side: 'A' })).ok);
		assert.ok((await run({ type: 'patch', side: 'B', text: version(21).slice(1), revision: versions.B.revision })).ok);
		assert.equal(await read(roots.A), source);
		assert.equal(await read(roots.B), version(21));
		assert.ok((await run({ type: 'review' })).ok);
		const closed = await run({ type: 'release' });
		assert.ok(!closed.ok);
		assert.deepEqual(closed.retained, [roots.B]);
	});

	test('stops when the source is replaced, deleted, no longer authorized, or excluded inputs appear', async () => {
		const selection = join(root, path);
		await writeFile(join(root, 'extra'), 'untracked');
		assert.equal((await run(start)).ok, false);
		await unlink(join(root, 'extra'));
		await rename(selection, join(temp, 'original'));
		assert.equal((await run(start)).ok, false);
		await writeFile(selection, source);
		assert.equal((await run(start)).ok, false);
		await capture();
		live = false;
		assert.equal((await run(start)).ok, false);
		assert.equal(count(), 1);
	});

	test('ties inspection to one sender, workspace and lifetime, and notices a changed test without removing it', async () => {
		const { roots, versions } = await create();
		for (const other of [{ ...scope, sender: new EventEmitter() }, { ...scope, workspace: 'elsewhere' },
			{ ...scope, roots: [URI.file(roots.A)] }, { ...scope, isCurrent: () => false }]) {
			assert.equal((await run({ type: 'inspect' }, other)).ok, false);
		}
		await writeFile(join(roots.B, tests), 'changed test');
		assert.equal((await run({ type: 'inspect' })).ok, false);
		assert.equal((await run({ type: 'patch', side: 'A', text: version(99).slice(1), revision: versions.A.revision })).ok, false);
		assert.equal(await read(roots.A), source);
		const closed = await run({ type: 'release' });
		assert.ok(!closed.ok);
		assert.deepEqual(closed.retained, [roots.B]);
		await assert.rejects(stat(roots.A), { code: 'ENOENT' });
		assert.equal(await readFile(join(roots.B, tests), 'utf8'), 'changed test');
		assert.equal(count(), 2);
	});

	test('a deleted source after creation cannot authorize a patch and revocation does not collect either checkout', async () => {
		const { roots, versions } = await create();
		await unlink(join(root, path));
		assert.equal((await run({ type: 'patch', side: 'A', text: version(42).slice(1), revision: versions.A.revision })).ok, false);
		assert.equal(await read(roots.A), source);
		sender.emit('did-start-loading');
		assert.equal((await run({ type: 'inspect' })).ok, false);
		assert.equal(count(), 3);
		await assert.rejects(stat(join(root, path)), { code: 'ENOENT' });
	});

	test('review after both checks tolerates only edits to the original target, never changes the baseline or grants a write', async () => {
		const { versions, roots } = await create();
		assert.equal((await run({ type: 'review' })).ok, false);
		for (const side of ['A', 'B'] as const) {
			assert.ok((await run({ type: 'patch', side, text: version(11).slice(1), revision: versions[side].revision })).ok);
		}
		await writeFile(join(root, path), version(12));
		const result = await run({ type: 'review' });
		assert.ok(result.ok && result.sourceEdited);
		assert.notEqual(result.versions.source.revision, versions.source.revision);
		assert.equal((await run({ type: 'inspect' })).ok, false);
		assert.equal(await read(root), version(12));
		assert.equal(await read(roots.A), version(11));
		await writeFile(join(root, tests), 'changed test');
		assert.equal((await run({ type: 'review' })).ok, false);
		await writeFile(join(root, tests), 'import test from "node:test";\n');
		await rename(join(root, path), join(temp, 'original'));
		await writeFile(join(root, path), version(12));
		assert.equal((await run({ type: 'review' })).ok, false);
	});

	test('a close removes only untouched worktrees, including no-op runs, without replacing the source or its index', async () => {
		const index = await readFile(join(root, '.git/index'));
		const { versions } = await create();
		for (const side of ['A', 'B'] as const) {
			assert.ok((await run({ type: 'patch', side, text: source.slice(1), revision: versions[side].revision })).ok);
		}
		assert.deepEqual(await run({ type: 'release' }), { ok: false, reason: 'closed' });
		assert.equal(count(), 1);
		assert.deepEqual(await readFile(join(root, '.git/index')), index);
		assert.equal(await read(root), source);
	});
});
