/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { AIModelService, type IAIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import { prepareAttemptModel } from '../../../src/vs/platform/ai/browser/attemptModel.js';
import type { IAIKeychainService } from '../../../src/vs/platform/ai/browser/credentialService.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import type { AIStreamCallbacks } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { isAttemptInputPair, type AttemptSide } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import { acceptAttemptRoute, attemptChoices, bindAttemptModels } from '../../../src/vs/platform/ai/common/attemptModels.js';
import { maxAttemptTextLength, readAttemptSelection } from '../../../src/vs/platform/ai/common/attemptSelection.js';
import type { AttemptRun } from '../../../src/vs/platform/ai/common/attemptSession.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { pagingComparison } from '../../../src/vs/platform/ai/common/pagingComparison.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockAIModelService } from './helpers/testMocks.js';

const path = pagingComparison.file;
const task = {
	question: '只重命名选中的变量', path, before: '// outside-selection\nlet 甲 = 1;\nlet old = 2;\n', permissions: 'a'.repeat(64),
	A: { path, startLine: 2, startColumn: 5, endLine: 2, endColumn: 6 },
	B: { path, startLine: 2, startColumn: 5, endLine: 3, endColumn: 8 },
};

async function comparison(models: IAIModelService) {
	const prepared = await prepareAttemptModel(models, task);
	const run = (side: AttemptSide): AttemptRun => {
		const { source, start, original } = pagingComparison.evidence[side];
		return { sessionId: 'pair', runId: 'run-' + side, side, source, start, targetRevision: 'c'.repeat(64),
			command: original.command, inputs: structuredClone(prepared.inputs[side]) };
	};
	return { prepared, run };
}

async function fixture(traceMode: 'normal' | 'missing' | 'changed' | 'system' | 'parameters' = 'normal', overrides = {}) {
	const models = Object.assign(new MockAIModelService(), { connection: {} });
	const sent: string[] = [];
	const started = Promise.withResolvers<{ callbacks: AIStreamCallbacks; stream: AbortController }>();
	const provider = {
		reply(callbacks: AIStreamCallbacks) {
			callbacks.onToken('新');
			callbacks.onToken(sent.length === 1 ? '值' : '值 = 1;\nlet current');
			callbacks.onDone('end_turn');
		},
	};
	models.streamChat = (messages, tools, options, callbacks) => {
		sent.push(String(messages.at(-1)?.content));
		assert.equal(options.connection, models.connection);
		assert.equal(options.model, models.currentModelId);
		assert.deepEqual(tools, []);
		assert.deepEqual(messages.map(m => m.role), ['system', 'user']);
		assert.ok(options.onRequestTrace);
		if (traceMode !== 'missing') {
			const trace = new ModelRequestTrace('openai', options.onRequestTrace);
			const wire = structuredClone(messages);
			if (traceMode === 'changed') { wire[1].content = sent[0].replace('甲', '乙'); }
			if (traceMode === 'system') { wire[0].content = 'other instructions'; }
			const temperature = traceMode === 'parameters' && sent.length === 2 ? 1 : 0;
			trace.submitted(JSON.stringify({ messages: wire, model: options.model, stream: true, stream_options: { include_usage: true }, temperature, max_tokens: 2048, ...overrides }));
			trace.response(200);
		}
		const stream = new AbortController();
		started.resolve({ callbacks, stream });
		queueMicrotask(() => provider.reply(callbacks));
		return stream;
	};
	return { models, ...await comparison(models), sent, provider, started };
}

