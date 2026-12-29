/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable, IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { equals } from '../../../base/common/objects.js';
import type { IAIProvider } from '../common/aiProvider.js';
import type { AICompletionCallbacks, AICompletionOptions, AIMessage, AIMessageContent, AIModel, AIRequestOptions, AIStreamCallbacks, AITool, FileContext } from '../common/aiTypes.js';
import { effectiveStudioLLMCapabilities, type IStudioLLMProviderService, parseStudioLLMDefinition, parseStudioLLMModels, type StudioLLMChatRequest, type StudioLLMDefinition, type StudioLLMEntry, studioLLMKey, type StudioLLMModel, type StudioLLMPart, type StudioLLMProvider } from '../common/llmProvider.js';
import { ModelRequestTrace } from '../common/modelRequestTrace.js';
import { withSystemPrompt } from '../common/systemPrompt.js';

interface Registration {
	readonly entry: StudioLLMEntry;
	readonly api: StudioLLMProvider;
	readonly lifetime: CancellationTokenSource;
	catalog: CancellationTokenSource;
	models?: readonly StudioLLMModel[];
	revision: number;
}

export class StudioLLMError extends ExpectedError { }

function unavailable(): StudioLLMError {
	return new StudioLLMError('扩展模型不可用。请启用原扩展并重新加载，或在模型菜单中选择其他模型。');
}

function interrupted(): StudioLLMError {
	return new StudioLLMError('扩展模型响应中断，请检查提供方状态后重试。');
}

/** All requests, including discovery and probes, are bound to a single registration.
 * Cancellation must settle even when an extension ignores its token. */
async function operation<T>(registration: Registration, signal: AbortSignal | undefined, timeout: number,
	run: (token: CancellationToken, fail: () => void) => Promise<T>, failure: () => StudioLLMError = interrupted): Promise<T> {
	signal?.throwIfAborted();
	if (registration.lifetime.token.isCancellationRequested) { throw unavailable(); }
	const source = new CancellationTokenSource(registration.lifetime.token);
	const cancel = () => source.cancel();
	signal?.addEventListener('abort', cancel, { once: true });
	let expired = false;
	const timer = setTimeout(() => { expired = true; cancel(); }, timeout);
	try {
		const value = await raceCancellationError(run(source.token, cancel), source.token);
		if (source.token.isCancellationRequested) { throw failure(); }
		return value;
	} catch {
		signal?.throwIfAborted();
		if (registration.lifetime.token.isCancellationRequested) { throw unavailable(); }
		if (expired) { throw new StudioLLMError('扩展模型请求超时，请检查提供方后重试。'); }
		// Extension exceptions may contain credentials or fragments of the input.
		throw failure();
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', cancel);
		source.dispose();
	}
}

export class StudioLLMProviderService extends Disposable implements IStudioLLMProviderService {
	declare readonly _serviceBrand: undefined;
	private readonly registrations = new Map<string, Registration>();
	private readonly change = this._register(new Emitter<void>());
	readonly onDidChange = this.change.event;

	register(extensionId: string, definition: StudioLLMDefinition, provider: StudioLLMProvider): IDisposable {
		const parsed = parseStudioLLMDefinition(extensionId, definition);
		const key = studioLLMKey(extensionId, parsed);
		if (this._store.isDisposed || this.registrations.has(key)) { throw new StudioLLMError('扩展模型提供方已注册或服务已关闭。'); }
		if (typeof provider?.provideModels !== 'function' || typeof provider.provideChatResponse !== 'function'
			|| (parsed.capabilities.completion && typeof provider.provideCompletion !== 'function')
			|| (parsed.capabilities.embeddings && typeof provider.provideEmbeddings !== 'function')) {
			throw new StudioLLMError('扩展缺少所声明的模型能力。');
		}
		const entry: StudioLLMEntry = Object.freeze({ ...parsed, extensionId: extensionId.toLowerCase(), key, get models() { return registration.models; } });
		const lifetime = new CancellationTokenSource();
		const registration: Registration = { entry, api: provider, revision: 0, lifetime, catalog: new CancellationTokenSource(lifetime.token) };
		this.registrations.set(key, registration);
		this.change.fire();
		return toDisposable(() => {
			if (this.registrations.get(key) !== registration) { return; }
			this.registrations.delete(key);
			registration.lifetime.dispose(true);
			registration.catalog.dispose(true);
			this.change.fire();
		});
	}

	override dispose(): void {
		for (const registration of this.registrations.values()) {
			registration.lifetime.dispose(true);
			registration.catalog.dispose(true);
		}
		this.registrations.clear();
		super.dispose();
	}

