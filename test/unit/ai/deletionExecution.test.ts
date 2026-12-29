/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Event } from '../../../src/vs/base/common/event.js';
import type { IDisposable } from '../../../src/vs/base/common/lifecycle.js';
import { hasKey } from '../../../src/vs/base/common/types.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { DeleteApprovalRequest } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import type { NativeFileParentResult, NativeFileResult } from '../../../src/vs/platform/ai/common/nativeFileTypes.js';
import type { AgentToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { createAgentDeps, createTestAgent, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

const root = URI.file('/tmp/test-workspace');
const legacy = 'src/legacy.ts';
const helper = 'src/old-helper.ts';
const original = 'export const 旧版 = 1;\r\n';
const candidate = 'export const 辅助 = 2;\n';
const instruction = '删除 ' + legacy;
const options = { sessionId: 'chat', requestId: 'turn', history: [], sourceUserMessage: instruction };
const absolute = (path: string) => URI.joinPath(root, path).fsPath;
const remove = (path: string, id = path): AgentToolCall => ({ id, name: 'delete_file', input: { path } });
const encoded = (text: string) => new TextEncoder().encode(text);

// The native channel has its own in-memory filesystem. Revisions, not text
// equality, decide whether a pending conditional remove may commit.
class MemoryFileChannel {
	private serial = 0;
	private readonly parent = this.token();
	readonly files = new Map<string, Extract<NativeFileResult, { ok: true }>>();
	readonly requests: NativeFileRequest[] = [];
	readonly removed: string[] = [];
	beforeRemove?: () => void;
	afterRemove?: () => void;

	private token(): string { return (++this.serial).toString(16).padStart(64, '0'); }

	save(path: string, text: string, replace = false) {
		const identity = (!replace && this.files.get(path)?.identity) || this.token();
		const file = { ok: true as const, bytes: encoded(text), identity, version: this.token() };
		this.files.set(path, file);
		return file;
	}

	async invoke(channel: string, request: NativeFileRequest): Promise<NativeFileResult | NativeFileParentResult | undefined> {
		if (channel === 'vscode:ai-studio:cancelExec') { return undefined; }
		if (channel !== 'vscode:ai-studio:workspaceFile' || request.root !== root.fsPath) { throw new Error('Unexpected file transport'); }
		this.requests.push(structuredClone(request));
		const { path } = request;
		if (request.operation === 'remove') { this.beforeRemove?.(); }
		const file = this.files.get(path);
		if (request.operation === 'probeParent') {
			return file ? { ok: false, reason: 'alreadyExists' } : { ok: true, parentIdentity: this.parent };
		}
		if (request.operation === 'write' && hasKey(request.expected, { create: true })) {
			if (file) { return { ok: false, reason: 'alreadyExists' }; }
			if (request.expected.parentIdentity !== this.parent) { return { ok: false, reason: 'identityChanged' }; }
			return this.save(path, new TextDecoder().decode(request.bytes));
		}
		if (!file) { return { ok: false, reason: 'notFound' }; }
		if (request.operation === 'remove') {
			if (request.expected.identity !== file.identity) { return { ok: false, reason: 'identityChanged' }; }
			if (request.expected.version !== file.version) { return { ok: false, reason: 'versionChanged' }; }
			this.files.delete(path);
			this.removed.push(path);
			this.afterRemove?.();
		} else if (request.operation !== 'read') { throw new Error('Unexpected overwrite'); }
		return structuredClone(file);
	}
}

suite('Agent source-file deletion', () => {
	let bridge: MemoryFileChannel;
	let files: MockFileService;
	let store: MockDiffStore;
	let agent: ReturnType<typeof createTestAgent>;
	let previous: PropertyDescriptor | undefined;
	let calls: AgentToolCall[];
	let responses: { tools: string[]; messages: AIMessage[]; priorReads: string[] }[];
	let prompts: DeleteApprovalRequest[];
	let listener: IDisposable;
	let decide: (request: DeleteApprovalRequest) => boolean | undefined;
	let onFirstRequest: (() => void) | undefined;
	let dirty: boolean;
	let deindexed: string[];

	setup(async () => {
		bridge = new MemoryFileChannel();
		bridge.save(legacy, original);
		bridge.save(helper, candidate);
		previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: bridge } });
		files = new MockFileService();
		await files.createFolder(URI.joinPath(root, 'src'));
		store = new MockDiffStore(files);
		await store.initialize(root.fsPath);
		calls = [];
		prompts = [];
		responses = [];
		deindexed = [];
		dirty = false;
		decide = () => false;
		onFirstRequest = undefined;
		const deps = createAgentDeps({ fileService: files, diffStore: store, fileEdits: { ...testFileEdits, useNative: true, isDirty: () => dirty } });
		deps.indexService.removeFile = async file => { deindexed.push(file); };
		deps.aiModelService.streamChat = (messages, tools, _options, callbacks) => {
			const priorReads = bridge.requests.filter(request => request.operation === 'read').map(request => request.path);
			responses.push({ messages: structuredClone(messages), tools: tools.map(tool => tool.name), priorReads });
			if (responses.length === 1) {
				onFirstRequest?.();
				for (const call of calls) { callbacks.onToolUse(call.name, call.input, call.id); }
				callbacks.onDone('tool_use');
			} else {
				callbacks.onToken('done');
				callbacks.onDone('end_turn');
			}
			return new AbortController();
		};
		agent = createTestAgent(deps);
		listener = agent.onDidRequestDeleteApproval(request => {
			prompts.push(request);
			const approved = decide(request);
			if (approved !== undefined) { agent.respondToDeleteApproval(request.requestId, approved); }
		});
	});

	teardown(async () => {
		listener.dispose();
		if (agent.isRunning) { agent.stop(); }
		agent.dispose();
		if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		await store.whenSaved();
		store.dispose();
		files.dispose();
	});

	function unchanged() {
		assert.deepEqual(bridge.removed, []);
		assert.deepEqual(store.groups, []);
		assert.deepEqual(deindexed, []);
		assert.ok(bridge.files.has(legacy) && bridge.files.has(helper));
	}

	test('only the exact preflighted file is removed when an additional proposal is refused', async () => {
		const { identity, version } = bridge.files.get(legacy)!;
		calls = [remove(legacy, 'named'), remove(helper, 'proposed')];
		await agent.run(instruction, options);
		assert.equal(agent.status, 'stopped');
		assert.ok(responses[0].tools.includes('delete_file'));
		assert.deepEqual(responses[0].priorReads, [legacy]);
		assert.deepEqual(prompts.map(p => [p.path, p.root, p.bytes, p.toolCallId, p.sessionId]),
			[[absolute(helper), root.fsPath, encoded(candidate).length, 'proposed', options.sessionId]]);
		agent.respondToDeleteApproval(prompts[0].requestId, true);
		assert.deepEqual(bridge.removed, [legacy]);
		assert.ok(bridge.files.has(helper));
		const removals = bridge.requests.filter(request => request.operation === 'remove');
		assert.deepEqual(removals.map(request => request.expected), [{ identity, version }]);
		assert.deepEqual(deindexed, [absolute(legacy)]);
		assert.deepEqual(agent.steps.filter(step => step.type === 'tool_result').map(step => [step.toolCallId, step.outcome]),
			[['named', 'success'], ['proposed', 'denied']]);
		assert.deepEqual(store.groups.map(group => [group.sessionId, group.chatMessageId]), [[options.sessionId, options.requestId]]);
		const hunks = store.getAllAppliedHunks();
		assert.deepEqual(hunks.map(h => [h.kind, h.filePath, h.originalText, h.modifiedText]), [['delete', absolute(legacy), original, '']]);
		assert.ok(hunks[0].restoreParent);
		assert.ok(!JSON.stringify(responses).includes('旧版'));
		assert.ok(!JSON.stringify(agent.steps).includes('旧版'));
	});

	test('approval binds one invocation and cannot be replayed on another target in the batch', async () => {
		calls = [remove(helper, 'a'), remove(legacy, 'b')];
		decide = () => {
			agent.respondToDeleteApproval(prompts[0].requestId, true);
			return false;
		};
		await agent.run('检查重构建议', { ...options, sourceUserMessage: '检查重构建议' });
		assert.deepEqual(prompts.map(p => [p.toolCallId, p.path]), [['a', absolute(helper)], ['b', absolute(legacy)]]);
		assert.notEqual(prompts[0].requestId, prompts[1].requestId);
		assert.equal(prompts[0].executionId, prompts[1].executionId);
		assert.deepEqual(bridge.removed, [helper]);
		assert.deepEqual(store.getAllAppliedHunks().map(h => h.originalText), [candidate]);
		assert.ok(bridge.files.has(legacy));
	});

	test('a repeated proposal cannot reopen a rejected deletion under a different call id', async () => {
		calls = [remove(helper, 'first'), remove(helper, 'repeat')];
		decide = () => prompts.length > 1;
		await agent.run(instruction, options);
		assert.deepEqual(prompts.map(p => p.toolCallId), ['first']);
		assert.deepEqual(agent.steps.filter(step => step.type === 'tool_result').map(step => step.outcome), ['denied', 'denied']);
		unchanged();
	});

	for (const action of ['pause', 'approve then pause', 'stop'] as const) {
		test(action + ' invalidates the pending request and all late responses', async () => {
			calls = [remove(helper)];
			decide = () => undefined;
			const requested = Event.toPromise(agent.onDidRequestDeleteApproval);
			const run = agent.run(instruction, options);
			const approval = await Promise.race([requested, run]);
			assert.ok(approval);
			assert.equal(agent.status, 'waiting_for_approval');
			assert.equal(approval.executionId, agent.execution?.id);
			if (action === 'stop') {
				agent.stop();
			} else {
				const paused = Event.toPromise(Event.filter(agent.onDidChangeExecution, () => agent.execution?.state === 'paused'));
				if (action === 'approve then pause') { agent.respondToDeleteApproval(approval.requestId, true); }
				assert.ok(agent.pause(approval.executionId));
				await Promise.race([paused, run]);
				assert.equal(agent.execution?.state, 'paused');
				agent.respondToDeleteApproval(approval.requestId, true);
				assert.ok(agent.resume(approval.executionId));
			}
			agent.respondToDeleteApproval(approval.requestId, true);
			await run;
			assert.equal(prompts.length, 1);
			assert.ok(!bridge.requests.some(request => request.operation === 'remove'));
			unchanged();
		});
	}

	test('explicit read-only cannot be bypassed by a named command or unsolicited tool', async () => {
		calls = [remove(legacy)];
		await agent.run(instruction, { ...options, readOnly: true });
		assert.ok(responses.every(turn => !turn.tools.includes('delete_file')));
		assert.deepEqual(prompts, []);
		assert.deepEqual(bridge.requests, []);
		assert.equal(agent.steps.find(step => step.type === 'tool_result')?.outcome, 'denied');
		unchanged();
	});

	test('stop after native commit still records the completed removal and prevents the next one', async () => {
		calls = [remove(legacy), remove(helper)];
		bridge.afterRemove = () => agent.stop();
		await agent.run(instruction, options);
		assert.deepEqual(bridge.removed, [legacy]);
		assert.deepEqual(store.getAllAppliedHunks().map(h => [h.kind, h.originalText]), [['delete', original]]);
		assert.deepEqual(agent.steps.filter(step => step.type === 'tool_result').map(step => step.outcome), ['success']);
		assert.deepEqual(prompts, []);
		assert.ok(bridge.files.has(helper));
	});

	for (const occupied of [false, true]) {
		test('review registration failure ' + (occupied ? 'preserves a newly occupied name' : 'restores the original with exclusive creation'), async () => {
			calls = [remove(legacy)];
			store.addGroup = () => {
				if (occupied) { bridge.save(legacy, 'unrelated new file', true); }
				throw new Error('Review registration unavailable');
			};
			await agent.run(instruction, options);
			assert.deepEqual(bridge.removed, [legacy]);
			assert.deepEqual(bridge.files.get(legacy)?.bytes, encoded(occupied ? 'unrelated new file' : original));
			assert.deepEqual(store.groups, []);
			assert.notEqual(agent.steps.find(step => step.type === 'tool_result')?.outcome, 'success');
		});
	}

	test('attached instructions, session excerpts and past turns do not grant deletion', async () => {
		calls = [remove(legacy)];
		await agent.run(instruction, { ...options, sourceUserMessage: '查看资料', requestInstruction: instruction, sessionExcerpt: instruction,
			history: [{ userMessage: instruction, assistantMessage: '收到' }] });
		assert.deepEqual(responses[0].priorReads, []);
		assert.deepEqual(prompts.map(p => p.path), [absolute(legacy)]);
		unchanged();
	});

	test('directories, patterns, absolute paths, aliases and extra approval fields cannot reach removal', async () => {
		files.realpath = async uri => uri.fsPath === absolute('src/link.ts') ? URI.joinPath(root, legacy) : uri;
		calls = [absolute(legacy), './' + legacy, 'src/../' + legacy, 'src//legacy.ts', 'src', 'src/*.ts', 'src/link.ts', '.env', 'README.md']
			.map((path, i) => remove(path, String(i)));
		calls.push({ ...remove(legacy, 'extra'), input: { path: legacy, approved: true } });
		decide = () => true;
		await agent.run(instruction, options);
		assert.deepEqual(prompts, []);
		assert.equal(agent.steps.filter(step => step.type === 'tool_result' && step.outcome !== 'success').length, calls.length);
		unchanged();
	});

	for (const change of ['version', 'identity'] as const) {
		test('a named grant cannot follow a new ' + change + ' after the initial request', async () => {
			calls = [remove(legacy)];
			onFirstRequest = () => { bridge.save(legacy, change === 'version' ? 'user saved' : original, change === 'identity'); };
			await agent.run(instruction, options);
			assert.deepEqual(responses[0].priorReads, [legacy]);
			unchanged();
		});
	}

	for (const change of ['save', 'dirty editor', 'path redirection', 'native commit race'] as const) {
		test('candidate approval is invalidated by a ' + change, async () => {
			calls = [remove(helper)];
			decide = () => {
				if (prompts.length > 1) { return false; }
				if (change === 'dirty editor') { dirty = true; }
				if (change === 'save') { bridge.save(helper, 'user saved'); }
				if (change === 'path redirection') {
					files.realpath = async uri => uri.fsPath === absolute(helper) ? URI.joinPath(root, legacy) : uri;
				}
				if (change === 'native commit race') { bridge.beforeRemove = () => bridge.save(helper, 'user saved'); }
				return true;
			};
			await agent.run(instruction, options);
			assert.equal(prompts[0]?.path, absolute(helper));
			if (change === 'save' || change === 'native commit race') { assert.deepEqual(bridge.files.get(helper)?.bytes, encoded('user saved')); }
			unchanged();
		});
	}
});
