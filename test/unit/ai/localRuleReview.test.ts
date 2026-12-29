/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { isEqualOrParent, relativePath } from '../../../src/vs/base/common/resources.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { localRuleDocumentsMatch, reviewLocalRules } from '../../../src/vs/platform/ai/browser/localRuleReview.js';
import { inputDocumentIdentity, type InputDocument } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { localRuleLimits, localRuleRange, localRuleScope, localRuleVersion, type LocalRuleBinding } from '../../../src/vs/platform/ai/common/localRuleInput.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService } from './helpers/testMocks.js';

suite('Local rule review', () => {
	const root = URI.file('/work/项目');
	const physical = URI.file('/physical/项目');
	const file = (name: string, folder = physical) => URI.joinPath(folder, '.ai-studio/rules', name);
	const original = '\uFEFF  第一行\r\n  second 😃  \r\n';
	const repository = 'a'.repeat(64);
	const question = 'b'.repeat(64);
	let files: MockFileService;
	let documents: InputDocument[];
	let binding: LocalRuleBinding;
	let reads: string[];
	const write = (name: string, text: string) => files.writeFile(file(name), VSBuffer.fromString(text));
	const review = (saved = binding, refs = documents, token = CancellationToken.None, current = () => true) =>
		reviewLocalRules(saved, root, refs, files, token, current);

	async function fixture(folder: URI, rules = [['a.md', original], ['z.md', 'last']]) {
		const documents: InputDocument[] = [];
		const entries = [];
		for (const [name, raw] of rules) {
			const source = documents.length + 2;
			const uri = file(name, folder);
			const range = localRuleRange(raw);
			const version = await localRuleVersion(repository, question, source, uri, VSBuffer.fromString(raw));
			assert.ok(version);
			entries.push({ source, document: documents.length, identity: inputDocumentIdentity(uri, range), resource: hash(uri.toString()),
				line: range.startLineNumber, endLine: range.endLineNumber, bytes: Buffer.byteLength(raw.trim()), version });
			documents.push({ uri, version: 0, ranges: [range] });
		}
		const binding = { repository, question, root: hash(folder.toString()), entries, scope: await localRuleScope(repository, question, entries, documents) };
		return { binding, documents };
	}

	setup(async () => {
		files = new MockFileService();
		files.realpath = async uri => isEqualOrParent(uri, root) ? URI.joinPath(physical, relativePath(root, uri)!) : uri;
		await write('z.md', 'last');
		await write('a.md', original);
		await write('ignored.txt', 'ignored');
		await files.writeFile(URI.joinPath(physical, 'CLAUDE.md'), VSBuffer.fromString('elsewhere'));
		({ documents, binding } = await fixture(root));
		reads = [];
		const read = files.readFile.bind(files);
		files.readFile = (uri, ...args) => {
			reads.push(uri.path);
			return read(uri, ...args);
		};
	});
	teardown(() => files.dispose());

	test('enumerates only current project rules in lexical order under a linked workspace root', async () => {
		assert.ok(localRuleDocumentsMatch(binding, root, documents));
		assert.equal(await review(), 'same');
		assert.deepEqual(reads, [file('a.md').path, file('z.md').path]);
		for (const changed of [original.slice(1), original + ' ', original.replace('😃', '🎯'), original.replaceAll('\r\n', '\n')]) {
			await write('a.md', changed);
			assert.equal(await review(), 'different');
		}
		await write('a.md', original);
		assert.equal(await review(), 'same');
	});

	test('detects new names without opening them and requires every original to still exist', async () => {
		await write('b.md', 'new');
		assert.equal(await review(), 'different');
		await files.del(file('z.md'));
		assert.equal(await review(), 'unavailable');
		await files.del(file('b.md'));
		assert.equal(await review(), 'unavailable');
		assert.deepEqual(reads, []);
	});

	test('distinguishes empty or whitespace-only replacements from undecodable bytes', async () => {
		for (const value of ['', ' \r\n ']) {
			await write('a.md', value);
			assert.equal(await review(), 'different');
		}
		await files.writeFile(file('a.md'), VSBuffer.wrap(Uint8Array.of(0xff)));
		assert.equal(await review(), 'unavailable');
	});

	test('rejects a read returning the expected bytes with another resource or inconsistent metadata', async () => {
		const read = files.readFile.bind(files);
		for (const change of [{ resource: file('redirect.md') }, { etag: 'changed' }, { size: 1 }]) {
			files.readFile = async (...args) => ({ ...await read(...args), ...change });
			assert.equal(await review(), 'unavailable');
		}
	});

	test('rejects switched questions, partial receipts, moved or malformed native references before I/O', async () => {
		let lookups = 0;
		const real = files.realpath;
		files.realpath = uri => { lookups++; return real(uri); };
		for (const patch of [{ question: 'c'.repeat(64) }, { repository: 'd'.repeat(64) }, { root: binding.root + 1 },
			{ entries: binding.entries.slice(1) }, { entries: [...binding.entries].reverse() }, { scope: '0'.repeat(64) }]) {
			assert.equal(await review({ ...binding, ...patch }), 'unavailable');
		}
		const [a, z] = documents;
		const [range] = a.ranges;
		const path = a.uri.fsPath;
		const cached = { ...a.uri.toJSON(), fsPath: path + '.elsewhere' };
		const uri = URI.revive(cached);
		assert.notEqual(uri.fsPath, path);
		for (const patch of [{ uri }, { uri: file('a.md') }, { uri: file('../sessions/a.md', root) }, { version: 1 },
			{ ranges: [range, range] }, { ranges: [{ ...range, startColumn: 0 }] }, { ranges: [{ ...range, endColumn: range.endColumn + 1 }] }]) {
			const refs = [{ ...a, ...patch }, z];
			assert.equal(localRuleDocumentsMatch(binding, root, refs), false);
			assert.equal(await review(binding, refs), 'unavailable');
		}
		assert.equal(lookups, 0);
		assert.deepEqual(reads, []);
	});

	test('preflights the entire set before reading and rejects redirects or an oversized later file', async () => {
		const real = files.realpath;
		for (const moved of [URI.joinPath(root, '.ai-studio'), URI.joinPath(root, '.ai-studio/rules'), file('z.md', root)]) {
			files.realpath = uri => uri.path === moved.path ? Promise.resolve(URI.file('/other')) : real(uri);
			assert.equal(await review(), 'unavailable');
		}
		files.realpath = real;
		const stat = files.stat.bind(files);
		files.stat = async uri => uri.path === file('z.md').path ? { ...await stat(uri), isSymbolicLink: true } : stat(uri);
		assert.equal(await review(), 'unavailable');
		files.stat = stat;
		await write('z.md', 'a'.repeat(localRuleLimits.bytes + 1));
		assert.equal(await review(), 'unavailable');
		assert.deepEqual(reads, []);
	});

	test('checks the aggregate file size before opening any file, even when all individual sizes fit', async () => {
		const rules = ['a.md', 'b.md', 'c.md', 'd.md', 'z.md'].map(name => [name, 'small']);
		const receipt = await fixture(root, rules);
		for (const [name] of rules) { await write(name, 'a'.repeat(localRuleLimits.bytes)); }
		assert.equal(await review(receipt.binding, receipt.documents), 'unavailable');
		assert.deepEqual(reads, []);
	});

	test('rechecks authorization after every asynchronous step and never proceeds to a second read after revocation', async () => {
		let lookups = 0;
		const real = files.realpath;
		files.realpath = uri => { lookups++; return real(uri); };
		assert.equal(await review(binding, documents, CancellationToken.Cancelled), 'unavailable');
		assert.equal(await review(binding, documents, CancellationToken.None, () => false), 'unavailable');
		assert.equal(lookups, 0);
		const cancel = new CancellationTokenSource();
		try {
			files.realpath = uri => { cancel.cancel(); return real(uri); };
			assert.equal(await review(binding, documents, cancel.token), 'unavailable');
		} finally { cancel.dispose(); }
		files.realpath = real;
		assert.deepEqual(reads, []);
		assert.equal(await review(binding, documents, CancellationToken.None, () => !reads.length), 'unavailable');
		assert.deepEqual(reads, [file('a.md').path]);
	});

	test('discards a stale result when an earlier file changes during the final read', async () => {
		const read = files.readFile.bind(files);
		files.readFile = async (uri, ...args) => {
			const result = await read(uri, ...args);
			if (uri.path === file('z.md').path) { await write('a.md', 'changed'); }
			return result;
		};
		assert.equal(await review(), 'unavailable');
		assert.deepEqual(reads, [file('a.md').path, file('z.md').path]);
	});

	test('reads a real temporary project and stops before following a redirected rule directory', async () => {
		const store = new DisposableStore();
		const temp = await mkdtemp(join(tmpdir(), 'studio 规则-'));
		try {
			const log = store.add(new NullLogService());
			const disk = store.add(new FileService(log));
			store.add(disk.registerProvider('file', store.add(new DiskFileSystemProvider(log))));
			const folder = URI.file(join(await realpath(temp), '项目'));
			const dir = join(folder.fsPath, '.ai-studio', 'rules');
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, 'a.md'), original);
			await writeFile(join(dir, 'z.md'), 'last');
			const receipt = await fixture(folder);
			const compare = () => reviewLocalRules(receipt.binding, folder, receipt.documents, disk, CancellationToken.None, () => true);
			const read = disk.readFile.bind(disk);
			disk.readFile = (uri, ...args) => { reads.push(uri.path); return read(uri, ...args); };
			assert.equal(await compare(), 'same');
			await writeFile(join(dir, 'a.md'), original.replace('😃', '🎯'));
			assert.equal(await compare(), 'different');
			const outside = join(temp, 'elsewhere');
			await rename(dir, outside);
			await symlink(outside, dir, 'junction');
			reads = [];
			assert.equal(await compare(), 'unavailable');
			assert.deepEqual(reads, []);
		} finally {
			store.dispose();
			await rm(temp, { recursive: true, force: true });
		}
	});
});
