/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { GitBaseline } from '../../../src/vs/platform/ai/common/gitBaseline.js';
import { captureGitBaseline } from '../../../src/vs/platform/ai/node/gitBaseline.js';

type Evidence = Extract<GitBaseline, { ok: true }>;

// Private synthetic repositories only. Nothing in the fixture accepts a project
// path or a historical file list, registers worktrees or invokes a checkout.
suite('Independent copies of authorized Git baseline fixtures', () => {
	let base: string, source: string;
	let allowed: boolean;
	const copies = new Map<string, Evidence>();
	const maxFiles = 32;
	const maxFile = 64 * 1024;
	const maxBytes = 256 * 1024;
	const capture = (root: string, repository?: string) => captureGitBaseline(
		{ roots: [URI.file(root)], isCurrent: () => allowed }, new AbortController().signal, repository);
	const git = (root: string, args: string[], input?: string | Buffer) => {
		assert.equal(dirname(root), base);
		assert.ok(allowed);
		return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
			cwd: root, shell: false, timeout: 5000, maxBuffer: maxBytes + 4096, stdio: 'pipe', input,
			env: {
				PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
				GIT_DIR: join(root, '.git'), GIT_WORK_TREE: root, GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1',
			},
		});
	};
	const oid = (root: string, args: string[], input?: string | Buffer) => git(root, args, input).toString().trim();
	const stage = (root: string, name: string, data: string | Buffer, mode = '100644') =>
		git(root, ['update-index', '--add', '--cacheinfo', mode, oid(root, ['hash-object', '-w', '--stdin'], data), name]);

	async function evidence(root: string): Promise<Evidence> {
		const value = await capture(root);
		assert.equal(value.ok, true, value.ok ? '' : value.reason);
		assert.ok(value.sourceIdentity);
		return value;
	}

	function setHead(tree: string, label: string) {
		const author = 'Fixture <fixture@example.invalid> 1234567890 +0000\n';
		const commit = oid(source, ['hash-object', '-t', 'commit', '-w', '--stdin'],
			'tree ' + tree + '\nauthor ' + author + 'committer ' + author + '\n' + label + '\n');
		git(source, ['update-ref', 'HEAD', commit]);
	}

	async function fixture(prefix: string): Promise<string> {
		const root = await mkdtemp(join(base, prefix));
		git(root, ['init', '--quiet', '--template=', '--initial-branch=main']);
		return root;
	}

	async function save(root: string, name: string, data: string | Buffer, mode = 0o644) {
		const file = join(root, name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, data, { flag: 'wx', mode });
		await chmod(file, mode);
	}

	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		allowed = true;
		copies.clear();
		base = await realpath(await mkdtemp(join(tmpdir(), 'studio 还原 fixture-')));
		source = await fixture('source-');
		for (const [name, text] of [['.gitignore', 'cache/\n'], ['src/parser.ts', 'fixture at HEAD'], ['src/工具/空 文件.ts', '']]) {
			stage(source, name, text);
			await save(source, name, text);
		}
		setHead(oid(source, ['write-tree']), 'initial');
		stage(source, 'src/parser.ts', 'staged text');
		await writeFile(join(source, 'src/parser.ts'), 'saved after staging');
		stage(source, 'added.ts', 'staged addition');
		await save(source, 'added.ts', 'saved addition');
		await save(source, 'cache/ignored.ts', 'excluded build artifact');
		await save(source, '.ai-studio/history', 'excluded fixture history');
	});
	// Even the test that retains a dirty copy lives entirely under this private temporary parent.
	teardown(async () => { if (base) { await rm(base, { recursive: true, force: true }); } });

	const unchanged = async (root: string, expected: Evidence) =>
		!!expected.sourceIdentity && allowed && isDeepStrictEqual(await capture(root, expected.repository), expected);
	const portable = ({ commit, index, fingerprint }: Evidence) => ({ commit, index, fingerprint });

	async function copyCurrent(expected: Evidence, afterRead?: () => Promise<void>): Promise<string | undefined> {
		if (expected.tracked > maxFiles || !await unchanged(source, expected)) { return undefined; }
		const index = git(source, ['ls-files', '--stage', '-z']);
		const paths = new Map<string, { data: Buffer; mode: number }>();
		const objects = new Set([expected.commit, oid(source, ['rev-parse', 'HEAD^{tree}'])]);
		let remaining = maxBytes;
		for (const record of index.toString().split('\0').filter(Boolean)) {
			const match = /^100(?:644|755) ([0-9a-f]{40}) 0\t(.+)$/.exec(record);
			if (!allowed || !match || paths.size >= maxFiles) { return undefined; }
			const [, id, name] = match;
			if (name.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) { return undefined; }
			// Read only the saved file. In particular, an index entry never
			// supplies missing disk contents, even for a staged addition.
			const file = await open(join(source, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
				.catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') { throw error; } return undefined; });
			if (!file) { return undefined; }
			try {
				const info = await file.stat();
				if (!allowed || !info.isFile() || info.nlink !== 1 || info.size > Math.min(remaining, maxFile)) { return undefined; }
				const data = Buffer.alloc(info.size + 1);
				if ((await file.read(data, 0, data.length, 0)).bytesRead !== info.size) { return undefined; }
				remaining -= info.size;
				paths.set(name, { data: data.subarray(0, info.size), mode: info.mode & 0o777 });
				objects.add(id);
			} finally { await file.close(); }
		}
		if (!allowed || paths.size !== expected.tracked) { return undefined; }
		// Enumerate this synthetic commit's trees and blobs only. Reject
		// staged deletions before asking Git for any object contents.
		for (const record of git(source, ['ls-tree', '-rtz', 'HEAD']).toString().split('\0').filter(Boolean)) {
			const match = /^\d{6} (blob|tree) ([0-9a-f]{40})\t(.+)$/.exec(record);
			if (!match || (match[1] === 'blob' && !paths.has(match[3]))) { return undefined; }
			objects.add(match[2]);
		}
		const ids = [...objects].join('\n') + '\n';
		const sizes = git(source, ['cat-file', '--batch-check=%(objectsize)'], ids).toString().trim().split('\n').map(Number);
		if (sizes.length !== objects.size) { return undefined; }
		for (const size of sizes) {
			if (!Number.isSafeInteger(size) || size < 0 || size > Math.min(remaining, maxFile)) { return undefined; }
			remaining -= size;
		}
		await afterRead?.();
		if (!await unchanged(source, expected)) { return undefined; }
		// Transfer the bounded object set in memory. No shared object store,
		// clone, config, refs, ignored files or unrelated history are copied.
		const pack = git(source, ['pack-objects', '--stdout'], ids);
		if (!await unchanged(source, expected)) { return undefined; }
		const target = await fixture('independent-');
		try {
			git(target, ['unpack-objects', '-q'], pack);
			git(target, ['update-ref', 'HEAD', expected.commit]);
			git(target, ['update-index', '-z', '--index-info'], index);
			for (const [name, file] of paths) {
				if (!allowed) { return undefined; }
				await save(target, name, file.data, file.mode);
			}
			const actual = await evidence(target);
			assert.deepEqual(portable(actual), portable(expected));
			if (!await unchanged(source, expected)) { return undefined; }
			copies.set(target, actual);
			return target;
		} finally {
			if (!copies.has(target)) { await rm(target, { recursive: true, force: true }); }
		}
	}

	async function release(root: string): Promise<boolean> {
		const start = copies.get(root);
		if (!start || !await unchanged(root, start)) { return false; }
		// An ignored or internal file may be a new result even when the
		// tracked fingerprint and the ordinary ignored count both match.
		if (git(root, ['ls-files', '--others', '-z']).length) { return false; }
		copies.delete(root);
		await rm(root, { recursive: true });
		return true;
	}

	test('independent roots preserve the dynamic index, saved bytes and modes, excluding ignored artifacts', async () => {
		await save(source, 'src/未跟踪.ts', 'only in source');
		const extras = ['data/字节.bin', 'bin/可执行 文件', 'src/解析/third.ts'];
		for (const [i, name] of extras.entries()) {
			stage(source, name, 'staged-' + i, i === 2 ? '100755' : '100644');
			await save(source, name, Buffer.from([i, 0, 255, 13, 10]), i === 1 ? 0o755 : 0o644);
		}
		const before = await evidence(source);
		assert.deepEqual([before.tracked, before.staged, before.changed, before.ignored], [7, 5, 5, 1]);
		assert.equal(before.untracked, 1);
		const sourceIndex = await readFile(join(source, '.git/index'));
		const first = await copyCurrent(before), second = await copyCurrent(before);
		assert.ok(first && second && first !== second);
		const a = await evidence(first), b = await evidence(second);
		assert.equal(new Set([before.repository, a.repository, b.repository]).size, 3);
		assert.deepEqual(await capture(source, a.repository), { ok: false, reason: 'repositoryMismatch' });
		assert.equal(await copyCurrent({ ...before, repository: b.repository }), undefined);
		for (const root of [first, second]) {
			const replica = await evidence(root);
			assert.deepEqual(portable(replica), portable(before));
			assert.equal(replica.ignored, 0);
			assert.equal(await readFile(join(root, 'src/parser.ts'), 'utf8'), 'saved after staging');
			assert.equal(git(root, ['cat-file', 'blob', ':src/parser.ts']).toString(), 'staged text');
			assert.equal(git(root, ['cat-file', 'blob', ':added.ts']).toString(), 'staged addition');
			assert.equal(await readFile(join(root, 'added.ts'), 'utf8'), 'saved addition');
			assert.equal((await stat(join(root, 'src/工具/空 文件.ts'))).size, 0);
			for (const [i, name] of extras.entries()) {
				assert.deepEqual(await readFile(join(root, name)), Buffer.from([i, 0, 255, 13, 10]));
				assert.equal((await stat(join(root, name))).mode & 0o777, i === 1 ? 0o755 : 0o644);
				assert.equal(git(root, ['cat-file', 'blob', ':' + name]).toString(), 'staged-' + i);
			}
			assert.equal(replica.untracked, undefined);
			for (const name of ['.ai-studio', 'cache', 'src/未跟踪.ts', '.git/objects/info/alternates']) {
				await assert.rejects(stat(join(root, name)), { code: 'ENOENT' });
			}
		}
		await writeFile(join(first, 'src/parser.ts'), 'only in first');
		assert.notEqual((await evidence(first)).fingerprint, a.fingerprint);
		assert.deepEqual(await evidence(second), b);
		assert.equal(await release(source), false);
		assert.equal(await release(first), false);
		assert.equal(await readFile(join(first, 'src/parser.ts'), 'utf8'), 'only in first');
		assert.equal(await release(second), true);
		await assert.rejects(stat(second), { code: 'ENOENT' });
		assert.deepEqual(await evidence(source), before);
		assert.equal(await readFile(join(source, 'src/未跟踪.ts'), 'utf8'), 'only in source');
		assert.deepEqual(await readFile(join(source, '.git/index')), sourceIndex);
		assert.equal((await readdir(join(source, '.git'))).includes('worktrees'), false);
	});

	test('changed HEAD, index and legacy records without source identities cannot authorize copies', async () => {
		const before = await evidence(source);
		const { sourceIdentity, ...legacy } = before;
		assert.ok(sourceIdentity);
		assert.equal(await copyCurrent(legacy), undefined);
		setHead(oid(source, ['rev-parse', 'HEAD^{tree}']), 'moved');
		const moved = await evidence(source);
		assert.notEqual(moved.commit, before.commit);
		assert.equal(moved.index, before.index);
		assert.equal(moved.fingerprint, before.fingerprint);
		assert.equal(await copyCurrent(before), undefined);
		stage(source, 'added.ts', 'different staged contents');
		const staged = await evidence(source);
		assert.notEqual(staged.index, moved.index);
		assert.equal(staged.fingerprint, moved.fingerprint);
		assert.equal(await copyCurrent(moved), undefined);
		assert.deepEqual(await readdir(base), [basename(source)]);
	});

	test('rejects missing saved sources even if the deletion itself has a fresh fingerprint', async () => {
		const before = await evidence(source);
		const originalIndex = await readFile(join(source, '.git/index'));
		await unlink(join(source, 'src/parser.ts'));
		assert.equal(await copyCurrent(before), undefined);
		assert.equal(await copyCurrent(await evidence(source)), undefined);
		await assert.rejects(stat(join(source, 'src/parser.ts')), { code: 'ENOENT' });
		assert.deepEqual(await readFile(join(source, '.git/index')), originalIndex);
		git(source, ['update-index', '--remove', 'src/parser.ts']);
		assert.equal(await copyCurrent(await evidence(source)), undefined);
		assert.deepEqual(await readdir(base), [basename(source)]);
		assert.doesNotMatch(JSON.stringify(before), /parser|staged text|saved after staging|staged addition|saved addition/);
	});

	test('deleting a staged addition or replacing a file with identical bytes during copying invalidates all reads', async () => {
		const before = await evidence(source);
		const file = join(source, 'src/parser.ts');
		const replacement = join(source, 'replacement.ts');
		assert.equal(await copyCurrent(before, async () => {
			await save(source, 'replacement.ts', await readFile(file));
			await rename(replacement, file);
		}), undefined);
		const swapped = await evidence(source);
		assert.deepEqual(portable(swapped), portable(before));
		assert.notEqual(swapped.sourceIdentity, before.sourceIdentity);
		assert.equal(await copyCurrent(swapped, () => unlink(join(source, 'added.ts'))), undefined);
		assert.equal(await copyCurrent(await evidence(source)), undefined);
		assert.deepEqual(await readdir(base), [basename(source)]);
	});

	test('revoking access before or during the read prevents publication', async () => {
		const before = await evidence(source);
		const file = join(source, 'src/parser.ts');
		assert.equal(await copyCurrent(before, () => chmod(file, 0o755)), undefined);
		await chmod(file, 0o644);
		assert.deepEqual(await evidence(source), before);
		assert.equal(await copyCurrent(before, async () => { allowed = false; }), undefined);
		assert.deepEqual(await capture(source), { ok: false, reason: 'scope' });
		assert.equal(await copyCurrent(before), undefined);
		assert.deepEqual(await readdir(base), [basename(source)]);
	});

	test('limits apply separately to saved, staged and aggregate bytes and tracked file count', async () => {
		const large = Buffer.alloc(maxFile + 1, 65);
		const file = join(source, 'added.ts');
		await writeFile(file, large);
		assert.equal(await copyCurrent(await evidence(source)), undefined);
		await writeFile(file, 'small');
		stage(source, 'added.ts', large);
		assert.equal(await copyCurrent(await evidence(source)), undefined);
		stage(source, 'added.ts', 'small');
		const largeFiles = ['one.ts', 'two.ts', 'three.ts', 'four.ts'];
		for (const name of largeFiles) {
			stage(source, name, name);
			await save(source, name, large.subarray(1));
		}
		assert.equal(await copyCurrent(await evidence(source)), undefined);
		for (const name of largeFiles) { await writeFile(join(source, name), name); }
		const names = Array.from({ length: maxFiles }, (_, i) => 'many/' + i + '.ts');
		const id = oid(source, ['hash-object', '-w', '--stdin'], 'x');
		git(source, ['update-index', '-z', '--index-info'], names.map(name => '100644 ' + id + ' 0\t' + name + '\0').join(''));
		for (const name of names) { await save(source, name, 'x'); }
		const many = await evidence(source);
		assert.ok(many.tracked > maxFiles);
		assert.equal(await copyCurrent(many), undefined);
		assert.deepEqual(await readdir(base), [basename(source)]);
	});

	test('cleanup preserves index-only changes, added results and copies whose authorization expired', async () => {
		const root = await copyCurrent(await evidence(source));
		assert.ok(root);
		const before = await evidence(root);
		stage(root, 'added.ts', 'new index result');
		assert.equal((await evidence(root)).fingerprint, before.fingerprint);
		assert.equal(await release(root), false);
		assert.equal(git(root, ['cat-file', 'blob', ':added.ts']).toString(), 'new index result');
		stage(root, 'added.ts', 'staged addition');
		assert.deepEqual(await evidence(root), before);
		await save(root, 'fresh.ts', 'new untracked result');
		assert.equal(await release(root), false);
		assert.equal(await readFile(join(root, 'fresh.ts'), 'utf8'), 'new untracked result');
		await unlink(join(root, 'fresh.ts'));
		await save(root, '.ai-studio/result', 'new result');
		assert.deepEqual(await evidence(root), before);
		assert.equal(await release(root), false);
		assert.equal(await readFile(join(root, '.ai-studio/result'), 'utf8'), 'new result');
		await unlink(join(root, '.ai-studio/result'));
		allowed = false;
		assert.equal(await release(root), false);
		allowed = true;
		assert.equal(await release(root), true);
	});
});
