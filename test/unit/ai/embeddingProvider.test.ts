/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { AIModelService, ModelNotConfiguredError } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IAIKeychainService } from '../../../src/vs/platform/ai/browser/credentialService.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import { readIndexEmbeddingRoutes, type IndexEmbeddingRoute } from '../../../src/vs/platform/ai/common/indexEmbedding.js';
import type { StudioLLMModel, StudioLLMProvider } from '../../../src/vs/platform/ai/common/llmProvider.js';
import { ConfigurationTarget } from '../../../src/vs/platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

suite('AIModelService language embedding providers', () => {
	const setting = 'ai.index.embeddingRoutes';
	const openai: IndexEmbeddingRoute = { provider: 'openai', endpoint: 'https://models.invalid/base?revision=fixture', model: 'code-v2', dimensions: 2 };
	const extension: IndexEmbeddingRoute = { provider: 'extension', endpoint: 'ai.fixture.provider.chat/local', model: 'embed', dimensions: 3 };
	const model = { id: extension.model, name: 'Embeddings' };
	let config: TestConfigurationService;
	let extensions: StudioLLMProviderService;
	let changedKey: Emitter<void>;
	let service: AIModelService;
	let originalFetch: typeof globalThis.fetch;
	let requests: { url: string; authorization: string | null; body: unknown }[];

	setup(() => {
		config = new TestConfigurationService({
			'ai.apiType': 'openai', 'ai.apiBase': openai.endpoint, 'ai.modelId': 'chat',
			[setting]: { typescript: openai, python: extension },
		});
		extensions = new StudioLLMProviderService();
		changedKey = new Emitter<void>();
		service = new AIModelService(config, new NullLogService(), {
			onDidChangeApiKey: changedKey.event, getApiKey: async () => 'fixture',
		} as IAIKeychainService, extensions);
		requests = [];
		originalFetch = globalThis.fetch;
		globalThis.fetch = async (url, options) => {
			requests.push({ url: String(url), authorization: new Headers(options?.headers).get('Authorization'), body: JSON.parse(String(options?.body)) });
			return Response.json({ data: [{ embedding: [1, 0] }] });
		};
	});

	teardown(() => {
		globalThis.fetch = originalFetch;
		service.dispose();
		extensions.dispose();
		changedKey.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
	});

	function route(language: string): IndexEmbeddingRoute {
		const result = readIndexEmbeddingRoutes(config).get(language);
		assert.ok(result);
		return result;
	}

	async function configure(key: string, value: unknown): Promise<void> {
		await config.setUserConfiguration(key, value);
		config.onDidChangeConfigurationEmitter.fire({
			source: ConfigurationTarget.USER_LOCAL, affectedKeys: new Set([key]), change: { keys: [key], overrides: [] },
			affectsConfiguration: candidate => candidate === key,
		});
	}

	function register(overrides: Partial<StudioLLMProvider> = {}, embeddings = true) {
		return extensions.register('fixture.provider', { id: 'chat', target: 'local', label: 'Test', capabilities: { embeddings } }, {
			async provideModels() { return [model]; },
			async provideChatResponse() { throw new Error('Unexpected extension chat request'); },
			async provideEmbeddings() { return [[0, 1, 0]]; },
			...overrides,
		});
	}

	test('uses the authorized connection and a separate extension without changing chat or the default embedding request', async () => {
		const calls: unknown[] = [];
		register({ async provideEmbeddings(id, texts) { calls.push({ id, texts }); return [[0, 1, 0]]; } });
		const connection = service.connection;
		const answers = await Promise.all([
			service.embed(['ts'], undefined, route('typescript')), service.embed(['py'], undefined, route('python')),
		]);
		assert.deepStrictEqual(answers, [[[1, 0]], [[0, 1, 0]]]);
		assert.deepStrictEqual(calls, [{ id: 'embed', texts: ['py'] }]);
		await service.embed(['other']);
		const target = { url: 'https://models.invalid/base/embeddings?revision=fixture', authorization: 'Bearer fixture' };
		assert.deepStrictEqual(requests, [
			{ ...target, body: { input: ['ts'], model: 'code-v2', dimensions: 2 } },
			{ ...target, body: { input: ['other'], model: 'text-embedding-3-small' } },
		]);
		assert.strictEqual(service.currentProviderId, 'openai');
		assert.strictEqual(service.currentModelId, 'chat');
		assert.strictEqual(service.connection, connection);
	});

	test('copied routes, stale declarations and a different path or query on the same origin never receive source', async () => {
		const old = route('typescript');
		await assert.rejects(service.embed(['secret'], undefined, { ...old }), ModelNotConfiguredError);
		for (const endpoint of [openai.endpoint.replace('base', 'other'), openai.endpoint.replace('fixture', 'other'), 'http://localhost:8888/v1']) {
			await configure(setting, { typescript: { ...openai, endpoint } });
			await assert.rejects(service.embed(['secret'], undefined, route('typescript')), ModelNotConfiguredError);
			await assert.rejects(service.embed(['secret'], undefined, old), ModelNotConfiguredError);
		}
		assert.strictEqual(requests.length, 0);
	});

	test('an existing keyless connection keeps its exact endpoint and omits both credentials and undeclared dimensions', async () => {
		const endpoint = 'http://127.0.0.1:8800/v1';
		await configure('ai.keylessEndpoint', { provider: 'openai', endpoint });
		await configure('ai.apiBase', endpoint);
		await configure(setting, { typescript: { provider: 'openai', endpoint, model: 'local' } });
		await service.embed(['ts'], undefined, route('typescript'));
		assert.deepStrictEqual(requests, [
			{ url: endpoint + '/embeddings', authorization: null, body: { input: ['ts'], model: 'local' } },
		]);
		await configure(setting, { typescript: { ...openai, endpoint: endpoint + '/' } });
		await assert.rejects(service.embed(['private'], undefined, route('typescript')), ModelNotConfiguredError);
		assert.strictEqual(requests.length, 1);
	});

	test('configuration, connection and credential changes interrupt in-flight transports even when fetch ignores cancellation', async () => {
		for (const change of [setting, 'ai.modelId', 'key']) {
			await configure(setting, { typescript: openai });
			const started = new DeferredPromise<AbortSignal>();
			globalThis.fetch = async (_url, options) => {
				await started.complete(options!.signal!);
				return new Promise<Response>(() => { });
			};
			const rejected = assert.rejects(service.embed(['pending'], undefined, route('typescript')), ModelNotConfiguredError);
			const signal = await started.p;
			if (change === 'key') { changedKey.fire(); }
			else { await configure(change, change === setting ? {} : 'other-model'); }
			assert.ok(signal.aborted);
			await rejected;
		}
	});

	test('shared discovery survives one withdrawal without authorizing the removed language', async () => {
		await configure(setting, { python: extension, go: extension });
		const models = new DeferredPromise<readonly StudioLLMModel[]>();
		let discoveries = 0;
		const calls: string[] = [];
		register({
			async provideModels() { discoveries++; return models.p; },
			async provideEmbeddings(_id, texts) { calls.push(...texts); return [[1, 2, 3]]; },
		});
		const python = route('python');
		const rejected = assert.rejects(service.embed(['py'], undefined, python), ModelNotConfiguredError);
		const active = service.embed(['go'], undefined, route('go'));
		await configure(setting, { go: extension });
		await rejected;
		await models.complete([model]);
		assert.deepStrictEqual(await active, [[1, 2, 3]]);
		await assert.rejects(service.embed(['py'], undefined, python), ModelNotConfiguredError);
		assert.strictEqual(discoveries, 1);
		assert.deepStrictEqual(calls, ['go']);
		assert.strictEqual(requests.length, 0);
	});

	test('a route to the active chat extension waits for its catalog without starting a competing discovery', async () => {
		const models = new DeferredPromise<readonly StudioLLMModel[]>();
		let discoveries = 0;
		register({ async provideModels() { discoveries++; return models.p; } });
		await configure('ai.apiType', 'extension');
		await configure('ai.apiBase', extension.endpoint);
		const connection = service.connection;
		const active = service.embed(['py'], undefined, route('python'));
		await models.complete([{ id: 'chat', name: 'Chat', capabilities: { embeddings: false } }, model]);
		assert.deepStrictEqual(await active, [[0, 1, 0]]);
		assert.strictEqual(discoveries, 1);
		assert.strictEqual(service.connection, connection);
		assert.strictEqual(service.connectionState, 'configured');
		assert.strictEqual(service.currentModelId, 'chat');
		assert.strictEqual(requests.length, 0);
	});

	test('extension and model opt-out, missing models and disabled providers never fall back to chat', async () => {
		let calls = 0;
		const send = () => service.embed(['private'], undefined, route('python'));
		await assert.rejects(send(), ModelNotConfiguredError);
		for (const [embeddings, models] of [[false, [model]], [true, []], [true, [{ ...model, capabilities: { embeddings: false } }]]] as const) {
			const registration = register({
				async provideModels() { return models; },
				async provideEmbeddings() { calls++; return [[0, 0, 1]]; },
			}, embeddings);
			try { await assert.rejects(send(), ModelNotConfiguredError); }
			finally { registration.dispose(); }
		}
		assert.strictEqual(calls, 0);
		assert.strictEqual(requests.length, 0);
	});

	test('extension withdrawal, catalog replacement and caller cancellation drop stale operations', async () => {
		for (const action of ['unregister', 'catalog', 'cancel']) {
			const started = new DeferredPromise<void>();
			let cancelled = false;
			let visible = true;
			const registration = register({
				async provideModels() { return visible ? [model] : []; },
				async provideEmbeddings(_id, _texts, token) {
					token.onCancellationRequested(() => { cancelled = true; });
					await started.complete();
					return new Promise<number[][]>(() => { });
				},
			});
			const controller = new AbortController();
			const rejected = assert.rejects(service.embed(['pending'], controller.signal, route('python')), error =>
				action === 'cancel' ? error === controller.signal.reason : error instanceof ModelNotConfiguredError);
			await started.p;
			if (action === 'catalog') {
				visible = false;
				await extensions.discover(extensions.get(extension.endpoint)!, new AbortController().signal);
			} else if (action === 'cancel') {
				controller.abort();
			} else {
				registration.dispose();
			}
			await rejected;
			assert.ok(cancelled);
			registration.dispose();
		}
		assert.strictEqual(requests.length, 0);
	});

	test('checks both providers against the declared space and suppresses provider details', async () => {
		register({ async provideEmbeddings() { return [[1, 2]]; } });
		await assert.rejects(service.embed(['py'], undefined, route('python')), /维度/);
		for (const embedding of [[1], [1, 0, 0], [0, 0], [1e-60, 0], [1e99, 0]]) {
			globalThis.fetch = async () => Response.json({ data: [{ embedding }] });
			await assert.rejects(service.embed(['ts'], undefined, route('typescript')), /维度/);
		}
		globalThis.fetch = async () => { throw new Error('fixture private source ' + openai.endpoint); };
		await assert.rejects(service.embed(['private source'], undefined, route('typescript')), error =>
			error instanceof ModelNotConfiguredError && !/fixture|private|models\.invalid/.test(error.message));
	});
});
