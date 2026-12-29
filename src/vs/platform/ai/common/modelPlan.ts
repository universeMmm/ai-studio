/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { deepFreeze } from '../../../base/common/objects.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import { applyAnthropicEffort, applyOpenAIReasoning, getAIReasoningEfforts, normalizeAIReasoningEffort } from './aiReasoning.js';
import { getUserAIConfiguration } from './aiSecurityConfiguration.js';
import { resolveAgentContextLimits } from './contextCompaction.js';
import { isSelectingAIModel } from './modelSelection.js';
import { modelEndpoint } from './modelTransport.js';
import { currentProjectBinding, isModelContextWindow, type ProjectModelSelection } from './projectModel.js';

/** Transient comparison input only. Never persist the URL or model ID. */
export interface ModelPlan {
	readonly provider: 'openai' | 'anthropic';
	readonly url: string;
	readonly fields: Readonly<Record<string, unknown>>;
	readonly contextTokens: number;
	readonly cache: boolean;
	readonly source: 'project' | 'user' | 'fallback';
}

function validId(id: unknown): id is string {
	return typeof id === 'string' && id.length > 0 && id === id.trim() && id.isWellFormed()
		&& !/[\p{Cc}\p{Cf}]/u.test(id) && !id.includes('://');
}

/** Mirror main chat's selection and both built-in serializers. The caller must
 * still verify the actual POST, including its final destination. A usage-only
 * compatibility retry can omit stream_options without changing this plan. */
export function chatModelPlan(configuration: IConfigurationService, selection: ProjectModelSelection, preferredModelId?: string): ModelPlan | undefined {
	try {
		if (isSelectingAIModel(configuration)) { return; }
		const provider = getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai');
		const endpoint = getUserAIConfiguration(configuration, 'ai.apiBase', '');
		const active = getUserAIConfiguration(configuration, 'ai.modelId', '').trim();
		const { modelId, projectModel, modelWindow, reason } = selection;
		if ((provider !== 'openai' && provider !== 'anthropic') || !validId(active) || !validId(modelId)
			|| (preferredModelId !== undefined && !validId(preferredModelId))) { return; }
		// A query can contain a secret or select a different deployment. Do
		// not strip it and incorrectly compare two distinct routes as equal.
		if (typeof endpoint !== 'string' || !endpoint.isWellFormed() || endpoint !== endpoint.trim()
			|| /[?#\\\p{Cc}\p{Cf}]/u.test(endpoint) || (endpoint && !/^https?:\/\/[^/@]+(?:\/|$)/i.test(endpoint))) { return; }
		if (modelWindow !== undefined && (modelWindow.modelId !== modelId || modelWindow.apiType !== provider
			|| modelWindow.endpoint !== endpoint || !isModelContextWindow(modelWindow.contextWindowTokens))) { return; }
		if (projectModel !== undefined) {
			const binding = currentProjectBinding(configuration, projectModel);
			if (!binding || binding.modelWindow !== modelWindow || projectModel.modelId !== modelId
				|| preferredModelId !== modelId || active === modelId || reason !== undefined) { return; }
		} else {
			if (modelId !== active) { return; }
			if (preferredModelId && preferredModelId !== active) {
				if (!reason || !['unavailable', 'ambiguous', 'connection', 'policy', 'vision'].includes(reason)) { return; }
			} else if (reason !== undefined) { return; }
		}
		const output = configuration.getValue<number>('ai.chat.maxTokens');
		if (output !== undefined && (!Number.isFinite(output) || output < 1)) { return; }
		const { maxContextTokens, maxTokens } = resolveAgentContextLimits(configuration, output, modelWindow, projectModel);
		const requested = getUserAIConfiguration<string>(configuration, 'ai.reasoningEffort', 'default');
		if (!['default', 'low', 'medium', 'high'].includes(requested)) { return; }
		const effort = normalizeAIReasoningEffort(requested, getAIReasoningEfforts(provider, modelId, endpoint));
		const apiBase = endpoint || (provider === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com');
		const url = modelEndpoint(apiBase);
		const base = url.pathname.replace(/\/+$/, '');
		const fields: Record<string, unknown> = { model: modelId, max_tokens: maxTokens, temperature: 0, stream: true };
		if (provider === 'openai') {
			url.pathname = base + '/chat/completions';
			applyOpenAIReasoning(fields, modelId, apiBase, effort);
		} else {
			url.pathname = base + (base.endsWith('/v1') ? '/messages' : '/v1/messages');
			fields.thinking = { type: 'disabled' };
			applyAnthropicEffort(fields, modelId, apiBase, effort);
		}
		return deepFreeze<ModelPlan>({
			provider, url: url.href, fields, contextTokens: maxContextTokens, cache: provider === 'anthropic',
			source: reason ? 'fallback' : preferredModelId ? 'project' : 'user',
		});
	} catch { return undefined; }
}
