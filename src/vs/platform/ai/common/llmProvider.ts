/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import type { CancellationToken } from '../../../base/common/cancellation.js';
import { ExpectedError } from '../../../base/common/errors.js';
import type { Event } from '../../../base/common/event.js';
import type { IDisposable } from '../../../base/common/lifecycle.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { IProgress } from '../../progress/common/progress.js';
import type { IAIProvider } from './aiProvider.js';
import type { AIMessage, AITool } from './aiTypes.js';

export interface StudioLLMCapabilities {
	readonly tools?: boolean;
	readonly vision?: boolean;
	readonly completion?: boolean;
	readonly embeddings?: boolean;
}

export interface StudioLLMDefinition {
	readonly id: string;
	readonly label: string;
	/** Stable, non-secret service identifier chosen by the extension. */
	readonly target: string;
	readonly capabilities: StudioLLMCapabilities;
}

export interface StudioLLMModel {
	readonly id: string;
	readonly name: string;
	readonly contextWindowTokens?: number;
	readonly capabilities?: StudioLLMCapabilities;
}

export interface StudioLLMChatRequest {
	readonly model: string;
	readonly messages: readonly AIMessage[];
	readonly tools: readonly AITool[];
	readonly maxTokens: number;
	readonly temperature: number;
}

export type StudioLLMPart = { kind: 'text' | 'reasoning'; text: string }
	| { kind: 'tool'; id: string; name: string; input: Record<string, unknown> }
	| { kind: 'usage'; inputTokens: number; outputTokens: number };

export type StudioLLMFinish = 'end_turn' | 'max_tokens' | 'tool_use';

export interface StudioLLMCompletionRequest {
	readonly model: string;
	readonly prefix: string;
	readonly suffix: string;
	readonly maxTokens: number;
	readonly temperature: number;
	readonly stopSequences: readonly string[];
}

export interface StudioLLMProvider {
	provideModels(token: CancellationToken): Promise<readonly StudioLLMModel[]>;
	provideChatResponse(request: StudioLLMChatRequest, progress: IProgress<StudioLLMPart>, token: CancellationToken): Promise<StudioLLMFinish>;
	provideCompletion?(request: StudioLLMCompletionRequest, progress: IProgress<string>, token: CancellationToken): Promise<void>;
	provideEmbeddings?(model: string, texts: readonly string[], token: CancellationToken): Promise<readonly (readonly number[])[]>;
}

export interface StudioLLMEntry extends StudioLLMDefinition {
	readonly key: string;
	readonly extensionId: string;
	readonly models: readonly StudioLLMModel[] | undefined;
}

export const IStudioLLMProviderService = createDecorator<IStudioLLMProviderService>('studioLLMProviderService');

export interface IStudioLLMProviderService {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<void>;
	register(extensionId: string, definition: StudioLLMDefinition, provider: StudioLLMProvider): IDisposable;
	list(): readonly StudioLLMEntry[];
	get(key: string): StudioLLMEntry | undefined;
	discover(entry: StudioLLMEntry, signal: AbortSignal): Promise<readonly StudioLLMModel[]>;
	probe(entry: StudioLLMEntry, modelId: string, signal: AbortSignal): Promise<void>;
	create(entry: StudioLLMEntry, model: StudioLLMModel): IAIProvider;
}

export function studioLLMKey(extensionId: string, definition: Pick<StudioLLMDefinition, 'id' | 'target'>): string {
	return 'ai.' + extensionId.toLowerCase() + '.' + definition.id + '/' + definition.target;
}

export function isStudioLLMKey(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 357 && /^ai\.[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.[A-Za-z][A-Za-z0-9_-]{0,47}\/[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value);
}

function object(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k));
}

function label(value: unknown, limit: number): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= limit && value.trim() === value && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);
}

const features = ['tools', 'vision', 'completion', 'embeddings'] as const;

function capabilities(value: unknown): StudioLLMCapabilities {
	if (!object(value, features) || !Object.values(value).every(item => typeof item === 'boolean')) {
		throw new ExpectedError('扩展模型能力声明无效。');
	}
	return Object.freeze({ ...value });
}

export function parseStudioLLMDefinition(extensionId: string, value: unknown): StudioLLMDefinition {
	if (typeof extensionId !== 'string' || extensionId.length > 256 || !/^[a-zA-Z0-9][a-zA-Z0-9-]*\.[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(extensionId)
		|| !object(value, ['id', 'target', 'label', 'capabilities']) || !label(value.label, 100)
		|| typeof value.id !== 'string' || typeof value.target !== 'string'
		|| ![value.id, value.target].every(item => /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(item))) {
		throw new ExpectedError('扩展模型提供方或服务目标无效。');
	}
	return Object.freeze({ id: value.id, target: value.target, label: value.label, capabilities: capabilities(value.capabilities) });
}

export function parseStudioLLMModels(value: unknown): readonly StudioLLMModel[] {
	if (!Array.isArray(value) || value.length > 512) { throw new ExpectedError('扩展模型列表无效。'); }
	const ids = new Set<string>();
	return Object.freeze(Array.from(value, (row: unknown) => {
		if (!object(row, ['id', 'name', 'contextWindowTokens', 'capabilities']) || !label(row.id, 256) || !label(row.name, 140)
			|| ids.has(row.id) || /\s/.test(row.id) || (row.contextWindowTokens !== undefined && (typeof row.contextWindowTokens !== 'number'
				|| !Number.isSafeInteger(row.contextWindowTokens) || row.contextWindowTokens < 4096 || row.contextWindowTokens > 2_000_000))) {
			throw new ExpectedError('模型 ID 重复或模型信息无效。');
		}
		ids.add(row.id);
		return Object.freeze({ id: row.id, name: row.name, contextWindowTokens: row.contextWindowTokens,
			capabilities: row.capabilities === undefined ? undefined : capabilities(row.capabilities) });
	}));
}

/** A model can narrow its provider's declared capabilities, never add new ones. */
export function effectiveStudioLLMCapabilities(entry: StudioLLMEntry, model: StudioLLMModel): StudioLLMCapabilities {
	const result: Record<string, boolean> = {};
	for (const key of features) { result[key] = entry.capabilities[key] === true && model.capabilities?.[key] !== false; }
	return Object.freeze(result);
}
