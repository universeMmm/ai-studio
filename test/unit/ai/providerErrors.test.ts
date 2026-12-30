/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import { AIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IAIKeychainService } from '../../../src/vs/platform/ai/browser/credentialService.js';
import type { IAIProvider } from '../../../src/vs/platform/ai/common/aiProvider.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { ModelConnectionError } from '../../../src/vs/platform/ai/common/modelTransport.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { createTestAgent } from './helpers/testMocks.js';

const key = 'synthetic-credential-314';
const prompt = 'synthetic-private-project-input-943';
const echo = key + ' ' + prompt;
const endpoint = 'https://fixture.invalid/v1';
const options = { model: 'fixture', maxTokens: 100, temperature: 0, thinking: false, cacheSystemPrompt: false, maxContextTokens: 1000 };

function assertRedacted(value: unknown) {
	const summary = [String(value), value instanceof Error ? value.stack : '', JSON.stringify(value)].join(' ');
	assert.equal(summary.includes(key), false, 'credential leaked into a diagnostic');
	assert.equal(summary.includes(prompt), false, 'user content leaked into a diagnostic');
}

function stream(provider: IAIProvider) {
	return collectAgentTurn(provider, [{ role: 'user', content: prompt }], [], options, new AbortController().signal);
}

function complete(provider: IAIProvider) {
	return new Promise<string>((resolve, reject) => {
		provider.streamCompletion(prompt, '', { filePath: '/sample.ts', languageId: 'typescript', content: '', cursorLine: 1, cursorColumn: 1 },
			{ maxTokens: 20, temperature: 0, stopSequences: [] }, { onToken() { }, onError: reject, onDone: resolve });
	});
}

const event = (data: unknown) => new Response('data: ' + JSON.stringify(data) + '\n\n');

suite('Provider diagnostic redaction', () => {
	let saved: typeof globalThis.fetch;
	let log: NullLogService;
	let providers: IAIProvider[];
	let logs: unknown[];
	setup(() => {
		saved = globalThis.fetch;
		logs = [];
		log = new NullLogService();
		log.error = (...args: unknown[]) => { logs.push(...args); };
		providers = [new CustomProvider(endpoint, key, 'fixture', log), new AnthropicProvider(key, 'fixture', endpoint, log)];
	});
	teardown(() => {
		globalThis.fetch = saved;
		providers.forEach(provider => provider.dispose());
		log.dispose();
		logs.forEach(assertRedacted);
	});

	test('both protocols redact HTTP error bodies in chat, completion and embedding diagnostics', async () => {
		for (const status of [400, 401, 403, 404, 413, 422, 429, 502]) {
			globalThis.fetch = async () => new Response(echo, { status });
			const validate = (error: unknown) => {
				assertRedacted(error);
				assert.ok(error instanceof Error && error.message.includes(String(status)));
				assert.equal(error instanceof ModelConnectionError, [401, 403, 404, 502].includes(status));
				assert.equal(error instanceof ExpectedError, [400, 413, 422].includes(status));
				return true;
			};
			for (const provider of providers) {
				await assert.rejects(stream(provider), validate);
				await assert.rejects(complete(provider), validate);
			}
			await assert.rejects(providers[0].embed([prompt]), validate);
		}
	});

	test('both protocols suppress SSE messages, unknown stop reasons and malformed JSON excerpts', async () => {
		const validate = (error: unknown) => { assertRedacted(error); return true; };
		for (const provider of providers) {
			for (const type of ['invalid_request_error', 'invalid_api_key', 'overloaded_error', echo]) {
				globalThis.fetch = async () => event({ type: 'error', error: { type, message: echo } });
				await assert.rejects(stream(provider), validate);
				await assert.rejects(complete(provider), validate);
			}
			globalThis.fetch = async () => new Response('data: ' + echo + '\n\n');
			await assert.rejects(stream(provider), /数据格式无效/);
			await assert.rejects(complete(provider), /数据格式无效/);
			globalThis.fetch = async () => event(provider.id === 'openai'
				? { choices: [{ delta: {}, finish_reason: echo }] }
				: { type: 'message_delta', delta: { stop_reason: echo } });
			await assert.rejects(stream(provider), validate);
		}
		globalThis.fetch = async () => new Response(echo);
		await assert.rejects(providers[0].embed([prompt]), /数据格式无效/);
	});

	test('inline completions still deliver successful streamed text with both protocols', async () => {
		for (const provider of providers) {
			const messages = provider.id === 'openai'
				? ['data: {"choices":[{"delta":{"content":"完成"}}]}', 'data: [DONE]']
				: ['data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"完成"}}', 'data: {"type":"message_stop"}'];
			globalThis.fetch = async () => new Response(messages.join('\r\n\r\n'));
			assert.equal(await complete(provider), '完成');
		}
	});

	test('context limits remain actionable and never trigger compatibility retries, including echoed request options', async () => {
		for (const provider of providers) {
			let attempts = 0;
			globalThis.fetch = async () => {
				attempts++;
				return new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: echo + ' stream_options' } }), { status: 400 });
			};
			const validate = (error: unknown) => {
				assertRedacted(error);
				assert.ok(error instanceof ExpectedError && error.message.includes('上下文'));
				return true;
			};
			await assert.rejects(stream(provider), validate);
			assert.equal(attempts, 1);
			globalThis.fetch = async () => event({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long ' + echo } });
			await assert.rejects(stream(provider), validate);
		}
	});

	test('OpenAI retries once without optional stream options without logging the provider response', async () => {
		for (const status of [400, 422]) {
			const optionsSent: boolean[] = [];
			globalThis.fetch = async (_url, init) => {
				optionsSent.push(!!JSON.parse(String(init?.body)).stream_options);
				return optionsSent.length === 1
					? new Response('unknown parameter include_usage ' + echo, { status })
					: event({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] });
			};
			assert.equal((await stream(providers[0])).text, 'OK');
			assert.deepEqual(optionsSent, [true, false]);
		}
	});

	test('agent steps and logs do not echo untrusted SSE text, while rate limiting still retries', async () => {
		const config = new TestConfigurationService({ 'ai.apiType': 'openai', 'ai.modelId': 'fixture', 'ai.apiBase': endpoint });
		const extensions = new StudioLLMProviderService();
		const service = new AIModelService(config, log, { onDidChangeApiKey: Event.None, getApiKey: async () => key } as IAIKeychainService, extensions);
		const agent = createTestAgent({ aiModelService: service, logService: log });
		try {
			let requests = 0;
			globalThis.fetch = async () => event({ error: { type: ++requests === 1 ? 'rate_limit_error' : 'invalid_request_error', message: echo } });
			await agent.run(prompt);
			assert.equal(requests, 2);
			const failure = agent.steps.find(step => step.type === 'error');
			assert.ok(failure);
			assertRedacted(failure.content);
			assert.equal(failure.code, undefined);
			assert.match(failure.content, /输入内容/);
		} finally {
			agent.dispose();
			service.dispose(); extensions.dispose();
			config.onDidChangeConfigurationEmitter.dispose();
		}
	});
});
