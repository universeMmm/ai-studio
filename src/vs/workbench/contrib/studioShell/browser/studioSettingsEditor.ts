/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioSettings.css';
import * as dom from '../../../../base/browser/dom.js';
import { IContextViewProvider } from '../../../../base/browser/ui/contextview/contextview.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { SelectBox } from '../../../../base/browser/ui/selectBox/selectBox.js';
import { CancellationToken, cancelOnDispose } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { escapeIcons } from '../../../../base/common/iconLabels.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { loadProjectConfiguration, ProjectConfigurationError } from '../../../../platform/ai/browser/projectConfiguration.js';
import { IProjectMemoryService } from '../../../../platform/ai/browser/projectMemoryService.js';
import { getConfiguredAICredentialTarget, getUserAIConfiguration } from '../../../../platform/ai/common/aiSecurityConfiguration.js';
import { projectConfigPath } from '../../../../platform/ai/common/projectConfiguration.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextViewService, IOpenContextView } from '../../../../platform/contextview/browser/contextView.js';
import { IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { defaultSelectBoxStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { isDark } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { DEFAULT_EDITOR_ASSOCIATION, IEditorOpenContext } from '../../../common/editor.js';
import { isStudioAdvancedMode, STUDIO_ADVANCED_MODE_CONFIG } from '../../../common/studioMode.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { createStudioModelTeam } from '../../aiChat/browser/studioModelTeam.js';
import { StudioModelTeam } from './studioModelTeam.js';
import { StudioWorkspaceModels } from './studioWorkspaceModels.js';
import { StudioProjectMemory } from './studioProjectMemory.js';
import { StudioSettingsEditorInput } from './studioSettingsEditorInput.js';

export const STUDIO_SETTINGS_EDITOR_ID = 'workbench.editor.studioSettings';
export interface IStudioSettingsOptions extends IEditorOptions { readonly section?: string }

const approvalModes = ['unsafe', 'all', 'none'] as const;
const approvalLabels = [localize('studio.settings.approval.unsafe', '按需审批'), localize('studio.settings.approval.all', '逐条审批'), localize('studio.settings.approval.none', '自动执行')];
const approvalDescriptions = [
	localize('studio.settings.approval.unsafeDescription', '仅 pwd 和简单 echo 在只读沙箱中自动运行；Git、包管理器等外部命令先征求你的同意。'),
	localize('studio.settings.approval.allDescription', '运行每条命令前，都先征求你的同意。'),
	localize('studio.settings.approval.noneDescription', '自动运行允许执行的命令，适合你信任的项目。'),
];

/** A small, user-facing settings surface backed by existing workbench services. */
export class StudioSettingsEditor extends EditorPane {
	private container: HTMLElement | undefined;
	private readonly sections = new Map<string, HTMLElement>();
	private readonly groups: { link: HTMLButtonElement; panel: HTMLElement }[] = [];
	private readonly themeButtons: HTMLButtonElement[] = [];
	private manageModels: HTMLButtonElement | undefined;
	private endpoint: HTMLElement | undefined;
	private modelStatus: HTMLElement | undefined;
	private pathToggle: HTMLButtonElement | undefined;
	private projectPaths: HTMLElement | undefined;
	private modelName: HTMLElement | undefined;
	private projectName: HTMLElement | undefined;
	private projectConfiguration: { description: HTMLElement; button: HTMLButtonElement } | undefined;
	private workspaceModels: StudioWorkspaceModels | undefined;
	private modelTeam: StudioModelTeam | undefined;
	private projectMemory: StudioProjectMemory | undefined;
	private readonly projectEdit = this._register(new DisposableStore());
	private approvalDescription: HTMLElement | undefined;
	private sandboxDescription: HTMLElement | undefined;
	private approvalSelect: SelectBox | undefined;
	private approvalContext: IOpenContextView | undefined;
	private approvalAnchor: DOMRect | undefined;
	private advancedButton: HTMLButtonElement | undefined;
	private advancedTools: HTMLElement | undefined;
	private savingApproval = false;
	private savingAdvanced = false;
	private dimension: dom.Dimension | undefined;
	private requestedSection: string | undefined;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@ICommandService private readonly commands: ICommandService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@ILabelService private readonly labels: ILabelService,
		@IContextViewService private readonly contextViews: IContextViewService,
		@INotificationService private readonly notifications: INotificationService,
		@IFileService private readonly files: IFileService,
		@IEditorService private readonly editors: IEditorService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IProjectMemoryService private readonly memories: IProjectMemoryService,
		@IAIModelService private readonly models: IAIModelService,
		@IUserDataProfileService profiles: IUserDataProfileService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super(STUDIO_SETTINGS_EDITOR_ID, group, telemetryService, themeService, storageService);
		this._register(configuration.onDidChangeConfiguration(event => {
			if (['ai.modelName', 'ai.modelId', 'ai.commandApproval', 'ai.commandSandbox', STUDIO_ADVANCED_MODE_CONFIG].some(key => event.affectsConfiguration(key))) { this.update(); }
		}));
		this._register(themeService.onDidColorThemeChange(() => this.update()));
		this._register(models.onDidChangeConnectionState(() => this.updateConnection()));
		this._register(models.onDidReceiveFirstChatResponse(() => this.updateConnection()));
		this._register(workspace.onDidChangeWorkspaceFolders(() => { this.projectEdit.clear(); this.workspaceModels?.reset(); this.modelTeam?.reset(); this.showPaths(false); this.update(); }));
		this._register(trust.onDidChangeTrust(() => { this.projectEdit.clear(); this.workspaceModels?.reset(); this.modelTeam?.reset(); this.update(); }));
		this._register(workspace.onDidChangeWorkspaceName(() => this.update()));
		this._register(profiles.onDidChangeCurrentProfile(() => { this.showPaths(false); this.workspaceModels?.reset(); this.modelTeam?.reset(); this.projectMemory?.reset(); }));
	}

	protected override createEditor(parent: HTMLElement): void {
		this.container = dom.append(parent, dom.$('div.studio-settings-editor'));
		const navigation = dom.append(this.container, dom.$('nav.studio-settings-nav', { 'aria-label': localize('studio.settings.groups', '设置分组') }));
		const content = dom.append(this.container, dom.$('div.studio-settings-content'));
		const group = (id: string, title: string, icon: ThemeIcon) => {
			const panelId = generateUuid();
			const headingId = panelId + '-title';
			const panel = dom.append(content, dom.$('div.studio-settings-group', { id: panelId, role: 'group', 'aria-labelledby': headingId }));
			const heading = dom.append(panel, dom.$('h1', { id: headingId, tabindex: '-1' }, title));
			const link = dom.append(navigation, dom.$<HTMLButtonElement>('button', { type: 'button', 'aria-controls': panelId, 'data-group': id }));
			dom.append(link, renderIcon(icon), dom.$('span', undefined, title));
			this._register(dom.addDisposableListener(link, 'click', () => {
				panel.scrollIntoView({ block: 'start' });
				heading.focus({ preventScroll: true });
			}));
			this.groups.push({ link, panel });
			return dom.append(panel, dom.$('div.studio-settings-rows'));
		};
		const connections = group('models', localize('studio.settings.connections', '模型与连接'), Codicon.sparkle);
		const appearanceGroup = group('appearance', localize('studio.settings.appearance', '外观'), Codicon.colorMode);
		const permissions = group('permissions', localize('studio.settings.permissions', '权限'), Codicon.shield);
		const projects = group('project', localize('studio.settings.projects', '项目'), Codicon.folderOpened);

		const models = this.section(connections, 'models', Codicon.sparkle, localize('studio.settings.currentModel', '当前模型'), '');
		this.modelName = dom.append(models.description, dom.$('span.studio-settings-model-name'));
		this.endpoint = dom.append(models.description, dom.$('span.studio-settings-endpoint'));
		this.modelStatus = dom.append(models.description, dom.$('span.studio-settings-connection', { role: 'status' }));
		this.manageModels = this.action(models.actions, localize('studio.settings.manageModels', '管理模型'), 'chat.modelConfiguration.open');

		const network = this.section(connections, 'network', Codicon.globe, localize('studio.settings.network', '网络连接'), '');
		dom.append(network.actions, dom.$('span.studio-settings-system-badge', undefined, localize('studio.settings.systemProxy', '跟随系统代理')));

		const appearance = this.section(appearanceGroup, 'appearance', Codicon.colorMode, localize('studio.settings.theme', '界面主题'), '');
		appearance.actions.classList.add('studio-settings-themes');
		appearance.actions.setAttribute('role', 'group');
		appearance.actions.setAttribute('aria-label', localize('studio.settings.theme', '界面主题'));
		for (const [id, label] of [['light', localize('studio.settings.themeLight', '浅色')], ['dark', localize('studio.settings.themeDark', '深色')]] as const) {
			const button = dom.append(appearance.actions, dom.$<HTMLButtonElement>('button', { type: 'button', 'data-theme': id }));
			dom.append(button, dom.$('span.studio-settings-swatch', { 'aria-hidden': 'true' }), dom.$('span', undefined, label));
			this.themeButtons.push(button);
			this._register(dom.addDisposableListener(button, 'click', () => {
				if ((id === 'dark') !== isDark(this.themeService.getColorTheme().type)) {
					void this.commands.executeCommand('aiStudio.theme.toggle').catch(error => this.notifications.error(error));
				}
			}));
		}

		const approval = this.section(permissions, 'approval', Codicon.shield, localize('studio.settings.approval', '执行命令前'), '');
		this.approvalDescription = approval.description;
		approval.actions.classList.add('studio-settings-approval');
		const context: IContextViewProvider = {
			showContextView: (delegate, container) => {
				this.approvalAnchor = approval.actions.getBoundingClientRect();
				this.approvalContext = this.contextViews.showContextView({ ...delegate, render: host => delegate.render(host) ?? Disposable.None }, container);
			},
			hideContextView: () => this.closeApprovalMenu(),
			layout: () => this.contextViews.layout(),
		};
		this.approvalSelect = this._register(new SelectBox(approvalLabels.map((text, index) => ({ text, description: approvalDescriptions[index] })), 0, context, defaultSelectBoxStyles, { ariaLabel: localize('studio.settings.approvalAria', '命令审批方式') }));
		this.approvalSelect.render(approval.actions);
		this._register(this.approvalSelect.onDidSelect(({ index }) => {
			if (this.savingApproval || this.configuration.inspect('ai.commandApproval').policyValue !== undefined || !approvalModes[index]) { this.update(); return; }
			this.savingApproval = true;
			void this.configuration.updateValue('ai.commandApproval', approvalModes[index], ConfigurationTarget.USER)
				.catch(error => this.notifications.error(error)).finally(() => { this.savingApproval = false; this.update(); });
		}));

		const sandbox = this.section(permissions, 'sandbox', Codicon.shield, localize('studio.settings.sandbox', '命令隔离'), '');
		this.sandboxDescription = sandbox.description;
		this.action(sandbox.actions, localize('studio.settings.configureSandbox', '配置隔离方式'), 'workbench.action.openSettings', 'ai.commandSandbox');

		const project = this.section(projects, 'project', Codicon.folderOpened, localize('studio.settings.project', '项目文件夹'), '');
		this.projectName = dom.append(project.description, dom.$('span.studio-settings-project-name'));
		const id = generateUuid();
		const toggle = this.pathToggle = dom.append(project.description, dom.$<HTMLButtonElement>('button.studio-settings-path-toggle', { type: 'button', 'aria-controls': id }));
		this.projectPaths = dom.append(project.section, dom.$('ul.studio-settings-paths', { id }));
		this._register(dom.addDisposableListener(toggle, 'click', () => this.showPaths(toggle.getAttribute('aria-expanded') !== 'true')));
		this.action(project.actions, localize('studio.settings.chooseFolder', '选择文件夹'), 'workbench.action.files.openFolder');

		const config = this.section(projects, 'projectConfiguration', Codicon.json, localize('studio.settings.projectConfiguration', '项目配置'), '');
		const edit = dom.append(config.actions, dom.$<HTMLButtonElement>('button.studio-settings-action', { type: 'button', title: projectConfigPath }, localize('studio.settings.editProject', '编辑配置')));
		this.projectConfiguration = { description: config.description, button: edit };
		this._register(dom.addDisposableListener(edit, 'click', () => {
			if (edit.disabled || edit.getAttribute('aria-busy') === 'true') { return; }
			edit.setAttribute('aria-busy', 'true');
			const token = cancelOnDispose(this.projectEdit);
			void this.editProjectConfiguration(token).catch(error => {
				if (!token.isCancellationRequested) { this.notifications.error(error); }
			}).finally(() => {
				this.projectEdit.clear();
				edit.removeAttribute('aria-busy');
			});
		}));

		const modelTeam = this.instantiation.invokeFunction(createStudioModelTeam);
		const workspaceModels = this.section(projects, 'workspaceModels', Codicon.layers, localize('studio.settings.workspaceModels', '工作区模型'), '');
		this.workspaceModels = this._register(new StudioWorkspaceModels(workspaceModels, modelTeam, this.commands));
		const team = this.section(projects, 'modelTeam', Codicon.organization, localize('studio.settings.modelTeam', '团队预设'), '');
		this.modelTeam = this._register(new StudioModelTeam(team, modelTeam, this.commands));

		const memory = this.section(projects, 'projectMemory', Codicon.bookmark, localize('studio.settings.projectMemory', '项目记忆'), '');
		this.projectMemory = this._register(new StudioProjectMemory(memory, this.memories, this.workspace, this.trust, this.files, this.labels, this.quickInput));

		const capabilities = this.section(connections, 'capabilities', Codicon.extensions, localize('studio.settings.capabilities', '技能与工具'), '');
		this.action(capabilities.actions, localize('studio.settings.skills', '技能'), 'aiStudio.capabilities.open', 'skills');
		this.action(capabilities.actions, localize('studio.settings.plugins', '插件'), 'aiStudio.capabilities.open', 'plugins');
		this.action(capabilities.actions, localize('studio.settings.tools', 'MCP 连接'), 'aiStudio.capabilities.open', 'mcp');

		const advanced = this.section(permissions, 'advanced', Codicon.settingsGear, localize('studio.settings.advanced', '高级模式'), localize('studio.settings.advancedDescription', '显示完整设置、终端和开发工具。'));
		this.advancedButton = dom.append(advanced.actions, dom.$<HTMLButtonElement>('button.studio-settings-switch', { type: 'button', role: 'switch', 'aria-label': localize('studio.settings.advancedToggle', '高级模式'), 'aria-checked': 'false' }));
		dom.append(this.advancedButton, dom.$('span.studio-settings-switch-thumb', { 'aria-hidden': 'true' }));
		this._register(dom.addDisposableListener(this.advancedButton, 'click', () => {
			if (this.savingAdvanced || this.configuration.inspect(STUDIO_ADVANCED_MODE_CONFIG).policyValue !== undefined) { return; }
			this.savingAdvanced = true;
			this.update();
			void this.configuration.updateValue(STUDIO_ADVANCED_MODE_CONFIG, !isStudioAdvancedMode(this.configuration), ConfigurationTarget.USER)
				.catch(error => this.notifications.error(error)).finally(() => { this.savingAdvanced = false; this.update(); });
		}));
		this.advancedTools = dom.append(advanced.section, dom.$('div.studio-settings-advanced-tools'));
		const fullSettings = this.action(this.advancedTools, localize('studio.settings.fullSettings', '打开完整设置'), 'workbench.action.openSettings');
		fullSettings.classList.add('studio-settings-secondary-action');
		this._register(dom.addDisposableListener(content, 'focusin', () => this.updateNavigation()));
		this._register(dom.addDisposableListener(this.container, 'scroll', () => {
			this.updateNavigation();
			const current = approval.actions.getBoundingClientRect();
			if (this.approvalAnchor && (Math.abs(current.top - this.approvalAnchor.top) > .5 || Math.abs(current.left - this.approvalAnchor.left) > .5)) { this.closeApprovalMenu(); }
		}, true));
		this.update();
	}

	private section(parent: HTMLElement, id: string, icon: ThemeIcon, title: string, description: string): { section: HTMLElement; description: HTMLElement; actions: HTMLElement } {
		const section = dom.append(parent, dom.$('section.studio-settings-section', { 'data-section': id, tabindex: '-1', 'aria-label': title }));
		const row = dom.append(section, dom.$('div.studio-settings-row'));
		const glyph = dom.append(row, dom.$('div.studio-settings-icon', { 'aria-hidden': 'true' }));
		dom.append(glyph, renderIcon(icon));
		const copy = dom.append(row, dom.$('div.studio-settings-copy'));
		dom.append(copy, dom.$('h2', undefined, title));
		const detail = dom.append(copy, dom.$('p', undefined, description));
		const actions = dom.append(row, dom.$('div.studio-settings-actions'));
		this.sections.set(id, section);
		return { section, description: detail, actions };
	}

	private action(parent: HTMLElement, title: string, command: string, ...args: unknown[]): HTMLButtonElement {
		const button = dom.append(parent, dom.$<HTMLButtonElement>('button.studio-settings-action', { type: 'button' }, title));
		this._register(dom.addDisposableListener(button, 'click', () => {
			if (button.getAttribute('aria-busy') === 'true') { return; }
			button.setAttribute('aria-busy', 'true');
			void this.commands.executeCommand(command, ...args).catch(error => this.notifications.error(error)).finally(() => {
				button.removeAttribute('aria-busy');
			});
		}));
		return button;
	}

	private localProjects() {
		return this.workspace.getWorkspace().folders.filter(folder => folder.uri.scheme === 'file' && !folder.uri.authority);
	}

	private async editProjectConfiguration(token: CancellationToken): Promise<void> {
		if (!this.trust.isWorkspaceTrusted()) { return; }
		const folders = this.localProjects();
		if (!folders.length) { return; }
		const folder = folders.length === 1 ? folders[0] : (await this.quickInput.pick(folders.map(item => ({
			label: escapeIcons(item.name), description: escapeIcons(this.labels.getUriLabel(item.uri)), folder: item,
		})), { title: localize('studio.settings.pickProject', '选择要配置的项目'), matchOnDescription: true }, token))?.folder;
		if (!folder || token.isCancellationRequested) { return; }
		const resource = URI.joinPath(folder.uri, projectConfigPath);
		const current = () => !token.isCancellationRequested && this.trust.isWorkspaceTrusted()
			&& isEqual(this.workspace.getWorkspaceFolder(resource)?.uri, folder.uri);
		if (!current()) { return; }
		const root = await this.files.stat(folder.uri).catch(() => undefined);
		if (!current()) { return; }
		if (!root?.isDirectory) {
			this.notifications.warn(localize('studio.settings.projectUnavailable', '当前项目文件夹不可用，请重新选择。'));
			return;
		}
		let existing: boolean;
		try {
			existing = !!await loadProjectConfiguration(this.files, folder, token);
		} catch (error) {
			// Invalid JSON is editable. A link or unverified location is not.
			if (!(error instanceof ProjectConfigurationError) || !isEqual(error.resource, resource)) { throw error; }
			if (!current()) { return; }
			this.notifications.warn(error.message);
			existing = true;
		}
		if (!current()) { return; }
		const options = { pinned: true, override: DEFAULT_EDITOR_ASSOCIATION.id };
		if (existing) {
			await this.editors.openEditor({ resource, options });
		} else {
			// An associated untitled model preserves edits on reopen and asks
			// before overwriting a file created after the draft was opened.
			await this.editors.openEditor({ resource, options, forceUntitled: true, languageId: 'json', contents: '{\n  "version": 1\n}\n' });
		}
	}

	private updateNavigation(): void {
		const container = this.container;
		if (!container || !container.clientHeight || !this.groups.length) { return; }
		const top = container.getBoundingClientRect().top;
		const atEnd = container.scrollTop > 0 && container.scrollTop + container.clientHeight >= container.scrollHeight - 2;
		// Several headings can share the final scroll position in a tall window.
		// Keep the keyboard destination selected while its heading is in view.
		const selected = this.groups.find(({ panel }) => {
			if (!panel.matches(':focus-within')) { return false; }
			const offset = panel.getBoundingClientRect().top - top;
			return offset >= -1 && offset < container.clientHeight;
		});
		const active = selected ?? (atEnd ? this.groups.at(-1) : this.groups.findLast(item => item.panel.getBoundingClientRect().top <= top + 42) ?? this.groups[0]);
		for (const item of this.groups) {
			if (item === active) { item.link.setAttribute('aria-current', 'location'); }
			else { item.link.removeAttribute('aria-current'); }
		}
	}

	private showPaths(expanded: boolean): void {
		if (!this.pathToggle || !this.projectPaths) { return; }
		const folders = this.workspace.getWorkspace().folders;
		this.pathToggle.hidden = !folders.length;
		const visible = expanded && folders.length > 0;
		this.projectPaths.hidden = !visible;
		this.pathToggle.setAttribute('aria-expanded', String(visible));
		this.pathToggle.textContent = visible ? localize('studio.settings.hidePaths', '收起路径') : localize('studio.settings.showPaths', '显示完整路径');
		// Only expose complete paths after an explicit request. Folder names
		// alone may be ambiguous in a multi-root workspace.
		dom.clearNode(this.projectPaths);
		if (visible) {
			for (const folder of folders) {
				const item = dom.append(this.projectPaths, dom.$('li'));
				if (folders.length > 1) { dom.append(item, dom.$('strong', undefined, folder.name)); }
				dom.append(item, dom.$('bdi', undefined, this.labels.getUriLabel(folder.uri)));
			}
		}
	}

	private updateConnection(): void {
		if (!this.modelName || !this.endpoint || !this.modelStatus || this._store.isDisposed) { return; }
		const modelId = this.models.currentModelId;
		const name = this.models.currentModelName;
		const state = this.models.connectionState;
		this.modelName.textContent = modelId ? (name === modelId ? name : name + ' · ' + modelId) : localize('studio.settings.noModel', '尚未选择模型');
		let endpoint = '';
		if (modelId) {
			if (this.models.currentProviderId === 'extension') {
				endpoint = localize('studio.settings.extension', '由扩展提供');
			} else {
				try {
					const target = getConfiguredAICredentialTarget(this.configuration);
					endpoint = (target.provider === 'anthropic' ? 'Anthropic' : 'OpenAI') + ' · ' + target.origin;
				} catch {
					endpoint = localize('studio.settings.invalidEndpoint', '请检查服务地址');
				}
			}
		}
		this.endpoint.textContent = endpoint;
		const responded = state === 'configured' && this.models.hasChatResponse;
		const text = state === 'unavailable' ? localize('studio.settings.unavailable', '扩展模型不可用')
			: state === 'failed' ? localize('studio.settings.connectionFailed', '连接失败，请检查模型配置')
				: state === 'unconfigured' ? (modelId ? localize('studio.settings.missingConnection', '连接未就绪') : localize('studio.settings.addModel', '添加模型后即可开始对话'))
					: responded ? localize('studio.settings.received', '对话已响应') : localize('studio.settings.pendingChat', '对话未验证');
		const icon = responded ? Codicon.pass : state === 'failed' || state === 'unavailable' ? Codicon.warning : Codicon.circleOutline;
		if (this.modelStatus.textContent !== text) {
			this.modelStatus.dataset.state = responded ? 'responded' : state;
			dom.reset(this.modelStatus, renderIcon(icon), dom.$('span', undefined, text));
		}
	}

	private update(): void {
		if (!this.container || this._store.isDisposed) { return; }
		const theme = isDark(this.themeService.getColorTheme().type) ? 'dark' : 'light';
		for (const button of this.themeButtons) { button.setAttribute('aria-pressed', String(button.dataset.theme === theme)); }
		this.updateConnection();
		if (this.projectName) {
			const folders = this.workspace.getWorkspace().folders;
			this.projectName.textContent = folders.length > 1 ? localize('studio.settings.folderCount', '{0} 个项目文件夹', folders.length)
				: folders[0]?.name ?? localize('studio.settings.noFolder', '尚未打开项目');
			this.showPaths(this.projectPaths?.hidden === false && this.pathToggle?.getAttribute('aria-expanded') === 'true');
		}
		if (this.projectConfiguration) {
			const { button, description } = this.projectConfiguration;
			const available = this.localProjects().length > 0;
			button.disabled = !available || !this.trust.isWorkspaceTrusted();
			description.textContent = !available ? localize('studio.settings.projectMissing', '打开本地文件夹后，即可设置项目偏好。')
				: button.disabled ? localize('studio.settings.projectRestricted', '信任工作区后，才能使用项目配置。')
					: localize('studio.settings.projectOptions', '为项目设置模型偏好、提示模板和工具限制。保存后从下次发送起生效。');
		}
		const mode = getUserAIConfiguration<string>(this.configuration, 'ai.commandApproval', 'unsafe');
		const approvalIndex = Math.max(0, approvalModes.findIndex(value => value === mode));
		// Unknown legacy values are treated conservatively by the command executor.
		const sandboxOff = getUserAIConfiguration<string>(this.configuration, 'ai.commandSandbox', 'required') === 'off';
		const effectiveIndex = !sandboxOff && approvalModes.includes(mode as typeof approvalModes[number]) ? approvalIndex : 1;
		const approvalManaged = this.configuration.inspect('ai.commandApproval').policyValue !== undefined;
		this.approvalSelect?.select(effectiveIndex);
		this.approvalSelect?.setEnabled(!approvalManaged && !sandboxOff);
		if (this.sandboxDescription) {
			this.sandboxDescription.textContent = sandboxOff
				? localize('studio.settings.sandboxDisabled', '隔离已关闭，每条命令都需要批准。')
				: localize('studio.settings.sandboxEnabled', '限制命令写入项目目录并默认阻止网络。隔离不可用时，命令不会执行。');
		}
		if (this.approvalDescription) { this.approvalDescription.textContent = approvalManaged ? localize('studio.settings.managedApproval', '{0} 此设置由管理员管理。', approvalDescriptions[effectiveIndex]) : approvalDescriptions[effectiveIndex]; }
		const advanced = isStudioAdvancedMode(this.configuration);
		if (this.advancedButton) {
			this.advancedButton.setAttribute('aria-checked', String(advanced));
			this.advancedButton.setAttribute('aria-busy', String(this.savingAdvanced));
			this.advancedButton.disabled = this.configuration.inspect(STUDIO_ADVANCED_MODE_CONFIG).policyValue !== undefined;
		}
		if (this.advancedTools) { this.advancedTools.hidden = !advanced; }
	}

	private selectSection(section: string | undefined): void {
		const projectId = section?.startsWith('projectMemory/') ? section.slice('projectMemory/'.length) : undefined;
		this.requestedSection = projectId !== undefined ? 'projectMemory' : section;
		if (section === 'workspaceModels') { this.workspaceModels?.edit(); }
		if (section === 'modelTeam') { this.modelTeam?.edit(); }
		this.revealSection();
		if (projectId !== undefined) { this.projectMemory?.reveal(projectId); }
	}

	private revealSection(): void {
		const key = this.requestedSection === 'safety' ? 'approval' : this.requestedSection;
		const section = key ? this.sections.get(key) : undefined;
		if (!section) { this.container?.scrollTo({ top: 0 }); return; }
		if (key === 'workspaceModels' && this.workspaceModels) {
			section.scrollIntoView({ block: 'start' });
			this.workspaceModels.focus();
			return;
		}
		if (key === 'modelTeam' && this.modelTeam) {
			section.scrollIntoView({ block: 'start' });
			this.modelTeam.focus();
			return;
		}
		if (key === 'projectMemory' && this.projectMemory) {
			section.scrollIntoView({ block: 'start' });
			this.projectMemory.focus();
			return;
		}
		section.scrollIntoView({ block: 'center' });
		section.focus({ preventScroll: true });
	}

	private closeApprovalMenu(): void {
		const menu = this.approvalContext;
		this.approvalContext = undefined;
		this.approvalAnchor = undefined;
		menu?.close();
	}

	override async setInput(input: StudioSettingsEditorInput, options: IStudioSettingsOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		this.update();
		this.selectSection(options?.section);
	}
	override setOptions(options: IStudioSettingsOptions | undefined): void {
		super.setOptions(options);
		this.selectSection(options?.section);
	}
	override layout(dimension: dom.Dimension): void {
		if (this.dimension?.width !== dimension.width || this.dimension?.height !== dimension.height) { this.closeApprovalMenu(); }
		this.dimension = dimension;
		if (this.container) { dom.size(this.container, dimension.width, dimension.height); this.updateNavigation(); }
	}
	override focus(): void {
		super.focus();
		if (this.requestedSection) { this.revealSection(); } else { this.manageModels?.focus(); }
	}
	protected override setEditorVisible(visible: boolean): void {
		if (!visible) { this.closeApprovalMenu(); this.showPaths(false); this.projectEdit.clear(); }
		super.setEditorVisible(visible);
		if (visible) { this.update(); }
	}
	override clearInput(): void { this.closeApprovalMenu(); this.showPaths(false); this.projectEdit.clear(); this.workspaceModels?.reset(); this.modelTeam?.reset(); this.projectMemory?.reset(); super.clearInput(); }
	override dispose(): void { this.closeApprovalMenu(); super.dispose(); }
}
