/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Schemas } from '../../../../base/common/network.js';
import { dirname, isEqual, joinPath } from '../../../../base/common/resources.js';
import { localize2, localize } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { getToolRule, toolPermissionKey, toolPermissionsSetting } from '../../../../platform/ai/common/toolPermissions.js';
import { studioProviderCapabilities } from '../../../../platform/ai/common/toolProvider.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { getStudioChatAddCapabilities } from '../../chat/browser/attachments/studioChatAddCapabilities.js';
import { ChatConfiguration } from '../../chat/common/constants.js';
import { PromptsConfig } from '../../chat/common/promptSyntax/config/config.js';
import { SKILL_FILENAME } from '../../chat/common/promptSyntax/config/promptFileLocations.js';
import { PromptsType } from '../../chat/common/promptSyntax/promptTypes.js';
import { IPromptsService, PromptsStorage } from '../../chat/common/promptSyntax/service/promptsService.js';
import { ILanguageModelToolsService } from '../../chat/common/tools/languageModelToolsService.js';
import { manageMcpConnections } from './studioMcpPicker.js';
import { personalSkillLocation } from './studioSkillLocation.js';

registerAction2(class extends Action2 {
	constructor() { super({ id: 'aiStudio.capabilities.open', title: localize2('studio.capabilities', '技能与连接'), f1: true }); }
	async run(accessor: ServicesAccessor, section?: string): Promise<void> {
		const commands = accessor.get(ICommandService);
		const quickInput = accessor.get(IQuickInputService);
		const widgets = accessor.get(IChatWidgetService);
		const instantiation = accessor.get(IInstantiationService);
		if (!section) {
			section = (await quickInput.pick([
				{ id: 'skills', label: localize('studio.capabilities.skills', '技能'), description: localize('studio.capabilities.skillsDescription', '添加可重复使用的工作方法') },
				{ id: 'mcp', label: localize('studio.capabilities.mcp', 'MCP 连接'), description: localize('studio.capabilities.mcpDescription', '让助手使用外部服务与工具') },
				{ id: 'extensionTools', label: localize('studio.capabilities.extensions', '扩展工具'), description: localize('studio.capabilities.extensionsDescription', '选择助手可请求调用的扩展工具') },
				{ id: 'plugins', label: localize('studio.capabilities.plugins', '插件'), description: localize('studio.capabilities.pluginsDescription', '管理已添加的技能与工具包') },
			], { title: localize('studio.capabilities', '技能与连接') }))?.id;
		}
		if (!section) { return; }
		if (section === 'extensionTools') {
			return instantiation.invokeFunction(manageExtensionTools);
		}
		if (section === 'mcp') {
			return instantiation.invokeFunction(manageMcpConnections);
		}
		if (section === 'skills') {
			const pick = await quickInput.pick([
				{ id: 'attach', label: localize('studio.skills.use', '在当前会话使用技能') },
				{ id: 'aiStudio.skills.import', label: localize('studio.skills.import', '添加本机技能文件夹') },
				{ id: 'workbench.command.new.skill', label: localize('studio.skills.create', '创建技能') },
				{ id: 'workbench.action.chat.configure.skills', label: localize('studio.skills.manage', '查看和编辑技能') },
			], { title: localize('studio.capabilities.skills', '技能') });
			if (!pick) { return; }
			if (pick.id !== 'attach') { await commands.executeCommand(pick.id); return; }
		}
		const widget = widgets.lastFocusedWidget ?? await widgets.revealWidget();
		if (!widget) { return; }
		const capabilities = await instantiation.invokeFunction(getStudioChatAddCapabilities, widget, CancellationToken.None);
		await capabilities.find(capability => capability.id === (section === 'skills' ? 'studio.chat.add.skill' : 'studio.chat.manage.plugins'))?.run();
	}
});