	list(): readonly StudioLLMEntry[] { return Array.from(this.registrations.values(), registration => registration.entry); }
	get(key: string): StudioLLMEntry | undefined { return this.registrations.get(key)?.entry; }

	private resolve(entry: StudioLLMEntry): Registration {
		const registration = this.registrations.get(entry.key);
		if (!registration || registration.entry !== entry) { throw unavailable(); }
		return registration;
	}

	async discover(entry: StudioLLMEntry, signal: AbortSignal): Promise<readonly StudioLLMModel[]> {
		const registration = this.resolve(entry);
		const revision = ++registration.revision;
		const models = await operation(registration, signal, 30000, async token => parseStudioLLMModels(await registration.api.provideModels(token)),
			() => new StudioLLMError('无法读取扩展模型列表，请检查提供方后重试。'));
		signal.throwIfAborted();
		if (registration !== this.resolve(entry) || revision !== registration.revision) { throw unavailable(); }
		if (!equals(models, registration.models)) {
			const old = registration.catalog;
			registration.catalog = new CancellationTokenSource(registration.lifetime.token);
			registration.models = models;
			old.dispose(true);
			this.change.fire();
		}
		return registration.models!;
	}

	create(entry: StudioLLMEntry, model: StudioLLMModel): IAIProvider {
		const registration = this.resolve(entry);
		if (!entry.models?.includes(model)) { throw unavailable(); }
		return new ExtensionModel(registration, model);
	}

	async probe(entry: StudioLLMEntry, modelId: string, signal: AbortSignal): Promise<void> {
		const model = entry.models?.find(item => item.id === modelId);
		if (!model) { throw unavailable(); }
		const provider = this.create(entry, model);
		let request: AbortController | undefined;
		const cancel = () => request?.abort();
		try {
			await new Promise<void>((resolve, reject) => {
				signal.throwIfAborted();
				let text = false;
				signal.addEventListener('abort', cancel, { once: true });
				request = provider.streamChat([{ role: 'user', content: 'ping' }], [], {
					connectionTest: true, model: modelId, maxTokens: 64, temperature: 0, thinking: false, cacheSystemPrompt: false, maxContextTokens: 4096,
				}, {
					onToken: value => { text ||= !!value.trim(); }, onToolUse() { }, onToolResult() { },
					onDone: () => text ? resolve() : reject(interrupted()), onError: reject,
				});
				if (signal.aborted) { cancel(); reject(signal.reason); }
				else { request.signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }
			});
		} finally { signal.removeEventListener('abort', cancel); provider.dispose(); }
	}
}

class ExtensionModel implements IAIProvider {
	declare readonly _serviceBrand: undefined;
	private readonly active = new Set<AbortController>();
	private disposed = false;

	constructor(private readonly registration: Registration, private readonly model: StudioLLMModel) { }
	get id(): string { return this.registration.entry.key; }
	get label(): string { return this.registration.entry.label; }
	private get capabilities() { return effectiveStudioLLMCapabilities(this.registration.entry, this.model); }
	private available(): boolean {
		return !this.disposed && !this.registration.lifetime.token.isCancellationRequested && !!this.registration.models?.includes(this.model);
	}

	private run<T>(signal: AbortSignal | undefined, run: (token: CancellationToken, fail: () => void, valid: () => boolean) => Promise<T>, timeout: number): Promise<T> {
		if (!this.available()) { return Promise.reject(unavailable()); }
		const lifetime = new AbortController();
		this.active.add(lifetime);
		const cancel = () => lifetime.abort();
		const listener = this.registration.catalog.token.onCancellationRequested(cancel);
		if (signal?.aborted) { cancel(); }
		else { signal?.addEventListener('abort', cancel, { once: true }); }
		let finished = false;
		return operation(this.registration, lifetime.signal, timeout, (token, fail) => run(token, fail,
			() => !finished && !token.isCancellationRequested && this.available())).then(result => {
			if (!this.available()) { throw unavailable(); }
			return result;
		}, error => {
			if (!this.available()) { throw unavailable(); }
			throw error;
		}).finally(() => {
			finished = true;
			listener.dispose();
			signal?.removeEventListener('abort', cancel);
			this.active.delete(lifetime);
		});
	}