suite('Attempt selection offsets in the authorized text', () => {
	const before = '同🌱\r\n同🌱\r同🌱\n';
	const range = { path, startLine: 2, startColumn: 2, endLine: 2, endColumn: 4 };

	test('keeps repeated fragments distinct across CRLF, CR, LF and the final empty line', () => {
		assert.deepEqual(readAttemptSelection(before, path, range), { start: 6, end: 8, text: '🌱' });
		const tail = { ...range, endLine: 4, endColumn: 1 };
		assert.deepEqual(readAttemptSelection(before, path, tail), { start: 6, end: 13, text: '🌱\r同🌱\n' });
		const newline = { path, startLine: 1, startColumn: 4, endLine: 2, endColumn: 1 };
		assert.deepEqual(readAttemptSelection(before, path, newline), { start: 3, end: 5, text: '\r\n' });
	});

	test('rejects a split scalar, split CRLF, malformed location, empty or reversed range and mismatched file', () => {
		for (const patch of [
			{ startColumn: 3 }, { endColumn: 3 }, { startLine: 1, endLine: 1, endColumn: 5 },
			{ startColumn: 0 }, { startColumn: 1.5 }, { endColumn: NaN }, { startLine: 0 },
			{ endColumn: 2 }, { endColumn: 1 }, { endLine: 1 }, { endLine: 5 }, { endLine: 4, endColumn: 2 },
			{ path: 'other.ts' },
		]) {
			assert.equal(readAttemptSelection(before, path, { ...range, ...patch }), undefined);
		}
	});

	test('bounds the entire original in UTF-16 units and refuses invalid text outside the selection', () => {
		const text = before.padEnd(maxAttemptTextLength, '甲');
		assert.deepEqual(readAttemptSelection(text, path, range), { start: 6, end: 8, text: '🌱' });
		for (const invalid of [text + 'a', before + '\uD800', before + '\uDC00', before + '\0', '']) {
			assert.equal(readAttemptSelection(invalid, path, range), undefined);
		}
	});
});

