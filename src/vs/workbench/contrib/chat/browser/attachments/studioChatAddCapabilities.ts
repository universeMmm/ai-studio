/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { escapeIcons } from '../../../../../base/common/iconLabels.js';
import { parse as parseJSONC, ParseError } from '../../../../../base/common/json.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { basename, joinPath } from '../../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize } from '../../../../../nls.js';
import { detectPluginFormat } from '../../../../../platform/agentPlugins/common/pluginParsers.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IConfigurationService, ConfigurationTarget } from '../../../../../platform/configuration/common/configuration.js';
import { IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputService, IQuickPickItem, IQuickPickSeparator } from '../../../../../platform/quickinput/common/quickInput.js';
import { IWorkspaceTrustManagementService } from '../../../../../platform/workspace/common/workspaceTrust.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { PromptFileVariableKind, toPromptFileVariableEntry } from '../../common/attachments/chatVariableEntries.js';
import { ChatConfiguration } from '../../common/constants.js';
import { isContributionEnabled } from '../../common/enablement.js';
import { IAgentPlugin, IAgentPluginService } from '../../common/plugins/agentPluginService.js';
import { PromptsConfig } from '../../common/promptSyntax/config/config.js';
import { AgentPluginEditorInput } from '../agentPluginEditor/agentPluginEditorInput.js';
import { AgentPluginItemKind } from '../agentPluginEditor/agentPluginItems.js';
import { IChatWidget } from '../chat.js';
import { discoverStudioSkills, type StudioSkill } from './studioSkills.js';

export interface IStudioChatAddCapability {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly icon: ThemeIcon;
	readonly section: 'skills' | 'plugins' | 'mcp';
	run(): Promise<void>;
}

/**
 * Provides real, installed skills and the existing plugin management actions.
 * Skills remain ordinary prompt-file attachments; plugin entries open their
 * management UI and do not claim to enable tools in the Studio agent runtime.
 */
