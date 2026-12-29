/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { chatModelPlan } from '../../../src/vs/platform/ai/common/modelPlan.js';
import { resolveProjectModel } from '../../../src/vs/platform/ai/common/projectModel.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import type { IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

suite('Built-in chat model comparison plan', () => {
	const endpoint = 'https://fixture.invalid/team/v1';
	const group = (name: string, modelId: string, contextWindowTokens: number) => ({
		name, vendor: 'ai-studio', settings: { [name]: { modelId, apiType: 'openai', endpoint, contextWindowTokens } },
	});
	const groups = [group('Main', 'current', 96000), group('Alt', 'gpt-5', 24000)];
	let config: TestConfigurationService;
	setup(() => {
		config = new TestConfigurationService({
			'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.modelId': 'current', 'ai.modelName': 'Main',
		});
	});
	teardown(() => config.onDidChangeConfigurationEmitter.dispose());
	const plan = (preferred?: string, vision = false) =>
		chatModelPlan(config, resolveProjectModel(config, groups, preferred, vision), preferred);

	test('mirrors user, saved project, vision fallback and unavailable preferences without selecting a model', async () => {
		const current = plan();
		assert.deepEqual(current, {
			provider: 'openai', url: endpoint + '/chat/completions', source: 'user', cache: false, contextTokens: 96000,
			fields: { model: 'current', max_tokens: 16000, temperature: 0, stream: true },
		});
		assert.deepEqual(plan('current'), { ...current, source: 'project' });
		assert.deepEqual(plan('unknown'), { ...current, source: 'fallback' });
		assert.deepEqual(plan('gpt-5', true), { ...current, source: 'fallback' });
		assert.deepEqual(plan('gpt-5'), {
			...current, source: 'project', contextTokens: 24000, fields: { model: 'gpt-5', max_completion_tokens: 6000, stream: true },
		});
		await config.setUserConfiguration('ai.modelContextTokens', 48000);
		await config.setUserConfiguration('ai.chat.maxTokens', 9000);
		await config.setUserConfiguration('ai.reasoningEffort', 'high');
		assert.deepEqual(plan('gpt-5'), {
			...current, source: 'project', contextTokens: 48000, fields: { model: 'gpt-5', max_completion_tokens: 9000, stream: true, reasoning_effort: 'high' },
		});
		assert.equal(config.getValue('ai.modelId'), 'current');
	});

	test('rejects stale, unbound or inconsistent selections and honors a model policy fallback', async () => {
		const selected = resolveProjectModel(config, groups, 'gpt-5');
		const current = resolveProjectModel(config, groups);
		assert.equal(chatModelPlan(config, JSON.parse(JSON.stringify(selected)), 'gpt-5'), undefined);
		assert.equal(chatModelPlan(config, selected), undefined);
		assert.equal(chatModelPlan(config, { ...selected, modelId: 'other' }, 'other'), undefined);
		assert.equal(chatModelPlan(config, { ...selected, modelWindow: undefined }, 'gpt-5'), undefined);
		assert.equal(chatModelPlan(config, { ...selected, reason: 'vision' }, 'gpt-5'), undefined);
		assert.equal(chatModelPlan(config, { ...current, reason: 'vision' }), undefined);
		assert.equal(chatModelPlan(config, current, 'gpt-5'), undefined);
		assert.equal(chatModelPlan(config, { ...current, modelId: 'other' }), undefined);
		const inspect = config.inspect.bind(config);
		config.inspect = <T>(key: string) => ({ ...inspect<T>(key), policyValue: key === 'ai.modelId' ? inspect<T>(key).userValue : undefined });
		assert.equal(plan('gpt-5')?.source, 'fallback');
		assert.equal(chatModelPlan(config, selected, 'gpt-5'), undefined);
		config.inspect = inspect;
		await config.setUserConfiguration('ai.apiBase', endpoint + '/other');
		assert.equal(chatModelPlan(config, selected, 'gpt-5'), undefined);
		assert.equal(chatModelPlan(config, current), undefined);
		assert.equal(plan('gpt-5')?.source, 'fallback');
		assert.equal(plan('gpt-5')?.url, endpoint + '/other/chat/completions');
	});

	test('does not inspect credentials, use workspace connection settings, or forward provider errors', () => {
		const inspect = config.inspect.bind(config);
		const keys = new Set<string>();
		config.inspect = <T>(key: string): IConfigurationValue<T> => {
			keys.add(key);
			return { ...inspect<T>(key), workspaceValue: 'https://PRIVATE.invalid' as T };
		};
		const result = plan('gpt-5');
		assert.equal(result?.url, endpoint + '/chat/completions');
		assert.ok(![...keys].some(key => /key|secret|credential/i.test(key)));
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
		config.inspect = () => { throw new Error('PRIVATE'); };
		assert.equal(chatModelPlan(config, { modelId: 'current' }), undefined);
	});

	test('does not normalize ambiguous endpoints, invalid values or unsupported providers into real routes', async () => {
		for (const invalid of [endpoint + '?', endpoint + '?token=PRIVATE', endpoint + '#', 'https://user:PRIVATE@fixture.invalid',
			'https://@fixture.invalid', 'http:/example.invalid', 'http:\\\\fixture.invalid', 'file:///tmp', 'not a url', '\n' + endpoint, 42]) {
			await config.setUserConfiguration('ai.apiBase', invalid);
			assert.equal(plan(), undefined);
		}
		await config.setUserConfiguration('ai.apiBase', endpoint);
		for (const provider of ['extension', 'invalid', false]) {
			await config.setUserConfiguration('ai.apiType', provider);
			assert.equal(plan(), undefined);
		}
		await config.setUserConfiguration('ai.apiType', 'openai');
		for (const model of ['', '   ', 'bad\0id', '\uD800', 'https://fixture.invalid']) {
			await config.setUserConfiguration('ai.modelId', model);
			assert.equal(plan(), undefined);
		}
		await config.setUserConfiguration('ai.modelId', 'current');
		for (const output of [0, -5, Infinity, '1000']) {
			await config.setUserConfiguration('ai.chat.maxTokens', output);
			assert.equal(plan(), undefined);
		}
		await config.setUserConfiguration('ai.chat.maxTokens', 4096);
		await config.setUserConfiguration('ai.reasoningEffort', 'invalid');
		assert.equal(plan(), undefined);
	});

	test('matches both real serializers, final URLs, reasoning parameters, cache header and usage retry without sending a request', async () => {
		const previous = globalThis.fetch;
		const log = new NullLogService();
		try {
			for (const [provider, model, base, effort] of [
				['openai', 'current', '', 'high'],
				['openai', 'gpt-5-mini', endpoint + '///', 'low'],
				['openai', 'deepseek-chat', endpoint, 'high'],
				['openai', 'other', 'https://api.deepseek.com', 'medium'],
				['anthropic', 'claude-opus-4-7', '', 'medium'],
				['anthropic', 'claude-sonnet-4-6', endpoint + '/', 'low'],
				['anthropic', 'other', 'http://127.0.0.1:11434/team', 'high'],
			] as const) {
				await config.setUserConfiguration('ai.apiType', provider);
				await config.setUserConfiguration('ai.apiBase', base);
				await config.setUserConfiguration('ai.modelId', model);
				await config.setUserConfiguration('ai.reasoningEffort', effort);
				const result = plan();
				assert.ok(result);
				assert.ok(Object.isFrozen(result) && Object.isFrozen(result.fields));
				if (result.fields.thinking) { assert.ok(Object.isFrozen(result.fields.thinking)); }
				const openAI = provider === 'openai';
				const client = openAI ? new CustomProvider(base || 'https://api.openai.com/v1', 'PRIVATE', model, log)
					: new AnthropicProvider('PRIVATE', model, base, log);
				const requests: { url: string; fields: Record<string, unknown>; cache: boolean }[] = [];
				globalThis.fetch = async (url, init) => {
					const fields = JSON.parse(String(init?.body));
					for (const key of ['messages', 'system', 'tools', 'stream_options']) { delete fields[key]; }
					requests.push({ url: String(url), fields, cache: new Headers(init?.headers).has('anthropic-beta') });
					if (openAI && requests.length === 1) { return new Response('unknown stream_options', { status: 422 }); }
					return new Response(openAI
						? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
				};
				try {
					await collectAgentTurn(client, [{ role: 'user', content: 'PRIVATE' }], [{
						name: 'PRIVATE_TOOL', description: 'PRIVATE', input_schema: { type: 'object', properties: {}, required: [] },
					}], {
						model, reasoningEffort: effort, temperature: 0, maxTokens: 16000, thinking: false, cacheSystemPrompt: true, maxContextTokens: 128000,
					}, new AbortController().signal);
				} finally { client.dispose(); }
				assert.equal(requests.length, openAI ? 2 : 1);
				for (const actual of requests) {
					assert.deepEqual(actual, { url: result.url, fields: result.fields, cache: result.cache });
				}
				assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
			}
		} finally {
			globalThis.fetch = previous;
			log.dispose();
		}
	});
});
