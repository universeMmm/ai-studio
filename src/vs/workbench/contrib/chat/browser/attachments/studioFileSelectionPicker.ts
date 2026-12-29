/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../../base/common/platform.js';
import { ICodeEditorService } from '../../../../../editor/browser/services/codeEditorService.js';
import { CodeEditorWidget } from '../../../../../editor/browser/widget/codeEditor/codeEditorWidget.js';
import type { IRange } from '../../../../../editor/common/core/range.js';
import type { ITextModel } from '../../../../../editor/common/model.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../../nls.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import type { IChatRequestFileEntry, IChatRequestVariableEntry } from '../../common/attachments/chatVariableEntries.js';
import { fileSelectionTarget, inspectFileSelection, resolveSelectionPath, reviseFileSelection } from '../../common/attachments/studioFileSelection.js';
import type { IChatWidget } from '../chat.js';
import '../widget/media/studioFileSelection.css';

export { canEditStudioFileSelection } from '../../common/attachments/studioFileSelection.js';

/** An independent draft owns its entries and focus. Never write its selections into the chat input. */
export interface SelectionDraft {
	readonly entries: readonly IChatRequestVariableEntry[];
	replace(entry: IChatRequestFileEntry): void;
}

export async function pickStudioFileSelection(accessor: ServicesAccessor, widget: IChatWidget, isCurrent: () => boolean, entry: IChatRequestVariableEntry, draft?: SelectionDraft): Promise<void> {
	const notifications = accessor.get(INotificationService);
	const target = fileSelectionTarget(entry);
	if (!target) {
		notifications.info(localize('studio.selection.readOnly', '此资料只读，无法更改选区。'));
		return;
	}
	const { uri, range } = target;
	const files = accessor.get(IFileService);
	const models = accessor.get(IModelService);
	const resolver = accessor.get(ITextModelService);
	const textFiles = accessor.get(ITextFileService);
	const editors = accessor.get(ICodeEditorService);
	const instantiation = accessor.get(IInstantiationService);
	const quickInput = accessor.get(IQuickInputService);
	const store = new DisposableStore();
	let cancelled = false;
	const entries = () => draft?.entries ?? widget.attachmentModel.attachments;
	const active = () => !cancelled && isCurrent() && entries().includes(entry);
	const stop = () => { cancelled = true; };
	store.add(widget.onDidHide(stop));
	store.add(widget.onDidChangeViewModel(stop));
	try {
		if (!active()) { return; }
		const canonical = await resolveSelectionPath(files, uri);
		if (!active()) { return; }
		if (!canonical) {
			notifications.warn(localize('studio.selection.protected', '文件不可用或受保护，原附件未更改。'));
			return;
		}
		// Use the exact attached URI, never the active editor or a matching basename.
		let model = models.getModel(uri);
		if (!model) {
			// Closed-file selections are resolved from a bounded prefix at send time.
			const stat = await files.stat(canonical);
			if (!active()) { return; }
			if (stat.size > 4 * 1024 * 1024) {
				notifications.info(localize('studio.selection.largeFile', '请先在编辑器中打开大文件，再调整选区。'));
				return;
			}
			const ref = store.add(await resolver.createModelReference(canonical));
			model = ref.object.textEditorModel;
		}
		if (!active() || model.isDisposed()) { return; }
		const dirty = textFiles.isDirty(model.uri);
		if (dirty && model.uri.toString() !== uri.toString()) {
			notifications.warn(localize('studio.selection.alias', '源文件有未保存的更改。请直接添加编辑器中的文件。'));
			return;
		}
		const version = model.getVersionId();
		const openSelection = editors.listCodeEditors().find(editor => editor.getModel() === model && !editor.getSelection()?.isEmpty())?.getSelection();
		const pickerStore = store.add(new DisposableStore());
		const selected = await chooseFileRange(pickerStore, quickInput, instantiation, model, uri.fsPath, dirty, range, openSelection, widget, active);
		pickerStore.dispose();
		if (!selected || !active()) { return; }
		const currentPath = await resolveSelectionPath(files, uri);
		if (!active()) { return; }
		const replacement = currentPath?.toString() === canonical.toString() && selected !== 'changed'
			? reviseFileSelection(entry, entries(), canonical, model, version, selected) : undefined;
		if (!replacement) {
			notifications.warn(localize('studio.selection.changed', '文件已变化，原附件未更改。请重新选择。'));
			return;
		}
		if (replacement === 'duplicate') {
			notifications.info(localize('studio.selection.duplicate', '本轮已经包含这个选区，原附件未更改。'));
			return;
		}
		if (draft) {
			draft.replace(replacement);
		} else {
			widget.attachmentModel.updateContext([entry.id], [replacement]);
			widget.focusInput();
		}
	} catch {
		if (active()) { notifications.warn(localize('studio.selection.failed', '无法读取此文本文件，原附件未更改。')); }
	} finally { store.dispose(); }
}

