/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import type { AIMessage, SubAgentConfig } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { createAgentDeps, createTestAgent, MockFileService } from './helpers/testMocks.js';

const session = 'parent-session';
const turn = 'parent-turn';
const marker = 'PRIVATE_DELEGATE_FIXTURE_';

function history(recorder: InputRecorder) {
	const raw = JSON.stringify(recorder.data);
	assert.ok(!raw.includes(marker));
	const result = readInputRecord(JSON.parse(raw), session, turn);
	assert.ok(result);
	return result;
}

function trace(recorder: Pick<InputRecorder, 'observe'>, messages: AIMessage[]) {
	const options = { maxTokens: 1000, maxContextTokens: 16_000 };
	const wire = JSON.stringify({ messages: withSystemPrompt(messages) });
	const model = new ModelRequestTrace('openai', recorder.observe('chat', { messages, tools: [], options }));
	return {
		submit: () => model.submitted(wire),
		finish: (status = 200) => model.response(status),
		retry: () => { model.retry(); model.submitted(wire); },
	};
}

function textResponse(content: string): Response {
	return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\n');
}

function toolResponse(id: string, name: string, args: object): Response {
	const call = { id, function: { name, arguments: JSON.stringify(args) } };
	return new Response('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] }) + '\n\n');
}

suite('Delegated model input records', () => {
	test('the real agent tool routes a child request to the same turn without attributing its prompt to parent sources', async () => {
		const deps = createAgentDeps();
		const endpoint = 'http://127.0.0.1:8912/v1';
		const provider = new CustomProvider(endpoint, { provider: 'openai', endpoint }, 'fixture', deps.logService);
		deps.aiModelService.streamChat = provider.streamChat.bind(provider);
		deps.contextService.buildContext = async input => {
			const user: AIMessage = { role: 'user', content: input.instruction };
			input.inputRecorder?.bindInstruction(user);
			return [user];
		};
		const recorder = new InputRecorder(session, turn);
		recorder.source({ kind: 'instruction', treatment: 'included' });
		const original = globalThis.fetch;
		const payloads: string[] = [];
		globalThis.fetch = async (_url, init) => {
			payloads.push(String(init?.body));
			switch (payloads.length) {
				case 1: return toolResponse('one', 'Agent', { name: marker + 'name', prompt: marker + 'prompt', description: marker + 'description' });
				case 2: return textResponse(marker + 'answer');
				default: return textResponse('final answer');
			}
		};
		const agent = createTestAgent(deps);
		const visible: string[] = [];
		try {
			await agent.run('task', { sessionId: session, requestId: turn, requestInstruction: marker + 'input',
				inputRecorder: recorder, onTextDelta: text => visible.push(text) });
			assert.deepEqual(visible, ['final answer']);
			assert.ok(payloads[0].includes(marker + 'input'));
			assert.ok(payloads[1].includes(marker + 'prompt') && !payloads[1].includes(marker + 'input'));
			assert.ok(payloads[2].includes(marker + 'answer'));
			const { attempts } = history(recorder);
			assert.deepEqual(attempts.map(a => [a.sequence, a.delegate, a.purpose, a.scope?.sources, a.toolResults]), [
				[1, undefined, 'chat', ['included'], 0],
				[2, 1, 'chat', ['unknown'], 0],
				[3, undefined, 'chat', ['included'], 1],
			]);
			assert.ok(attempts.every(a => a.budget && a.stage === 'response' && a.status === 200));
		} finally {
			globalThis.fetch = original;
			agent.dispose();
			provider.dispose();
		}
	});

	test('parallel children keep independent tool and summary coverage in transport order', async () => {
		const files = new MockFileService();
		files.setFile('/tmp/test-workspace/large.txt', 'log line\n'.repeat(600));
		files.setFile('/tmp/test-workspace/small.txt', 'small');
		const deps = createAgentDeps({ fileService: files });
		await deps.configurationService.updateValue('ai.modelContextTokens', 16_000);
		const manager = new SubAgentManager(deps.aiModelService, deps.logService, files, deps.workspaceContextService,
			deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService);
		const endpoint = 'http://127.0.0.1:8912/v1';
		const provider = new CustomProvider(endpoint, { provider: 'openai', endpoint }, 'fixture', deps.logService);
		const recorder = new InputRecorder(session, turn);
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.source({ kind: 'image', treatment: 'omitted' });
		recorder.bindHistory([{ role: 'user', content: marker + 'previous' }]);
		const config = (key: string): SubAgentConfig => ({
			name: marker + 'name-' + key, prompt: marker + key, description: marker + 'description-' + key,
			subagent_type: 'Explore', run_in_background: false, mode: 'default'
		});
		// Delegate 2 submits first, then waits for delegate 1 to start compacting.
		const submitted = new DeferredPromise<void>();
		const delayed = new DeferredPromise<Response>();
		deps.aiModelService.streamChat = (messages, tools, options, callbacks) => {
			if (messages[1]?.content === marker + 'A' && !submitted.isSettled) {
				void submitted.p.then(() => provider.streamChat(messages, tools, options, callbacks));
				return new AbortController();
			}
			return provider.streamChat(messages, tools, options, callbacks);
		};
		const original = globalThis.fetch;
		let large = 0, small = 0;
		globalThis.fetch = async (_url, init) => {
			const body = JSON.parse(String(init?.body));
			if (!body.tools?.length) {
				if (!delayed.isSettled) { await delayed.complete(toolResponse('small', 'read_file', { path: 'small.txt' })); }
				return textResponse('summarized');
			}
			if (body.messages.some((m: AIMessage) => m.content === marker + 'B')) {
				if (++small === 1) { await submitted.complete(); return delayed.p; }
				return textResponse('finished small task');
			}
			if (++large <= 5) { return toolResponse('large-' + large, 'read_file', { path: 'large.txt' }); }
			if (!delayed.isSettled) { await delayed.complete(textResponse('no summary requested')); }
			return textResponse('finished large task');
		};
		try {
			const results = await manager.execute([config('A'), config('B')], { inputRecorder: recorder });
			assert.deepEqual(results.map(result => [result.status, result.toolCalls]), [['completed', 5], ['completed', 1]]);
			const { attempts } = history(recorder);
			assert.equal(attempts[0].delegate, 2);
			assert.deepEqual(attempts.map(a => a.sequence), attempts.map((_, i) => i + 1));
			for (const attempt of attempts) {
				assert.ok(attempt.budget && attempt.scope && attempt.stage === 'response');
				assert.deepEqual(attempt.scope.sources, ['unknown', 'unknown', 'unknown']);
				assert.deepEqual(attempt.scope.history, { original: 0, summary: 0, omitted: 0 });
			}
			const a = attempts.filter(attempt => attempt.delegate === 1);
			const b = attempts.filter(attempt => attempt.delegate === 2);
			assert.ok(a.some(attempt => attempt.purpose === 'summary' && attempt.scope!.toolResults.original > 0 && attempt.toolResults === 0));
			assert.ok(a.some(attempt => attempt.purpose === 'chat' && attempt.compaction && attempt.scope!.toolResults.summary > 0));
			const total = a.at(-1)!.scope!.toolResults;
			assert.equal(total.original + total.summary, 5);
			assert.deepEqual(b.map(attempt => [attempt.purpose, attempt.scope!.toolResults, attempt.compaction]), [
				['chat', { original: 0, summary: 0, omitted: 0 }, undefined],
				['chat', { original: 1, summary: 0, omitted: 0 }, undefined],
			]);
		} finally {
			globalThis.fetch = original;
			provider.dispose();
			files.dispose();
		}
	});

	test('resuming pads older scopes once, including retries, in-flight observations and delegate requests', () => {
		let published = 0;
		const recorder = new InputRecorder(session, turn, () => { published++; });
		const root = URI.file('/project');
		const user: AIMessage = { role: 'user', content: marker + 'question' };
		recorder.source({ kind: 'instruction', treatment: 'included' }, user);
		recorder.document({ kind: 'editor', treatment: 'path' }, URI.joinPath(root, 'app.ts'), root,
			{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, user);
		const child = trace(recorder.createDelegate(), [user]);
		child.submit();
		assert.equal(published, 0);
		const main = trace(recorder, [user]);
		main.submit();
		main.finish(422);
		main.retry();
		main.finish();
		assert.equal(published, 1);
		const pending = trace(recorder, [user]);
		const supplement: AIMessage = { role: 'user', content: marker + 'supplement' };
		recorder.source({ kind: 'instruction', treatment: 'included' }, supplement);
		pending.submit();
		child.finish();
		trace(recorder, [user, supplement]).submit();
		const saved = history(recorder);
		assert.deepEqual(saved.attempts.map(a => a.scope?.sources), [
			['unknown', 'unknown', 'unknown'],
			['included', 'path', 'omitted'], ['included', 'path', 'omitted'], ['included', 'path', 'omitted'],
			['included', 'path', 'included'],
		]);
		for (const delegate of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
			assert.equal(readInputRecord({ ...saved, attempts: [{ ...saved.attempts[0], delegate }] }, session, turn), undefined);
		}
		assert.equal(readInputRecord({ ...saved, attempts: [{ ...saved.attempts[1], delegate: 1 }] }, session, turn), undefined);
	});

	test('a child stop leaves siblings live; a turn stop freezes all outstanding submissions and preserves responses', () => {
		const recorder = new InputRecorder(session, turn);
		const messages: AIMessage[] = [{ role: 'user', content: marker }];
		const child = recorder.createDelegate();
		const first = trace(child, messages);
		const second = trace(recorder.createDelegate(), messages);
		const third = trace(recorder.createDelegate(), messages);
		const main = trace(recorder, messages);
		first.submit();
		second.submit();
		third.submit();
		child.cancel();
		first.finish();
		second.finish(401);
		main.submit();
		assert.equal(recorder.data.cancelled, undefined);
		recorder.cancel();
		third.finish();
		main.finish();
		second.retry();
		const saved = history(recorder);
		assert.equal(saved.cancelled, true);
		assert.deepEqual(saved.attempts.map(a => [a.delegate, a.stage, a.cancelled, a.status]), [
			[1, 'submitted', true, undefined], [2, 'response', undefined, 401],
			[3, 'submitted', true, undefined], [undefined, 'submitted', true, undefined],
		]);
	});

	test('parallel members can each have a child 1 without sharing identities during cancellation and retry', () => {
		const recorder = new InputRecorder(session, turn);
		const input: AIMessage[] = [{ role: 'user', content: marker + 'private goal' }];
		recorder.source({ kind: 'instruction', treatment: 'included' });
		const a = recorder.createDelegate(1);
		const b = recorder.createDelegate(2);
		const a1 = recorder.createDelegate(1, 1);
		const b1 = recorder.createDelegate(2, 1);
		const child = trace(a1, input);
		const other = trace(b1, input);
		for (const member of [b, a]) {
			const request = trace(member, input);
			request.submit();
			request.finish();
		}
		other.submit();
		child.submit();
		child.finish(429);
		child.retry();
		b1.cancel();
		child.finish();
		const saved = history(recorder);
		assert.deepEqual(saved.attempts.map(item => [item.delegate, item.memberTask, item.memberChild, item.status, !!item.cancelled]), [
			[2, 2, undefined, 200, false], [1, 1, undefined, 200, false],
			[4, 2, 1, undefined, true], [3, 1, 1, 429, false], [3, 1, 1, 200, false],
		]);
		assert.ok(saved.attempts.every(item => item.scope?.sources[0] === 'unknown'));
		const changed = (i: number, replace: object) => readInputRecord({
			...saved, attempts: saved.attempts.map((item, j) => i === j ? { ...item, ...replace } : item),
		}, session, turn);
		for (const bad of [0, -1, 0.5, '2', null, { toString: null }, Number.MAX_SAFE_INTEGER + 1]) {
			assert.equal(changed(1, { memberTask: bad }), undefined);
			assert.equal(changed(2, { memberChild: bad }), undefined);
		}
		for (const invalid of [{ delegate: undefined }, { memberTask: undefined }, { provider: 'anthropic' },
			{ memberTask: 1 }, { memberTask: 8 }, { delegate: 2 }, { memberChild: undefined }]) {
			assert.equal(changed(2, invalid), undefined);
		}
		assert.equal(changed(4, { memberChild: 2 }), undefined);
		assert.equal(changed(4, { delegate: 5 }), undefined);
		assert.equal(changed(4, { memberChild: undefined, memberTask: undefined }), undefined);
	});

	for (const provider of ['openai', 'anthropic'] as const) {
		test(provider + ' checks only newly appended pause revisions, separately for each retry and actor', () => {
			const recorder = new InputRecorder(session, turn);
			recorder.source({ kind: 'instruction', treatment: 'included' });
			const member = recorder.createDelegate(1);
			const child = recorder.createDelegate(1, 1);
			const plain = recorder.createDelegate();
			const task = marker + '任务';
			const options = { maxTokens: 1000, maxContextTokens: 16_000 };
			const pending: AIMessage[] = [{ role: 'user', content: marker + '暂缓发布' }, { role: 'user', content: marker + '只读\n检查接口' }];
			const messages: AIMessage[] = [{ role: 'user', content: task }, { role: 'assistant', content: '进度' }, ...pending];
			const body = (sent: AIMessage[]) => {
				const all = withSystemPrompt(sent);
				return JSON.stringify(provider === 'openai' ? { messages: all } : {
					messages: all.slice(1), system: [{ type: 'text', text: all[0].content }],
				});
			};
			const wire = body(messages);
			const chat = (actor: typeof member, list = messages, taskWithRules?: string) =>
				new ModelRequestTrace(provider, actor.observe('chat', { messages: list, tools: [], options, taskWithRules }));
			for (const actor of [member, child, plain]) {
				pending.forEach((item, i) => actor.supplement(item, i + 1));
			}
			const summary = new ModelRequestTrace(provider, member.observe('summary', { messages, options, tools: [] }));
			summary.submitted(wire);
			summary.response(200);
			const first = chat(member, messages, task);
			first.submitted(wire);
			first.response(400);
			first.retry();
			first.submitted(body([messages[0], messages[1], pending[1], pending[0]]));
			first.response(200);
			const second = chat(child);
			second.submitted(wire.replace('暂缓发布', '照常发布'));
			second.response(400);
			second.retry();
			second.submitted(wire);
			second.failed(true);
			// An older supplement may still be in history on later steps.
			for (const actor of [child, plain]) {
				const next = chat(actor);
				next.submitted(wire);
				next.response(200);
			}
			assert.deepEqual(recorder.data.sources.map(item => item.kind), ['instruction']);
			const saved = history(recorder);
			const good = { first: 1, last: 2, state: 'included' };
			const bad = { ...good, state: 'unverified' };
			assert.deepEqual(saved.attempts.map(item => item.pauseUpdate), [undefined, good, bad, bad, good, undefined, undefined]);
			assert.deepEqual(saved.attempts.map(item => item.sharedRules), [undefined, 'included', 'included', undefined, undefined, undefined, undefined]);
			for (const patch of [
				{ pauseUpdate: null }, { pauseUpdate: { ...good, first: 0 } }, { pauseUpdate: { ...good, text: marker } },
				{ pauseUpdate: { ...good, last: 0 } }, { pauseUpdate: { ...good, state: marker } }, { pauseUpdate: { ...good, last: 100 } },
				{ memberTask: undefined, sharedRules: undefined }, { scope: undefined }, { purpose: 'summary', sharedRules: undefined },
				{ status: undefined, stage: 'beforeSendFailed', sharedRules: undefined },
			]) {
				const attempts = saved.attempts.map((item, i) => i === 1 ? { ...item, ...patch } : item);
				assert.equal(readInputRecord({ ...saved, attempts }, session, turn), undefined);
			}
			assert.equal(readInputRecord({ ...saved, attempts: saved.attempts.map((item, i) =>
				i === 2 ? { ...item, pauseUpdate: { ...good, first: 2, last: 3 } } : item) }, session, turn), undefined);
		});

		test(provider + ' a late quote or a replacement after compaction does not prove a supplement was sent', () => {
			const recorder = new InputRecorder(session, turn);
			const member = recorder.createDelegate(1);
			const options = { maxTokens: 1000, maxContextTokens: 16_000 };
			const task: AIMessage = { role: 'user', content: marker + '任务' };
			const update: AIMessage = { role: 'user', content: marker + '检查' };
			let revision = 0;
			for (const kind of ['clone', 'assistant', 'metadata', 'cancel']) {
				member.supplement(update, ++revision);
				const messages = [task, kind === 'clone' ? { ...update } : update];
				const trace = new ModelRequestTrace(provider, member.observe('chat', { messages, tools: [], options }));
				const actual = kind === 'assistant' ? { ...update, role: 'assistant' } : kind === 'metadata' ? { ...update, tool_call_id: 'forged' } : update;
				const system = withSystemPrompt(messages)[0];
				const payload = JSON.stringify(provider === 'openai' ? { messages: [system, task, actual] }
					: { messages: [task, actual], system: [{ type: 'text', text: system.content }] });
				if (kind === 'cancel') { trace.failed(true); continue; }
				trace.submitted(payload);
				trace.response(200);
			}
			assert.deepEqual(history(recorder).attempts.map(item => item.pauseUpdate?.state),
				['unverified', 'unverified', 'unverified', undefined]);
		});

		test(provider + ' verifies the original global and project system block independently of shared task text', () => {
			const recorder = new InputRecorder(session, turn);
			const member = recorder.createDelegate(1);
			const child = recorder.createDelegate(1, 1);
			const system = marker + '全局规则\n项目规则';
			const changed = system.replace('全局', '无效');
			const options = { maxTokens: 1000, maxContextTokens: 16_000 };
			const check = (actor: typeof child, scope: 'global' | 'project' | 'both', original: string, wire: string, extra = false) => {
				const messages: AIMessage[] = [{ role: 'system', content: original }, { role: 'user', content: system }];
				const trace = new ModelRequestTrace(provider, actor.observe('chat', {
					messages, options, tools: [], memberRules: { scope, system },
				}));
				const send = (value: string) => {
					const systems = withSystemPrompt([{ role: 'system', content: value }]);
					const sent = messages.slice(1);
					if (extra) { sent.push({ role: 'system', content: system }); }
					trace.submitted(JSON.stringify(provider === 'openai' ? { messages: [...systems, ...sent] }
						: { system: systems.map(({ content }) => ({ type: 'text', text: content })), messages: sent }));
					trace.response(200);
				};
				send(wire);
				if (wire !== system) { trace.retry(); send(system); }
			};
			check(member, 'global', system, system);
			check(child, 'project', system, changed);
			check(child, 'both', changed, changed);
			check(member, 'both', system, system, true);
			const saved = history(recorder);
			assert.deepEqual(saved.attempts.map(item => item.memberRules), [
				{ scope: 'global', state: 'included' },
				{ scope: 'project', state: 'unverified' }, { scope: 'project', state: 'included' },
				{ scope: 'both', state: 'unverified' }, { scope: 'both', state: 'unverified' },
				{ scope: 'both', state: 'unverified' },
			]);
			assert.ok(saved.attempts.every(item => !item.sharedRules));
			const valid = saved.attempts[0];
			for (const patch of [{ memberRules: { ...valid.memberRules, system } }, { memberRules: { scope: 'user', state: 'included' } },
				{ memberRules: { scope: 'both', state: 'sent' } }, { purpose: 'summary' }, { scope: undefined }, { memberTask: undefined }]) {
				assert.equal(readInputRecord({ ...saved, attempts: [{ ...valid, ...patch }] }, session, turn), undefined);
			}
		});

		test(provider + ' shared rules match the submitted task, not a quotation, equal-sized edit or previous attempt', () => {
			const recorder = new InputRecorder(session, turn);
			recorder.source({ kind: 'instruction', treatment: 'included' });
			const agent = recorder.createDelegate(1);
			const task = marker + '任务\n\n本轮用户指定的共同规则：只读';
			const changed = task.replace('只读', '重写');
			const messages: AIMessage[] = [
				{ role: 'system', content: marker + 'system' }, { role: 'user', content: task },
				{ role: 'assistant', content: marker + 'reply' }, { role: 'user', content: changed },
			];
			const options = { maxTokens: 1000, maxContextTokens: 16_000 };
			const request = { messages, tools: [], options, taskWithRules: task };
			const create = () => new ModelRequestTrace(provider, agent.observe('chat', request));
			const wire = (first: string, last: string, extra?: object, differentSystem = false) => {
				const systems = withSystemPrompt(messages).slice(0, 2);
				if (differentSystem) { systems[1] = { role: 'system', content: marker + 'SYSTEM' }; }
				const sent = [{ role: 'user', content: first, ...extra }, messages[2], { role: 'user', content: last }];
				return JSON.stringify(provider === 'openai' ? { messages: [...systems, ...sent] }
					: { messages: sent, system: systems.map(({ content }) => ({ type: 'text', text: content })) });
			};
			const valid = wire(task, changed);
			const swapped = wire(changed, task);
			const initial = create();
			initial.submitted(valid);
			initial.response(400);
			initial.retry();
			initial.submitted(swapped);
			initial.response(200);
			const retry = create();
			retry.submitted(wire(task, changed, { tool_call_id: 'extra' }));
			retry.response(400);
			retry.retry();
			retry.submitted(valid);
			retry.response(200);
			const altered = create();
			altered.submitted(wire(task, changed, undefined, true));
			altered.failed(false);
			create().failed(true);
			const summary = new ModelRequestTrace(provider, agent.observe('summary', request));
			summary.submitted(valid);
			summary.response(200);
			const plain = new ModelRequestTrace(provider, agent.observe('chat', { messages, tools: [], options }));
			plain.submitted(valid);
			plain.response(200);
			const saved = history(recorder);
			assert.deepEqual(saved.attempts.map(item => item.sharedRules), [
				'included', 'unverified', 'unverified', 'included', 'unverified', undefined, undefined, undefined,
			]);
			assert.ok(saved.attempts.slice(0, 5).every(item => item.scope?.sources[0] === 'unknown'));
			for (const bad of [{ sharedRules: marker }, { purpose: 'summary' }, { memberTask: undefined },
				{ delegate: undefined }, { scope: undefined }, { status: undefined, stage: 'beforeSendFailed' }]) {
				assert.equal(readInputRecord({ ...saved, attempts: [{ ...saved.attempts[0], ...bad }] }, session, turn), undefined);
			}
		});
	}

	test('a child label survives loss of the first parent request only when the retention window moved', () => {
		const recorder = new InputRecorder(session, turn);
		const messages: AIMessage[] = [{ role: 'user', content: marker }];
		const member = recorder.createDelegate(2);
		const child = recorder.createDelegate(2, 1);
		trace(member, messages).submit();
		for (let i = 0; i < 128; i++) { trace(child, messages).submit(); }
		const saved = history(recorder);
		assert.equal(saved.attempts[0].sequence, 2);
		assert.ok(saved.attempts.every(item => item.memberTask === 2 && item.memberChild === 1));
		assert.equal(readInputRecord({ ...saved, limited: false }, session, turn), undefined);
	});

	test('all delegates and the main chat share one bounded retention window', () => {
		const recorder = new InputRecorder(session, turn);
		const streams = [recorder, recorder.createDelegate(), recorder.createDelegate()];
		for (let i = 0; i < 131; i++) { trace(streams[i % streams.length], [{ role: 'user', content: marker }]).submit(); }
		const saved = history(recorder);
		assert.ok(saved.limited);
		assert.equal(saved.attempts.length, 128);
		assert.equal(saved.attempts[0].sequence, 4);
		assert.equal(saved.attempts.at(-1)?.sequence, 131);
	});
});
