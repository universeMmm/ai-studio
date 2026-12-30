/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 * AI Studio — provider initialization and reconfiguration.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { ConfigurationTarget } from '../../../src/vs/platform/configuration/common/configuration.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import { studioLLMKey, type StudioLLMModel, type StudioLLMProvider } from '../../../src/vs/platform/ai/common/llmProvider.js';
import { AIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IAIKeychainService } from '../../../src/vs/platform/ai/browser/credentialService.js';
import type { AICredentialTarget } from '../../../src/vs/platform/ai/common/aiSecurityConfiguration.js';
import { selectAIModel } from '../../../src/vs/platform/ai/common/modelSelection.js';
import { probeModelCapability } from '../../../src/vs/platform/ai/common/modelCapabilityProbe.js';
import { ModelConnectionError } from '../../../src/vs/platform/ai/common/modelTransport.js';
import { resolveProjectModel, type ProjectModelRoute } from '../../../src/vs/platform/ai/common/projectModel.js';
import type { AIRequestOptions } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { createTestAgent } from './helpers/testMocks.js';

suite('AIModelService initialization', () => {
	let service: AIModelService;
	let extensions: StudioLLMProviderService;
	let config: TestConfigurationService;
	let keys: DeferredPromise<string>[];
	let keyTargets: AICredentialTarget[];
	let changedKey: Emitter<void>;
	let originalFetch: typeof globalThis.fetch;
	const options = { model: 'fixture', maxTokens: 50, temperature: 0, thinking: false, cacheSystemPrompt: false, maxContextTokens: 1000 };

	setup(() => {
		originalFetch = globalThis.fetch;
		config = new TestConfigurationService({ 'ai.apiType': 'openai', 'ai.modelId': 'fixture', 'ai.apiBase': 'https://first.invalid' });
		keys = [];
		keyTargets = [];
		changedKey = new Emitter<void>();
		extensions = new StudioLLMProviderService();
		service = new AIModelService(config, new NullLogService(), {
			onDidChangeApiKey: changedKey.event,
			getApiKey(target: AICredentialTarget) {
				keyTargets.push(target);
				const result = new DeferredPromise<string>();
				keys.push(result);
				return result.p;
			},
		} as IAIKeychainService, extensions);
	});

	teardown(() => {
		service.dispose();
		extensions.dispose();
		changedKey.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
		globalThis.fetch = originalFetch;
	});

	function fireConfigurationChange(...keys: string[]): void {
		const affectedKeys = new Set(keys);
		config.onDidChangeConfigurationEmitter.fire({
			source: ConfigurationTarget.USER_LOCAL, affectedKeys, change: { keys, overrides: [] },
			affectsConfiguration: key => affectedKeys.has(key),
		});
	}

	function send(overrides?: Partial<AIRequestOptions>): Promise<string> {
		return new Promise((resolve, reject) => {
			service.streamChat([{ role: 'user', content: 'ping' }], [], { ...options, ...overrides }, {
				onToken() { }, onToolUse() { }, onToolResult() { }, onDone: resolve, onError: reject,
			});
		});
	}

	const chatReply = () => new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n');

	function preferred(modelId = 'gpt-5.2'): ProjectModelRoute {
		const settings = { modelId, endpoint: serviceEndpoint(), apiType: service.currentProviderId };
		const { projectModel } = resolveProjectModel(config, [{ vendor: 'ai-studio', name: 'Project', settings: { Project: settings } }], modelId);
		assert.ok(projectModel);
		return projectModel;
	}

	function serviceEndpoint(): string { return config.getValue<string>('ai.apiBase')!; }

	const extensionModel = { id: 'fixture', name: 'Shared model', contextWindowTokens: 8000 };
	function register(target: string, overrides: Partial<StudioLLMProvider> = {}) {
		const definition = { id: 'chat', target, label: 'Catalog', capabilities: { tools: true, embeddings: true } };
		const owner = 'fixture.provider';
		const calls: string[] = [];
		const registration = extensions.register(owner, definition, {
			async provideModels() { return [extensionModel]; },
			async provideChatResponse(request, output) {
				calls.push(request.model);
				output.report({ kind: 'text', text: 'ok' });
				return 'end_turn';
			},
			async provideEmbeddings() { calls.push('embedding'); return [[1]]; },
			...overrides,
		});
		return { key: studioLLMKey(owner, definition), registration, calls };
	}

	async function chooseExtension(key: string) {
		await config.setUserConfiguration('ai.apiType', 'extension');
		await config.setUserConfiguration('ai.apiBase', key);
		fireConfigurationChange('ai.apiType', 'ai.apiBase');
	}

	test('pending discovery adopts the editor refresh without rerouting a request or reading built-in credentials', async () => {
		const first = new DeferredPromise<readonly StudioLLMModel[]>();
		let count = 0;
		const a = register('primary', { async provideModels() { return ++count === 1 ? first.p : [extensionModel]; } });
		await chooseExtension(a.key);
		const pending = send();
		await extensions.discover(extensions.get(a.key)!, new AbortController().signal);
		assert.strictEqual(await pending, 'end_turn');
		await first.complete([]);
		await keys[0].complete('stale');
		assert.strictEqual(service.connectionState, 'configured');
		assert.strictEqual(service.supportsTools(), true);
		assert.deepStrictEqual(a.calls, ['fixture']);
		assert.strictEqual(keys.length, 1);
	});

	test('a waiting embedding cannot cross an extension or service target change', async () => {
		const first = new DeferredPromise<readonly StudioLLMModel[]>();
		const a = register('one', { provideModels: () => first.p });
		const b = register('two');
		const original = assert.rejects(service.embed(['private']), /连接已更改/);
		await chooseExtension(a.key);
		await original;
		const pending = assert.rejects(service.embed(['private']), /连接已更改/);
		await chooseExtension(b.key);
		await pending;
		await first.complete([extensionModel]);
		await keys[0].complete('stale');
		assert.deepStrictEqual(a.calls, []);
		assert.deepStrictEqual(b.calls, []);
		assert.deepStrictEqual(await service.embed(['new input']), [[1]]);
		assert.deepStrictEqual(b.calls, ['embedding']);
	});

	test('a pinned continuation refuses a replacement with the same model ID and refuses a renewed registration', async () => {
		const a = register('one');
		const b = register('two');
		await chooseExtension(a.key);
		await keys[0].complete('stale');
		const connection = service.connection;
		await send({ connection });
		await chooseExtension(b.key);
		await assert.rejects(send({ connection }), /连接已更改/);
		assert.deepStrictEqual(b.calls, []);
		const connectionB = service.connection;
		b.registration.dispose();
		assert.strictEqual(service.connectionState, 'unavailable');
		assert.strictEqual(service.currentModelId, 'fixture');
		await assert.rejects(send(), /扩展模型不可用/);
		const replacement = register('two');
		await assert.rejects(send({ connection: connectionB }), /连接已更改/);
		assert.deepStrictEqual(replacement.calls, []);
		await send();
		assert.deepStrictEqual(replacement.calls, ['fixture']);
		assert.strictEqual(keys.length, 1);
	});

	test('a project stream uses its saved model and effort without changing concurrent chat, completion or connection health', async () => {
		const route = preferred();
		const response = new DeferredPromise<Response>();
		const bodies: Record<string, unknown>[] = [];
		globalThis.fetch = async (url, init) => {
			assert.strictEqual(String(url), 'https://first.invalid/chat/completions');
			assert.strictEqual(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-key');
			const body = JSON.parse(String(init?.body));
			bodies.push(body);
			return body.model === route.modelId ? response.p : chatReply();
		};
		await keys[0].complete('fixture-key');
		const pending = send({ projectModel: route, model: route.modelId, reasoningEffort: 'high' });
		await send({ model: 'untrusted-name', reasoningEffort: 'high' });
		await new Promise<string>((resolve, reject) => {
			service.streamCompletion('', '', {
				filePath: 'a.ts', languageId: 'typescript', content: '', cursorLine: 1, cursorColumn: 1,
			}, { maxTokens: 10, temperature: 0, stopSequences: [] }, { onToken() { }, onDone: resolve, onError: reject });
		});
		assert.deepStrictEqual(bodies.map(body => body.model), ['gpt-5.2', 'fixture', 'fixture']);
		assert.strictEqual(bodies[0].reasoning_effort, 'high');
		assert.strictEqual(bodies[0].max_completion_tokens, options.maxTokens);
		assert.strictEqual(bodies[1].reasoning_effort, undefined);
		assert.strictEqual(bodies[1].max_tokens, options.maxTokens);
		await response.complete(new Response('', { status: 404 }));
		await assert.rejects(pending, ModelConnectionError);
		assert.strictEqual(service.currentModelId, 'fixture');
		assert.strictEqual(service.connectionState, 'configured');
		assert.strictEqual(service.hasChatResponse, true);
		assert.strictEqual(keys.length, 1);
	});

	test('a project route cannot be copied or dispatched to a replacement connection while credentials are pending', async () => {
		let requests = 0;
		globalThis.fetch = async () => { requests++; return chatReply(); };
		const projectModel = preferred();
		const pending = send({ projectModel });
		await config.setUserConfiguration('ai.apiBase', 'https://first.invalid/other');
		fireConfigurationChange('ai.apiBase');
		await keys[1].complete('new-key');
		await assert.rejects(pending, /连接已更改/);
		await keys[0].complete('stale-key');
		await assert.rejects(send({ projectModel: { ...preferred() } }), /连接已更改/);
		assert.strictEqual(requests, 0);
		await send({ projectModel: preferred() });
		assert.strictEqual(requests, 1);
	});

	test('Anthropic uses its project model with only the current authorized keyless connection', async () => {
		const endpoint = 'http://127.0.0.1:11434/anthropic';
		await config.setUserConfiguration('ai.apiType', 'anthropic');
		await config.setUserConfiguration('ai.apiBase', endpoint);
		await config.setUserConfiguration('ai.keylessEndpoint', { provider: 'anthropic', endpoint });
		fireConfigurationChange('ai.apiType', 'ai.apiBase', 'ai.keylessEndpoint');
		await keys[0].complete('old-key');
		const route = preferred('claude-sonnet-4-6');
		const models: string[] = [];
		globalThis.fetch = async (url, init) => {
			assert.strictEqual(String(url), endpoint + '/v1/messages');
			assert.strictEqual(new Headers(init?.headers).has('x-api-key'), false);
			const body = JSON.parse(String(init?.body));
			models.push(body.model);
			assert.strictEqual(body.output_config?.effort, body.model === route.modelId ? 'high' : undefined);
			return new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\n'
				+ 'data: {"type":"message_delta","delta":{"stop_reason":"stop_sequence"}}\n\n'
				+ 'data: {"type":"message_stop"}\n\n');
		};
		await send({ projectModel: route, model: route.modelId, reasoningEffort: 'high' });
		assert.strictEqual(service.hasChatResponse, false);
		assert.strictEqual(await send(), 'stop_sequence');
		assert.strictEqual(service.hasChatResponse, true);
		assert.deepStrictEqual(models, [route.modelId, 'fixture']);
		assert.strictEqual(keys.length, 1);
	});

	test('an unconfigured model is an expected error and preserves the draft recovery code on the terminal step', async () => {
		await keys[0].complete('');
		await assert.rejects(send(), ExpectedError);
		const log = new NullLogService();
		const errors: unknown[] = [];
		log.error = message => { errors.push(message); };
		const agent = createTestAgent({ aiModelService: service, logService: log });
		try {
			await agent.run('unsent draft');
			assert.strictEqual(agent.status, 'error');
			assert.deepStrictEqual(agent.steps.filter(step => step.type === 'error').map(step => step.code), ['studio.modelConnection']);
			assert.deepStrictEqual(errors, []);
		} finally { agent.dispose(); log.dispose(); }
	});

	test('agent recovery uses authenticated transport failures, not an untrusted message or a retry that succeeded', async () => {
		await keys[0].complete('key');
		const agent = createTestAgent({ aiModelService: service });
		try {
			for (const status of [401, 403, 404, 400]) {
				globalThis.fetch = async () => new Response('studio.modelConnection API 401 echoed-data', { status });
				await agent.run('test draft');
				const failed = agent.steps.filter(step => step.type === 'error');
				assert.strictEqual(failed.length, 1);
				assert.strictEqual(failed[0].code, status === 400 ? undefined : 'studio.modelConnection');
				assert.ok(!failed[0].content.includes('echoed-data'));
			}
			let attempts = 0;
			globalThis.fetch = async () => ++attempts === 1 ? new Response('try again', { status: 503 }) : chatReply();
			await agent.run('retry');
			assert.strictEqual(attempts, 2);
			assert.strictEqual(agent.status, 'stopped');
			assert.deepStrictEqual(agent.steps.filter(step => step.isRetry).map(step => step.type), ['thought']);
			assert.strictEqual(agent.steps.some(step => step.code), false);
			assert.strictEqual(service.connectionState, 'configured');
			attempts = 0;
			globalThis.fetch = async () => {
				if (++attempts === 1) { throw new TypeError('fetch failed'); }
				return new Response('unauthorized', { status: 401 });
			};
			await agent.run('retry failed');
			assert.deepStrictEqual(agent.steps.map(step => step.isRetry ? 'retry' : step.code ?? step.type), ['thought', 'retry', 'studio.modelConnection']);
		} finally { agent.dispose(); }
	});

	test('the picker and editor keep the provider disconnected until local approval and the new ID agree', async () => {
		const endpoint = 'http://127.0.0.1:11434/v1';
		const approval = { provider: 'openai', endpoint };
		await keys[0].complete('old-key');
		const events: string[] = [];
		const requests: string[] = [];
		globalThis.fetch = async (url, init) => {
			assert.strictEqual(new Headers(init?.headers).has('Authorization'), false);
			requests.push(String(url));
			return chatReply();
		};
		config.updateValue = async (key, value) => {
			await config.setUserConfiguration(key, value);
			fireConfigurationChange(key);
			events.push(key);
			if (key === 'ai.apiBase') {
				assert.strictEqual(service.currentModelId, '');
				await assert.rejects(send(), ExpectedError);
				assert.deepStrictEqual(requests, []);
			}
		};
		const selection = { name: 'Local', apiType: 'openai', endpoint, modelId: 'local', keylessEndpoint: approval };
		await Promise.all([selectAIModel(config, selection), selectAIModel(config, selection)]);
		assert.strictEqual(service.currentModelId, 'local');
		assert.deepStrictEqual(events, ['ai.modelId', 'ai.apiBase', 'ai.keylessEndpoint', 'ai.modelName', 'ai.modelId']);
		assert.strictEqual(keys.length, 1);
		await send();
		assert.deepStrictEqual(requests, [endpoint + '/chat/completions']);
	});

	test('a failed selection restores the original endpoint before reactivating the previous model', async () => {
		const endpoint = 'http://localhost:11434/v1';
		let fail = true;
		config.updateValue = async (key, value) => {
			if (key === 'ai.keylessEndpoint' && fail) {
				fail = false;
				throw new Error('settings unavailable');
			}
			await config.setUserConfiguration(key, value);
			fireConfigurationChange(key);
		};
		await assert.rejects(selectAIModel(config, { name: 'Local', apiType: 'openai', endpoint, modelId: 'local',
			keylessEndpoint: { provider: 'openai', endpoint } }), /settings unavailable/);
		assert.strictEqual(service.currentModelId, 'fixture');
		assert.strictEqual(config.getValue('ai.apiBase'), 'https://first.invalid');
		assert.strictEqual(config.getValue('ai.keylessEndpoint'), undefined);
		assert.deepStrictEqual(keyTargets.map(target => target.origin), ['https://first.invalid', 'https://first.invalid']);
	});

	test('local keyless chat and embeddings skip the keychain and omit auth only until the endpoint changes', async () => {
		const endpoint = 'http://127.0.0.1:11434/v1';
		const requests: string[] = [];
		globalThis.fetch = async (url, options) => {
			requests.push(String(url));
			const headers = new Headers(options?.headers);
			assert.strictEqual(headers.has('authorization'), false);
			assert.strictEqual(headers.has('x-api-key'), false);
			assert.strictEqual(options?.credentials, 'omit');
			assert.strictEqual(options?.redirect, 'error');
			return String(url).endsWith('/embeddings') ? Response.json({ data: [{ embedding: [1, 2] }] }) : chatReply();
		};
		await config.setUserConfiguration('ai.apiBase', endpoint);
		await config.setUserConfiguration('ai.keylessEndpoint', { provider: 'openai', endpoint });
		fireConfigurationChange('ai.keylessEndpoint');
		await keys[0].complete('stale-key');
		assert.strictEqual(service.connectionState, 'configured');
		assert.strictEqual(await send(), 'end_turn');
		const connection = service.connection;
		changedKey.fire();
		assert.strictEqual(service.connection, connection);
		assert.strictEqual(service.hasChatResponse, true);
		assert.deepStrictEqual(await service.embed(['ping']), [[1, 2]]);
		assert.strictEqual(keys.length, 1);
		for (const target of [endpoint + '/other', 'http://127.0.0.1:11435/v1', 'https://remote.invalid']) {
			await config.setUserConfiguration('ai.apiBase', target);
			fireConfigurationChange('ai.apiBase');
			await keys.at(-1)!.complete('  ');
			await assert.rejects(send(), /模型设置/);
			assert.strictEqual(service.connectionState, 'unconfigured');
		}
		assert.deepStrictEqual(requests, [endpoint + '/chat/completions', endpoint + '/embeddings']);
	});

	test('a workspace or remote user cannot approve keyless access and a blank model never becomes ready', async () => {
		const endpoint = 'http://localhost:11434/v1';
		const approval = { provider: 'openai', endpoint };
		await config.setUserConfiguration('ai.apiBase', endpoint);
		const inspect = config.inspect.bind(config);
		config.inspect = <T>(key: string) => key === 'ai.keylessEndpoint'
			? { userValue: approval as T, userRemoteValue: approval as T, workspaceValue: approval as T, value: approval as T }
			: inspect<T>(key);
		fireConfigurationChange('ai.apiBase');
		await keys[1].complete('');
		await assert.rejects(send(), /模型设置/);
		assert.strictEqual(service.connectionState, 'unconfigured');
		config.inspect = inspect;
		await config.setUserConfiguration('ai.keylessEndpoint', approval);
		await config.setUserConfiguration('ai.modelId', '  ');
		fireConfigurationChange('ai.modelId');
		await assert.rejects(send(), /模型设置/);
		assert.strictEqual(service.connectionState, 'unconfigured');
	});

	test('only completed nonempty default chats count as a reply and the evidence expires with the connection', async () => {
		let confirmations = 0;
		service.onDidReceiveFirstChatResponse(() => confirmations++);
		await keys[0].complete('fixture-key');
		await service.listModels();
		assert.strictEqual(service.hasChatResponse, false);
		globalThis.fetch = async () => chatReply();
		await send({ projectModel: preferred(), model: 'gpt-5.2' });
		assert.strictEqual(service.hasChatResponse, false);
		globalThis.fetch = async () => new Response('data: {"choices":[{"delta":{"content":" "},"finish_reason":"stop"}]}\n\n');
		await send();
		assert.strictEqual(service.hasChatResponse, false);
		globalThis.fetch = async () => chatReply();
		await send();
		await send();
		assert.strictEqual(service.hasChatResponse, true);
		assert.strictEqual(confirmations, 1);
		changedKey.fire();
		assert.strictEqual(service.hasChatResponse, false);
		await keys[1].complete('updated-key');
		await send();
		assert.strictEqual(confirmations, 2);
		globalThis.fetch = async () => new Response('rejected', { status: 401 });
		await assert.rejects(send(), ModelConnectionError);
		assert.strictEqual(service.hasChatResponse, false);
	});

	test('a probe, truncated text and text before a tool handoff do not verify a conversation', async () => {
		let confirmations = 0;
		service.onDidReceiveFirstChatResponse(() => confirmations++);
		await keys[0].complete('fixture-key');
		globalThis.fetch = async () => chatReply();
		await send({ connectionTest: true });
		assert.strictEqual(service.hasChatResponse, false);
		for (const [finish, reason] of [['length', 'max_tokens'], ['tool_calls', 'tool_use']]) {
			const choice = { delta: { content: 'partial' }, finish_reason: finish };
			globalThis.fetch = async () => new Response('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
			assert.strictEqual(await send(), reason);
			assert.strictEqual(service.hasChatResponse, false);
		}
		assert.strictEqual(confirmations, 0);
		globalThis.fetch = async () => chatReply();
		await send();
		assert.strictEqual(confirmations, 1);
		globalThis.fetch = async () => new Response('', { status: 401 });
		await assert.rejects(send({ connectionTest: true }), ModelConnectionError);
		assert.strictEqual(service.connectionState, 'configured');
		assert.strictEqual(service.hasChatResponse, true);
	});

	test('only active connection failures change home readiness and a good reply recovers', async () => {
		const states: string[] = [];
		service.onDidChangeConnectionState(() => states.push(service.connectionState));
		await keys[0].complete('working-key');
		await service.listModels();
		assert.strictEqual(service.connectionState, 'configured');
		globalThis.fetch = async () => new Response('bad user message', { status: 400 });
		await assert.rejects(send(), /400/);
		assert.strictEqual(service.connectionState, 'configured');
		globalThis.fetch = async () => new Response('rejected', { status: 401 });
		await assert.rejects(probeModelCapability({
			modelId: 'draft', apiType: 'openai', endpoint: 'https://other.invalid', credential: 'bad-key', capability: 'chat', signal: new AbortController().signal,
		}), ModelConnectionError);
		assert.strictEqual(service.connectionState, 'configured');
		await assert.rejects(send(), ModelConnectionError);
		assert.strictEqual(service.connectionState, 'failed');
		globalThis.fetch = async (url, init) => {
			assert.strictEqual(String(url), 'https://first.invalid/chat/completions');
			assert.strictEqual(new Headers(init?.headers).get('authorization'), 'Bearer working-key');
			return chatReply();
		};
		assert.strictEqual(await send(), 'end_turn');
		assert.deepStrictEqual(states, ['configured', 'failed', 'configured']);
	});

	test('cancelled or superseded chat cannot set the replacement model to failed', async () => {
		await keys[0].complete('working-key');
		await service.listModels();
		const lateResponse = new DeferredPromise<Response>();
		globalThis.fetch = async () => lateResponse.p;
		const pending = send();
		changedKey.fire();
		await keys[1].complete('replacement-key');
		await service.listModels();
		await lateResponse.complete(new Response('old failure', { status: 503 }));
		await assert.rejects(pending, ModelConnectionError);
		assert.strictEqual(service.connectionState, 'configured');
		const cancelled = new DeferredPromise<Response>();
		let errorObserved = false;
		globalThis.fetch = async () => cancelled.p;
		service.streamChat([], [], options, {
			onToken() { }, onToolUse() { }, onToolResult() { }, onDone() { }, onError: () => { errorObserved = true; },
		}).abort();
		await cancelled.complete(new Response('', { status: 500 }));
		await new Promise(resolve => setImmediate(resolve));
		assert.strictEqual(errorObserved, false);
		assert.strictEqual(service.connectionState, 'configured');
	});

	test('first embedding and model list wait for credentials', async () => {
		let requests = 0;
		globalThis.fetch = async () => { requests++; return Response.json({ data: [{ embedding: [1, 2] }] }); };
		const embedding = service.embed(['first']);
		const models = service.listModels();
		assert.strictEqual(requests, 0);
		await keys[0].complete('fixture');
		assert.deepStrictEqual(await embedding, [[1, 2]]);
		assert.ok((await models).length > 0);
		assert.strictEqual(requests, 1);
	});

	test('queued chat and completion never follow an identical model to another connection', async () => {
		const requests: string[] = [];
		globalThis.fetch = async (url, init) => {
			requests.push(String(url));
			assert.strictEqual(new Headers(init?.headers).get('authorization'), 'Bearer second');
			return chatReply();
		};
		const chat = assert.rejects(send(), /连接已更改/);
		const completion = assert.rejects(new Promise<string>((resolve, reject) => {
			service.streamCompletion('private prefix', 'private suffix', {
				filePath: 'a.ts', languageId: 'typescript', content: '', cursorLine: 1, cursorColumn: 1,
			}, { maxTokens: 10, temperature: 0, stopSequences: [] }, { onToken() { }, onDone: resolve, onError: reject });
		}), /连接已更改/);
		await config.setUserConfiguration('ai.apiBase', 'https://second.invalid');
		fireConfigurationChange('ai.apiBase');
		await Promise.all([chat, completion]);
		assert.deepStrictEqual(requests, []);
		await keys[1].complete('second');
		await keys[0].complete('first');
		assert.strictEqual(await send(), 'end_turn');
		assert.deepStrictEqual(requests, ['https://second.invalid/chat/completions']);
	});

	test('switching away and back cannot revive a queued chat, even at the same endpoint', async () => {
		let requests = 0;
		globalThis.fetch = async () => { requests++; return chatReply(); };
		const pending = assert.rejects(send(), /连接已更改/);
		changedKey.fire();
		changedKey.fire();
		await keys[2].complete('third');
		await keys[1].complete('second');
		await keys[0].complete('first');
		await pending;
		assert.strictEqual(requests, 0);
	});

	test('pending embeddings follow new configuration while an older credential read is still unresolved', async () => {
		const requests: [string, string | null][] = [];
		globalThis.fetch = async (url, opts) => {
			requests.push([String(url), new Headers(opts?.headers).get('Authorization')]);
			return Response.json({ data: [{ embedding: [1] }] });
		};
		const pending = service.embed(['waiting']);
		await config.setUserConfiguration('ai.apiBase', 'https://second.invalid');
		fireConfigurationChange('ai.apiBase');
		await keys[1].complete('new-key');
		await pending;
		await keys[0].complete('old-key');
		await service.embed(['next']);
		assert.deepStrictEqual(requests, Array(2).fill(['https://second.invalid/embeddings', 'Bearer new-key']));
	});

	test('editing only the secure credential updates the active model', async () => {
		globalThis.fetch = async (_url, options) => {
			assert.strictEqual(new Headers(options?.headers).get('Authorization'), 'Bearer rotated');
			return Response.json({ data: [{ embedding: [1] }] });
		};
		await keys[0].complete('first');
		changedKey.fire();
		const next = service.embed(['after rotation']);
		await keys[1].complete('rotated');
		await next;
	});

	test('workspace endpoint and provider overrides cannot redirect an authenticated request', async () => {
		const user: Record<string, string> = { 'ai.modelId': 'fixture', 'ai.apiType': 'openai', 'ai.apiBase': 'https://first.invalid' };
		const workspace: Record<string, string> = { 'ai.modelId': 'untrusted', 'ai.apiType': 'anthropic', 'ai.apiBase': 'https://repository.invalid' };
		config.inspect = <T>(key: string) => ({ userValue: user[key] as T, workspaceValue: workspace[key] as T, value: (workspace[key] ?? user[key]) as T });
		fireConfigurationChange('ai.apiBase', 'ai.apiType');
		const requests: string[] = [];
		globalThis.fetch = async (url, opts) => {
			requests.push(String(url));
			assert.strictEqual(new Headers(opts?.headers).get('Authorization'), 'Bearer trusted-key');
			return Response.json({ data: [{ embedding: [1] }] });
		};
		await keys[1].complete('trusted-key');
		assert.strictEqual(service.currentModelId, 'fixture');
		await service.embed(['protected']);
		assert.deepStrictEqual(keyTargets, Array(2).fill({ provider: 'openai', origin: 'https://first.invalid' }));
		assert.deepStrictEqual(requests, ['https://first.invalid/embeddings']);
	});

	test('embedding cancellation stops credential waits and forwards cancellation to fetch', async () => {
		let calls = 0;
		const dispatched = new DeferredPromise<AbortSignal>();
		globalThis.fetch = async (_url, opts) => {
			calls++;
			void dispatched.complete(opts!.signal!);
			return new Promise((_resolve, reject) => opts!.signal!.addEventListener('abort', () => reject(opts!.signal!.reason), { once: true }));
		};
		const before = new AbortController();
		const pending = service.embed(['cancelled'], before.signal);
		before.abort();
		await assert.rejects(pending, { name: 'AbortError' });
		await keys[0].complete('fixture');
		assert.strictEqual(calls, 0);
		const after = new AbortController();
		const request = service.embed(['dispatched'], after.signal);
		const signal = await dispatched.p;
		after.abort();
		await assert.rejects(request, { name: 'AbortError' });
		assert.strictEqual(signal.aborted, true);
	});

	test('cancel before credentials skips a chat request; cancel after dispatch aborts the completion fetch', async () => {
		const dispatched = new DeferredPromise<AbortSignal>();
		let requests = 0;
		globalThis.fetch = (_url, opts) => {
			requests++;
			const signal = opts!.signal!;
			void dispatched.complete(signal);
			return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
		};
		const callbacks = { onToken() { }, onDone() { }, onError: assert.fail, onToolUse() { }, onToolResult() { } };
		service.streamChat([], [], options, callbacks).abort();
		const completion = service.streamCompletion('', '', {
			filePath: 'a.ts', languageId: 'typescript', content: '', cursorLine: 1, cursorColumn: 1,
		}, { maxTokens: 10, temperature: 0, stopSequences: [] }, callbacks);
		await keys[0].complete('fixture');
		const signal = await dispatched.p;
		assert.strictEqual(requests, 1);
		completion.abort();
		assert.strictEqual(signal.aborted, true);
	});
});
