/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Workspace sessions
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { safeIntl } from '../../../../base/common/date.js';
import { escapeIcons } from '../../../../base/common/iconLabels.js';
import { ActionListItemKind, IActionListItem } from '../../../../platform/actionWidget/browser/actionList.js';
import { IActionWidgetService } from '../../../../platform/actionWidget/browser/actionWidget.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { autorun } from '../../../../base/common/observable.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize, localize2 } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IEnvironmentService } from '../../../../platform/environment/common/environment.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService, Verbosity } from '../../../../platform/label/common/label.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { isSavedWorkspace, IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ViewPane } from '../../../browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { EnterMultiRootWorkspaceSupportContext, IsSessionsWindowContext } from '../../../common/contextkeys.js';
import { Extensions, IViewContainersRegistry, IViewsRegistry, ViewContainerLocation } from '../../../common/views.js';
import { isStudioAdvancedMode, STUDIO_ADVANCED_MODE_CONFIG } from '../../../common/studioMode.js';
import { ACTIVE_GROUP, IEditorService } from '../../../services/editor/common/editorService.js';
import { openStudioBranch } from '../../chat/browser/actions/chatForkActions.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatEditorInput } from '../../chat/browser/widgetHosts/editor/chatEditorInput.js';
import { IChatDetail, IChatService, ResponseModelState } from '../../chat/common/chatService/chatService.js';
import { ChatAgentLocation } from '../../chat/common/constants.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import { isStudioConversation, readStudioBranches, studioBranchStorageKey, studioForkTurns, studioHistoryRows, type StudioBranch } from '../../chat/common/model/studioSessionBranches.js';
import { showStartReview, watchTurnSession } from './studioStartReview.js';
import { StudioSessionWorktrees } from './studioSessionWorktree.js';
import './media/studioNavigation.css';

const $ = dom.$;
const sessionTimeFormatter = safeIntl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const sessionDateFormatter = safeIntl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const collapsedProjectKey = 'studio.sessions.projectCollapsed';
export const studioSessionsContainerId = 'workbench.view.aiStudioSessions';

interface NavigationAction {
	readonly label: string;
	readonly icon: ThemeIcon;
	readonly command: string;
}

class StudioSessionsView extends ViewPane {
	private navigation?: StudioSessionNavigation;

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const navigation = this.navigation = this._register(this.instantiationService.createInstance(StudioSessionNavigation, container));
		this._register(this.onDidChangeBodyVisibility(visible => { if (visible) { navigation.refresh(); } }));
	}

	override focus(): void {
		super.focus();
		this.navigation?.focus();
	}
}

class StudioSessionNavigation extends Disposable {
	private readonly list: HTMLElement;
	private readonly filter: HTMLInputElement;
	private readonly sessionCount: HTMLElement;
	private readonly newSession: HTMLButtonElement;
	private readonly rows = this._register(new DisposableStore());
	private readonly sessionMenus = new Map<string, HTMLElement>();
	private sessions: IChatDetail[] = [];
	private revision = 0;
	private currentSession?: string;
	private lastConversation?: string;
	private keyboardRow?: HTMLElement;

