/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../../base/common/errors.js';
import { getUserAIConfiguration } from '../../../../platform/ai/common/aiSecurityConfiguration.js';
import { Event } from '../../../../base/common/event.js';
import { DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { type TeamMember, readTeam, teamRequest, validateTeam } from '../../../../platform/ai/common/modelTeam.js';
import { planTeamTurn, type ChooseTeamModels } from '../../../../platform/ai/common/teamTurn.js';
import { planTeamRoles } from '../../../../platform/ai/common/teamRoles.js';
import type { StudioTeamModeGrant } from '../../chat/common/studioTeamMode.js';
import { getToolRule, toolPermissionsSetting } from '../../../../platform/ai/common/toolPermissions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { ILanguageModelsConfigurationService } from '../../chat/common/languageModelsConfiguration.js';
import { workspaceTeamModels } from '../../chat/common/workspaceTeamModels.js';
import type { IChatAgentRequest, UserSelectedTools } from '../../chat/common/participants/chatAgents.js';

const policyKeys = ['ai.apiType', 'ai.apiBase', 'ai.modelId', 'ai.modelName'];

// ChatSelectedTools expands the built-in agent group into RunSubagentTool.Id.
// Studio callers may also explicitly disable the runtime's Agent tool.
function delegationDisabled(tools: UserSelectedTools | undefined): boolean {
	return tools?.runSubagent === false || tools?.Agent === false;
}

/** Tie tool revocation to one request. Dispose only its team routes so the
 * chat can still receive the cancellation and final progress events. */
export class StudioTeamToolAccess {
	private readonly active = new Map<string, DisposableStore>();

	authorize({ requestId, userSelectedTools }: Pick<IChatAgentRequest, 'requestId' | 'userSelectedTools'>, lifetime: DisposableStore): DisposableStore | undefined {
		if (delegationDisabled(userSelectedTools) || lifetime.isDisposed || this.active.has(requestId)) { return; }
		const routes = lifetime.add(new DisposableStore());
		this.active.set(requestId, routes);
		routes.add(toDisposable(() => this.active.delete(requestId)));
		return routes;
	}

	setRequestTools(requestId: string, tools: UserSelectedTools): void {
		if (delegationDisabled(tools)) { this.active.get(requestId)?.dispose(); }
	}
}

/** The team belongs to a local workspace and profile. Never read it from
 * repository files or settings that may be supplied by a workspace. */
export function createStudioModelTeam(accessor: ServicesAccessor) {
	const workspace = accessor.get(IWorkspaceContextService);
	const profiles = accessor.get(IUserDataProfileService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const storage = accessor.get(IStorageService);
	const configuration = accessor.get(IConfigurationService);
	const groups = accessor.get(ILanguageModelsConfigurationService);
	const key = () => 'aiStudio.modelTeam.v1.' + profiles.currentProfile.id;
	const available = () => trust.isWorkspaceTrusted() && workspace.getWorkspace().folders.length > 0
		&& policyKeys.every(setting => configuration.inspect(setting).policyValue === undefined);
	const roster = () => readTeam(storage.getObject(key(), StorageScope.WORKSPACE));
	const workspaceModels = workspaceTeamModels(accessor);
	const catalog = workspaceModels.catalog;
	const watch = (store: DisposableStore, changed: () => void, membersChanged = changed, watchRoster = true) => {
		store.add(storage.onDidChangeValue(StorageScope.WORKSPACE, undefined, store)(e => {
			if (e.key === workspaceModels.key()) { changed(); }
			else if (watchRoster && e.key === key()) { membersChanged(); }
		}));
		store.add(groups.onDidChangeLanguageModelGroups(membersChanged));
		store.add(trust.onDidChangeTrust(changed));
		store.add(profiles.onDidChangeCurrentProfile(changed));
		store.add(workspace.onDidChangeWorkspaceFolders(changed));
		store.add(configuration.onDidChangeConfiguration(e => {
			if (policyKeys.some(k => e.affectsConfiguration(k)) || e.affectsConfiguration('ai.keylessEndpoint')) { changed(); }
		}));
	};
	const onDidChange: Event<void> = (listener, thisArgs, disposables) => {
		const store = new DisposableStore();
		watch(store, () => listener.call(thisArgs));
		if (Array.isArray(disposables)) { disposables.push(store); }
		else { disposables?.add(store); }
		return store;
	};
	const unavailable = '请打开受信任的工作区，并确认模型设置未受策略锁定。';
	const currentName = () => getUserAIConfiguration(configuration, 'ai.modelName', '');
	return {
		onDidChange,
		workspaceModels() {
			if (!available()) { return { available: false, models: [], selected: undefined }; }
			const { all, selected } = catalog();
			return { available: true, models: all, selected };
		},
		saveWorkspaceModels(ids: readonly string[] | undefined) {
			if (!available()) { throw new ExpectedError(unavailable); }
			workspaceModels.save(ids);
		},
		read: () => available() ? { available: true, members: roster(), models: catalog().models } : { available: false, members: [], models: [] },
		planRoles(text: string, mode: StudioTeamModeGrant): string | undefined {
			if (!available() || !mode.current()) { throw new ExpectedError(unavailable); }
			const { models } = catalog();
			const roles = planTeamRoles(text, models, currentName());
			if (!roles && text.trim() !== '查看分工') { return; }
			if (roles) { mode.plan(roles); }
			const list = (roles ?? mode.roles).map(item => models.find(model => model.id === item.model)!.name + ' · ' + item.role);
			return (list.length ? '本次会话的分工\n' + list.join('\n') + '\n其余模型可按需参与。' : '本次会话由当前模型按任务动态分工。')
				+ '\n尚未派发任务。';
		},
		/** Only a generic "团队：" request consults the optional preset. An
		 * explicit assignment never reads it, even for same-ID choices. */
		async fromChat(text: string, submitted: boolean, choose: ChooseTeamModels, mode?: StudioTeamModeGrant) {
			const store = new DisposableStore();
			let changed = false;
			const invalidate = () => { changed = true; };
			const manual = '团队任务需要在聊天输入框中按回车或点击发送，不能排队或自动重放。';
			const check = () => {
				if (!submitted) { throw new ExpectedError(manual); }
				if (changed || mode?.current() === false) { throw new ExpectedError('团队模式、工作区或模型已变化，请核对后重新发送。'); }
			};
			try {
				watch(store, invalidate, invalidate, false);
				const enabled = available();
				if (mode) { check(); }
				if (!enabled && (teamRequest(text) !== undefined || text.trimStart().startsWith('[@'))) { throw new ExpectedError(unavailable); }
				const choices = enabled ? catalog() : undefined;
				const plan = await planTeamTurn(text, choices?.models ?? [], () => {
					store.add(storage.onDidChangeValue(StorageScope.WORKSPACE, key(), store)(invalidate));
					return roster().length > 0;
				}, async (choices, name) => {
					check();
					const selected = await choose(choices, name);
					check();
					return selected;
				}, choices && { all: choices.all, selected: choices.selected, currentName: currentName(), modeRoles: mode?.roles });
				if (!plan) { return; }
				check();
				return { bind: this.prepare(undefined, plan.members, mode && { mode, text }), pipeline: plan.pipeline, coordination: plan.coordination };
			} finally {
				store.dispose();
			}
		},
		save(members: readonly TeamMember[]) {
			if (!available()) { throw new ExpectedError(unavailable); }
			const selected = validateTeam(members, catalog().models);
			if (selected.length) { storage.store(key(), selected, StorageScope.WORKSPACE, StorageTarget.MACHINE); }
			else { storage.remove(key(), StorageScope.WORKSPACE); }
		},
		/** Capture at submit time, before attachments or project configuration
		 * can yield. Recheck when binding, while running and before each stream. */
		prepare(role?: string, assigned?: readonly TeamMember[], session?: { mode: StudioTeamModeGrant; text: string }) {
			if (!available()) { throw new ExpectedError(unavailable); }
			// Explicit assignments belong to this turn only. Copy the local
			// references before yielding and never fall back to a saved team.
			const adHoc = assigned !== undefined;
			const direct = adHoc ? Object.freeze(readTeam(assigned, !!session).map(({ role, model }) => Object.freeze({ role: role.trim(), model }))) : undefined;
			// Retrying one role neither grants its former peers access nor
			// requires their saved deployments to remain available.
			const selected = () => {
				const all = direct ?? roster();
				if (role === undefined) { return all; }
				const matches = all.filter(member => member.role.trim().toLowerCase() === role.toLowerCase());
				return matches.length === 1 && matches[0].role === role ? matches : [];
			};
			const members = selected();
			if (role !== undefined && !members.length) { throw new ExpectedError('无法确认原角色，请核对任务分配后重试。'); }
			if (!members.length) { throw new ExpectedError('请直接说“让 模型名 做任务”，也可以在模型菜单选择“分配模型任务”。'); }
			const rule = getToolRule(configuration, 'Agent');
			if (rule === 'deny') { throw new ExpectedError('当前工具权限禁止 Agent 委派。'); }
			const scope = () => {
				const { id, folders } = workspace.getWorkspace();
				return JSON.stringify([profiles.currentProfile.id, id, folders.map(f => f.uri.toString())]);
			};
			const saved = scope();
			const rosterAtSubmit = JSON.stringify(members);
			const controller = new AbortController();
			const stop = () => controller.abort();
			const matches = () => {
				if (session?.mode.current() === false || !available() || getToolRule(configuration, 'Agent') !== rule
					|| scope() !== saved || JSON.stringify(selected()) !== rosterAtSubmit) { return false; }
				const { models } = catalog();
				return members.every((member, index) => models.some(model => model.id === member.model
					&& model.contextWindowTokens === team[index].contextWindowTokens));
			};
			// Once a stale grant is observed, a later refresh must not revive it.
			const current = (): boolean => {
				if (controller.signal.aborted) { return false; }
				try { if (matches()) { return !controller.signal.aborted; } } catch { /* A failed lookup also revokes the grant. */ }
				stop();
				return false;
			};
			const team = catalog().bind(members, controller.signal, current, saved, adHoc, session?.text);
			return (lifetime: DisposableStore) => {
				if (lifetime.isDisposed || !current()) { throw new ExpectedError('工作区或模型团队已变更，请确认后重新发送。'); }
				lifetime.add(toDisposable(stop));
				if (session) { lifetime.add(session.mode.onDidChange(current)); }
				watch(lifetime, stop, adHoc || role !== undefined ? current : stop, !adHoc);
				lifetime.add(configuration.onDidChangeConfiguration(event => {
					if (event.affectsConfiguration(toolPermissionsSetting)) { current(); }
				}));
				return team;
			};
		},
	};
}
