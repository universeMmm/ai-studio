/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { SequencerByKey } from '../../../base/common/async.js';
import { isStudioLLMKey } from './llmProvider.js';
import { equals } from '../../../base/common/objects.js';
import { localize } from '../../../nls.js';
import { ConfigurationTarget, IConfigurationService } from '../../configuration/common/configuration.js';
import { getAICredentialTarget, getApprovedKeylessEndpoint, getUserAIConfiguration } from './aiSecurityConfiguration.js';

const selections = new SequencerByKey<IConfigurationService>();

interface ModelSelection {
	readonly name: string;
	readonly modelId: string;
	readonly apiType: string;
	readonly endpoint: string;
	readonly keylessEndpoint?: unknown;
}

export function isSelectingAIModel(configuration: IConfigurationService): boolean {
	return !!selections.peek(configuration);
}

/**
 * The editor and picker share one write queue. A blank model ID keeps other
 * windows and a restarted workbench disconnected during a partial save.
 * Publish the new ID only when both endpoint and credential policy agree.
 */
export function selectAIModel(configuration: IConfigurationService, selection: ModelSelection): Promise<void> {
	return selections.queue(configuration, async () => {
		const { apiType, endpoint, modelId, name } = selection;
		if (apiType === 'extension') {
			if (!isStudioLLMKey(endpoint) || !modelId.trim()) { throw new Error('扩展模型或服务目标无效。'); }
		} else { getAICredentialTarget(apiType, endpoint); }
		const approval = getApprovedKeylessEndpoint(apiType, endpoint, selection.keylessEndpoint);
		const changes = [
			{ key: 'ai.apiType', value: apiType, target: ConfigurationTarget.USER },
			{ key: 'ai.apiBase', value: endpoint, target: ConfigurationTarget.USER },
			{ key: 'ai.keylessEndpoint', value: approval, target: ConfigurationTarget.USER_LOCAL },
			{ key: 'ai.modelName', value: name, target: ConfigurationTarget.USER },
		].map(change => {
			const inspected = configuration.inspect(change.key);
			return { ...change, previous: change.target === ConfigurationTarget.USER_LOCAL ? inspected.userLocalValue : inspected.userValue };
		}).filter(change => !equals(change.previous, change.value));
		const id = configuration.inspect<string>('ai.modelId');
		const previousId = id.userValue;
		if (!changes.length && previousId === modelId) { return; }
		if (id.policyValue !== undefined || changes.some(change => configuration.inspect(change.key).policyValue !== undefined)) {
			throw new Error(localize('studio.selection.locked', '模型由策略管理，无法切换。'));
		}

		const writeId = (id: string | undefined) => configuration.updateValue('ai.modelId', id, ConfigurationTarget.USER);
		const applied: typeof changes = [];
		if (changes.some(change => change.key !== 'ai.modelName') && previousId) {
			await writeId('');
			if (getUserAIConfiguration(configuration, 'ai.modelId', '')) {
				throw new Error(localize('studio.selection.locked', '模型由策略管理，无法切换。'));
			}
		}
		try {
			for (const change of changes) {
				await configuration.updateValue(change.key, change.value, change.target);
				applied.push(change);
			}
			const actualApproval = configuration.inspect('ai.keylessEndpoint').userLocalValue;
			if (getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai') !== apiType
				|| getUserAIConfiguration<string>(configuration, 'ai.apiBase', '') !== endpoint
				|| !equals(getApprovedKeylessEndpoint(apiType, endpoint, actualApproval), approval)) {
				throw new Error(localize('studio.selection.changed', '连接配置已变更，请重新选择模型。'));
			}
			await writeId(modelId);
		} catch (error) {
			// If rollback also fails, do not re-enable an incomplete connection.
			await writeId('');
			for (const change of applied.reverse()) {
				await configuration.updateValue(change.key, change.previous, change.target);
			}
			await writeId(previousId);
			throw error;
		}
	});
}

/** Forget the removed selection without deleting an origin key shared by other profiles. */
export function clearRemovedAIModel(configuration: IConfigurationService, name: string): Promise<void> {
	return selections.queue(configuration, async () => {
		if (!name || getUserAIConfiguration<string>(configuration, 'ai.modelName', '') !== name) { return; }
		await configuration.updateValue('ai.modelId', '', ConfigurationTarget.USER);
		await configuration.updateValue('ai.keylessEndpoint', undefined, ConfigurationTarget.USER_LOCAL);
		await configuration.updateValue('ai.modelName', '', ConfigurationTarget.USER);
	});
}
