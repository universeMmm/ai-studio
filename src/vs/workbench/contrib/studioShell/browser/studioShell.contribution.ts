/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — desktop workspace defaults.
 *--------------------------------------------------------------------------------------------*/

import './media/studioShell.css';
import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableMap, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { Extensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorGroupsService, IEditorPart } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IWorkbenchThemeService } from '../../../services/themes/common/workbenchThemeService.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { isDark } from '../../../../platform/theme/common/theme.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { isStudioAdvancedMode, STUDIO_ADVANCED_MODE_CONFIG, STUDIO_SINGLE_PANE_WIDTH } from '../../../common/studioMode.js';
import { ViewContainerLocation } from '../../../common/views.js';
import { IPaneCompositePartService } from '../../../services/panecomposite/browser/panecomposite.js';
import { studioSessionsContainerId } from '../../aiChat/browser/studioSessions.js';

const advancedLayoutStorageKey = 'studio.advancedLayout.v1';
const navigationWidthKey = 'studio.layout.navigationWidth';
const compactInspectorKey = 'studio.layout.automaticInspector';
const defaultNavigationWidth = 340;
// The 52px rail, row padding, brand and search control must fit together.
const readableNavigationWidth = 224;
const basicModeOverrides: ReadonlyArray<readonly [string, unknown]> = [
	['workbench.activityBar.location', 'hidden'],
	['workbench.statusBar.visible', false],
	['window.commandCenter', false],
	['workbench.layoutControl.enabled', false],
];

interface StudioAdvancedLayout {
	sidebarVisible: boolean;
	sidebarId?: string;
	sidebarWidth?: number;
	panelVisible: boolean;
	panelId?: string;
	panelMaximized: boolean;
}

Registry.as<IConfigurationRegistry>(Extensions.Configuration).registerDefaultConfigurations([{
	overrides: {
		'workbench.startupEditor': 'agentWorkspace',
		'workbench.colorTheme': 'Studio Light',
		'workbench.preferredDarkColorTheme': 'Studio Dark',
		'workbench.preferredLightColorTheme': 'Studio Light',
		'workbench.activityBar.location': 'default',
		'workbench.secondarySideBar.defaultVisibility': 'hidden',
		'workbench.layoutControl.enabled': false,
		'workbench.welcomePage.walkthroughs.openOnInstall': false,
		'workbench.welcomePage.experimentalOnboarding': false,
		'editor.minimap.enabled': false,
	}
}]);

