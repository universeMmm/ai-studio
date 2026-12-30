/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../../base/common/errors.js';
import { teamCatalog } from '../../../../platform/ai/common/modelTeam.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { ILanguageModelsConfigurationService } from './languageModelsConfiguration.js';

/** Missing means inherit the user's catalog. An empty, unreadable or stale
 * selection must never widen the set of eligible collaboration members. */
export function workspaceTeamModels(accessor: ServicesAccessor) {
	const storage = accessor.get(IStorageService);
	const profiles = accessor.get(IUserDataProfileService);
	const groups = accessor.get(ILanguageModelsConfigurationService);
	const key = () => 'aiStudio.workspaceModels.v1.' + profiles.currentProfile.id;
	const read = (): string[] | undefined => {
		const raw = storage.get(key(), StorageScope.WORKSPACE);
		if (raw === undefined) { return undefined; }
		try {
			const ids: unknown = JSON.parse(raw);
			if (Array.isArray(ids) && ids.every(id => typeof id === 'string' && /^[a-f0-9]{40}$/u.test(id))) {
				return [...new Set<string>(ids)];
			}
		} catch { /* Invalid local state disables sharing. */ }
		return [];
	};
	const catalog = () => {
		const selected = read();
		return { selected, ...teamCatalog(groups.getLanguageModelsProviderGroups(), selected) };
	};
	return {
		key, catalog,
		save(ids: readonly string[] | undefined) {
			if (ids === undefined) { storage.remove(key(), StorageScope.WORKSPACE); return; }
			const { all } = catalog();
			if (new Set(ids).size !== ids.length || ids.some(id => !all.some(item => item.id === id))) {
				throw new ExpectedError('模型连接已变化，请重新选择工作区模型。');
			}
			storage.store(key(), JSON.stringify(ids), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		},
	};
}
