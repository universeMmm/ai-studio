/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AgentExternalTool, CommandApprovalRequest, IAIAgentService } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import type { AgentToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { createAgentDeps, createTestAgent, MockConfigurationService, MockFileService } from './helpers/testMocks.js';

const root = URI.file('/tmp/test-workspace');
const first = { id: 'first', name: 'write_file', input: { path: 'one.txt', content: 'first edit' } };
const second = { id: 'second', name: 'write_file', input: { path: 'two.txt', content: 'second edit' } };
const options = { sessionId: 'fixture-session', requestId: 'fixture-request', history: [] };

function fixture(...batches: (AgentToolCall[] | string)[]) {
	const files = new MockFileService();
	const configuration = new MockConfigurationService();
	configuration.setValue('ai.commandApproval', 'all');
	const deps = createAgentDeps({ fileService: files, configurationService: configuration });
	const turns: { messages: AIMessage[]; tools: string[] }[] = [];
	deps.aiModelService.streamChat = (messages, tools, _options, callbacks) => {
		const batch = batches[turns.length];
		turns.push({ messages: structuredClone(messages), tools: tools.map(tool => tool.name) });
		if (Array.isArray(batch)) {
			for (const call of batch) { callbacks.onToolUse(call.name, call.input, call.id); }
			callbacks.onDone('tool_use');
		} else {
			callbacks.onToken(batch ?? 'done');
			callbacks.onDone('end_turn');
		}
		return new AbortController();
	};
	const writes: string[] = [];
	const write = files.writeFile.bind(files);
	files.writeFile = async (uri, ...rest) => {
		const result = await write(uri, ...rest);
		for (const { input } of [first, second]) {
			if (uri.path === URI.joinPath(root, input.path).path) { writes.push(input.path); }
		}
		return result;
	};
	const agent = createTestAgent(deps);
	const changes: string[] = [];
	agent.onDidChangeExecution(() => changes.push(agent.execution?.state ?? 'ended'));
	function dispose() {
		if (agent.isRunning) { agent.stop(); }
		agent.dispose();
		files.dispose();
	}
	return { agent, files, turns, changes, writes, dispose };
}

function pauseAfterFirstWrite(agent: IAIAgentService) {
	return Event.once(Event.filter(agent.onDidAddStep, step => step.type === 'tool_result' && step.toolCallId === first.id && step.outcome === 'success'))(
		() => agent.pause(agent.execution!.id)
	);
}

// A prematurely completed run should fail the assertion instead of hanging until
// the test timeout. No timer or sleep controls dispatch in these tests.
async function beforeEnd<T>(event: Promise<T>, run: Promise<void>): Promise<T> {
	const result = await Promise.race([event.then(value => ({ value })), run.then(() => undefined)]);
	assert.ok(result, 'Run ended before the expected execution boundary');
	return result.value;
}

async function paused(agent: IAIAgentService, run: Promise<void>) {
	if (agent.execution?.state !== 'paused') {
		await beforeEnd(Event.toPromise(Event.filter(agent.onDidChangeExecution, () => agent.execution?.state === 'paused')), run);
	}
	const state = agent.execution;
	assert.equal(state?.state, 'paused');
	assert.equal(state.sessionId, options.sessionId);
	assert.equal(state.requestId, options.requestId);
	assert.equal(state.readOnly, false);
	return state.id;
}

function results(messages: AIMessage[]) {
	const content = messages.findLast(message => message.role === 'tool')?.content;
	assert.ok(Array.isArray(content));
	return content.filter(block => block.type === 'tool_result');
}

suite('Agent execution controls', () => {
	test('isolated comparisons and chat lease the same task slot without replacing chat state', async () => {
		const { agent, turns, dispose } = fixture('finished');
		try {
			const busy: boolean[] = [];
			agent.onDidChangeExecution(() => busy.push(agent.isBusy));
			const idle = agent.taskRevision;
			const firstLease = agent.tryAcquireTaskSlot();
			assert.notEqual(agent.taskRevision, idle);
			const firstRevision = agent.taskRevision;
			assert.ok(firstLease);
			assert.ok(agent.isBusy);
			assert.equal(agent.isRunning, false);
			assert.equal(agent.tryAcquireTaskSlot(), undefined);
			await agent.run('blocked', options);
			assert.equal(agent.execution, undefined);
			assert.equal(agent.sessionId, undefined);
			assert.equal(turns.length, 0);
			assert.equal(agent.taskRevision, firstRevision);
			firstLease();
			const secondLease = agent.tryAcquireTaskSlot();
			assert.notEqual(agent.taskRevision, firstRevision);
			assert.ok(secondLease);
			firstLease();
			assert.ok(agent.isBusy);
			secondLease();
			assert.deepEqual(busy, [true, false, true, false]);
			const beforeChat = agent.taskRevision;
			const chat = agent.run('allowed', options);
			assert.notEqual(agent.taskRevision, beforeChat);
			assert.ok(agent.isRunning);
			assert.equal(agent.tryAcquireTaskSlot(), undefined);
			await chat;
			assert.equal(turns.length, 1);
			assert.equal(agent.isBusy, false);
			const checks = agent.lastChecks;
			const last = agent.tryAcquireTaskSlot();
			assert.ok(last);
			assert.equal(agent.lastChecks, checks);
			last();
		} finally { dispose(); }
	});

	test('read-only resume reconciles queued calls before the supplement and restricts subsequent model turns', async () => {
		const externalCall = { id: 'external', name: 'mcp_fixture', input: {} };
		const { agent, turns, files, writes, changes, dispose } = fixture([first, second, externalCall], [
			{ ...second, id: 'again' }, { ...externalCall, id: 'again-external' },
		]);
		let invocations = 0;
		const external: AgentExternalTool = {
			definition: { name: externalCall.name, description: 'fixture', input_schema: { type: 'object', properties: {}, required: [] } },
			invoke: async () => { invocations++; return { text: 'fixture', outcome: 'success' }; },
		};
		const listener = pauseAfterFirstWrite(agent);
		const text = '只读继续，核对第一份结果。';
		try {
			const run = agent.run('apply both edits', { ...options, externalTools: [external] });
			const id = await paused(agent, run);
			assert.deepEqual(writes, ['one.txt']);
			assert.equal(turns.length, 1);
			assert.equal(agent.resume('stale-id', { text: 'unrelated' }), false);
			assert.equal(agent.resume(id, { text, readOnly: true }), true);
			assert.equal(agent.resume(id, { text: 'duplicate' }), false);
			await run;
			assert.equal(agent.status, 'stopped');
			assert.equal(agent.execution, undefined);
			assert.ok(changes.includes('pausing') && changes.includes('paused'));
			assert.equal(turns.length, 3);
			const messages = turns[1].messages;
			assert.deepEqual(messages.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
			const blocks = results(messages);
			assert.deepEqual(blocks.map(block => [block.tool_use_id, block.is_error]), [['first', false], ['second', true], ['external', true]]);
			for (const block of blocks.slice(1)) { assert.match(String(block.content), /^\[denied\]/); }
			assert.ok(JSON.stringify(messages.at(-1)?.content).includes(text));
			assert.ok(!JSON.stringify(messages.slice(0, -1)).includes(text));
			assert.doesNotMatch(JSON.stringify(messages), /unrelated|duplicate/);
			for (const name of ['write_file', 'edit_file', 'run_command', 'Agent', 'SendMessage', 'web_search', 'web_fetch', externalCall.name]) {
				assert.ok(turns[0].tools.includes(name), name);
				for (const turn of turns.slice(1)) { assert.ok(!turn.tools.includes(name), name); }
			}
			assert.ok(turns[1].tools.includes('read_file'));
			assert.deepEqual(results(turns[2].messages).map(block => [block.tool_use_id, block.is_error]), [['again', true], ['again-external', true]]);
			assert.deepEqual(agent.steps.filter(step => step.type === 'tool_result').map(step => [step.toolCallId, step.outcome]), [
				['first', 'success'], ['second', 'denied'], ['external', 'denied'], ['again', 'denied'], ['again-external', 'denied'],
			]);
			assert.deepEqual(writes, ['one.txt']);
			assert.equal((await files.readFile(URI.joinPath(root, first.input.path))).value.toString(), first.input.content);
			assert.equal(await files.exists(URI.joinPath(root, second.input.path)), false);
			assert.equal(invocations, 0);
		} finally { listener.dispose(); dispose(); }
	});

	for (const [text, readOnly] of [['只读', true], ['先检查说明文档中的“只读”示例。', false]] as const) {
		test(readOnly ? 'the exact 只读 supplement alone restricts later requests' : 'a new instruction invalidates queued reads and writes without disabling future edits', async () => {
			const read = { id: 'pending-read', name: 'read_file', input: { path: first.input.path } };
			const { agent, turns, writes, dispose } = fixture([first, read, second]);
			const listener = pauseAfterFirstWrite(agent);
			try {
				const run = agent.run('apply both edits', options);
				const id = await paused(agent, run);
				assert.equal(agent.resume(id, { text }), true);
				await run;
				assert.equal(turns.length, 2);
				assert.deepEqual(writes, ['one.txt']);
				const { messages, tools } = turns[1];
				assert.deepEqual(results(messages).map(block => [block.tool_use_id, block.is_error]), [['first', false], [read.id, true], ['second', true]]);
				assert.equal(messages.at(-1)?.role, 'user');
				assert.ok(JSON.stringify(messages.at(-1)?.content).includes(text));
				assert.ok(tools.includes('read_file'));
				assert.equal(tools.includes('write_file'), !readOnly);
			} finally { listener.dispose(); dispose(); }
		});
	}

	test('a pause during a text-only reply retains that reply before applying the supplement', async () => {
		const { agent, turns, dispose } = fixture('first visible reply', 'updated reply');
		const text = '请再附上核对步骤。';
		const visible: string[] = [];
		try {
			const run = agent.run('explain', { ...options, onTextDelta: delta => {
				visible.push(delta);
				if (visible.length === 1) { agent.pause(agent.execution!.id); }
			} });
			const id = await paused(agent, run);
			assert.deepEqual(visible, ['first visible reply']);
			assert.equal(agent.resume(id, { text }), true);
			await run;
			assert.deepEqual(visible, ['first visible reply', 'updated reply']);
			assert.equal(turns.length, 2);
			const messages = turns[1].messages;
			assert.deepEqual(messages.slice(-2).map(message => message.role), ['assistant', 'user']);
			assert.match(JSON.stringify(messages.at(-2)?.content), /first visible reply/);
			assert.ok(JSON.stringify(messages.at(-1)?.content).includes(text));
			assert.ok(!messages.some(message => message.role === 'tool'));
		} finally { dispose(); }
	});

	test('ordinary resume runs only the remaining write and never replays the completed tool', async () => {
		const { agent, turns, writes, dispose } = fixture([first, second]);
		const listener = pauseAfterFirstWrite(agent);
		try {
			const run = agent.run('apply both edits', options);
			const id = await paused(agent, run);
			assert.deepEqual(writes, ['one.txt']);
			assert.equal(agent.resume(id), true);
			assert.equal(agent.resume(id), false);
			await run;
			assert.equal(turns.length, 2);
			assert.deepEqual(writes, ['one.txt', 'two.txt']);
			assert.deepEqual(agent.steps.filter(step => step.type === 'tool_use').map(step => step.toolCallId), ['first', 'second']);
			assert.deepEqual(results(turns[1].messages).map(block => [block.tool_use_id, block.is_error]), [['first', false], ['second', false]]);
			assert.equal(turns[1].messages.at(-1)?.role, 'tool');
		} finally { listener.dispose(); dispose(); }
	});

	test('stopping while paused preserves the first write and stale controls cannot affect a later run', async () => {
		const { agent, turns, writes, changes, dispose } = fixture([first, second]);
		const listener = pauseAfterFirstWrite(agent);
		try {
			const run = agent.run('apply both edits', options);
			const id = await paused(agent, run);
			agent.stop();
			assert.equal(agent.resume(id), false);
			await run;
			assert.equal(changes.at(-1), 'ended');
			assert.ok(changes.includes('stopping'));
			assert.equal(turns.length, 1);
			assert.deepEqual(writes, ['one.txt']);
			const next = agent.run('new request', { ...options, requestId: 'later' });
			assert.ok(agent.execution && agent.execution.id !== id);
			assert.equal(agent.pause(id), false);
			assert.equal(agent.resume(id, { readOnly: true }), false);
			await next;
			assert.equal(turns.length, 2);
			assert.ok(turns[1].tools.includes('write_file'));
			assert.deepEqual(writes, ['one.txt']);
		} finally { listener.dispose(); dispose(); }
	});

	test('stop wins over an immediately preceding resume before queued work can start', async () => {
		const { agent, turns, writes, dispose } = fixture([first, second]);
		const listener = pauseAfterFirstWrite(agent);
		try {
			const run = agent.run('apply both edits', options);
			const id = await paused(agent, run);
			assert.equal(agent.resume(id), true);
			agent.stop();
			await run;
			assert.equal(turns.length, 1);
			assert.deepEqual(writes, ['one.txt']);
			assert.ok(!agent.steps.some(step => step.toolCallId === second.id));
		} finally { listener.dispose(); dispose(); }
	});

	test('stop stays pending until a dispatched external tool acknowledges cancellation', async () => {
		const name = 'mcp_controlled';
		const { agent, turns, writes, dispose } = fixture([{ name, id: 'pending', input: {} }, second]);
		const started = new DeferredPromise<AbortSignal>();
		const interrupted = new DeferredPromise<void>();
		const release = new DeferredPromise<void>();
		const external: AgentExternalTool = {
			definition: { name, description: 'controlled fixture', input_schema: { type: 'object', properties: {}, required: [] } },
			invoke: async (_call, signal) => {
				signal.addEventListener('abort', () => void interrupted.complete(), { once: true });
				await started.complete(signal);
				await release.p;
				return { text: 'cancelled', outcome: 'cancelled' };
			},
		};
		try {
			const run = agent.run('start controlled tool', { ...options, externalTools: [external] });
			const signal = await beforeEnd(started.p, run);
			const id = agent.execution!.id;
			agent.stop();
			assert.equal(signal.aborted, true);
			await beforeEnd(interrupted.p, run);
			assert.equal(agent.execution?.state, 'stopping');
			assert.equal(agent.isRunning, true);
			assert.equal(agent.resume(id), false);
			assert.ok(!agent.steps.some(step => step.type === 'tool_result'));
			await release.complete();
			await run;
			assert.equal(agent.isRunning, false);
			assert.equal(agent.execution, undefined);
			assert.equal(turns.length, 1);
			assert.deepEqual(writes, []);
			assert.deepEqual(agent.steps.filter(step => step.type === 'tool_result').map(step => [step.toolCallId, step.outcome]), [['pending', 'cancelled']]);
		} finally {
			if (!release.isSettled) { await release.complete(); }
			dispose();
		}
	});

	test('a superseded plan approval cannot unlock implementation after the user changes the request', async () => {
		const { agent, turns, writes, dispose } = fixture(
			[{ name: 'EnterPlanMode', id: 'plan', input: {} }],
			[{ name: 'ExitPlanMode', id: 'approval', input: { content: 'old plan' } }],
			[{ name: 'ExitPlanMode', id: 'revised', input: { content: 'revised plan' } }],
		);
		const text = '请调整计划，先审查项目结构。';
		try {
			const pending = Event.toPromise(agent.onDidEnterPlanMode);
			const run = agent.run('plan a change', options);
			const approval = await beforeEnd(pending, run);
			const id = agent.execution!.id;
			assert.equal(agent.pause(id), true);
			agent.approvePlan(true, approval.requestId);
			assert.equal(await paused(agent, run), id);
			const revised = Event.toPromise(agent.onDidEnterPlanMode);
			assert.equal(agent.resume(id, { text }), true);
			const next = await beforeEnd(revised, run);
			assert.notEqual(next.requestId, approval.requestId);
			agent.approvePlan(true, approval.requestId);
			agent.approvePlan(false, next.requestId);
			await run;
			assert.equal(turns.length, 3);
			assert.ok(!turns[2].tools.includes('write_file'));
			assert.ok(JSON.stringify(turns[2].messages.at(-1)?.content).includes(text));
			assert.doesNotMatch(JSON.stringify(turns[2].messages), /approved your implementation plan/);
			assert.deepEqual(writes, []);
		} finally { dispose(); }
	});

	test('pausing waits for every in-flight read and starts no queued write', async () => {
		const names = ['a.txt', 'b.txt'];
		const reads = names.map(path => ({ id: path, name: 'read_file', input: { path } }));
		const { agent, files, writes, turns, dispose } = fixture([...reads, second]);
		const started = names.map(() => new DeferredPromise<void>());
		const release = names.map(() => new DeferredPromise<void>());
		for (const name of names) { await files.writeFile(URI.joinPath(root, name), VSBuffer.fromString('fixture')); }
		const read = files.readFile.bind(files);
		files.readFile = async (uri, ...rest) => {
			const index = names.findIndex(name => URI.joinPath(root, name).path === uri.path);
			if (index >= 0) {
				await started[index].complete();
				await release[index].p;
			}
			return read(uri, ...rest);
		};
		try {
			const run = agent.run('read then write', options);
			await beforeEnd(Promise.all(started.map(item => item.p)), run);
			const id = agent.execution!.id;
			assert.equal(agent.pause(id), true);
			assert.equal(agent.execution?.state, 'pausing');
			assert.equal(agent.resume(id), false);
			const firstDone = Event.toPromise(Event.filter(agent.onDidAddStep, step => step.type === 'tool_result' && step.toolCallId === names[0]));
			await release[0].complete();
			await beforeEnd(firstDone, run);
			assert.equal(agent.execution?.state, 'pausing');
			await release[1].complete();
			assert.equal(await paused(agent, run), id);
			assert.deepEqual(writes, []);
			assert.equal(turns.length, 1);
			assert.equal(agent.resume(id), true);
			await run;
			assert.deepEqual(writes, ['two.txt']);
			assert.deepEqual(results(turns[1].messages).map(block => block.tool_use_id), [...names, 'second']);
		} finally {
			for (const gate of release) { if (!gate.isSettled) { await gate.complete(); } }
			dispose();
		}
	});

	test('pausing invalidates a pending command approval and ignores a late approval', async () => {
		const command = { id: 'command', name: 'run_command', input: { command: 'npm test' } };
		const { agent, turns, dispose } = fixture([command]);
		const requests: CommandApprovalRequest[] = [];
		const original = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		const invoked: string[] = [];
		Object.defineProperty(globalThis, 'vscode', {
			configurable: true, value: { ipcRenderer: { invoke: async (channel: string) => { invoked.push(channel); throw new Error('Unexpected command transport'); } } }
		});
		const listener = agent.onDidRequestCommandApproval(request => {
			requests.push(request);
			if (requests.length > 1) { agent.respondToCommandApproval(request.requestId, false); }
		});
		try {
			const pending = Event.toPromise(agent.onDidRequestCommandApproval);
			const run = agent.run('test the change', options);
			const approval = await beforeEnd(pending, run);
			assert.equal(agent.status, 'waiting_for_approval');
			const id = agent.execution!.id;
			assert.equal(agent.pause(id), true);
			agent.respondToCommandApproval(approval.requestId, true);
			assert.equal(await paused(agent, run), id);
			agent.respondToCommandApproval(approval.requestId, true);
			assert.equal(agent.resume(id, { readOnly: true }), true);
			await run;
			assert.equal(requests.length, 1);
			assert.deepEqual(invoked, []);
			assert.equal(turns.length, 2);
			assert.deepEqual(results(turns[1].messages).map(block => [block.tool_use_id, block.is_error]), [['command', true]]);
			assert.equal(agent.steps.find(step => step.type === 'tool_result' && step.toolCallId === command.id)?.outcome, 'denied');
		} finally {
			listener.dispose();
			dispose();
			if (original) { Object.defineProperty(globalThis, 'vscode', original); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});
});
