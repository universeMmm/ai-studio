/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, EventType, findParentWithClass, getWindow, isActiveElement, isAncestorOfActiveElement } from '../../../../base/browser/dom.js';
import { cancelOnDispose } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { DisposableStore, IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { autorunSelfDisposable } from '../../../../base/common/observable.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import { MenuId } from '../../../../platform/actions/common/actions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IProgressService } from '../../../../platform/progress/common/progress.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { ViewPane, ViewPaneShowActions } from '../../../browser/parts/views/viewPane.js';
import { IViewletViewOptions } from '../../../browser/parts/views/viewsViewlet.js';
import { Memento } from '../../../common/memento.js';
import { IViewBadge, IViewDescriptorService } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { ExtensionKeyedWebviewOriginStore, IOverlayWebview, IWebviewService, WebviewContentPurpose } from '../../webview/browser/webview.js';
import { WebviewWindowDragMonitor } from '../../webview/browser/webviewWindowDragMonitor.js';
import { IWebviewViewService, WebviewView } from './webviewViewService.js';
import { IActivityService, NumberBadge } from '../../../services/activity/common/activity.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import './media/webviewView.css';

const storageKeys = {
	webviewState: 'webviewState',
} as const;

interface WebviewViewState {
	[storageKeys.webviewState]?: string | undefined;
}

export class WebviewViewPane extends ViewPane {

	private static _originStore?: ExtensionKeyedWebviewOriginStore;

	private static getOriginStore(storageService: IStorageService): ExtensionKeyedWebviewOriginStore {
		this._originStore ??= new ExtensionKeyedWebviewOriginStore('webviewViews.origins', storageService);
		return this._originStore;
	}

	private readonly _webview = this._register(new MutableDisposable<IOverlayWebview>());
	private readonly _webviewDisposables = this._register(new DisposableStore());
	private readonly _loadFailure = this._register(new MutableDisposable<{ button: HTMLButtonElement; label: HTMLElement; dispose(): void }>());

	private _container?: HTMLElement;
	private _rootContainer?: HTMLElement;

	private readonly defaultTitle: string;
	private setTitle: string | undefined;

	private badge: IViewBadge | undefined;
	private readonly activity = this._register(new MutableDisposable<IDisposable>());

	private readonly memento: Memento<WebviewViewState>;
	private readonly viewState: WebviewViewState;
	private readonly extensionId?: ExtensionIdentifier;

