/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

declare module 'vscode' {
	/** Streaming chat is required. All other capabilities default to unavailable. */
	export interface AILLMCapabilities {
		readonly tools?: boolean;
		readonly vision?: boolean;
		readonly completion?: boolean;
		readonly embeddings?: boolean;
	}

	export interface AILLMDefinition {
		/** Stable local ID. The host adds the registering extension's identity. */
		readonly id: string;
		readonly label: string;
		/** Stable, non-secret service identifier. Change this when the destination changes. */
		readonly target: string;
		readonly capabilities: AILLMCapabilities;
	}

	export interface AILLMModel {
		readonly id: string;
		readonly name: string;
		readonly contextWindowTokens?: number;
		/** Model-specific limits cannot grant features absent from the provider. */
		readonly capabilities?: AILLMCapabilities;
	}

	export type AILLMMessageRole = 'user' | 'assistant' | 'system' | 'tool';
	export type AILLMContentType = 'text' | 'tool_use' | 'tool_result' | 'image';
	export type AILLMImageEncoding = 'base64';

	export interface AILLMContent {
		readonly type: AILLMContentType;
		readonly text?: string;
		readonly id?: string;
		readonly name?: string;
		readonly input?: Record<string, unknown>;
		readonly tool_use_id?: string;
		readonly content?: string | readonly AILLMContent[];
		readonly is_error?: boolean;
		readonly source?: { readonly type: AILLMImageEncoding; readonly media_type: string; readonly data: string };
	}

	export interface AILLMMessage {
		readonly role: AILLMMessageRole;
		readonly content: string | readonly AILLMContent[];
		readonly reasoningContent?: string;
		readonly toolCallId?: string;
		readonly name?: string;
	}

	export interface AILLMTool {
		readonly name: string;
		readonly description: string;
		/** JSON Schema for the object passed with a tool call. */
		readonly input_schema: object;
	}

	export interface AILLMChatRequest {
		readonly model: string;
		readonly messages: readonly AILLMMessage[];
		readonly tools: readonly AILLMTool[];
		readonly maxTokens: number;
		readonly temperature: number;
	}

	export type AILLMTextPartKind = 'text' | 'reasoning';
	export type AILLMToolPartKind = 'tool';
	export type AILLMUsagePartKind = 'usage';

	/** Report deltas in order. Report each complete tool call once, with its own ID. */
	export type AILLMPart =
		| { readonly kind: AILLMTextPartKind; readonly text: string }
		| { readonly kind: AILLMToolPartKind; readonly id: string; readonly name: string; readonly input: Record<string, unknown> }
		| { readonly kind: AILLMUsagePartKind; readonly inputTokens: number; readonly outputTokens: number };

	export type AILLMFinish = 'end_turn' | 'max_tokens' | 'tool_use';

	export interface AILLMCompletionRequest {
		readonly model: string;
		readonly prefix: string;
		readonly suffix: string;
		readonly maxTokens: number;
		readonly temperature: number;
		readonly stopSequences: readonly string[];
	}

	export interface AILLMProvider {
		provideModels(token: CancellationToken): Thenable<readonly AILLMModel[]>;
		/** Resolve with an explicit finish reason after the last part. Reject interrupted streams. */
		provideChatResponse(request: AILLMChatRequest, progress: Progress<AILLMPart>, token: CancellationToken): Thenable<AILLMFinish>;
		/** Required if the provider declares completion support. Report text deltas in order. */
		provideCompletion?(request: AILLMCompletionRequest, progress: Progress<string>, token: CancellationToken): Thenable<void>;
		/** Required if the provider declares embedding support. Preserve input order. */
		provideEmbeddings?(model: string, texts: readonly string[], token: CancellationToken): Thenable<readonly (readonly number[])[]>;
	}

	export namespace ai {
		/**
		 * Register a model service for AI Studio. The extension manages its own
		 * credentials. Never include secrets in identifiers, labels or model metadata.
		 * Stop work on cancellation. Disposing cancels outstanding requests and
		 * removes the live service. Add the disposable to {@link ExtensionContext.subscriptions}.
		 */
		export function registerLLMProvider(definition: AILLMDefinition, provider: AILLMProvider): Disposable;
	}
}
