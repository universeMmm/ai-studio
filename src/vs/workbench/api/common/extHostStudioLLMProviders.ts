/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as vscode from 'vscode';
import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { CancellationError, onUnexpectedExternalError } from '../../../base/common/errors.js';
import { IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { parseStudioLLMDefinition, parseStudioLLMModels, studioLLMKey, StudioLLMChatRequest, StudioLLMCompletionRequest, StudioLLMFinish, StudioLLMModel, StudioLLMPart } from '../../../platform/ai/common/llmProvider.js';
import type { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import type { ExtensionDescriptionRegistry } from '../../services/extensions/common/extensionDescriptionRegistry.js';
import type { Proxied } from '../../services/extensions/common/proxyIdentifier.js';
import { ExtHostStudioLLMProvidersShape, IMainContext, MainContext, MainThreadStudioLLMProvidersShape } from './extHost.protocol.js';

type ProviderRegistry = Pick<ExtensionDescriptionRegistry, 'onDidChange' | 'getExtensionDescription'>;

export class ExtHostStudioLLMProviders implements ExtHostStudioLLMProvidersShape {
	private readonly proxy: Proxied<MainThreadStudioLLMProvidersShape>;
	private readonly registrations = new Map<string, { provider: vscode.AILLMProvider; lifetime: CancellationTokenSource }>();
	private readonly keys = new Set<string>();

	constructor(context: IMainContext) {
		this.proxy = context.getProxy(MainContext.MainThreadStudioLLMProviders);
	}

	registerLLMProvider(extension: IExtensionDescription, value: vscode.AILLMDefinition, provider: vscode.AILLMProvider, registry: ProviderRegistry): IDisposable {
		// The legacy proposal check accepts an empty list in Studio.
		if (!extension.enabledApiProposals?.includes('aiLLMProvider')) {
			throw new Error('This extension requires the aiLLMProvider proposal.');
		}
		const owner = extension.identifier.value;
		const definition = parseStudioLLMDefinition(owner, value);
		const key = studioLLMKey(owner, definition);
		const { completion, embeddings } = definition.capabilities;
		if (typeof provider?.provideModels !== 'function' || typeof provider.provideChatResponse !== 'function'
			|| (completion && typeof provider.provideCompletion !== 'function')
			|| (embeddings && typeof provider.provideEmbeddings !== 'function')) {
			throw new Error('The AI model provider is missing a required handler.');
		}
		const handlers: vscode.AILLMProvider = {
			provideModels: provider.provideModels.bind(provider),
			provideChatResponse: provider.provideChatResponse.bind(provider),
			provideCompletion: completion ? provider.provideCompletion!.bind(provider) : undefined,
			provideEmbeddings: embeddings ? provider.provideEmbeddings!.bind(provider) : undefined,
		};
		if (registry.getExtensionDescription(owner) !== extension) { throw new CancellationError(); }
		if (this.keys.has(key)) { throw new Error('This AI model provider is already registered.'); }
		const registration = generateUuid();
		const lifetime = new CancellationTokenSource();
		this.keys.add(key);
		this.registrations.set(registration, { provider: handlers, lifetime });

		const close = (notify: boolean) => {
			if (!this.registrations.delete(registration)) { return; }
			this.keys.delete(key);
			ownerListener.dispose();
			try {
				if (notify) { void this.proxy.$unregisterLLMProvider(registration).catch(onUnexpectedExternalError); }
			} finally {
				lifetime.dispose(true);
			}
		};
		const ownerListener = registry.onDidChange(() => {
			if (registry.getExtensionDescription(owner) !== extension) { close(true); }
		});
		try {
			void this.proxy.$registerLLMProvider(owner, registration, definition).catch(error => {
				close(false);
				onUnexpectedExternalError(error);
			});
		} catch (error) {
			close(false);
			throw error;
		}
		return toDisposable(() => close(true));
	}

	$provideModels(registration: string, token: CancellationToken): Promise<readonly StudioLLMModel[]> {
		return this.invoke(registration, token, async (provider, cancellation) => parseStudioLLMModels(await provider.provideModels(cancellation)));
	}

	$provideChatResponse(registration: string, request: string, data: StudioLLMChatRequest, token: CancellationToken): Promise<StudioLLMFinish> {
		return this.invoke(registration, token, (provider, cancellation, progress) => provider.provideChatResponse(data, progress, cancellation), request);
	}

	$provideCompletion(registration: string, request: string, data: StudioLLMCompletionRequest, token: CancellationToken): Promise<void> {
		return this.invoke(registration, token, async (provider, cancellation, progress) => {
			await provider.provideCompletion!(data, progress, cancellation);
		}, request);
	}

	$provideEmbeddings(registration: string, model: string, texts: readonly string[], token: CancellationToken): Promise<readonly (readonly number[])[]> {
		return this.invoke(registration, token, (provider, cancellation) => provider.provideEmbeddings!(model, texts, cancellation));
	}

	private async invoke<T>(registration: string, token: CancellationToken,
		run: (provider: vscode.AILLMProvider, token: CancellationToken, progress: vscode.Progress<StudioLLMPart | string>) => Thenable<T>, request?: string): Promise<T> {
		const item = this.registrations.get(registration);
		if (!item || token.isCancellationRequested) { throw new CancellationError(); }
		const call = new CancellationTokenSource(token);
		const removal = item.lifetime.token.onCancellationRequested(() => call.cancel());
		const pending = new Set<Promise<void>>();
		let open = true;
		let failed = false;
		const report = (part: StudioLLMPart | string) => {
			if (!open || !request || call.token.isCancellationRequested) { return; }
			// Flush outstanding progress before returning the finish reason. Never
			// let a provider keep writing through a retained progress object.
			const sent = this.proxy.$reportLLMProgress(registration, request, part).catch(() => {
				failed = true;
				call.cancel();
			});
			pending.add(sent);
			void sent.then(() => pending.delete(sent));
		};
		try {
			const result = await raceCancellationError(Promise.resolve(run(item.provider, call.token, { report })), call.token);
			open = false;
			if (pending.size) { await raceCancellationError(Promise.all(pending), call.token); }
			if (call.token.isCancellationRequested) { throw new CancellationError(); }
			return result;
		} catch {
			if (!failed && call.token.isCancellationRequested) { throw new CancellationError(); }
			// Provider exceptions can contain transport credentials or response bodies.
			throw new Error('AI model provider request failed.');
		} finally {
			open = false;
			removal.dispose();
			call.dispose();
		}
	}
}
