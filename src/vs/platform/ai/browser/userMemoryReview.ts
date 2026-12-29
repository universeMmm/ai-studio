/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import type { IFileService } from '../../files/common/files.js';
import type { IWorkspaceFolder } from '../../workspace/common/workspace.js';
import { reviewUserMemory, type MemoryState, type UserMemoryBinding } from '../common/startReview.js';
import { getToolRule, resolveConfiguredToolPolicy, toolPermissionsSetting } from '../common/toolPermissions.js';
import type { IUserMemoryStore } from '../common/userMemoryStore.js';
import { loadProjectConfiguration } from './projectConfiguration.js';

interface MemoryReviewSource {
	readonly binding: UserMemoryBinding;
	readonly folder: IWorkspaceFolder;
	readonly profile: string;
	readonly configuration: IConfigurationService;
	readonly files: IFileService;
	readonly store: () => Pick<IUserMemoryStore, 'readSummaries' | 'watchSummaries'>;
	readonly current: () => boolean;
	readonly invalidate: () => void;
}

/** Created only after the user chooses to check personal summaries. Do not
 * resolve the local store or start a watch until the profile and project agree. */
export function startUserMemoryReview(source: MemoryReviewSource) {
	const { binding, folder, profile, configuration, files } = source;
	const lifetime = new DisposableStore();
	const current = () => !lifetime.isDisposed && source.current()
		&& getToolRule(configuration, 'read_file') !== 'deny'
		&& resolveConfiguredToolPolicy(configuration, 'LocalMemoryRecall') === 'allow';
	const invalidate = () => {
		if (lifetime.isDisposed) { return; }
		lifetime.dispose();
		source.invalidate();
	};
	lifetime.add(configuration.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration(toolPermissionsSetting)) { invalidate(); }
	}));
	let store: ReturnType<MemoryReviewSource['store']> | undefined;
	const compare = (token: CancellationToken): Promise<MemoryState> => {
		const allowed = () => !token.isCancellationRequested && current();
		return reviewUserMemory(binding, profile, allowed, async () => {
			const project = await loadProjectConfiguration(files, folder, token);
			return !project?.config.disabledTools.some(tool => tool === 'LocalMemoryRecall' || tool === 'read_file');
		}, () => {
			if (!store) {
				store = source.store();
				if (!allowed()) { return Promise.resolve(undefined); }
				const watch = store.watchSummaries(invalidate);
				if (lifetime.isDisposed) { watch.dispose(); } else { lifetime.add(watch); }
			}
			return allowed() ? store.readSummaries(token, allowed) : Promise.resolve(undefined);
		});
	};
	return { current, compare, dispose: () => lifetime.dispose() };
}