export async function getStudioChatAddCapabilities(
	accessor: ServicesAccessor,
	widget: IChatWidget,
	token: CancellationToken,
): Promise<readonly IStudioChatAddCapability[]> {
	const commandService = accessor.get(ICommandService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const pluginService = accessor.get(IAgentPluginService);
	const editorService = accessor.get(IEditorService);
	const instantiationService = accessor.get(IInstantiationService);
	const quickInputService = accessor.get(IQuickInputService);
	const fileDialogService = accessor.get(IFileDialogService);
	const fileService = accessor.get(IFileService);
	const configurationService = accessor.get(IConfigurationService);
	const notificationService = accessor.get(INotificationService);
	const sessionResource = widget.viewModel?.sessionResource;
	const result: IStudioChatAddCapability[] = [];
	if (token.isCancellationRequested) {
		return result;
	}

	if (sessionResource && widget.attachmentCapabilities.supportsPromptAttachments) {
		result.push({
			id: 'studio.chat.add.skill',
			label: localize('studio.add.skill', '添加技能'),
			description: localize('studio.add.skill.description', '选择技能并附加到当前会话'),
			icon: Codicon.lightbulb,
			section: 'skills',
			run: async () => {
				type SkillPick = IQuickPickItem & { skill?: StudioSkill; commandId?: string };
				const current = () => widget.domNode.isConnected && widget.attachmentCapabilities.supportsPromptAttachments
					&& widget.viewModel?.sessionResource.toString() === sessionResource.toString();
				const enabled = () => trust.isWorkspaceTrusted() && configurationService.getValue<boolean>(PromptsConfig.USE_AGENT_SKILLS);
				if (!current()) { return; }
				if (!enabled()) {
					notificationService.warn(localize('studio.add.skill.disabled', '请先打开受信任的项目并启用技能。'));
					return;
				}
				// The parent menu's cancellation token ends when it closes. The
				// subsequent picker must keep its own lifetime until selection/cancel.
				const listeners = new DisposableStore();
				const source = new CancellationTokenSource();
				listeners.add(widget.onDidChangeViewModel(() => source.cancel()));
				listeners.add(widget.onDidHide(() => source.cancel()));
				listeners.add(trust.onDidChangeTrust(() => source.cancel()));
				const discover = () => instantiationService.invokeFunction(discoverStudioSkills, sessionResource, 'workspace', source.token);
				const picks = discover().then(skills => {
					const items: (SkillPick | IQuickPickSeparator)[] = [];
					for (const skill of skills.filter(item => item.manual).sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source))) {
						const description = skill.description.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
						const origin = skill.automatic ? skill.source : localize('studio.add.skill.manual', '{0} · 仅手动', skill.source);
						items.push({
							label: escapeIcons(skill.name), description: escapeIcons(origin),
							detail: description ? escapeIcons(description) : undefined, skill,
						});
					}
					items.push(
						{ type: 'separator', label: localize('studio.add.skill.setup', '技能设置') },
						{ label: localize('studio.add.newSkill', '创建技能'), description: localize('studio.add.newSkill.description', '创建可重复使用的 SKILL.md'), commandId: 'workbench.command.new.skill', alwaysShow: true },
					);
					return items;
				});
				try {
					const pick = await quickInputService.pick<SkillPick>(picks, {
						title: localize('studio.add.skill', '添加技能'),
						placeHolder: localize('studio.add.skill.placeholder', '按技能名称、来源或说明搜索'),
						matchOnDescription: true, matchOnDetail: true,
					}, source.token);
					if (!current() || source.token.isCancellationRequested) { return; }
					if (pick?.commandId) {
						await commandService.executeCommand(pick.commandId);
						return;
					}
					const selected = pick?.skill;
					if (selected) {
						// Re-check the original URI. A different skill can have the same name.
						const skill = (await discover()).find(item => item.manual && item.uri.toString() === selected.uri.toString()
							&& item.name === selected.name && item.source === selected.source && item.description === selected.description);
						if (!current() || source.token.isCancellationRequested) { return; }
						if (skill && enabled()) {
							widget.attachmentModel.addContext({ ...toPromptFileVariableEntry(skill.uri, PromptFileVariableKind.PromptFile, skill.source), studioSkill: true });
						} else {
							notificationService.warn(localize('studio.add.skill.changed', '技能来源或可用状态已变化，请重新选择。'));
						}
					}
					widget.focusInput();
				} catch (error) {
					if (!isCancellationError(error)) { throw error; }
				} finally {
					listeners.dispose();
					source.dispose(true);
				}
			},
		});
	}

	const command = (id: string, label: string, description: string, icon: ThemeIcon, section: IStudioChatAddCapability['section']): IStudioChatAddCapability => ({
		id,
		label,
		description,
		icon,
		section,
		run: async () => { await commandService.executeCommand(id); },
	});
	result.push(command('workbench.action.chat.configure.skills', localize('studio.add.manageSkills', '管理技能'), localize('studio.add.manageSkills.description', '查看已配置的技能文件'), Codicon.settingsGear, 'skills'));
	result.push(command('aiStudio.skills.import', localize('studio.add.importSkills', '添加技能文件夹'), localize('studio.add.importSkills.description', '使用本机已有的技能'), Codicon.folder, 'skills'));
	result.push({ id: 'studio.chat.manage.mcp', label: localize('studio.add.mcp', 'MCP 连接'), description: localize('studio.add.mcp.description', '添加服务，管理助手可用的工具'), icon: Codicon.mcp, section: 'mcp', run: async () => { await commandService.executeCommand('aiStudio.capabilities.open', 'mcp'); } });

	const openPlugin = async (plugin: IAgentPlugin): Promise<void> => {
		const name = plugin.label || basename(plugin.uri);
		const description = plugin.fromMarketplace?.description || localize('studio.add.installedPlugin', '查看插件详情与配置');
		await editorService.openEditor(instantiationService.createInstance(AgentPluginEditorInput, {
			kind: AgentPluginItemKind.Installed,
			name,
			description,
			marketplace: plugin.fromMarketplace?.marketplace,
			plugin,
		}));
	};
	const addLocalPlugin = async (): Promise<void> => {
		try {
			const folders = await fileDialogService.showOpenDialog({
				title: localize('studio.add.localPlugin', '选择本机插件文件夹'),
				openLabel: localize('studio.add.localPlugin.accept', '添加插件'),
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: false,
				availableFileSystems: [Schemas.file],
			});
			const folder = folders?.[0];
			if (!folder) {
				return;
			}
			if (folder.scheme !== Schemas.file || !(await fileService.resolve(folder)).isDirectory) {
				throw new Error(localize('studio.add.localPlugin.notDirectory', '请选择本机插件文件夹。'));
			}
			// Use the same format detection and JSON parser as native discovery.
			// Registration changes discovery only, not the agent's file access policy.
			const format = await detectPluginFormat(folder, fileService);
			const manifestUri = joinPath(folder, format.manifestPath);
			if (!await fileService.exists(manifestUri)) {
				throw new Error(localize('studio.add.localPlugin.invalidManifest', '未找到有效的插件清单：{0}。请选择包含插件清单的根文件夹。', format.manifestPath));
			}
			const content = await fileService.readFile(manifestUri, { limits: { size: 1024 * 1024 } });
			const errors: ParseError[] = [];
			const manifest = parseJSONC(content.value.toString(), errors);
			if (errors.length || !manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
				throw new Error(localize('studio.add.localPlugin.invalidManifest', '未找到有效的插件清单：{0}。请选择包含插件清单的根文件夹。', format.manifestPath));
			}
			const configured = configurationService.inspect<Record<string, boolean>>(ChatConfiguration.PluginLocations).userLocalValue ?? {};
			await configurationService.updateValue(ChatConfiguration.PluginLocations, { ...configured, [folder.fsPath]: true }, ConfigurationTarget.USER_LOCAL);
		} catch (error) {
			notificationService.error(error instanceof Error ? error : String(error));
		} finally {
			if (widget.domNode.isConnected && widget.viewModel?.sessionResource.toString() === sessionResource?.toString()) {
				widget.focusInput();
			}
		}
	};
	result.push({
		id: 'studio.chat.add.localPlugin',
		label: localize('studio.add.installPlugin', '添加插件'),
		description: localize('studio.add.localPlugin', '选择本机插件文件夹'),
		icon: Codicon.add,
		section: 'plugins',
		run: addLocalPlugin,
	}, {
		id: 'studio.chat.manage.plugins',
		label: localize('studio.add.managePlugins', '管理插件'),
		description: localize('studio.add.managePlugins.description', '查看已添加的插件和配置'),
		icon: Codicon.extensions,
		section: 'plugins',
		run: async () => {
			type PluginPick = IQuickPickItem & { plugin?: IAgentPlugin; add?: boolean };
			const picks: (PluginPick | IQuickPickSeparator)[] = [...pluginService.plugins.get()].sort((a, b) => a.label.localeCompare(b.label)).map(plugin => ({
				label: plugin.label || basename(plugin.uri),
				description: isContributionEnabled(plugin.enablement.get()) ? localize('studio.add.plugin.enabled', '已启用') : localize('studio.add.plugin.disabled', '已停用'),
				detail: plugin.uri.fsPath,
				plugin,
			}));
			picks.push(
				{ type: 'separator' },
				{ label: localize('studio.add.installPlugin', '添加插件'), description: localize('studio.add.localPlugin', '选择本机插件文件夹'), add: true, alwaysShow: true },
			);
			const pick = await quickInputService.pick<PluginPick>(picks, {
				title: localize('studio.add.managePlugins', '管理插件'),
				placeHolder: localize('studio.add.managePlugins.placeholder', '选择已添加的插件，或添加本机插件'),
				matchOnDescription: true,
			});
			if (pick?.plugin) {
				await openPlugin(pick.plugin);
			} else if (pick?.add) {
				await addLocalPlugin();
			} else if (widget.domNode.isConnected && widget.viewModel?.sessionResource.toString() === sessionResource?.toString()) {
				widget.focusInput();
			}
		},
	});
	return result;
}
