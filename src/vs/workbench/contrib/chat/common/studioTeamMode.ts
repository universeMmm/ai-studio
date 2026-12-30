/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { ExpectedError } from '../../../../base/common/errors.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import type { URI } from '../../../../base/common/uri.js';
import { type TeamMember, validateTeam } from '../../../../platform/ai/common/modelTeam.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IChatService } from './chatService/chatService.js';
import { ILanguageModelsConfigurationService } from './languageModelsConfiguration.js';
import { LocalChatSessionUri } from './model/chatUri.js';
import { workspaceTeamModels } from './workspaceTeamModels.js';

interface Selection {
	readonly scope: string;
	readonly roles: readonly TeamMember[];
}

export interface StudioTeamModeGrant {
	readonly roles: readonly TeamMember[];
	readonly current: () => boolean;
	readonly onDidChange: Event<void>;
	readonly plan: (roles: readonly TeamMember[]) => void;
}

// The live chat model is the lifetime boundary. Restoring a transcript,
// copying a session or opening another window never restores this consent.
const sessions = new WeakMap<object, Selection>();
const changes = new WeakMap<IChatService, Emitter<void>>();

export function studioTeamMode(accessor: ServicesAccessor) {
	const chat = accessor.get(IChatService);
	const catalog = workspaceTeamModels(accessor);
	const workspace = accessor.get(IWorkspaceContextService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const storage = accessor.get(IStorageService);
	const groups = accessor.get(ILanguageModelsConfigurationService);
	const profiles = accessor.get(IUserDataProfileService);
	const config = accessor.get(IConfigurationService);
	const changesInWindow = changes.get(chat) ?? new Emitter<void>();
	changes.set(chat, changesInWindow);
	const keys = ['ai.apiType', 'ai.apiBase', 'ai.modelId', 'ai.modelName'];
	const onDidChange: Event<void> = (listener, thisArgs, disposables) => {
		const store = new DisposableStore();
		const fire = () => listener.call(thisArgs);
		store.add(changesInWindow.event(fire));
		store.add(workspace.onDidChangeWorkspaceFolders(fire));
		store.add(trust.onDidChangeTrust(fire));
		store.add(profiles.onDidChangeCurrentProfile(fire));
		store.add(groups.onDidChangeLanguageModelGroups(fire));
		store.add(storage.onDidChangeValue(StorageScope.WORKSPACE, undefined, store)(e => { if (e.key === catalog.key()) { fire(); } }));
		store.add(config.onDidChangeConfiguration(e => { if (keys.some(key => e.affectsConfiguration(key))) { fire(); } }));
		if (Array.isArray(disposables)) { disposables.push(store); }
		else { disposables?.add(store); }
		return store;
	};
	const snapshot = (resource: URI | undefined) => {
		const session = resource && LocalChatSessionUri.isLocalSession(resource) ? chat.getSession(resource) : undefined;
		const { id, folders } = workspace.getWorkspace();
		const allowed = session && folders.length && trust.isWorkspaceTrusted() && keys.every(key => config.inspect(key).policyValue === undefined);
		const { models, selected } = allowed ? catalog.catalog() : { models: [], selected: undefined };
		const available = models.length >= 2 && (!selected || models.length === selected.length);
		const scope = JSON.stringify([catalog.key(), id, folders.map(folder => folder.uri.toString()), models.map(m => m.id), selected]);
		const selection = session && sessions.get(session);
		if (session && selection && (!available || selection.scope !== scope)) { sessions.delete(session); }
		return { session, models, scope, available, restricted: selected !== undefined, selection: session && sessions.get(session) };
	};
	return {
		onDidChange,
		read(resource: URI | undefined) {
			const { selection, available, models, restricted } = snapshot(resource);
			return { available, enabled: !!selection, restricted, names: models.map(model => model.name) };
		},
		toggle(resource: URI | undefined) {
			const { session, selection, scope, available } = snapshot(resource);
			if (!session || !available) { return; }
			if (selection) { sessions.delete(session); }
			else { sessions.set(session, { scope, roles: [] }); }
			changesInWindow.fire();
		},
		capture(resource: URI): StudioTeamModeGrant | undefined {
			const { session, selection, models } = snapshot(resource);
			if (!session || !selection) { return; }
			const current = () => snapshot(resource).selection === selection;
			return {
				current, onDidChange, roles: selection.roles,
				plan(roles) {
					if (!current()) { throw new ExpectedError('会话或可用模型已变化，请重新开启团队模式。'); }
					sessions.set(session, { scope: selection.scope, roles: Object.freeze(validateTeam(roles, models, true)) });
					changesInWindow.fire();
				},
			};
		},
	};
}