class StudioWorkspace extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.studioWorkspace';
	private readonly containerDisposables = this._register(new DisposableMap<HTMLElement, DisposableStore>());
	private readonly editorOptions = this._register(new DisposableMap<IEditorPart, DisposableStore>());
	private readonly previousMemoryValues = new Map<string, unknown>();
	private appliedAdvancedMode: boolean | undefined;
	private modeChanges: Promise<void> = Promise.resolve();
	private themeChange: Promise<void> | undefined;
	private responsiveSidebarNarrow: boolean | undefined;
	private responsiveSidebarAutoHidden = false;
	private wideSidebarWidth: number | undefined;
	private wideAuxiliaryWidth: number | undefined;
	private restoreInspectorWidth = false;
	private responsiveSidebarUpdating = false;
	private responsiveSidebarScheduled = false;
	private compactInspector = false;
	private lastSidePane = Parts.AUXILIARYBAR_PART;

	constructor(
		@IEditorGroupsService private readonly groups: IEditorGroupsService,
		@IEditorService editors: IEditorService,
		@ICommandService commands: ICommandService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@IWorkbenchThemeService private readonly themes: IWorkbenchThemeService,
		@IStorageService private readonly storage: IStorageService,
		@IPaneCompositePartService private readonly panes: IPaneCompositePartService,
	) {
		super();
		this._register(CommandsRegistry.registerCommand('aiStudio.home', async () => {
			await this.panes.openPaneComposite(studioSessionsContainerId, ViewContainerLocation.Sidebar, false);
			await commands.executeCommand('ai.chat.open');
		}));
		this._register(CommandsRegistry.registerCommand('aiStudio.theme.toggle', () => this.toggleTheme()));
		for (const container of layout.containers) {
			this.installTitlebarActions(container, layout, commands);
		}
		this._register(layout.onDidAddContainer(({ container, disposables }) => {
			this.installTitlebarActions(container, layout, commands);
			disposables.add(toDisposable(() => this.containerDisposables.deleteAndDispose(container)));
		}));
		this._register(dom.onWillUnregisterWindow(window => {
			// Also cover auxiliary windows restored before this contribution started.
			for (const container of this.containerDisposables.keys()) {
				if (container.ownerDocument.defaultView === window) {
					this.containerDisposables.deleteAndDispose(container);
				}
			}
		}));
		this._register(groups.onDidCreateAuxiliaryEditorPart(part => {
			if (!isStudioAdvancedMode(configuration)) { this.simplifyEditorActions(part); }
		}));
		this._register(layout.onDidLayoutMainContainer(() => this.scheduleResponsiveSidebar()));
		this._register(panes.onDidPaneCompositeOpen(event => {
			if (event.viewContainerLocation === ViewContainerLocation.AuxiliaryBar) { this.scheduleResponsiveSidebar(); }
		}));
		this._register(dom.addDisposableListener(layout.mainContainer, 'focusin', (event: FocusEvent) => {
			if (this.appliedAdvancedMode !== false || this.responsiveSidebarUpdating || this.layout.mainContainerDimension.width >= STUDIO_SINGLE_PANE_WIDTH) { return; }
			// A session selection, F6 or a direct editor command should bring the
			// conversation back without destroying or recreating the editor.
			const editor = dom.isHTMLElement(event.target) && event.target.closest('.part.editor:not(.modal-editor-part)');
			if (editor && layout.isVisible(Parts.SIDEBAR_PART)) {
				// Closing a view temporarily focuses the editor before its opener.
				queueMicrotask(() => {
					if (!this._store.isDisposed && dom.isAncestorOfActiveElement(editor) && layout.isVisible(Parts.SIDEBAR_PART)) {
						layout.setPartHidden(true, Parts.SIDEBAR_PART);
					}
				});
			}
		}));
		this._register(this.storage.onWillSaveState(() => {
			// Maximization is persisted by the grid. Remember whether Studio
			// requested it so a restart on a larger display can undo only our own.
			this.storage.store(compactInspectorKey, this.compactInspector && layout.isAuxiliaryBarMaximized(), StorageScope.WORKSPACE, StorageTarget.MACHINE);
			// The workbench grid may save the compressed width on a narrow exit.
			if (this.wideSidebarWidth) {
				this.storage.store(navigationWidthKey, this.wideSidebarWidth, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			}
		}));
		this._register(layout.onDidChangePartVisibility(event => {
			if (event.partId === Parts.AUXILIARYBAR_PART && !event.visible) { this.compactInspector = false; }
			if (event.visible && !this.responsiveSidebarUpdating && (event.partId === Parts.SIDEBAR_PART || event.partId === Parts.AUXILIARYBAR_PART)) {
				this.lastSidePane = event.partId;
			}
			if (event.partId === Parts.SIDEBAR_PART && !this.responsiveSidebarUpdating) {
				// A later explicit visibility change belongs to the user.
				this.responsiveSidebarAutoHidden = false;
			}
		}));
		this.modeChanges = Promise.all([groups.whenRestored, layout.whenRestored]).then(() => this.updateMode());
		this._register(configuration.onDidChangeConfiguration(event => {
			// A profile refresh (including opening a second workspace) can
			// reconstruct configuration and discard window-local memory values.
			const lostOverrides = event.source !== ConfigurationTarget.MEMORY && this.appliedAdvancedMode === false
				&& basicModeOverrides.some(([key, value]) => configuration.inspect(key).memoryValue !== value);
			if (lostOverrides || event.affectsConfiguration(STUDIO_ADVANCED_MODE_CONFIG)) {
				this.modeChanges = this.modeChanges.catch(onUnexpectedError).then(() => this.updateMode());
				void this.modeChanges.catch(onUnexpectedError);
			}
		}));
		void this.modeChanges.then(async () => {
			if (configuration.getValue('workbench.startupEditor') === 'agentWorkspace' && !editors.count) {
				await commands.executeCommand('ai.chat.open');
			}
		}).catch(onUnexpectedError);
	}

	private async applyBasicOverrides(): Promise<void> {
		for (const [key, value] of basicModeOverrides) {
			if (this._store.isDisposed || isStudioAdvancedMode(this.configuration)) { return; }
			const current = this.configuration.inspect(key).memoryValue;
			if (!this.previousMemoryValues.has(key)) { this.previousMemoryValues.set(key, current); }
			if (current !== value) { await this.configuration.updateValue(key, value, ConfigurationTarget.MEMORY); }
		}
	}

	private async updateMode(): Promise<void> {
		if (this._store.isDisposed) { return; }
		const advanced = isStudioAdvancedMode(this.configuration);
		if (advanced === this.appliedAdvancedMode) {
			// Preserve the user's active pane, panel state and splitter position.
			if (!advanced) { await this.applyBasicOverrides(); }
			return;
		}
		if (this.appliedAdvancedMode === undefined && this.storage.getBoolean(compactInspectorKey, StorageScope.WORKSPACE, false)) {
			this.layout.setAuxiliaryBarMaximized(false);
			this.storage.remove(compactInspectorKey, StorageScope.WORKSPACE);
		}
		this.responsiveSidebarNarrow = undefined;
		this.responsiveSidebarAutoHidden = false;
		this.wideSidebarWidth = undefined;
		this.wideAuxiliaryWidth = undefined;
		this.restoreInspectorWidth = false;
		for (const container of this.layout.containers) {
			container.classList.toggle('studio-basic', !advanced);
			container.classList.toggle('studio-advanced', advanced);
		}
		if (advanced) {
			if (this.compactInspector) {
				this.compactInspector = false;
				this.layout.setAuxiliaryBarMaximized(false);
			}
			for (const [key, value] of this.previousMemoryValues) {
				await this.configuration.updateValue(key, value, ConfigurationTarget.MEMORY);
			}
			this.previousMemoryValues.clear();
			this.editorOptions.clearAndDisposeAll();
			await this.restoreAdvancedLayout();
		} else {
			// Keep this snapshot across a restart in basic mode. It describes the user's
			// advanced layout, not the temporary layout that basic mode is about to show.
			if (!this.storage.get(advancedLayoutStorageKey, StorageScope.WORKSPACE)) {
				const snapshot: StudioAdvancedLayout = {
					sidebarVisible: this.layout.isVisible(Parts.SIDEBAR_PART),
					sidebarId: this.panes.getActivePaneComposite(ViewContainerLocation.Sidebar)?.getId() ?? this.panes.getLastActivePaneCompositeId(ViewContainerLocation.Sidebar),
					sidebarWidth: this.layout.isVisible(Parts.SIDEBAR_PART) ? this.layout.getSize(Parts.SIDEBAR_PART).width : undefined,
					panelVisible: this.layout.isVisible(Parts.PANEL_PART),
					panelId: this.panes.getActivePaneComposite(ViewContainerLocation.Panel)?.getId() ?? this.panes.getLastActivePaneCompositeId(ViewContainerLocation.Panel),
					panelMaximized: this.layout.isPanelMaximized(),
				};
				this.storage.store(advancedLayoutStorageKey, snapshot, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			}
			await this.applyBasicOverrides();
			for (const part of this.groups.parts) { this.simplifyEditorActions(part); }
			// Hiding a panel preserves terminal processes, output, and editor inputs.
			this.layout.setPartHidden(true, Parts.PANEL_PART);
			await this.panes.openPaneComposite(studioSessionsContainerId, ViewContainerLocation.Sidebar, false);
		}
		this.appliedAdvancedMode = advanced;
		this.scheduleResponsiveSidebar();
	}

	private scheduleResponsiveSidebar(): void {
		if (this._store.isDisposed || this.responsiveSidebarUpdating || this.responsiveSidebarScheduled) { return; }
		this.responsiveSidebarScheduled = true;
		queueMicrotask(() => {
			this.responsiveSidebarScheduled = false;
			if (this._store.isDisposed || this.appliedAdvancedMode !== false || isStudioAdvancedMode(this.configuration)) { return; }
			this.updateResponsiveSidebar();
		});
	}

	private updateResponsiveSidebar(): void {
		const width = this.layout.mainContainerDimension.width;
		if (width <= 0) { return; }
		this.responsiveSidebarUpdating = true;
		try {
			const auxiliary = this.panes.getActivePaneComposite(ViewContainerLocation.AuxiliaryBar);
			const inspecting = auxiliary?.getId() === 'workbench.view.aiStudio.inspector';
			if (inspecting && width < STUDIO_SINGLE_PANE_WIDTH) { this.restoreInspectorWidth = true; }
			if ((width >= STUDIO_SINGLE_PANE_WIDTH || !inspecting) && this.compactInspector) {
				this.compactInspector = false;
				this.layout.setAuxiliaryBarMaximized(false);
			}
			if (width < 760 && !this.responsiveSidebarNarrow) {
				// Collapse once on entry. Opening the sidebar manually while narrow is
				// allowed, and ordinary layout events must not close it again.
				this.responsiveSidebarNarrow = true;
				this.responsiveSidebarAutoHidden = this.layout.isVisible(Parts.SIDEBAR_PART);
				if (this.responsiveSidebarAutoHidden) { this.layout.setPartHidden(true, Parts.SIDEBAR_PART); }
			} else if (width >= 900) {
				const enteringWide = this.responsiveSidebarNarrow !== false;
				const restoreSidebar = this.responsiveSidebarAutoHidden;
				this.responsiveSidebarNarrow = false;
				this.responsiveSidebarAutoHidden = false;
				if (restoreSidebar) {
					this.layout.setPartHidden(false, Parts.SIDEBAR_PART);
				}
				const size = this.layout.getSize(Parts.SIDEBAR_PART);
				if (!this.storage.getBoolean('studio.layout.v4', StorageScope.WORKSPACE, false)) {
					this.layout.setSize(Parts.SIDEBAR_PART, { ...size, width: defaultNavigationWidth });
					this.storage.store('studio.layout.v4', true, StorageScope.WORKSPACE, StorageTarget.MACHINE);
				} else if (enteringWide && this.layout.isVisible(Parts.SIDEBAR_PART)) {
					// Repair a compressed cold start once. Leave manual sash changes
					// alone during ordinary wide layouts, including inspector toggles.
					const saved = this.storage.getNumber(navigationWidthKey, StorageScope.WORKSPACE);
					const preferred = this.wideSidebarWidth ?? (saved && saved >= readableNavigationWidth && saved < width ? saved : undefined);
					const fallback = size.width < readableNavigationWidth ? defaultNavigationWidth : size.width;
					const target = restoreSidebar || size.width < readableNavigationWidth ? preferred ?? fallback : size.width;
					if (target !== size.width) { this.layout.setSize(Parts.SIDEBAR_PART, { ...size, width: target }); }
				}
				if (this.restoreInspectorWidth && inspecting && this.layout.isVisible(Parts.AUXILIARYBAR_PART)) {
					// Opening review for the first time at high zoom can leave the
					// grid at its 170px minimum. Prefer the last actual wide size.
					const current = this.layout.getSize(Parts.AUXILIARYBAR_PART);
					const preferred = this.wideAuxiliaryWidth ?? auxiliary.getOptimalWidth();
					this.restoreInspectorWidth = false;
					if (preferred && preferred !== current.width) {
						this.layout.setSize(Parts.AUXILIARYBAR_PART, { ...current, width: preferred });
					}
				} else if (restoreSidebar && this.wideAuxiliaryWidth && this.layout.isVisible(Parts.AUXILIARYBAR_PART)) {
					this.layout.setSize(Parts.AUXILIARYBAR_PART, { ...this.layout.getSize(Parts.AUXILIARYBAR_PART), width: this.wideAuxiliaryWidth });
				}
				this.syncTitlebarSidebarWidth();
			}

			// Activating another pane can itself undo maximization. Respect the
			// switch instead of immediately covering the user's new destination.
			if (this.compactInspector && !this.layout.isAuxiliaryBarMaximized()) {
				this.compactInspector = false;
				if (this.layout.isVisible(Parts.AUXILIARYBAR_PART)) { this.layout.setPartHidden(true, Parts.AUXILIARYBAR_PART); }
				if (this.layout.isVisible(Parts.SIDEBAR_PART)) { this.layout.focusPart(Parts.SIDEBAR_PART); }
			} else if (inspecting && width < STUDIO_SINGLE_PANE_WIDTH && this.layout.isVisible(Parts.AUXILIARYBAR_PART) && !this.layout.isAuxiliaryBarMaximized()) {
				this.compactInspector = this.layout.setAuxiliaryBarMaximized(true);
			}
			// Two 170px panes would leave less than a 300px composer.
			if (inspecting && width >= STUDIO_SINGLE_PANE_WIDTH && width < STUDIO_SINGLE_PANE_WIDTH + 170
				&& this.layout.isVisible(Parts.SIDEBAR_PART) && this.layout.isVisible(Parts.AUXILIARYBAR_PART)) {
				this.layout.setPartHidden(true, this.lastSidePane === Parts.SIDEBAR_PART ? Parts.AUXILIARYBAR_PART : Parts.SIDEBAR_PART);
			}
		} finally {
			this.responsiveSidebarUpdating = false;
		}
	}

	private simplifyEditorActions(part: IEditorPart): void {
		if (this.editorOptions.has(part)) { return; }
		const disposables = new DisposableStore();
		this.editorOptions.set(part, disposables);
		// The conversation list is the primary navigation in basic mode. Keep every
		// open editor (including unsaved files), but let the editor part itself remove
		// the tab strip so its content receives the correct full-height layout.
		disposables.add(part.enforcePartOptions({ editorActionsLocation: 'hidden', showTabs: 'none' }));
		disposables.add(part.onWillDispose(() => this.editorOptions.deleteAndDispose(part)));
	}

	private async restoreAdvancedLayout(): Promise<void> {
		const snapshot = this.storage.getObject<StudioAdvancedLayout>(advancedLayoutStorageKey, StorageScope.WORKSPACE);
		if (!snapshot) { return; }
		if (snapshot.sidebarVisible && snapshot.sidebarId) {
			await this.panes.openPaneComposite(snapshot.sidebarId, ViewContainerLocation.Sidebar, false);
		}
		this.layout.setPartHidden(!snapshot.sidebarVisible, Parts.SIDEBAR_PART);
		if (snapshot.sidebarVisible && typeof snapshot.sidebarWidth === 'number' && snapshot.sidebarWidth > 0) {
			this.layout.setSize(Parts.SIDEBAR_PART, { width: snapshot.sidebarWidth, height: this.layout.getSize(Parts.SIDEBAR_PART).height });
			this.syncTitlebarSidebarWidth();
		}
		if (snapshot.panelVisible && snapshot.panelId) {
			await this.panes.openPaneComposite(snapshot.panelId, ViewContainerLocation.Panel, false);
		}
		this.layout.setPartHidden(!snapshot.panelVisible, Parts.PANEL_PART);
		if (snapshot.panelVisible && snapshot.panelMaximized !== this.layout.isPanelMaximized()) {
			this.layout.toggleMaximizedPanel();
		}
		this.storage.remove(advancedLayoutStorageKey, StorageScope.WORKSPACE);
	}

	private syncTitlebarSidebarWidth(): void {
		if (this._store.isDisposed) { return; }
		const width = this.layout.isVisible(Parts.SIDEBAR_PART) ? this.layout.getSize(Parts.SIDEBAR_PART).width : 0;
		if (width && this.appliedAdvancedMode === false && this.responsiveSidebarNarrow === false && this.layout.mainContainerDimension.width >= 900) {
			if (width >= readableNavigationWidth) { this.wideSidebarWidth = width; }
			if (!this.restoreInspectorWidth && this.layout.isVisible(Parts.AUXILIARYBAR_PART) && !this.layout.isAuxiliaryBarMaximized()) {
				this.wideAuxiliaryWidth = this.layout.getSize(Parts.AUXILIARYBAR_PART).width;
			}
		}
		const value = `${width}px`;
		for (const container of this.containerDisposables.keys()) {
			if (container.style.getPropertyValue('--studio-sidebar-width') !== value) {
				container.style.setProperty('--studio-sidebar-width', value);
			}
		}
	}

	private installTitlebarActions(container: HTMLElement, layout: IWorkbenchLayoutService, commands: ICommandService): void {
		if (this.containerDisposables.has(container)) { return; }
		const disposables = new DisposableStore();
		this.containerDisposables.set(container, disposables);
		container.classList.add('studio-desktop');
		container.classList.toggle('studio-basic', !isStudioAdvancedMode(this.configuration));
		container.classList.toggle('studio-advanced', isStudioAdvancedMode(this.configuration));
		let sidebarWidthSyncQueued = false;
		const scheduleSidebarWidthSync = () => {
			if (sidebarWidthSyncQueued || disposables.isDisposed) { return; }
			sidebarWidthSyncQueued = true;
			queueMicrotask(() => {
				sidebarWidthSyncQueued = false;
				if (!disposables.isDisposed) { this.syncTitlebarSidebarWidth(); }
			});
		};
		this.syncTitlebarSidebarWidth();
		disposables.add(layout.onDidLayoutContainer(scheduleSidebarWidthSync));
		disposables.add(layout.onDidChangePartVisibility(scheduleSidebarWidthSync));
		// Sash drags do not emit window layout events. Keep both preferred widths
		// and the titlebar in sync without resizing either pane in the observer.
		for (const part of [Parts.SIDEBAR_PART, Parts.AUXILIARYBAR_PART]) {
			const pane = layout.getContainer(dom.getWindow(layout.mainContainer), part);
			if (pane) {
				const observer = disposables.add(new dom.DisposableResizeObserver('StudioWorkspace.sidebarWidth', scheduleSidebarWidthSync, dom.getWindow(pane)));
				disposables.add(observer.observe(pane));
			}
		}
		const group = dom.$('div.studio-theme-switch');
		// One stable action button: the icon shows the current theme and its name
		// describes the next action, so it deliberately has no toggle-button state.
		const button = dom.append(group, dom.$<HTMLButtonElement>('button.studio-theme-button', { type: 'button' }));
		let switching = false;
		const update = () => {
			const dark = isDark(this.themes.getColorTheme().type);
			container.classList.toggle('studio-dark', dark);
			container.classList.toggle('studio-light', !dark);
			button.dataset.theme = dark ? 'dark' : 'light';
			button.dataset.targetTheme = dark ? 'light' : 'dark';
			button.title = dark
				? localize('studio.switchToLight', "当前为深色模式，切换到浅色模式")
				: localize('studio.switchToDark', "当前为浅色模式，切换到深色模式");
			button.setAttribute('aria-label', button.title);
			dom.reset(button, renderIcon(dark ? Codicon.colorMode : Codicon.lightbulb));
		};
		disposables.add(dom.addDisposableListener(button, 'click', () => {
			if (switching) { return; }
			switching = true;
			// Keep keyboard focus on the same control during an asynchronous switch.
			button.setAttribute('aria-busy', 'true');
			void commands.executeCommand('aiStudio.theme.toggle').catch(onUnexpectedError).finally(() => {
				switching = false;
				button.removeAttribute('aria-busy');
			});
		}));
		const settings = dom.append(group, dom.$<HTMLButtonElement>('button.studio-settings-button', {
			type: 'button', title: localize('studio.settings', "设置"), 'aria-label': localize('studio.settings', "设置")
		}));
		dom.append(settings, renderIcon(Codicon.settingsGear), dom.$('span.studio-settings-label', undefined, localize('studio.settings', "设置")));
		disposables.add(dom.addDisposableListener(settings, 'click', () => commands.executeCommand('aiStudio.settings.open').catch(onUnexpectedError)));
		update();
		disposables.add(this.themes.onDidColorThemeChange(update));
		disposables.add(toDisposable(() => {
			group.remove();
			container.style.removeProperty('--studio-sidebar-width');
			container.classList.remove('studio-desktop', 'studio-dark', 'studio-light', 'studio-basic', 'studio-advanced');
		}));
		const attach = () => {
			// eslint-disable-next-line no-restricted-syntax -- Integrate with an existing widget whose DOM nodes are not exposed as handles.
			const titlebar = container.querySelector<HTMLElement>('.part.titlebar .titlebar-right');
			if (!titlebar) { return false; }
			titlebar.prepend(group);
			return true;
		};
		// Auxiliary containers are announced before their titlebar is created.
		// Their first layout runs after the editor and titlebar have been assembled.
		if (!attach()) {
			const pendingAttachment = disposables.add(new MutableDisposable());
			pendingAttachment.value = layout.onDidLayoutContainer(event => {
				if (event.container === container && attach()) {
					pendingAttachment.clear();
				}
			});
		}
	}

	private toggleTheme(): Promise<void> {
		if (!this.themeChange) {
			this.themeChange = this.selectTheme(!isDark(this.themes.getColorTheme().type)).finally(() => { this.themeChange = undefined; });
		}
		return this.themeChange;
	}

	private async selectTheme(dark: boolean): Promise<void> {
		const settingsId = dark ? 'Studio Dark' : 'Studio Light';
		const theme = (await this.themes.getColorThemes()).find(theme => theme.settingsId === settingsId);
		if (!theme) { throw new Error(`Theme is unavailable: ${settingsId}`); }
		// An explicit switch is a user preference, not a preview or an OS-mode override.
		if (this.configuration.getValue<boolean>('window.autoDetectColorScheme')) {
			await this.configuration.updateValue('window.autoDetectColorScheme', false, ConfigurationTarget.USER);
		}
		await this.themes.setColorTheme(theme.id, ConfigurationTarget.USER);
	}
}

registerWorkbenchContribution2(StudioWorkspace.ID, StudioWorkspace, WorkbenchPhase.AfterRestored);
