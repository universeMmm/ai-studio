/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { OperatingSystem } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { executeWorkflowTool, workflowDigest, type WorkflowToolStep } from '../../../src/vs/platform/ai/browser/workflowTools.js';
import type { IStudioFileEdits, StudioEditReview } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import type { CommandApprovalHandler } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { createAgentDeps, MockConfigurationService, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

suite('Workflow tool execution and evidence', () => {
	const root = URI.file('/tmp/test-workspace');
	const path = 'source.txt';
	const target = URI.joinPath(root, path);
	const original = '\ufeff标题\r\nold 🌙\r\n';
	const revised = '\ufeff标题\r\nnew 🌙\r\n';
	const read: WorkflowToolStep = { id: 'read', type: 'read', path };
	const edit: WorkflowToolStep = { id: 'edit', type: 'edit', path, before: 'old', after: 'new', from: 'read', needs: ['read'] };
	const write: WorkflowToolStep = { id: 'write', type: 'write', path, content: 'initial' };
	const command: WorkflowToolStep = { id: 'test', type: 'command', command: 'npm test' };
	let previous: PropertyDescriptor | undefined;
	let files: MockFileService;
	let store: MockDiffStore;
	let config: MockConfigurationService;
	let host: IStudioFileEdits;
	let controller: AbortController;
	let reviews: StudioEditReview[];
	let confirms: string[];
	let intents: (string | undefined)[][];
	let approve: CommandApprovalHandler;
	let allow: boolean;
	let note: (after?: string, before?: string) => Promise<void>;

	async function save(text = original) { await files.writeFile(target, VSBuffer.fromString(text)); }
	async function disk() { return (await files.readFile(target)).value.toString(); }

	setup(async () => {
		previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		files = new MockFileService();
		await files.createFolder(root);
		store = new MockDiffStore(files);
		await store.initialize(root.fsPath);
		config = new MockConfigurationService();
		controller = new AbortController();
		reviews = [];
		confirms = [];
		intents = [];
		allow = true;
		approve = async () => false;
		host = { ...testFileEdits, review: async proposal => { reviews.push(proposal); return allow; } };
		note = async (...args) => { intents.push(args); };
	});

	teardown(async () => {
		if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		await store.whenSaved();
		controller.abort();
		store.dispose();
		files.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
	});

	function executor(restrict = true) {
		const deps = createAgentDeps({ configurationService: config, fileService: files, diffStore: store, fileEdits: host });
		const control = new AgentExecution('workflow', 'run', () => { });
		if (restrict) { control.restrictProject(root); }
		return new ToolExecutor(files, deps.logService, store, deps.indexService, deps.markerService, deps.workspaceContextService, config,
			controller.signal, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
				sessionId: 'workflow', requestId: 'run', control, confirmTool: async query => {
					confirms.push(query.toolConfirmation?.name ?? '');
					return allow ? 'allow-once' : 'deny';
				},
			}, host);
	}

	async function run(step: WorkflowToolStep, digest?: string) {
		const tool = executor();
		try { return await executeWorkflowTool(tool, step, step.id, approve, digest, note); }
		finally { tool.dispose(); }
	}

	test('reads and checks the exact file including BOM and line endings, without returning source', async () => {
		await save();
		config.setValue('ai.toolPermissions', { read_file: 'confirm' });
		const digest = await workflowDigest(original);
		assert.deepEqual(await run(read), { outcome: 'success', digest });
		assert.deepEqual(await run({ type: 'check', id: 'check', path, contains: '标题\r\nold 🌙' }), { outcome: 'success', digest });
		const missing = await run({ type: 'check', id: 'check', path, contains: 'absent' });
		assert.equal(missing.outcome, 'error');
		assert.equal(missing.digest, digest);
		assert.ok(!JSON.stringify(missing).includes('old'));
		allow = false;
		assert.equal((await run(read)).outcome, 'denied');
		assert.deepEqual(confirms, Array(4).fill('read_file'));
	});

	test('a resumed edit repeats the permitted read and records the exact intent after one mandatory review', async () => {
		await save();
		config.setValue('ai.toolPermissions', { read_file: 'confirm', edit_file: 'allow' });
		const before = (await run(read)).digest;
		const after = await workflowDigest(revised);
		const order: string[] = [];
		host.review = async proposal => { reviews.push(proposal); order.push('review'); return true; };
		note = async (...args) => { order.push('intent', await disk()); intents.push(args); };
		const result = await run(edit, before);
		assert.equal(result.outcome, 'success');
		assert.equal(result.beforeDigest, before);
		assert.equal(result.digest, after);
		assert.equal(result.hunkId, store.getAllAppliedHunks()[0].id);
		assert.deepEqual(order, ['review', 'intent', original]);
		assert.deepEqual(intents, [[after, before]]);
		assert.deepEqual(confirms, ['read_file', 'read_file']);
		assert.deepEqual(reviews.map(item => [item.before, item.after]), [[original, revised]]);
		assert.equal(await disk(), revised);
		assert.equal((await run(edit, before)).outcome, 'denied');
		assert.equal(intents.length, 1);
	});

	test('creation stays exclusive and an allow setting cannot skip review', async () => {
		config.setValue('ai.toolPermissions', { write_file: 'allow' });
		allow = false;
		assert.equal((await run(write)).outcome, 'denied');
		assert.equal(await files.exists(target), false);
		allow = true;
		const result = await run(write);
		assert.equal(result.outcome, 'success');
		assert.equal(result.digest, await workflowDigest('initial'));
		assert.deepEqual(intents, [[result.digest, undefined]]);
		await save('other owner');
		assert.equal((await run(write)).outcome, 'denied');
		assert.equal(reviews.length, 2);
		assert.equal(await disk(), 'other owner');
	});

	test('denied reads, stale input and unbound or redirected project paths never reach approval', async () => {
		await save();
		const digest = await workflowDigest(original);
		const unbound = executor(false);
		try { assert.equal((await executeWorkflowTool(unbound, read, 'id', approve)).outcome, 'denied'); }
		finally { unbound.dispose(); }
		assert.equal((await run(edit)).outcome, 'denied');
		assert.equal((await run(edit, 'stale')).outcome, 'denied');
		config.setValue('ai.toolPermissions', { read_file: 'deny', edit_file: 'allow' });
		assert.equal((await run(edit, digest)).outcome, 'denied');
		config.setValue('ai.toolPermissions', {});
		for (const path of [target.fsPath, '../source.txt', 'a/../source.txt', 'source.ipynb']) {
			assert.equal((await run({ type: 'read', id: 'read', path })).outcome, 'denied');
		}
		files.realpath = async uri => uri.toString() === target.toString() ? URI.joinPath(root, 'other.txt') : uri;
		assert.equal((await run(read)).outcome, 'denied');
		assert.deepEqual(reviews, []);
		assert.deepEqual(intents, []);
	});

	test('does not rebase or review again when content changes during approval or intent persistence', async () => {
		await save();
		const digest = await workflowDigest(original);
		host.review = async proposal => { reviews.push(proposal); await save('unrelated\n' + original); return true; };
		assert.equal((await run(edit, digest)).outcome, 'denied');
		assert.equal(reviews.length, 1);
		assert.deepEqual(intents, []);
		assert.equal(await disk(), 'unrelated\n' + original);
		await save();
		host.review = async () => true;
		note = async () => save('new owner');
		assert.equal((await run(edit, digest)).outcome, 'denied');
		assert.equal(await disk(), 'new owner');
		assert.equal(store.getAllAppliedHunks().length, 0);
	});

	test('never reads or overwrites an unexpected occupant of a create-only target', async () => {
		let reads = 0;
		const inspect = files.readFile.bind(files);
		files.readFile = async (resource, options) => {
			if (resource.toString() === target.toString()) { reads++; }
			return inspect(resource, options);
		};
		config.setValue('ai.toolPermissions', { read_file: 'deny' });
		host.review = async () => { await save('different file'); return true; };
		assert.equal((await run(write)).outcome, 'denied');
		assert.equal(reads, 0);
		assert.equal(await disk(), 'different file');
		assert.deepEqual(intents, []);
	});

	test('rejects a revoked read or late draft before dispatch even after approval', async () => {
		await save();
		const digest = await workflowDigest(original);
		host.review = async () => { config.setValue('ai.toolPermissions', { read_file: 'deny' }); return true; };
		assert.equal((await run(edit, digest)).outcome, 'denied');
		assert.deepEqual(intents, []);
		config.setValue('ai.toolPermissions', {});
		host.review = async () => true;
		note = async () => { host.isDirty = () => true; };
		assert.equal((await run(edit, digest)).outcome, 'denied');
		assert.equal(await disk(), original);
	});

	test('dirty buffers, a failed journal and cancellation before dispatch do not write', async () => {
		await save();
		const digest = await workflowDigest(original);
		host.dirtyDocument = async uri => ({ uri, id: 'open', version: 1, eol: '\n', value: 'draft', isCurrent: () => true, apply: () => assert.fail('no editor writes') });
		assert.equal((await run(edit, digest)).outcome, 'denied');
		host.dirtyDocument = async () => undefined;
		note = async () => { throw new Error('offline'); };
		assert.equal((await run(edit, digest)).outcome, 'error');
		note = async () => { controller.abort(); };
		assert.equal((await run(edit, digest)).outcome, 'cancelled');
		assert.equal(await disk(), original);
		assert.equal(store.getAllAppliedHunks().length, 0);
	});

	test('a lost native receipt is unknown even when the write is already visible', async () => {
		await save();
		host = { ...host, useNative: true };
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
			async invoke(_channel: string, request: NativeFileRequest) {
				if (request.operation === 'read') { return { ok: true, identity: 'file', version: 'v1', bytes: (await files.readFile(target)).value.buffer }; }
				assert.equal(request.operation, 'write');
				await files.writeFile(target, VSBuffer.wrap(request.bytes));
				throw new Error('receipt lost');
			},
		} } });
		assert.equal((await run(edit, await workflowDigest(original))).outcome, 'unknown');
		assert.equal(await disk(), revised);
		assert.equal(intents.length, 1);
	});

	test('explicit command confirmation distinguishes declined, not run, process exit and unknown transport', async () => {
		config.setValue('ai.commandApproval', 'none');
		config.setValue('ai.toolPermissions', { run_command: 'allow' });
		const rejected = await run(command);
		assert.equal(rejected.outcome, 'denied');
		assert.equal(rejected.code, 'studio.commandNotRun');
		approve = async (cmd, cwd, signal, scope) => cmd === 'npm test' && cwd === root.fsPath && !signal?.aborted && scope?.purpose === 'test' && scope.sandbox === 'required';
		config.setValue('ai.commandSandbox', 'off');
		assert.equal((await run(command)).code, 'studio.commandNotRun');
		config.setValue('ai.commandSandbox', 'required');
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: {} });
		assert.equal((await run(command)).code, 'studio.commandNotRun');
		assert.deepEqual(intents, []);
		let exitCode = 1;
		let runs = 0;
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
			async invoke(channel: string) {
				if (channel === 'vscode:ai-studio:sandboxContext') {
					return { appRoot: '/app', execPath: '/app/node', userHome: '/home', tempDir: '/tmp/wf-test', os: OperatingSystem.Macintosh, arch: 'arm64', shell: '/bin/sh' };
				}
				assert.equal(channel, 'vscode:ai-studio:exec');
				assert.equal(intents.length, ++runs);
				if (exitCode < 0) { throw new Error('unconfirmed exit'); }
				return { exitCode, stdout: 'private input', stderr: 'private output' };
			},
		} } });
		const failed = await run(command);
		assert.equal(failed.outcome, 'error');
		assert.equal(failed.exitCode, 1);
		assert.equal(failed.code, undefined);
		assert.ok(!JSON.stringify(failed).includes('private'));
		exitCode = 0;
		const passed = await run(command);
		assert.equal(passed.outcome, 'success');
		assert.equal(passed.exitCode, 0);
		assert.ok(passed.digest);
		exitCode = -1;
		assert.equal((await run(command)).outcome, 'unknown');
		assert.equal(runs, 3);
		assert.deepEqual(intents, [[], [], []]);
	});
});
