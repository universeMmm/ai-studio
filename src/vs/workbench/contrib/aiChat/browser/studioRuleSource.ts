/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../../base/common/cancellation.js';
import type { DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { loadProjectConfiguration } from '../../../../platform/ai/browser/projectConfiguration.js';
import { projectConfigPath, type TurnProject } from '../../../../platform/ai/common/projectConfiguration.js';
import { toolPermissionsSetting } from '../../../../platform/ai/common/toolPermissions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import type { IFileService } from '../../../../platform/files/common/files.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ILanguageModelsConfigurationService } from '../../chat/common/languageModelsConfiguration.js';

/** A visible rule proposal belongs to the exact composer, model, profile
 * and workspace used to send it. Returning to them cannot revive a proposal
 * that was already revoked. */
export function captureRuleSource(accessor: ServicesAccessor, session: URI, selected?: string) {
	const widgets = accessor.get(IChatWidgetService);
	const widget = widgets.getWidgetBySessionResource(session);
	const view = widget?.viewModel;
	if (!widget || !view || view.sessionResource.toString() !== session.toString()) { return; }
	const models = accessor.get(IAIModelService);
	const groups = accessor.get(ILanguageModelsConfigurationService);
	const profiles = accessor.get(IUserDataProfileService);
	const configuration = accessor.get(IConfigurationService);
	const workspace = accessor.get(IWorkspaceContextService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const id = workspace.getWorkspace().id;
	const profile = profiles.currentProfile.id;
	const connection = models.connection;
	const model = selected ?? widget.input.currentLanguageModel;
	const current = () => trust.isWorkspaceTrusted() && workspace.getWorkspace().id === id && profiles.currentProfile.id === profile
		&& connection === models.connection && widget.viewModel === view && widgets.getWidgetBySessionResource(session) === widget
		&& widget.input.currentLanguageModel === model;
	if (!current()) { return; }
	return {
		current,
		watch(store: DisposableStore, revoke: () => void, files: IFileService, project: TurnProject, fileRule: boolean) {
			store.add(profiles.onDidChangeCurrentProfile(revoke));
			store.add(trust.onDidChangeTrust(revoke));
			store.add(workspace.onDidChangeWorkspaceFolders(revoke));
			store.add(groups.onDidChangeLanguageModelGroups(revoke));
			store.add(widget.onDidChangeViewModel(revoke));
			store.add(models.onDidChangeConnectionState(() => { if (!current()) { revoke(); } }));
			store.add(autorun(reader => {
				if (widget.input.selectedLanguageModel.read(reader)?.identifier !== model) { revoke(); }
			}));
			if (fileRule) {
				store.add(configuration.onDidChangeConfiguration(event => {
					if (event.affectsConfiguration(toolPermissionsSetting)) { revoke(); }
				}));
			}
			if (project.root) {
				const config = URI.joinPath(project.root, projectConfigPath);
				store.add(files.onDidFilesChange(event => { if (event.contains(config)) { revoke(); } }));
			}
			if (!current()) { revoke(); }
		},
		// A filesystem watch can arrive late. Recheck the disk version after
		// approval before handing the reviewed text to its storage provider.
		async projectCurrent(files: IFileService, project: TurnProject, token: CancellationToken) {
			if (!current() || token.isCancellationRequested) { return false; }
			if (!project.root) { return true; }
			const folder = workspace.getWorkspaceFolder(project.root);
			if (!folder || folder.uri.toString() !== project.root.toString()) { return false; }
			const fresh = await loadProjectConfiguration(files, folder, token);
			return current() && !token.isCancellationRequested && (project.config
				? !!fresh && !!project.configDigest && project.configDigest === fresh.configDigest && project.configDisk === fresh.configDisk
				: !fresh);
		}
	};
}
