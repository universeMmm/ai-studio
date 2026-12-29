/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../../base/common/lifecycle.js';
import { generateUuid, isUUID } from '../../../base/common/uuid.js';
import type { AIMessageContent } from '../../../platform/ai/common/aiTypes.js';
import { IStudioLLMProviderService, parseStudioLLMDefinition, StudioLLMChatRequest, StudioLLMDefinition, StudioLLMPart, StudioLLMProvider } from '../../../platform/ai/common/llmProvider.js';
import type { IProgress } from '../../../platform/progress/common/progress.js';
import { IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../services/extensionManagement/common/extensionManagement.js';
import { extHostNamedCustomer, IExtHostContext } from '../../services/extensions/common/extHostCustomers.js';
import { ExtHostContext, ExtHostStudioLLMProvidersShape, MainContext, MainThreadStudioLLMProvidersShape } from '../common/extHost.protocol.js';
import { onDidWithdrawStudioExtension } from './studioExtensionLifecycle.js';

type StreamProgress = { kind: 'chat'; progress: IProgress<StudioLLMPart> } | { kind: 'completion'; progress: IProgress<string> };

// Never spread the internal options or messages onto the extension RPC. Only
// forward the protocol fields, including tool arguments and image content.
function messageContent(value: string | AIMessageContent[]): string | AIMessageContent[] {
	if (typeof value === 'string') { return value; }
	return value.map(({ type, text, id, name, input, tool_use_id, is_error, content, source }) => ({
		type, text, id, name, input, tool_use_id, is_error,
		content: content === undefined ? undefined : messageContent(content),
		source: source && { type: source.type, media_type: source.media_type, data: source.data },
	}));
}

function chatRequest({ model, messages, tools, maxTokens, temperature }: StudioLLMChatRequest): StudioLLMChatRequest {
	return {
		model, maxTokens, temperature,
		messages: messages.map(({ role, content, reasoningContent, toolCallId, name }) => ({
			role, content: messageContent(content), reasoningContent, toolCallId, name,
		})),
		tools: tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })),
	};
}

@extHostNamedCustomer(MainContext.MainThreadStudioLLMProviders)
export class MainThreadStudioLLMProviders extends Disposable implements MainThreadStudioLLMProvidersShape {
	private readonly proxy: ExtHostStudioLLMProvidersShape;
	private readonly registrations = this._register(new DisposableMap<string, DisposableStore>());
	private readonly owners = new Map<string, string>();
	private readonly revoked = new Set<string>();
	private readonly streams = new Map<string, { registration: string; token: CancellationToken; output: StreamProgress }>();

	constructor(
		context: IExtHostContext,
		@IStudioLLMProviderService private readonly service: IStudioLLMProviderService,
		@IWorkbenchExtensionEnablementService enablement: IWorkbenchExtensionEnablementService,
		@IWorkbenchExtensionManagementService management: IWorkbenchExtensionManagementService,
	) {
		super();
		this.proxy = context.getProxy(ExtHostContext.ExtHostStudioLLMProviders);
		this._register(onDidWithdrawStudioExtension(enablement, management, key => {
			this.revoked.add(key);
			for (const [registration, owner] of this.owners) {
				if (key === owner) { this.registrations.deleteAndDispose(registration); }
			}
		}));
	}

	async $registerLLMProvider(extensionId: string, registration: string, value: StudioLLMDefinition): Promise<void> {
		const definition = parseStudioLLMDefinition(extensionId, value);
		const owner = extensionId.toLowerCase();
		if (this._store.isDisposed || this.revoked.has(owner)) { throw new CancellationError(); }
		if (!isUUID(registration) || this.registrations.has(registration)) { throw new Error('Invalid model provider registration.'); }
		const store = new DisposableStore();
		const lifetime = new CancellationTokenSource();
		store.add(toDisposable(() => {
			this.owners.delete(registration);
			lifetime.dispose(true);
		}));
		this.registrations.set(registration, store);
		this.owners.set(registration, owner);

		const invoke = async <T>(token: CancellationToken, run: (request: string, token: CancellationToken) => Promise<T>, output?: StreamProgress): Promise<T> => {
			if (store.isDisposed || token.isCancellationRequested) { throw new CancellationError(); }
			const call = new CancellationTokenSource(token);
			const removal = lifetime.token.onCancellationRequested(() => call.cancel());
			const request = generateUuid();
			if (output) { this.streams.set(request, { registration, token: call.token, output }); }
			try {
				const result = await raceCancellationError(run(request, call.token), call.token);
				if (call.token.isCancellationRequested) { throw new CancellationError(); }
				return result;
			} catch {
				if (call.token.isCancellationRequested) { throw new CancellationError(); }
				throw new Error('AI model provider request failed.');
			} finally {
				this.streams.delete(request);
				removal.dispose();
				call.dispose();
			}
		};

		const provider: StudioLLMProvider = {
			provideModels: token => invoke(token, (_, cancellation) => this.proxy.$provideModels(registration, cancellation)),
			provideChatResponse: (data, progress, token) => invoke(token,
				(request, cancellation) => this.proxy.$provideChatResponse(registration, request, chatRequest(data), cancellation),
				{ kind: 'chat', progress }),
			provideCompletion: definition.capabilities.completion ? ({ model, prefix, suffix, maxTokens, temperature, stopSequences }, progress, token) =>
				invoke(token, (request, cancellation) => this.proxy.$provideCompletion(registration, request, {
					model, prefix, suffix, maxTokens, temperature, stopSequences,
				}, cancellation), { kind: 'completion', progress }) : undefined,
			provideEmbeddings: definition.capabilities.embeddings ? (model, texts, token) =>
				invoke(token, (_, cancellation) => this.proxy.$provideEmbeddings(registration, model, texts, cancellation)) : undefined,
		};
		try {
			const disposable = this.service.register(owner, definition, provider);
			if (store.isDisposed) { disposable.dispose(); throw new CancellationError(); }
			store.add(disposable);
		} catch (error) {
			this.registrations.deleteAndDispose(registration);
			throw error;
		}
	}

	async $unregisterLLMProvider(registration: string): Promise<void> {
		this.registrations.deleteAndDispose(registration);
	}

	async $reportLLMProgress(registration: string, request: string, part: StudioLLMPart | string): Promise<void> {
		const stream = this.streams.get(request);
		if (!stream || stream.registration !== registration || stream.token.isCancellationRequested) { return; }
		if (stream.output.kind === 'chat' && typeof part !== 'string') {
			stream.output.progress.report(part);
		} else if (stream.output.kind === 'completion' && typeof part === 'string') {
			stream.output.progress.report(part);
		} else {
			throw new Error('Invalid model response part.');
		}
	}
}