async function chooseFileRange(store: DisposableStore, quickInput: IQuickInputService, instantiation: IInstantiationService, model: ITextModel, path: string, dirty: boolean, original: IRange | undefined, openSelection: IRange | null | undefined, widget: IChatWidget, active: () => boolean): Promise<IRange | 'changed' | undefined> {
	const picker = store.add(quickInput.createQuickWidget());
	picker.title = localize('studio.selection.title', '调整文件选区');
	const panel = dom.$('.studio-file-selection');
	dom.append(panel, dom.$('div.studio-selection-path', { title: path }, path));
	const hint = dirty ? localize('studio.selection.dirty', '正在预览未保存的内容。选取范围不会修改源文件。')
		: localize('studio.selection.preview', '只读预览。选取需要加入本轮的文字。');
	dom.append(panel, dom.$('div', {}, hint));
	const container = dom.append(panel, dom.$('.studio-selection-editor'));
	const footer = dom.append(panel, dom.$('.studio-selection-actions'));
	const status = dom.append(footer, dom.$('span', { 'aria-live': 'polite' }));
	const editor = store.add(instantiation.createInstance(CodeEditorWidget, container, {
		ariaLabel: hint, readOnly: true, domReadOnly: true, automaticLayout: true, tabFocusMode: true,
		minimap: { enabled: false }, scrollBeyondLastLine: false, lineNumbers: 'on', folding: false,
		links: false, contextmenu: false, multiCursorLimit: 1, stickyScroll: { enabled: false },
	}, { isSimpleWidget: true, contributions: [] }));
	editor.setModel(model);
	const select = (range: IRange) => {
		editor.setSelection(range);
		editor.revealRangeInCenter(range);
		editor.focus();
	};
	if (openSelection && inspectFileSelection(model, openSelection) === 'valid') {
		const useOpen = store.add(new Button(footer, { ...defaultButtonStyles, secondary: true }));
		useOpen.label = localize('studio.selection.editor', '使用编辑器选区');
		store.add(useOpen.onDidClick(() => select(openSelection)));
	}
	const accept = store.add(new Button(footer, { ...defaultButtonStyles }));
	accept.label = localize('studio.selection.apply', '使用选区');
	const initial = inspectFileSelection(model, original);
	const stale = !!original && (initial === 'invalid' || initial === 'empty');
	const update = () => {
		const range = editor.getSelection();
		const state = inspectFileSelection(model, range);
		accept.enabled = state === 'valid';
		status.classList.toggle('invalid', state !== 'valid' && (state !== 'empty' || stale));
		if (state === 'valid' && range) {
			status.textContent = localize('studio.selection.position', '第 {0} 行 {1} 列至第 {2} 行 {3} 列', range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn);
		} else if (state === 'overBudget') {
			status.textContent = localize('studio.selection.overBudget', '超过 24 KiB，请缩短选区');
		} else if (state === 'binary') {
			status.textContent = localize('studio.selection.binary', '选区包含非文本内容');
		} else {
			status.textContent = stale ? localize('studio.selection.invalid', '原选区已失效，请重新选择') : localize('studio.selection.empty', '尚未选择');
		}
	};
	const result = new Promise<IRange | 'changed' | undefined>(resolve => {
		const hide = () => picker.hide();
		store.add(widget.onDidHide(hide));
		store.add(widget.onDidChangeViewModel(hide));
		store.add(widget.attachmentModel.onDidChange(() => { if (!active()) { hide(); } }));
		store.add(model.onWillDispose(() => resolve('changed')));
		store.add(model.onDidChangeContent(() => resolve('changed')));
		store.add(picker.onDidHide(() => resolve(undefined)));
		store.add(editor.onDidChangeCursorSelection(update));
		const apply = () => { if (accept.enabled) { resolve(editor.getSelection() ?? undefined); } };
		store.add(accept.onDidClick(apply));
		store.add(dom.addDisposableListener(panel, 'keydown', e => {
			// A preview opened from chat inherits workbench focus shortcuts.
			// Keep document navigation inside the read-only Monaco editor.
			if (editor.hasTextFocus() && !e.altKey && (isMacintosh ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) {
				const start = e.key === (isMacintosh ? 'ArrowUp' : 'Home');
				if (start || e.key === (isMacintosh ? 'ArrowDown' : 'End')) {
					e.preventDefault();
					e.stopPropagation();
					editor.trigger('keyboard', (start ? 'cursorTop' : 'cursorBottom') + (e.shiftKey ? 'Select' : ''), {});
					return;
				}
			}
			if (e.key === 'Escape') { e.preventDefault(); hide(); }
			if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); apply(); }
		}));
	});
	picker.widget = panel;
	picker.show();
	editor.layout();
	editor.focus();
	if (original && !stale) { select(original); }
	else if (!original && openSelection && inspectFileSelection(model, openSelection) === 'valid') { select(openSelection); }
	update();
	return result;
}
