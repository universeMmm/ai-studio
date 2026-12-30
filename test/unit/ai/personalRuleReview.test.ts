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
import { Event } from '../../../src/vs/base/common/event.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore, toDisposable } from '../../../src/vs/base/common/lifecycle.js';
import { env } from '../../../src/vs/base/common/process.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { startPersonalRuleReview } from '../../../src/vs/platform/ai/browser/personalRuleReview.js';
import { emptyGlobalScope, emptyGlobalVersion, personalRuleLimit, preparePersonalRule, type PersonalRuleBinding } from '../../../src/vs/platform/ai/common/personalRuleInput.js';
import { projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import type { IConfigurationChangeEvent } from '../../../src/vs/platform/configuration/common/configuration.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { MockConfigurationService, MockFileService } from './helpers/testMocks.js';

const profile = 'profile';
const raw = '\uFEFF \r\n  PRIVATE_示例 🌱\n\t';
const root = URI.file('/work/repo');
const folder = (uri: URI) => new WorkspaceFolder({ uri, index: 0, name: 'repo' });
const config = URI.joinPath(root, projectConfigPath);
const home = URI.file('/home/用户');
const rule = URI.joinPath(home, '.ai-studio/AGENT.md');

async function receipt(root: URI, home: URI, name: 'AGENT.md' | 'CLAUDE.md' = 'AGENT.md') {
	const repository = '1'.repeat(64);
	const question = '2'.repeat(64);
	const proof = await preparePersonalRule(repository, question, profile, root, home, name, VSBuffer.fromString(raw));
	assert.ok(proof);
	return { ...proof, root: hash(root.toString()), repository, question, bytes: Buffer.byteLength(raw.trim()), source: 1 };
}

suite('Explicit verification of one personal rule', () => {
	const lifetime = new DisposableStore();
	let files: MockFileService;
	let configuration: MockConfigurationService;
	let binding: PersonalRuleBinding;
	let originalHome: string | undefined;
	let reads: string[], watched: string[], listings: string[];
	let stale: number;
	const start = (overrides?: Partial<Parameters<typeof startPersonalRuleReview>[0]>) => lifetime.add(startPersonalRuleReview({
		files, configuration, profile, folder: folder(root), binding, current: () => true,
		isDirty: () => false, invalidate: () => stale++, ...overrides,
	}));
	const write = async (uri: URI, value: string | VSBuffer) => {
		const updated = Event.toPromise(Event.filter(files.onDidFilesChange, event => event.affects(uri)));
		await files.writeFile(uri, typeof value === 'string' ? VSBuffer.fromString(value) : value);
		await updated;
	};
	const removeRule = async () => {
		const removed = Event.toPromise(Event.filter(files.onDidFilesChange, event => event.affects(rule)));
		await files.del(rule);
		await removed;
	};
	const changePolicy = () => configuration.onDidChangeConfigurationEmitter.fire(
		upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === toolPermissionsSetting }));

	setup(async () => {
		originalHome = env.HOME;
		env.HOME = home.fsPath;
		files = lifetime.add(new MockFileService());
		configuration = new MockConfigurationService();
		lifetime.add(configuration.onDidChangeConfigurationEmitter);
		binding = await receipt(root, home);
		await files.createFolder(root);
		await write(rule, raw);
		stale = 0;
		reads = [];
		watched = [];
		listings = [];
		const read = files.readFile.bind(files);
		files.readFile = (uri, ...args) => { reads.push(uri.path); return read(uri, ...args); };
		const provider = files.getProvider('file')!;
		provider.watch = uri => {
			watched.push(uri.path);
			return toDisposable(() => watched.splice(watched.indexOf(uri.path), 1));
		};
		const list = provider.readdir.bind(provider);
		provider.readdir = uri => { listings.push(uri.path); return list(uri); };
	});
	teardown(() => {
		if (originalHome === undefined) { delete env.HOME; }
		else { env.HOME = originalHome; }
		lifetime.clear();
		assert.deepEqual(listings, []);
	});

	async function absent(state: 'missing' | 'empty' | 'legacyEmpty' = 'missing'): Promise<PersonalRuleBinding> {
		const scope = await emptyGlobalScope(binding.repository, binding.question, profile, root, home);
		return { ...binding, scope, version: await emptyGlobalVersion(scope, state), source: null, bytes: 0 };
	}

	test('an absent global rule never grants a body read and monitors both fixed names only after verification', async () => {
		await removeRule();
		const empty = await absent();
		const legacy = URI.joinPath(home, '.ai-studio/CLAUDE.md');
		const review = start({ binding: empty });
		assert.deepEqual([reads, watched], [[], []]);
		assert.equal(await review.compare(CancellationToken.None), 'same');
		assert.deepEqual([...watched].sort(), [rule.path, legacy.path].sort());
		await write(legacy, raw);
		assert.equal(stale, 1);
		assert.deepEqual(watched, []);
		const changed = start({ binding: empty });
		assert.equal(await changed.compare(CancellationToken.None), 'different');
		changed.dispose();
		await write(rule, '');
		const blank = start({ binding: await absent('empty') });
		assert.equal(await blank.compare(CancellationToken.None), 'same');
		await write(rule, raw);
		assert.equal(blank.current(), false);
		assert.equal(await start({ binding: await absent('empty') }).compare(CancellationToken.None), 'different');
		assert.deepEqual(reads, []);
	});

	test('an empty receipt cannot impersonate the content path or survive a revoked permission', async () => {
		const empty = await absent();
		const check = (proof: PersonalRuleBinding) => start({ binding: proof }).compare(CancellationToken.None);
		assert.equal(await check({ ...empty, source: 1, bytes: binding.bytes }), 'unavailable');
		assert.equal(await check({ ...binding, source: null, bytes: 0 }), 'unavailable');
		assert.equal(await start({ profile: 'other', binding: empty }).compare(CancellationToken.None), 'unavailable');
		assert.deepEqual([reads, watched], [[], []]);
		let active = true;
		const stat = files.stat.bind(files);
		files.stat = async uri => {
			if (uri.path === rule.path) { active = false; }
			return stat(uri);
		};
		const pending = start({ binding: empty, current: () => active });
		assert.equal(await pending.compare(CancellationToken.None), 'unavailable');
		assert.equal(active, false);
		assert.deepEqual([reads, watched], [[], []]);
	});

	test('an empty check stops before probing a home or project that changed during authorization', async () => {
		const empty = await absent();
		const stat = files.stat.bind(files);
		const probed: string[] = [];
		files.stat = async uri => {
			if (uri.path.includes('/.ai-studio') && !uri.path.startsWith(root.path + '/')) { probed.push(uri.path); }
			return stat(uri);
		};
		for (const changed of [home, root]) {
			let lookups = 0;
			files.realpath = async uri => uri.path === changed.path && ++lookups > 1 ? URI.file('/other') : uri;
			const review = start({ binding: empty });
			assert.equal(await review.compare(CancellationToken.None), 'unavailable');
			assert.ok(lookups > 1);
			review.dispose();
			assert.deepEqual([probed, reads, watched], [[], [], []]);
		}
	});

	test('checks only the fixed file, compares the original bytes and releases its single watch', async () => {
		configuration.setValue(toolPermissionsSetting, { read_file: 'confirm' });
		const review = start();
		assert.deepEqual([reads, watched], [[], []]);
		assert.equal(await review.compare(CancellationToken.None), 'same');
		assert.equal(await review.compare(CancellationToken.None), 'same');
		assert.deepEqual(reads, [rule.path, rule.path]);
		assert.deepEqual(watched, [rule.path]);
		await write(URI.joinPath(home, '.ai-studio/unrelated.md'), 'ignored');
		assert.equal(stale, 0);
		review.dispose();
		assert.deepEqual(watched, []);
		assert.equal(configuration.onDidChangeConfigurationEmitter.hasListeners(), false);
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.equal(reads.length, 2);
		for (const replacement of [raw.slice(1), raw.replace('\r\n', '\n'), raw + ' ', '', '  ']) {
			await write(rule, replacement);
			const next = start();
			assert.equal(await next.compare(CancellationToken.None), 'different');
			next.dispose();
		}
		await write(rule, VSBuffer.wrap(Uint8Array.of(0xff)));
		assert.equal(await start().compare(CancellationToken.None), 'unavailable');
	});

	test('a legacy check observes only an active fallback and expires when AGENT.md appears', async () => {
		const legacy = URI.joinPath(home, '.ai-studio/CLAUDE.md');
		const old = await receipt(root, home, 'CLAUDE.md');
		await write(legacy, raw);
		assert.equal(await start({ binding: old }).compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, []);
		await removeRule();
		assert.equal(await start().compare(CancellationToken.None), 'unavailable');
		assert.equal(await start({ binding: old, isDirty: uri => uri.path === rule.path }).compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, []);
		const check = start({ binding: old });
		assert.equal(await check.compare(CancellationToken.None), 'same');
		assert.deepEqual(reads, [legacy.path]);
		assert.deepEqual(watched, [legacy.path, rule.path]);
		await write(rule, raw);
		assert.equal(check.current(), false);
		assert.deepEqual(watched, []);
		assert.equal(await start({ binding: old }).compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, [legacy.path]);
		assert.equal(await start().compare(CancellationToken.None), 'same');
		assert.deepEqual(reads, [legacy.path, rule.path]);
	});

	test('rejects a changed scope, revoked access and dirty inputs before any lookup', async () => {
		let lookups = 0;
		files.realpath = async uri => { lookups++; return uri; };
		for (const change of [{ root: binding.root + 1 }, { question: 'a'.repeat(64) }, { repository: 'b'.repeat(64) }, { scope: 'c'.repeat(64) }]) {
			assert.equal(await start({ binding: { ...binding, ...change } }).compare(CancellationToken.None), 'unavailable');
		}
		const cached = URI.revive({ ...root.toJSON(), fsPath: '/redirected' });
		for (const change of [{ profile: 'different' }, { current: () => false }, { folder: folder(cached) },
			{ isDirty: (uri: URI) => uri.path === config.path }, { isDirty: (uri: URI) => uri.path === rule.path }]) {
			assert.equal(await start(change).compare(CancellationToken.None), 'unavailable');
		}
		assert.equal(await start().compare(CancellationToken.Cancelled), 'unavailable');
		configuration.setValue(toolPermissionsSetting, { read_file: 'deny' });
		assert.equal(await start().compare(CancellationToken.None), 'unavailable');
		configuration.setValue(toolPermissionsSetting, { read_file: 'allow' });
		const original = start();
		env.HOME = URI.file('/another').fsPath;
		assert.equal(await original.compare(CancellationToken.None), 'unavailable');
		assert.equal(await start().compare(CancellationToken.None), 'unavailable');
		assert.equal(lookups, 0);
		assert.deepEqual([reads, watched], [[], []]);
	});

	test('respects project restrictions and stops during the project configuration lookup', async () => {
		for (const json of ['{"version":1,"disabledTools":["read_file"]}', '{']) {
			await write(config, json);
			const review = start();
			assert.equal(await review.compare(CancellationToken.None), 'unavailable');
			review.dispose();
		}
		assert.deepEqual(reads, [config.path, config.path]);
		assert.deepEqual(watched, []);
		await write(config, '{"version":1}');
		const stat = files.stat.bind(files);
		files.stat = async uri => {
			const info = await stat(uri);
			if (uri.path === config.path) { changePolicy(); }
			return info;
		};
		assert.equal(await start().compare(CancellationToken.None), 'unavailable');
		assert.equal(stale, 1);
		assert.equal(reads.length, 2);
	});

	test('rejects a project alias, a redirected parent, a linked file and an oversized or missing source before opening', async () => {
		for (const [from, to] of [[root, home], [root, URI.joinPath(home, '.ai-studio')], [home, root],
			[URI.joinPath(home, '.ai-studio'), URI.joinPath(root, '.ai-studio')], [rule, URI.joinPath(root, 'AGENT.md')]]) {
			files.realpath = async uri => uri.path === from.path ? to : uri;
			assert.equal(await start().compare(CancellationToken.None), 'unavailable');
		}
		files.realpath = async uri => uri;
		const stat = files.stat.bind(files);
		for (const change of [{ isSymbolicLink: true }, { resource: root }, { size: personalRuleLimit + 1 }, { etag: '' }]) {
			files.stat = async uri => uri.path === rule.path ? { ...await stat(uri), ...change } : stat(uri);
			assert.equal(await start().compare(CancellationToken.None), 'unavailable');
		}
		files.stat = stat;
		await removeRule();
		assert.equal(await start().compare(CancellationToken.None), 'unavailable');
		assert.deepEqual([reads, watched], [[], []]);
	});

	test('discards late bytes on revocation, cancellation, dirtiness, closure or a different file identity', async () => {
		const read = files.readFile.bind(files);
		for (const mode of ['revoke', 'cancel', 'dirty', 'close', 'etag', 'resource', 'redirect', 'config']) {
			let dirty = false;
			const token = lifetime.add(new CancellationTokenSource());
			const review = start({ isDirty: () => dirty });
			files.realpath = async uri => uri;
			files.readFile = async (...args) => {
				const result = await read(...args);
				if (args[0].path === rule.path) {
					switch (mode) {
						case 'revoke': changePolicy(); break;
						case 'cancel': token.cancel(); break;
						case 'dirty': dirty = true; break;
						case 'close': review.dispose(); break;
						case 'etag': return { ...result, etag: 'changed' };
						case 'resource': return { ...result, resource: root };
						case 'redirect': files.realpath = async uri => uri.path === home.path ? root : uri; break;
						case 'config': await write(config, '{"version":1,"disabledTools":["read_file"]}'); break;
					}
				}
				return result;
			};
			assert.equal(await review.compare(token.token), 'unavailable', mode);
			review.dispose();
			assert.deepEqual(watched, []);
		}
		assert.equal(stale, 2);
		assert.equal(reads.length, 8);
	});

	test('invalidates on deletion, ignores late notifications and never reopens a stale source', async () => {
		const review = start();
		assert.equal(await review.compare(CancellationToken.None), 'same');
		await removeRule();
		assert.equal(stale, 1);
		assert.equal(review.current(), false);
		assert.deepEqual(watched, []);
		await write(rule, raw);
		changePolicy();
		assert.equal(stale, 1);
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.equal(reads.length, 1);
	});

	test('a provider-side rename without a local file operation immediately retires the watch', async () => {
		const review = start();
		assert.equal(await review.compare(CancellationToken.None), 'same');
		const changed = Event.toPromise(Event.filter(files.onDidFilesChange, event => event.affects(rule)));
		await files.getProvider('file')!.rename(rule, URI.joinPath(home, 'elsewhere.md'), { overwrite: false });
		await changed;
		assert.equal(stale, 1);
		assert.deepEqual(watched, []);
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, [rule.path]);
	});

	test('a previously granted check cannot follow a workspace link into a different project', async () => {
		let project = URI.file('/real/repo');
		files.realpath = async uri => uri.path === root.path ? project : uri;
		const review = start();
		assert.equal(await review.compare(CancellationToken.None), 'same');
		project = URI.file('/real/replacement');
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, [rule.path]);
	});

	async function withTemporaryHome(run: (disk: FileService, home: URI, root: URI, dir: string) => Promise<void>) {
		const temp = await mkdtemp(join(tmpdir(), 'studio-personal-'));
		const store = new DisposableStore();
		try {
			const base = await realpath(temp);
			const home = URI.file(join(base, '用户'));
			const root = URI.joinPath(home, 'repo');
			const dir = join(home.fsPath, '.ai-studio');
			await mkdir(root.fsPath, { recursive: true });
			env.HOME = home.fsPath;
			const log = store.add(new NullLogService());
			const disk = store.add(new FileService(log));
			const provider = store.add(new DiskFileSystemProvider(log));
			provider.watch = () => toDisposable(() => { });
			store.add(disk.registerProvider('file', provider));
			const read = disk.readFile.bind(disk);
			disk.readFile = (uri, ...args) => { reads.push(uri.fsPath); return read(uri, ...args); };
			await run(disk, home, root, dir);
		} finally {
			store.dispose();
			await rm(temp, { recursive: true, force: true });
		}
	}

	test('the disk provider distinguishes an absent folder, both empty filenames and a newly added rule without reading bodies', () =>
		withTemporaryHome(async (disk, home, root, dir) => {
			const scope = await emptyGlobalScope(binding.repository, binding.question, profile, root, home);
			const check = async (state: 'missing' | 'empty' | 'legacyEmpty') => {
				const proof: PersonalRuleBinding = { ...binding, root: hash(root.toString()), scope, version: await emptyGlobalVersion(scope, state), source: null, bytes: 0 };
				const review = start({ binding: proof, files: disk, folder: folder(root) });
				try { return await review.compare(CancellationToken.None); }
				finally { review.dispose(); }
			};
			assert.equal(await check('missing'), 'same');
			await mkdir(dir);
			assert.equal(await check('missing'), 'same');
			await writeFile(join(dir, 'CLAUDE.md'), '');
			assert.equal(await check('legacyEmpty'), 'same');
			assert.equal(await check('missing'), 'different');
			await writeFile(join(dir, 'AGENT.md'), '');
			assert.equal(await check('legacyEmpty'), 'different');
			await writeFile(join(dir, 'CLAUDE.md'), raw);
			assert.equal(await check('empty'), 'same');
			await writeFile(join(dir, 'AGENT.md'), raw);
			assert.equal(await check('empty'), 'different');
			await rename(dir, dir + '-old');
			await symlink(root.fsPath, dir, 'junction');
			assert.equal(await check('missing'), 'unavailable');
			assert.deepEqual(reads, []);
		}));

	test('the disk provider never reads a redirected personal directory', () =>
		withTemporaryHome(async (disk, home, root, dir) => {
			const outside = join(root.fsPath, 'other');
			await mkdir(dir);
			await mkdir(outside);
			await writeFile(join(dir, 'AGENT.md'), raw);
			await writeFile(join(outside, 'AGENT.md'), raw);
			const binding = await receipt(root, home);
			const check = () => start({ binding, files: disk, folder: folder(root) });
			const first = check();
			assert.equal(await first.compare(CancellationToken.None), 'same');
			first.dispose();
			await rename(dir, dir + '-old');
			await symlink(outside, dir, 'junction');
			const second = check();
			assert.equal(await second.compare(CancellationToken.None), 'unavailable');
			second.dispose();
			assert.deepEqual(reads, [join(dir, 'AGENT.md')]);
		}));
});
