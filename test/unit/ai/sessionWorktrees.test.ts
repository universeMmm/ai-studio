/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { SessionWorktreeRequest } from '../../../src/vs/platform/ai/common/sessionWorktree.js';
import { captureGitBaseline } from '../../../src/vs/platform/ai/node/gitBaseline.js';
import { SessionWorktrees } from '../../../src/vs/platform/ai/node/sessionWorktrees.js';
import { windowsGitInstallation, windowsGitPath } from '../../../src/vs/platform/ai/node/windowsGit.js';
import type { LocalFileScope } from '../../../src/vs/platform/ai/node/worktreeGrants.js';

suite('User-selected session worktrees in private Git repositories', () => {
	const windows = process.platform === 'win32';
	const helper = windows ? resolve('.build', 'ai-file', 'ai-file-win32-x64.exe') : undefined;
	const localPath = (path: string) => windows ? windowsGitPath(path)! : path;
	let installation: Awaited<ReturnType<typeof windowsGitInstallation>> | undefined;
	let directory: string, source: string, storage: string;
	let service: SessionWorktrees, scope: LocalFileScope, sender: EventEmitter;
	const parser = 'src/parser.ts';
	const original = 'export const value = 0;\n';
	const run = (request: SessionWorktreeRequest, owner = scope, signal = new AbortController().signal) =>
		service.run(owner, request, signal);
	const absent = (path: string) => assert.rejects(stat(path), { code: 'ENOENT' });

	// Only the service registers worktrees. All source repositories, linked
	// checkouts and persistent records live inside this test's temporary parent.
	function git(root: string, ...args: string[]) {
		assert.equal(dirname(root), directory);
		return execFileSync(installation?.git ?? '/usr/bin/git', ['--no-optional-locks', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false',
			'-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
			cwd: root, shell: false, windowsHide: true, stdio: 'pipe', timeout: 10000,
			env: {
				...(installation?.env ?? { PATH: '/usr/bin:/bin' }), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
				GIT_CEILING_DIRECTORIES: directory, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
			},
		}).toString('utf8');
	}

	async function repository(name: string) {
		const root = join(directory, name);
		await mkdir(join(root, 'src'), { recursive: true });
		git(root, 'init', '--quiet', '--template=', '--initial-branch=main');
		await writeFile(join(root, '.gitignore'), 'build/\n');
		await writeFile(join(root, parser), original);
		await writeFile(join(root, 'staged-delete.ts'), 'removed in index');
		await writeFile(join(root, 'missing.ts'), 'removed on disk');
		git(root, 'add', '--', '.');
		git(root, 'commit', '-qm', name);
		return root;
	}

	setup(async function () {
		if (windows ? process.arch !== 'x64' : !['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		if (windows) { installation = await windowsGitInstallation(); }
		directory = localPath(await realpath(await mkdtemp(join(tmpdir(), 'studio 工作树 fixture-'))));
		source = await repository('项目 乙');
		storage = join(directory, 'private');
		service = new SessionWorktrees(storage, helper);
		sender = new EventEmitter();
		scope = { sender, workspace: 'project', roots: [URI.file(source)], isCurrent: () => true };
	});

	teardown(async () => {
		sender?.emit('destroyed');
		if (directory) { await rm(directory, { recursive: true, force: true }); }
	});

	async function preview() {
		const result = await run({ kind: 'preview', root: URI.file(source).toString() });
		assert.ok(result.ok && result.kind === 'preview', JSON.stringify(result));
		assert.equal(result.source, source);
		assert.equal(dirname(result.path), directory);
		assert.equal(result.baseline.commit, git(source, 'rev-parse', 'HEAD').trim());
		await absent(result.path);
		return result;
	}

	async function create(proposal: string) {
		const result = await run({ kind: 'create', proposal });
		assert.ok(result.ok && result.kind === 'open', JSON.stringify(result));
		assert.equal(result.tree.source, source);
		assert.equal(result.tree.path, source + '-studio-' + result.tree.id.slice(0, 8));
		assert.equal(dirname(result.tree.path), directory);
		return result.tree;
	}

	const worktrees = (root: string) => git(root, 'worktree', 'list', '--porcelain').split('\n')
		.filter(line => line.startsWith('worktree ')).map(line => localPath(line.slice('worktree '.length)));

	test('only the explicitly selected root gains a detached checkout with independent index and saved bytes', async () => {
		const first = await repository('项目 甲');
		scope = { ...scope, roots: [URI.file(first), URI.file(source)] };
		const added = 'src/工具 二进制.bin';
		const bytes = Buffer.from([0, 255, 10, 13, 42]);
		const staged = 'export const value = 1;\n';
		const saved = '\uFEFFexport const value = 2;\r\n';
		await writeFile(join(source, parser), staged);
		await writeFile(join(source, added), 'addition in index');
		await unlink(join(source, 'staged-delete.ts'));
		git(source, 'add', '--', parser, added, 'staged-delete.ts');
		// update-index can refresh the staged content too. Set the Windows
		// index mode while the intended staged text is still on disk.
		if (windows) { git(source, 'update-index', '--chmod=+x', added); }
		await writeFile(join(source, parser), saved);
		await writeFile(join(source, added), bytes);
		if (!windows) { await chmod(join(source, added), 0o755); }
		assert.equal(git(source, 'show', ':' + added), 'addition in index');
		await unlink(join(source, 'missing.ts'));
		await writeFile(join(source, 'new.ts'), 'ordinary untracked');
		await mkdir(join(source, 'build'));
		await writeFile(join(source, 'build/output'), 'ignored output');
		const sourceIndex = await readFile(join(source, '.git/index'));
		const indexEntries = git(source, 'ls-files', '--stage', '-z');
		const plan = await preview();
		assert.deepEqual(worktrees(source), [source]);
		assert.equal(plan.baseline.untracked, 1);
		assert.equal(plan.baseline.ignored, 1);
		assert.doesNotMatch(JSON.stringify(plan), /parser\.ts|addition in index|export const|new\.ts/);

		const tree = await create(plan.proposal);
		assert.equal(tree.path, plan.path);
		assert.equal(tree.commit, plan.baseline.commit);
		assert.deepEqual(worktrees(first), [first]);
		assert.deepEqual(worktrees(source), [source, tree.path]);
		assert.equal(localPath(resolve(tree.path, git(tree.path, 'rev-parse', '--git-common-dir').trim())), join(source, '.git'));
		assert.equal(git(tree.path, 'rev-parse', 'HEAD').trim(), tree.commit);
		assert.equal(git(tree.path, 'branch', '--show-current').trim(), '');
		assert.equal(git(tree.path, 'ls-files', '--stage', '-z'), indexEntries);
		assert.equal(git(tree.path, 'show', ':' + parser), staged);
		assert.equal(git(tree.path, 'show', ':' + added), 'addition in index');
		assert.equal(await readFile(join(tree.path, parser), 'utf8'), saved);
		assert.deepEqual(await readFile(join(tree.path, added)), bytes);
		if (windows) { assert.match(git(tree.path, 'ls-files', '--stage', '--', added), /^100755 /); }
		else { assert.equal((await stat(join(tree.path, added))).mode & 0o100, 0o100); }
		for (const name of ['missing.ts', 'staged-delete.ts', 'new.ts', 'build']) { await absent(join(tree.path, name)); }

		await writeFile(join(tree.path, parser), 'worktree only');
		git(tree.path, 'add', '--', parser);
		assert.equal(git(tree.path, 'show', ':' + parser), 'worktree only');
		assert.deepEqual(await readFile(join(source, '.git/index')), sourceIndex);
		assert.equal(await readFile(join(source, parser), 'utf8'), saved);
		assert.equal(await readFile(join(first, parser), 'utf8'), original);
		assert.equal(await readFile(join(source, 'new.ts'), 'utf8'), 'ordinary untracked');
		assert.equal(await readFile(join(source, 'build/output'), 'utf8'), 'ignored output');
	});

	test('a review cannot be reused after changes to HEAD, staging, saved data or file identity', async () => {
		const file = join(source, parser);
		for (const change of [
			() => git(source, 'commit', '--allow-empty', '-qm', 'move HEAD only'),
			() => writeFile(file, 'saved change'),
			() => git(source, 'add', '--', parser),
			async () => {
				const other = join(directory, 'replacement');
				await writeFile(other, await readFile(file));
				await rename(other, file);
			},
		]) {
			const plan = await preview();
			await change();
			assert.equal((await run({ kind: 'create', proposal: plan.proposal })).ok, false);
			await absent(plan.path);
			assert.deepEqual(worktrees(source), [source]);
		}
	});

	test('declines a nested source whose target would still be inside another open root', async () => {
		const plan = await preview();
		const nested = { ...scope, roots: [URI.file(directory), ...scope.roots] };
		assert.deepEqual(await run({ kind: 'create', proposal: plan.proposal }, nested), { ok: false, reason: 'overlap' });
		assert.deepEqual(await run({ kind: 'preview', root: URI.file(source).toString() }, nested), { ok: false, reason: 'overlap' });
		await absent(plan.path);
		assert.deepEqual(worktrees(source), [source]);
	});

	test('preserves a genuinely empty staged file and an index with every path staged for deletion', async () => {
		await writeFile(join(source, 'empty.ts'), '');
		git(source, 'add', 'empty.ts');
		const added = await create((await preview()).proposal);
		assert.equal((await stat(join(added.path, 'empty.ts'))).size, 0);
		for (const name of git(source, 'ls-files', '-z').split('\0').filter(Boolean)) { await unlink(join(source, name)); }
		git(source, 'add', '-u');
		const before = await readFile(join(source, '.git/index'));
		const empty = await create((await preview()).proposal);
		assert.equal(git(empty.path, 'ls-files', '-z'), '');
		assert.deepEqual(await readdir(empty.path), ['.git']);
		assert.deepEqual(await readFile(join(source, '.git/index')), before);
	});

	test('declines an intent-to-add placeholder before offering a preview', async () => {
		const file = join(source, 'intent.ts');
		await writeFile(file, 'not staged yet');
		git(source, 'add', '--intent-to-add', '--', 'intent.ts');
		const index = await readFile(join(source, '.git/index'));
		const review = await run({ kind: 'preview', root: URI.file(source).toString() });
		assert.deepEqual(review, { ok: false, reason: 'intentToAdd' });
		assert.deepEqual(worktrees(source), [source]);
		assert.deepEqual(await readFile(join(source, '.git/index')), index);
		assert.equal(await readFile(file, 'utf8'), 'not staged yet');
	});

	test('rejects unauthorized roots and reviews from another sender, workspace, revoked or cancelled scope', async () => {
		for (const root of [source, URI.file(directory).toString(), URI.file(join(source, 'src')).toString()]) {
			assert.equal((await run({ kind: 'preview', root })).ok, false);
		}
		for (const owner of [{ ...scope, sender: new EventEmitter() }, { ...scope, workspace: 'other' },
			{ ...scope, roots: [] }, { ...scope, isCurrent: () => false }, scope]) {
			const plan = await preview();
			const signal = owner === scope ? AbortSignal.abort() : undefined;
			assert.equal((await run({ kind: 'create', proposal: plan.proposal }, owner, signal)).ok, false);
			await absent(plan.path);
		}
		assert.deepEqual(worktrees(source), [source]);
	});

	test('one proposal grants one creation, even when two confirmations arrive together', async () => {
		const plan = await preview();
		const request = { kind: 'create', proposal: plan.proposal } as const;
		const replies = await Promise.all([run(request), run(request)]);
		assert.equal(replies.filter(reply => reply.ok).length, 1);
		assert.equal((await run(request)).ok, false);
		assert.deepEqual(worktrees(source), [source, plan.path]);
	});

	test('refuses an empty pre-existing directory or link at the proposed target without adopting or deleting it', async () => {
		const occupied = await preview();
		await mkdir(occupied.path);
		assert.equal((await run({ kind: 'create', proposal: occupied.proposal })).ok, false);
		assert.deepEqual(await readdir(occupied.path), []);
		const linked = await preview();
		await symlink(occupied.path, linked.path, windows ? 'junction' : 'dir');
		assert.equal((await run({ kind: 'create', proposal: linked.proposal })).ok, false);
		assert.equal(localPath(await realpath(linked.path)), occupied.path);
		assert.deepEqual(await readdir(occupied.path), []);
		assert.deepEqual(worktrees(source), [source]);
	});

	test('recognizes only a registered linked index, preserves its own baseline and never follows a changed pointer', async () => {
		const previewed = await preview();
		const tree = await create(previewed.proposal);
		const window = { ...scope, helper, roots: [URI.file(tree.path)], workspace: 'target', sender: new EventEmitter() };
		const signal = new AbortController().signal;
		const measure = () => captureGitBaseline({ ...window, linkedDirectory: () => service.linkedDirectory(window) }, signal);
		assert.deepEqual(await captureGitBaseline(window, signal), { ok: false, reason: 'unsafe' });
		const before = await measure();
		assert.ok(before.ok);
		assert.notEqual(before.repository, previewed.baseline.repository);
		assert.equal(before.index, previewed.baseline.index);
		assert.equal(before.fingerprint, previewed.baseline.fingerprint);
		await writeFile(join(source, parser), 'changed only in source');
		git(source, 'add', parser);
		assert.deepEqual(await measure(), before);
		await writeFile(join(tree.path, parser), 'changed in tree');
		git(tree.path, 'add', parser);
		const after = await measure();
		assert.ok(after.ok);
		assert.equal(after.repository, before.repository);
		assert.notEqual(after.index, before.index);
		assert.notEqual(after.fingerprint, before.fingerprint);
		// Git for Windows hides this file. Open only the existing pointer
		// without O_CREAT, preserving its native attributes and identity.
		const pointer = join(tree.path, '.git');
		const original = await stat(pointer, { bigint: true });
		const handle = await open(pointer, 'r+');
		const forged = 'gitdir: ' + join(source, '.git') + '\n';
		try {
			await handle.truncate(0);
			await handle.writeFile(forged);
		} finally { await handle.close(); }
		assert.equal((await stat(pointer, { bigint: true })).ino, original.ino);
		assert.equal(await readFile(pointer, 'utf8'), forged);
		assert.deepEqual(await measure(), { ok: false, reason: 'unsafe' });
		assert.equal((await run({ kind: 'open', id: tree.id })).ok, false);
	});

	test('restart reopens the registered tree with its own edits and commit, never a replacement at that path', async () => {
		const tree = await create((await preview()).proposal);
		await writeFile(join(tree.path, parser), 'saved in linked checkout');
		git(tree.path, 'commit', '-qam', 'independent result');
		await writeFile(join(tree.path, 'new.ts'), 'new output');
		assert.notEqual(git(tree.path, 'rev-parse', 'HEAD').trim(), tree.commit);
		assert.equal(git(source, 'rev-parse', 'HEAD').trim(), tree.commit);
		sender.emit('destroyed');
		sender = new EventEmitter();
		scope = { ...scope, sender };
		service = new SessionWorktrees(storage, helper);
		const open = { kind: 'open', id: tree.id } as const;
		const list = await run({ kind: 'list' });
		assert.ok(list.ok && list.kind === 'list');
		assert.deepEqual(list.trees, [tree]);
		assert.deepEqual(await run(open), { ok: true, kind: 'open', tree });
		const current = await run({ kind: 'list' }, { ...scope, workspace: 'linked', roots: [URI.file(tree.path)] });
		assert.ok(current.ok && current.kind === 'list');
		assert.deepEqual(current.current, tree);
		const other = { ...scope, workspace: 'unrelated', roots: [URI.file(await repository('other'))] };
		assert.equal((await run(open, other)).ok, false);
		const unrelated = await run({ kind: 'list' }, other);
		assert.ok(unrelated.ok && unrelated.kind === 'list');
		assert.deepEqual(unrelated.trees, []);
		assert.equal((await run({ kind: 'open', id: tree.path })).ok, false);

		const moved = join(directory, 'retained');
		await rename(tree.path, moved);
		assert.equal((await run(open)).ok, false);
		await mkdir(tree.path);
		await writeFile(join(tree.path, '.git'), await readFile(join(moved, '.git')));
		assert.equal((await run(open)).ok, false);
		assert.equal(await readFile(join(moved, 'new.ts'), 'utf8'), 'new output');
		assert.equal(await readFile(join(moved, parser), 'utf8'), 'saved in linked checkout');
		assert.equal(await readFile(join(source, parser), 'utf8'), original);
	});
});
