/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { IAIAgentService } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { IStudioFileEdits } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { IDialogService } from '../../../src/vs/platform/dialogs/common/dialogs.js';
import { TestDialogService } from '../../../src/vs/platform/dialogs/test/common/testDialogService.js';
import { InstantiationService } from '../../../src/vs/platform/instantiation/common/instantiationService.js';
import { ServiceCollection } from '../../../src/vs/platform/instantiation/common/serviceCollection.js';
import { IWorkspaceContextService, WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { DiffApplyController, IDiffApplyController } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/diffApplyController.js';
import { IDiffStore } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/diffStore.js';
import { undoTaskCommand } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/taskUndoCommand.js';
import { createAgentDeps, createTestAgent, MockAIModelService, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

suite('Task undo from file tools through change review', () => {
	const roots = ['甲', '乙'].map((name, index) => new WorkspaceFolder({
		name, index, uri: URI.joinPath(URI.file(isWindows ? 'C:\\memory fixture' : '/memory fixture'), name),
	}));
	const path = 'src/parser.ts';
	const newPath = 'src/new.ts';
	const sibling = URI.joinPath(roots[0].uri, path);
	const target = URI.joinPath(roots[1].uri, path);
	const created = URI.joinPath(roots[1].uri, newPath);
	const original = '前缀 old 后缀\r\n第二行\r\n';
	const session = 'chat';
	const message = 'turn';
	let files: MockFileService;
	let folders: WorkspaceFolder[];
	let store: MockDiffStore;
	let controller: DiffApplyController;
	let deps: ReturnType<typeof createAgentDeps>;
	let edits: IStudioFileEdits;
	let tool: ToolExecutor;
	let model: MockAIModelService;
	let choices: string[][];
	let answer: string;
	let calls: string[];
	let native: boolean;
	const read = async (uri: URI) => (await files.readFile(uri)).value.toString();
	const write = async (uri: URI, text: string) => files.writeFile(uri, VSBuffer.fromString(text));
	const preview = () => {
		const description = store.taskHistory.describe(session, message);
		assert.ok(description);
		return description;
	};
	const undo = (expected = preview()) => controller.undoTask(session, message, expected);
	async function interruptEditorAfterDisk(uri: URI) {
		const restore = edits.restoreTaskFile!;
		edits.restoreTaskFile = async (...args) => {
			await restore(...args);
			if (args[0].fsPath === uri.fsPath) { throw new Error('reload interrupted'); }
		};
		try {
			const result = await undo();
			assert.equal(result.failed.length, 1);
			assert.match(result.failed[0], /(磁盘已还原|文件已移除).*reload interrupted/);
			return result;
		} finally { edits.restoreTaskFile = restore; }
	}
	async function change(filePath: string, content: string, previous?: string) {
		const result = previous === undefined
			? await tool.executeCall('write_file', { path: filePath, content })
			: await tool.executeCall('edit_file', { path: filePath, old_string: previous, new_string: content });
		assert.equal(result.outcome, 'success', result.text);
		return result;
	}

	async function delegateWrite(failAfterWrite = false) {
		// The child guesses the wrong absolute path. The choice belongs to the
		// user's task and must survive a child failure or return to the parent.
		model.setScript([
			{ type: 'tool_use', toolName: 'write_file', toolInput: { path: sibling.fsPath, content: 'delegated' } },
			failAfterWrite ? { type: 'error' } : { type: 'text', text: 'done' },
		]);
		return tool.executeCall('Agent', { description: 'Update parser', prompt: 'Update src/parser.ts' });
	}

	setup(async () => {
		files = new MockFileService();
		folders = [...roots];
		await write(sibling, 'other root');
		await write(target, original);
		store = new MockDiffStore(files);
		await store.initialize(roots[0].uri.fsPath);
		calls = [];
		choices = [];
		answer = '乙';
		model = new MockAIModelService();
		native = false;
		edits = {
			...testFileEdits, get useNative() { return native; }, review: async () => true,
			restoreTaskFile: async (uri, _aliases, _disk, _editor, applyDisk) => {
				calls.push(uri.fsPath);
				await applyDisk();
			},
		};
		deps = createAgentDeps({ fileService: files, diffStore: store, fileEdits: edits, aiModelService: model });
		deps.workspaceContextService.getWorkspace = () => ({ id: 'memory', folders });
		controller = new DiffApplyController(store, upcastPartial<ConstructorParameters<typeof DiffApplyController>[1]>({
			isDirty: () => false,
		}), files, deps.workspaceContextService, edits);
		const children = new SubAgentManager(model, deps.logService, files, deps.workspaceContextService,
			deps.configurationService, deps.indexService, store, deps.markerService, edits, deps.middlewareService);
		tool = new ToolExecutor(files, deps.logService, store, deps.indexService, deps.markerService, deps.workspaceContextService,
			deps.configurationService, new AbortController().signal, undefined, children, undefined, async question => {
				choices.push(question.options.map(option => option.label));
				return answer;
			},
			undefined, undefined, undefined, { sessionId: session, requestId: message }, edits);
	});
	teardown(async () => {
		await store.whenSaved();
		controller.dispose();
		store.dispose();
		files.dispose();
	});

	function commandFixture() {
		const agent = createTestAgent(deps);
		const services = new ServiceCollection(
			[IAIAgentService, agent], [IDiffStore, store], [IDiffApplyController, controller],
			[IWorkspaceContextService, deps.workspaceContextService],
		);
		const instantiation = new InstantiationService(services, true);
		const details: string[] = [];
		const run = (approved?: boolean) => {
			const dialog = new TestDialogService(undefined, approved === undefined ? undefined : { result: approved });
			const prompt = dialog.prompt.bind(dialog);
			dialog.prompt = async options => {
				details.push(options.detail ?? '');
				const { result } = await prompt(options);
				return { result };
			};
			services.set(IDialogService, dialog);
			return instantiation.invokeFunction(undoTaskCommand, session, message);
		};
		return { agent, run, details, dispose() { instantiation.dispose(); agent.dispose(); } };
	}

	test('duplicate folder aliases keep the disambiguating root in confirmation and outcome', async () => {
		await change(path, 'edited');
		folders = roots.map(({ uri, index }) => new WorkspaceFolder({ uri, index, name: '项目' }));
		const { run, details, dispose } = commandFixture();
		try {
			await run(true);
			assert.equal(details.length, 2);
			for (const detail of details) {
				assert.ok(detail.includes('项目（乙）/src/parser.ts'), detail);
				assert.doesNotMatch(detail, /甲|memory fixture/);
			}
			assert.equal(await read(target), original);
			assert.equal(await read(sibling), 'other root');
		} finally { dispose(); }
	});

	test('a failed restore keeps the approved label even if the workspace aliases change during recovery', async () => {
		await change(path, 'edited');
		folders = roots.map(({ uri, index }) => new WorkspaceFolder({ uri, index, name: '项目' }));
		const { run, details, dispose } = commandFixture();
		edits.restoreTaskFile = async () => {
			folders = [...roots];
			throw new Error('host interrupted');
		};
		try {
			await run(true);
			assert.ok(details[1].includes('请核对　项目（乙）/src/parser.ts · host interrupted'), details[1]);
			assert.doesNotMatch(details[1], /甲|memory fixture/);
			assert.equal(await read(target), 'edited');
			assert.equal(await read(sibling), 'other root');
			assert.equal(preview().files.length, 1);
		} finally { dispose(); }
	});

	test('a newly ambiguous label invalidates the open undo confirmation', async () => {
		await change(path, 'edited');
		const { run, details, dispose } = commandFixture();
		try {
			const pending = run(true);
			folders = roots.map(({ uri, index }) => new WorkspaceFolder({ uri, index, name: '乙' }));
			await assert.rejects(pending, /重新核对/);
			assert.equal(details.length, 1);
			assert.equal(await read(target), 'edited');
			await run(true);
			assert.equal(await read(target), original);
		} finally { dispose(); }
	});

	test('the undo command refuses an occupied slot and a confirmation crossed by a completed comparison', async () => {
		await change(path, 'edited');
		const { agent, run, dispose } = commandFixture();
		try {
			const active = agent.tryAcquireTaskSlot();
			assert.ok(active);
			await assert.rejects(run(true), /任务/);
			active();
			const pending = run(true);
			const intervening = agent.tryAcquireTaskSlot();
			assert.ok(intervening);
			intervening();
			await assert.rejects(pending, /重新核对/);
			assert.deepEqual(calls, []);
			assert.equal(await read(target), 'edited');
			await run();
			assert.deepEqual(calls, []);
			assert.equal(agent.isBusy, false);
			await run(true);
			assert.equal(await read(target), original);
		} finally { dispose(); }
	});

	test('the undo command excludes chat, comparisons and another undo until every restore settles', async () => {
		await change(path, 'edited');
		await change(newPath, 'created');
		const { agent, run, dispose } = commandFixture();
		const restore = edits.restoreTaskFile!;
		const occupied: boolean[] = [];
		edits.restoreTaskFile = async (...args) => {
			occupied.push(agent.isBusy);
			await restore(...args);
			if (occupied.length !== 1 || !agent.isBusy) { return; }
			assert.equal(agent.isRunning, false);
			assert.equal(agent.tryAcquireTaskSlot(), undefined);
			await agent.run('must not launch', { sessionId: 'other', requestId: 'second' });
			assert.equal(agent.sessionId, undefined);
			await assert.rejects(run(true), /任务/);
		};
		try {
			await run(true);
			assert.deepEqual(occupied, [true, true]);
			assert.equal(store.taskHistory.hasFiles(session, message), false);
			assert.equal(agent.isBusy, false);
			assert.equal(await read(target), original);
			assert.equal(await files.exists(created), false);
			const next = agent.tryAcquireTaskSlot();
			assert.ok(next);
			next();
		} finally { dispose(); }
	});

	test('a stale task rejected after confirmation releases the undo slot for a fresh approval', async () => {
		await change(path, 'edited');
		const { agent, run, dispose } = commandFixture();
		try {
			const pending = run(true);
			store.taskHistory.clear();
			await assert.rejects(pending, /记录已变化/);
			assert.equal(agent.isBusy, false);
			assert.deepEqual(calls, []);
			assert.equal(await read(target), 'edited');
			await change(path, 'next version');
			await run(true);
			assert.equal(await read(target), 'edited');
		} finally { dispose(); }
	});

	test('restores the first complete version once, including accepted edits and later changes, in the selected root only', async () => {
		await change(path, 'intermediate', 'old');
		const [group] = store.groups;
		await controller.acceptHunk(group.id, group.hunks[0].id);
		await change(path, 'entire rewrite');
		await change(newPath, 'created by tool');
		await change(newPath, 'then edited', 'created by tool');
		assert.equal(await read(target), 'entire rewrite');
		assert.equal(await read(created), 'then edited');
		await write(target, 'later user edit');
		await write(created, 'later user edit to a new file');
		await write(sibling, 'independent edit');
		const expected = preview();
		assert.equal(expected.totalFiles, 2);
		assert.deepEqual(expected.files.map(file => [file.filePath, file.existedBefore]), [[target.fsPath, true], [created.fsPath, false]]);
		const result = await undo(expected);
		assert.deepEqual(result.failed, []);
		assert.deepEqual(result.unverified, []);
		assert.deepEqual(result.restored.sort(), [target.fsPath, created.fsPath].sort());
		assert.deepEqual(calls.sort(), result.restored);
		assert.equal(await read(target), original);
		assert.equal(await files.exists(created), false);
		assert.equal(await read(sibling), 'independent edit');
		assert.deepEqual(store.groups.flatMap(g => g.hunks.map(h => h.status)), Array(4).fill('rejected'));
		assert.equal(store.taskHistory.hasFiles(session, message), false);

		await write(target, 'after undo');
		await write(created, 'unrelated replacement');
		await assert.rejects(undo(expected));
		assert.equal(await read(target), 'after undo');
		assert.equal(await read(created), 'unrelated replacement');
		assert.equal(calls.length, 2);
	});

	for (const childFirst of [false, true]) {
		test('shares the chosen project and first snapshot when ' + (childFirst ? 'the child writes then fails' : 'the parent selects before delegating'), async () => {
			if (!childFirst) {
				const result = await tool.executeCall('read_file', { path });
				assert.equal(result.outcome, 'success', result.text);
				assert.match(result.text, /前缀 old 后缀/);
			}
			const delegated = await delegateWrite(childFirst);
			assert.equal(delegated.outcome, childFirst ? 'error' : 'success', delegated.text);
			assert.equal(await read(target), 'delegated');
			assert.equal(await read(sibling), 'other root');
			await change(path, 'parent', 'delegated');
			assert.equal(await read(target), 'parent');
			assert.deepEqual(choices, [['甲/' + path, '乙/' + path]]);
			assert.deepEqual(store.groups.map(group => [group.sessionId, group.chatMessageId, group.hunks[0].origin]),
				[[session, message, 'delegate'], [session, message, 'tool']]);
			const snapshot = store.taskHistory.get(session, message);
			assert.ok(snapshot?.complete);
			assert.equal(snapshot.files.length, 1);
			assert.equal(snapshot.files[0].workspaceRoot, roots[1].uri.fsPath);
			assert.equal(snapshot.files[0].relativePath, path);
			assert.equal(snapshot.files[0].disk?.toString(), original);
			await write(target, 'later user edit');
			await write(sibling, 'unrelated user edit');
			assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [] });
			assert.deepEqual(calls, [target.fsPath]);
			assert.equal(await read(target), original);
			assert.equal(await read(sibling), 'unrelated user edit');
			assert.deepEqual(store.groups.map(group => group.hunks[0].status), ['rejected', 'rejected']);
		});
	}

	test('cancelling the child project picker cannot be bypassed by a parent retry', async () => {
		answer = '';
		await delegateWrite();
		answer = '甲';
		const retry = await tool.executeCall('write_file', { path, content: 'never' });
		assert.equal(retry.outcome, 'denied', retry.text);
		assert.deepEqual(choices, [['甲/' + path, '乙/' + path]]);
		assert.equal(await read(target), original);
		assert.equal(await read(sibling), 'other root');
		assert.equal(store.groups.length, 0);
		assert.equal(store.taskHistory.get(session, message), undefined);
	});

	test('an empty pre-existing file remains present after undo', async () => {
		await write(target, '');
		await change(path, 'filled');
		assert.deepEqual((await undo()).restored, [target.fsPath]);
		assert.equal(await read(target), '');
	});

	test('removing a reviewed creation retires only that path and never removes a later replacement', async () => {
		await change(path, 'changed');
		await change(newPath, 'new');
		await change(newPath, 'edited', 'new');
		const [, creation, edit] = store.groups;
		await controller.rejectAll(edit.id);
		assert.equal(await read(created), 'new');
		const stale = preview();
		assert.equal(stale.files.length, 2);
		await controller.rejectHunk(creation.id, creation.hunks[0].id);
		assert.equal(await files.exists(created), false);
		assert.equal(preview().restoredFiles, 1);
		assert.deepEqual(preview().files.map(f => f.filePath), [target.fsPath]);
		await write(created, 'unrelated work');
		await assert.rejects(undo(stale));
		assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [] });
		assert.deepEqual(calls, [target.fsPath]);
		assert.equal(await read(target), original);
		assert.equal(await read(created), 'unrelated work');
	});

	test('failed individual removal still requires the explicit task undo', async () => {
		await change(newPath, 'new');
		const expected = preview();
		await write(created, 'user edit');
		await assert.rejects(controller.rejectAll(store.groups[0].id));
		assert.deepEqual(preview(), expected);
		assert.deepEqual((await undo()).restored, [created.fsPath]);
		assert.equal(await files.exists(created), false);
	});

	test('individually restoring a deletion keeps the first disk bytes and binds the recreated file identity', async () => {
		await change(path, 'intermediate');
		const [group] = store.groups;
		const deletion = { ...group.hunks[0], id: 'delete', kind: 'delete' as const, originalText: 'intermediate', modifiedText: '', restoreParent: 'parent' };
		await files.del(target);
		store.addGroup({ ...group, id: 'deletion', hunks: [deletion] });
		store.taskHistory.record(session, message, deletion, VSBuffer.fromString('intermediate'));
		const stale = preview();
		native = true;
		let identity = 'recreated';
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		const ipcRenderer = {
			async invoke(channel: string, request: NativeFileRequest) {
				assert.equal(channel, 'vscode:ai-studio:workspaceFile');
				assert.equal(request.root, roots[1].uri.fsPath);
				assert.equal(request.path, path);
				if (request.operation === 'probeParent') {
					assert.equal(await files.exists(target), false);
					return { ok: true, parentIdentity: 'parent' };
				}
				if (request.operation === 'write') {
					assert.deepEqual(request.expected, await files.exists(target) ? { identity, version: 'latest' } : { create: true, parentIdentity: 'parent' });
					await files.writeFile(target, VSBuffer.wrap(request.bytes));
				} else { assert.equal(request.operation, 'read'); }
				return { ok: true, identity, version: 'latest', bytes: (await files.readFile(target)).value.buffer };
			},
		};
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer } });
		try {
			await controller.rejectAll('deletion');
			assert.equal(await read(target), 'intermediate');
			assert.equal(preview().files[0].fileIdentity, 'recreated');
			assert.equal(preview().files[0].restoreParent, undefined);
			await assert.rejects(undo(stale));
			identity = 'replacement';
			assert.equal((await undo()).failed.length, 1);
			assert.equal(await read(target), 'intermediate');
			identity = 'recreated';
			await write(target, 'later user edit');
			assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [] });
			assert.equal(await read(target), original);
		} finally {
			if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});

	test('rejecting a replacement still lets task undo recreate the original in the selected root', async () => {
		await change(path, 'intermediate');
		const [group] = store.groups;
		const deletion = { ...group.hunks[0], id: 'delete', kind: 'delete' as const, originalText: 'intermediate', modifiedText: '', restoreParent: 'parent' };
		await files.del(target);
		store.addGroup({ ...group, id: 'deletion', hunks: [deletion] });
		store.taskHistory.record(session, message, deletion, VSBuffer.fromString('intermediate'));
		const deleted = preview();
		const creation = { ...group.hunks[0], id: 'create', kind: 'create' as const, originalText: '', modifiedText: 'replacement', fileIdentity: 'new' };
		await write(target, creation.modifiedText);
		store.addGroup({ ...group, id: 'creation', hunks: [creation] });
		store.taskHistory.record(session, message, creation, undefined);
		const replaced = preview();
		native = true;
		let parent = 'different parent';
		let writes = 0;
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		const ipcRenderer = {
			async invoke(channel: string, request: NativeFileRequest) {
				assert.equal(channel, 'vscode:ai-studio:workspaceFile');
				assert.equal(request.root, roots[1].uri.fsPath);
				assert.equal(request.path, path);
				if (request.operation === 'probeParent') {
					assert.equal(await files.exists(target), false);
					return { ok: true, parentIdentity: parent };
				}
				if (request.operation === 'write') {
					assert.deepEqual(request.expected, { create: true, parentIdentity: 'parent' });
					writes++;
					await files.writeFile(target, VSBuffer.wrap(request.bytes));
				}
				const bytes = (await files.readFile(target)).value.buffer;
				if (request.operation === 'remove') {
					assert.deepEqual(request.expected, { identity: 'new', version: 'latest' });
					await files.del(target);
				}
				return { ok: true, identity: writes ? 'restored' : 'new', version: 'latest', bytes };
			},
		};
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer } });
		try {
			await controller.rejectAll('creation');
			assert.equal(await files.exists(target), false);
			await assert.rejects(undo(replaced));
			await assert.rejects(undo(deleted));
			assert.equal((await undo()).failed.length, 1);
			assert.equal(writes, 0);
			parent = 'parent';
			await interruptEditorAfterDisk(target);
			assert.equal(await read(target), original);
			await write(target, 'later save');
			assert.equal((await undo()).failed.length, 1);
			assert.equal(await read(target), 'later save');
			assert.equal(writes, 1);
			assert.equal(await read(sibling), 'other root');
		} finally {
			if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});

	test('rejects stale approval after a same-path edit or a newly added path before restoring anything', async () => {
		await change(path, 'first');
		const first = preview();
		await change(path, 'second');
		await assert.rejects(undo(first));
		const second = preview();
		await change(newPath, 'new file');
		await assert.rejects(undo(second));
		assert.deepEqual(calls, []);
		assert.equal(await read(target), 'second');
		assert.equal(await read(created), 'new file');
		assert.equal((await undo()).restored.length, 2);
	});

	test('rejects a different session, turn, substituted path or workspace switch', async () => {
		await change(path, 'changed');
		const expected = preview();
		await assert.rejects(controller.undoTask('other', message, expected));
		await assert.rejects(controller.undoTask(session, 'other', expected));
		await assert.rejects(undo({ ...expected, files: [{ ...expected.files[0], filePath: sibling.fsPath }] }));
		await store.initialize(roots[1].uri.fsPath);
		await assert.rejects(undo(expected));
		assert.deepEqual(calls, []);
		assert.equal(await read(target), 'changed');
		assert.equal(await read(sibling), 'other root');
	});

	test('checks workspace membership again when the editor host is ready to restore', async () => {
		await change(path, 'changed');
		edits.restoreTaskFile = async (_uri, _aliases, _disk, _editor, applyDisk) => {
			folders = [roots[0]];
			await applyDisk();
		};
		const result = await undo();
		assert.deepEqual(result.restored, []);
		assert.equal(result.failed.length, 1);
		assert.equal(await read(target), 'changed');
		assert.equal(await read(sibling), 'other root');
		assert.equal(preview().restoredFiles, 0);
	});

	test('invalidates an in-flight approval if the task writes another version while the host waits', async () => {
		await change(path, 'approved version');
		const expected = preview();
		const restore = edits.restoreTaskFile!;
		edits.restoreTaskFile = async (_uri, _aliases, _disk, _editor, applyDisk) => {
			await change(path, 'later task version');
			await applyDisk();
		};
		const result = await undo(expected);
		assert.deepEqual(result.restored, []);
		assert.equal(result.failed.length, 1);
		assert.equal(await read(target), 'later task version');
		assert.notEqual(preview().files[0].hunkId, expected.files[0].hunkId);
		edits.restoreTaskFile = restore;
		assert.deepEqual((await undo()).restored, [target.fsPath]);
		assert.equal(await read(target), original);
	});

	test('serializes duplicate approvals and applies the restore once', async () => {
		await change(newPath, 'new file');
		const expected = preview();
		const results = await Promise.allSettled([undo(expected), undo(expected)]);
		assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
		assert.deepEqual(calls, [created.fsPath]);
		assert.equal(await files.exists(created), false);
	});

	test('reports partial failure and retries only the remaining file, preserving subsequent user edits', async () => {
		await change(newPath, 'new file');
		await change(path, 'changed');
		const restore = edits.restoreTaskFile!;
		edits.restoreTaskFile = async (...args) => {
			if (args[0].fsPath === created.fsPath) { throw new Error('editor busy'); }
			await restore(...args);
		};
		const expected = preview();
		const result = await undo(expected);
		assert.deepEqual(result.restored, [target.fsPath]);
		assert.equal(result.failed.length, 1);
		assert.ok(result.failed[0].includes(created.fsPath));
		assert.match(result.failed[0], /editor busy/);
		assert.equal(await read(target), original);
		assert.equal(await read(created), 'new file');
		assert.deepEqual(store.getAllAppliedHunks().map(h => h.filePath), [created.fsPath]);
		const remaining = preview();
		assert.equal(remaining.totalFiles, 2);
		assert.equal(remaining.restoredFiles, 1);
		assert.deepEqual(remaining.files.map(file => file.filePath), [created.fsPath]);
		await write(target, 'new work after partial undo');
		edits.restoreTaskFile = restore;
		await assert.rejects(undo(expected));
		assert.deepEqual(await undo(remaining), { restored: [created.fsPath], failed: [], unverified: [] });
		assert.equal(await files.exists(created), false);
		assert.equal(await read(target), 'new work after partial undo');
		assert.deepEqual(calls, [target.fsPath, created.fsPath]);
		assert.deepEqual(store.getAllAppliedHunks(), []);
	});

	test('a new tool edit of an already restored path invalidates the partial retry and preserves intervening user work', async () => {
		await change(path, 'first', 'old');
		await change(newPath, 'new file');
		const restore = edits.restoreTaskFile!;
		edits.restoreTaskFile = async (...args) => {
			if (args[0].fsPath === created.fsPath) { throw new Error('editor busy'); }
			await restore(...args);
		};
		assert.deepEqual((await undo()).restored, [target.fsPath]);
		edits.restoreTaskFile = restore;
		assert.equal(await read(target), original);
		const partial = preview();
		await write(target, 'user work before next change');
		assert.equal((await tool.executeCall('read_file', { path })).outcome, 'success');
		await change(path, 'next edit', 'next change');
		await assert.rejects(undo(partial), /任务记录已变化/);
		assert.equal(await read(target), 'user work before next edit');
		assert.equal(await read(created), 'new file');
		assert.equal(preview().restoredFiles, 0);
		assert.deepEqual(await undo(), { restored: [target.fsPath, created.fsPath], failed: [], unverified: [] });
		assert.equal(await read(target), 'user work before next change');
		assert.equal(await files.exists(created), false);
		assert.equal(await read(sibling), 'other root');
		assert.deepEqual(store.getAllAppliedHunks(), []);
	});

	test('a failed reload invalidates the confirmation and retries only the pending editor, even with a later successful path', async () => {
		await change(path, 'changed');
		await change(newPath, 'created');
		const stale = preview();
		const result = await interruptEditorAfterDisk(target);
		assert.deepEqual(result.restored, [created.fsPath]);
		assert.equal(await read(target), original);
		assert.equal(await files.exists(created), false);
		const remaining = preview();
		assert.equal(remaining.restoredFiles, 1);
		assert.deepEqual(remaining.files.map(f => [f.filePath, f.editorPending]), [[target.fsPath, true]]);
		await assert.rejects(undo(stale));
		await assert.rejects(controller.rejectAll(store.groups[0].id), /恢复编辑器/);
		await write(created, 'independent');
		assert.deepEqual(await undo(remaining), { restored: [target.fsPath], failed: [], unverified: [] });
		assert.equal(await read(created), 'independent');
		assert.deepEqual(calls, [target.fsPath, created.fsPath, target.fsPath]);
		assert.equal(store.taskHistory.hasFiles(session, message), false);
	});

	test('individual actions queued behind an interrupted undo cannot complete the pending file', async () => {
		await change(path, 'changed');
		const [group] = store.groups;
		const [hunk] = group.hunks;
		await Promise.all([
			interruptEditorAfterDisk(target),
			assert.rejects(controller.acceptHunk(group.id, hunk.id), /恢复编辑器/),
			assert.rejects(controller.rejectHunk(group.id, hunk.id), /恢复编辑器/),
		]);
		assert.equal(hunk.status, 'applied');
		assert.equal(preview().files[0].editorPending, true);
		assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [] });
		assert.equal(hunk.status, 'rejected');
	});

	test('a host returning without applying or verifying disk cannot report an editor restore', async () => {
		await change(path, 'changed');
		const restore = edits.restoreTaskFile!;
		edits.restoreTaskFile = async () => {};
		const result = await undo();
		assert.deepEqual(result.restored, []);
		assert.match(result.failed[0], /未能核对磁盘状态/);
		assert.equal(preview().files[0].editorPending, undefined);
		assert.equal(await read(target), 'changed');
		edits.restoreTaskFile = restore;
		await interruptEditorAfterDisk(target);
		edits.restoreTaskFile = async () => {};
		const retry = await undo();
		assert.deepEqual(retry.restored, []);
		assert.match(retry.failed[0], /未能核对磁盘状态/);
		assert.equal(preview().files[0].editorPending, true);
		assert.equal(preview().restoredFiles, 0);
		edits.restoreTaskFile = restore;
		assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [] });
	});

	test('a later disk save cannot be rolled back by retrying an interrupted editor reload', async () => {
		await change(path, 'changed');
		const stale = preview();
		await interruptEditorAfterDisk(target);
		await assert.rejects(undo(stale));
		await write(target, 'saved after disk was restored');
		const retry = await undo();
		assert.deepEqual(retry.restored, []);
		assert.match(retry.failed[0], /磁盘文件已变化/);
		assert.equal(await read(target), 'saved after disk was restored');
		assert.equal(preview().files[0].editorPending, true);
	});

	test('a failed close after removing a creation requires the path to remain absent', async () => {
		await change(newPath, 'created');
		await interruptEditorAfterDisk(created);
		assert.equal(await files.exists(created), false);
		await write(created, 'independent replacement');
		assert.equal((await undo()).failed.length, 1);
		assert.equal(await read(created), 'independent replacement');
		await files.del(created);
		assert.deepEqual(await undo(), { restored: [created.fsPath], failed: [], unverified: [] });
		assert.equal(await files.exists(created), false);
	});

	test('retry after recreating a deleted file only reads the exact native receipt, even for equal bytes', async () => {
		await change(path, 'intermediate');
		const [group] = store.groups;
		const deletion = { ...group.hunks[0], id: 'delete', kind: 'delete' as const, originalText: 'intermediate', modifiedText: '', restoreParent: 'parent' };
		await files.del(target);
		store.addGroup({ ...group, id: 'deletion', hunks: [deletion] });
		store.taskHistory.record(session, message, deletion, VSBuffer.fromString('intermediate'));
		native = true;
		let identity = 'recreated';
		let version = 'restored';
		const operations: string[] = [];
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		const ipcRenderer = {
			async invoke(channel: string, request: NativeFileRequest) {
				assert.equal(channel, 'vscode:ai-studio:workspaceFile');
				assert.equal(request.root, roots[1].uri.fsPath);
				assert.equal(request.path, path);
				operations.push(request.operation);
				if (request.operation === 'probeParent') { return { ok: true, parentIdentity: 'parent' }; }
				if (request.operation === 'write') {
					assert.deepEqual(request.expected, { create: true, parentIdentity: 'parent' });
					await files.writeFile(target, VSBuffer.wrap(request.bytes));
				} else { assert.equal(request.operation, 'read'); }
				return { ok: true, identity, version, bytes: (await files.readFile(target)).value.buffer };
			},
		};
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer } });
		try {
			await interruptEditorAfterDisk(target);
			assert.equal(await read(target), original);
			identity = 'replacement';
			assert.equal((await undo()).failed.length, 1);
			identity = 'recreated';
			version = 'saved again';
			assert.equal((await undo()).failed.length, 1);
			version = 'restored';
			assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [] });
			assert.deepEqual(operations, ['probeParent', 'write', 'read', 'read', 'read']);
			assert.equal(await read(target), original);
		} finally {
			if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});

	test('requires a fresh confirmation when attribution changes and reports unverified operations separately', async () => {
		await change(path, 'changed');
		const expected = preview();
		const note = '有命令可能改动其他文件。';
		store.taskHistory.markUnverified(session, message, note);
		await assert.rejects(undo(expected));
		assert.equal(await read(target), 'changed');
		assert.equal(preview().complete, false);
		assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [note] });
		assert.equal(await read(target), original);
	});

	test('a late file during the final store update prevents a complete result and needs its own confirmation', async () => {
		await change(path, 'changed');
		await write(created, 'late write');
		const expected = preview();
		const late = { ...store.groups[0].hunks[0], id: 'late', kind: 'create' as const, filePath: created.fsPath, relativePath: newPath };
		const subscription = store.onDidChange(() => store.taskHistory.record(session, message, late, undefined));
		try {
			const result = await undo(expected);
			assert.deepEqual(result.restored, [target.fsPath]);
			assert.match(result.failed[0], /任务记录已变化/);
		} finally { subscription.dispose(); }
		assert.equal(await read(created), 'late write');
		assert.deepEqual(preview().files.map(file => file.filePath), [created.fsPath]);
		await assert.rejects(undo(expected));
		assert.deepEqual(await undo(), { restored: [created.fsPath], failed: [], unverified: [] });
	});

	test('a verification notice published during the final store update is included in the result', async () => {
		await change(path, 'changed');
		const note = '有命令可能改动其他文件。';
		const subscription = store.onDidChange(() => store.taskHistory.markUnverified(session, message, note));
		try {
			assert.deepEqual(await undo(), { restored: [target.fsPath], failed: [], unverified: [note] });
			assert.equal(store.taskHistory.listUnverified()[0].restoredFiles, 1);
		} finally { subscription.dispose(); }
	});

	test('passes distinct original disk and unsaved editor contents to the host even after a later save', async () => {
		const draft = 'unsaved old\r\n';
		let value = draft;
		edits.isDirty = uri => uri.fsPath === target.fsPath;
		edits.dirtyDocument = async uri => uri.fsPath !== target.fsPath ? undefined : {
			uri, id: 'editor', version: 1, eol: '\r\n', value, isCurrent: () => true, apply: text => { value = text; },
		};
		assert.equal((await change(path, 'new', 'old')).editorOnly, true);
		assert.equal(value, 'unsaved new\r\n');
		assert.equal(await read(target), original);
		const [first] = store.groups;
		await controller.rejectAll(first.id);
		assert.equal(value, draft);
		value = 'later draft old\r\n';
		assert.equal((await change(path, 'second', 'old')).editorOnly, true);
		assert.equal(value, 'later draft second\r\n');
		await write(target, value);
		edits.isDirty = () => false;
		edits.dirtyDocument = async () => undefined;
		const expected = preview();
		assert.equal(expected.files[0].dirtyBefore, true);
		assert.ok(!JSON.stringify(expected).includes('unsaved'));
		let received: unknown;
		edits.restoreTaskFile = async (uri, _aliases, disk, editor, applyDisk) => {
			received = [uri.fsPath, disk?.toString(), editor?.value, editor?.eol];
			await applyDisk();
		};
		assert.deepEqual((await undo(expected)).restored, [target.fsPath]);
		assert.deepEqual(received, [target.fsPath, original, draft, '\r\n']);
		assert.equal(await read(target), original);
	});
});
