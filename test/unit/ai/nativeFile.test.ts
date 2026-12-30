/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hasKey } from '../../../src/vs/base/common/types.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { nativeFileLimit, type NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { createCheckoutFile, isNativeAIFileAvailable, probeNativeAIFile, probeNativeAIFileParent, readBoundNativeAIFile, readNativeAIFile, removeNativeAIFile, writeNativeAIFile, type NativeFileParentResult, type NativeFileResult, type NativeFileRevision } from '../../../src/vs/platform/ai/node/nativeFile.js';
import { operateWorkspaceFile } from '../../../src/vs/platform/ai/node/workspaceFile.js';

function success(result: NativeFileResult | NativeFileParentResult) {
	assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result));
	assert.ok(hasKey(result, { bytes: true }));
	return result;
}

function parentIdentity(result: NativeFileResult | NativeFileParentResult) {
	assert.equal(result.ok, true);
	assert.ok(hasKey(result, { parentIdentity: true }));
	assert.match(result.parentIdentity, /^[0-9a-f]{64}$/);
	return result.parentIdentity;
}

const posix = ['darwin', 'linux'].includes(process.platform);
const supported = posix || process.platform === 'win32' && process.arch === 'x64';
const executable = resolve('.build', 'ai-file', `ai-file-${process.platform}-${process.arch}`);

suite('Native AI file helper availability', () => {
	test('requires an executable for the running platform', async () => {
		assert.equal(await isNativeAIFileAvailable(), supported);
		assert.equal(await isNativeAIFileAvailable('relative/path'), false);
	});
});

