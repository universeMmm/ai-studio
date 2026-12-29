/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { IStudioFileEdits, StudioEditReview } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import type { SubAgentExecutionContext } from '../../../src/vs/platform/ai/common/subAgentManager.js';
import { ToolMutationQueue } from '../../../src/vs/platform/ai/common/toolMutationQueue.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { createAgentDeps, MockConfigurationService, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

suite('Foreground and background tool mutations', () => {
	const root = URI.file('/tmp/test-workspace');
	const path = 'sample.txt';
	const uri = URI.joinPath(root, path);
	const edit = (old_string: string, new_string: string) => ({ path, old_string, new_string });
	const nextTick = () => new Promise<void>(resolve => setImmediate(resolve));
	let files: MockFileService;
	let store: MockDiffStore;
	let config: MockConfigurationService;
	let reviews: StudioEditReview[];
	let decide: IStudioFileEdits['review'];
	let original: PropertyDescriptor | undefined;
	let commands: string[];
	let run: () => Promise<void>;

	setup(async () => {
		files = new MockFileService();
		store = new MockDiffStore(files);
		config = new MockConfigurationService();
		await files.createFolder(root);
		await files.writeFile(uri, VSBuffer.fromString('A\nold\nB'));
		await store.initialize(root.fsPath);
		reviews = [];
		decide = async () => false;
		config.setValue('ai.commandSandbox', 'off');
		commands = [];
		run = async () => { };
		original = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
			async invoke(channel: string, options: { command: string }) {
				assert.equal(channel, 'vscode:ai-studio:exec');
				commands.push(options.command);
				await run();
				return { stdout: 'ok', stderr: '', exitCode: 0 };
			},
		} } });
	});

	teardown(async () => {
		if (original) { Object.defineProperty(globalThis, 'vscode', original); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		await store.whenSaved();
		store.dispose();
		files.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
	});

	function executor(background: boolean, stop = new AbortController(), native?: SubAgentExecutionContext['onCommittedEdit']) {
		const deps = createAgentDeps({ fileService: files, diffStore: store, configurationService: config });
		const sessionId = background ? 'other-session' : 'foreground';
		const requestId = background ? 'worker' : 'request';
		const control = new AgentExecution(sessionId, requestId, () => { });
		return new ToolExecutor(files, deps.logService, store, deps.indexService, deps.markerService, deps.workspaceContextService,
			config, stop.signal, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
				sessionId, requestId, control, delegate: background ? 'general-purpose' : undefined, onCommittedEdit: native,
				background: background ? { progress() { }, onReview: (_path, show) => show() } : undefined,
			}, { ...testFileEdits, useNative: !!native, review: (review, signal) => { reviews.push(review); return decide(review, signal); } });
	}

	const disk = async () => (await files.readFile(uri)).value.toString();

	test('uncontended work starts immediately and failures and cancelled waiters preserve FIFO order', async () => {
		const queue = ToolMutationQueue.forFiles(files);
		const gate = new DeferredPromise<void>();
		const stop = new AbortController();
		const events: string[] = [];
		const first = queue.run(undefined, async () => { events.push('started'); await gate.p; throw new Error('failure'); });
		assert.deepEqual(events, ['started']);
		const second = queue.run(undefined, async () => { events.push('second'); });
		const cancelled = queue.run(stop.signal, async () => { events.push('cancelled'); });
		const last = queue.run(undefined, async () => { events.push('last'); });
		stop.abort();
		await assert.rejects(cancelled, { name: 'AbortError' });
		assert.deepEqual(events, ['started']);
		await gate.complete();
		await assert.rejects(first, /failure/);
		await Promise.all([second, last]);
		assert.deepEqual(events, ['started', 'second', 'last']);
	});

	test('a concurrent edit uses the newest version and releases the queue before asking for a fresh review', async () => {
		const background = executor(true);
		const front = executor(false);
		const entered = new DeferredPromise<void>();
		const gate = new DeferredPromise<void>();
		const write = files.writeFile.bind(files);
		const writes: string[] = [];
		files.writeFile = async (file, contents, options) => {
			if (file.path === uri.path) {
				writes.push(contents.toString());
				if (writes.length === 1) { await entered.complete(); await gate.p; }
			}
			return write(file, contents, options);
		};
		const prompt = new DeferredPromise<void>();
		const approval = new DeferredPromise<boolean>();
		decide = async () => {
			if (reviews.length === 1) { await prompt.complete(); return approval.p; }
			return false;
		};
		const first = front.executeCall('edit_file', edit('A', 'A1'));
		await entered.p;
		const second = background.executeCall('edit_file', edit('old', 'new'));
		await nextTick();
		assert.deepEqual(writes, ['A1\nold\nB']);
		await gate.complete();
		assert.equal((await first).outcome, 'success');
		await prompt.p;
		assert.equal((await front.executeCall('edit_file', edit('B', 'B2'))).outcome, 'success');
		await approval.complete(true);
		assert.equal((await second).outcome, 'denied');
		assert.deepEqual(reviews.map(r => [r.before, r.after, r.refreshed]), [
			['A1\nold\nB', 'A1\nnew\nB', true],
			['A1\nold\nB2', 'A1\nnew\nB2', true],
		]);
		assert.equal(await disk(), 'A1\nold\nB2');
		assert.deepEqual(writes, ['A1\nold\nB', 'A1\nold\nB2']);
		assert.deepEqual(store.groups.map(group => group.sessionId), ['foreground', 'foreground']);
	});

	test('a command awaiting approval does not block a different session from writing', async () => {
		const asked = new DeferredPromise<void>();
		const answer = new DeferredPromise<boolean>();
		const pending = executor(true).executeCall('run_command', { command: 'pwd' }, undefined, async () => {
			await asked.complete();
			return answer.p;
		});
		await asked.p;
		assert.equal((await executor(false).executeCall('edit_file', edit('old', 'new'))).outcome, 'success');
		await answer.complete(false);
		assert.equal((await pending).outcome, 'denied');
		assert.deepEqual(commands, []);
		assert.equal(await disk(), 'A\nnew\nB');
	});

	test('stop after a native commit retains the original hunk once and lets the queued foreground edit continue', async () => {
		const committed = new DeferredPromise<void>();
		const receipt = new DeferredPromise<void>();
		const cancelled: string[] = [];
		let id: string | undefined;
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
			async invoke(channel: string, request: NativeFileRequest | string) {
				if (typeof request === 'string') {
					assert.equal(channel, 'vscode:ai-studio:cancelExec');
					cancelled.push(request);
					return;
				}
				assert.equal(channel, 'vscode:ai-studio:workspaceFile');
				assert.equal(request.path, path);
				if (request.operation === 'read') {
					return { ok: true, identity: 'file', version: 'one', bytes: (await files.readFile(uri)).value.buffer };
				}
				assert.equal(request.operation, 'write');
				assert.deepEqual(request.expected, { identity: 'file', version: 'one' });
				id = request.requestId;
				await files.writeFile(uri, VSBuffer.wrap(request.bytes));
				await committed.complete();
				await receipt.p;
				return { ok: true, identity: 'file', version: 'two', bytes: request.bytes };
			},
		} } });
		const stop = new AbortController();
		const hooks: [string, string | undefined][] = [];
		const worker = executor(true, stop, (hunk, call) => hooks.push([hunk.id, call]));
		const first = worker.executeCall('edit_file', edit('old', 'new'), undefined, undefined, 'reused');
		await committed.p;
		const second = executor(false).executeCall('edit_file', edit('B', 'B2'), undefined, undefined, 'reused');
		await nextTick();
		stop.abort();
		assert.deepEqual(cancelled, [id]);
		assert.equal(await disk(), 'A\nnew\nB');
		assert.equal(store.groups.length, 0);
		await receipt.complete();
		assert.equal((await first).outcome, 'success');
		assert.equal((await second).outcome, 'success');
		assert.deepEqual(store.groups.map(g => [g.sessionId, g.chatMessageId, g.hunks[0].origin]), [
			['other-session', 'worker', 'delegate'], ['foreground', 'request', 'tool'],
		]);
		assert.deepEqual(hooks, [[store.groups[0].hunks[0].id, 'reused']]);
		assert.equal(await disk(), 'A\nnew\nB2');
	});

	test('a running command blocks mutations but not reads, cancelled writes or policy revocation', async () => {
		const entered = new DeferredPromise<void>();
		const gate = new DeferredPromise<void>();
		run = async () => { await entered.complete(); await gate.p; };
		const command = executor(true).executeCall('run_command', { command: 'pwd' }, undefined, async () => true);
		await entered.p;
		const stop = new AbortController();
		const writer = executor(false, stop).executeCall('write_file', { path, content: 'cancelled' });
		const queued = executor(false).executeCall('run_command', { command: 'echo later' }, undefined, async () => true);
		const front = executor(false);
		const editor = front.executeCall('edit_file', edit('old', 'new'));
		await nextTick();
		assert.match((await executor(false).executeCall('read_file', { path })).text, /old/);
		assert.deepEqual(commands, ['pwd']);
		stop.abort();
		assert.equal((await writer).outcome, 'cancelled');
		config.setValue(toolPermissionsSetting, { run_command: 'deny' });
		await gate.complete();
		assert.equal((await command).outcome, 'success');
		assert.equal((await queued).outcome, 'denied');
		assert.equal((await editor).outcome, 'success');
		assert.deepEqual(commands, ['pwd']);
		assert.equal(await disk(), 'A\nnew\nB');
		assert.deepEqual(store.groups.map(group => group.sessionId), ['foreground']);
	});
});