	constructor(
		options: IViewletViewOptions,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IOpenerService openerService: IOpenerService,
		@IHoverService hoverService: IHoverService,
		@IThemeService themeService: IThemeService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IActivityService private readonly activityService: IActivityService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@IProgressService private readonly progressService: IProgressService,
		@IStorageService private readonly storageService: IStorageService,
		@IViewsService private readonly viewService: IViewsService,
		@IWebviewService private readonly webviewService: IWebviewService,
		@IWebviewViewService private readonly webviewViewService: IWebviewViewService,
		@ILogService private readonly logService: ILogService,
	) {
		super({ ...options, titleMenuId: MenuId.ViewTitle, showActions: ViewPaneShowActions.WhenExpanded }, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this.extensionId = options.fromExtensionId;
		this.defaultTitle = this.title;

		this.memento = new Memento(`webviewView.${this.id}`, storageService);
		this.viewState = this.memento.getMemento(StorageScope.WORKSPACE, StorageTarget.MACHINE);

		this._register(this.onDidChangeBodyVisibility(() => this.updateTreeVisibility()));

		this._register(this.webviewViewService.onNewResolverRegistered(e => {
			if (e.viewType === this.id) {
				// Potentially re-activate if we have a new resolver
				this.updateTreeVisibility();
			}
		}));

		this.updateTreeVisibility();
	}

	private readonly _onDidChangeVisibility = this._register(new Emitter<boolean>());
	readonly onDidChangeVisibility = this._onDidChangeVisibility.event;

	private readonly _onDispose = this._register(new Emitter<void>());
	readonly onDispose = this._onDispose.event;

	override dispose() {
		this._onDispose.fire();

		super.dispose();
	}

	override focus(): void {
		super.focus();
		if (this._loadFailure.value) {
			this._loadFailure.value.button.focus();
		} else {
			this._webview.value?.focus();
		}
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		this._container = container;
		this._rootContainer = undefined;

		this.layoutWebview();
	}

	public override saveState() {
		if (this._webview.value) {
			this.viewState[storageKeys.webviewState] = this._webview.value.state;
		}

		this.memento.saveMemento();
		super.saveState();
	}

	private updateTreeVisibility(retry = false) {
		if (this.isBodyVisible()) {
			if (!this._loadFailure.value || retry) { this.activate(); }
			const webview = this._webview.value;
			if (webview) {
				webview.claim(this, getWindow(this.element), undefined);
				// The extension may need a mounted iframe to finish resolving.
				// Keep partial content out of the tab order until it succeeds.
				if (this._loadFailure.value) {
					webview.container.inert = true;
					webview.container.classList.add('webview-view-retrying');
				}
			}
		} else {
			this._webview.value?.release(this);
		}
	}

	private activate() {
		if (this._webview.value) {
			return;
		}

		const origin = this.extensionId ? WebviewViewPane.getOriginStore(this.storageService).getOrigin(this.id, this.extensionId) : undefined;
		const webview = this.webviewService.createWebviewOverlay({
			origin,
			providedViewType: this.id,
			title: this.title,
			options: { purpose: WebviewContentPurpose.WebviewView },
			contentOptions: {},
			extension: this.extensionId ? { id: this.extensionId } : undefined
		});
		webview.state = this.viewState[storageKeys.webviewState];
		this._webview.value = webview;

		this.layoutWebview();

		this._webviewDisposables.add(toDisposable(() => {
			this._webview.value?.release(this);
		}));

		this._webviewDisposables.add(webview.onDidUpdateState(() => {
			this.viewState[storageKeys.webviewState] = webview.state;
		}));

		// Re-dispatch all drag events back to the drop target to support view drag drop
		for (const event of [EventType.DRAG, EventType.DRAG_END, EventType.DRAG_ENTER, EventType.DRAG_LEAVE, EventType.DRAG_START]) {
			this._webviewDisposables.add(addDisposableListener(this._webview.value.container, event, e => {
				e.preventDefault();
				e.stopImmediatePropagation();
				this.dropTargetElement.dispatchEvent(new DragEvent(e.type, e));
			}));
		}

		this._webviewDisposables.add(new WebviewWindowDragMonitor(getWindow(this.element), () => this._webview.value));

		const token = cancelOnDispose(this._webviewDisposables);

		const resolve = async () => {
			await this.extensionService.activateByEvent(`onView:${this.id}`);
			if (token.isCancellationRequested) { return; }

			const self = this;
			const webviewView: WebviewView = {
				webview,
				onDidChangeVisibility: this.onDidChangeBodyVisibility,
				// Each attempt has its own extension-host handle and listeners.
				onDispose: webview.onDidDispose,

				get title(): string | undefined { return self.setTitle; },
				set title(value: string | undefined) { self.updateTitle(value); },

				get description(): string | undefined { return self.titleDescription; },
				set description(value: string | undefined) { self.updateTitleDescription(value); },

				get badge(): IViewBadge | undefined { return self.badge; },
				set badge(badge: IViewBadge | undefined) { self.updateBadge(badge); },

				dispose: () => this.releaseWebview(webview),

				show: (preserveFocus) => {
					this.viewService.openView(this.id, !preserveFocus);
				}
			};

			await this.webviewViewService.resolve(this.id, webviewView, token);
			const failure = this._loadFailure.value;
			if (!failure || this._webview.value !== webview) { return; }
			const restore = this.isBodyVisible() && isActiveElement(failure.button);
			webview.container.inert = false;
			webview.container.classList.remove('webview-view-retrying');
			this._loadFailure.clear();
			if (restore) { this.restoreWebviewFocus(webview); }
		};
		const failed = (error: unknown) => {
			if (this._webview.value !== webview) { return; }
			this.logService.error(`Error loading extension webview ${this.id}`, error);
			const restore = isAncestorOfActiveElement(webview.container) || isAncestorOfActiveElement(this.element);
			this.releaseWebview(webview);
			this.showLoadFailure(restore);
		};
		// Handle provider failures before progress observers attach their own
		// completion handlers. They should only see that loading has finished.
		this.progressService.withProgress({ location: this.id, delay: 500 }, () => resolve().catch(failed)).catch(failed);
	}

	private restoreWebviewFocus(webview: IOverlayWebview): void {
		if (webview.intrinsicContentSize.get()) {
			webview.focus();
			return;
		}
		// A provider can resolve before the iframe has loaded. Keep a local
		// focus target until the first layout, unless the user moves on.
		const anchor = webview.container;
		anchor.tabIndex = -1;
		anchor.focus({ preventScroll: true });
		this._webviewDisposables.add(autorunSelfDisposable(reader => {
			if (!webview.intrinsicContentSize.read(reader)) { return; }
			reader.dispose();
			if (this._webview.value === webview && this.isBodyVisible() && isActiveElement(anchor)) {
				webview.focus();
			}
			anchor.removeAttribute('tabindex');
		}));
	}

	private releaseWebview(webview: IOverlayWebview): void {
		if (this._webview.value !== webview) { return; }
		// Detach the old reference before notifying its owner. Disposal from
		// the main-thread registry can otherwise re-enter this method.
		this._webviewDisposables.clear();
		this._webview.clearAndLeak()?.dispose();
	}

	private showLoadFailure(restore: boolean): void {
		if (!this._container) { return; }
		const message = localize('webviewView.failed', '无法加载“{0}”', this.defaultTitle);
		const failure = this._loadFailure.value;
		if (failure) {
			failure.label.textContent = message;
			failure.button.removeAttribute('aria-disabled');
			return;
		}
		const label = $('span', { id: generateUuid(), role: 'alert', 'aria-atomic': 'true' }, message);
		const button = $<HTMLButtonElement>('button', { type: 'button', 'aria-describedby': label.id }, localize('webviewView.retry', '重新加载'));
		const panel = $('.webview-view-load-failure', undefined, $('span.codicon.codicon-warning', { 'aria-hidden': 'true' }), label, button);
		const click = addDisposableListener(button, 'click', () => {
			if (!this.isBodyVisible() || this._webview.value) { return; }
			button.setAttribute('aria-disabled', 'true');
			label.textContent = localize('webviewView.loading', '正在加载“{0}”…', this.defaultTitle);
			this.updateTreeVisibility(true);
		});
		this._loadFailure.value = { button, label, dispose: () => { click.dispose(); panel.remove(); } };
		this._container.appendChild(panel);
		if (restore && this.isBodyVisible()) { button.focus(); }
	}

	protected override updateTitle(value: string | undefined) {
		this.setTitle = value;
		super.updateTitle(typeof value === 'string' ? value : this.defaultTitle);
	}

	protected updateBadge(badge: IViewBadge | undefined) {

		if (this.badge?.value === badge?.value &&
			this.badge?.tooltip === badge?.tooltip) {
			return;
		}

		this.badge = badge;
		if (badge) {
			const activity = {
				badge: new NumberBadge(badge.value, () => badge.tooltip),
				priority: 150
			};
			this.activity.value = this.activityService.showViewActivity(this.id, activity);
		}
	}

	private layoutWebview() {
		const webviewEntry = this._webview.value;
		if (!this._container || !webviewEntry) {
			return;
		}

		if (!this._rootContainer || !this._rootContainer.isConnected) {
			this._rootContainer = this.findRootContainer(this._container);
		}

		webviewEntry.setAnchorElement(this._container, this._rootContainer);
	}

	private findRootContainer(container: HTMLElement): HTMLElement | undefined {
		return findParentWithClass(container, 'monaco-scrollable-element') ?? undefined;
	}
}
