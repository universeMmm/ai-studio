/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { timeout } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { hasKey } from '../../../src/vs/base/common/types.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { generateUuid } from '../../../src/vs/base/common/uuid.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { DelegationRun } from '../../../src/vs/platform/ai/common/delegation.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import type { DelegateWorktreeReceipt } from '../../../src/vs/platform/ai/common/subAgentManager.js';
import { TaskManager } from '../../../src/vs/platform/ai/common/taskManager.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { toolResult } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import type { AICommandOptions, runAICommand } from '../../../src/vs/platform/ai/node/commandRunner.js';
import { operateWorkspaceFile } from '../../../src/vs/platform/ai/node/workspaceFile.js';
import { type LocalFileScope, WorktreeGrants } from '../../../src/vs/platform/ai/node/worktreeGrants.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { DiffApplyController } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/diffApplyController.js';
import { createAgentDeps, MockAIModelService, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

const success = { exitCode: 0, stderr: '', stdout: '' };
const signal = new AbortController().signal;

suite('Temporary native worktree roots', () => {
	let directory: string, source: string, target: string, id: string;
	let sender: EventEmitter, scope: LocalFileScope, grants: WorktreeGrants;
	let commands: AICommandOptions[];
	// Only simulate the filesystem result of a successful checkout. Tests
	// never launch Git, even when the real native file helper is available.
	const checkout: typeof runAICommand = async options => {
		commands.push(options);
		assert.equal(options.command, 'git');
		assert.equal(options.cwd, source);
		assert.equal(options.shell, false);
		if (options.args?.[0] === 'rev-parse') {
			assert.deepEqual(options.args, ['rev-parse', '--show-toplevel']);
			return { ...success, stdout: source + '\n' };
		}
		assert.deepEqual(options.args, ['worktree', 'add', '--detach', target, 'HEAD']);
		assert.equal(await grants.lookup(scope, target), undefined);
		await writeFile(join(target, '.git'), 'fixture');
		await writeFile(join(target, 'example.ts'), 'original');
		return success;
	};
	setup(async () => {
		directory = await realpath(await mkdtemp(join(tmpdir(), 'studio-scope-')));
		source = join(directory, 'local root');
		await mkdir(source);
		id = generateUuid();
		target = source + '_wt_' + id;
		sender = new EventEmitter();
		scope = { sender, workspace: 'project', roots: [URI.file(source)], isCurrent: () => true };
		commands = [];
		grants = new WorktreeGrants(checkout);
	});
	teardown(async () => {
		sender.emit('destroyed');
		await rm(directory, { recursive: true, force: true });
	});

	test('grants only its exact newly created checkout to the original window', async () => {
		assert.equal(await grants.create(scope, source, id, signal), target);
		assert.equal(commands.length, 2);
		const other = new EventEmitter();
		assert.equal(await grants.lookup({ ...scope, sender: other }, target), undefined);
		assert.equal(grants.release(other, target), false);
		assert.equal(await grants.lookup(scope, target + '/..'), undefined);
		assert.equal(await grants.lookup(scope, source), undefined);
		const grant = await grants.lookup(scope, target);
		assert.equal(grant?.root.fsPath, target);
		assert.equal(grants.release(sender, target), true);
		assert.equal(grant?.signal.aborted, true);
		assert.equal(await grants.lookup(scope, target), undefined);
		assert.equal(sender.listenerCount('destroyed'), 0);
		assert.equal(await readFile(join(target, 'example.ts'), 'utf8'), 'original');
	});

	test('native read and conditional update work only during the grant', async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		const executable = resolve('.build', 'ai-file', 'ai-file-' + process.platform + '-' + process.arch);
		const request: NativeFileRequest = { operation: 'read', path: 'example.ts', root: target, requestId: generateUuid() };
		const invoke = async (input: NativeFileRequest) => {
			const grant = await grants.lookup(scope, input.root);
			return operateWorkspaceFile(grant ? [grant.root] : scope.roots, input, executable, grant?.signal ?? signal);
		};
		await grants.create(scope, source, id, signal);
		const read = await invoke(request);
		assert.ok(read.ok && hasKey(read, { bytes: true }));
		assert.equal(Buffer.from(read.bytes).toString(), 'original');
		const write = { ...request, operation: 'write', bytes: Buffer.from('updated'), expected: { identity: read.identity, version: read.version } } as const;
		assert.equal((await invoke(write)).ok, true);
		assert.deepEqual(await invoke({ ...request, path: '.git' }), { ok: false, reason: 'sensitive' });
		sender.emit('destroyed');
		assert.deepEqual(await invoke(request), { ok: false, reason: 'invalidTarget' });
		assert.deepEqual(await invoke(write), { ok: false, reason: 'invalidTarget' });
		assert.equal(await readFile(join(target, 'example.ts'), 'utf8'), 'updated');
	});

	test('declines a temporary checkout inside another workspace root before invoking Git', async () => {
		const nested = { ...scope, roots: [URI.file(directory), URI.file(source)] };
		await assert.rejects(grants.create(nested, source, id, signal), /重叠/);
		assert.equal(commands.length, 0);
	});

	test('rejects untrusted sources and arbitrary destinations before invoking Git', async () => {
		const root = URI.file(source);
		for (const roots of [[], [root.with({ scheme: 'vscode-remote' })], [root.with({ authority: 'server' })],
			[root.with({ query: 'q' })], [root.with({ fragment: 'fragment' })]]) {
			await assert.rejects(grants.create({ ...scope, roots }, source, id, signal));
		}
		for (const token of ['../outside', id + '/file', source, '']) {
			await assert.rejects(grants.create(scope, source, token, signal));
		}
		await assert.rejects(grants.create(scope, directory, id, signal));
		await assert.rejects(grants.create(scope, source, id, AbortSignal.abort()));
		await assert.rejects(grants.create({ ...scope, isCurrent: () => false }, source, id, signal));
		assert.equal(commands.length, 0);
	});

	test('rejects a parent repository, an existing destination, failed Git and a changed workspace during checkout', async () => {
		const parent = new WorktreeGrants(async () => ({ ...success, stdout: directory + '\n' }));
		await assert.rejects(parent.create(scope, source, id, signal));
		const failed = new WorktreeGrants(async options => options.args?.[0] === 'rev-parse'
			? { ...success, stdout: source } : { ...success, exitCode: 1, stderr: 'checkout failed' });
		await assert.rejects(failed.create(scope, source, id, signal), /checkout failed/);
		assert.equal(await failed.lookup(scope, target), undefined);
		let current = true;
		const changed = new WorktreeGrants(async options => {
			const result = await checkout(options, signal);
			if (options.args?.[0] === 'worktree') { current = false; }
			return result;
		});
		await assert.rejects(changed.create({ ...scope, isCurrent: () => current }, source, id, signal));
		assert.equal(await changed.lookup(scope, target), undefined);
		await assert.rejects(grants.create(scope, source, id, signal), { code: 'EEXIST' });
		assert.equal(await grants.lookup(scope, target), undefined);
		assert.equal(await readFile(join(target, 'example.ts'), 'utf8'), 'original');
	});

	for (const change of ['workspace', 'roots', 'source', 'directory', 'link', 'destroy', 'expire']) {
		test('revokes on ' + change + ' change and aborts active access', async function () {
			if (change === 'link' && process.platform === 'win32') { this.skip(); }
			if (change === 'expire') { grants = new WorktreeGrants(checkout, 100); }
			await grants.create(scope, source, id, signal);
			const grant = await grants.lookup(scope, target);
			assert.ok(grant);
			let next = scope;
			if (change === 'workspace') { next = { ...scope, workspace: 'other' }; }
			if (change === 'roots') { next = { ...scope, roots: [] }; }
			if (change === 'source') { await rename(source, source + '-old'); await mkdir(source); }
			if (change === 'directory') { await rename(target, target + '-old'); await mkdir(target); }
			if (change === 'link') { await rename(target, target + '-old'); await symlink(source, target); }
			if (change === 'destroy') { sender.emit('destroyed'); }
			if (change === 'expire') { await timeout(130); }
			assert.equal(await grants.lookup(next, target), undefined);
			assert.equal(grant.signal.aborted, true);
			assert.equal(await grants.lookup(scope, target), undefined);
			assert.equal(sender.listenerCount('destroyed'), 0);
		});
	}
});

