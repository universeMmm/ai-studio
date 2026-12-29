/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { inspectLocalRuleDirectory } from '../../../src/vs/platform/ai/common/localRuleDirectory.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { createFileSystemProviderError, FileOperationError, FileOperationResult, FileSystemProviderErrorCode, FileType, type IFileSystemProvider } from '../../../src/vs/platform/files/common/files.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService } from './helpers/testMocks.js';

suite('Local rule directory without a submitted rule', () => {
	const root = URI.file('/work/项目');
	const parent = URI.joinPath(root, '.ai-studio');
	const folder = URI.joinPath(parent, 'rules');
	let files: MockFileService;
	let provider: IFileSystemProvider;
	let reads: number;
	const inspect = (allowed = () => true) => inspectLocalRuleDirectory(files, root, allowed);

	setup(async () => {
		files = new MockFileService();
		await files.createFolder(root);
		provider = files.getProvider('file')!;
		reads = 0;
		const read = files.readFile.bind(files);
		files.readFile = (...args) => { reads++; return read(...args); };
	});
	teardown(() => {
		files.dispose();
		assert.equal(reads, 0);
	});

	test('distinguishes a missing project from missing optional folders without listing ancestors', async () => {
		const listings: string[] = [];
		const list = provider.readdir.bind(provider);
		provider.readdir = uri => { listings.push(uri.path); return list(uri); };
		assert.equal(await inspectLocalRuleDirectory(files, URI.file('/missing'), () => true), 'unavailable');
		assert.equal(await inspect(), 'empty');
		assert.deepEqual(listings, []);
		await files.createFolder(parent);
		// Creating a folder itself calls resolve().
		listings.length = 0;
		assert.equal(await inspect(), 'empty');
		assert.deepEqual(listings, []);
		await files.createFolder(folder);
		assert.equal(await inspect(), 'empty');
		assert.deepEqual([...new Set(listings)], [folder.path]);
		await files.writeFile(URI.joinPath(folder, 'notes.txt'), VSBuffer.fromString('ignored'));
		await files.createFolder(URI.joinPath(folder, 'nested.md'));
		listings.length = 0;
		assert.equal(await inspect(), 'empty');
		await files.writeFile(URI.joinPath(folder, '新规则.md'), VSBuffer.alloc(0));
		assert.equal(await inspect(), 'present');
		assert.deepEqual([...new Set(listings)], [folder.path]);
	});

	test('a provider listing failure is not an empty folder even if FileService.resolve reports no children', async () => {
		await files.createFolder(folder);
		await files.writeFile(URI.joinPath(folder, 'rule.md'), VSBuffer.fromString('unreadable'));
		for (const code of [FileSystemProviderErrorCode.NoPermissions, FileSystemProviderErrorCode.FileNotFound, FileSystemProviderErrorCode.Unavailable]) {
			provider.readdir = async () => { throw createFileSystemProviderError('no listing', code); };
			assert.deepEqual((await files.resolve(folder)).children, []);
			assert.equal(await inspect(), 'unavailable');
		}
	});

	test('only a typed missing child under a verified directory counts as absence', async () => {
		const stat = files.stat.bind(files);
		const missing = new FileOperationError('missing', FileOperationResult.FILE_NOT_FOUND);
		for (const error of [missing, new FileOperationError('denied', FileOperationResult.FILE_PERMISSION_DENIED), new Error('ENOENT')]) {
			files.stat = async uri => {
				if (uri.path === parent.path) { throw error; }
				return stat(uri);
			};
			assert.equal(await inspect(), error === missing ? 'empty' : 'unavailable');
		}
		files.stat = async uri => uri.path === parent.path ? undefined! : stat(uri);
		assert.equal(await inspect(), 'unavailable');
		files.stat = async uri => uri.path === parent.path ? false as never : stat(uri);
		assert.equal(await inspect(), 'unavailable');
		files.stat = async uri => ({ ...await stat(uri), isSymbolicLink: undefined! });
		assert.equal(await inspect(), 'unavailable');
		files.stat = stat;
		await files.writeFile(parent, VSBuffer.fromString('not a directory'));
		assert.equal(await inspect(), 'unavailable');
	});

	test('an absent child does not certify a project that moved during its final lookup', async () => {
		const stat = files.stat.bind(files);
		let missing = 0;
		files.stat = uri => {
			if (uri.path === parent.path) { missing++; }
			return stat(uri);
		};
		files.realpath = async uri => uri.path === root.path && missing >= 2 ? URI.file('/changed') : uri;
		assert.equal(await inspect(), 'unavailable');
	});

	test('requires unambiguous names and file types in the candidate directory', async () => {
		await files.createFolder(folder);
		for (const listing of [
			[['rule.md', FileType.File | FileType.SymbolicLink]], [['dangling.md', FileType.SymbolicLink]], [['unknown.md', FileType.Unknown]],
			[['../outside.md', FileType.File]], [['.secret.md', FileType.File]], [['a.md', FileType.File], ['a.md', FileType.Directory]],
			['malformed.md'], [['malformed.txt']], null,
		]) {
			provider.readdir = async () => listing as [string, FileType][];
			assert.equal(await inspect(), 'unavailable', JSON.stringify(listing));
		}
	});

	test('rejects a forged fsPath, nonlocal roots and invalid access before the first lookup', async () => {
		let lookups = 0;
		files.realpath = async uri => { lookups++; return uri; };
		assert.equal(await inspect(() => false), 'unavailable');
		const cached = URI.revive({ ...root.toJSON(), fsPath: root.fsPath + '-outside' });
		for (const uri of [cached, URI.file('/work/../elsewhere'), root.with({ query: 'other' }), root.with({ scheme: 'virtual' }),
			root.with({ authority: 'host' }), URI.file('/work/.git')]) {
			assert.equal(await inspectLocalRuleDirectory(files, uri, () => true), 'unavailable');
		}
		assert.equal(lookups, 0);
	});

	test('stops after revocation during listing or a provider change during a metadata lookup', async () => {
		await files.createFolder(folder);
		let allowed = true;
		const access: string[] = [];
		const stat = files.stat.bind(files);
		files.stat = uri => { access.push('stat'); return stat(uri); };
		files.realpath = async uri => { access.push('path'); return uri; };
		provider.readdir = async () => { access.push('list'); allowed = false; return []; };
		assert.equal(await inspect(() => allowed), 'unavailable');
		assert.equal(access.at(-1), 'list');
		assert.equal(access.indexOf('list'), access.length - 1);
		const get = files.getProvider.bind(files);
		files.realpath = async uri => { files.getProvider = () => undefined; return uri; };
		access.length = 0;
		assert.equal(await inspect(), 'unavailable');
		files.getProvider = get;
		assert.deepEqual(access, []);
	});

	test('cannot use an old empty observation after path replacement, a new file or a transient redirect', async () => {
		await files.createFolder(folder);
		let listed = false;
		let enumerations = 0;
		provider.readdir = async () => { listed = true; enumerations++; return []; };
		for (const target of [root, parent, folder]) {
			listed = false;
			enumerations = 0;
			files.realpath = async uri => listed && uri.path === target.path ? URI.file('/changed') : uri;
			assert.equal(await inspect(), 'unavailable');
			assert.equal(enumerations, 1);
		}
		files.realpath = async uri => uri;
		listed = false;
		provider.readdir = async () => {
			if (listed) { return [['late.md', FileType.File]]; }
			listed = true;
			return [];
		};
		assert.equal(await inspect(), 'unavailable');
		const stat = files.stat.bind(files);
		files.stat = async uri => {
			const item = await stat(uri);
			return uri.path === folder.path && listed ? { ...item, ctime: item.ctime + 1 } : item;
		};
		listed = false;
		provider.readdir = async () => { listed = true; return []; };
		assert.equal(await inspect(), 'unavailable');
	});

	test('the disk provider accepts a linked workspace root but refuses a redirected rules folder', async () => {
		const store = new DisposableStore();
		const temp = await mkdtemp(join(tmpdir(), 'studio 空规则-'));
		try {
			const log = store.add(new NullLogService());
			const disk = store.add(new FileService(log));
			const actual = store.add(new DiskFileSystemProvider(log));
			store.add(disk.registerProvider('file', actual));
			const base = await realpath(temp);
			const project = join(base, '项目');
			const linked = join(base, 'linked');
			await mkdir(project);
			await symlink(project, linked, 'junction');
			const check = () => inspectLocalRuleDirectory(disk, URI.file(linked), () => true);
			assert.equal(await check(), 'empty');
			const rules = join(project, '.ai-studio', 'rules');
			await mkdir(rules, { recursive: true });
			assert.equal(await check(), 'empty');
			await writeFile(join(rules, 'nested file.md'), '');
			assert.equal(await check(), 'present');
			const outside = join(base, 'outside');
			await rename(rules, outside);
			await symlink(outside, rules, 'junction');
			let listings = 0;
			actual.readdir = async () => { listings++; return []; };
			assert.equal(await check(), 'unavailable');
			assert.equal(listings, 0);
		} finally {
			store.dispose();
			await rm(temp, { recursive: true, force: true });
		}
	});
});
