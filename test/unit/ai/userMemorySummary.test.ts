/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { env } from '../../../src/vs/base/common/process.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { userMemoryReviewLimits } from '../../../src/vs/platform/ai/common/userMemoryInput.js';
import { UserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService } from './helpers/testMocks.js';

const folder = URI.file((env.HOME || env.USERPROFILE) + '/.ai-studio/memory');
const target = URI.joinPath(folder, 'simple.md');
const entry = { name: 'simple', type: 'reference', description: '只显示标题与简介', content: 'PRIVATE_BODY' } as const;
const none = CancellationToken.None;
const allow = () => true;

suite('Explicit review of user memory summaries in an in-memory file service', () => {
	let files: MockFileService;
	let store: UserMemoryStore;
	setup(() => {
		files = new MockFileService();
		store = new UserMemoryStore(files, new NullLogService());
	});
	teardown(() => files.dispose());

	test('matches recall order and legacy defaults while omitting bodies, names of files and paths', async () => {
		assert.equal(await store.readSummaries(none, allow), undefined);
		await store.write(entry);
		await files.writeFile(URI.joinPath(folder, 'private-filename.md'), VSBuffer.fromString('---\r\nname: 构建\r\ndescription: 测试\r\ntype: project\r\n---\r\nPRIVATE_OTHER'));
		await files.writeFile(URI.joinPath(folder, 'fallback.md'), VSBuffer.fromString('---\ndescription: default\n---\nPRIVATE_3'));
		await files.writeFile(URI.joinPath(folder, 'unrelated.txt'), VSBuffer.fromString('PRIVATE_4'));
		const actual = await store.readSummaries(none, allow);
		assert.deepEqual(actual, [
			{ name: entry.name, description: entry.description, type: entry.type },
			{ name: '构建', description: '测试', type: 'project' },
			{ name: 'fallback', description: 'default', type: 'reference' },
		]);
		assert.deepEqual(actual, (await store.list()).map(({ name, description, type }) => ({ name, description, type })));
		assert.doesNotMatch(JSON.stringify(actual), /PRIVATE|private-filename|\.md|file:\/\//);
		await store.write({ ...entry, content: 'only the private notes changed' });
		assert.deepEqual(await store.readSummaries(none, allow), actual);
	});

	test('denial, cancellation and revocation at a file boundary never return partial data', async () => {
		await store.write(entry);
		await store.write({ ...entry, name: 'second' });
		let operations = 0;
		const stat = files.stat.bind(files);
		files.stat = async uri => { operations++; return stat(uri); };
		assert.equal(await store.readSummaries(none, () => false), undefined);
		assert.equal(await store.readSummaries(CancellationToken.Cancelled, allow), undefined);
		assert.equal(await store.readSummaries(none, () => { throw new Error('permission lost'); }), undefined);
		assert.equal(operations, 0);
		const read = files.readFile.bind(files);
		for (const cancel of [true, false]) {
			const source = new CancellationTokenSource();
			let allowed = true, reads = 0;
			files.readFile = async (...args) => {
				reads++;
				const result = await read(...args);
				if (cancel) { source.cancel(); } else { allowed = false; }
				return result;
			};
			try {
				assert.equal(await store.readSummaries(source.token, () => allowed), undefined);
				assert.equal(reads, 1);
			} finally { source.dispose(); }
		}
	});

	test('rejects redirected memory homes, symbolic links and a file redirected during reading', async () => {
		await store.write(entry);
		const read = files.readFile.bind(files);
		let reads = 0;
		files.readFile = async (...args) => { reads++; return read(...args); };
		const real = files.realpath.bind(files);
		files.realpath = async uri => uri.path === folder.path ? URI.file('/other') : uri;
		assert.equal(await store.readSummaries(none, allow), undefined);
		files.realpath = real;
		const stat = files.stat.bind(files);
		for (const name of ['.ai-studio', 'memory', 'simple.md']) {
			files.stat = async uri => ({ ...await stat(uri), isSymbolicLink: uri.path.endsWith('/' + name) });
			assert.equal(await store.readSummaries(none, allow), undefined);
		}
		files.stat = stat;
		assert.equal(reads, 0);
		files.realpath = async uri => reads && uri.path === target.path ? URI.file('/changed') : uri;
		assert.equal(await store.readSummaries(none, allow), undefined);
		assert.equal(reads, 1);
	});

	test('does not reconcile a partial list after a file error, invalid UTF-8 or malformed markdown', async () => {
		await store.write(entry);
		const bad = URI.joinPath(folder, 'bad.md');
		for (const data of [VSBuffer.fromString('---\ntype: feedback\n'), VSBuffer.fromString('---\nname: a\n---bad\n'), VSBuffer.wrap(new Uint8Array([0xff, 0xfe]))]) {
			await files.writeFile(bad, data);
			assert.equal(await store.readSummaries(none, allow), undefined);
		}
		await store.write({ ...entry, name: 'bad' });
		const read = files.readFile.bind(files);
		files.readFile = async (...args) => {
			if (args[0].path === bad.path) { throw new Error('lost source'); }
			return read(...args);
		};
		assert.equal(await store.readSummaries(none, allow), undefined);
		assert.deepEqual(await store.list(), [entry]);
	});

	test('rechecks the earlier file version and directory contents before publishing', async () => {
		const read = files.readFile.bind(files);
		await store.write(entry);
		await store.write({ ...entry, name: 'second' });
		for (const name of ['simple', 'added']) {
			files.readFile = async (...args) => {
				const data = await read(...args);
				if (args[0].path.endsWith('second.md')) { await store.write({ ...entry, name, description: 'changed' }); }
				return data;
			};
			assert.equal(await store.readSummaries(none, allow), undefined);
		}
	});

	test('rejects oversized memory files and collections without returning a prefix', async () => {
		const { fileBytes, totalBytes, entries } = userMemoryReviewLimits;
		await store.write({ ...entry, content: 'a'.repeat(fileBytes) });
		assert.equal(await store.readSummaries(none, allow), undefined);
		await store.write(entry);
		for (let i = 0; i <= totalBytes / fileBytes; i++) {
			await store.write({ ...entry, name: 'file' + i, content: 'a'.repeat(fileBytes - 1024) });
		}
		assert.equal(await store.readSummaries(none, allow), undefined);
		for (let i = 0; i < entries; i++) { await store.write({ ...entry, name: 'file' + i }); }
		assert.equal(await store.readSummaries(none, allow), undefined);
	});

	test('watches in-app writes, external renames and deletion only for the active subscription', async () => {
		await store.write(entry);
		const provider = files.getProvider('file')!;
		const watched = Promise.withResolvers<URI>();
		let disposed = false;
		provider.watch = uri => {
			watched.resolve(uri);
			return { dispose: () => { disposed = true; } };
		};
		let changes = 0;
		const listener = store.watchSummaries(() => { changes++; });
		try {
			assert.equal((await watched.promise).toString(), folder.toString());
			const flush = Event.toPromise(files.onDidFilesChange);
			await store.write({ ...entry, description: 'new' });
			assert.ok(changes > 0);
			await flush;
			const beforeRename = changes;
			const observed = Event.toPromise(files.onDidFilesChange);
			await provider.rename(target, URI.joinPath(folder, 'next.md'), { overwrite: false });
			await observed;
			assert.ok(changes > beforeRename);
			const before = changes;
			await store.delete('next');
			assert.ok(changes > before);
		} finally { listener.dispose(); }
		assert.equal(disposed, true);
		const closed = changes;
		await store.write(entry);
		assert.equal(changes, closed);
	});

	test('no directory watcher survives a revoked or redirected subscription', async () => {
		await store.write(entry);
		let watches = 0;
		files.getProvider('file')!.watch = () => { watches++; return { dispose() { } }; };
		store.watchSummaries(() => assert.fail('closed')).dispose();
		files.realpath = async () => URI.file('/other');
		const listener = store.watchSummaries(() => assert.fail('redirected'));
		try {
			assert.equal(await store.readSummaries(none, allow), undefined);
			assert.equal(watches, 0);
		} finally { listener.dispose(); }
	});
});
