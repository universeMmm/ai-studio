/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio - Agent Loop Integration Test
 *  Uses a scripted mock LLM to verify the full plan->execute->complete loop.
 *  Uses typed mock factory from testMocks.ts for compile-time safety.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AIMessage, AIStreamCallbacks } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { createAgentDeps, createTestAgent, MockAIModelService, MockFileService, testFileEdits } from './helpers/testMocks.js';

suite('AgentLoop - Integration', () => {

	test('a long unsaved document reaches the model without creating a tool archive, persistent step text or a disk index update', async () => {
		const model = new MockAIModelService();
		const files = new MockFileService();
		const path = 'draft.txt';
		const folder = URI.file('/tmp/test-workspace');
		const uri = URI.joinPath(folder, path);
		const marker = 'draft-marker-长文本';
		let draft = marker.repeat(180);
		const original = draft;
		let sent = false;
		let indexed = false;
		const stream = model.streamChat.bind(model);
		model.streamChat = (messages, ...rest) => {
			if (messages.some(message => message.role === 'tool' && JSON.stringify(message.content).includes(original))) { sent = true; }
			return stream(messages, ...rest);
		};
		model.setScript([
			{ type: 'tool_use', toolName: 'read_file', toolInput: { path } },
			{ type: 'tool_use', toolName: 'edit_file', toolInput: { path, old_string: marker, new_string: 'changed' } },
			{ type: 'text', text: 'Done' },
		]);
		files.setFile(uri.fsPath, 'disk');
		const deps = createAgentDeps({
			aiModelService: model, fileService: files,
			fileEdits: {
				...testFileEdits, isDirty: () => true, review: async () => true,
				dirtyDocument: async () => ({
					id: 'model', uri, version: 5, value: draft, eol: '\n', isCurrent: () => true, apply: value => { draft = value; },
				}),
			},
		});
		deps.indexService.indexFile = async () => { indexed = true; };
		const agent = createTestAgent(deps);
		try {
			await agent.run('Read then update the draft');
			assert.strictEqual(sent, true);
			assert.strictEqual(draft, original.replace(marker, 'changed'));
			assert.strictEqual(indexed, false);
			assert.strictEqual((await files.readFile(uri)).value.toString(), 'disk');
			assert.ok(!JSON.stringify(agent.steps).includes(marker));
			assert.ok(!await files.exists(URI.joinPath(folder, '.ai-studio/tool-outputs')));
		} finally {
			agent.dispose();
			files.dispose();
		}
	});

	test('single end_turn completes immediately', async () => {
		const mockModel = new MockAIModelService();
		mockModel.setScript([{ type: 'end_turn' }]);
		const agent = createTestAgent({ aiModelService: mockModel });
		await agent.run('Do nothing');
		assert.strictEqual(agent.status, 'stopped', 'should stop after end_turn');
		assert.ok(agent.steps.length >= 2, 'should record the instruction and response');
	});

	test('a model-requested plan is presented before execution resumes', async () => {
		const mockModel = new MockAIModelService();
		mockModel.setScript([
			{ type: 'tool_use', toolName: 'EnterPlanMode' },
			{ type: 'tool_use', toolName: 'ExitPlanMode', toolInput: { content: '修改前先检查测试。' } },
			{ type: 'text', text: 'Plan approved' },
		]);
		const agent = createTestAgent({ aiModelService: mockModel });
		const listener = agent.onDidChangeStatus(status => {
			if (status === 'waiting_for_approval') {
				queueMicrotask(() => agent.approvePlan(true));
			}
		});
		try {
			await agent.run('Test plan');
			const planIndex = agent.steps.findIndex(step => step.type === 'plan');
			const replyIndex = agent.steps.findIndex(step => step.content === 'Plan approved');
			assert.ok(planIndex >= 0 && replyIndex > planIndex);
		} finally {
			listener.dispose();
			agent.dispose();
		}
	});

	test('stop() during run changes status', async () => {
		const mockModel = new MockAIModelService();
		mockModel.setScript([{ type: 'tool_use', toolName: 'list_directory', toolInput: { path: '.' } }, { type: 'end_turn' }]);
		const agent = createTestAgent({ aiModelService: mockModel });
		const runPromise = agent.run('List dir then stop');
		await new Promise(r => setTimeout(r, 10));
		agent.stop();
		await runPromise;
		assert.strictEqual(agent.status, 'stopped');
	});

	test('5 consecutive errors sets error status', async () => {
		const mockModel = new MockAIModelService();
		mockModel.setScript([
			{ type: 'error' }, { type: 'error' }, { type: 'error' },
			{ type: 'error' }, { type: 'error' },
		]);
		const agent = createTestAgent({ aiModelService: mockModel });
		agent.maxSteps = 10;
		await agent.run('This will fail');
		assert.strictEqual(agent.status, 'error', 'should be error after max retries');
		const errorSteps = agent.steps.filter(s => s.type === 'error');
		assert.ok(errorSteps.length >= 1, 'should have at least 1 error step');
	});

	test('clearHistory after run resets everything', async () => {
		const mockModel = new MockAIModelService();
		mockModel.setScript([{ type: 'end_turn' }]);
		const agent = createTestAgent({ aiModelService: mockModel });
		await agent.run('Do thing');
		assert.ok(agent.memory.messageCount > 0);
		assert.ok(agent.steps.length > 0);
		agent.clearHistory();
		assert.strictEqual(agent.steps.length, 0);
		assert.strictEqual(agent.memory.messageCount, 0);
	});

});