suite('Isolated sub-agent worktree approval', () => {
	test('a delegated worktree requires an explicit project before approval and rechecks membership afterwards', async () => {
		const files = new MockFileService();
		const deps = createAgentDeps({ fileService: files });
		const folders = ['甲 目录', '乙 目录'].map((name, index) => new WorkspaceFolder({ name, index, uri: URI.file('/projects/' + name) }));
		let roots = folders.slice();
		deps.workspaceContextService.getWorkspace = () => ({ id: 'projects', folders: roots });
		const manager = new SubAgentManager(deps.aiModelService, deps.logService, files, deps.workspaceContextService,
			deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService);
		const approvals: string[] = [];
		const second = folders[1].uri.fsPath;
		try {
			for (const choice of [undefined, '', '/other', second, second]) {
				const [result] = await manager.execute([{
					subagent_type: 'Explore', description: 'review', isolation: 'worktree', mode: 'default', run_in_background: false,
				}], {
					confirmTool: choice === undefined ? undefined : async input => {
						assert.equal(input.workspaceTarget, 'worktree');
						assert.deepEqual(input.options.map(option => option.description), folders.map(folder => folder.uri.fsPath));
						return choice;
					},
					approve: async (_command, cwd, _signal, details) => {
						approvals.push(cwd);
						assert.ok(details?.worktreePath?.startsWith(second + '_wt_'));
						if (approvals.length === 1) { return false; }
						roots = [folders[0]];
						return true;
					},
				});
				assert.equal(result.status, 'error');
				if (approvals.length === 2) { assert.match(result.error ?? '', /来源已变化/); }
			}
			assert.deepEqual(approvals, [second, second]);
		} finally { files.dispose(); }
	});

	test('undoing the task restores only parent files, preserving a delegated checkout and listing an unsandboxed command separately', async () => {
		const files = new MockFileService();
		const store = new MockDiffStore(files);
		const model = new MockAIModelService();
		model.setScript([
			{ type: 'tool_use', toolName: 'write_file', toolInput: { path: 'parser.ts', content: 'delegated' } },
			{ type: 'tool_use', toolName: 'run_command', toolInput: { command: 'echo delegated' } },
			{ type: 'text', text: 'done' },
		]);
		const deps = createAgentDeps({ fileService: files, diffStore: store, aiModelService: model,
			fileEdits: { ...testFileEdits, restoreTaskFile: async (_uri, _aliases, _disk, _editor, apply) => apply() } });
		await deps.configurationService.updateValue('ai.commandSandbox', 'off');
		const root = URI.file(isWindows ? 'C:\\memory fixture\\甲' : '/memory fixture/甲');
		const folder = new WorkspaceFolder({ name: '甲', index: 0, uri: root });
		deps.workspaceContextService.getWorkspace = () => ({ id: 'memory', folders: [folder] });
		const parent = URI.joinPath(root, 'parser.ts');
		const other = URI.joinPath(root, 'other.txt');
		const read = async (uri: URI) => (await files.readFile(uri)).value.toString();
		await files.writeFile(parent, VSBuffer.fromString('before task'));
		const manager = new SubAgentManager(model, deps.logService, files, deps.workspaceContextService,
			deps.configurationService, deps.indexService, store, deps.markerService, deps.fileEdits, deps.middlewareService);
		const owner = { sessionId: 'chat', requestId: 'turn', cwd: root.fsPath };
		const delegations = new DelegationRun(owner, new TaskManager(), () => { });
		const turn = { sessionId: owner.sessionId, requestId: owner.requestId, delegations };
		const tool = new ToolExecutor(files, deps.logService, store, deps.indexService, deps.markerService, deps.workspaceContextService,
			deps.configurationService, undefined, undefined, manager, undefined, undefined, undefined, undefined, undefined, turn, deps.fileEdits);
		const controller = new DiffApplyController(store, upcastPartial<ConstructorParameters<typeof DiffApplyController>[1]>({ isDirty: () => false }),
			files, deps.workspaceContextService, deps.fileEdits);
		const approvals: string[] = [];
		let target = '';
		let removed = false;
		const invoke = async (channel: string, options: AICommandOptions) => {
			assert.equal(channel, 'vscode:ai-studio:exec');
			if (options.shell) {
				assert.equal(options.cwd, target);
				assert.equal(options.command, 'echo delegated');
				await files.writeFile(other, VSBuffer.fromString('independent'));
				return success;
			}
			assert.equal(options.command, 'git');
			if (options.args?.[1] === 'add') {
				await files.writeFile(URI.joinPath(URI.file(target), 'parser.ts'), VSBuffer.fromString('HEAD'));
				return success;
			}
			if (options.args?.[0] === 'rev-parse') { return { ...success, stdout: 'initial' }; }
			if (options.args?.includes('status')) { return { ...success, stdout: ' M parser.ts\0' }; }
			removed = true;
			return success;
		};
		const original = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
		try {
			const edit = await tool.executeCall('write_file', { path: 'parser.ts', content: 'parent' });
			assert.equal(edit.outcome, 'success', edit.text);
			const call = { id: 'isolated-review', name: 'Agent', input: { description: 'review', prompt: 'change parser', isolation: 'worktree' } };
			await delegations.dispatch(call, async () => {
				const result = await tool.executeCall('Agent', call.input, undefined, async (_command, _cwd, _signal, scope) => {
					assert.ok(scope);
					approvals.push(scope.kind);
					if (scope.worktreePath) { target = scope.worktreePath; }
					return true;
				}, call.id);
				assert.equal(result.outcome, 'success', result.text);
				assert.ok(result.text.includes('已保留工作树') && result.text.includes(target));
				delegations.finish(call, result.outcome, result.text);
				return toolResult(call.id, result.text, result.outcome);
			}, signal);
			assert.deepEqual(approvals, ['worktree', 'command']);
			assert.ok(target.startsWith(root.fsPath + '_wt_'));
			assert.equal(removed, false);
			assert.deepEqual(delegations.records[0].worktree, { status: 'kept', path: target, reason: '检测到文件改动或新增文件，已保留工作树' });
			assert.equal(delegations.records[0].text, 'done');
			assert.equal(await read(parent), 'parent');
			assert.deepEqual(store.groups.flatMap(group => group.hunks.map(hunk => hunk.filePath)), [parent.fsPath]);
			const description = store.taskHistory.describe('chat', 'turn');
			assert.ok(description);
			assert.deepEqual(description.files.map(file => file.filePath), [parent.fsPath]);
			assert.ok(description.unverified.some(note => note.includes(target)));
			assert.ok(description.unverified.some(note => note.includes('沙箱外')));
			const undo = await controller.undoTask('chat', 'turn', description);
			assert.deepEqual(undo, { restored: [parent.fsPath], failed: [], unverified: description.unverified });
			assert.equal(await read(parent), 'before task');
			assert.equal(await read(other), 'independent');
			assert.equal(await read(URI.joinPath(URI.file(target), 'parser.ts')), 'delegated');
			assert.equal(store.taskHistory.hasFiles('chat', 'turn'), false);
			assert.deepEqual(store.taskHistory.listUnverified()[0].unverified, description.unverified);
		} finally {
			if (original) { Object.defineProperty(globalThis, 'vscode', original); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
			controller.dispose();
			store.dispose();
			files.dispose();
		}
	});

	const changes = new Map([
		['modified', ' M src/parser.ts\0'], ['staged', 'A  added.ts\0'], ['untracked', '?? result.txt\0'], ['ignored', '!! output/\0'],
	]);
	const uncertain = ['release failed', 'creation failed', 'status failed', 'status warning', 'truncated', 'remove failed'];
	for (const mode of ['decline', 'native', 'retained', 'error', 'fallback', 'deny', 'revoked', 'output',
		'dirty', 'dirty while checking', 'revoked while checking', 'commit while checking', 'cancelled', ...changes.keys(), ...uncertain]) {
		test(mode + ' uses only the approved target and releases access before cleanup', async () => {
			const model = new MockAIModelService();
			model.setScript(mode === 'error' ? [{ type: 'error', text: 'stopped' }] : [{ type: 'text', text: 'Checked the worktree.' }]);
			const stop = new AbortController();
			const calls: string[] = [];
			let target = '';
			const deps = createAgentDeps({ aiModelService: model, fileEdits: {
				...testFileEdits, useNative: mode !== 'fallback', hasDirtyInRoot: root => {
					assert.equal(root.fsPath, target);
					return mode === 'dirty' || mode === 'dirty while checking' && calls.includes('status');
				},
			} });
			const deny = () => deps.configurationService.updateValue(toolPermissionsSetting, { run_command: 'deny' });
			if (mode === 'deny') { await deny(); }
			let outputResult = '';
			if (mode === 'output') {
				model.streamChat = (messages, tools, _options, cb) => {
					const command = tools.find(tool => tool.name === 'run_command');
					assert.ok(command && tools.some(tool => tool.name === 'write_file'));
					assert.equal(Object.hasOwn(command.input_schema.properties, 'stdoutFile'), false);
					const response = messages.findLast(message => message.role === 'tool')?.content;
					if (Array.isArray(response)) {
						outputResult = String(response[0].content);
						cb.onToken('The output file was denied.');
						cb.onDone('end_turn');
					} else {
						cb.onToolUse('run_command', { command: 'pwd', stdoutFile: 'forged.txt' }, 'forged');
						cb.onDone('tool_use');
					}
					return new AbortController();
				};
			}
			const manager = new SubAgentManager(model, deps.logService, deps.fileService, deps.workspaceContextService,
				deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService);
			const source = deps.workspaceContextService.getWorkspace().folders[0].uri.fsPath;
			const invoke = async (channel: string, arg: AICommandOptions | string, id?: string) => {
				if (channel === 'vscode:ai-studio:createWorktree') {
					calls.push('create');
					assert.equal(arg, source);
					if (mode === 'creation failed') { throw new Error('Unverified initialization'); }
					return arg + '_wt_' + id;
				}
				if (channel === 'vscode:ai-studio:releaseWorktree') {
					calls.push('release');
					assert.equal(arg, target);
					return mode !== 'release failed';
				}
				assert.equal(channel, 'vscode:ai-studio:exec');
				assert.ok(typeof arg !== 'string' && arg.args);
				assert.equal(arg.command, 'git');
				if (arg.args[0] === 'rev-parse') {
					calls.push('head');
					assert.equal(arg.cwd, target);
					if (mode === 'cancelled') { stop.abort(); }
					const moved = mode === 'retained' && calls.includes('release') || mode === 'commit while checking' && calls.includes('status');
					return { ...success, stdout: moved ? 'new' : 'initial' };
				}
				if (arg.args.includes('status')) {
					calls.push('status');
					assert.equal(arg.cwd, target);
					assert.ok(arg.args.includes('--ignored=matching') && arg.args.includes('--untracked-files=all'));
					assert.ok(arg.args.includes('--ignore-submodules=none') && arg.args.includes('--no-optional-locks'));
					if (mode === 'revoked while checking') { await deny(); }
					if (mode === 'status failed') { return { ...success, exitCode: 1 }; }
					if (mode === 'status warning') { return { ...success, stderr: 'warning: cannot read directory' }; }
					if (mode === 'truncated') { return { ...success, stdoutTruncated: true }; }
					return { ...success, stdout: mode === 'cancelled' ? '?? saved.txt\0' : changes.get(mode) ?? '' };
				}
				calls.push(arg.args[1]);
				assert.equal(arg.cwd, source);
				assert.ok(arg.args.includes(target));
				if (arg.args[1] === 'remove') {
					assert.deepEqual(arg.args, ['worktree', 'remove', target]);
					if (mode === 'remove failed') { return { ...success, exitCode: 1 }; }
				}
				return success;
			};
			const original = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
			Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
			try {
				const receipts: { id: string; receipt: DelegateWorktreeReceipt; original?: string; after: string[] }[] = [];
				const [result] = await manager.execute([{ delegationId: 'owner-id', subagent_type: mode === 'output' ? 'general-purpose' : 'Explore', description: 'review', isolation: 'worktree', mode: 'default', run_in_background: false }], {
					sessionId: 'chat', requestId: 'turn', signal: stop.signal,
					onDelegateWorktree: (id, receipt, original) => receipts.push({ id, receipt, original, after: [...calls] }),
					approve: async (command, cwd) => {
						assert.equal(cwd, source);
						target = JSON.parse(command.slice('git worktree add --detach '.length, -' HEAD'.length));
						assert.ok(target.startsWith(source + '_wt_'));
						calls.push('approve');
						if (mode === 'revoked') { await deny(); }
						return mode !== 'decline';
					},
				});
				if (mode === 'deny' || mode === 'revoked') {
					assert.deepEqual(receipts, []);
					assert.equal(result.status, 'error');
					assert.match(result.error ?? '', /run_command/);
					assert.deepEqual(calls, mode === 'deny' ? [] : ['approve']);
					return;
				}
				assert.equal(result.status, mode === 'cancelled' ? 'aborted' : ['decline', 'error', 'creation failed'].includes(mode) ? 'error' : 'completed', result.error);
				if (mode === 'output') { assert.match(outputResult, /^\[denied\]/); }
				const clean = ['native', 'error', 'output', 'fallback'].includes(mode);
				assert.equal(receipts.length, mode === 'decline' ? 0 : 1);
				if (mode !== 'decline') {
					const { id, receipt, original, after } = receipts[0];
					assert.equal(id, 'owner-id');
					assert.deepEqual(after, calls);
					assert.equal(receipt.path, target);
					assert.equal(receipt.status, clean ? 'removed' : uncertain.includes(mode) ? 'unknown' : 'kept');
					assert.equal(!!receipt.reason, !clean);
					const output = result.status === 'completed' ? result.text : result.error;
					assert.equal(output, clean ? original : original + '\n' + receipt.reason + ' · ' + target);
				}
				const history = deps.diffStore.taskHistory;
				assert.equal(history.hasFiles('chat', 'turn'), false);
				if (!clean && mode !== 'decline') {
					assert.ok(result.text.includes(target));
					assert.ok(history.listUnverified()[0].unverified[0].includes(target));
					if (uncertain.includes(mode)) { assert.match(result.text, /未能确认/); }
					else { assert.match(result.text, /已保留工作树/); }
				} else {
					assert.deepEqual(history.listUnverified(), []);
				}
				const expected = ['approve'];
				if (mode !== 'decline') { expected.push(mode === 'fallback' ? 'add' : 'create'); }
				if (mode !== 'decline' && mode !== 'creation failed') {
					expected.push('head');
					if (mode !== 'fallback') { expected.push('release'); }
					if (mode !== 'release failed' && mode !== 'dirty') {
						expected.push('head');
						if (mode !== 'retained') { expected.push('status'); }
						if (mode === 'commit while checking') { expected.push('head'); }
						if (clean || mode === 'remove failed') { expected.push('head', 'remove'); }
					}
				}
				assert.deepEqual(calls, expected);
			} finally {
				if (original) { Object.defineProperty(globalThis, 'vscode', original); }
				else { Reflect.deleteProperty(globalThis, 'vscode'); }
			}
		});
	}
});
