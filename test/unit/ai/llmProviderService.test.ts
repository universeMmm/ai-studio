/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { useFakeTimers } from 'sinon';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import type { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { StudioLLMError, StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import type { IAIProvider } from '../../../src/vs/platform/ai/common/aiProvider.js';
import type { AIMessage, AIRequestOptions, AIRequestTraceEvent, AITool, StopReason } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { effectiveStudioLLMCapabilities, isStudioLLMKey, parseStudioLLMDefinition, parseStudioLLMModels, studioLLMKey, type StudioLLMChatRequest, type StudioLLMDefinition, type StudioLLMFinish, type StudioLLMModel, type StudioLLMPart, type StudioLLMProvider } from '../../../src/vs/platform/ai/common/llmProvider.js';

const owner = 'Fixture.Chat';
const definition: StudioLLMDefinition = { id: 'chat', target: 'alpha', label: 'A', capabilities: {} };
const key = 'ai.fixture.chat.chat/alpha';
const model: StudioLLMModel = { id: 'shared', name: 'Shared', contextWindowTokens: 8192 };
const options: AIRequestOptions = { model: model.id, maxTokens: 64, temperature: 0, thinking: false, cacheSystemPrompt: false, maxContextTokens: 8192 };
const tool: AITool = { name: 'lookup', description: 'Lookup', input_schema: { type: 'object', properties: {}, required: [] } };
const call: StudioLLMPart = { kind: 'tool', name: tool.name, id: 'call', input: {} };
const text: StudioLLMPart = { kind: 'text', text: 'answer' };
const messages: AIMessage[] = [{ role: 'user', content: 'private question' }];
const signal = () => new AbortController().signal;

function api(overrides: Partial<StudioLLMProvider> = {}): StudioLLMProvider {
	return {
		async provideModels() { return [model]; },
		async provideChatResponse(_request, progress) { progress.report(text); return 'end_turn'; },
		...overrides,
	};
}

function stream(provider: IAIProvider, input = messages, config = options) {
	const events: unknown[] = [];
	const done = new DeferredPromise<StopReason | Error>();
	const controller = provider.streamChat(input, [tool], config, {
		onToken(token) { events.push(token); },
		onReasoning(reasoning) { events.push({ reasoning }); },
		onUsage(usage) { events.push(usage); },
		onToolUse(name, input, id) { events.push({ name, input, id }); },
		onToolResult() { assert.fail('Only the host may report tool results'); },
		onError(error) { events.push('error'); void done.complete(error); },
		onDone(reason) { events.push(reason); void done.complete(reason); },
	});
	return { events, controller, finished: done.p };
}

suite('AI Studio extension model contract', () => {
	test('keys include owner, provider and target and reject arbitrary routing data', () => {
		assert.equal(studioLLMKey(owner, definition), key);
		assert.equal(isStudioLLMKey(key), true);
		assert.equal(isStudioLLMKey('ai.fixture.chat.chat/https://example.invalid'), false);
		assert.notEqual(studioLLMKey('fixture.other', definition), key);
		assert.notEqual(studioLLMKey(owner, { ...definition, target: 'beta' }), key);
		for (const invalid of [
			{ id: '1bad' }, { id: 'a'.repeat(49) }, { target: 'a/b' }, { label: 'a\u202eb' },
			{ capabilities: { unknown: true } }, { capabilities: { tools: 1 } }, { apiKey: 'private' },
		]) {
			assert.throws(() => parseStudioLLMDefinition(owner, { ...definition, ...invalid }), ExpectedError);
		}
		assert.throws(() => parseStudioLLMDefinition('other', definition), ExpectedError);
	});

	test('validates lists atomically and snapshots independent, immutable capabilities', () => {
		const row = { ...model, capabilities: { tools: false } };
		const list = parseStudioLLMModels([row]);
		row.capabilities.tools = true;
		assert.equal(list[0].capabilities?.tools, false);
		assert.ok(Object.isFrozen(list) && Object.isFrozen(list[0]) && Object.isFrozen(list[0].capabilities));
		for (const invalid of [
			[model, model], [{ ...model, id: 'has spaces' }], [{ ...model, name: '\n' }], [{ ...model, apiKey: 'private' }],
			[{ ...model, contextWindowTokens: 4095 }], [{ ...model, contextWindowTokens: 2_000_001 }],
			[{ ...model, capabilities: { vision: 'true' } }], Array.from({ length: 513 }, (_, i) => ({ ...model, id: String(i) })),
		]) {
			assert.throws(() => parseStudioLLMModels(invalid), ExpectedError);
		}
		const entry = { ...definition, capabilities: { tools: true, vision: true }, key, extensionId: owner, models: list };
		assert.deepEqual(effectiveStudioLLMCapabilities(entry, { ...model, capabilities: { tools: false, completion: true } }),
			{ tools: false, vision: true, completion: false, embeddings: false });
	});
});

suite('AI Studio extension model service', () => {
	let disposables: DisposableStore;
	let service: StudioLLMProviderService;
	setup(() => {
		disposables = new DisposableStore();
		service = disposables.add(new StudioLLMProviderService());
	});
	teardown(() => disposables.dispose());

	function register(handlers = api(), data = definition, extension = owner) {
		const registration = disposables.add(service.register(extension, data, handlers));
		const entry = service.get(studioLLMKey(extension, data))!;
		return { registration, entry };
	}

	async function connect(handlers = api(), capabilities = definition.capabilities) {
		const { entry, registration } = register(handlers, { ...definition, capabilities });
		const [first] = await service.discover(entry, signal());
		const provider = disposables.add(service.create(entry, first));
		return { entry, registration, provider, first };
	}

	test('binds exact registration and catalog objects while preserving namesakes across unregister and replacement', async () => {
		let changes = 0;
		disposables.add(service.onDidChange(() => changes++));
		const { entry, registration, provider, first } = await connect();
		assert.equal(changes, 2);
		assert.equal(entry.extensionId, owner.toLowerCase());
		assert.equal(provider.id, key);
		assert.equal((await provider.listModels())[0].maxTokens, model.contextWindowTokens);
		assert.throws(() => register(), StudioLLMError);
		assert.throws(() => register(api(), { ...definition, target: 'beta', capabilities: { completion: true } }), StudioLLMError);
		assert.throws(() => service.create(entry, { ...first }), StudioLLMError);
		assert.equal((await service.discover(entry, signal()))[0], first);
		assert.equal(changes, 2);
		const other = register(api(), definition, 'fixture.other');
		const target = register(api(), { ...definition, target: 'beta' });
		registration.dispose();
		assert.deepEqual(service.list(), [other.entry, target.entry]);
		const replacement = register();
		registration.dispose();
		assert.equal(service.get(key), replacement.entry);
		await assert.rejects(service.discover(entry, signal()), StudioLLMError);
		await assert.rejects(provider.listModels(), StudioLLMError);
		assert.throws(() => service.create(replacement.entry, first), StudioLLMError);
	});

	test('newest discovery wins and rejected or cancelled refreshes preserve the previous list', async () => {
		const first = new DeferredPromise<readonly StudioLLMModel[]>();
		const second = new DeferredPromise<readonly StudioLLMModel[]>();
		const requests = [first, second];
		const { entry } = register(api({ async provideModels() { return requests.shift()?.p ?? [model, model]; } }));
		const earlier = service.discover(entry, signal());
		const latest = service.discover(entry, signal());
		await second.complete([model]);
		const current = await latest;
		await first.complete([{ ...model, id: 'stale' }]);
		await assert.rejects(earlier, StudioLLMError);
		await assert.rejects(service.discover(entry, signal()), StudioLLMError);
		await assert.rejects(service.discover(entry, AbortSignal.abort()), { name: 'AbortError' });
		assert.equal(entry.models, current);
	});

	test('replacing a provider cancels outstanding discovery and keeps late metadata out of its replacement', async () => {
		const late = new DeferredPromise<readonly StudioLLMModel[]>();
		let cancellation: CancellationToken | undefined;
		const { entry, registration } = register(api({ provideModels(token) { cancellation = token; return late.p; } }));
		const pending = service.discover(entry, signal());
		registration.dispose();
		assert.equal(cancellation?.isCancellationRequested, true);
		const replacement = register();
		await assert.rejects(pending, StudioLLMError);
		const current = await service.discover(replacement.entry, signal());
		await late.complete([{ ...model, name: 'obsolete' }]);
		assert.equal(service.get(key)?.models, current);
		assert.equal(current[0].name, model.name);
	});

	test('a withdrawn model cancels pending work even if its provider stays registered', async () => {
		let available = true;
		let cancellation: CancellationToken | undefined;
		const response = new DeferredPromise<StudioLLMFinish>();
		const { entry, provider } = await connect(api({
			async provideModels() { return available ? [model] : []; },
			provideChatResponse(_request, _progress, token) { cancellation = token; return response.p; },
		}));
		const turn = stream(provider);
		available = false;
		await service.discover(entry, signal());
		try { assert.equal(cancellation?.isCancellationRequested, true); }
		finally { await response.complete('end_turn'); }
		assert.ok(await turn.finished instanceof StudioLLMError);
		assert.equal(service.get(key), entry);
	});

	test('chat-only probes send a synthetic message, unregister abort listeners and never send tools', async () => {
		const received: StudioLLMChatRequest[] = [];
		const { entry, provider } = await connect(api({
			async provideChatResponse(data, progress) { received.push(data); progress.report(text); return 'end_turn'; },
		}));
		const probe = signal();
		await service.probe(entry, model.id, probe);
		assert.deepEqual(received[0].messages, [{ role: 'user', content: 'ping' }]);
		assert.equal(getEventListeners(probe, 'abort').length, 0);
		assert.equal(await stream(provider).finished, 'end_turn');
		assert.deepEqual(received.map(request => request.tools), [[], []]);
		await assert.rejects(service.probe(entry, 'missing', signal()), StudioLLMError);
	});

	test('aborting a probe during synchronous dispatch releases the request and the external listener', async () => {
		const controller = new AbortController();
		let cancellation: CancellationToken | undefined;
		const pending = new DeferredPromise<StudioLLMFinish>();
		const { entry } = await connect(api({
			provideChatResponse(_data, _progress, token) {
				cancellation = token;
				controller.abort();
				return pending.p;
			},
		}));
		await assert.rejects(service.probe(entry, model.id, controller.signal), { name: 'AbortError' });
		assert.equal(cancellation?.isCancellationRequested, true);
		assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
		await pending.complete('end_turn');
	});

	test('model capability restrictions suppress tool declarations and reject unadvertised operations', async () => {
		let tools: readonly AITool[] | undefined;
		let optionalCalls = 0;
		const { provider } = await connect(api({
			async provideModels() { return [{ ...model, capabilities: { tools: false, completion: false, embeddings: false } }]; },
			async provideChatResponse(data, progress) {
				tools = data.tools;
				progress.report(call);
				return 'tool_use';
			},
			async provideCompletion() { optionalCalls++; },
			async provideEmbeddings() { optionalCalls++; return [[1]]; },
		}), { tools: true, completion: true, embeddings: true });
		const turn = stream(provider);
		assert.ok(await turn.finished instanceof StudioLLMError);
		assert.deepEqual(turn.events, ['error']);
		assert.deepEqual(tools, []);
		await assert.rejects(provider.embed(['private text']), StudioLLMError);
		const file = { filePath: '/private/path', languageId: 'text', cursorLine: 1, cursorColumn: 1, content: 'private file' };
		const completion = new Promise<string>((resolve, reject) => provider.streamCompletion('a', 'b', file, {
			maxTokens: 16, temperature: 0, stopSequences: [],
		}, { onToken() { }, onDone: resolve, onError: reject }));
		await assert.rejects(completion, StudioLLMError);
		assert.equal(optionalCalls, 0);
	});

	test('a text-only model receives neither direct nor nested tool-result images', async () => {
		let calls = 0;
		const { provider } = await connect(api({
			async provideChatResponse(_data, progress) { calls++; progress.report(text); return 'end_turn'; },
		}));
		const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'private' } };
		for (const content of [[image], [{ type: 'tool_result' as const, content: [image] }]]) {
			assert.ok(await stream(provider, [{ role: 'user', content }]).finished instanceof StudioLLMError);
		}
		assert.equal(calls, 0);
	});

	test('forwards only request data and accounts for deltas, tools and usage without retaining bodies in traces', async () => {
		const traces: AIRequestTraceEvent[] = [];
		let received: StudioLLMChatRequest | undefined;
		const { provider } = await connect(api({
			async provideChatResponse(data, progress) {
				received = data;
				progress.report({ kind: 'reasoning', text: 'private reasoning' });
				progress.report(text);
				progress.report(call);
				progress.report({ kind: 'usage', inputTokens: 4, outputTokens: 7 });
				return 'tool_use';
			},
		}), { tools: true });
		const config = { ...options, connection: { apiKey: 'private-key-fixture-73' }, onRequestTrace: (event: AIRequestTraceEvent) => traces.push(event) };
		const turn = stream(provider, messages, config);
		assert.equal(await turn.finished, 'tool_use');
		assert.deepEqual(Object.keys(received!).sort(), ['maxTokens', 'messages', 'model', 'temperature', 'tools']);
		assert.doesNotMatch(JSON.stringify(received), /private-key-fixture-73/);
		assert.deepEqual(turn.events, [{ reasoning: 'private reasoning' }, 'answer', { name: 'lookup', input: {}, id: 'call' },
			{ inputTokens: 4, outputTokens: 7 }, 'tool_use']);
		assert.deepEqual(traces.map(event => [event.provider, event.stage, event.toolCount]), [['extension', 'submitted', 1], ['extension', 'response', 1]]);
		assert.doesNotMatch(JSON.stringify(traces), /private|answer|lookup/);
	});

	for (const [name, parts, finish] of [
		['empty', [], 'end_turn'],
		['reasoning only', [{ kind: 'reasoning', text: 'hidden' }], 'end_turn'],
		['unknown tool', [{ ...call, name: 'other' }], 'tool_use'],
		['repeated tool id', [call, call], 'tool_use'],
		['tool without expected finish', [call], 'end_turn'],
		['missing tool', [text], 'tool_use'],
		['invalid input', [{ ...call, input: [] }], 'tool_use'],
		['negative usage', [text, { kind: 'usage', inputTokens: 1, outputTokens: -1 }], 'end_turn'],
		['fractional usage', [text, { kind: 'usage', inputTokens: 1.5, outputTokens: 2 }], 'end_turn'],
		['missing finish', [text], undefined],
	] as const) {
		test('rejects ' + name + ' and reports a single terminal error', async () => {
			const { provider } = await connect(api({
				async provideChatResponse(_data, progress) {
					for (const part of parts) { progress.report(part as StudioLLMPart); }
					return finish as StudioLLMFinish;
				},
			}), { tools: true });
			const turn = stream(provider);
			assert.ok(await turn.finished instanceof StudioLLMError);
			assert.deepEqual(turn.events.filter(event => event === 'error'), ['error']);
		});
	}

	test('never relays private provider errors or accepts a retained progress callback after termination', async () => {
		let send!: () => void;
		const { provider } = await connect(api({
			async provideChatResponse(_data, progress) {
				send = () => progress.report(text);
				throw new Error('private credential and body');
			},
		}));
		const turn = stream(provider);
		const error = await turn.finished;
		assert.ok(error instanceof StudioLLMError);
		assert.doesNotMatch(String(error), /private/);
		send();
		assert.deepEqual(turn.events, ['error']);
	});

	test('caller cancellation and unregister both stop uncooperative providers and discard late output', async () => {
		const pending = new DeferredPromise<StudioLLMFinish>();
		const tokens: CancellationToken[] = [];
		const late: (() => void)[] = [];
		const { registration, provider } = await connect(api({
			provideChatResponse(_data, progress, token) {
				tokens.push(token);
				late.push(() => progress.report(text));
				return pending.p;
			},
		}));
		const cancelled = stream(provider);
		const withdrawn = stream(provider);
		cancelled.controller.abort();
		assert.equal(tokens[0].isCancellationRequested, true);
		assert.equal(tokens[1].isCancellationRequested, false);
		registration.dispose();
		assert.ok(await withdrawn.finished instanceof StudioLLMError);
		assert.equal(tokens[1].isCancellationRequested, true);
		for (const send of late) { send(); }
		await pending.complete('end_turn');
		assert.deepEqual(cancelled.events, []);
		assert.deepEqual(withdrawn.events, ['error']);
	});

	test('discovery timeout cancels the extension and rejects late metadata', async () => {
		const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const pending = new DeferredPromise<readonly StudioLLMModel[]>();
			let cancellation: CancellationToken | undefined;
			const { entry } = register(api({ provideModels(token) { cancellation = token; return pending.p; } }));
			const outcome = assert.rejects(service.discover(entry, signal()), /超时/);
			await clock.tickAsync(30001);
			await outcome;
			assert.equal(cancellation?.isCancellationRequested, true);
			await pending.complete([model]);
			assert.equal(entry.models, undefined);
		} finally { clock.restore(); }
	});

	test('completion omits file metadata and embeddings preserve count, dimensions and finite values', async () => {
		let received: unknown;
		let rows: number[][] = [[1, 2], [3, 4]];
		const { provider } = await connect(api({
			async provideCompletion(request, progress) { received = request; progress.report('one'); progress.report('two'); },
			async provideEmbeddings() { return rows; },
		}), { completion: true, embeddings: true });
		const config = { maxTokens: 16, temperature: 0, stopSequences: ['stop'] };
		const file = { filePath: '/private/path', languageId: 'text', cursorLine: 1, cursorColumn: 1, content: 'private file contents' };
		const response = await new Promise<string>((resolve, reject) => provider.streamCompletion('a', 'b', file, config,
			{ onToken() { }, onDone: resolve, onError: reject }));
		assert.equal(response, 'onetwo');
		assert.deepEqual(received, { ...config, model: model.id, prefix: 'a', suffix: 'b' });
		const vectors = await provider.embed(['a', 'b']);
		assert.deepEqual(vectors, rows);
		assert.notEqual(vectors[0], rows[0]);
		for (const invalid of [[[1]], [[1], [1, 2]], [[], []], [[1], [Infinity]], [new Array<number>(1), [1]], new Array<number[]>(2)]) {
			rows = invalid;
			await assert.rejects(provider.embed(['a', 'b']), StudioLLMError);
		}
	});
});
