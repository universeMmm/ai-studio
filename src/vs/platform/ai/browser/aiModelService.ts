/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Model Service
 *  Reads user configuration, selects the correct Provider, delegates all AI calls.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../nls.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { Barrier } from '../../../base/common/async.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable, DisposableStore, MutableDisposable } from '../../../base/common/lifecycle.js';
import { createDecorator } from '../../../platform/instantiation/common/instantiation.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { IAIKeychainService } from './credentialService.js';
import { IStudioLLMProviderService, effectiveStudioLLMCapabilities, isStudioLLMKey, type StudioLLMEntry, type StudioLLMModel } from '../common/llmProvider.js';
import type { IAIProvider } from '../common/aiProvider.js';
import { AnthropicProvider } from '../common/anthropicProvider.js';
import { CustomProvider } from '../common/customProvider.js';
import { abortable } from '../common/indexCancellation.js';
import { isCurrentIndexEmbeddingRoute, type IndexEmbeddingRoute } from '../common/indexEmbedding.js';
import { isSelectingAIModel } from '../common/modelSelection.js';
import { getAICredentialTarget, getApprovedKeylessEndpoint, getUserAIConfiguration } from '../common/aiSecurityConfiguration.js';
import { ModelConnectionError, modelEndpoint } from '../common/modelTransport.js';
import { currentTeamBinding } from '../common/modelTeam.js';
import { acceptAttemptRoute } from '../common/attemptModels.js';
import { currentProjectBinding, type ProjectModelRoute } from '../common/projectModel.js';
import { getAIReasoningEfforts, normalizeAIReasoningEffort } from '../common/aiReasoning.js';
import type {
	AIProviderId,
	AIMessage,
	AITool,
	AIRequestOptions,
	AIStreamCallbacks,
	AICompletionOptions,
	AICompletionCallbacks,
	FileContext,
	AIModel,
} from '../common/aiTypes.js';

export const IAIModelService = createDecorator<IAIModelService>('aiModelService');

const defaultOpenAIEndpoint = 'https://api.openai.com/v1';

export type AIModelConnectionState = 'unconfigured' | 'configured' | 'failed' | 'unavailable';

export class ModelNotConfiguredError extends ExpectedError { }

export interface IAIModelService {
	readonly _serviceBrand: undefined;
	readonly currentProviderId: AIProviderId | 'extension';
	readonly connection?: object;
	supportsTools?(route?: ProjectModelRoute): boolean;
	readonly currentModelId: string;
	readonly currentModelName: string;
	/** Configured means a model and credentials are present, not that all capabilities have been tested. */
	readonly connectionState: AIModelConnectionState;
	readonly onDidChangeConnectionState: Event<void>;
	/** A completed chat with a nonempty response on this exact default connection, in this window. */
	readonly hasChatResponse: boolean;
	readonly onDidReceiveFirstChatResponse: Event<void>;

	streamChat(messages: AIMessage[], tools: AITool[], options: AIRequestOptions, callbacks: AIStreamCallbacks): AbortController;
	streamCompletion(prefix: string, suffix: string, fileContext: FileContext, options: AICompletionOptions, callbacks: AICompletionCallbacks): AbortController;
	embed(texts: string[], signal?: AbortSignal, route?: IndexEmbeddingRoute): Promise<number[][]>;
	listModels(): Promise<AIModel[]>;
}

export class AIModelService extends Disposable implements IAIModelService {
	declare readonly _serviceBrand: undefined;

