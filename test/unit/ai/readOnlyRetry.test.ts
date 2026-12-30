/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AgentExternalTool, IAIAgentService } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { MemoryStore } from '../../../src/vs/platform/ai/common/memoryStore.js';
import type { AgentToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { createAgentDeps, createTestAgent, MockDiffStore, MockFileService, type AgentTestDeps } from './helpers/testMocks.js';

const root = URI.file('/tmp/test-workspace');
const read = { id: 'read', name: 'read_file', input: { path: 'source.ts' } };
const write = { id: 'write', name: 'write_file', input: { path: 'new.ts', content: 'created' } };
const source = URI.joinPath(root, read.input.path);
const target = URI.joinPath(root, write.input.path);
const retry = { sessionId: 'chat', requestId: 'retry', readOnly: true, history: [] };
const forbidden: AgentToolCall[] = [
	write,
	{ id: 'edit', name: 'edit_file', input: { path: read.input.path, old_string: 'original', new_string: 'changed' } },
	{ id: 'command', name: 'run_command', input: { command: 'pwd' } },
	{ id: 'delegate', name: 'Agent', input: { description: 'delegate', prompt: 'check source' } },
	{ id: 'fetch', name: 'web_fetch', input: { url: 'https://example.invalid/', prompt: 'check' } },
	{ id: 'search', name: 'web_search', input: { query: 'check' } },
	{ id: 'task', name: 'TaskCreate', input: { subject: 'extra', description: 'extra' } },
	{ id: 'external', name: 'mcp_lookup', input: {} },
	{ id: 'unknown', name: 'unknown_tool', input: {} },
];

suite('Read-only retry', () => {
	let files: MockFileService;
	let store: MockDiffStore;
	let deps: AgentTestDeps;
	let agent: ReturnType<typeof createTestAgent>;
	let requests: { tools: string[]; messages: AIMessage[]; execution: IAIAgentService['execution'] }[];
	let replies: (AgentToolCall[] | string)[];

	setup(async () => {
		files = new MockFileService();
		store = new MockDiffStore(files);
		await files.createFolder(root);
		await files.writeFile(source, VSBuffer.fromString('original'));
		await store.initialize(root.fsPath);
		deps = createAgentDeps({ fileService: files, diffStore: store });
		requests = [];
		replies = [];
		deps.contextService.buildContext = async ({ memory, instruction }) => [...memory.toMessages(), { role: 'user', content: instruction }];
		deps.aiModelService.streamChat = (messages, tools, _options, callbacks) => {
			requests.push({ tools: tools.map(tool => tool.name), messages: structuredClone(messages), execution: agent.execution });
			const reply = replies.shift() ?? 'done';
			if (Array.isArray(reply)) {
				for (const call of reply) { callbacks.onToolUse(call.name, call.input, call.id); }
				callbacks.onDone('tool_use');
			} else {
				callbacks.onReasoning?.('reasoning for ' + reply);
				callbacks.onToken(reply);
				callbacks.onDone('end_turn');
			}
			return new AbortController();
		};
		agent = createTestAgent(deps);
	});

	teardown(async () => {
		if (agent.isRunning) { agent.stop(); }
		agent.dispose();
		await store.whenSaved();
		store.dispose();
		files.dispose();
	});

	test('the first request and every continuation omit unsafe tools and reject unsolicited calls', async () => {
		let invoked = 0;
		const external: AgentExternalTool = {
			definition: { name: 'mcp_lookup', description: 'Read only', input_schema: { type: 'object', properties: {}, required: [] } },
			invoke: async () => { invoked++; return { outcome: 'success', text: 'unexpected' }; },
		};
		replies.push([read, ...forbidden]);
		await agent.run('inspect source', { ...retry, externalTools: [external] });
		assert.equal(agent.status, 'stopped');
		assert.equal(requests.length, 2);
		for (const { tools, execution } of requests) {
			assert.equal(execution?.readOnly, true);
			assert.equal(execution?.requestId, retry.requestId);
			assert.ok(tools.includes(read.name));
			for (const call of forbidden) { assert.ok(!tools.includes(call.name), call.name); }
		}
		const blocks = requests[1].messages.find(message => message.role === 'tool')?.content;
		assert.ok(Array.isArray(blocks));
		assert.deepEqual(blocks.map(block => block.tool_use_id), [read.id, ...forbidden.map(call => call.id)]);
		assert.match(String(blocks[0].content), /original/);
		for (const block of blocks.slice(1)) {
			assert.equal(block.is_error, true);
			assert.match(String(block.content), /^\[denied\]/);
		}
		assert.deepEqual(agent.steps.filter(step => step.type === 'tool_result').map(step => step.outcome), ['success', ...forbidden.map(() => 'denied')]);
		assert.equal(invoked, 0);
		assert.equal(agent.tasks.length, 0);
		assert.equal((await files.readFile(source)).value.toString(), 'original');
		assert.equal(await files.exists(target), false);
	});

	test('the executor independently enforces read-only before dispatch even without model tool filtering', async () => {
		const control = new AgentExecution(retry.sessionId, retry.requestId, () => {}, true);
		const executor = new ToolExecutor(files, deps.logService, store, deps.indexService, deps.markerService,
			deps.workspaceContextService, deps.configurationService, new AbortController().signal,
			undefined, undefined, undefined, undefined, undefined, undefined, undefined, { control }, deps.fileEdits);
		const result = await executor.executeCall(read.name, read.input);
		assert.equal(result.outcome, 'success');
		assert.match(result.text, /original/);
		for (const call of forbidden) {
			assert.equal((await executor.executeCall(call.name, call.input)).outcome, 'denied', call.name);
		}
		assert.equal((await files.readFile(source)).value.toString(), 'original');
		assert.equal(await files.exists(target), false);
	});

	test('resume cannot relax a retry, while a separate normal request in the same chat can write', async () => {
		replies.push([read, write], 'review done', [write], 'written');
		const listener = Event.once(Event.filter(agent.onDidAddStep, step => step.type === 'tool_result' && step.toolCallId === read.id))(
			() => agent.pause(agent.execution!.id)
		);
		try {
			const paused = Event.toPromise(Event.filter(agent.onDidChangeExecution, () => agent.execution?.state === 'paused'));
			const run = agent.run('retry', retry);
			await Promise.race([paused, run]);
			const snapshot = agent.execution;
			assert.equal(snapshot?.state, 'paused');
			assert.equal(snapshot.readOnly, true);
			assert.equal(agent.resume(snapshot.id, { readOnly: false }), true);
			await run;
			assert.equal(requests[1].execution?.readOnly, true);
			assert.ok(!requests[1].tools.includes(write.name));
			assert.equal(agent.steps.find(step => step.type === 'tool_result' && step.toolCallId === write.id)?.outcome, 'denied');
			assert.equal(await files.exists(target), false);
			await agent.run('create new file', { sessionId: retry.sessionId, requestId: 'new', history: [] });
			assert.notEqual(requests[2].execution?.id, snapshot.id);
			assert.equal(requests[2].execution?.readOnly, false);
			assert.ok(requests[2].tools.includes(write.name));
			assert.equal((await files.readFile(target)).value.toString(), write.input.content);
		} finally { listener.dispose(); }
	});

	for (const sessionId of [retry.sessionId, undefined]) {
		test('empty history excludes prior text and reasoning but preserves the ' + (sessionId ? 'same-chat' : 'workspace') + ' archive', async () => {
			replies.push('archived answer', 'retry answer');
			await agent.run('archived instruction', { sessionId, requestId: 'original' });
			const archive = new MemoryStore(root.fsPath, files, deps.logService);
			const previous = sessionId ? await archive.loadLatestForChat(sessionId) : await archive.loadLastSession();
			assert.equal(previous?.turns[0].reasoningContent, 'reasoning for archived answer');
			await agent.run('revised prompt', { ...retry, sessionId });
			assert.equal(requests.length, 2);
			assert.match(JSON.stringify(requests[1].messages), /revised prompt/);
			assert.doesNotMatch(JSON.stringify(requests[1].messages), /archived/);
			assert.deepEqual(agent.memory.turns.map(turn => turn.requestId), [retry.requestId]);
			assert.deepEqual(await archive.loadSession(previous.sessionId), previous);
		});
	}
});