	streamChat(messages: AIMessage[], tools: AITool[], options: AIRequestOptions, callbacks: AIStreamCallbacks): AbortController {
		const controller = new AbortController();
		const trace = options.onRequestTrace && new ModelRequestTrace('extension', options.onRequestTrace, this.id);
		const { tools: canUseTools, vision } = this.capabilities;
		const request: StudioLLMChatRequest = {
			model: this.model.id, messages: options.connectionTest ? messages : withSystemPrompt(messages),
			tools: canUseTools ? tools : [], maxTokens: options.maxTokens, temperature: options.temperature,
		};
		const ids = new Set<string>();
		let length = 0;
		let visible = false;
		const accept = (part: StudioLLMPart): boolean => {
			switch (part?.kind) {
				case 'text':
				case 'reasoning':
					if (typeof part.text !== 'string' || (length += part.text.length) > 8_388_608) { return false; }
					if (part.kind === 'text') { visible ||= !!part.text.trim(); callbacks.onToken(part.text); }
					else { callbacks.onReasoning?.(part.text); }
					return true;
				case 'usage':
					if (![part.inputTokens, part.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) { return false; }
					callbacks.onUsage?.({ inputTokens: part.inputTokens, outputTokens: part.outputTokens });
					return true;
				case 'tool':
					if (!canUseTools || ids.size >= 128 || typeof part.id !== 'string' || !part.id || part.id.length > 256
						|| ids.has(part.id) || !request.tools.some(t => t.name === part.name)
						|| !part.input || typeof part.input !== 'object' || Array.isArray(part.input)) { return false; }
					ids.add(part.id);
					callbacks.onToolUse(part.name, part.input, part.id);
					return true;
				default: return false;
			}
		};
		void this.run(controller.signal, async (token, fail, valid) => {
			const hasImage = (block: AIMessageContent): boolean => block.type === 'image' || (Array.isArray(block.content) && block.content.some(hasImage));
			if (!vision && messages.some(m => Array.isArray(m.content) && m.content.some(hasImage))) { throw interrupted(); }
			const pending = this.registration.api.provideChatResponse(request, { report(part) {
				if (!valid()) { return; }
				try { if (!accept(part)) { fail(); } } catch { fail(); }
			} }, token);
			trace?.submitted(JSON.stringify(request));
			const finish = await pending;
			if (!['end_turn', 'max_tokens', 'tool_use'].includes(finish) || (finish === 'tool_use') !== !!ids.size
				|| (finish === 'end_turn' && !visible)) { throw interrupted(); }
			return finish;
		}, options.connectionTest ? 30000 : 180000).then(finish => {
			if (!controller.signal.aborted) { trace?.response(); callbacks.onDone(finish); }
		}, error => {
			trace?.failed(controller.signal.aborted);
			if (!controller.signal.aborted) { callbacks.onError(error); }
		});
		return controller;
	}

	streamCompletion(prefix: string, suffix: string, _file: FileContext, options: AICompletionOptions, callbacks: AICompletionCallbacks): AbortController {
		const controller = new AbortController();
		let result = '';
		void this.run(controller.signal, async (token, fail, valid) => {
			if (!this.capabilities.completion || !this.registration.api.provideCompletion) { throw interrupted(); }
			await this.registration.api.provideCompletion({ model: this.model.id, prefix, suffix, maxTokens: options.maxTokens,
				temperature: options.temperature, stopSequences: options.stopSequences }, { report(text) {
				if (!valid()) { return; }
				if (typeof text !== 'string' || result.length + text.length > 1_048_576) { fail(); return; }
				result += text;
				callbacks.onToken(text);
			} }, token);
		}, 30000).then(() => {
			if (!controller.signal.aborted) { callbacks.onDone(result); }
		}, error => { if (!controller.signal.aborted) { callbacks.onError(error); } });
		return controller;
	}

	async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
		return this.run(signal, async token => {
			if (!this.capabilities.embeddings || !this.registration.api.provideEmbeddings) { throw interrupted(); }
			const rows = await this.registration.api.provideEmbeddings(this.model.id, texts, token);
			if (!Array.isArray(rows) || rows.length !== texts.length) { throw interrupted(); }
			return Array.from(rows, row => {
				if (!Array.isArray(row) || !row.length || row.length > 65536 || row.length !== rows[0].length) { throw interrupted(); }
				const copy = [...row];
				if (!copy.every(Number.isFinite)) { throw interrupted(); }
				return copy;
			});
		}, 30000);
	}

	async listModels(): Promise<AIModel[]> {
		if (!this.available()) { throw unavailable(); }
		return this.registration.models!.map(({ id, name, contextWindowTokens }) => ({
			id, name, maxTokens: contextWindowTokens ?? 128000, supportsThinking: false, supportsPromptCaching: false,
		}));
	}

	dispose(): void {
		this.disposed = true;
		for (const controller of this.active) { controller.abort(); }
		this.active.clear();
	}
}
