/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Event } from '../../../../base/common/event.js';
import { Disposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { AIModelConnectionState } from '../../../../platform/ai/browser/aiModelService.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import type { IEditorService } from '../../../services/editor/common/editorService.js';

const $ = dom.$;

/** Surround the existing composer. State changes must never replace the editor or its attachments. */
export class StudioWelcome extends Disposable {
	private readonly header = $('section.studio-welcome');
	private readonly title = $('h1');
	private readonly actions = $('.studio-welcome-actions');
	private readonly setup = $<HTMLButtonElement>('button.studio-setup', { type: 'button' });
	private readonly demo = $<HTMLButtonElement>('button.studio-example', { type: 'button', 'aria-haspopup': 'dialog' });
	private dialog: HTMLDialogElement | undefined;
	private readonly returnFocus = this._register(new MutableDisposable());
	private command = '';

	constructor(container: HTMLElement, private readonly commands: ICommandService, private readonly editors: IEditorService) {
		super();
		container.prepend(this.header);
		dom.append(this.header, $('span.studio-mark', { 'aria-hidden': 'true' }), this.title);
		dom.append(container, this.actions);
		dom.append(this.actions, this.setup, this.demo);
		dom.append(this.demo, renderIcon(Codicon.book), $('span', undefined, localize('studio.example', "看离线案例")), renderIcon(Codicon.chevronRight));
		// Keep workbench keybindings (notably Enter to send) out of native controls.
		this._register(dom.addDisposableListener(this.actions, 'keydown', (event: KeyboardEvent) => {
			if (event.key === 'Enter' || event.key === ' ') { event.stopPropagation(); }
		}));
		this._register(dom.addDisposableListener(this.setup, 'click', () => {
			void commands.executeCommand(this.command).catch(onUnexpectedError);
		}));
		this._register(dom.addDisposableListener(this.demo, 'click', () => {
			this.dialog ??= this.createExample();
			// Native close restores focus synchronously. A later close handler could
			// otherwise steal it back from the next keyboard action.
			this.demo.focus({ preventScroll: true });
			this.dialog.showModal();
			this.dialog.scrollTop = 0;
		}));
		this._register(toDisposable(() => {
			this.dialog?.close();
			this.dialog?.remove();
			this.header.remove();
			this.actions.remove();
		}));
	}

	update(project: string | undefined, state: AIModelConnectionState, emptyWorkspace: boolean): void {
		const question = (name: string) => emptyWorkspace
			? localize('studio.emptyWorkspaceWelcome', "为「{0}」添加第一个项目", name)
			: localize('studio.projectWelcome', "想在「{0}」里做什么？", name);
		const name = Array.from(project ?? '');
		const shortName = name.length > 24 ? name.slice(0, 14).join('') + '…' + name.slice(-8).join('') : project;
		const prompt = shortName ? question(shortName) : localize('studio.openWelcome', "想从哪个项目开始？");
		dom.reset(this.title, $('span.studio-welcome-prompt', undefined, prompt), $('span.studio-welcome-compact', undefined, shortName || prompt));
		this.title.title = project ? question(project) : prompt;
		this.title.setAttribute('aria-label', this.title.title);
		// Opening a folder would leave the saved workspace. Add the first
		// root in place, keeping the same chat editor and draft.
		this.command = emptyWorkspace ? 'workbench.action.addRootFolder' : project ? 'chat.modelConfiguration.open' : 'workbench.action.files.openFolder';
		this.setup.hidden = !!project && !emptyWorkspace && state === 'configured';
		const failed = !!project && !emptyWorkspace && (state === 'failed' || state === 'unavailable');
		const label = emptyWorkspace ? localize('studio.addFirstProject', "添加项目文件夹")
			: !project ? localize('studio.openProject', "打开项目")
			: state === 'unavailable' ? localize('studio.extensionModelUnavailable', '扩展模型不可用') : failed ? localize('studio.checkConnection', "检查连接") : localize('studio.connect', "连接模型");
		dom.reset(this.setup, renderIcon(emptyWorkspace ? Codicon.newFolder : !project ? Codicon.folderOpened : failed ? Codicon.warning : Codicon.plug), $('span', undefined, label));
	}

	setVisible(visible: boolean): void {
		this.header.hidden = this.actions.hidden = !visible;
		if (!visible) { this.dialog?.close(); }
	}

	// The follow-up opens a local editor. No conversation, model, tool or project is needed.
	private createExample(): HTMLDialogElement {
		const title = localize('studio.exampleTitle', "修正分页上限");
		const dialog = dom.append(this.header, $<HTMLDialogElement>('dialog.studio-example-dialog', { 'aria-label': title }));
		const heading = dom.append(dialog, $('.studio-example-heading'));
		dom.append(heading, $('span', undefined, localize('studio.exampleSource', "离线案例 · 内置合成数据 · 只读")));
		const close = dom.append(heading, $('button', { type: 'button', 'aria-label': localize('studio.closeExample', "关闭案例") }));
		dom.append(close, renderIcon(Codicon.close));
		this._register(dom.addDisposableListener(close, 'click', () => dialog.close()));
		this._register(dom.addDisposableListener(dialog, 'keydown', (event: KeyboardEvent) => {
			if (event.key === 'Enter' || event.key === ' ') { event.stopPropagation(); }
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				dialog.close();
			}
		}));
		dom.append(dialog, $('h2', undefined, title));
		dom.append(dialog, $('p', undefined, localize('studio.exampleTask', "每页最多 100 条。默认请求 20 条，传入 150 时应该返回多少？")));
		const input = dom.append(dialog, $('.studio-example-source'));
		dom.append(input, renderIcon(Codicon.fileCode), $('span', undefined, localize('studio.exampleFile', "示例项目 / paging.ts")));
		const code = dom.append(dialog, $('pre'));
		const result = dom.append(dialog, $('p', { 'aria-live': 'polite' }));
		const actions = dom.append(dialog, $('.studio-example-actions'));
		const toggle = dom.append(actions, $('button.studio-example-toggle', { type: 'button' }));
		const compare = dom.append(actions, $('button.studio-example-compare', { type: 'button' },
			localize('studio.exampleCompare', "下一例 · 对比分页边界"), renderIcon(Codicon.arrowRight)));
		this._register(dom.addDisposableListener(compare, 'click', () => {
			dialog.close();
			void this.openComparison().catch(onUnexpectedError);
		}));
		let selectionIncluded = false;
		const showSelection = (included: boolean) => {
			selectionIncluded = included;
			code.textContent = included
				? '  const DEFAULT_SIZE = 20;\n- return size ?? DEFAULT_SIZE;\n+ return Math.min(size ?? DEFAULT_SIZE, 100);'
				: '  const DEFAULT_SIZE = 20;';
			result.textContent = included
				? localize('studio.exampleCorrection', "补上第 2 行后，示例方案限制了实际返回值。输入 150 得到 100，未传值时仍返回 20。")
				: localize('studio.exampleGap', "只看到默认值，遗漏了返回逻辑。即使把默认值改成 100，传入 150 仍会返回 150。");
			toggle.textContent = included ? localize('studio.exampleReset', "查看原始输入") : localize('studio.exampleInclude', "补上选区，比较结果");
		};
		showSelection(false);
		this._register(dom.addDisposableListener(toggle, 'click', () => showSelection(!selectionIncluded)));
		this._register(dom.addDisposableListener(dialog, 'close', () => showSelection(false)));
		return dialog;
	}

	private async openComparison(): Promise<void> {
		const source = this.editors.activeEditor;
		await this.commands.executeCommand('aiStudio.comparison.example');
		const comparison = this.editors.activeEditor;
		if (!source || !comparison || this._store.isDisposed || source === comparison) { return; }
		this.returnFocus.value = Event.once(Event.filter(this.editors.onDidCloseEditor, e => e.editor === comparison))(() => {
			this.returnFocus.value = dom.scheduleAtNextAnimationFrame(dom.getWindow(this.demo), () => {
				if (source === this.editors.activeEditor && this.demo.isConnected && !this.actions.hidden) { this.demo.focus(); }
			});
		});
	}
}
