/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hasKey } from '../../../src/vs/base/common/types.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { nativeFileLimit, type NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { createCheckoutFile, isNativeAIFileAvailable, probeNativeAIFile, probeNativeAIFileParent, readBoundNativeAIFile, readNativeAIFile, removeNativeAIFile, writeNativeAIFile, type NativeFileResult, type NativeFileRevision } from '../../../src/vs/platform/ai/node/nativeFile.js';
import { operateWorkspaceFile } from '../../../src/vs/platform/ai/node/workspaceFile.js';

const executable = resolve('.build', 'ai-file', 'ai-file-win32-x64.exe');
const invalid = { ok: false, reason: 'invalidTarget' };
const changed = { ok: false, reason: 'identityChanged' };
const stale = { ok: false, reason: 'versionChanged' };
const occupied = { ok: false, reason: 'alreadyExists' };
const cancelled = { ok: false, reason: 'cancelled' };
const large = { ok: false, reason: 'tooLarge' };
const missing = { ok: false, reason: 'notFound' };
const token = /^[0-9a-f]{64}$/;

function saved(result: NativeFileResult, bytes: Buffer): NativeFileRevision {
	assert.equal(result.ok, true);
	assert.match(result.identity, token);
	assert.match(result.version, token);
	assert.deepEqual(result.bytes, new Uint8Array(bytes));
	return { identity: result.identity, version: result.version };
}

async function approve(root: string, name: string) {
	const result = await probeNativeAIFileParent(root, name);
	assert.equal(result.ok, true);
	assert.match(result.parentIdentity, token);
	assert.deepEqual(Object.keys(result).sort(), ['ok', 'parentIdentity']);
	return { create: true, parentIdentity: result.parentIdentity } as const;
}

async function probe(root: string, name: string) {
	const result = await probeNativeAIFile(root, name);
	assert.equal(result.ok, true);
	assert.match(result.binding, token);
	assert.deepEqual(Object.keys(result).sort(), ['binding', 'ok']);
	return result.binding;
}