suite('Single-model comparison proposals', () => {
	test('submits only one selection per side and splices streamed text into independent originals', async () => {
		const { prepared, sent, run } = await fixture();
		const { A, B } = prepared.inputs;
		assert.ok(prepared.current() && isAttemptInputPair(A, B));
		assert.equal(A.permissions, task.permissions);
		assert.equal(await prepared.propose(run('A'), new AbortController().signal), '// outside-selection\nlet 新值 = 1;\nlet old = 2;\n');
		await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
		assert.equal(await prepared.propose(run('B'), new AbortController().signal), '// outside-selection\nlet 新值 = 1;\nlet current = 2;\n');
		assert.equal(sent.length, 2);
		const [a, b] = sent.map(prompt => prompt.split('\n'));
		assert.deepEqual(JSON.parse(a.pop()!), { range: task.A, text: '甲' });
		assert.deepEqual(JSON.parse(b.pop()!), { range: task.B, text: '甲 = 1;\nlet old' });
		assert.deepEqual(a, b);
		assert.ok(sent.every(prompt => prompt.includes(task.question) && !prompt.includes('outside-selection')));
	});

	test('rejects equal, foreign and out-of-bounds ranges before sending', async () => {
		const { models, sent } = await fixture();
		for (const B of [task.A, { ...task.B, path: 'other.js' }, { ...task.B, endLine: 6 }, { ...task.B, endColumn: 14 }]) {
			await assert.rejects(prepareAttemptModel(models, { ...task, B }));
		}
		assert.equal(sent.length, 0);
	});

	test('does not prepare a partial scalar, malformed question, binary file or malformed unselected text', async () => {
		const { models, sent } = await fixture();
		for (const changes of [
			{ before: task.before.replace('甲', '🌱') },
			{ before: task.before + '\uD800' },
			{ before: task.before + '\0' },
			{ question: 'invalid\uDC00' },
			{ question: 'invalid\0' },
		]) {
			await assert.rejects(prepareAttemptModel(models, { ...task, ...changes }));
		}
		assert.equal(sent.length, 0);
	});

	test('previews, submits and replaces the exact second occurrence without rewriting surrounding line endings', async () => {
		const { models, sent, run } = await fixture();
		const before = '前\r\nlet 甲 = 1;\rlet 甲 = 1;\n后';
		const A = { ...task.A, startLine: 3, endLine: 3 };
		const prepared = await prepareAttemptModel(models, { ...task, before, A, B: task.A });
		assert.equal(prepared.preview('A').selection, '甲');
		const result = await prepared.propose({ ...run('A'), inputs: prepared.inputs.A }, new AbortController().signal);
		assert.equal(result, '前\r\nlet 甲 = 1;\rlet 新值 = 1;\n后');
		assert.deepEqual(JSON.parse(sent[0].split('\n').pop()!), { range: A, text: '甲' });
	});

	test('checks streamed replacement text as a whole, including a scalar split across two tokens', async () => {
		for (const replacement of ['\uD800', 'a\0b', '🌱']) {
			const { prepared, run, provider } = await fixture();
			provider.reply = callbacks => {
				callbacks.onToken(replacement.slice(0, 1));
				callbacks.onToken(replacement.slice(1));
				callbacks.onDone('end_turn');
			};
			const proposal = prepared.propose(run('A'), new AbortController().signal);
			if (replacement === '🌱') { assert.equal(await proposal, task.before.replace('甲', replacement)); }
			else { await assert.rejects(proposal); }
		}
	});

	test('refuses changed inputs or a new connection to the same model', async () => {
		const { models, prepared, sent, run } = await fixture();
		const signal = new AbortController().signal;
		const a = run('A');
		await assert.rejects(prepared.propose({ ...a, inputs: run('B').inputs }, signal));
		await assert.rejects(prepared.propose({ ...a, inputs: { ...a.inputs, fixed: 'f'.repeat(64) } }, signal));
		models.connection = {};
		assert.equal(prepared.current(), false);
		await assert.rejects(prepared.propose(a, signal));
		assert.equal(sent.length, 0);
	});

	test('rejects a missing receipt or a same-byte-count substitution in the submitted payload', async () => {
		for (const mode of ['missing', 'changed', 'system'] as const) {
			const { prepared, run, sent } = await fixture(mode);
			await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
			assert.equal(sent.length, 1);
		}
	});

	test('rejects a provider that changed wire parameters between the two requests', async () => {
		const { prepared, run } = await fixture('parameters');
		await prepared.propose(run('A'), new AbortController().signal);
		await assert.rejects(prepared.propose(run('B'), new AbortController().signal));
	});

	test('checks both requests against the prepared limits, even when the same drift would affect both', async () => {
		for (const change of [
			{ max_tokens: undefined }, { max_tokens: 1024 }, { temperature: 1 }, { temperature: undefined },
			{ max_completion_tokens: 2048 }, { max_tokens: undefined, max_completion_tokens: 2048, temperature: undefined },
			{ model: 'another-model' }, { tools: [] }, { reasoning_effort: 'high' },
		]) {
			const { prepared, run } = await fixture('normal', change);
			await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
		}
	});

	test('discards a finished response if the connection changed during streaming', async () => {
		const { models, provider, prepared, run } = await fixture();
		const reply = provider.reply;
		provider.reply = callbacks => { models.connection = {}; reply(callbacks); };
		await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
		assert.equal(prepared.current(), false);
	});

	test('does not use partial tokens after a token limit or a provider error', async () => {
		for (const failure of ['max_tokens', 'error']) {
			const { provider, prepared, run } = await fixture();
			provider.reply = callbacks => {
				callbacks.onToken('partial');
				if (failure === 'error') { callbacks.onError(new Error('Disconnected')); }
				else { callbacks.onDone('max_tokens'); }
			};
			await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
		}
	});

	test('cancels a pending request even if its provider never emits a terminal event', async () => {
		const { provider, prepared, run, sent, started } = await fixture();
		await assert.rejects(prepared.propose(run('A'), AbortSignal.abort()));
		assert.equal(sent.length, 0);
		provider.reply = () => { };
		const stop = new AbortController();
		const pending = prepared.propose(run('B'), stop.signal);
		const { callbacks, stream } = await started.promise;
		stop.abort();
		await assert.rejects(pending);
		assert.ok(stream.signal.aborted);
		callbacks.onToken('late');
		callbacks.onDone('end_turn');
	});

	test('discards a late completion after the provider independently aborted the stream', async () => {
		const { provider, prepared, run, started } = await fixture();
		provider.reply = () => { };
		const pending = prepared.propose(run('A'), new AbortController().signal);
		const { callbacks, stream } = await started.promise;
		callbacks.onToken('partial');
		stream.abort();
		callbacks.onDone('end_turn');
		await assert.rejects(pending);
	});
});

