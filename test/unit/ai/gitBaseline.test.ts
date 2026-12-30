/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { GitBaseline } from '../../../src/vs/platform/ai/common/gitBaseline.js';
import { captureGitBaseline, captureGitInputs } from '../../../src/vs/platform/ai/node/gitBaseline.js';

function success(result: GitBaseline) {
	assert.equal(result.ok, true, result.ok ? '' : result.reason);
	return result;
}

suite('Read-only tracked Git fingerprint in synthetic repositories', () => {
	let root: string;
	const path = (...parts: string[]) => join(root, ...parts);
	const metadata = (...parts: string[]) => path('.git', ...parts);
	const capture = (roots = [URI.file(root)], isCurrent = () => true, signal = new AbortController().signal) =>
		captureGitBaseline({ roots, isCurrent }, signal);
	const git = (args: string[], input?: string) => execFileSync('/usr/bin/git', args, {
		cwd: root, shell: false, timeout: 5000, input, stdio: 'pipe',
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: metadata(), GIT_WORK_TREE: root },
	});
	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		root = await realpath(await mkdtemp(join(tmpdir(), 'studio 基线 fixture-')));
	});
	teardown(async () => { if (root) { await rm(root, { recursive: true, force: true }); } });

	// Construct loose objects in the private fixture. No commit command, hooks,
	// inherited configuration, ancestor repository or real checkout is involved.
	async function object(kind: string, raw: string | Buffer) {
		const body = Buffer.concat([Buffer.from(kind + ' ' + Buffer.byteLength(raw) + '\0'), Buffer.from(raw)]);
		const oid = createHash('sha1').update(body).digest('hex');
		const folder = metadata('objects', oid.slice(0, 2));
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, oid.slice(2)), deflateSync(body));
		return oid;
	}

	async function initialize() {
		await mkdir(metadata('objects'), { recursive: true });
		await mkdir(metadata('refs', 'heads'), { recursive: true });
		await writeFile(metadata('config'), '[core]\nrepositoryformatversion = 0\nbare = false\n');
		await writeFile(metadata('HEAD'), 'ref: refs/heads/main\n');
	}

	async function moveHead(tree: string, message: string) {
		const author = 'Fixture <fixture@example.invalid> 1234567890 +0000\n';
		const commit = await object('commit', 'tree ' + tree + '\nauthor ' + author + 'committer ' + author + '\n' + message + '\n');
		await writeFile(metadata('refs', 'heads', 'main'), commit + '\n');
		return commit;
	}

	async function prepare(files: Record<string, string> = { 'main.ts': 'original' }) {
		await initialize();
		const entries: Buffer[] = [];
		for (const name of Object.keys(files).sort()) {
			await writeFile(path(name), files[name]);
			entries.push(Buffer.from('100644 ' + name + '\0'), Buffer.from(await object('blob', files[name]), 'hex'));
		}
		const tree = await object('tree', Buffer.concat(entries));
		const commit = await moveHead(tree, 'fixture');
		git(['read-tree', commit]);
		return commit;
	}

	async function stage(name: string, text: string) {
		await writeFile(path(name), text);
		git(['update-index', '--add', '--cacheinfo', '100644', await object('blob', text), name]);
	}

	test('records stable minimal evidence without refreshing the index or keeping file data', async () => {
		const commit = await prepare({ 'private-name.ts': 'article contents' });
		const index = await readFile(metadata('index'));
		const state = await stat(metadata('index'), { bigint: true });
		const result = success(await capture());
		assert.equal(result.kind, 'fingerprint');
		assert.equal(result.commit, commit);
		assert.ok(result.sourceIdentity);
		for (const value of [result.repository, result.index, result.fingerprint, result.sourceIdentity]) { assert.match(value, /^[0-9a-f]{64}$/); }
		assert.deepEqual([result.tracked, result.staged, result.changed, result.ignored], [1, 0, 0, 0]);
		assert.deepEqual(Object.keys(result).sort(), ['changed', 'commit', 'fingerprint', 'ignored', 'index', 'kind', 'ok', 'repository', 'sourceIdentity', 'staged', 'tracked']);
		assert.doesNotMatch(JSON.stringify(result), /private-name|article contents|fixture|\.git/);
		assert.deepEqual(await capture(), result);
		assert.deepEqual(await readFile(metadata('index')), index);
		assert.equal((await stat(metadata('index'), { bigint: true })).mtimeNs, state.mtimeNs);
		assert.deepEqual((await readdir(metadata())).sort(), ['HEAD', 'config', 'index', 'objects', 'refs']);
	});

	test('binds baseline and input reads to the original repository before enumerating its replacement', async () => {
		await prepare();
		const original = success(await capture());
		const scope = { roots: [URI.file(root)], isCurrent: () => true };
		const signal = new AbortController().signal;
		const queries = [{ file: createHash('sha256').update('main.ts').digest('hex') }];
		assert.deepEqual(await captureGitBaseline(scope, signal, original.repository), original);
		const inputs = await captureGitInputs(scope, signal, queries, original.repository);
		assert.deepEqual(inputs.baseline, original);
		assert.ok(inputs.matches[0]);

		// A different .git at the same path must fail before even the check for
		// shared index storage, which would otherwise reject this fixture.
		await rename(metadata(), path('previous'));
		await initialize();
		await writeFile(metadata('sharedindex.fixture'), '');
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
		const mismatch = { ok: false, reason: 'repositoryMismatch' };
		assert.deepEqual(await captureGitBaseline(scope, signal, original.repository), mismatch);
		assert.deepEqual(await captureGitInputs(scope, signal, queries, original.repository), { baseline: mismatch, matches: [] });
	});

	test('refuses malformed repository digests instead of treating them as unbound captures', async () => {
		const scope = { roots: [URI.file(root)], isCurrent: () => assert.fail('malformed identity must be rejected before accessing the scope') };
		const signal = new AbortController().signal;
		const denied = { ok: false, reason: 'scope' };
		for (const value of ['', root, '0'.repeat(63), 'A'.repeat(64), 'a'.repeat(64) + '\n']) {
			assert.deepEqual(await captureGitBaseline(scope, signal, value), denied);
			assert.deepEqual(await captureGitInputs(scope, signal, [], value), { baseline: denied, matches: [] });
		}
	});

	test('recognizes same-byte replacement of a clean file independently of saved edits and modes', async () => {
		await prepare({ 'main.ts': 'original', 'sibling.ts': 'clean' });
		const initial = success(await capture());
		await writeFile(path('main.ts'), 'edited');
		const edited = success(await capture());
		assert.equal(edited.sourceIdentity, initial.sourceIdentity);
		assert.notEqual(edited.fingerprint, initial.fingerprint);
		await chmod(path('main.ts'), 0o755);
		const executable = success(await capture());
		assert.equal(executable.sourceIdentity, initial.sourceIdentity);
		assert.notEqual(executable.fingerprint, edited.fingerprint);
		await writeFile(path('replacement.ts'), 'clean');
		await rename(path('replacement.ts'), path('sibling.ts'));
		const replaced = success(await capture());
		assert.notEqual(replaced.sourceIdentity, executable.sourceIdentity);
		assert.deepEqual(replaced, { ...executable, sourceIdentity: replaced.sourceIdentity });
	});

	test('tracks the union of HEAD and index paths including tombstones, independent of the commit id', async () => {
		await prepare();
		const initial = success(await capture());
		await moveHead(git(['rev-parse', 'HEAD^{tree}']).toString().trim(), 'same tree');
		const moved = success(await capture());
		assert.notEqual(moved.commit, initial.commit);
		assert.equal(moved.sourceIdentity, initial.sourceIdentity);
		// main.ts remains in the index and on disk. Only HEAD introduces a
		// second, deleted path, whose absence is part of the source evidence.
		const tree = await object('tree', Buffer.concat([Buffer.from('100644 absent.ts\0'), Buffer.from(await object('blob', 'removed'), 'hex')]));
		await moveHead(tree, 'different tree');
		const changed = success(await capture());
		assert.equal(changed.index, initial.index);
		assert.notEqual(changed.sourceIdentity, initial.sourceIdentity);
	});

	test('distinguishes an actual permission denial from a deleted file and discards earlier matches', async function () {
		await prepare({ 'early.ts': 'available', 'main.ts': 'restricted' });
		const original = success(await capture());
		const file = path('main.ts');
		const mode = (await stat(file)).mode & 0o777;
		await chmod(file, 0);
		try {
			const denied = await readFile(file).then(() => false, error => {
				assert.match(error.code, /^(EACCES|EPERM)$/);
				return true;
			});
			if (!denied) { this.skip(); }
			const scope = { roots: [URI.file(root)], isCurrent: () => true };
			const signal = new AbortController().signal;
			const queries = [{ file: createHash('sha256').update('early.ts').digest('hex') }];
			const failure = { ok: false, reason: 'permission' };
			assert.deepEqual(await captureGitBaseline(scope, signal, original.repository), failure);
			assert.deepEqual(await captureGitInputs(scope, signal, queries, original.repository), { baseline: failure, matches: [] });
		} finally { await chmod(file, mode); }
	});

	test('distinguishes staged additions, subsequent saved edits and deletions from index-only changes', async () => {
		await prepare();
		const initial = success(await capture());
		await stage('main.ts', 'staged');
		await stage('added.ts', 'new');
		const staged = success(await capture());
		assert.deepEqual([staged.tracked, staged.staged, staged.changed], [2, 2, 2]);
		assert.notEqual(staged.fingerprint, initial.fingerprint);
		assert.notEqual(staged.sourceIdentity, initial.sourceIdentity);
		assert.notEqual(staged.index, initial.index);
		await writeFile(path('main.ts'), 'edited');
		const edited = success(await capture());
		assert.notEqual(edited.fingerprint, staged.fingerprint);
		assert.equal(edited.sourceIdentity, staged.sourceIdentity);
		assert.equal(edited.index, staged.index);
		await stage('main.ts', 'edited');
		const restaged = success(await capture());
		assert.equal(restaged.fingerprint, edited.fingerprint);
		assert.equal(restaged.sourceIdentity, edited.sourceIdentity);
		assert.notEqual(restaged.index, edited.index);
		await unlink(path('main.ts'));
		const deleted = success(await capture());
		assert.notEqual(deleted.fingerprint, edited.fingerprint);
		assert.notEqual(deleted.sourceIdentity, restaged.sourceIdentity);
		assert.equal(deleted.changed, 2);
		git(['update-index', '--remove', 'main.ts']);
		const removed = success(await capture());
		assert.equal(removed.fingerprint, deleted.fingerprint);
		assert.equal(removed.sourceIdentity, deleted.sourceIdentity);
		assert.equal(removed.tracked, 1);
		assert.notEqual(removed.index, deleted.index);
	});

	test('counts excluded artifacts without reading untracked contents and protects sensitive names', async () => {
		await prepare({ '.gitignore': 'cache/\n.env\n', 'main.ts': 'first' });
		const before = success(await capture());
		await mkdir(path('cache'));
		await writeFile(path('cache', 'out'), 'derived');
		const ignored = success(await capture());
		assert.equal(ignored.ignored, 1);
		assert.equal(ignored.fingerprint, before.fingerprint);
		assert.equal(ignored.sourceIdentity, before.sourceIdentity);
		await writeFile(path('untracked.ts'), 'draft', { mode: 0 });
		const queries = ['main.ts', 'untracked.ts', 'cache/out'].map(name => ({ file: createHash('sha256').update(name).digest('hex') }));
		const result = await captureGitInputs({ roots: [URI.file(root)], isCurrent: () => true }, new AbortController().signal, queries);
		assert.deepEqual(result.baseline, { ...ignored, untracked: 1 });
		assert.ok(result.matches[0]);
		assert.deepEqual(result.matches.slice(1), [null, null]);
		assert.doesNotMatch(JSON.stringify(result), /untracked\.ts|draft|cache\/out/);
		await writeFile(path('.env'), 'protected');
		assert.deepEqual(await capture(), { ok: false, reason: 'sensitive' });
	});

	test('will not treat a recreated staged deletion as an unrelated excluded file', async () => {
		await prepare({ 'main.ts': 'first' });
		git(['update-index', '--force-remove', 'main.ts']);
		assert.deepEqual(await capture(), { ok: false, reason: 'untracked' });
	});

	test('never returns metadata or body for protected tracked sources', async () => {
		await prepare({ 'token.key': 'fixture protected text' });
		assert.deepEqual(await capture(), { ok: false, reason: 'sensitive' });
	});

	test('excludes internal session data while treating tracked studio records as sensitive', async () => {
		await prepare();
		const before = success(await capture());
		await mkdir(path('.ai-studio'));
		await writeFile(path('.ai-studio', 'secret-session'), 'private fixture');
		assert.deepEqual(await capture(), before);
		await stage('.ai-studio/record', 'tracked history');
		assert.deepEqual(await capture(), { ok: false, reason: 'sensitive' });
	});

	test('refuses missing repositories, empty branches, non-local roots and revoked permissions', async () => {
		assert.deepEqual(await capture(), { ok: false, reason: 'notRepository' });
		await initialize();
		assert.deepEqual(await capture(), { ok: false, reason: 'noCommit' });
		const uri = URI.file(root);
		for (const roots of [[], [uri, uri], [uri.with({ scheme: 'vscode-remote' })], [uri.with({ fragment: 'x' })]]) {
			assert.deepEqual(await capture(roots), { ok: false, reason: 'scope' });
		}
		assert.deepEqual(await capture(undefined, () => false), { ok: false, reason: 'scope' });
		let calls = 0;
		assert.deepEqual(await capture(undefined, () => ++calls < 5), { ok: false, reason: 'scope' });
		assert.deepEqual(await capture(undefined, undefined, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
	});

	test('refuses redirected repositories and includes without consulting a different checkout', async () => {
		await prepare();
		await appendFile(metadata('config'), '[include]\npath = ./other\n');
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
		await rename(metadata(), path('kept'));
		await writeFile(metadata(), 'gitdir: kept\n');
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
		await unlink(metadata());
		await symlink('kept', metadata());
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
	});

	test('does not accept missing staged objects or shared index storage', async () => {
		await prepare();
		await stage('added.ts', 'staged');
		const oid = git(['rev-parse', ':added.ts']).toString().trim();
		await unlink(metadata('objects', oid.slice(0, 2), oid.slice(2)));
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
		await object('blob', 'staged');
		await writeFile(metadata('sharedindex.fixture'), 'private fixture');
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
	});

	test('does not run project hooks, file monitors, filters, text conversion or external diff', async () => {
		await prepare({ '.gitattributes': '*.ts filter=fixture diff=fixture\n', 'main.ts': 'original' });
		await writeFile(metadata('marker'), '#!/bin/sh\n: > .git/executed\nexit 1\n', { mode: 0o700 });
		await mkdir(metadata('hooks'));
		await symlink('../marker', metadata('hooks', 'post-index-change'));
		await appendFile(metadata('config'), [
			'[core]', 'fsmonitor = ./.git/marker', 'hooksPath = .git/hooks',
			'[filter "fixture"]', 'clean = ./.git/marker', 'smudge = ./.git/marker', 'required = true',
			'[diff]', 'external = ./.git/marker', '[diff "fixture"]', 'command = ./.git/marker', 'textconv = ./.git/marker', '',
		].join('\n'));
		await writeFile(path('main.ts'), 'edited');
		const result = success(await capture());
		assert.equal(result.changed, 1);
		assert.equal((await readdir(metadata())).includes('executed'), false);
	});

	test('blocks unmerged and skip-worktree index entries', async () => {
		await prepare();
		git(['update-index', '--skip-worktree', 'main.ts']);
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
		git(['update-index', '--no-skip-worktree', 'main.ts']);
		const oid = await object('blob', 'side one');
		git(['update-index', '--index-info'], '0 ' + '0'.repeat(40) + '\tmain.ts\n100644 ' + oid + ' 2\tmain.ts\n');
		assert.deepEqual(await capture(), { ok: false, reason: 'conflict' });
	});

	test('checks hard links, symlinks and file budget before consuming file bytes', async () => {
		await prepare({ 'main.ts': 'before', 'sibling.ts': 'after' });
		await unlink(path('main.ts'));
		await link(path('sibling.ts'), path('main.ts'));
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
		await unlink(path('main.ts'));
		await symlink('sibling.ts', path('main.ts'));
		assert.deepEqual(await capture(), { ok: false, reason: 'unsafe' });
		await unlink(path('main.ts'));
		await writeFile(path('main.ts'), Buffer.alloc(4 * 1024 * 1024 + 1));
		assert.deepEqual(await capture(), { ok: false, reason: 'tooLarge' });
	});
});
