/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { ModelRequestTrace, observeSubmittedInstruction } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import type { IAIProvider } from '../../../src/vs/platform/ai/common/aiProvider.js';
import type { AIMessage, AIMessageRole, AIRequestTraceEvent, AITool } from '../../../src/vs/platform/ai/common/aiTypes.js';

const sentinel = 'TRACE_PRIVATE_';
const key = sentinel + 'CREDENTIAL';
const endpoint = 'https://fixture.invalid/' + sentinel + 'URL';
const prompt = '中文\r\n"📎" ' + sentinel + 'PROMPT';
const tools: AITool[] = ['one', 'two'].map(name => ({
	name: sentinel + name, description: sentinel + 'DESCRIPTION',
	input_schema: { type: 'object', required: [], properties: {} },
}));

interface CapturedRequest {
	messages: { content: string | null | { tool_use_id?: string }[]; reasoning_content?: string; tool_call_id?: string }[];
	system?: { text: string }[];
	tools: unknown[];
}

function row(role: AIMessageRole, textParts = 0, textBytes = 0, imageParts = 0, imageBytes = 0, toolCalls = 0, toolResults = 0) {
	return { role, textParts, textBytes, imageParts, imageBytes, toolCalls, toolResults };
}

function response(provider: IAIProvider): Response {
	return new Response(provider.id === 'openai'
		? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
		: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
}

function run(provider: IAIProvider, messages: AIMessage[], trace: (event: AIRequestTraceEvent) => void, signal = new AbortController().signal) {
	return collectAgentTurn(provider, messages, tools, {
		model: 'deepseek-v4-pro', maxTokens: 100, temperature: 0, thinking: false,
		cacheSystemPrompt: false, maxContextTokens: 1000, onRequestTrace: trace,
	}, signal);
}

suite('Final provider request traces', () => {
	let saved: typeof globalThis.fetch;
	let providers: IAIProvider[];
	const log = new NullLogService();
	setup(() => {
		saved = globalThis.fetch;
		providers = [new CustomProvider(endpoint, key, 'deepseek-v4-pro', log), new AnthropicProvider(key, 'fixture', endpoint, log)];
	});
	teardown(() => {
		globalThis.fetch = saved;
		providers.forEach(provider => provider.dispose());
	});

	test('first requests contain the injected system prompt and UTF-8 counts from actual wire fields', async () => {
		for (const provider of providers) {
			const events: AIRequestTraceEvent[] = [];
			const requests: CapturedRequest[] = [];
			globalThis.fetch = async (_url, init) => {
				assert.equal(events.length, 0, 'submission cannot precede fetch');
				requests.push(JSON.parse(String(init?.body)));
				return response(provider);
			};
			await run(provider, [{ role: 'user', content: prompt }], event => events.push(event));
			assert.equal(requests.length, 1);
			const [wire] = requests;
			assert.equal(wire.messages.at(-1)?.content, prompt);
			assert.equal(provider.id === 'openai' ? wire.messages[0].content : wire.system?.[0].text, SYSTEM_PROMPT);
			const metadata = { provider: provider.id, attempt: 1, toolCount: wire.tools.length, messages: [
				row('system', 1, Buffer.byteLength(SYSTEM_PROMPT)),
				row('user', 1, Buffer.byteLength(prompt)),
			] };
			assert.deepEqual(events, [{ ...metadata, stage: 'submitted' }, { ...metadata, stage: 'response', status: 200 }]);
			assert.equal(JSON.stringify(events).includes(sentinel), false);
		}
	});

	test('matches only the exact final instruction before submission, once per attempt and for the registered listener only', () => {
		const changed = prompt.replace('中文', '汉字');
		assert.equal(Buffer.byteLength(changed), Buffer.byteLength(prompt));
		const user = { role: 'user', content: prompt };
		const text = { type: 'text', text: prompt };
		const order: (number | string)[] = [];
		const notify = (event: AIRequestTraceEvent) => order.push(event.stage);
		observeSubmittedInstruction(notify, prompt, attempt => order.push(attempt));
		const payload = (last: unknown) => JSON.stringify({ messages: [user, last] });
		new ModelRequestTrace('openai', () => { }).submitted(payload(user));
		const trace = new ModelRequestTrace('openai', notify);
		for (const last of [
			{ role: 'user', content: changed }, { role: 'assistant', content: prompt }, { role: 'tool', content: prompt },
			{ ...user, tool_call_id: sentinel }, { ...user, tool_calls: [] }, { ...user, content: [text, { type: 'text', text: '' }] },
			{ ...user, content: [{ type: 'tool_result', content: prompt }] }, { ...user, content: [text, { type: 'tool_use' }] },
			{ ...user, content: [{ type: 'image_url', image_url: { url: sentinel } }] }, { ...user, content: [text, { type: 'unknown' }] },
			{ ...user, content: [text, null] }, null,
		]) {
			trace.submitted(payload(last));
			trace.retry();
		}
		assert.ok(order.every(entry => entry === 'submitted'));
		const attempt = order.length + 1;
		order.length = 0;
		trace.submitted(payload(user));
		trace.submitted(payload(user));
		trace.retry();
		trace.submitted(payload({ ...user, content: changed }));
		trace.retry();
		trace.submitted(payload({ ...user, content: [text] }));
		new ModelRequestTrace('openai', notify).submitted(payload(user));
		assert.deepEqual(order, [attempt, 'submitted', 'submitted', 'submitted', attempt + 2, 'submitted', 'submitted']);
		assert.equal(JSON.stringify(trace).includes(sentinel), false);
	});

	test('recognizes both image wire formats and ignores user-shaped tool results without extending the trace', async () => {
		const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJDRA==' } } as const;
		for (const provider of providers) {
			const requests: CapturedRequest[] = [];
			const events: AIRequestTraceEvent[] = [];
			const calls: unknown[][] = [];
			globalThis.fetch = async (_url, init) => { requests.push(JSON.parse(String(init?.body))); return response(provider); };
			const observe = () => {
				const notify = (event: AIRequestTraceEvent) => events.push(event);
				observeSubmittedInstruction(notify, prompt, (...args) => calls.push([events.length, ...args]));
				return notify;
			};
			const text = { type: 'text', text: prompt } as const;
			await run(provider, [{ role: 'user', content: [image, text] }], observe());
			const openAI = provider.id === 'openai';
			const url = 'data:image/png;base64,' + image.source.data;
			const wireImage = openAI ? { type: 'image_url', image_url: { url } } : image;
			assert.deepEqual(requests[0].messages.at(-1)?.content, [wireImage, text]);
			assert.deepEqual(calls, [[0, 1]]);
			const metadata = { provider: provider.id, attempt: 1, toolCount: tools.length, messages: [
				row('system', 1, Buffer.byteLength(SYSTEM_PROMPT)), row('user', 1, Buffer.byteLength(prompt), 1, Buffer.byteLength(openAI ? url : image.source.data)),
			] };
			assert.deepEqual(events, [{ ...metadata, stage: 'submitted' }, { ...metadata, stage: 'response', status: 200 }]);
			await run(provider, [{ role: 'user', content: prompt }, { role: 'tool', content: [
				{ type: 'tool_result', tool_use_id: sentinel, content: [text, image] },
			] }], observe());
			assert.deepEqual(calls, [[0, 1]]);
			assert.equal(requests.length, 2);
			assert.equal(events.length, 4);
			assert.doesNotMatch(JSON.stringify(events), /TRACE_PRIVATE_|QUJDRA==/);
		}
	});

	test('compares the serialized content, including OpenAI text merging and Anthropic custom serialization', async () => {
		for (const provider of providers) {
			const matches: number[] = [];
			const notify = () => { };
			observeSubmittedInstruction(notify, prompt, attempt => matches.push(attempt));
			globalThis.fetch = async () => response(provider);
			await run(provider, [{ role: 'user', content: [
				{ type: 'text', text: prompt.slice(0, 2) }, { type: 'text', text: prompt.slice(2) },
			] }], notify);
			assert.deepEqual(matches, provider.id === 'openai' ? [1] : []);
		}
		let serializations = 0;
		const matches: number[] = [];
		const notify = () => { };
		observeSubmittedInstruction(notify, prompt, attempt => matches.push(attempt));
		const part = { type: 'text' as const, text: prompt, toJSON() {
			serializations++;
			return { type: 'text', text: prompt.replace('中文', '汉字') };
		} };
		globalThis.fetch = async () => response(providers[1]);
		await run(providers[1], [{ role: 'user', content: [part] }], notify);
		assert.equal(serializations, 1);
		assert.deepEqual(matches, []);
	});

	test('checks each compatibility retry independently and isolates throwing or rejecting match callbacks', async () => {
		const order: (string | number)[] = [];
		const notify = (event: AIRequestTraceEvent) => order.push(event.stage);
		observeSubmittedInstruction(notify, prompt, attempt => {
			order.push(attempt);
			if (attempt === 1) { throw new Error(sentinel); }
			return Promise.reject(new Error(sentinel));
		});
		let attempts = 0;
		globalThis.fetch = async () => ++attempts === 1
			? new Response('unknown stream_options', { status: 400 }) : response(providers[0]);
		const result = await run(providers[0], [{ role: 'user', content: prompt }], notify);
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(result.text, 'OK');
		assert.equal(attempts, 2);
		assert.deepEqual(order, [1, 'submitted', 'response', 2, 'submitted', 'response']);
	});

	test('a pre-dispatch failure never matches or leaves a registration for a later request', async () => {
		for (const provider of providers) {
			const events: AIRequestTraceEvent[] = [];
			const matches: number[] = [];
			const notify = (event: AIRequestTraceEvent) => events.push(event);
			observeSubmittedInstruction(notify, prompt, attempt => matches.push(attempt));
			const send = () => run(provider, [{ role: 'user', content: prompt }], notify);
			globalThis.fetch = () => { throw new Error(sentinel); };
			await assert.rejects(send());
			globalThis.fetch = async () => response(provider);
			await send();
			assert.deepEqual(events.map(event => event.stage), ['beforeSendFailed', 'submitted', 'response']);
			assert.deepEqual(matches, []);
		}
	});

	test('tool rounds match protocol-specific message order, image placement, and merged text without arguments or reasoning', async () => {
		const rule = sentinel + 'RULE';
		const result = sentinel + 'RESULT';
		const image = 'QUJDRA==';
		const callId = sentinel + 'CALL';
		const messages: AIMessage[] = [
			{ role: 'system', content: rule },
			{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'text', text: '行' }] },
			{ role: 'assistant', reasoningContent: sentinel + 'REASONING', content: [
				{ type: 'tool_use', id: callId, name: tools[0].name, input: { type: 'text', text: sentinel + 'ARGUMENT' } },
			] },
			{ role: 'tool', content: [{ type: 'tool_result', tool_use_id: callId, content: [
				{ type: 'text', text: result },
				{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } },
				{ type: 'text', text: '行' },
			] }] },
		];
		for (const provider of providers) {
			const requests: CapturedRequest[] = [];
			const events: AIRequestTraceEvent[] = [];
			globalThis.fetch = async (_url, init) => { requests.push(JSON.parse(String(init?.body))); return response(provider); };
			await run(provider, messages, event => events.push(event));
			assert.equal(requests.length, 1);
			const [wire] = requests;
			const expected = provider.id === 'openai' ? [
				row('system', 1, Buffer.byteLength(SYSTEM_PROMPT)), row('system', 1, Buffer.byteLength(rule)),
				row('user', 1, Buffer.byteLength(prompt + '行')), row('assistant', 0, 0, 0, 0, 1),
				row('tool', 1, Buffer.byteLength(result + '行'), 0, 0, 0, 1),
				row('user', 0, 0, 1, Buffer.byteLength('data:image/png;base64,' + image)),
			] : [
				row('system', 2, Buffer.byteLength(SYSTEM_PROMPT + rule)),
				row('user', 2, Buffer.byteLength(prompt + '行')), row('assistant', 0, 0, 0, 0, 1),
				row('user', 2, Buffer.byteLength(result + '行'), 1, Buffer.byteLength(image), 0, 1),
			];
			if (provider.id === 'openai') {
				assert.equal(wire.messages[3].reasoning_content, sentinel + 'REASONING');
				assert.equal(wire.messages[4].tool_call_id, callId);
			} else {
				const content = wire.messages[2].content;
				assert.ok(Array.isArray(content));
				assert.equal(content[0].tool_use_id, callId);
			}
			assert.equal(events.length, 2);
			for (const event of events) {
				assert.deepEqual(event.messages, expected);
				assert.equal(event.toolCount, 2);
				assert.ok(Object.isFrozen(event) && Object.isFrozen(event.messages) && event.messages.every(Object.isFrozen));
			}
			assert.equal(JSON.stringify(events).includes(sentinel), false);
			assert.equal(JSON.stringify(events).includes(image), false);
		}
	});

	test('summaries follow actual JSON serialization, without invoking a custom serializer twice', async () => {
		const provider = providers[1];
		const events: AIRequestTraceEvent[] = [];
		let serialized = 0;
		const part = { type: 'text' as const, text: prompt, toJSON: () => { serialized++; return { type: 'text', text: '行' }; } };
		globalThis.fetch = async () => response(provider);
		await run(provider, [{ role: 'user', content: [part] }], event => events.push(event));
		assert.equal(serialized, 1);
		assert.deepEqual(events[0].messages.at(-1), row('user', 1, 3));
	});

	test('an optional-field retry is a separate attempt after receiving an HTTP error response', async () => {
		const events: AIRequestTraceEvent[] = [];
		let attempts = 0;
		globalThis.fetch = async () => ++attempts === 1
			? new Response('unknown stream_options ' + sentinel, { status: 400 }) : response(providers[0]);
		await run(providers[0], [{ role: 'user', content: prompt }], event => events.push(event));
		assert.deepEqual(events.map(e => [e.attempt, e.stage, e.status]), [
			[1, 'submitted', undefined], [1, 'response', 400], [2, 'submitted', undefined], [2, 'response', 200],
		]);
		assert.equal(JSON.stringify(events).includes(sentinel), false);
	});

	test('serialization failure and synchronous fetch refusal have no submission or response', async () => {
		const cycle: Record<string, unknown> = {};
		cycle['circular'] = cycle;
		for (const provider of providers) {
			const events: AIRequestTraceEvent[] = [];
			let calls = 0;
			globalThis.fetch = () => { calls++; throw new Error(sentinel); };
			await assert.rejects(run(provider, [{ role: 'assistant', content: [{ type: 'tool_use', input: cycle }] }], event => events.push(event)));
			assert.equal(calls, 0);
			await assert.rejects(run(provider, [{ role: 'user', content: prompt }], event => events.push(event)));
			assert.equal(calls, 1);
			assert.deepEqual(events, Array(2).fill({ provider: provider.id, attempt: 1, stage: 'beforeSendFailed', messages: [], toolCount: 0 }));
		}
	});

	test('a rejected fetch promise differs from receiving a failed HTTP status or a broken stream', async () => {
		for (const provider of providers) {
			const events: AIRequestTraceEvent[] = [];
			const request = () => run(provider, [{ role: 'user', content: prompt }], event => events.push(event));
			globalThis.fetch = async () => { throw new Error(sentinel); };
			await assert.rejects(request());
			globalThis.fetch = async () => new Response(sentinel, { status: 401 });
			await assert.rejects(request());
			globalThis.fetch = async () => new Response('data: ' + sentinel + '\n\n');
			await assert.rejects(request());
			assert.deepEqual(events.map(e => [e.stage, e.status]), [
				['submitted', undefined], ['transportFailed', undefined],
				['submitted', undefined], ['response', 401],
				['submitted', undefined], ['response', 200],
			]);
			assert.equal(JSON.stringify(events).includes(sentinel), false);
		}
	});

	test('cancellation after submission records no fabricated response or server acknowledgement', async () => {
		for (const provider of providers) {
			const events: AIRequestTraceEvent[] = [];
			const cancel = new AbortController();
			globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
			});
			const pending = run(provider, [{ role: 'user', content: prompt }], event => events.push(event), cancel.signal);
			assert.deepEqual(events.map(e => e.stage), ['submitted']);
			cancel.abort();
			await assert.rejects(pending, { name: 'AbortError' });
			await new Promise(resolve => setImmediate(resolve));
			assert.deepEqual(events.map(e => [e.stage, e.cancelled]), [['submitted', undefined], ['transportFailed', true]]);
		}
	});

	test('an observer failure cannot fail or retry the model request', async () => {
		for (const provider of providers) {
			let attempts = 0;
			globalThis.fetch = async () => { attempts++; return response(provider); };
			const result = await run(provider, [{ role: 'user', content: prompt }], event => {
				if (event.stage === 'submitted') { throw new Error(sentinel); }
				return Promise.reject(new Error(sentinel));
			});
			assert.equal(result.text, 'OK');
			assert.equal(attempts, 1);
		}
	});
});