suite('Comparison through the configured model service and OpenAI serializer', () => {
	const endpoint = 'https://fixture.invalid/v1';
	const content = { delta: { content: '新' } };
	const stop = { delta: { content: '值' }, finish_reason: 'stop' };
	const response = (...choices: unknown[]) => new Response(choices.map(choice =>
		'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') +
		'data: {"choices":[],"usage":{"completion_tokens":2}}\n\ndata: [DONE]\n\n');
	let saved: typeof fetch;
	const bodies: Record<string, unknown>[] = [];
	setup(() => {
		saved = globalThis.fetch;
		bodies.length = 0;
		globalThis.fetch = async (_, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			return response(content, stop);
		};
	});
	teardown(() => { globalThis.fetch = saved; });

	async function withModel(model: string, base: string, check: (models: AIModelService, changed: Emitter<void>, config: TestConfigurationService) => Promise<void>) {
		const config = new TestConfigurationService({ 'ai.apiType': 'openai', 'ai.modelId': model, 'ai.modelName': 'First', 'ai.apiBase': base, 'ai.reasoningEffort': 'high' });
		const changed = new Emitter<void>();
		const extensions = new StudioLLMProviderService();
		const models = new AIModelService(config, new NullLogService(), {
			onDidChangeApiKey: changed.event, async getApiKey() { return 'fixture'; },
		} as IAIKeychainService, extensions);
		try {
			await Event.toPromise(models.onDidChangeConnectionState);
			await check(models, changed, config);
		} finally {
			models.dispose();
			extensions.dispose();
			changed.dispose();
			config.onDidChangeConfigurationEmitter.dispose();
		}
	}

	function paired(config: TestConfigurationService, signal = new AbortController().signal) {
		const groups: { name: string; vendor: string; settings: Record<string, { modelId: string; apiType: string; endpoint: string; contextWindowTokens: number }> }[] = [
			{ name: 'First', vendor: 'ai-studio', settings: { First: { modelId: 'ordinary', apiType: 'openai', endpoint, contextWindowTokens: 32000 } } },
			{ name: 'Second', vendor: 'ai-studio', settings: { Second: { modelId: 'other', apiType: 'anthropic', endpoint: 'https://second.invalid/api', contextWindowTokens: 64000 } } },
		];
		const choices = attemptChoices(config, groups);
		assert.ok(choices);
		const pair = bindAttemptModels(config, () => groups, choices.primary, choices.alternatives[0], signal);
		assert.ok(pair);
		return { pair, groups, choices };
	}

	test('a model comparison locks the actual selection, consumes two separate routes and verifies both wire protocols', () => withModel('ordinary', endpoint, async (models, _, config) => {
		const { pair } = paired(config);
		const before = models.connection;
		const { run } = await comparison(models);
		const prepared = await prepareAttemptModel(models, { ...task, A: task.B }, pair);
		const { A, B } = prepared.inputs;
		assert.ok(isAttemptInputPair(A, B));
		assert.notEqual(A.model, B.model);
		assert.deepEqual(A.selections, B.selections);
		for (const patch of [{ modelPair: undefined }, { model: A.model }, { selections: [] },
			{ selections: run('A').inputs.selections }, { fixed: '0'.repeat(64) }, { permissions: '1'.repeat(64) }]) {
			assert.ok(!isAttemptInputPair(A, { ...B, ...patch }));
		}
		const destinations: string[] = [];
		globalThis.fetch = async (url, init) => {
			destinations.push(new URL(String(url)).hostname);
			bodies.push(JSON.parse(String(init?.body)));
			if (bodies.length === 1) { return response(content, stop); }
			return new Response([
				{ type: 'message_start', message: { usage: { input_tokens: 31 } } },
				{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
				{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '替代' } },
				{ type: 'content_block_stop', index: 0 },
				{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5, cost: 0.002, currency: 'USD' } },
				{ type: 'message_stop' },
			].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
		};
		for (const side of ['A', 'B'] as const) {
			const result = await prepared.propose({ ...run(side), inputs: prepared.inputs[side] }, new AbortController().signal);
			assert.ok(result.includes(side === 'A' ? '新值' : '替代'));
			assert.ok(!acceptAttemptRoute(pair[side].route, true) && !acceptAttemptRoute(pair[side].route, false));
		}
		assert.deepEqual(destinations, ['fixture.invalid', 'second.invalid']);
		assert.equal(bodies[0].model, 'ordinary');
		assert.equal(bodies[1].model, 'other');
		assert.ok(bodies.every(body => !body.tools && !JSON.stringify(body).includes('outside-selection')));
		assert.deepEqual(bodies[1].messages, (bodies[0].messages as unknown[]).slice(1));
		const stats = prepared.measurements();
		assert.ok(stats?.A.submitted && stats.B.submitted);
		assert.equal(stats.A.usage, undefined);
		assert.deepEqual(stats.B.usage, { inputTokens: 31, outputTokens: 5, charge: { amount: 0.002, currency: 'USD' } });
		assert.equal(stats.B.contextWindowTokens, 64000);
		assert.equal(models.currentModelId, 'ordinary');
		assert.equal(models.connection, before);
		assert.doesNotMatch(JSON.stringify(stats), /https:|fixture|outside-selection|替代/);
	}));

	test('a deployment, context window, grant or default change invalidates the affected comparison before dispatch', () => withModel('ordinary', endpoint, async (models, _, config) => {
		for (const field of ['endpoint', 'contextWindowTokens', 'removed', 'revoked', 'default']) {
			const controller = new AbortController();
			const { pair, groups } = paired(config, controller.signal);
			await assert.rejects(prepareAttemptModel(models, task, pair));
			const prepared = await prepareAttemptModel(models, { ...task, A: task.B }, pair);
			const { run } = await comparison(models);
			assert.ok(pair.current());
			const row = groups[1].settings.Second!;
			if (field === 'endpoint') { row.endpoint += '/changed'; }
			else if (field === 'contextWindowTokens') { row.contextWindowTokens = 128000; }
			else if (field === 'removed') { groups.pop(); }
			else if (field === 'revoked') { controller.abort(); }
			else { await config.setUserConfiguration('ai.modelId', 'different'); }
			assert.ok(!pair.current());
			await assert.rejects(prepared.propose({ ...run('B'), inputs: prepared.inputs.B }, new AbortController().signal));
		}
		assert.deepEqual(bodies, []);
	}));

	test('the two serialized bodies differ only by the previewed selection, including reasoning models and endpoint aliases', async () => {
		for (const [model, base, limits] of [
			['ordinary', endpoint, { max_tokens: 2048, temperature: 0 }],
			['gpt-5.2', endpoint, { max_completion_tokens: 2048 }],
			['deepseek-v4-pro', endpoint, { max_tokens: 2048 }],
			['alias', 'https://api.deepseek.com/v1', { max_tokens: 2048 }],
		] as const) {
			await withModel(model, base, async models => {
				const { prepared, run } = await comparison(models);
				for (const side of ['A', 'B'] as const) {
					const preview = prepared.preview(side);
					assert.equal(await prepared.propose(run(side), new AbortController().signal), task.before.replace(preview.selection, '新值'));
					assert.deepEqual(bodies.shift(), {
						model, ...limits, stream: true, stream_options: { include_usage: true },
						messages: [{ role: 'system', content: preview.system }, { role: 'user', content: preview.instruction }],
					});
				}
				assert.equal(bodies.length, 0);
			});
		}
	});

	test('never dispatches to the previous provider during a model setting change', () => withModel('ordinary', endpoint, async (models, _changed, config) => {
		// This test configuration updates the setting before notifying listeners.
		await config.setUserConfiguration('ai.modelId', 'new-model');
		const { prepared, run } = await comparison(models);
		await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
		assert.equal(bodies.length, 0);
	}));

	test('a new path for the same model and origin stops the second selection before fetch', () => withModel('ordinary', endpoint, async (models, _changed, config) => {
		const { prepared, run } = await comparison(models);
		await prepared.propose(run('A'), new AbortController().signal);
		assert.equal(bodies.length, 1);
		await config.setUserConfiguration('ai.apiBase', endpoint + '/another-deployment');
		await assert.rejects(prepared.propose(run('B'), new AbortController().signal));
		assert.equal(bodies.length, 1);
	}));

	test('a changed selection, system, temperature, tool list or lost comparison observer never reaches fetch', async () => {
		for (const change of ['selection', 'system', 'temperature', 'tools', 'missing', 'unbound']) {
			await withModel('ordinary', endpoint, async models => {
				const { prepared, run } = await comparison(models);
				const send = models.streamChat.bind(models);
				models.streamChat = (messages, tools, options, callbacks) => {
					if (change === 'selection') { messages[1].content = String(messages[1].content).replace('甲', '乙'); }
					if (change === 'system') { messages[0].content += ' changed'; }
					if (change === 'temperature') { options.temperature = 1; }
					if (change === 'tools') { tools.push({ name: 'changed', description: 'changed', input_schema: { type: 'object', properties: {}, required: [] } }); }
					if (change === 'missing') { delete options.onRequestTrace; }
					if (change === 'unbound') { options.onRequestTrace = () => {}; }
					return send(messages, tools, options, callbacks);
				};
				await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
				assert.equal(bodies.length, 0, change);
			});
		}
	});

	test('an unsupported usage extension cannot resend a selection, while normal chat retains the fallback', () => withModel('ordinary', endpoint, async models => {
		let sends = 0;
		globalThis.fetch = async (_, init) => {
			sends++;
			return JSON.parse(String(init?.body)).stream_options ? new Response('unknown stream_options', { status: 422 }) : response(content, stop);
		};
		const { prepared, run } = await comparison(models);
		await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
		assert.equal(sends, 1);
		await new Promise<void>((resolve, reject) => models.streamChat([{ role: 'user', content: 'normal chat' }], [], {
			model: 'ordinary', maxTokens: 2048, temperature: 0, thinking: false, cacheSystemPrompt: false, maxContextTokens: 16000,
		}, { onToken() { }, onToolUse() { }, onToolResult() { }, onDone: () => resolve(), onError: reject }));
		assert.equal(sends, 3);
	}));

	test('discards truncated or conflicting choices even when followed by stop and usage', () => withModel('ordinary', endpoint, async models => {
		for (const choices of [
			[{ ...content, finish_reason: 'length' }, stop], [stop, content], [content, { ...stop, index: 1 }],
			[content, { delta: { content: false }, finish_reason: 'stop' }], [content, { delta: { refusal: 'no' } }, stop],
		]) {
			globalThis.fetch = async () => response(...choices);
			const { prepared, run } = await comparison(models);
			await assert.rejects(prepared.propose(run('A'), new AbortController().signal));
		}
	}));

	test('a transport AbortError without caller cancellation settles the comparison', () => withModel('ordinary', endpoint, async models => {
		globalThis.fetch = async () => { throw new DOMException('interrupted', 'AbortError'); };
		const { prepared, run } = await comparison(models);
		const cancel = new AbortController();
		const rejected = assert.rejects(prepared.propose(run('A'), cancel.signal), /Unverified attempt response/);
		setImmediate(() => cancel.abort());
		await rejected;
	}));

	test('a new credential invalidates and aborts an unanswered request to the same model', () => withModel('ordinary', endpoint, async (models, changed) => {
		const opened = Promise.withResolvers<AbortSignal>();
		globalThis.fetch = async (_, init) => {
			const signal = init!.signal!;
			opened.resolve(signal);
			return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
		};
		const { prepared, run } = await comparison(models);
		const cancel = new AbortController();
		const rejected = assert.rejects(prepared.propose(run('A'), cancel.signal));
		const stream = await opened.promise;
		const refreshed = Event.toPromise(models.onDidChangeConnectionState);
		changed.fire();
		await refreshed;
		try {
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(stream.aborted, true);
		} finally {
			cancel.abort();
			await rejected;
		}
	}));
});
