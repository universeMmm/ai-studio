/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { probeModelCapability, type ModelCapabilityProbe, ModelProbeError } from '../../../src/vs/platform/ai/common/modelCapabilityProbe.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

suite('Model capability probes', () => {
	let saved: typeof globalThis.fetch;
	setup(() => { saved = globalThis.fetch; });
	teardown(() => { globalThis.fetch = saved; });

	const draft: ModelCapabilityProbe = {
		apiType: 'openai', endpoint: 'https://fixture.invalid/v1', credential: 'test-key',
		modelId: 'draft', capability: 'chat', signal: new AbortController().signal,
	};

	test('raw providers cannot bypass keyless binding and blank identifiers are rejected before discovery or chat', async () => {
		let requests = 0;
		globalThis.fetch = async () => { requests++; throw new Error(); };
		const endpoint = 'http://localhost:11434/v1';
		const log = new NullLogService();
		assert.throws(() => new CustomProvider(endpoint, '', 'test', log), /API 密钥/);
		assert.throws(() => new CustomProvider(draft.endpoint, { provider: 'openai', endpoint }, 'test', log), /API 密钥/);
		assert.throws(() => new AnthropicProvider({ provider: 'openai', endpoint }, 'test', endpoint, log), /API 密钥/);
		await assert.rejects(probeModelCapability({ ...draft, modelId: '' }), /模型 ID/);
		await assert.rejects(probeModelCapability({ ...draft, credential: '' }), /API 密钥/);
		await assert.rejects(probeModelCapability({ ...draft, apiType: 'anthropic', capability: 'embeddings' }), /向量/);
		assert.equal(requests, 0);
	});

	test('chat needs nonempty visible text and sends only synthetic input', async () => {
		const requests: { messages: unknown; model: string; tools?: unknown; max_tokens: number }[] = [];
		globalThis.fetch = async (_url, options) => {
			requests.push(JSON.parse(String(options?.body)));
			return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n');
		};
		await probeModelCapability(draft);
		assert.equal(requests.length, 1);
		const [body] = requests;
		assert.deepEqual(body.messages, [{ role: 'user', content: 'Reply with OK.' }]);
		assert.equal(body.model, 'draft');
		assert.equal(body.tools, undefined);
		assert.equal(Object.hasOwn(body, 'stream_options'), false);
		assert.equal(body.max_tokens, 128);
		globalThis.fetch = async () => new Response('data: [DONE]\n\n');
		await assert.rejects(probeModelCapability(draft), /有效响应/);
	});

	test('malformed, credential-bearing or fragment destinations never dispatch or leak through diagnostics', async () => {
		let calls = 0;
		globalThis.fetch = async () => { calls++; throw new Error('not expected'); };
		for (const apiType of ['openai', 'anthropic']) {
			for (const endpoint of ['bad-test-key', 'http://user:test-key@fixture.invalid', draft.endpoint + '#test-key', 'file:///test-key']) {
				await assert.rejects(probeModelCapability({ ...draft, endpoint, apiType }), error => error instanceof ModelProbeError
					&& error.kind === 'invalidInput' && !error.message.includes('test-key') && !JSON.stringify(error).includes('test-key'));
			}
			const controller = new AbortController();
			controller.abort(new Error('test-key'));
			await assert.rejects(probeModelCapability({ ...draft, apiType, signal: controller.signal }),
				error => error instanceof Error && error.name === 'AbortError' && !error.message.includes('test-key'));
		}
		assert.equal(calls, 0);
	});

	test('one draft probe distinguishes HTTP authentication, model, protocol, timeout, overload and quota failures without echoed text', async () => {
		for (const apiType of ['openai', 'anthropic']) {
			for (const [status, kind] of [[401, 'authentication'], [403, 'authentication'], [404, 'modelNotFound'], [400, 'protocol'],
				[405, 'protocol'], [408, 'timeout'], [429, 'rateLimit'], [503, 'unavailable']] as const) {
				let requests = 0;
				globalThis.fetch = async () => {
					requests++;
					return new Response('stream_options test-key', { status });
				};
				await assert.rejects(probeModelCapability({ ...draft, apiType }), error => error instanceof ModelProbeError
					&& error.kind === kind && error.status === status && !error.message.includes('test-key'));
				assert.equal(requests, 1);
			}
		}
	});

	test('HTTP success does not mask streaming errors, wrong protocol, partial replies or output truncation', async () => {
		for (const apiType of ['openai', 'anthropic']) {
			const content = apiType === 'anthropic' ? { type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } } : { choices: [{ delta: { content: 'OK' } }] };
			const wrongProtocol = apiType === 'anthropic' ? { choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] } : { type: 'message_stop' };
			const truncated = apiType === 'anthropic' ? [{ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, { type: 'message_stop' }]
				: [{ choices: [{ delta: {}, finish_reason: 'length' }] }];
			for (const [events, kind] of [
				[[content], 'protocol'], [[wrongProtocol], 'protocol'], [[content, ...truncated], 'protocol'],
				[[{ type: 'error', error: { type: 'authentication_error', message: 'test-key' } }], 'authentication'],
				[[{ error: { code: 'model_not_found', message: 'test-key' } }], 'modelNotFound'],
				[[{ error: { code: 'rate_limit_exceeded', message: 'test-key' } }], 'rateLimit'],
			] as const) {
				globalThis.fetch = async () => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
				await assert.rejects(probeModelCapability({ ...draft, apiType }), error => error instanceof ModelProbeError
					&& error.kind === kind && error.status === 200 && !error.message.includes('test-key'));
			}
		}
	});

	test('tool support requires one complete, correctly named, valid synthetic call', async () => {
		let name = 'connection_test';
		let args = '{"value":"ok"}';
		let requests = 0;
		globalThis.fetch = async (_url, options) => {
			requests++;
			const body: { tools: { function: { name: string } }[] } = JSON.parse(String(options?.body));
			assert.deepEqual(body.tools.map(tool => tool.function.name), ['connection_test']);
			const call = { index: 0, id: 'id', function: { name, arguments: args } };
			const event = { choices: [{ delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] };
			return new Response('data: ' + JSON.stringify(event) + '\n\n');
		};
		const test = () => probeModelCapability({ ...draft, capability: 'tools' });
		await test();
		args = '{broken';
		await assert.rejects(test(), /工具调用/);
		args = '{"value":"ok","unexpected":"test-key"}';
		await assert.rejects(test(), /工具调用/);
		name = 'read_file';
		args = '{"value":"ok"}';
		await assert.rejects(test(), /工具调用/);
		assert.equal(requests, 4);
	});

	test('embeddings verify the actual index endpoint and validate vector shape independently', async () => {
		globalThis.fetch = async (url, init) => {
			assert.equal(String(url), draft.endpoint + '/embeddings');
			assert.deepEqual(JSON.parse(String(init?.body)), { model: 'text-embedding-3-small', input: ['test'] });
			return Response.json({ data: [{ embedding: [0.4, 0.8] }] });
		};
		await probeModelCapability({ ...draft, capability: 'embeddings' });
		for (const embedding of [[], ['bad'], [null]]) {
			globalThis.fetch = async () => Response.json({ data: [{ embedding }] });
			await assert.rejects(probeModelCapability({ ...draft, capability: 'embeddings' }), /有效响应/);
		}
	});

	test('timeout and cancellation abort the stream and provider errors never echo secrets', async () => {
		const signals: AbortSignal[] = [];
		globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
			const signal = init!.signal!;
			signals.push(signal);
			signal.addEventListener('abort', () => reject(signal.reason), { once: true });
		});
		await assert.rejects(probeModelCapability({ ...draft, timeoutMs: 25 }), /超时/);
		const controller = new AbortController();
		const pending = probeModelCapability({ ...draft, signal: controller.signal });
		controller.abort();
		await assert.rejects(pending, { name: 'AbortError' });
		await assert.rejects(probeModelCapability({ ...draft, signal: controller.signal }), { name: 'AbortError' });
		assert.deepEqual(signals.map(signal => signal.aborted), [true, true]);
		globalThis.fetch = async () => new Response('test-key', { status: 400 });
		await assert.rejects(probeModelCapability(draft), error => error instanceof Error && !error.message.includes('test-key'));
	});
});