	private _provider: IAIProvider | null = null;
	private _projectProvider?: (route: ProjectModelRoute) => IAIProvider | undefined;
	private _initializing: Barrier | undefined;
	private readonly _credentialListener = this._register(new MutableDisposable());
	private _credentialChanges: Event<void> = Event.None;
	private _connection: object = Object.freeze({});
	get connection(): object { return this._connection; }
	private _extension?: StudioLLMEntry;
	private _models?: readonly StudioLLMModel[];
	private _discovery?: AbortController;
	private _extensionGeneration = 0;
	private readonly _requestLifetime = new AbortController();
	private readonly _embeddingDiscovery = new Map<StudioLLMEntry, {
		controller: AbortController; pending: Promise<readonly StudioLLMModel[]>; readers: number;
	}>();
	private readonly _onDidChangeConnectionState = this._register(new Emitter<void>());
	readonly onDidChangeConnectionState = this._onDidChangeConnectionState.event;
	private readonly _onDidReceiveFirstChatResponse = this._register(new Emitter<void>());
	readonly onDidReceiveFirstChatResponse = this._onDidReceiveFirstChatResponse.event;
	private _hasChatResponse = false;
	get hasChatResponse(): boolean { return this._hasChatResponse; }
	private _connectionState: AIModelConnectionState = 'unconfigured';
	get connectionState(): AIModelConnectionState { return this._initializing ? 'unconfigured' : this._connectionState; }

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ILogService private readonly logService: ILogService,
		@IAIKeychainService private readonly keychainService: IAIKeychainService,
		@IStudioLLMProviderService private readonly extensions: IStudioLLMProviderService,
	) {
		super();
		this._register(extensions.onDidChange(() => {
			if (this.currentProviderId !== 'extension') { return; }
			const entry = extensions.get(getUserAIConfiguration(this.configurationService, 'ai.apiBase', ''));
			// A concurrent refresh in the model editor can finish first. Stop
			// waiting for our older discovery and adopt this registration's list.
			if (entry && entry === this._extension && this._initializing && entry.models) {
				this._discovery?.abort();
				return;
			}
			if (entry !== this._extension || (!this._initializing && entry?.models !== this._models)) {
				void this._initProvider();
			}
		}));
		void this._initProvider();

		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('ai.apiType') ||
				e.affectsConfiguration('ai.apiBase') ||
				e.affectsConfiguration('ai.keylessEndpoint') ||
				e.affectsConfiguration('ai.modelId')) {
				void this._initProvider();
			} else if (e.affectsConfiguration('ai.modelName')) {
				this._onDidChangeConnectionState.fire();
			}
		}));
	}

	// ── Public accessors ──────────────────────────────────────

	get currentProviderId(): AIProviderId | 'extension' {
		return getUserAIConfiguration<AIProviderId | 'extension'>(this.configurationService, 'ai.apiType', 'openai');
	}

	supportsTools(route?: ProjectModelRoute): boolean {
		if (this.currentProviderId !== 'extension') { return true; }
		const model = this._models?.find(item => item.id === (route?.modelId ?? this.currentModelId));
		return !!this._extension && !!model && effectiveStudioLLMCapabilities(this._extension, model).tools === true;
	}

	get currentModelId(): string {
		return getUserAIConfiguration<string>(this.configurationService, 'ai.modelId', '').trim();
	}

	get currentModelName(): string {
		return getUserAIConfiguration<string>(this.configurationService, 'ai.modelName', '')
			|| this.currentModelId
			|| 'AI';
	}

	// ── Provider delegation ──────────────────────────────────

	streamChat(messages: AIMessage[], tools: AITool[], options: AIRequestOptions, callbacks: AIStreamCallbacks): AbortController {
		if (options.teamModel !== undefined) {
			return this._streamTeamChat(messages, tools, options, callbacks);
		}
		return this._startStream((active, signal) => {
			if (options.connection && options.connection !== this._connection) {
				throw new ModelNotConfiguredError('当前模型或连接已更改，请确认后重新发送。');
			}
			const route = options.projectModel;
			// A setting can become visible before the provider change listener
			// runs. Never send an approved selection to a previous deployment.
			if (options.singleTextComparison && (route || options.connection !== this._connection || this.currentProviderId !== 'openai'
				|| !(active instanceof CustomProvider) || !active.matchesChatTarget(this.currentModelId,
					getUserAIConfiguration(this.configurationService, 'ai.apiBase', '') || defaultOpenAIEndpoint))) {
				throw new ModelNotConfiguredError(localize('studio.comparison.targetChanged', '模型或服务地址已变化，请重新确认比较。'));
			}
			const provider = route ? this._projectProvider?.(route) : active;
			if (!provider) {
				throw new ModelNotConfiguredError(localize('studio.projectModelChanged', '当前模型或连接已更改，请确认后重新发送。'));
			}
			const allowed = getAIReasoningEfforts(this.currentProviderId, route?.modelId ?? this.currentModelId, getUserAIConfiguration(this.configurationService, 'ai.apiBase', ''));
			const effort = normalizeAIReasoningEffort(options.reasoningEffort ?? getUserAIConfiguration(this.configurationService, 'ai.reasoningEffort', 'default'), allowed);
			const release = () => {
				if (provider !== active) {
					signal.removeEventListener('abort', release);
					provider.dispose();
				}
			};
			if (provider !== active) { signal.addEventListener('abort', release, { once: true }); }
			const isCurrentChat = () => !route && !options.connectionTest && this._provider === provider && !signal.aborted;
			const update = (state: AIModelConnectionState) => {
				if (isCurrentChat() && this._connectionState !== state) {
					this._connectionState = state;
					if (state === 'failed') { this._hasChatResponse = false; }
					this._onDidChangeConnectionState.fire();
				}
			};
			let received = false;
			const stream: AIStreamCallbacks = {
				onToken: token => {
					if (token.trim()) { received = true; }
					callbacks.onToken(token);
				},
				onReasoning: token => callbacks.onReasoning?.(token),
				onUsage: usage => callbacks.onUsage?.(usage),
				onToolUse: (...args) => callbacks.onToolUse(...args),
				onToolResult: (...args) => callbacks.onToolResult(...args),
				onError: error => {
					release();
					if (signal.aborted) { return; }
					if (error instanceof ModelConnectionError) { update('failed'); }
					callbacks.onError(error);
				},
				onDone: reason => {
					release();
					if (signal.aborted) { return; }
					if (reason !== 'aborted' && reason !== 'error') {
						update('configured');
						// A tool handoff or truncated answer can reach the service without
						// completing a reply. Only a final default chat verifies this model.
						if ((reason === 'end_turn' || reason === 'stop_sequence') && received && isCurrentChat() && !this._hasChatResponse) {
							this._hasChatResponse = true;
							this._onDidReceiveFirstChatResponse.fire();
						}
					}
					callbacks.onDone(reason);
				},
			};
			try {
				return provider.streamChat(messages, this.supportsTools(route) ? tools : [], { ...options, reasoningEffort: effort }, stream);
			} catch (error) {
				release();
				throw error;
			}
		}, err => callbacks.onError(err));
	}

	/** Each team member uses its own transport. Never select it globally or
	 * let its responses change the health of the main conversation. */
	private _streamTeamChat(messages: AIMessage[], tools: AITool[], options: AIRequestOptions, callbacks: AIStreamCallbacks): AbortController {
		const controller = new AbortController();
		const retired = new AbortController();
		const resources = new DisposableStore();
		let request: AbortController | undefined;
		const release = () => {
			retired.abort();
			resources.dispose();
		};
		const unavailable = () => new ModelNotConfiguredError(localize('studio.team.unavailable', '协作模型不可用或授权已变更，请检查协作配置和对应的密钥。'));
		const fail = (error: Error) => {
			if (retired.signal.aborted) { return; }
			release();
			request?.abort();
			if (!controller.signal.aborted) { callbacks.onError(error); }
		};
		const revoke = () => fail(unavailable());
		const start = async () => {
			const { teamModel: route, connection, model } = options;
			const binding = route && currentTeamBinding(route);
			if (!route || !binding || !model || model !== binding.modelId || options.projectModel !== undefined
				|| options.singleTextComparison && (!connection || connection !== this._connection || !!tools.length || !options.onRequestTrace)
				|| !acceptAttemptRoute(route, !!options.singleTextComparison)) {
				throw unavailable();
			}
			const { apiType, endpoint } = binding;
			if (typeof endpoint !== 'string') { throw unavailable(); }
			if (endpoint) { modelEndpoint(endpoint); }
			const target = getAICredentialTarget(apiType, endpoint);
			const active = AbortSignal.any([controller.signal, this._requestLifetime.signal, binding.signal]);
			active.addEventListener('abort', revoke, { signal: retired.signal });
			// Change events abort the stream immediately. Avoid rereading the
			// workspace and model catalog on every single token.
			const current = (revalidate = false) => {
				if (retired.signal.aborted) { return false; }
				if (!active.aborted && (connection === undefined || connection === this._connection)
					&& (!revalidate || currentTeamBinding(route) === binding)) { return true; }
				revoke();
				return false;
			};
			if (!current()) { return; }
			const approval = () => getApprovedKeylessEndpoint(apiType, endpoint, this.configurationService.inspect('ai.keylessEndpoint').userLocalValue);
			const keyless = approval();
			resources.add(this.configurationService.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration('ai.keylessEndpoint') && !!keyless !== !!approval()) { revoke(); }
			}));
			if (!keyless) {
				const changes = this.keychainService.apiKeyChanges?.(target) ?? this.keychainService.onDidChangeApiKey;
				resources.add(changes(revoke));
			}
			const credential = keyless ?? (await abortable(this.keychainService.getApiKey(target), retired.signal))?.trim();
			if (!current(true)) { return; }
			if (!credential || !!keyless !== !!approval()) { throw unavailable(); }
			const provider = resources.add(apiType === 'anthropic'
				? new AnthropicProvider(credential, model, endpoint || undefined, this.logService)
				: new CustomProvider(endpoint || defaultOpenAIEndpoint, credential, model, this.logService));
			const allowed = getAIReasoningEfforts(apiType, model, endpoint);
			const reasoningEffort = normalizeAIReasoningEffort(options.reasoningEffort, allowed);
			request = provider.streamChat(messages, tools, { ...options, model, reasoningEffort }, {
				onToken: token => { if (current()) { callbacks.onToken(token); } },
				onReasoning: token => { if (current()) { callbacks.onReasoning?.(token); } },
				onUsage: usage => { if (current()) { callbacks.onUsage?.(usage); } },
				onToolUse: (...args) => { if (current(true)) { callbacks.onToolUse(...args); } },
				onToolResult: (...args) => { if (current()) { callbacks.onToolResult(...args); } },
				onError: fail,
				onDone: reason => {
					if (!current(true)) { return; }
					release();
					callbacks.onDone(reason);
				},
			});
			// A trace observer can revoke a grant before streamChat returns.
			if (retired.signal.aborted) { request.abort(); }
		};
		void start().catch(revoke);
		return controller;
	}

	streamCompletion(prefix: string, suffix: string, fileContext: FileContext, options: AICompletionOptions, callbacks: AICompletionCallbacks): AbortController {
		return this._startStream(provider => provider.streamCompletion(prefix, suffix, fileContext, options, callbacks), err => callbacks.onError(err));
	}

	async embed(texts: string[], signal?: AbortSignal, route?: IndexEmbeddingRoute): Promise<number[][]> {
		if (route === undefined) {
			return this._withProvider(provider => abortable(provider.embed(texts, signal), signal), signal);
		}

		const withdrawn = new AbortController();
		const active = AbortSignal.any([withdrawn.signal, this._requestLifetime.signal, ...(signal ? [signal] : [])]);
		const listeners = new DisposableStore();
		const connection = this._connection;
		const unavailable = () => new ModelNotConfiguredError(localize('studio.embeddingUnavailable', '指定的向量模型不可用，请检查语言设置、已授权的连接或扩展。'));
		const authorized = () => isCurrentIndexEmbeddingRoute(this.configurationService, route) && (route.provider === 'extension'
			|| (this.currentProviderId === 'openai' && connection === this._connection
				&& route.endpoint === (getUserAIConfiguration(this.configurationService, 'ai.apiBase', '') || defaultOpenAIEndpoint)));
		const check = () => {
			active.throwIfAborted();
			if (!authorized()) { throw unavailable(); }
		};
		let rows: number[][];
		try {
			check();
			listeners.add(this.configurationService.onDidChangeConfiguration(e => {
				if ((e.affectsConfiguration('ai.index.embeddingRoutes') && !authorized())
					|| (route.provider === 'openai' && connection !== this._connection)) { withdrawn.abort(); }
			}));
			if (route.provider === 'openai') {
				listeners.add(this._credentialChanges(() => withdrawn.abort()));
				rows = await this._withProvider(provider => {
					check();
					if (!(provider instanceof CustomProvider)) { throw unavailable(); }
					return abortable(provider.embed(texts, active, route), active);
				}, active, connection);
			} else {
				const entry = this.extensions.get(route.endpoint);
				if (!entry?.capabilities.embeddings) { throw unavailable(); }
				if (!entry.models) { await this._discoverEmbeddingModels(entry, active); }
				check();
				const model = entry.models?.find(candidate => candidate.id === route.model);
				if (this.extensions.get(route.endpoint) !== entry || !model || !effectiveStudioLLMCapabilities(entry, model).embeddings) { throw unavailable(); }
				listeners.add(this.extensions.onDidChange(() => {
					if (this.extensions.get(route.endpoint) !== entry || !entry.models?.includes(model)) { withdrawn.abort(); }
				}));
				const provider = this.extensions.create(entry, model);
				try {
					rows = await abortable(provider.embed(texts, active), active);
				} finally {
					provider.dispose();
				}
			}
			check();
		} catch {
			signal?.throwIfAborted();
			// Never forward provider exceptions, which can contain source or credentials.
			throw unavailable();
		} finally {
			listeners.dispose();
		}
		const dimensions = route.dimensions ?? rows[0]?.length;
		if (rows.length !== texts.length || rows.some(row => !Array.isArray(row) || !row.length || row.length !== dimensions || row.length > 65536
			|| !row.every(value => Number.isFinite(value) && Number.isFinite(Math.fround(value))) || !row.some(value => Math.fround(value) !== 0))) {
			throw new ExpectedError(localize('studio.invalidEmbeddingSpace', '返回的向量无效或与指定维度不一致。'));
		}
		return rows;
	}

	// Discovery supersedes the previous request for a registration. Share work
	// between languages and roots, and never supersede the chat initialization.
	private async _discoverEmbeddingModels(entry: StudioLLMEntry, signal: AbortSignal): Promise<void> {
		if (this._extension === entry && this._initializing) {
			await abortable(this._initializing.wait(), signal);
			return;
		}
		let work = this._embeddingDiscovery.get(entry);
		if (!work) {
			const controller = new AbortController();
			work = { controller, pending: this.extensions.discover(entry, controller.signal), readers: 0 };
			this._embeddingDiscovery.set(entry, work);
		}
		work.readers++;
		try {
			await abortable(work.pending, signal);
		} finally {
			if (--work.readers === 0) {
				this._embeddingDiscovery.delete(entry);
				work.controller.abort();
			}
		}
	}

	async listModels(): Promise<AIModel[]> {
		return this._withProvider(provider => provider.listModels());
	}

	// ── Internal ─────────────────────────────────────────────

	private async _initProvider(): Promise<void> {
		if (this._extension || this.currentProviderId === 'extension') { this._extensionGeneration++; }
		this._connection = Object.freeze({});
		this._hasChatResponse = false;
		this._credentialListener.clear();
		this._credentialChanges = Event.None;
		this._discovery?.abort();
		this._discovery = undefined;
		this._extension = undefined;
		this._models = undefined;
		const previous = this._initializing;
		const initializing = this._initializing = new Barrier();
		previous?.open(); // Wake waiters so streams can reject a superseded connection.
		this._provider?.dispose();
		this._provider = null;
		this._projectProvider = undefined;
		let state: AIModelConnectionState = 'unconfigured';
		try {
			const apiType = this.currentProviderId;
			const apiBase = getUserAIConfiguration(this.configurationService, 'ai.apiBase', '');
			const modelId = this.currentModelId;
			if (!modelId) { return; }
			if (apiType === 'extension') {
				state = 'unavailable';
				const service = this.extensions;
				const entry = this._extension = isStudioLLMKey(apiBase) ? service.get(apiBase) : undefined;
				if (!entry) { return; }
				const controller = this._discovery = new AbortController();
				if (!entry.models) {
					try { await service.discover(entry, controller.signal); }
					catch { /* A concurrent editor refresh may already have published this list. */ }
				}
				const models = entry.models;
				if (this._initializing !== initializing || service.get(apiBase) !== entry || !models) { return; }
				this._models = models;
				const model = models.find(m => m.id === modelId);
				if (!model) { return; }
				this._provider = service.create(entry, model);
				this._projectProvider = route => {
					const binding = currentProjectBinding(this.configurationService, route);
					const selected = models.find(m => m.id === route.modelId);
					return selected && binding?.apiType === apiType && binding.endpoint === entry.key && binding.selectedId === modelId
						? service.create(entry, selected) : undefined;
				};
				state = 'configured';
				return;
			}
			const approved = this.configurationService.inspect('ai.keylessEndpoint').userLocalValue;
			const keyless = getApprovedKeylessEndpoint(apiType, apiBase, approved);
			const target = getAICredentialTarget(apiType, apiBase);
			if (!keyless) {
				// Subscribe before the first read, including when the credential is missing.
				this._credentialChanges = this.keychainService.apiKeyChanges?.(target) ?? this.keychainService.onDidChangeApiKey;
				this._credentialListener.value = this._credentialChanges(() => { void this._initProvider(); });
			}
			const credential = keyless ?? (await this.keychainService.getApiKey(target))?.trim();
			if (this._initializing !== initializing) { return; }
			if (!credential) { return; }
			const create = (id: string) => apiType === 'anthropic'
				? new AnthropicProvider(credential, id, apiBase || undefined, this.logService)
				: new CustomProvider(apiBase || defaultOpenAIEndpoint, credential, id, this.logService);
			this._provider = create(modelId);
			// Share the already authorized connection, never the saved group's
			// credential settings. Keep model-specific provider state per stream.
			this._projectProvider = route => {
				const binding = currentProjectBinding(this.configurationService, route);
				return binding?.apiType === apiType && binding.endpoint === apiBase && binding.selectedId === modelId
					? create(route.modelId) : undefined;
			};
			state = 'configured';
			this.logService.info(`[AIModelService] Provider ready: ${apiType}, model ${modelId}`);
		} catch (err) {
			if (this._initializing === initializing) {
				if (this.currentProviderId === 'extension') { state = 'unavailable'; }
				else {
					state = 'failed';
					this.logService.error('[AIModelService] Failed to initialize provider:', err);
				}
			}
		} finally {
			if (this._initializing === initializing) {
				this._initializing = undefined;
				this._connectionState = state;
				this._onDidChangeConnectionState.fire();
			}
			initializing.open();
		}
	}

	private async _withProvider<T>(action: (provider: IAIProvider) => T | Promise<T>, signal?: AbortSignal, streamGeneration?: object): Promise<T> {
		const extensionGeneration = this._extensionGeneration;
		while (this._initializing) {
			await abortable(this._initializing.wait(), signal);
			if (extensionGeneration !== this._extensionGeneration || streamGeneration !== undefined && streamGeneration !== this._connection) {
				throw new ModelNotConfiguredError(localize('studio.projectModelChanged', '当前模型或连接已更改，请确认后重新发送。'));
			}
		}
		signal?.throwIfAborted();
		if (isSelectingAIModel(this.configurationService)) {
			throw new ModelNotConfiguredError(localize('studio.modelChanging', '正在切换模型，切换完成后请重新发送。'));
		}
		if (!this._provider) {
			if (this.currentProviderId === 'extension') { throw new ModelNotConfiguredError('扩展模型不可用。请启用原扩展并重新加载，或在模型菜单中选择其他模型。'); }
			throw new ModelNotConfiguredError(localize('studio.modelNotConfigured', '请打开「模型设置」，填写模型 ID 和 API 密钥，或为本机服务勾选免密连接。'));
		}
		return action(this._provider);
	}

	private _startStream(start: (provider: IAIProvider, signal: AbortSignal) => AbortController, onError: (err: Error) => void): AbortController {
		const controller = new AbortController();
		// The prompt and editor context belong to this selection. A later
		// provider can advertise an identical model ID at another endpoint.
		void this._withProvider(provider => {
			if (controller.signal.aborted) { return; }
			const request = start(provider, controller.signal);
			if (controller.signal.aborted) { request.abort(); }
			else { controller.signal.addEventListener('abort', () => request.abort(), { once: true }); }
		}, controller.signal, this._connection).catch(err => {
			if (!controller.signal.aborted) { onError(err instanceof Error ? err : new Error(String(err))); }
		});
		return controller;
	}

	override dispose(): void {
		this._requestLifetime.abort();
		this._discovery?.abort();
		this._initializing?.open();
		this._initializing = undefined;
		this._provider?.dispose();
		this._provider = null;
		this._projectProvider = undefined;
		super.dispose();
	}
}
