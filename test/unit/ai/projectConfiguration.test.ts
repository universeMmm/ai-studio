/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { loadProjectConfiguration, ProjectConfigurationError, resolveTurnProject } from '../../../src/vs/platform/ai/browser/projectConfiguration.js';
import { parseProjectConfiguration, projectConfigBytes, projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { IWorkspaceContextService, Workspace, WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';

suite('Project settings document', () => {
	test('version one preserves the exact prompt, saved model ID and host tool identities in an immutable snapshot', () => {
		const input = {
			version: 1, preferredModelId: 'vendor/model-alpha', promptTemplate: '保留行尾。\n  Explain the change.\n',
			disabledTools: ['write_file', 'run_command', 'Agent', 'mcp:server.search', 'extension:publisher.extension.tool'],
		};
		const result = parseProjectConfiguration(JSON.stringify(input));
		assert.deepEqual(result, input);
		assert.ok(Object.isFrozen(result) && Object.isFrozen(result.disabledTools));
		assert.deepEqual(parseProjectConfiguration('{"version":1}'), { version: 1, disabledTools: [] });
	});

	test('strict JSON rejects malformed text, duplicate keys and non-object roots without disclosing values', () => {
		for (const text of [
			'', 'null', '[]', '42', '{}', '{"version":"1"}', '{"version":2}', '{"version":1,}', '{"version":1/*private-marker*/}',
			'{"version":1,"version":1}', '{"version":1,"disabledTools":["write_file"],"d\\u0069sabledTools":[]}',
			'{"version":1,"__proto__":{"disabledTools":[]}}', '{"version":1,"private-marker":true}',
		]) {
			assert.throws(() => parseProjectConfiguration(text), error => error instanceof ExpectedError && !error.message.includes('private-marker'));
		}
		assert.throws(() => parseProjectConfiguration('{\r\n"version":1,\r\n"promptTemplate":private-marker}'),
			error => error instanceof ExpectedError && /第 3 行/.test(error.message) && !error.message.includes('private-marker'));
	});

	test('rejects private settings, unknown or duplicate tools and invalid values instead of dropping one restriction', () => {
		for (const fields of [
			{ apiKey: 'private-marker' }, { endpoint: 'https://private-marker.invalid' }, { commandSandbox: 'off' },
			{ keylessEndpoint: {} }, { toolPermissions: { write_file: 'allow' } }, { commandApproval: 'never' },
			...[null, '  ', 'a\0b', 'x'.repeat(16_385), {}].map(promptTemplate => ({ promptTemplate })),
			...[null, '', ' model', 'https://private-marker.invalid', 'a\nb', 'a\u202eb', 'm'.repeat(257)].map(preferredModelId => ({ preferredModelId })),
			...[false, {}, 'write_file', [1], ['write_file', 'write_file'], ['write_file', 'not_a_tool'], ['mcp:'], ['extension: '],
				['mcp:a\nb'], ['extension:' + 'x'.repeat(504)], Array.from({ length: 129 }, (_, i) => 'mcp:tool' + i)].map(disabledTools => ({ disabledTools })),
		]) {
			assert.throws(() => parseProjectConfiguration(JSON.stringify({ version: 1, ...fields })),
				error => error instanceof ExpectedError && !error.message.includes('private-marker'), JSON.stringify(Object.keys(fields)));
		}
	});
});

suite('Project settings on disk', () => {
	type Turn = Parameters<typeof resolveTurnProject>[0];
	let temp: string;
	let store: DisposableStore;
	let files: FileService;
	let roots: Workspace;
	let a: WorkspaceFolder;
	let b: WorkspaceFolder;
	let reads: string[];
	let stats: string[];
	let afterRead: (() => Promise<void>) | undefined;
	const parser = 'src/lib/parser.ts';
	const write = async (uri: URI, text: string | Uint8Array) => {
		await mkdir(dirname(uri.fsPath), { recursive: true });
		await writeFile(uri.fsPath, text);
	};
	const save = (root: WorkspaceFolder, text: string, disabledTools: string[] = []) =>
		write(root.toResource(projectConfigPath), JSON.stringify({ version: 1, promptTemplate: text, disabledTools }));
	const resolve = (options: Partial<Turn> = {}) => resolveTurnProject({
		files, trusted: true, attachments: [], instruction: '请检查这个项目', token: CancellationToken.None,
		workspace: upcastPartial<IWorkspaceContextService>({ getWorkspace: () => roots, getWorkspaceFolder: uri => roots.getFolder(uri) }),
		choose: async () => assert.fail('Unexpected project choice'),
		...options,
	});

	setup(async () => {
		temp = await realpath(await mkdtemp(join(tmpdir(), 'studio 配置-')));
		[a, b] = ['甲', '乙'].map((name, index) => new WorkspaceFolder({ name, index, uri: URI.file(join(temp, name)) }));
		roots = new Workspace('projects', [a, b], false, null, () => isWindows);
		await Promise.all(roots.folders.map(root => write(root.toResource(parser), 'export const value = 1;')));
		store = new DisposableStore();
		const log = store.add(new NullLogService());
		files = store.add(new FileService(log));
		store.add(files.registerProvider('file', store.add(new DiskFileSystemProvider(log))));
		reads = [];
		stats = [];
		afterRead = undefined;
		const read = files.readFile.bind(files);
		const stat = files.stat.bind(files);
		files.stat = async uri => { stats.push(uri.fsPath); return stat(uri); };
		files.readFile = async (...args) => {
			reads.push(args[0].fsPath);
			const result = await read(...args);
			await afterRead?.();
			return result;
		};
	});
	teardown(async () => {
		store.dispose();
		await rm(temp, { recursive: true, force: true });
	});

	test('qualified paths, explicit attachments and a single picker choice isolate two different projects', async () => {
		await save(a, 'left', ['write_file']);
		await save(b, 'right', ['Agent']);
		const fromPath = await resolve({ instruction: '请修改文件“乙/' + parser + '”。' });
		assert.equal(fromPath?.root?.fsPath, b.uri.fsPath);
		assert.equal(fromPath.target?.fsPath, b.toResource(parser).fsPath);
		assert.equal(fromPath.config?.promptTemplate, 'right');
		assert.deepEqual(fromPath.config?.disabledTools, ['Agent']);
		assert.equal(fromPath.restrictRoot, true);
		assert.deepEqual(reads, [b.toResource(projectConfigPath).fsPath]);
		const attached = await resolve({ attachments: [a.toResource(parser)] });
		assert.equal(attached?.target?.fsPath, a.toResource(parser).fsPath);
		assert.deepEqual(attached.config?.disabledTools, ['write_file']);
		let choices = 0;
		const selected = await resolve({ instruction: '编辑 ' + parser, choose: async folders => {
			choices++;
			assert.deepEqual(folders.map(folder => folder.name), ['甲', '乙']);
			return folders[1];
		} });
		assert.equal(choices, 1);
		assert.equal(selected?.target?.fsPath, b.toResource(parser).fsPath);
		assert.equal(selected.configUri?.fsPath, b.toResource(projectConfigPath).fsPath);
		assert.deepEqual(reads, [b, a, b].map(folder => folder.toResource(projectConfigPath).fsPath));
	});

	test('no preferences leave an ambiguous workspace unselected, while child instructions alone require a choice', async () => {
		const request = { instruction: '编辑 ' + parser };
		assert.equal((await resolve(request))?.root, undefined);
		await write(a.toResource('src/AGENTS.md'), 'Only applies to A.');
		const selected = await resolve({ ...request, choose: async () => b });
		assert.equal(selected?.root?.fsPath, b.uri.fsPath);
		assert.equal(selected.restrictRoot, true);
		assert.equal(selected.config, undefined);
		assert.deepEqual(reads, []);
	});

	test('AGENT.md alone requires a project choice at the root or along the selected path', async () => {
		const request = { instruction: '编辑 ' + parser, choose: async () => b };
		for (const name of ['src/AGENT.md', 'AGENT.md']) {
			const file = a.toResource(name);
			await write(file, 'Only applies to A.');
			assert.equal((await resolve(request))?.root?.fsPath, b.uri.fsPath);
			await files.del(file);
		}
		assert.deepEqual(reads, []);
	});

	test('single-root requests choose one unconfigured project before probing its settings', async () => {
		const options = { requireSingleRoot: true, hasProjectMemory: async () => assert.fail('No need to inspect other projects') };
		assert.equal(await resolve({ ...options, choose: async () => undefined }), undefined);
		assert.deepEqual(stats, []);
		const selected = await resolve({ ...options, choose: async folders => {
			assert.deepEqual(folders, [a, b]);
			assert.deepEqual(stats, []);
			return b;
		} });
		assert.equal(selected?.root?.fsPath, b.uri.fsPath);
		assert.equal(selected?.restrictRoot, true);
		assert.deepEqual(stats, [b.toResource('.ai-studio').fsPath]);
	});

	test('single-root requests bind a unique attachment or qualified path without a picker', async () => {
		const attachments = [b.toResource(parser)];
		assert.equal((await resolve({ attachments }))?.restrictRoot, false);
		for (const input of [{ attachments }, { instruction: '请修改文件“乙/' + parser + '”。' }]) {
			const selected = await resolve({ ...input, requireSingleRoot: true });
			assert.equal(selected?.root?.fsPath, b.uri.fsPath);
			assert.equal(selected?.target?.fsPath, attachments[0].fsPath);
			assert.equal(selected?.restrictRoot, true);
		}
	});

	test('a remote sibling requires confinement to the only local root without prompting', async () => {
		const remote = new WorkspaceFolder({ name: '远程', index: 0, uri: URI.parse('vscode-remote://fixture/work') });
		roots.folders = [remote, b];
		const selected = await resolve({ requireSingleRoot: true });
		assert.equal(selected?.root?.fsPath, b.uri.fsPath);
		assert.equal(selected?.restrictRoot, true);
		assert.deepEqual(stats, [b.toResource('.ai-studio').fsPath]);
		assert.equal((await resolve())?.restrictRoot, false);
		roots.folders = [remote];
		assert.equal((await resolve({ requireSingleRoot: true }))?.root, undefined);
	});

	test('project memory alone confines multi-root requests and never probes untrusted folders', async () => {
		const probes: string[] = [];
		const hasProjectMemory = async (uri: URI) => { probes.push(uri.fsPath); return uri.fsPath === a.uri.fsPath; };
		assert.equal((await resolve({ trusted: false, hasProjectMemory }))?.root, undefined);
		assert.deepEqual(probes, []);
		assert.equal(await resolve({ hasProjectMemory, choose: async () => undefined }), undefined);
		assert.deepEqual(probes.sort(), [a.uri.fsPath, b.uri.fsPath].sort());
		const selected = await resolve({ attachments: [b.toResource(parser)], hasProjectMemory });
		assert.equal(selected?.root?.fsPath, b.uri.fsPath);
		assert.equal(selected?.restrictRoot, true);
		assert.deepEqual(reads, []);
	});

	test('reports a bad file only for its own root and reads edits, removal and recreation on the next turn', async () => {
		const source = a.toResource(projectConfigPath);
		await write(source, '{\n"version":1,\n"promptTemplate":private-marker}');
		await save(b, 'Still usable');
		const left = { attachments: [a.toResource(parser)] };
		await assert.rejects(resolve(left), error => error instanceof ProjectConfigurationError && error.resource?.fsPath === source.fsPath
			&& error.message.includes('甲/' + projectConfigPath) && /第 3 行/.test(error.message) && !error.message.includes('private-marker'));
		assert.equal((await resolve({ attachments: [b.toResource(parser)] }))?.config?.promptTemplate, 'Still usable');
		await save(a, 'First');
		const first = await resolve(left);
		assert.equal(first?.config?.promptTemplate, 'First');
		await save(a, 'Second version', ['run_command']);
		const second = await resolve(left);
		assert.equal(second?.config?.promptTemplate, 'Second version');
		assert.notEqual(second.configDisk, first.configDisk);
		assert.deepEqual(first.config?.disabledTools, []);
		await unlink(source.fsPath);
		assert.equal((await resolve(left))?.config, undefined);
		await save(a, 'Restored');
		assert.equal((await resolve(left))?.config?.promptTemplate, 'Restored');
	});

	test('restricted or nonlocal workspaces do not inspect repository files or ask the user to choose', async () => {
		await save(a, 'private-marker');
		const options = { trusted: false, instruction: '编辑 ' + parser, attachments: [a.toResource(parser)] };
		const project = await resolve(options);
		assert.equal(project?.trusted, false);
		assert.equal(project?.root, undefined);
		roots.folders = [a];
		assert.equal((await resolve(options))?.config, undefined);
		roots.folders = [new WorkspaceFolder({ name: '远程', index: 0, uri: URI.parse('vscode-remote://fixture/work') })];
		assert.equal((await resolve())?.root, undefined);
		assert.deepEqual(stats, []);
		assert.deepEqual(reads, []);
	});

	test('pre-cancelled, dismissed and late picker results do not load any file', async () => {
		await save(a, 'unused');
		assert.equal(await resolve({ token: CancellationToken.Cancelled }), undefined);
		assert.deepEqual(stats, []);
		assert.equal(await resolve({ choose: async () => undefined }), undefined);
		const source = store.add(new CancellationTokenSource());
		assert.equal(await resolve({ token: source.token, choose: async () => { source.cancel(); return a; } }), undefined);
		assert.deepEqual(reads, []);
	});

	test('cancellation while reading discards the result, even when the file is malformed', async () => {
		roots.folders = [a];
		await write(a.toResource(projectConfigPath), 'not-json');
		const source = store.add(new CancellationTokenSource());
		afterRead = async () => source.cancel();
		assert.equal(await resolve({ token: source.token }), undefined);
		assert.equal(reads.length, 1);
	});

	test('a project removed during selection is never read, and removing it during a read invalidates the result', async () => {
		await save(a, 'unused');
		await assert.rejects(resolve({ choose: async () => { roots.folders = [b]; return a; } }), /工作区范围已变化/);
		assert.deepEqual(reads, []);
		roots.folders = [a];
		afterRead = async () => { roots.folders = [b]; };
		await assert.rejects(resolve(), /工作区范围已变化/);
		assert.equal(reads.length, 1);
	});

	test('a symlinked settings directory cannot import data from its sibling project', async () => {
		await save(b, 'private-marker');
		await symlink(b.toResource('.ai-studio').fsPath, a.toResource('.ai-studio').fsPath, isWindows ? 'junction' : 'dir');
		await assert.rejects(loadProjectConfiguration(files, a, CancellationToken.None),
			error => error instanceof ProjectConfigurationError && !error.resource && !error.message.includes('private-marker'));
		assert.deepEqual(reads, []);
	});

	test('a canonical path mismatch invalidates the snapshot before or after reading', async () => {
		await save(a, 'original');
		const load = () => loadProjectConfiguration(files, a, CancellationToken.None);
		const real = files.realpath.bind(files);
		let moved = true;
		files.realpath = async uri => moved && uri.fsPath === a.toResource(projectConfigPath).fsPath
			? b.toResource(projectConfigPath) : real(uri);
		await assert.rejects(load(), /无法核对配置文件的位置/);
		assert.deepEqual(reads, []);
		moved = false;
		afterRead = async () => { moved = true; };
		await assert.rejects(load(), /读取期间配置文件已变化/);
		assert.equal(reads.length, 1);
	});

	test('a filesystem error is reported without returning its private details or using the other project', async () => {
		await save(a, 'left');
		await save(b, 'right');
		afterRead = async () => { throw new Error('private-marker'); };
		await assert.rejects(resolve({ attachments: [a.toResource(parser)] }), error => error instanceof ProjectConfigurationError
			&& error.message.includes('甲/' + projectConfigPath) && !error.resource && !error.message.includes('private-marker'));
		assert.deepEqual(reads, [a.toResource(projectConfigPath).fsPath]);
	});

	if (!isWindows) {
		test('a symlinked config file is refused before any read', async () => {
			await save(b, 'unused');
			await mkdir(a.toResource('.ai-studio').fsPath);
			await symlink(b.toResource(projectConfigPath).fsPath, a.toResource(projectConfigPath).fsPath);
			await assert.rejects(loadProjectConfiguration(files, a, CancellationToken.None), /普通文件/);
			assert.deepEqual(reads, []);
		});
	}

	test('rejects oversize and malformed UTF-8 files, and detects a rewrite before returning the snapshot', async () => {
		const source = a.toResource(projectConfigPath);
		const load = () => loadProjectConfiguration(files, a, CancellationToken.None);
		await write(source, '{"version":1}'.padEnd(projectConfigBytes + 1, ' '));
		await assert.rejects(load(), /64 KiB/);
		assert.deepEqual(reads, []);
		await write(source, new Uint8Array([0xff, 0xfe, 0x00]));
		await assert.rejects(load(), /UTF-8/);
		await save(a, 'before');
		afterRead = async () => save(a, 'after a rewrite');
		await assert.rejects(load(), /读取期间配置文件已变化/);
	});
});
