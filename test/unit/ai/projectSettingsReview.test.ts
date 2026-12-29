/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { inspectProjectConfig, loadReviewedProjectConfiguration, reviewProjectSettings } from '../../../src/vs/platform/ai/browser/projectSettingsReview.js';
import { projectConfigBytes, projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { prepareProjectSettings, type ProjectSettingsBinding } from '../../../src/vs/platform/ai/common/projectSettingsInput.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { FileOperationError, FileOperationResult } from '../../../src/vs/platform/files/common/files.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { MockFileService } from './helpers/testMocks.js';

const root = URI.file('/work/配置');
const folder = (uri: URI) => new WorkspaceFolder({ uri, name: 'repo', index: 0 });
const parent = URI.joinPath(root, '.ai-studio');
const config = URI.joinPath(root, projectConfigPath);
const raw = '\uFEFF{"version":1,"preferredModelId":"甲","disabledTools":["mcp:sample"]}\r\n';
const current = () => true;

async function receipt(text: string | null, uri = root): Promise<ProjectSettingsBinding> {
	const repository = '1'.repeat(64);
	const question = '2'.repeat(64);
	const digest = text === null ? null : createHash('sha256').update(text).digest('hex');
	return { repository, question, root: hash(uri.toString()), ...await prepareProjectSettings(repository, question, uri, digest) };
}

suite('Review saved project settings', () => {
	let files: MockFileService;
	let reads: string[];
	let missing: ProjectSettingsBinding, present: ProjectSettingsBinding;
	const inspect = () => inspectProjectConfig(files, root, current);
	const review = (binding: ProjectSettingsBinding, allowed = current, token = CancellationToken.None) =>
		reviewProjectSettings(binding, files, folder(root), token, allowed);
	const write = (text: string) => files.writeFile(config, VSBuffer.fromString(text));
	setup(async () => {
		files = new MockFileService();
		await files.createFolder(root);
		missing = await receipt(null);
		present = await receipt(raw);
		reads = [];
		const read = files.readFile.bind(files);
		files.readFile = (...args) => { reads.push(args[0].path); return read(...args); };
	});
	teardown(() => files.dispose());

	test('confirmed absence never lists directories or reads a newly added config, even an oversized or malformed one', async () => {
		const provider = files.getProvider('file')!;
		const list = provider.readdir.bind(provider);
		let listings = 0;
		provider.readdir = uri => { listings++; return list(uri); };
		assert.equal(await review(missing), 'same');
		assert.equal(listings, 0);
		await files.createFolder(parent);
		listings = 0;
		assert.equal(await review(missing), 'same');
		assert.equal(listings, 0);
		for (const text of [raw, '', '{', 'x'.repeat(projectConfigBytes + 1)]) {
			await write(text);
			listings = 0;
			assert.equal(await inspect(), 'present');
			assert.equal(await review(missing), 'different');
			assert.equal(listings, 0);
		}
		assert.deepEqual(reads, []);
	});

	test('compares the complete validated bytes including model, tool identity, BOM and whitespace', async () => {
		await write(raw);
		assert.equal(await review(present), 'same');
		assert.deepEqual(reads, [config.path]);
		for (const value of [raw.replace('甲', '乙'), raw.replace('sample', 'second'), raw.slice(1), raw.trimEnd()]) {
			await write(value);
			assert.equal(await review(present), 'different');
		}
		assert.deepEqual([...new Set(reads)], [config.path]);
	});

	test('enforces read_file only when needed and still reports drift when a config disables it', async () => {
		const restricted = raw.replace('mcp:sample', 'read_file');
		const proof = await receipt(restricted);
		await write(restricted);
		assert.equal(await review(proof), 'same');
		const requireRead = (binding: ProjectSettingsBinding) => reviewProjectSettings(binding, files, folder(root), CancellationToken.None, current, true);
		assert.equal(await requireRead(proof), 'unavailable');
		assert.equal(await requireRead(present), 'different');
		await write(raw);
		assert.equal(await requireRead(present), 'same');
	});

	test('removal, excessive size, invalid schema and invalid UTF-8 cannot confirm the original input', async () => {
		await write('x'.repeat(projectConfigBytes + 1));
		assert.equal(await review(present), 'unavailable');
		assert.deepEqual(reads, []);
		await write('{"version":1,"path":"../elsewhere"}');
		assert.equal(await review(present), 'unavailable');
		await files.writeFile(config, VSBuffer.wrap(Uint8Array.of(255)));
		assert.equal(await review(present), 'unavailable');
		await write(raw);
		await files.del(config);
		assert.equal(await review(present), 'unavailable');
		assert.deepEqual(reads, [config.path, config.path]);
	});

	test('requires a bound repository, question, root and presence proof before any lookup', async () => {
		let lookups = 0;
		const stat = files.stat.bind(files);
		files.stat = uri => { lookups++; return stat(uri); };
		files.realpath = async uri => { lookups++; return uri; };
		for (const change of [{ repository: '3'.repeat(64) }, { question: '4'.repeat(64) }, { root: 0 }, { present: false },
			{ scope: missing.scope }, { version: '' }]) {
			assert.equal(await review({ ...present, ...change }), 'unavailable');
		}
		assert.equal(await review({ ...missing, version: present.version }), 'unavailable');
		assert.equal(await review(present, () => false), 'unavailable');
		assert.equal(await review(present, current, CancellationToken.Cancelled), 'unavailable');
		const cached = URI.revive({ ...root.toJSON(), fsPath: root.fsPath + '-outside' });
		for (const uri of [cached, URI.file('/work/../outside'), root.with({ query: 'extra' }), root.with({ scheme: 'virtual' }),
			root.with({ fragment: 'other' }), root.with({ authority: 'host' }), URI.file('/work/.git')]) {
			assert.equal(await inspectProjectConfig(files, uri, current), 'unavailable');
		}
		assert.equal(lookups, 0);
	});

	test('only typed missing descendants under a real workspace can certify absence', async () => {
		assert.equal(await inspectProjectConfig(files, URI.file('/missing'), current), 'unavailable');
		await files.createFolder(parent);
		const stat = files.stat.bind(files);
		for (const target of [parent, config]) {
			for (const error of [new Error('ENOENT'), new FileOperationError('denied', FileOperationResult.FILE_PERMISSION_DENIED)]) {
				files.stat = async uri => {
					if (uri.path === target.path) { throw error; }
					return stat(uri);
				};
				assert.equal(await review(missing), 'unavailable');
			}
			files.stat = async uri => uri.path === target.path ? undefined! : stat(uri);
			assert.equal(await inspect(), 'unavailable');
		}
		files.stat = stat;
		await files.createFolder(config);
		assert.equal(await inspect(), 'unavailable');
		assert.deepEqual(reads, []);
	});

	test('rejects malformed metadata, forged resources and redirected paths before a content read', async () => {
		await write(raw);
		const stat = files.stat.bind(files);
		for (const target of [root, parent, config]) {
			for (const patch of [{ isSymbolicLink: undefined! }, { isSymbolicLink: true }, { size: -1 }, { etag: '' },
				{ ctime: NaN }, { mtime: NaN }, { resource: URI.file('/outside') }, { isDirectory: true, isFile: true }]) {
				files.stat = async uri => uri.path === target.path ? { ...await stat(uri), ...patch } : stat(uri);
				assert.equal(await review(present), 'unavailable');
			}
		}
		files.stat = stat;
		for (const target of [parent, config]) {
			files.realpath = async uri => uri.path === target.path ? URI.file('/elsewhere') : uri;
			assert.equal(await review(present), 'unavailable');
		}
		assert.deepEqual(reads, []);
	});

	test('rechecks absence after a transient miss, permits unrelated root changes, and detects a late root switch', async () => {
		await write(raw);
		const stat = files.stat.bind(files);
		let seen = 0;
		files.stat = async uri => {
			if (uri.path === config.path && !seen++) { throw new FileOperationError('missing', FileOperationResult.FILE_NOT_FOUND); }
			return stat(uri);
		};
		assert.equal(await inspect(), 'unavailable');
		files.stat = async uri => uri.path === root.path ? { ...await stat(uri), etag: String(++seen) } : stat(uri);
		assert.equal(await review(present), 'same');
		files.stat = async uri => uri.path === root.path ? { ...await stat(uri), ctime: ++seen } : stat(uri);
		assert.equal(await inspect(), 'unavailable');
		files.stat = stat;
		seen = 0;
		files.realpath = async uri => uri.path === root.path && ++seen > 2 ? URI.file('/other') : uri;
		assert.equal(await inspect(), 'unavailable');
	});

	test('stops on revoked permission, replaced provider or cancelled read without subsequent file calls', async () => {
		await write(raw);
		const stat = files.stat.bind(files);
		const get = files.getProvider.bind(files);
		let allowed = true;
		const access: string[] = [];
		files.realpath = async uri => { access.push('resolve'); return uri; };
		files.stat = uri => { access.push('stat'); allowed = false; return stat(uri); };
		assert.equal(await review(present, () => allowed), 'unavailable');
		assert.deepEqual(access, ['resolve', 'stat']);
		access.length = 0;
		files.stat = uri => { access.push('stat'); return stat(uri); };
		files.realpath = async uri => { files.getProvider = () => undefined; return uri; };
		assert.equal(await review(present), 'unavailable');
		assert.equal(access.length, 0);
		files.getProvider = get;
		files.realpath = async uri => { access.push('resolve'); return uri; };
		const token = new CancellationTokenSource();
		const read = files.readFile.bind(files);
		files.readFile = async (...args) => {
			const result = await read(...args);
			access.push('read');
			token.cancel();
			return result;
		};
		try {
			assert.equal(await review(present, current, token.token), 'unavailable');
			assert.equal(access.at(-1), 'read');
			assert.deepEqual(reads, [config.path]);
		} finally { token.dispose(); }
	});

	test('validates the read resource and size and rechecks metadata after the read', async () => {
		await write(raw);
		const read = files.readFile.bind(files);
		for (const patch of [{ resource: root }, { value: VSBuffer.fromString('{"version":1}') }, { etag: 'drift' }]) {
			files.readFile = async (...args) => ({ ...await read(...args), ...patch });
			assert.equal(await review(present), 'unavailable');
		}
		files.readFile = read;
		reads.length = 0;
		const stat = files.stat.bind(files);
		files.stat = async uri => {
			const info = await stat(uri);
			return reads.length && uri.path === config.path ? { ...info, ctime: info.ctime + 1 } : info;
		};
		assert.equal(await review(present), 'unavailable');
	});

	test('the disk provider supports a linked workspace, preserving its logical URI, but refuses redirected descendants', async () => {
		const store = new DisposableStore();
		const temp = await mkdtemp(join(tmpdir(), 'studio 配置-'));
		try {
			const log = store.add(new NullLogService());
			const disk = store.add(new FileService(log));
			store.add(disk.registerProvider('file', store.add(new DiskFileSystemProvider(log))));
			const base = await realpath(temp);
			const actual = join(base, 'project');
			const linked = join(base, 'linked');
			const uri = URI.file(linked);
			await mkdir(actual);
			await symlink(actual, linked, 'junction');
			const compare = async (text: string | null) => reviewProjectSettings(await receipt(text, uri), disk, folder(uri), CancellationToken.None, current);
			assert.equal(await compare(null), 'same');
			const directory = join(actual, '.ai-studio');
			await mkdir(directory);
			await writeFile(join(actual, projectConfigPath), raw);
			assert.equal(await compare(raw), 'same');
			const loaded = await loadReviewedProjectConfiguration(disk, folder(uri), CancellationToken.None, current);
			assert.equal(loaded?.configUri.toString(), URI.joinPath(uri, projectConfigPath).toString());
			await rename(join(actual, projectConfigPath), join(directory, 'old.json'));
			assert.equal(await compare(raw), 'unavailable');
			assert.equal(await compare(null), 'same');
			await rename(join(directory, 'old.json'), join(actual, projectConfigPath));
			const outside = join(base, 'outside');
			await rename(directory, outside);
			await symlink(outside, directory, 'junction');
			let accesses = 0;
			disk.readFile = async () => { accesses++; throw new Error('redirected'); };
			assert.equal(await compare(raw), 'unavailable');
			assert.equal(await compare(null), 'unavailable');
			assert.equal(accesses, 0);
		} finally {
			store.dispose();
			await rm(temp, { recursive: true, force: true });
		}
	});
});
