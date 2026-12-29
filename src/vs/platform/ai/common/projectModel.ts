/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IConfigurationService } from '../../configuration/common/configuration.js';
import { getUserAIConfiguration } from './aiSecurityConfiguration.js';
import type { ModelWindow } from './aiTypes.js';
import { isStudioLLMKey } from './llmProvider.js';
import { modelEndpoint } from './modelTransport.js';

interface SavedGroup {
	readonly vendor: string;
	readonly name: string;
	readonly settings?: Record<string, Record<string, unknown>>;
}

export type ProjectModelFallback = 'unavailable' | 'ambiguous' | 'connection' | 'policy' | 'vision';

/** Only the host can issue a route. A model name in a prompt, tool call or
 * restored transcript must never be enough to select a provider. */
export interface ProjectModelRoute {
	readonly modelId: string;
}

export interface ProjectModelSelection {
	readonly modelId: string;
	readonly modelWindow?: ModelWindow;
	readonly projectModel?: ProjectModelRoute;
	readonly reason?: ProjectModelFallback;
}

interface Binding {
	readonly configuration: IConfigurationService;
	readonly selectedId: string;
	readonly apiType: string;
	readonly endpoint: string;
	readonly modelWindow?: ModelWindow;
}

// Neither connection details nor a reusable route are serialized into options.
const bindings = new WeakMap<ProjectModelRoute, Binding>();

/** The same range as ai.modelContextTokens. Provider declarations must be
 * exact token counts, never strings, output limits or estimates from a name. */
export function isModelContextWindow(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 4096 && value <= 2_000_000;
}

function savedSettings(group: SavedGroup): Record<string, unknown> | undefined {
	const { settings, name } = group;
	if (!settings || !Object.hasOwn(settings, name)) { return undefined; }
	const row = settings[name];
	return row && ['apiType', 'modelId', 'endpoint'].every(field => Object.hasOwn(row, field)) ? row : undefined;
}

function locked(configuration: IConfigurationService): boolean {
	return configuration.inspect('ai.modelId').policyValue !== undefined || configuration.inspect('ai.modelName').policyValue !== undefined;
}

/** The project supplies a model ID only. Match it against the user's saved
 * models on the active connection, including its exact path and query. */
export function resolveProjectModel(configuration: IConfigurationService, groups: readonly SavedGroup[], preferredModelId?: string, requireVision = false): ProjectModelSelection {
	const modelId = getUserAIConfiguration(configuration, 'ai.modelId', '').trim();
	const name = getUserAIConfiguration(configuration, 'ai.modelName', '');
	const apiType = getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai');
	const endpoint = getUserAIConfiguration(configuration, 'ai.apiBase', '');
	const studio = groups.filter(group => group.vendor === 'ai-studio' && group.name);
	const selected = studio.filter(group => group.name === name);
	const windowFor = (row: Record<string, unknown> | undefined, id: string): ModelWindow | undefined => {
		if (!row || row.modelId !== id || row.apiType !== apiType || row.endpoint !== endpoint
			|| !Object.hasOwn(row, 'contextWindowTokens') || !isModelContextWindow(row.contextWindowTokens)) { return undefined; }
		return Object.freeze({ modelId: id, apiType, endpoint, contextWindowTokens: row.contextWindowTokens });
	};
	const current = { modelId, modelWindow: windowFor(selected.length === 1 ? savedSettings(selected[0]) : undefined, modelId) };
	if (!preferredModelId || preferredModelId === modelId) { return current; }
	if (locked(configuration)) { return { ...current, reason: 'policy' }; }
	const candidates = studio.filter(group => savedSettings(group)?.modelId === preferredModelId);
	if (!modelId || !candidates.length) { return { ...current, reason: 'unavailable' }; }
	if ((apiType !== 'openai' && apiType !== 'anthropic' && !(apiType === 'extension' && isStudioLLMKey(endpoint))) || typeof endpoint !== 'string') { return { ...current, reason: 'connection' }; }
	try { if (apiType !== 'extension') { modelEndpoint(endpoint); } } catch { return { ...current, reason: 'connection' }; }
	const matches = candidates.filter(group => {
		const row = savedSettings(group);
		return row?.apiType === apiType && row.endpoint === endpoint;
	});
	if (!matches.length) { return { ...current, reason: 'connection' }; }
	if (matches.length !== 1 || studio.filter(group => group.name === matches[0].name).length !== 1) { return { ...current, reason: 'ambiguous' }; }
	const row = savedSettings(matches[0]);
	if (requireVision && row?.vision !== true) { return { ...current, reason: 'vision' }; }
	const modelWindow = windowFor(row, preferredModelId);
	const projectModel = Object.freeze({ modelId: preferredModelId });
	bindings.set(projectModel, { configuration, selectedId: modelId, apiType, endpoint, modelWindow });
	return { modelId: preferredModelId, modelWindow, projectModel };
}

/** Reject stale routes after a model switch, including while waiting for
 * provider initialization. Re-resolve on the next turn instead of rerouting. */
export function currentProjectBinding(configuration: Pick<IConfigurationService, 'inspect'>, route: ProjectModelRoute): Binding | undefined {
	const binding = bindings.get(route);
	if (!binding || binding.configuration !== configuration || locked(binding.configuration)
		|| binding.selectedId !== getUserAIConfiguration(binding.configuration, 'ai.modelId', '').trim()
		|| binding.apiType !== getUserAIConfiguration<string>(binding.configuration, 'ai.apiType', 'openai')
		|| binding.endpoint !== getUserAIConfiguration(binding.configuration, 'ai.apiBase', '')) { return undefined; }
	return binding;
}
