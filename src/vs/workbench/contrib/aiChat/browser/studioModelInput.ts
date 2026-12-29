/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { DisposableStore } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { getUserAIConfiguration } from '../../../../platform/ai/common/aiSecurityConfiguration.js';
import { type ModelInputBinding, reviewModelInput } from '../../../../platform/ai/common/modelInput.js';
import { chatModelPlan } from '../../../../platform/ai/common/modelPlan.js';
import { resolveProjectModel } from '../../../../platform/ai/common/projectModel.js';
import { reviewTeamConnections, type TeamInputOverview } from '../../../../platform/ai/common/teamModelInput.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { ILanguageModelsConfigurationService } from '../../chat/common/languageModelsConfiguration.js';
import { workspaceTeamModels } from '../../chat/common/workspaceTeamModels.js';

/** Compare only the local allowlist and context windows. Never acquire a
 * team grant or read credentials when revisiting an old conversation. */
export function watchTeamConnections(accessor: ServicesAccessor, info: TeamInputOverview, lifetime: DisposableStore, invalidate: () => void) {
	if (!info.scope || info.requests.some(item => !item.memberConnection || !item.budget)) { return; }
	const profiles = accessor.get(IUserDataProfileService);
	const profile = profiles.currentProfile.id;
	const workspace = workspaceTeamModels(accessor);
	const key = workspace.key();
	const read = () => {
		try { return workspace.catalog().models; }
		catch { return undefined; }
	};
	const choices = read();
	if (!choices) { return; }
	lifetime.add(profiles.onDidChangeCurrentProfile(invalidate));
	lifetime.add(accessor.get(ILanguageModelsConfigurationService).onDidChangeLanguageModelGroups(invalidate));
	lifetime.add(accessor.get(IStorageService).onDidChangeValue(StorageScope.WORKSPACE, key, lifetime)(invalidate));
	return {
		profile,
		state: reviewTeamConnections(info, profile, choices),
		current: () => !lifetime.isDisposed && profiles.currentProfile.id === profile && equals(choices, read()),
	};
}

const modelSettings = [
	'ai.apiType', 'ai.apiBase', 'ai.modelId', 'ai.modelName', 'ai.keylessEndpoint',
	'ai.modelContextTokens', 'ai.chat.maxTokens', 'ai.reasoningEffort',
];

/** Read local selections only, after the project file has matched. No probe,
 * model listing, credential lookup, selection change or history-based route. */
export function watchModelInput(accessor: ServicesAccessor, binding: ModelInputBinding, preferred: string | undefined,
	lifetime: DisposableStore, invalidate: () => void) {
	const configuration = accessor.get(IConfigurationService);
	const profiles = accessor.get(IUserDataProfileService);
	const profile = profiles.currentProfile.id;
	lifetime.add(profiles.onDidChangeCurrentProfile(invalidate));
	lifetime.add(configuration.onDidChangeConfiguration(event => {
		if (modelSettings.some(key => event.affectsConfiguration(key))) { invalidate(); }
	}));
	const provider = getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai');
	if (provider !== 'openai' && provider !== 'anthropic') { return; }
	const models = accessor.get(IAIModelService);
	const groups = accessor.get(ILanguageModelsConfigurationService);
	const { connection, connectionState } = models;
	const stable = () => models.connection === connection && models.connectionState === connectionState
		&& profiles.currentProfile.id === profile && models.currentProviderId === provider;
	lifetime.add(models.onDidChangeConnectionState(() => { if (!stable()) { invalidate(); } }));
	lifetime.add(groups.onDidChangeLanguageModelGroups(invalidate));
	const resolve = () => {
		try {
			if (!connection || connectionState !== 'configured' || !stable()
				|| models.currentModelId !== getUserAIConfiguration(configuration, 'ai.modelId', '').trim()) { return; }
			const selection = resolveProjectModel(configuration, groups.getLanguageModelsProviderGroups(), preferred, binding.images);
			return chatModelPlan(configuration, selection, preferred);
		} catch { return undefined; }
	};
	const plan = resolve();
	return {
		state: reviewModelInput(binding, plan),
		current: () => !lifetime.isDisposed && stable() && equals(plan, resolve()),
	};
}