suite('POSIX AI file helper on temporary storage', () => {
	let root: string;
	const read = (name: string) => readNativeAIFile(root, name, 1024 * 1024);
	const create = (name: string, text: string) => writeNativeAIFile(root, name, Buffer.from(text), { create: true });
	setup(async function () {
		if (!posix) { this.skip(); }
		root = await realpath(await mkdtemp(join(tmpdir(), 'studio native \' fixture-')));
	});
	teardown(async () => { if (root) { await rm(root, { recursive: true, force: true }); } });

	suite('File identity before approval', () => {
		const changed = { ok: false, reason: 'identityChanged' };
		const invalid = { ok: false, reason: 'invalidTarget' };
		const probe = async (name: string, binary = executable) => {
			const result = await probeNativeAIFile(root, name, undefined, binary);
			assert.equal(result.ok, true);
			assert.match(result.binding, /^[0-9a-f]{64}$/);
			assert.deepEqual(result, { ok: true, binding: result.binding });
			return result.binding;
		};

		test('returns only the metadata commitment, then reads the exact bytes and revision within budget', async () => {
			const name = '项目/笔记.txt';
			const original = success(await create(name, '笔记'));
			const binding = await probe(name);
			assert.notEqual(binding, original.identity);
			assert.notEqual(binding, original.version);
			assert.equal(binding, await probe(name));
			assert.deepEqual(await readBoundNativeAIFile(root, name, binding, 5), { ok: false, reason: 'tooLarge' });
			assert.deepEqual(await readBoundNativeAIFile(root, name, binding, 6), original);
			assert.deepEqual(await readBoundNativeAIFile(root, name, original.identity, 6), changed);
			const empty = success(await create('empty', ''));
			assert.deepEqual(await readBoundNativeAIFile(root, 'empty', await probe('empty'), 0), empty);
		});

		test('neither probing nor rejecting stale metadata reads any file data', async () => {
			// The protocol uses read() for stdin and pread() for file bodies. A
			// mistaken body read here terminates this test-only binary immediately.
			const binary = join(root, 'no-pread');
			execFileSync(process.platform === 'darwin' ? 'clang++' : 'c++', [
				'-std=c++17', '-x', 'c++', '-', '-o', binary, ...(process.platform === 'linux' ? ['-lcrypto'] : []),
			], {
				shell: false,
				input: '#include <unistd.h>\n#define pread(...) (::_exit(71), ssize_t(0))\n#include "native/ai-file/main.cpp"\n',
			});
			await chmod(binary, 0o700);
			const name = 'notice';
			const path = join(root, name);
			await writeFile(path, 'old');
			await utimes(path, 1_600_000_000, 1_600_000_000);
			const original = await probe(name, binary);
			assert.deepEqual(await readBoundNativeAIFile(root, name, original, 3, undefined, binary), { ok: false, reason: 'io' });
			const inode = (await stat(path)).ino;
			await writeFile(path, 'new');
			assert.equal((await stat(path)).ino, inode);
			assert.deepEqual(await readBoundNativeAIFile(root, name, original, 3, undefined, binary), changed);
			const current = await probe(name, binary);
			assert.notEqual(current, original);
			assert.deepEqual(await readBoundNativeAIFile(root, name, current, 3), await read(name));
		});

		test('rejects another name, root, replacement file and a replaced parent holding the original inode', async () => {
			const name = 'folder/first';
			const directory = join(root, 'folder');
			success(await create(name, 'same'));
			success(await create('folder/second', 'same'));
			const binding = await probe(name);
			assert.deepEqual(await readBoundNativeAIFile(root, 'folder/second', binding, 4), changed);
			assert.deepEqual(await readBoundNativeAIFile(directory, 'first', binding, 4), changed);
			await rename(directory, join(root, 'previous'));
			await mkdir(directory);
			await rename(join(root, 'previous/first'), join(root, name));
			assert.deepEqual(await readBoundNativeAIFile(root, name, binding, 4), changed);
			const updated = await probe(name);
			await rename(join(root, name), join(directory, 'old'));
			success(await create(name, 'same'));
			assert.deepEqual(await readBoundNativeAIFile(root, name, updated, 4), changed);
		});

		test('stops at aliases, missing or protected names, invalid input, size limits and cancellation', async () => {
			const name = 'folder/file';
			success(await create(name, 'one'));
			const binding = await probe(name);
			for (const malformed of ['', 'f'.repeat(63), 'A'.repeat(64), undefined]) {
				assert.deepEqual(await readBoundNativeAIFile(root, name, malformed as string, 3), invalid);
			}
			await symlink('folder', join(root, 'alias'));
			await symlink(name, join(root, 'shortcut'));
			const rejects = async (path: string) => {
				assert.deepEqual(await probeNativeAIFile(root, path), invalid);
				assert.deepEqual(await readBoundNativeAIFile(root, path, binding, 3), invalid);
			};
			for (const path of ['alias/file', 'shortcut', 'folder', '../file', '/file', '.ai-studio-rollback-entry']) { await rejects(path); }
			await link(join(root, name), join(root, 'duplicate'));
			await rejects(name);
			await rejects('duplicate');
			const large = join(root, 'large');
			await writeFile(large, '');
			await truncate(large, nativeFileLimit + 1);
			assert.deepEqual(await probeNativeAIFile(root, 'large'), { ok: false, reason: 'tooLarge' });
			assert.deepEqual(await probeNativeAIFile(root, 'missing'), { ok: false, reason: 'notFound' });
			assert.deepEqual(await probeNativeAIFile(root, '.env'), { ok: false, reason: 'sensitive' });
			assert.deepEqual(await readBoundNativeAIFile(root, '.env', binding, 3), { ok: false, reason: 'sensitive' });
			assert.deepEqual(await probeNativeAIFile(root, name, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
			assert.deepEqual(await readBoundNativeAIFile(root, name, binding, 3, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
		});

		test('never accepts ordinary read responses or probes containing bytes from an incompatible helper', async () => {
			const binary = join(root, 'incompatible-helper');
			const token = 'a'.repeat(64);
			await writeFile(binary, [
				'#!/bin/sh', '/bin/cat >/dev/null',
				'if [ "$1" = probeFile ]; then echo binding ' + token + '; else echo ok ' + token + ' ' + token + '; fi',
				'printf abc',
			].join('\n'), { mode: 0o700 });
			assert.equal(Buffer.from(success(await readNativeAIFile(root, 'name', 3, undefined, binary)).bytes).toString(), 'abc');
			assert.deepEqual(await readBoundNativeAIFile(root, 'name', token, 3, undefined, binary), { ok: false, reason: 'io' });
			assert.deepEqual(await probeNativeAIFile(root, 'name', undefined, binary), { ok: false, reason: 'io' });
		});
	});

	suite('Exclusive creation after parent verification', () => {
		const prepare = async (path: string) => ({ create: true, parentIdentity: parentIdentity(await probeNativeAIFileParent(root, path)) } as const);
		const changed = { ok: false, reason: 'identityChanged' };
		const occupied = { ok: false, reason: 'alreadyExists' };

		test('checkout creation applies only ordinary permission bits on the original parent and never replaces a file', async () => {
			const name = 'tools/check';
			const signal = new AbortController().signal;
			const publish = (mode: number, parent: string) => createCheckoutFile(root, name, Buffer.from('tool'), mode, parent, signal);
			await mkdir(join(root, 'tools'));
			const first = (await prepare(name)).parentIdentity;
			for (const mode of [-1, 0.5, NaN, 0o1000, 0o4755]) {
				assert.deepEqual(await publish(mode, first), { ok: false, reason: 'invalidTarget' });
			}
			await rename(join(root, 'tools'), join(root, 'old'));
			await mkdir(join(root, 'tools'));
			assert.deepEqual(await publish(0o755, first), changed);
			assert.deepEqual(await readdir(join(root, 'old')), []);
			assert.deepEqual(await readdir(join(root, 'tools')), []);
			const parent = (await prepare(name)).parentIdentity;
			const saved = success(await publish(0o751, parent));
			assert.equal((await stat(join(root, name))).mode & 0o7777, 0o751);
			assert.deepEqual(await publish(0o600, parent), occupied);
			assert.deepEqual(success(await read(name)), saved);
			assert.equal((await stat(join(root, name))).mode & 0o7777, 0o751);
		});

		test('probes without creating anything and publishes only under the approved prefix', async () => {
			const name = '新建/sub/file.txt';
			const expected = await prepare(name);
			assert.deepEqual(await prepare(name), expected);
			assert.deepEqual(await readdir(root), []);
			assert.deepEqual(await writeNativeAIFile(root, '新建/changed/file.txt', Buffer.from('other'), expected), changed);
			assert.deepEqual(await readdir(root), []);
			const saved = success(await writeNativeAIFile(root, name, Buffer.from('first'), expected));
			assert.deepEqual(success(await read(name)), saved);
			assert.deepEqual(await probeNativeAIFileParent(root, name), occupied);
			assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('other'), expected), occupied);
			assert.equal(await readFile(join(root, name), 'utf8'), 'first');
		});

		test('refuses to use existing, missing or replaced parents from another approval', async () => {
			await mkdir(join(root, 'folder'));
			const name = 'folder/target';
			const expected = await prepare(name);
			const nested = join(root, 'folder');
			const nestedBinding = parentIdentity(await probeNativeAIFileParent(nested, 'target'));
			assert.deepEqual(await writeNativeAIFile(root, 'folder/other', Buffer.from('other'), expected), changed);
			assert.deepEqual(await writeNativeAIFile(join(root, 'folder'), 'target', Buffer.from('other'), expected), changed);
			await rename(join(root, 'folder'), join(root, 'previous'));
			assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('missing'), expected), changed);
			assert.deepEqual(await readdir(root), ['previous']);
			await mkdir(join(root, 'folder'));
			assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('replaced'), expected), changed);
			assert.deepEqual(await writeNativeAIFile(nested, 'target', Buffer.from('changed root'), { create: true, parentIdentity: nestedBinding }), changed);
			assert.deepEqual(await readdir(join(root, 'folder')), []);
			assert.deepEqual(await readdir(join(root, 'previous')), []);
		});

		test('stops if a previously missing parent appears before creation', async () => {
			const name = 'first/second/leaf';
			const expected = await prepare(name);
			await mkdir(join(root, 'first'));
			assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('user'), expected), changed);
			assert.deepEqual(await readdir(join(root, 'first')), []);
			const updated = await prepare(name);
			assert.notEqual(expected.parentIdentity, updated.parentIdentity);
			success(await writeNativeAIFile(root, name, new Uint8Array(), updated));
		});

		test('does not overwrite an independently created file after the probe', async () => {
			const expected = await prepare('target');
			await writeFile(join(root, 'target'), 'user');
			assert.deepEqual(await writeNativeAIFile(root, 'target', Buffer.from('agent'), expected), occupied);
			assert.deepEqual(await readdir(root), ['target']);
			assert.equal(await readFile(join(root, 'target'), 'utf8'), 'user');
		});

		test('rejects invalid bindings, unauthorized paths, unavailable helpers and cancelled probes', async () => {
			const name = 'one/two';
			for (const parentIdentity of ['', 'f'.repeat(63), 'z'.repeat(64), undefined]) {
				assert.deepEqual(await writeNativeAIFile(root, name, new Uint8Array(), { create: true, parentIdentity }), { ok: false, reason: 'invalidTarget' });
			}
			assert.deepEqual(await probeNativeAIFileParent(root, '../target'), { ok: false, reason: 'invalidTarget' });
			assert.deepEqual(await probeNativeAIFileParent(root, 'one/.env'), { ok: false, reason: 'sensitive' });
			assert.deepEqual(await probeNativeAIFileParent(root, name, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
			assert.deepEqual(await probeNativeAIFileParent(root, name, undefined, join(root, 'missing')), { ok: false, reason: 'unsupported' });
			assert.deepEqual(await readdir(root), []);
		});
	});

	suite('Workspace file boundary', () => {
		const request = (): NativeFileRequest => ({ operation: 'read', requestId: '3f791f98-b55a-4d54-86e2-a2b18b62af58', root, path: 'nested/file' });
		const invoke = (input: NativeFileRequest, roots = [URI.file(root)], signal = new AbortController().signal) =>
			operateWorkspaceFile(roots, input, executable, signal);
		const denied = { ok: false, reason: 'invalidTarget' };

		test('requires a local workspace root and an exact revision for a single-file removal', async () => {
			const input = request();
			const original = success(await create(input.path, 'contents'));
			const expected = { identity: original.identity, version: original.version };
			const removal = { ...input, operation: 'remove', expected } as const;
			assert.deepEqual(await invoke(removal, []), denied);
			assert.deepEqual(await invoke(removal, [URI.file(root).with({ scheme: 'vscode-remote' })]), denied);
			assert.deepEqual(await invoke({ ...removal, path: '../file' }), denied);
			assert.deepEqual(await invoke({ ...removal, path: 'nested/.AI-Studio-rollback-abc/original' }), { ok: false, reason: 'sensitive' });
			for (const malformed of [{ ...removal, expected: undefined }, { ...removal, expected: { create: true } }, { ...removal, bytes: new Uint8Array() }]) {
				assert.deepEqual(await invoke(malformed as NativeFileRequest), denied);
			}
			assert.deepEqual(await invoke(removal, undefined, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
			assert.deepEqual(success(await invoke(input)), original);
			assert.deepEqual(success(await invoke(removal)), original);
			assert.deepEqual(await invoke(removal), { ok: false, reason: 'notFound' });
			assert.deepEqual(await readdir(join(root, 'nested')), []);
		});

		test('permits exclusive creation and conditional updates under a selected local workspace root', async () => {
			const input = request();
			const roots = [URI.file(join(root, 'unavailable')), URI.file(root)];
			assert.deepEqual(await invoke(input, roots), { ok: false, reason: 'notFound' });
			const binding = parentIdentity(await invoke({ ...input, operation: 'probeParent' }, roots));
			assert.deepEqual(await readdir(root), []);
			const creation = { ...input, operation: 'write', bytes: Buffer.from('initial'), expected: { create: true, parentIdentity: binding } } as const;
			const created = success(await invoke(creation, roots));
			assert.deepEqual(await invoke({ ...input, operation: 'probeParent' }, roots), { ok: false, reason: 'alreadyExists' });
			assert.deepEqual(await invoke(creation, roots), { ok: false, reason: 'alreadyExists' });
			assert.deepEqual(success(await invoke(input, roots)), created);
			const update = { ...creation, expected: { identity: created.identity, version: created.version }, bytes: Buffer.from('changed') };
			const saved = success(await invoke(update, roots));
			assert.deepEqual(await invoke(update, roots), { ok: false, reason: 'versionChanged' });
			assert.deepEqual(success(await invoke(input, roots)), saved);
			assert.equal(await readFile(join(root, input.path), 'utf8'), 'changed');
		});

		test('requires a verified and still valid parent for every workspace creation', async () => {
			const input = request();
			const probe = { ...input, operation: 'probeParent' } as const;
			const binding = parentIdentity(await invoke(probe));
			const creation = { ...input, operation: 'write', bytes: Buffer.from('initial'), expected: { create: true, parentIdentity: binding } } as const;
			assert.deepEqual(await invoke({ ...creation, expected: { create: true } }), denied);
			assert.deepEqual(await invoke({ ...creation, expected: { create: true, parentIdentity: '' } }), denied);
			assert.deepEqual(await invoke({ ...creation, path: 'other' }), { ok: false, reason: 'identityChanged' });
			assert.deepEqual(await readdir(root), []);
			await mkdir(join(root, 'nested'));
			assert.deepEqual(await invoke(creation), { ok: false, reason: 'identityChanged' });
			assert.deepEqual(await readdir(join(root, 'nested')), []);
			const updated = parentIdentity(await invoke(probe));
			success(await invoke({ ...creation, expected: { create: true, parentIdentity: updated } }));
			assert.equal(await readFile(join(root, input.path), 'utf8'), 'initial');
		});

		test('refuses ungranted roots and non-local or decorated workspace URIs', async () => {
			const input = request();
			const local = URI.file(root);
			await mkdir(join(root, 'other'));
			const other = URI.file(join(root, 'other'));
			for (const roots of [[], [other], [local.with({ scheme: 'vscode-remote' })], [local.with({ authority: 'host' })],
				[local.with({ query: 'query' })], [local.with({ fragment: 'part' })]]) {
				assert.deepEqual(await invoke(input, roots), denied);
				assert.deepEqual(await invoke({ ...input, operation: 'probeParent' }, roots), denied);
			}
			for (const requested of ['relative', join(root, 'other'), root + '/.']) {
				assert.deepEqual(await invoke({ ...input, root: requested }), denied);
			}
			assert.deepEqual(await readdir(root), ['other']);
		});

		test('rejects malformed requests, unauthorized paths and protected files before any write', async () => {
			const input = { ...request(), operation: 'write', bytes: new Uint8Array(1), expected: { create: true, parentIdentity: 'a'.repeat(64) } } as const;
			for (const malformed of [null, {}, { ...input, operation: 'delete' }, { ...input, bytes: 'raw text' },
				{ ...input, expected: null }, { ...input, expected: {} }, { ...input, expected: { create: false } },
				{ ...input, expected: { create: true, version: 'untrusted' } }, { ...input, expected: { identity: '', version: '' } }]) {
				assert.deepEqual(await invoke(malformed as NativeFileRequest), denied);
			}
			for (const path of ['', '.', '..', '/absolute', 'a//b', 'a/../b', 'a/./b', 'a\\b', 'a:b', 'a\0b', 'x'.repeat(4097)]) {
				assert.deepEqual(await invoke({ ...input, path }), denied);
			}
			for (const path of ['nested/.env', '.git/config', 'nested/credentials']) {
				assert.deepEqual(await invoke({ ...input, path }), { ok: false, reason: 'sensitive' });
			}
			assert.deepEqual(await invoke({ ...input, root: join(root, '.git') }), { ok: false, reason: 'sensitive' });
			assert.deepEqual(await invoke({ ...input, bytes: new Uint8Array(nativeFileLimit + 1) }), { ok: false, reason: 'tooLarge' });
			assert.deepEqual(await invoke(input, undefined, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
			assert.deepEqual(await readdir(root), []);
		});
	});

	suite('Removal with a verified preimage', () => {
		test('returns exact empty and binary preimages and preserves other entries', async () => {
			const name = '目录/空 格.txt';
			success(await create('目录/kept', 'sibling'));
			for (const bytes of [Buffer.alloc(0), Buffer.from([0, 10, 0xff, 13])]) {
				const original = success(await writeNativeAIFile(root, name, bytes, { create: true }));
				assert.deepEqual(success(await removeNativeAIFile(root, name, original)), original);
				assert.deepEqual(await readdir(join(root, '目录')), ['kept']);
				assert.equal(await readFile(join(root, '目录/kept'), 'utf8'), 'sibling');
			}
		});

		test('rejects missing or malformed revisions, aliases, hard links and unsupported helpers', async () => {
			const name = 'nested/file';
			const original = success(await create(name, 'original'));
			const invalid = { ok: false, reason: 'invalidTarget' };
			for (const expected of [undefined, null, {}, { ...original, create: true }, { identity: original.identity }, { version: original.version },
				{ ...original, identity: 'z'.repeat(64) }, { ...original, version: 'f'.repeat(63) }]) {
				assert.deepEqual(await removeNativeAIFile(root, name, expected as NativeFileRevision), invalid);
			}
			assert.deepEqual(await removeNativeAIFile(root, name, original, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
			assert.deepEqual(await removeNativeAIFile(root, name, original, undefined, join(root, 'missing')), { ok: false, reason: 'unsupported' });
			await symlink('nested', join(root, 'alias'));
			await symlink(name, join(root, 'shortcut'));
			for (const target of ['alias/file', 'shortcut', 'nested']) {
				assert.deepEqual(await removeNativeAIFile(root, target, original), invalid);
			}
			await link(join(root, name), join(root, 'copy'));
			assert.deepEqual(await removeNativeAIFile(root, name, original), invalid);
			assert.equal(await readFile(join(root, name), 'utf8'), 'original');
			assert.equal((await stat(join(root, 'copy'))).nlink, 2);
		});

		test('refuses a different authorized root, replaced parents and changed files', async () => {
			const name = 'nested/file';
			const nested = join(root, 'nested');
			const original = success(await create(name, 'before'));
			const changed = { ok: false, reason: 'identityChanged' };
			assert.deepEqual(await removeNativeAIFile(nested, 'file', original), changed);
			await writeFile(join(root, name), 'edited');
			assert.deepEqual(await removeNativeAIFile(root, name, original), { ok: false, reason: 'versionChanged' });
			const edited = success(await read(name));
			await rename(nested, join(root, 'previous'));
			await mkdir(nested);
			await rename(join(root, 'previous/file'), join(root, name));
			assert.deepEqual(await removeNativeAIFile(root, name, edited), changed);
			const replaced = success(await read(name));
			await rename(join(root, name), join(nested, 'kept'));
			success(await create(name, 'edited'));
			assert.deepEqual(await removeNativeAIFile(root, name, replaced), changed);
			assert.equal(await readFile(join(root, name), 'utf8'), 'edited');
			assert.equal(await readFile(join(nested, 'kept'), 'utf8'), 'edited');
		});

		for (const [mode, reason] of [['CHANGED', 'versionChanged'], ['OTHER_OBJECT', 'identityChanged'],
			['EXTRA_LINK', 'identityChanged'], ['IO_FAILURE', 'io'], ['OCCUPIED', 'incomplete']]) {
			test('recovers after isolation without overwriting a replacement – ' + mode, async () => {
				const binary = join(root, 'fault-test');
				execFileSync(process.platform === 'darwin' ? 'clang++' : 'c++', [
					'-std=c++17', '-include', 'native/ai-file/test-remove-failure.hpp', '-DFIXTURE_' + mode,
					'native/ai-file/main.cpp', '-o', binary, ...(process.platform === 'linux' ? ['-lcrypto'] : []),
				], { shell: false });
				await chmod(binary, 0o700);
				const name = 'folder/file.txt';
				const original = success(await create(name, 'original'));
				const other = 'folder/other.txt';
				if (mode === 'OTHER_OBJECT') { success(await create(other, 'original')); }
				const firstInode = (await stat(join(root, name))).ino;
				const otherInode = mode === 'OTHER_OBJECT' ? (await stat(join(root, other))).ino : undefined;
				const result = await removeNativeAIFile(root, name, original, undefined, binary);
				assert.equal(result.ok, false);
				assert.equal(result.reason, reason);
				if (mode === 'OCCUPIED') {
					assert.equal(await readFile(join(root, name), 'utf8'), 'new');
					assert.ok(result.recovery);
					assert.match(result.recovery, /^folder\/\.ai-studio-rollback-[a-f0-9]{32}\/original$/);
					assert.equal(await readFile(join(root, result.recovery), 'utf8'), 'original');
					assert.equal((await stat(join(root, result.recovery, '..'))).mode & 0o777, 0o700);
					assert.deepEqual(await read(result.recovery), { ok: false, reason: 'invalidTarget' });
				} else if (mode === 'OTHER_OBJECT') {
					assert.equal((await stat(join(root, name))).ino, otherInode);
					assert.equal((await stat(join(root, 'folder/kept.txt'))).ino, firstInode);
					assert.deepEqual((await readdir(join(root, 'folder'))).sort(), ['file.txt', 'kept.txt']);
				} else {
					assert.equal(success(await read(name)).identity, original.identity);
					assert.equal(await readFile(join(root, name), 'utf8'), mode === 'CHANGED' ? 'modified' : 'original');
					assert.deepEqual(await readdir(join(root, 'folder')), ['file.txt']);
				}
			});
		}
	});

	test('rejects an in-place update receipt for a different object even if the bytes match', async () => {
		const original = success(await create('file', 'old'));
		const other = success(await create('other', 'new'));
		const binary = join(root, 'incompatible-helper');
		await writeFile(binary, [
			'#!/bin/sh', '/bin/cat >/dev/null',
			'echo ok ' + other.identity + ' ' + other.version,
			'printf new',
		].join('\n'), { mode: 0o700 });
		const result = await writeNativeAIFile(root, 'file', other.bytes, original, undefined, binary);
		assert.deepEqual(result, { ok: false, reason: 'incomplete' });
		assert.deepEqual(success(await read('file')), original);
	});

	test('rejects extra fields in content and failure receipts from an incompatible helper', async () => {
		const original = success(await create('file', 'old'));
		const binary = join(root, 'incompatible-helper');
		for (const header of ['ok ' + original.identity + ' ' + original.version + ' extra', 'err versionChanged extra']) {
			await writeFile(binary, ['#!/bin/sh', '/bin/cat >/dev/null', 'echo ' + header].join('\n'), { mode: 0o700 });
			assert.deepEqual(await readNativeAIFile(root, 'file', 3, undefined, binary), { ok: false, reason: 'io' });
			assert.deepEqual(await removeNativeAIFile(root, 'file', original, undefined, binary), { ok: false, reason: 'incomplete' });
			assert.deepEqual(await writeNativeAIFile(root, 'file', new Uint8Array(), original, undefined, binary), { ok: false, reason: 'incomplete' });
		}
		assert.deepEqual(success(await read('file')), original);
	});

	test('reads exact binary bytes and updates only the original file without losing its mode', async () => {
		const name = '目录/空 格.txt';
		const bytes = Buffer.from([0xef, 0xbb, 0xbf, 13, 10, 0, 255]);
		const created = success(await writeNativeAIFile(root, name, bytes, { create: true }));
		assert.deepEqual(Buffer.from(created.bytes), bytes);
		assert.deepEqual(success(await read(name)), created);
		await chmod(join(root, name), 0o700);
		const previous = success(await read(name));
		const changed = success(await writeNativeAIFile(root, name, Buffer.from('ok'), previous));
		assert.equal(changed.identity, previous.identity);
		assert.notEqual(changed.version, previous.version);
		assert.equal((await stat(join(root, name))).mode & 0o777, 0o700);
		assert.equal(await readFile(join(root, name), 'utf8'), 'ok');
		assert.deepEqual(await readdir(join(root, '目录')), ['空 格.txt']);
	});

	test('publishes complete files exclusively and handles empty or nested targets', async () => {
		const name = 'a/b/nested.txt';
		const missing = await read(name);
		assert.deepEqual(missing, { ok: false, reason: 'notFound' });
		assert.deepEqual(await readdir(root), []);
		const empty = success(await create(name, ''));
		assert.deepEqual(await create(name, 'other'), { ok: false, reason: 'alreadyExists' });
		assert.equal((await readFile(join(root, name))).length, 0);
		const large = Buffer.alloc(128 * 1024, 90);
		const expanded = success(await writeNativeAIFile(root, name, large, empty));
		assert.deepEqual(Buffer.from(expanded.bytes), large);
		success(await writeNativeAIFile(root, name, new Uint8Array(), expanded));
		assert.equal((await readFile(join(root, name))).length, 0);
		assert.deepEqual(await readdir(join(root, 'a/b')), ['nested.txt']);
	});

	test('two consecutive saves invalidate both stale revisions and preserve user bytes', async () => {
		const name = 'draft.txt';
		const first = success(await create(name, 'one'));
		await writeFile(join(root, name), 'two');
		const second = success(await read(name));
		assert.equal(second.identity, first.identity);
		await writeFile(join(root, name), 'six');
		for (const stale of [first, second]) {
			assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('end'), stale), { ok: false, reason: 'versionChanged' });
		}
		assert.equal(await readFile(join(root, name), 'utf8'), 'six');
		assert.deepEqual(await readdir(root), [name]);
	});

	test('different names, parents and replacement objects cannot reuse an earlier revision', async () => {
		const one = success(await create('a/file', 'one'));
		success(await create('b/file', 'one'));
		await rename(join(root, 'a/file'), join(root, 'a/kept'));
		success(await create('a/file', 'one'));
		for (const name of ['a/kept', 'a/file', 'b/file']) {
			assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('end'), one), { ok: false, reason: 'identityChanged' });
			assert.equal(await readFile(join(root, name), 'utf8'), 'one');
		}
	});

	test('binds the revision to the authorized root even for the same physical file', async () => {
		const initial = success(await create('nested/file', 'original'));
		const nested = join(root, 'nested');
		const other = success(await readNativeAIFile(nested, 'file', 1024));
		assert.notEqual(other.identity, initial.identity);
		assert.deepEqual(await writeNativeAIFile(nested, 'file', Buffer.from('change'), initial), { ok: false, reason: 'identityChanged' });
		assert.equal(await readFile(join(nested, 'file'), 'utf8'), 'original');
	});

	test('refuses aliases and non-regular targets without issuing content', async () => {
		await mkdir(join(root, 'dir'));
		success(await create('dir/fixture', 'private'));
		await symlink('dir', join(root, 'alias'));
		await symlink('dir/fixture', join(root, 'shortcut'));
		for (const name of ['alias/fixture', 'shortcut', 'dir', '../file', '/file']) {
			assert.deepEqual(await read(name), { ok: false, reason: 'invalidTarget' });
		}
		assert.deepEqual(await create('alias/new', 'unexpected'), { ok: false, reason: 'invalidTarget' });
		assert.deepEqual(await probeNativeAIFileParent(root, 'alias/new'), { ok: false, reason: 'invalidTarget' });
		await link(join(root, 'dir/fixture'), join(root, 'duplicate'));
		assert.deepEqual(await read('dir/fixture'), { ok: false, reason: 'invalidTarget' });
		assert.deepEqual(await read('duplicate'), { ok: false, reason: 'invalidTarget' });
		assert.deepEqual(await readdir(join(root, 'dir')), ['fixture']);
		assert.equal(await readFile(join(root, 'dir/fixture'), 'utf8'), 'private');
	});

	test('fails closed on unsupported helpers, missing budgets, protected names and cancellation', async () => {
		const name = 'regular';
		const initial = success(await create(name, 'abc'));
		assert.deepEqual(await readNativeAIFile(root, name, 2), { ok: false, reason: 'tooLarge' });
		assert.deepEqual(await readNativeAIFile(root, name, -1), { ok: false, reason: 'invalidTarget' });
		assert.deepEqual(await create('.env', 'private'), { ok: false, reason: 'sensitive' });
		assert.deepEqual(await create('.AI-STUDIO-ROLLBACK-reserved', 'private'), { ok: false, reason: 'invalidTarget' });
		assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('edit'), initial, undefined, join(root, 'unavailable')), { ok: false, reason: 'unsupported' });
		assert.deepEqual(await writeNativeAIFile(root, name, Buffer.from('edit'), initial, AbortSignal.abort()), { ok: false, reason: 'cancelled' });
		assert.equal(await readFile(join(root, name), 'utf8'), 'abc');
		assert.deepEqual(await readdir(root), [name]);
	});

	for (const failRecovery of [false, true]) {
		test(failRecovery ? 'retains the original recovery material when rollback also fails' : 'restores the old bytes after a short write and I/O failure', async () => {
			const binary = join(root, 'fault-test');
			execFileSync(process.platform === 'darwin' ? 'clang++' : 'c++', [
				'-std=c++17', '-include', 'native/ai-file/test-write-failure.hpp', '-DFAIL_RECOVERY=' + Number(failRecovery),
				'native/ai-file/main.cpp', '-o', binary, ...(process.platform === 'linux' ? ['-lcrypto'] : []),
			], { shell: false });
			await chmod(binary, 0o700);
			const target = 'folder/file.txt';
			const original = success(await create(target, 'original'));
			const result = await writeNativeAIFile(root, target, Buffer.from('replacement'), original, undefined, binary);
			assert.equal(result.ok, false);
			if (failRecovery) {
				assert.equal(result.reason, 'incomplete');
				assert.ok(result.recovery);
				assert.match(result.recovery, /^folder\/\.ai-studio-rollback-[a-f0-9]{32}$/);
				assert.equal(await readFile(join(root, result.recovery), 'utf8'), 'original');
				assert.equal((await stat(join(root, result.recovery))).mode & 0o077, 0);
			} else {
				assert.equal(result.reason, 'io');
				assert.equal(await readFile(join(root, target), 'utf8'), 'original');
				assert.deepEqual(await readdir(join(root, 'folder')), ['file.txt']);
			}
		});
	}
});