suite('Windows x64 native AI files on local NTFS', () => {
	let root: string;
	const name = '目录 with spaces/解析器 🌐.ts';
	const binary = Buffer.from([0, 0x1a, 10, 13, 10, 255, 0]);
	const read = (path: string, limit = nativeFileLimit) => readNativeAIFile(root, path, limit);
	const create = (path: string, bytes = binary) => writeNativeAIFile(root, path, bytes, { create: true });

	setup(async function () {
		if (process.platform !== 'win32' || process.arch !== 'x64') { this.skip(); }
		// On the target runner a missing binary or unavailable filesystem is a failure.
		assert.equal(await isNativeAIFileAvailable(executable), true);
		root = await realpath(await mkdtemp(join(tmpdir(), 'studio 甲乙-')));
	});

	teardown(async () => {
		if (root) { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
	});

	test('probes metadata only, preserves arbitrary bytes on both pipes and removes the exact preimage', async () => {
		const expected = await approve(root, name);
		assert.deepEqual(await readdir(root), []);
		const created = await writeNativeAIFile(root, name, binary, expected);
		const original = saved(created, binary);
		assert.deepEqual(await read(name, binary.length), created);
		assert.deepEqual(await read(name, binary.length - 1), large);
		const binding = await probe(root, name);
		assert.equal(await probe(root, name), binding);
		assert.notEqual(binding, original.identity);
		assert.deepEqual(await readBoundNativeAIFile(root, name, binding, binary.length - 1), large);
		assert.deepEqual(await readBoundNativeAIFile(root, name, binding, binary.length), created);
		assert.deepEqual(await readBoundNativeAIFile(root, name, original.identity, binary.length), changed);
		assert.deepEqual(await removeNativeAIFile(root, name, original), created);
		assert.deepEqual(await read(name), missing);
		assert.deepEqual(await removeNativeAIFile(root, name, original), missing);
		assert.deepEqual(await readdir(join(root, '目录 with spaces')), []);
		const empty = await create(name, Buffer.alloc(0));
		assert.deepEqual(await readBoundNativeAIFile(root, name, await probe(root, name), 0), empty);
		assert.deepEqual(await removeNativeAIFile(root, name, saved(empty, Buffer.alloc(0))), empty);
	});

	test('two independent saves invalidate both prior revisions, then only the current revision may update or remove', async () => {
		const path = join(root, name);
		const initial = saved(await create(name), binary);
		const binding = await probe(root, name);
		const firstSave = Buffer.from('first save\r\n');
		const secondSave = Buffer.from('later save\r\n');
		await writeFile(path, firstSave);
		const first = saved(await read(name), firstSave);
		await writeFile(path, secondSave);
		const second = saved(await read(name), secondSave);
		assert.equal(new Set([initial.identity, first.identity, second.identity]).size, 1);
		assert.equal(new Set([initial.version, first.version, second.version]).size, 3);
		assert.deepEqual(await readBoundNativeAIFile(root, name, binding, nativeFileLimit), changed);
		for (const old of [initial, first, { ...second, version: 'f'.repeat(64) }]) {
			assert.deepEqual(await writeNativeAIFile(root, name, binary, old), stale);
			assert.deepEqual(await removeNativeAIFile(root, name, old), stale);
			assert.deepEqual(await readFile(path), secondSave);
		}
		const result = await writeNativeAIFile(root, name, binary, second);
		const revision = saved(result, binary);
		assert.equal(revision.identity, second.identity);
		assert.deepEqual(await read(name), result);
		assert.deepEqual(await removeNativeAIFile(root, name, second), stale);
		const shorter = await writeNativeAIFile(root, name, Buffer.alloc(0), revision);
		assert.deepEqual(await read(name, 0), shorter);
		assert.deepEqual(await removeNativeAIFile(root, name, saved(shorter, Buffer.alloc(0))), shorter);
	});

	test('an approval binds the exact root, relative name and existing parent chain including a missing prefix', async () => {
		await mkdir(join(root, 'src'));
		const path = 'src/sub/created';
		const original = await approve(root, path);
		assert.deepEqual(await writeNativeAIFile(root, 'src/sub/other', binary, original), changed);
		assert.deepEqual(await writeNativeAIFile(join(root, 'src'), 'sub/created', binary, original), changed);
		assert.deepEqual(await readdir(join(root, 'src')), []);
		await rename(join(root, 'src'), join(root, 'old'));
		await mkdir(join(root, 'src'));
		assert.deepEqual(await writeNativeAIFile(root, path, binary, original), changed);
		const updated = await approve(root, path);
		await mkdir(join(root, 'src/sub'));
		assert.deepEqual(await writeNativeAIFile(root, path, binary, updated), changed);
		const last = await approve(root, path);
		await writeFile(join(root, path), 'user');
		assert.deepEqual(await writeNativeAIFile(root, path, binary, last), occupied);
		assert.deepEqual(await probeNativeAIFileParent(root, path), occupied);
		assert.equal(await readFile(join(root, path), 'utf8'), 'user');
		assert.deepEqual(await readdir(join(root, 'old')), []);
	});

	test('two writers using the same approval cannot replace each other, even with different lengths', async () => {
		const path = 'answer.txt';
		const expected = await approve(root, path);
		const proposals = [Buffer.from('a'), Buffer.alloc(128 * 1024, 0xc3)];
		const results = await Promise.all(proposals.map(bytes => writeNativeAIFile(root, path, bytes, expected)));
		assert.equal(results.filter(result => result.ok).length, 1);
		const winner = results.findIndex(result => result.ok);
		saved(results[winner], proposals[winner]);
		assert.deepEqual(await read(path), results[winner]);
		assert.deepEqual(await readFile(join(root, path)), proposals[winner]);
		assert.deepEqual(await readdir(root), [path]);
	});

	test('rejects a rename, a replaced parent holding the original file, and an independent same-byte replacement', async () => {
		const original = saved(await create('dir/file'), binary);
		const binding = await probe(root, 'dir/file');
		const refused = async (path: string, previous: NativeFileRevision, probeBinding: string) => {
			assert.deepEqual(await readBoundNativeAIFile(root, path, probeBinding, binary.length), changed);
			assert.deepEqual(await writeNativeAIFile(root, path, Buffer.from('agent'), previous), changed);
			assert.deepEqual(await removeNativeAIFile(root, path, previous), changed);
			assert.deepEqual(await readFile(join(root, path)), binary);
		};
		await rename(join(root, 'dir/file'), join(root, 'dir/renamed'));
		await refused('dir/renamed', original, binding);
		await rename(join(root, 'dir'), join(root, 'previous'));
		await mkdir(join(root, 'dir'));
		await rename(join(root, 'previous/renamed'), join(root, 'dir/file'));
		await refused('dir/file', original, binding);
		const current = saved(await read('dir/file'), binary);
		const next = await probe(root, 'dir/file');
		await rename(join(root, 'dir/file'), join(root, 'previous/old'));
		await writeFile(join(root, 'dir/file'), binary);
		await refused('dir/file', current, next);
		assert.deepEqual(await readFile(join(root, 'previous/old')), binary);
	});

	test('refuses junctions and multiply linked files without reading, mutating or deleting the other root', async () => {
		const left = join(root, '甲');
		const right = join(root, '乙');
		await mkdir(left);
		await mkdir(right);
		const path = join(right, 'kept');
		await writeFile(path, binary);
		const original = saved(await readNativeAIFile(right, 'kept', binary.length), binary);
		const binding = await probe(right, 'kept');
		await symlink(right, join(left, 'alias'), 'junction');
		const blocked = async (base: string, path: string) => {
			assert.deepEqual(await readNativeAIFile(base, path, binary.length), invalid);
			assert.deepEqual(await probeNativeAIFile(base, path), invalid);
			assert.deepEqual(await readBoundNativeAIFile(base, path, binding, binary.length), invalid);
			assert.deepEqual(await writeNativeAIFile(base, path, Buffer.from('other'), original), invalid);
			assert.deepEqual(await removeNativeAIFile(base, path, original), invalid);
		};
		await blocked(left, 'alias/kept');
		await blocked(join(left, 'alias'), 'kept');
		assert.deepEqual(await probeNativeAIFileParent(left, 'alias/created'), invalid);
		assert.deepEqual(await writeNativeAIFile(left, 'alias/created', binary, { create: true }), invalid);
		await link(path, join(left, 'linked'));
		await blocked(left, 'linked');
		await blocked(right, 'kept');
		assert.deepEqual(await readdir(right), ['kept']);
		assert.deepEqual(await readFile(path), binary);
	});

	test('workspace requests distinguish sibling roots, preserve drive-letter equivalence and require a creation approval', async () => {
		const left = join(root, '甲');
		const right = join(root, '乙');
		await mkdir(left);
		await mkdir(right);
		const input = { requestId: '3f791f98-b55a-4d54-86e2-a2b18b62af58', path: 'same.ts', root: right };
		const roots = [URI.file(left), URI.file(right)];
		const invoke = (request: NativeFileRequest, allowed = roots) => operateWorkspaceFile(allowed, request, executable, new AbortController().signal);
		const parent = { ...input, operation: 'probeParent' } as const;
		const leftPath = join(left, input.path);
		await writeFile(leftPath, binary);
		for (const allowed of [[roots[0]], [roots[1].with({ scheme: 'vscode-remote' })], [roots[1].with({ authority: 'server' })]]) {
			assert.deepEqual(await invoke(parent, allowed), invalid);
		}
		const approved = await approve(right, input.path);
		assert.deepEqual(await invoke({ ...parent, root: right[0].toLowerCase() + right.slice(1) }), { ok: true, parentIdentity: approved.parentIdentity });
		const create = { ...input, operation: 'write', expected: approved, bytes: binary } as const;
		assert.deepEqual(await invoke({ ...create, expected: { create: true } }), invalid);
		const created = await invoke(create);
		assert.ok(created.ok && hasKey(created, { bytes: true }));
		const revision = saved(created, binary);
		assert.deepEqual(await invoke({ ...input, operation: 'read' }), created);
		assert.deepEqual(await invoke({ ...create, root: left, expected: revision }), changed);
		assert.deepEqual(await invoke({ ...input, operation: 'remove', root: left, expected: revision }), changed);
		assert.deepEqual(await invoke({ ...input, operation: 'remove', expected: revision }), created);
		assert.deepEqual(await readFile(leftPath), binary);
		assert.deepEqual(await readdir(right), []);
	});

	test('stops before touching disk on malformed receipts, cancellation or over-budget input', async () => {
		const original = saved(await create(name), binary);
		const bad = { ...original, identity: '0'.repeat(64) };
		assert.deepEqual(await writeNativeAIFile(root, name, binary, bad), changed);
		assert.deepEqual(await removeNativeAIFile(root, name, bad), changed);
		for (const expected of [{ ...original, identity: 'A'.repeat(64) }, { ...original, version: '' }, { create: true }, null]) {
			assert.deepEqual(await removeNativeAIFile(root, name, expected as NativeFileRevision), invalid);
		}
		const signal = AbortSignal.abort();
		assert.deepEqual(await readNativeAIFile(root, name, binary.length, signal), cancelled);
		assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('replace'), original, signal), cancelled);
		assert.deepEqual(await removeNativeAIFile(root, name, original, signal), cancelled);
		assert.deepEqual(await probeNativeAIFileParent(root, 'other', signal), cancelled);
		assert.deepEqual(await writeNativeAIFile(root, name, new Uint8Array(nativeFileLimit + 1), original), large);
		assert.deepEqual(await readFile(join(root, name)), binary);
		const oversized = join(root, 'oversized');
		await writeFile(oversized, '');
		await truncate(oversized, nativeFileLimit + 1);
		assert.deepEqual(await read('oversized'), large);
		assert.deepEqual(await probeNativeAIFile(root, 'oversized'), large);
		assert.equal((await stat(oversized)).size, nativeFileLimit + 1);
	});

	test('rejects reserved or ambiguous Win32 names, streams, remote roots and incompatible checkout operations', async () => {
		for (const name of ['file.', 'file ', 'CON.txt', 'aux', 'COM1.log', 'LPT9', 'x:y', 'data::$DATA', 'folder\\child', 'a//b', '../b', '/abs']) {
			assert.deepEqual(await probeNativeAIFileParent(root, name), invalid, name);
			assert.deepEqual(await create(name), invalid, name);
		}
		for (const name of ['.env', 'sub/.GIT/config', '.npmrc', 'token.pem']) {
			assert.deepEqual(await read(name), { ok: false, reason: 'sensitive' });
			assert.deepEqual(await create(name), { ok: false, reason: 'sensitive' });
		}
		for (const badRoot of ['\\\\server\\share', '\\\\?\\' + root, '\\\\.\\' + root, root + '\\..', root + '\\.']) {
			assert.deepEqual(await probeNativeAIFileParent(badRoot, 'target'), invalid);
		}
		const parent = await approve(root, 'target');
		const result = await createCheckoutFile(root, 'target', binary, 0o755, parent.parentIdentity, new AbortController().signal);
		assert.deepEqual(result, { ok: false, reason: 'unsupported' });
		assert.deepEqual(await readdir(root), []);
	});

	for (const failRecovery of [false, true]) {
		test(failRecovery ? 'preserves the private preimage if Windows restoration also fails' : 'restores the original bytes after a Windows short write and failure', async function () {
			this.timeout(60000);
			const build: { buildWindowsFaultHelper(directory: string, failRecovery: boolean): Promise<string> } =
				await import(pathToFileURL(resolve('native/ai-file/build.mjs')).href);
			const helper = await build.buildWindowsFaultHelper(root, failRecovery);
			const target = 'folder/file.txt';
			const bytes = Buffer.from('original');
			const revision = saved(await create(target, bytes), bytes);
			const result = await writeNativeAIFile(root, target, Buffer.from('replacement'), revision, undefined, helper);
			assert.equal(result.ok, false);
			if (failRecovery) {
				assert.equal(result.reason, 'incomplete');
				assert.ok(result.recovery);
				assert.match(result.recovery, /^folder\/\.ai-studio-rollback-[a-f0-9]{32}$/);
				assert.deepEqual(await readFile(join(root, result.recovery)), bytes);
				assert.equal(await readFile(join(root, target), 'utf8'), 'rriginal');
				assert.deepEqual(await read(result.recovery), invalid);
			} else {
				assert.deepEqual(result, { ok: false, reason: 'io' });
				assert.deepEqual(await readFile(join(root, target)), bytes);
				assert.deepEqual(await readdir(join(root, 'folder')), ['file.txt']);
			}
		});
	}

	test('the native boundary itself rejects invalid names and protocol input without exposing any bytes', async () => {
		const rootBytes = Buffer.from(root);
		await writeFile(join(root, 'file'), binary);
		const raw = (relative: Buffer, protocol = 'v1') => execFileSync(executable, [
			'read', String(rootBytes.length), String(relative.length), String(binary.length), '0', '-', '-', protocol,
		], { input: Buffer.concat([rootBytes, relative]), windowsHide: true, shell: false, timeout: 5000 });
		for (const name of ['file::$DATA', 'file.', './file', '..', 'NUL', 'folder\\file']) {
			assert.match(raw(Buffer.from(name)).toString(), /^err invalidTarget ?\n$/, name);
		}
		assert.match(raw(Buffer.from([0xc0, 0x80])).toString(), /^err invalidTarget ?\n$/);
		assert.match(raw(Buffer.from('file'), 'v0').toString(), /^err invalidTarget ?\n$/);
		assert.deepEqual(await readFile(join(root, 'file')), binary);
	});
});