suite('AgentLoop - streamed response text', () => {
	interface Request {
		callbacks: AIStreamCallbacks;
		messages: readonly AIMessage[];
		signal: AbortSignal;
	}

	async function withStream(count: number, check: (state: {
		agent: ReturnType<typeof createTestAgent>;
		request(index?: number): Promise<Request>;
		run: Promise<void>;
		deltas: string[];
	}) => Promise<void>): Promise<void> {
		const deps = createAgentDeps();
		const pending = Array.from({ length: count }, () => new DeferredPromise<Request>());
		let calls = 0;
		deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
			const controller = new AbortController();
			const next = pending[calls++];
			if (next) { void next.complete({ callbacks, messages, signal: controller.signal }); }
			else { callbacks.onDone('end_turn'); } // An unexpected replay must settle so the assertion below can fail.
			return controller;
		};
		const agent = createTestAgent(deps);
		const deltas: string[] = [];
		const run = agent.run('Stream the response', { onTextDelta: text => deltas.push(text) });
		const request = async (index = 0) => {
			const active = await Promise.race([pending[index].p, run]);
			assert.ok(active, 'Agent stopped before expected request ' + (index + 1));
			return active;
		};
		try {
			await check({ agent, request, run, deltas });
			assert.strictEqual(calls, count);
		} finally {
			agent.stop();
			await run;
			agent.dispose();
		}
	}

	test('publishes the first text before completion and keeps reasoning out of visible output', () =>
		withStream(1, async ({ request, agent, run, deltas }) => {
			const { callbacks } = await request();
			callbacks.onReasoning?.('private reasoning');
			assert.deepStrictEqual(deltas, []);
			callbacks.onToken('第一段');
			assert.deepStrictEqual(deltas, ['第一段']);
			assert.strictEqual(agent.status, 'running');
			assert.strictEqual(agent.memory.turns.length, 0);
			callbacks.onReasoning?.('private continuation');
			callbacks.onToken('\n第二段');
			callbacks.onDone('end_turn');
			await run;
			callbacks.onToken('late text');
			assert.deepStrictEqual(deltas, ['第一段', '\n第二段']);
			assert.deepStrictEqual(agent.steps.filter(step => step.type === 'thought').map(step => step.content),
				['Stream the response', '第一段\n第二段']);
			assert.strictEqual(agent.memory.turns[0].assistantMessage, '第一段\n第二段');
		}));

	test('does not replay a connection failure after visible text has already been published', () =>
		withStream(1, async ({ request, agent, run, deltas }) => {
			const { callbacks } = await request();
			callbacks.onToken('已显示');
			callbacks.onError(new Error('ECONNRESET'));
			await run;
			assert.deepStrictEqual(deltas, ['已显示']);
			assert.strictEqual(agent.status, 'error');
			assert.strictEqual(agent.steps.some(step => step.isRetry), false);
			assert.strictEqual(agent.steps.filter(step => step.type === 'error').length, 1);
			assert.strictEqual(agent.memory.turns.length, 0);
		}));

	test('allows retry after reasoning alone and ignores stale text from the failed request', () =>
		withStream(2, async ({ request, run, deltas }) => {
			const first = await request();
			first.callbacks.onReasoning?.('private reasoning');
			first.callbacks.onError(new Error('ECONNRESET'));
			const second = await request(1);
			first.callbacks.onToken('stale text');
			second.callbacks.onToken('complete');
			second.callbacks.onDone('end_turn');
			await run;
			assert.deepStrictEqual(deltas, ['complete']);
		}));

	test('stopping ignores callbacks during provider abort and after the run settles', () =>
		withStream(1, async ({ request, agent, run, deltas }) => {
			const { callbacks, signal } = await request();
			callbacks.onToken('before stop');
			signal.addEventListener('abort', () => callbacks.onToken('during abort'), { once: true });
			agent.stop();
			await run;
			assert.strictEqual(signal.aborted, true);
			callbacks.onToken('after stop');
			callbacks.onDone('end_turn');
			assert.deepStrictEqual(deltas, ['before stop']);
			assert.strictEqual(agent.status, 'stopped');
			assert.strictEqual(agent.memory.turns.length, 0);
		}));

	test('tool continuation streams each response in order and records the complete final step once', () =>
		withStream(2, async ({ request, agent, run, deltas }) => {
			const first = await request();
			first.callbacks.onToken('先核对');
			first.callbacks.onToken('任务。');
			first.callbacks.onToolUse('TaskList', {}, 'list');
			first.callbacks.onDone('tool_use');
			const second = await request(1);
			assert.ok(second.messages.some(message => message.role === 'tool' && Array.isArray(message.content)
				&& message.content.some(block => block.type === 'tool_result' && block.tool_use_id === 'list')));
			assert.deepStrictEqual(deltas, ['先核对', '任务。']);
			second.callbacks.onToken('核对');
			second.callbacks.onToken('完成。');
			assert.deepStrictEqual(deltas, ['先核对', '任务。', '核对', '完成。']);
			second.callbacks.onDone('end_turn');
			await run;
			assert.deepStrictEqual(deltas, ['先核对', '任务。', '核对', '完成。']);
			assert.deepStrictEqual(agent.steps.filter(step => step.type === 'thought').map(step => step.content),
				['Stream the response', '先核对任务。', '核对完成。']);
			assert.deepStrictEqual(agent.memory.turns.map(turn => turn.assistantMessage), ['核对完成。']);
		}));
});
