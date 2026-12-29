/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IConfigurationService } from '../../configuration/common/configuration.js';
import { getUserAIConfiguration } from './aiSecurityConfiguration.js';
import { isSelectingAIModel } from './modelSelection.js';
import { resolveProjectModel } from './projectModel.js';

interface TeamChatSelection {
	readonly identifier?: string;
	readonly metadata?: {
		readonly vendor: string;
		readonly id: string;
		readonly name: string;
		readonly family: string;
		readonly studioExtension?: { readonly key: string; readonly available: boolean };
	};
}

/** The team uses the existing chat connection for coordination and summaries.
 * A picker identifier can veto a stale connection, never select another one.
 * Ordinary chat keeps the project's optional model preference. */
export function resolveChatTurnModel(
	configuration: IConfigurationService, groups: Parameters<typeof resolveProjectModel>[1],
	preferredModelId: string | undefined, requireVision: boolean, team?: TeamChatSelection,
) {
	if (!team) {
		return { selection: resolveProjectModel(configuration, groups, preferredModelId, requireVision), preferredModelId };
	}
	if (isSelectingAIModel(configuration)) { return; }
	const selection = resolveProjectModel(configuration, groups);
	if (!selection.modelId) { return; }
	// A single-member retry has no picker identifier. Its original model and
	// connection are checked by the agent against the prior delegation scope.
	if (team.identifier !== undefined) {
		const name = getUserAIConfiguration(configuration, 'ai.modelName', '');
		const apiType = getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai');
		const endpoint = getUserAIConfiguration(configuration, 'ai.apiBase', '');
		const { metadata } = team;
		// CustomModelProvider keys entries by configuration name. Two saved
		// connections can legitimately serve the same provider model ID.
		if (!name || team.identifier !== 'ai-studio:' + name || metadata?.vendor !== 'ai-studio'
			|| metadata.id !== name || metadata.name !== name || metadata.family !== selection.modelId) { return; }
		const matches = groups.filter(group => group.vendor === 'ai-studio' && group.name === name);
		const settings = matches.length === 1 ? matches[0].settings : undefined;
		const row = settings && Object.hasOwn(settings, name) ? settings[name] : undefined;
		if (!row || row.modelId !== selection.modelId || row.apiType !== apiType || row.endpoint !== endpoint) { return; }
		if (apiType === 'extension' ? !metadata.studioExtension?.available || metadata.studioExtension.key !== endpoint
			: metadata.studioExtension !== undefined || apiType !== 'openai' && apiType !== 'anthropic') { return; }
	}
	return { selection, preferredModelId: undefined };
}