async function manageExtensionTools(accessor: ServicesAccessor): Promise<void> {
	const tools = accessor.get(ILanguageModelToolsService);
	const configuration = accessor.get(IConfigurationService);
	const quickInput = accessor.get(IQuickInputService);
	const notifications = accessor.get(INotificationService);
	const workspace = accessor.get(IWorkspaceContextService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const title = localize('studio.capabilities.extensions', '扩展工具');
	const entries = [];
	for (const tool of tools.getAllToolsIncludingDisabled()) {
		if (tool.source.type !== 'extension') { continue; }
		const identity = { type: tool.source.type, id: tool.id };
		const key = toolPermissionKey('', identity);
		if (!key) { continue; }
		const rule = getToolRule(configuration, '', identity);
		entries.push({
			tool, key, identity, rule, label: tool.displayName,
			description: rule === 'deny' ? localize('studio.extension.disabled', '已禁止') : rule ? localize('studio.extension.ask', '每次询问') : localize('studio.extension.off', '未启用'),
			detail: tool.studioProvider ? studioProviderCapabilities(tool.studioProvider) + ' · ' + tool.id : tool.source.extensionId.value + ' · ' + tool.id,
		});
	}
	if (!entries.length) {
		notifications.info(configuration.getValue(ChatConfiguration.ExtensionToolsEnabled)
			? localize('studio.extension.empty', '已安装的扩展暂无可用工具。')
			: localize('studio.extension.unavailable', '扩展工具已在设置中关闭。'));
		return;
	}
	const selected = await quickInput.pick(entries, { title, matchOnDetail: true, placeHolder: localize('studio.extension.pick', '按工具名或扩展 ID 查找') });
	if (!selected) { return; }
	const { tool, key, identity, rule } = selected;
	const decision = await quickInput.pick([
		{ id: 'deny', label: localize('studio.extension.deny', '禁止使用'), detail: localize('studio.extension.denyHint', '不再向模型提供此工具。') },
		{ id: 'confirm', label: localize('studio.extension.confirm', '每次询问'), detail: localize('studio.extension.confirmHint', '受信任项目会向模型提供工具说明。确认后才会把调用参数交给扩展。') },
	], { title: selected.detail, placeHolder: localize('studio.extension.scope', '在本机按工具 ID 设置，适用于所有项目') });
	if (!decision) { return; }
	const settings = configuration.inspect<Record<string, unknown>>(toolPermissionsSetting);
	const local = settings.userLocalValue;
	if (settings.policyValue !== undefined || (local !== undefined && (!local || typeof local !== 'object' || Array.isArray(local)))) {
		notifications.warn(localize('studio.extension.managed', '当前策略或本机设置无法修改，请检查工具权限。'));
		return;
	}
	if (decision.id === 'confirm' && (!trust.isWorkspaceTrusted() || !workspace.getWorkspace().folders.length)) {
		notifications.warn(localize('studio.extension.untrusted', '请先打开受信任的项目，再启用扩展工具。'));
		return;
	}
	if (tools.getTool(tool.id) !== tool || getToolRule(configuration, '', identity) !== rule) {
		notifications.warn(localize('studio.extension.stale', '工具或权限已变化，请重新选择。'));
		return;
	}
	await configuration.updateValue(toolPermissionsSetting, { ...local, [key]: decision.id }, ConfigurationTarget.USER_LOCAL);
}

registerAction2(class extends Action2 {
	constructor() { super({ id: 'aiStudio.skills.import', title: localize2('studio.skills.import', '添加本机技能文件夹'), f1: true }); }
	async run(accessor: ServicesAccessor): Promise<void> {
		const dialogs = accessor.get(IFileDialogService);
		const files = accessor.get(IFileService);
		const configuration = accessor.get(IConfigurationService);
		const notifications = accessor.get(INotificationService);
		const trust = accessor.get(IWorkspaceTrustManagementService);
		const workspace = accessor.get(IWorkspaceContextService);
		const paths = accessor.get(IPathService);
		const prompts = accessor.get(IPromptsService);
		const profiles = accessor.get(IUserDataProfileService);
		const profile = profiles.currentProfile.id;
		const enabled = () => trust.isWorkspaceTrusted() && profile === profiles.currentProfile.id && configuration.getValue<boolean>(PromptsConfig.USE_AGENT_SKILLS);
		if (!enabled()) {
			notifications.warn(localize('studio.skills.disabled', '请先打开受信任的项目并启用技能。'));
			return;
		}
		const folder = (await dialogs.showOpenDialog({ title: localize('studio.skills.selectFolder', '选择用户主目录中的个人技能文件夹'), canSelectFolders: true, canSelectFiles: false, canSelectMany: false, availableFileSystems: [Schemas.file] }))?.[0];
		if (!folder) { return; }
		const discovered = async (storage: PromptsStorage) => {
			const entries = await prompts.listPromptFilesForStorage(PromptsType.skill, storage, CancellationToken.None);
			const disabled = prompts.getDisabledPromptFiles(PromptsType.skill);
			return entries.some(entry => isEqual(dirname(dirname(entry.uri)), folder) && !disabled.has(entry.uri));
		};
		if (workspace.getWorkspaceFolder(folder)) {
			if (await discovered(PromptsStorage.local)) {
				notifications.info(localize('studio.skills.inProject', '已在本项目发现该目录中的技能。'));
			} else {
				notifications.warn(localize('studio.skills.project', '项目技能请放在项目的 .agents/skills/<技能名>/SKILL.md，并检查技能是否已启用。'));
			}
			return;
		}
		const roots = workspace.getWorkspace().folders;
		const location = await personalSkillLocation(files, await paths.userHome(), folder, roots.map(root => root.uri)).catch(() => undefined);
		if (!location) {
			notifications.warn(localize('studio.skills.unsupported', '请选择用户主目录下的本机文件夹。个人技能可放在 ~/.agents/skills/<技能名>/SKILL.md，项目技能可放在项目的 .agents/skills 中。'));
			return;
		}
		const children = (await files.resolve(folder)).children ?? [];
		let valid = false;
		for (const child of children) {
			if (!child.isDirectory || child.isSymbolicLink) { continue; }
			const skill = await files.stat(joinPath(child.resource, SKILL_FILENAME)).catch(() => undefined);
			if (skill?.isFile && !skill.isSymbolicLink) { valid = true; break; }
		}
		if (!valid) { notifications.warn(localize('studio.skills.invalid', '请选择包含技能子文件夹的目录，每个技能子文件夹中应有一个 SKILL.md 文件。')); return; }
		const setting = configuration.inspect<Record<string, boolean>>(PromptsConfig.SKILLS_LOCATION_KEY);
		const local = setting.userLocalValue;
		if (!enabled() || roots !== workspace.getWorkspace().folders || setting.policyValue !== undefined
			|| local !== undefined && (!local || typeof local !== 'object' || Array.isArray(local))) {
			notifications.warn(localize('studio.skills.unavailable', '当前项目或设置已变化，无法添加个人技能文件夹。'));
			return;
		}
		// The native locator accepts ~/ paths, never absolute paths. Repair only
		// the selected folder's old registration and preserve unrelated entries.
		const locations = { ...local, [location]: true };
		delete locations[folder.fsPath];
		await configuration.updateValue(PromptsConfig.SKILLS_LOCATION_KEY, locations, ConfigurationTarget.USER_LOCAL);
		if (enabled() && await discovered(PromptsStorage.user)) {
			notifications.info(localize('studio.skills.added', '已在该目录发现个人技能。可在「管理技能」中查看。'));
		} else {
			notifications.warn(localize('studio.skills.notFound', '已保存个人技能目录，当前未发现已启用的技能。请检查技能设置。'));
		}
	}
});