	constructor(
		container: HTMLElement,
		@ICommandService private readonly commands: ICommandService,
		@IChatService private readonly chatService: IChatService,
		@IChatWidgetService private readonly widgets: IChatWidgetService,
		@IEditorService private readonly editors: IEditorService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@ILabelService labels: ILabelService,
		@IConfigurationService configuration: IConfigurationService,
		@IContextKeyService context: IContextKeyService,
		@IEnvironmentService environment: IEnvironmentService,
		@IActionWidgetService actionWidget: IActionWidgetService,
		@IStorageService private readonly storage: IStorageService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IDialogService private readonly dialogs: IDialogService,
		@INotificationService private readonly notifications: INotificationService,
	) {
		super();
		const root = dom.append(container, $('nav.studio-session-navigation.studio-navigation-v2', { 'aria-label': localize('studio.navigation', "项目与会话") }));
		const rail = dom.append(root, $('.studio-nav-rail', { role: 'group', 'aria-label': localize('studio.navigationTools', "工作区导航") }));
		const files = this.action(rail, Codicon.files, localize('studio.filesShort', "文件"), 'workbench.view.explorer');
		files.classList.add('studio-rail-button');
		const railCapabilities = this.action(rail, Codicon.extensions, localize('studio.capabilities', "技能与连接"), 'aiStudio.capabilities.open');
		railCapabilities.classList.add('studio-rail-button');
		const divider = dom.append(rail, $('.studio-rail-divider', { 'aria-hidden': 'true' }));
		const changes = this.action(rail, Codicon.gitCompare, localize('studio.changesShort', "变更"), 'aiStudio.openInspector', 'changes');
		changes.classList.add('studio-rail-button');
		const content = dom.append(root, $('.studio-nav-content'));
		const header = dom.append(content, $('.studio-nav-header'));
		const brand = dom.append(header, $('button.studio-nav-brand', { type: 'button' }));
		dom.append(brand, $('span', undefined, 'AI Studio'), renderIcon(Codicon.chevronDown));
		const bindMenu = (button: HTMLElement, name: string, actions: () => readonly NavigationAction[]) => {
			button.setAttribute('aria-label', name);
			button.setAttribute('aria-haspopup', 'menu');
			button.setAttribute('aria-expanded', 'false');
			const expanded = () => button.getAttribute('aria-expanded') === 'true';
			this._register(toDisposable(() => { if (expanded()) { actionWidget.hide(); } }));
			this._register(dom.addDisposableListener(button, 'click', () => {
				if (expanded()) { actionWidget.hide(); return; }
				const items: IActionListItem<NavigationAction>[] = actions().map(item => ({
					kind: ActionListItemKind.Action, item, label: item.label,
					group: { title: '', icon: item.icon }, className: 'studio-navigation-menu-item',
				}));
				if (!items.length) { return; }
				button.setAttribute('aria-expanded', 'true');
				actionWidget.show('StudioNavigationMenu', false, items, {
					onSelect: action => {
						actionWidget.hide();
						void commands.executeCommand(action.command).catch(onUnexpectedError);
					},
					onHide: () => { button.setAttribute('aria-expanded', 'false'); if (button.isConnected) { button.focus(); } },
				}, button, undefined, [], { getAriaLabel: item => item.label ?? '', getWidgetAriaLabel: () => name, getRole: () => 'menuitem', getWidgetRole: () => 'menu' },
					{ minWidth: 210, maxWidth: 260, actionItemHeight: 34, reserveSubmenuSpace: false, hideDefaultKeybindingTooltip: true });
			}));
		};
		bindMenu(brand, localize('studio.appMenu', "AI Studio 菜单"), () => [
			{ label: localize('studio.settings', "设置"), icon: Codicon.settingsGear, command: 'aiStudio.settings.open' },
			{ label: localize('studio.models', "模型设置"), icon: Codicon.sparkle, command: 'chat.modelConfiguration.open' },
			{ label: localize('studio.capabilities', "技能与连接"), icon: Codicon.extensions, command: 'aiStudio.capabilities.open' },
			{ label: localize('studio.projectWorkflows', "项目工作流…"), icon: Codicon.listTree, command: 'aiStudio.workflow.open' },
			{ label: localize('studio.schedules', "定时任务…"), icon: Codicon.clock, command: 'aiStudio.workflow.schedules' },
			{ label: localize('studio.appearance', "切换深浅色"), icon: Codicon.colorMode, command: 'aiStudio.theme.toggle' },
		]);
		const searchToggle = dom.append(header, $('button.studio-nav-search-toggle', { type: 'button', title: localize('studio.searchSessions', "搜索会话"), 'aria-label': localize('studio.searchSessions', "搜索会话"), 'aria-expanded': 'false' }));
		dom.append(searchToggle, renderIcon(Codicon.search));
		const search = dom.append(content, $('.studio-nav-search', { hidden: true }));
		dom.append(search, renderIcon(Codicon.search));
		this.filter = dom.append(search, $('input.studio-nav-filter', { type: 'search', placeholder: localize('studio.searchSessionsPlaceholder', "搜索会话…"), 'aria-label': localize('studio.filterSessions', "筛选会话") }));
		const primary = dom.append(content, $('.studio-nav-primary'));
		this.newSession = this.action(primary, Codicon.edit, localize('studio.newSession', "新会话"), 'ai.chat.new');
		this.newSession.classList.add('studio-new-button');
		this._register(instantiation.createInstance(StudioSessionWorktrees, primary));
		const section = dom.append(content, $('.studio-nav-section'));
		const heading = dom.append(section, $('h2'));
		const disclosure = dom.append(heading, $('button.studio-project-disclosure', { type: 'button', 'aria-controls': 'studio-project-history' }));
		dom.append(disclosure, $('span', undefined, localize('studio.projects', "项目")), renderIcon(Codicon.chevronRight));
		this.sessionCount = dom.append(disclosure, $('span.studio-session-count'));
		const addProject = this.action(section, Codicon.add, localize('studio.openProject', "打开项目"), 'workbench.action.files.openFolder');
		addProject.classList.add('studio-nav-icon-button');
		const history = dom.append(content, $('#studio-project-history.studio-project-history'));
		const projectRow = dom.append(history, $('.studio-project-row'));
		const project = dom.append(projectRow, $('button.studio-project-switcher', { type: 'button', title: localize('studio.switchProject', "打开最近的项目"), 'aria-label': localize('studio.switchProject', "打开最近的项目") }));
		dom.append(project, renderIcon(Codicon.folderOpened));
		const projectName = dom.append(project, $('span.studio-project-name'));
		this._register(dom.addDisposableListener(project, 'click', () => commands.executeCommand('workbench.action.openRecent').catch(onUnexpectedError)));
		const optionsTitle = localize('studio.projectOptions', "项目选项");
		const options = dom.append(projectRow, $('button.studio-nav-icon-button.studio-project-options', { type: 'button', title: optionsTitle }));
		dom.append(options, renderIcon(Codicon.chevronDown));
		// Match the native workspace actions' availability. Saving an existing
		// workspace enters the copy, while saving a folder keeps that root.
		const projectActions = (): NavigationAction[] => {
			const { configuration, folders } = workspace.getWorkspace();
			if (IsSessionsWindowContext.getValue(context)) { return []; }
			const actions: NavigationAction[] = [];
			const canEnter = EnterMultiRootWorkspaceSupportContext.getValue(context);
			if (canEnter || configuration) {
				actions.push({ label: localize('studio.addProjectFolder', "添加项目文件夹…"), icon: Codicon.newFolder, command: 'workbench.action.addRootFolder' });
			}
			if (canEnter) {
				const label = configuration ? isSavedWorkspace(configuration, environment) ? localize('studio.copyWorkspace', "工作区另存为…") : localize('studio.saveWorkspace', "保存工作区…")
					: folders.length ? localize('studio.saveProjectWorkspace', "将当前项目存为工作区…") : localize('studio.createWorkspace', "创建工作区…");
				actions.push({ label, icon: configuration ? Codicon.saveAs : Codicon.rootFolder, command: 'workbench.action.saveWorkspaceAs' });
			}
			return actions;
		};
		bindMenu(options, optionsTitle, projectActions);
		this.list = dom.append(history, $('.studio-session-list'));
		// Search reveals the project temporarily. Closing it restores both the
		// user's disclosure preference and the original position in the list.
		let collapsed = this.storage.getBoolean(collapsedProjectKey, StorageScope.WORKSPACE, false);
		let historyScroll = 0;
		const updateDisclosure = () => {
			history.hidden = collapsed && search.hidden !== false;
			disclosure.setAttribute('aria-expanded', String(!history.hidden));
			if (!history.hidden) { this.list.scrollTop = historyScroll; }
		};
		const toggleSearch = (visible: boolean) => {
			if (visible && !history.hidden) { historyScroll = this.list.scrollTop; }
			search.hidden = !visible;
			searchToggle.setAttribute('aria-expanded', String(visible));
			if (visible) {
				this.filter.focus();
			} else {
				this.filter.value = '';
				this.draw();
				searchToggle.focus();
			}
			updateDisclosure();
		};
		updateDisclosure();
		this._register(dom.addDisposableListener(disclosure, 'click', () => {
			collapsed = !history.hidden;
			if (search.hidden) {
				if (collapsed) { historyScroll = this.list.scrollTop; }
				updateDisclosure();
			} else {
				toggleSearch(false);
			}
			this.storage.store(collapsedProjectKey, collapsed, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			disclosure.focus({ preventScroll: true });
		}));
		this._register(dom.addDisposableListener(searchToggle, 'click', () => toggleSearch(search.hidden !== false)));
		this._register(dom.addDisposableListener(this.filter, 'input', () => this.draw()));
		this._register(dom.addDisposableListener(this.filter, 'keydown', (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				if (this.filter.value) { this.filter.value = ''; this.draw(); }
				else { toggleSearch(false); }
				e.preventDefault(); e.stopPropagation();
			}
		}));
		const footer = dom.append(content, $('.studio-nav-footer'));
		const workspaceStatus = dom.append(footer, $('.studio-workspace-status'));
		dom.append(workspaceStatus, renderIcon(Codicon.deviceDesktop));
		const workspaceLabel = dom.append(workspaceStatus, $('span'));
		const shortcuts = dom.append(footer, $('.studio-nav-shortcuts', { role: 'group', 'aria-label': localize('studio.projectTools', "项目工具") }));
		const terminal = this.action(shortcuts, Codicon.terminal, localize('studio.terminal', "终端"), 'workbench.action.terminal.toggleTerminal');
		terminal.classList.add('studio-nav-icon-button');
		const updateWorkspace = () => {
			const current = workspace.getWorkspace();
			const advanced = isStudioAdvancedMode(configuration);
			options.hidden = !projectActions().length;
			projectName.textContent = current.configuration ? labels.getWorkspaceLabel(current, { verbose: Verbosity.SHORT })
				: current.folders.length ? labels.getWorkspaceLabel(current) : localize('studio.noProject', "选择项目");
			projectName.title = projectName.textContent;
			project.setAttribute('aria-description', projectName.textContent);
			const empty = current.configuration ? localize('studio.noProjectFolders', "尚未添加文件夹") : localize('studio.noWorkspace', "尚未选择项目");
			workspaceLabel.textContent = !current.folders.length ? empty
				: current.folders.every(folder => folder.uri.scheme === Schemas.file) ? localize('studio.localFiles', "本地文件") : localize('studio.workspaceFiles', "工作区文件");
			workspaceLabel.title = current.folders.length === 1 ? labels.getUriLabel(current.folders[0].uri) : current.folders.length > 1 ? localize('studio.folderCount', "{0} 个文件夹", current.folders.length) : empty;
			workspaceStatus.title = workspaceLabel.title;
			terminal.hidden = !advanced;
			// The advanced workbench already has an activity bar. Keep the
			// same shortcuts and tab order together in the project footer.
			if (rail.hidden !== advanced) {
				const active = dom.getActiveElement();
				const actions = [files, railCapabilities, changes];
				for (const button of actions) {
					button.classList.toggle('studio-rail-button', !advanced);
					button.classList.toggle('studio-nav-icon-button', advanced);
				}
				if (advanced) { shortcuts.prepend(...actions); }
				else { rail.replaceChildren(files, railCapabilities, divider, changes); }
				rail.hidden = advanced;
				actions.find(button => button === active)?.focus({ preventScroll: true });
			}
			root.classList.toggle('studio-navigation-basic', !advanced);
		};
		updateWorkspace();
		this._register(workspace.onDidChangeWorkbenchState(updateWorkspace));
		this._register(workspace.onDidChangeWorkspaceFolders(() => { updateWorkspace(); this.draw(); }));
		this._register(workspace.onDidChangeWorkspaceName(updateWorkspace));
		this._register(configuration.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(STUDIO_ADVANCED_MODE_CONFIG)) { updateWorkspace(); }
		}));
		this._register(editors.onDidActiveEditorChange(() => this.refresh()));
		this._register(chatService.onDidSubmitRequest(() => this.refresh()));
		this._register(chatService.onDidDisposeSession(() => this.refresh()));
		this._register(this.storage.onDidChangeValue(StorageScope.WORKSPACE, studioBranchStorageKey, this._store)(() => this.refresh()));
		this._register(autorun(reader => { chatService.requestInProgressObs.read(reader); this.refresh(); }));
	}

	private action(parent: HTMLElement, icon: ThemeIcon, title: string, command: string, ...args: unknown[]): HTMLButtonElement {
		const button = dom.append(parent, $<HTMLButtonElement>('button.studio-nav-button', { type: 'button', title, 'aria-label': title }));
		dom.append(button, renderIcon(icon), $('span', undefined, title));
		this._register(dom.addDisposableListener(button, 'click', () => this.commands.executeCommand(command, ...args).catch(onUnexpectedError)));
		return button;
	}

	focus(): void {
		// The generic pane element isn't a tab stop. F6 should land on
		// the conversation itself, or a usable control with no selection.
		(this.keyboardRow?.getClientRects().length ? this.keyboardRow : this.newSession).focus();
	}

	refresh(): void {
		const revision = ++this.revision;
		this.chatService.getLocalSessionHistory().then(sessions => {
			if (revision !== this.revision || this._store.isDisposed) { return; }
			this.sessions = sessions.filter(item => {
				const model = this.chatService.getSession(item.sessionResource);
				return !model || model.getRequests().length > 0;
			}).sort((a, b) => b.lastMessageDate - a.lastMessageDate);
			this.draw();
		}).catch(onUnexpectedError);
	}

	private draw(): void {
		const active = this.editors.activeEditor;
		const current = active instanceof ChatEditorInput ? active.sessionResource?.toString() : undefined;
		// A diff or a source editor isn't a selected chat. Preserve the
		// keyboard return point without marking that row aria-current.
		if (active instanceof ChatEditorInput) { this.lastConversation = current; }
		this.keyboardRow = undefined;
		const empty = active instanceof ChatEditorInput && !this.sessions.some(item => item.sessionResource.toString() === current);
		this.newSession.setAttribute('aria-current', String(empty));
		const filter = this.filter.value.trim().toLocaleLowerCase();
		const focused = dom.getActiveElement();
		const focusedRow = dom.isHTMLElement(focused) && this.list.contains(focused) ? focused.dataset.session : undefined;
		const moreFocused = dom.isHTMLElement(focused) && focused.classList.contains('studio-session-more');
		const scroll = this.list.scrollTop;
		let selected: HTMLElement | undefined;
		this.rows.clear();
		this.sessionMenus.clear();
		dom.clearNode(this.list);
		const links = readStudioBranches(this.storage.get(studioBranchStorageKey, StorageScope.WORKSPACE));
		const matches = studioHistoryRows(this.sessions, links, filter);
		const directory = this.directory();
		this.sessionCount.textContent = String(this.sessions.length);
		this.sessionCount.setAttribute('aria-label', localize('studio.sessionCount', "{0} 个会话", this.sessions.length));
		const today = new Date();
		today.setHours(0, 0, 0, 0);
		for (const { item, branch, parent } of matches) {
			const isToday = item.lastMessageDate >= today.getTime();
			const key = item.sessionResource.toString();
			const row = dom.append(this.list, $('.studio-session-item'));
			const button = dom.append(row, $('button.studio-session-row', { type: 'button', title: item.title, 'aria-current': String(key === current) }));
			button.dataset.session = key;
			if (key === this.lastConversation) { this.keyboardRow = button; }
			if (key === current) { selected = button; }
			const pending = item.lastResponseState === ResponseModelState.Pending && item.isActive;
			button.classList.toggle('studio-session-running', pending);
			if (branch) {
				row.classList.add('studio-session-branch');
				dom.append(button, renderIcon(Codicon.gitBranch));
			}
			const copy = dom.append(button, $('.studio-session-copy'));
			dom.append(copy, $('span.session-title', undefined, item.title));
			const timestamp = new Date(item.lastMessageDate);
			const date = Number.isFinite(timestamp.getTime()) ? (isToday ? sessionTimeFormatter : sessionDateFormatter).value.format(timestamp) : '';
			button.title = date ? `${item.title} · ${date}` : item.title;
			if (branch) {
				const origin = this.origin(branch, parent);
				const label = key === current ? localize('studio.branch.current', '当前分支') : localize('studio.branch.other', '会话分支');
				button.title += '\n' + label + ' · ' + origin + '\n' + directory.full;
				const point = parent ? localize('studio.branch.point', '第 {0} 轮后', branch.turn) : localize('studio.branch.missingParent', '父会话不可用');
				const detail = [key === current ? localize('studio.branch.here', '当前') : '', point, directory.short].filter(Boolean).join(' · ');
				dom.append(copy, $('span.studio-session-branch-detail', {}, detail));
				button.setAttribute('aria-label', button.title);
			}
			if (pending) { dom.append(button, renderIcon(ThemeIcon.modify(Codicon.loading, 'spin'))); }
			if (pending) { button.setAttribute('aria-label', localize('studio.runningSession', "{0}，正在执行", branch ? button.title : item.title)); }
			this.rows.add(dom.addDisposableListener(button, 'click', () => this.widgets.openSession(item.sessionResource, ACTIVE_GROUP, { pinned: true }).catch(onUnexpectedError)));
			let focusTarget = button;
			if (LocalChatSessionUri.isLocalSession(item.sessionResource)) {
				const label = localize('studio.branch.options', '会话分支 · {0}', item.title);
				const more = dom.append(row, $('button.studio-session-more', { type: 'button', title: label, 'aria-label': label, 'aria-haspopup': 'dialog' }));
				more.dataset.session = key;
				this.sessionMenus.set(key, more);
				dom.append(more, renderIcon(Codicon.ellipsis));
				const menu = () => void this.branchActions(item, branch, parent).catch(onUnexpectedError);
				this.rows.add(dom.addDisposableListener(more, 'click', menu));
				this.rows.add(dom.addDisposableListener(row, 'contextmenu', event => { event.preventDefault(); event.stopPropagation(); menu(); }));
				if (moreFocused) { focusTarget = more; }
			}
			if (key === focusedRow) { focusTarget.focus({ preventScroll: true }); }
		}
		this.list.scrollTop = scroll;
		if (this.currentSession !== current && selected && !filter) { selected.scrollIntoView({ block: 'nearest' }); }
		this.currentSession = current;
		if (!matches.length) {
			const empty = dom.append(this.list, $('.studio-session-empty'));
			empty.textContent = filter ? localize('studio.noMatches', "没有匹配的会话") : localize('studio.noChats', "暂无会话");
		}
	}

	// Studio's local runner uses the first project root as its default directory.
	// Never derive execution authority from a saved navigation record.
	private directory() {
		const folders = this.workspace.getWorkspace().folders;
		const first = folders[0];
		if (!first) {
			const none = localize('studio.branch.noDirectory', '未选择项目目录');
			return { short: none, full: none };
		}
		const path = first.uri.scheme === Schemas.file ? first.uri.fsPath : first.uri.toString();
		return {
			short: localize('studio.branch.sharedFolder', '共用 {0}', first.name),
			full: folders.length > 1 ? localize('studio.branch.defaultFolder', '共用默认目录　{0}', path) : localize('studio.branch.sharedPath', '共用目录　{0}', path),
		};
	}

	private origin(branch: StudioBranch, parent?: IChatDetail): string {
		return parent ? localize('studio.branch.origin', '从「{0}」第 {1} 轮后分出', parent.title, branch.turn)
			: localize('studio.branch.sourceMissing', '父会话不可用 · 第 {0} 轮后分出', branch.turn);
	}

	private async branchActions(item: IChatDetail, branch?: StudioBranch, parent?: IChatDetail): Promise<void> {
		const directory = this.directory().full;
		const origin = branch ? this.origin(branch, parent) : localize('studio.branch.original', '原会话');
		const choice = await this.quickInput.pick([
			{ id: 'fork', label: localize('studio.branch.fork', '分出新会话'), description: localize('studio.branch.shared', '共用目录'), iconClass: ThemeIcon.asClassName(Codicon.repoForked),
				detail: localize('studio.branch.forkDetail', '选择分叉点，之后各自记录消息。两边的文件改动彼此可见。') },
			{ id: 'compare', label: localize('studio.branch.compare', '隔离比较'), description: localize('studio.branch.checkOnly', '只读核对'), iconClass: ThemeIcon.asClassName(Codicon.gitCompare),
				detail: localize('studio.branch.compareDetail', '选择一轮对话，核对起始代码。暂不创建独立 Git 工作树。') },
			{ id: 'details', label: localize('studio.branch.details', '查看分支详情'), description: escapeIcons(origin), detail: escapeIcons(directory), iconClass: ThemeIcon.asClassName(Codicon.info) },
			...(parent ? [{ id: 'parent', label: localize('studio.branch.parent', '定位父会话'), description: escapeIcons(parent.title), iconClass: ThemeIcon.asClassName(Codicon.arrowUp) }] : [])
		], { title: item.title, hideInput: true });
		if (!choice || this._store.isDisposed) { return; }
		if (choice.id === 'details') {
			await this.dialogs.info(item.title, [origin, directory, localize('studio.branch.sharedEdits', '普通分叉只复制可见对话，不会还原代码或创建工作树。')].join('\n\n'));
			return;
		}
		const target = choice.id === 'parent' ? parent : item;
		const available = target && (await this.chatService.getLocalSessionHistory()).find(entry => entry.sessionResource.toString() === target.sessionResource.toString());
		if (this._store.isDisposed) { return; }
		if (!available || !LocalChatSessionUri.isLocalSession(available.sessionResource)) {
			this.notifications.info(localize('studio.branch.missing', '来源会话已不可用。'));
			return;
		}
		if (choice.id === 'parent' && branch) {
			const widget = await this.widgets.openSession(available.sessionResource, ACTIVE_GROUP, { pinned: true });
			const point = widget?.viewModel?.getItems().find(row => row.id === branch.requestId);
			if (point) { widget?.reveal(point); }
			else { this.notifications.info(localize('studio.branch.pointMissing', '父会话中的原分叉点已不可用。')); }
			return;
		}
		const lifetime = this._register(new DisposableStore());
		const picker = new CancellationTokenSource();
		const token = picker.token;
		lifetime.add(toDisposable(() => picker.dispose(true)));
		const key = available.sessionResource.toString();
		this.instantiation.invokeFunction(watchTurnSession, available.sessionResource, lifetime);
		try {
			const ref = await this.chatService.acquireOrLoadSession(available.sessionResource, ChatAgentLocation.Chat, token, 'AIStudio#selectForkPoint');
			if (!ref) { return; }
			if (lifetime.isDisposed) { ref.dispose(); return; }
			lifetime.add(ref);
			lifetime.add(ref.object.onDidChange(event => { if (event.kind === 'removeRequest') { lifetime.dispose(); } }));
			const links = readStudioBranches(this.storage.get(studioBranchStorageKey, StorageScope.WORKSPACE));
			const turns = isStudioConversation(ref.object, links) ? studioForkTurns(ref.object) : [];
			if (!turns.length) {
				this.notifications.info(localize('studio.branch.noPoint', '请选择已有完整对话的 AI Studio 会话。'));
				return;
			}
			const review = choice.id === 'compare';
			const point = await this.quickInput.pick(turns.reverse().map(turn => ({
				id: turn.id, turn: turn.turn, label: review ? localize('studio.branch.start', '第 {0} 轮开始时', turn.turn) : localize('studio.branch.point', '第 {0} 轮后', turn.turn),
				description: escapeIcons(turn.question.replace(/\s+/g, ' ').slice(0, 100))
			})), {
				title: review ? localize('studio.branch.review', '核对起始条件 · 只读') : localize('studio.branch.pick', '选择分叉点 · 共用目录'),
				placeHolder: review ? localize('studio.branch.reviewScope', '仅核对当前本地 Git 仓库的已跟踪文件') : directory, matchOnDescription: true,
			}, token);
			if (!point || lifetime.isDisposed || directory !== this.directory().full) { return; }
			const present = (await this.chatService.getLocalSessionHistory()).some(entry => entry.sessionResource.toString() === key);
			if (lifetime.isDisposed || !present || this.chatService.getSession(available.sessionResource) !== ref.object) { return; }
			if (review) {
				const dismissed = await this.instantiation.invokeFunction(showStartReview, ref.object, point, lifetime);
				// Resizing can recreate every row while the modal owns focus.
				if (dismissed && !this._store.isDisposed) { this.sessionMenus.get(key)?.focus({ preventScroll: true }); }
				return;
			}
			await this.instantiation.invokeFunction(openStudioBranch, ref.object, point.id);
		} finally { this._store.delete(lifetime); }
	}
}

const title = localize2('studio.sessionNavigation', "会话");
const container = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry).registerViewContainer({
	id: studioSessionsContainerId, title, icon: Codicon.commentDiscussion, order: 0,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [studioSessionsContainerId, { mergeViewWithContainerWhenSingleView: true }]),
}, ViewContainerLocation.Sidebar);
Registry.as<IViewsRegistry>(Extensions.ViewsRegistry).registerViews([{
	id: 'aiStudio.sessions', name: title, ctorDescriptor: new SyncDescriptor(StudioSessionsView),
	canToggleVisibility: false, canMoveView: true,
}], container);
