/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { status } from '../../../../../base/browser/ui/aria/aria.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { disposableTimeout } from '../../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../../../base/common/errors.js';
import { DisposableStore, toDisposable } from '../../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { getCodeEditor } from '../../../../../editor/browser/editorBrowser.js';
import { localize } from '../../../../../nls.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../../platform/label/common/label.js';
import { IQuickInputService, IQuickPickItem, type QuickPickInput } from '../../../../../platform/quickinput/common/quickInput.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkingCopyService } from '../../../../services/workingCopy/common/workingCopyService.js';
import { MAX_TEXT_BYTES } from '../../../aiChat/browser/studioAttachments.js';
import { IChatRequestVariableEntry } from '../../common/attachments/chatVariableEntries.js';
import { draftBudgetTitle, fileSelectionTarget, isReadOnlyStudioSource, pdfSelectionTarget, remainingFileSourceNotice } from '../../common/attachments/studioFileSelection.js';
import { sessionWorkspaceName } from '../../common/attachments/studioSessionExcerpt.js';
import { IChatService } from '../../common/chatService/chatService.js';
import { IChatWidget } from '../chat.js';
import { bindStudioPdfPicker } from './studioAttachmentCard.js';
import { previewStudioAttachments } from './studioDraftPreview.js';
import { pickStudioFileSelection } from './studioFileSelectionPicker.js';
import { pickStudioPdfSelection } from './studioPdfSelectionPicker.js';
import { pickStudioSessionExcerpt } from './studioSessionExcerptPicker.js';
import '../widget/media/studioDraftRemoval.css';

interface SourceItem extends IQuickPickItem {
	readonly entry?: IChatRequestVariableEntry;
}

// Attachment rows are rerendered before the native remove event is delivered.
// Listen once per input, not per row, including when the last chip disappears.
const observedInputs = new WeakSet<IChatWidget['input']>();

function observeChipRemoval(widget: IChatWidget, instantiation: IInstantiationService): void {
	const input = widget.input;
	if (observedInputs.has(input)) { return; }
	observedInputs.add(input);
	const lifetime = new DisposableStore();
	lifetime.add(input.onDidChangeContext(({ removed }) => {
		if (removed?.length === 1) { instantiation.invokeFunction(showRemainingSources, widget, removed[0]); }
	}));
	lifetime.add(widget.inputEditor.onDidDispose(() => {
		observedInputs.delete(input);
		lifetime.dispose();
	}));
}

function showRemainingSources(accessor: ServicesAccessor, widget: IChatWidget, removed: IChatRequestVariableEntry): void {
	const host = widget.inputEditor.getDomNode()?.closest<HTMLElement>('.studio-chat-editor .interactive-input-part');
	if (!host?.isConnected) { return; }
	// Mirror AIContextService's active text editor check without reading the selection.
	const editors = accessor.get(IEditorService);
	const editor = getCodeEditor(editors.activeTextEditorControl);
	const model = editor?.getModel();
	const message = remainingFileSourceNotice(removed, widget.attachmentModel.attachments,
		model && !model.isDisposed() ? { uri: model.uri, hasSelection: editor?.getSelection()?.isEmpty() === false } : undefined);
	if (!message) { return; }
	const note = dom.append(host, dom.$('.studio-draft-removal-note', { 'aria-hidden': 'true' }, message));
	status(message);
	const lifetime = new DisposableStore();
	const clear = () => lifetime.dispose();
	lifetime.add(toDisposable(() => note.remove()));
	lifetime.add(disposableTimeout(clear, 5000));
	lifetime.add(widget.onDidHide(clear));
	lifetime.add(widget.onDidChangeViewModel(clear));
	lifetime.add(widget.onDidAcceptInput(clear));
	lifetime.add(widget.inputEditor.onDidDispose(clear));
	lifetime.add(widget.attachmentModel.onDidChange(clear));
	lifetime.add(editors.onDidActiveEditorChange(clear));
	if (model?.uri.scheme === 'file' && editor) {
		lifetime.add(editor.onDidChangeModel(clear));
		lifetime.add(editor.onDidChangeCursorSelection(clear));
	}
}

export function renderDraftSources(parent: HTMLElement, widget: IChatWidget, instantiation: IInstantiationService, store: DisposableStore): void {
	observeChipRemoval(widget, instantiation);
	store.add(bindStudioPdfPicker(parent, entry => {
		const model = widget.viewModel;
		const current = () => widget.domNode.isConnected && widget.viewModel === model;
		void instantiation.invokeFunction(pickStudioPdfSelection, widget, current, entry).catch(onUnexpectedError);
	}));
	const label = localize('studio.draftSources', '本轮资料 · {0}', widget.attachmentModel.size);
	const budget = draftBudgetTitle(MAX_TEXT_BYTES);
	const button = dom.append(parent, dom.$('button.studio-draft-sources', {
		type: 'button', 'aria-haspopup': 'dialog', 'aria-label': label, 'aria-description': budget, title: budget
	}));
	dom.append(button, dom.$('span', undefined, label), renderIcon(Codicon.chevronDown));
	store.add(dom.addDisposableListener(button, 'keydown', event => {
		if (event.key === 'Enter' || event.key === ' ') { event.stopPropagation(); }
	}));
	store.add(dom.addDisposableListener(button, 'click', event => {
		event.stopPropagation();
		void instantiation.invokeFunction(pickSource, widget).catch(onUnexpectedError);
	}));
}

async function pickSource(accessor: ServicesAccessor, widget: IChatWidget): Promise<void> {
	const quickInput = accessor.get(IQuickInputService);
	const instantiation = accessor.get(IInstantiationService);
	const labels = accessor.get(ILabelService);
	const commands = accessor.get(ICommandService);
	const workingCopies = accessor.get(IWorkingCopyService);
	const chat = accessor.get(IChatService);
	const model = widget.viewModel;
	const current = () => widget.domNode.isConnected && widget.viewModel === model;
	const store = new DisposableStore();
	const cancellation = store.add(new CancellationTokenSource());
	store.add(widget.onDidHide(() => cancellation.cancel()));
	store.add(widget.onDidChangeViewModel(() => cancellation.cancel()));
	store.add(widget.onDidAcceptInput(() => cancellation.cancel()));
	store.add(widget.inputEditor.onDidDispose(() => cancellation.cancel()));
	store.add(widget.attachmentModel.onDidChange(() => cancellation.cancel()));
	const remove = { iconClass: ThemeIcon.asClassName(Codicon.close), tooltip: localize('studio.sourceRemove', '从本轮移除') };
	const entries = [...widget.attachmentModel.attachments];
	const choices = async (): Promise<QuickPickInput<SourceItem>[]> => {
		const preview = await instantiation.invokeFunction(previewStudioAttachments, widget, entries, cancellation.token);
		if (cancellation.token.isCancellationRequested || !current()) { return []; }
		const items: QuickPickInput<SourceItem>[] = [];
		if (preview.total) { items.push({ type: 'separator', label: preview.total }); }
		for (const [index, entry] of entries.entries()) {
			const file = fileSelectionTarget(entry);
			const pdf = pdfSelectionTarget(entry);
			const range = file?.range;
			const excerpt = entry.kind === 'sessionReference' && entry.excerpt;
			const workspace = entry.kind === 'sessionReference' && sessionWorkspaceName(entry);
			const label = workspace ? workspace + ' · ' + entry.name : entry.name;
			const readonly = isReadOnlyStudioSource(entry);
			const row = entry.kind === 'sessionReference' && (entry.whole || entry.excerpt) && !entry.omittedState
				? chat.isLocalSessionDeleted?.(entry.value)
					? { warning: true, label: localize('studio.sourceDeleted', '来源已删除') }
					: workspace && chat.studioPeers?.isUnavailable(entry.value)
						? { warning: true, label: localize('studio.sourceUnavailable', '来源工作区不可用') }
						: { warning: false, label: entry.whole ? localize('studio.sourceWhole', '发送时读取完整会话及嵌套引用') : localize('studio.sourceExcerptScope', '发送时核对选区及其中的会话引用') }
				: preview.rows[index];
			const description = readonly ? localize('studio.sourceViewOnly', '只读')
				: pdf ? pdf.pdfRange ? localize('studio.pdf.adjust', '调整页码') : localize('studio.pdf.choose', '选择页码')
				: file ? range ? localize('studio.sourceRange', '第 {0}–{1} 行 · 调整选区', range.startLineNumber, range.endLineNumber) : localize('studio.sourceFile', '选择范围')
				: excerpt ? localize('studio.sourceExcerpt', '查看或替换') : undefined;
			const live = file && workingCopies.isDirty(file.uri);
			const status = live ? localize('studio.sourceDraft', '未保存 · 仅本轮 · {0}', row.label) : row.label;
			const resource = file?.uri ?? pdf?.value;
			const path = resource && labels.getUriLabel(resource, { relative: true });
			const detail = path && (!pdf || path !== label) ? localize('studio.sourceDetail', '{0} · {1}', status, path) : status;
			items.push({
				entry, label, description, detail,
				ariaLabel: [label, description, detail].filter(Boolean).join(' · '),
				iconClass: row.warning ? ThemeIcon.asClassName(Codicon.warning) : undefined,
				pickable: !readonly && !!(file || pdf || excerpt),
				buttons: readonly ? undefined : [remove],
			});
		}
		items.push({
			label: localize('studio.draft.automaticSources', '固定规则与自动资料'),
			iconClass: ThemeIcon.asClassName(Codicon.lock),
			description: localize('studio.sourceViewOnly', '只读'),
			detail: localize('studio.draft.automaticHint', '编辑器、记忆与检索结果按需加入。发送后可核对本轮输入。'),
			pickable: false,
		});
		if (model?.model.getRequests().length) {
			items.push({ id: 'history', label: localize('studio.viewInputs', '查看本轮输入记录'), iconClass: ThemeIcon.asClassName(Codicon.references) });
		}
		return items;
	};
	try {
		const selected = await quickInput.pick<SourceItem>(choices().catch(error => {
			if (!cancellation.token.isCancellationRequested) { onUnexpectedError(error); }
			return [];
		}), {
			title: draftBudgetTitle(MAX_TEXT_BYTES),
			placeHolder: localize('studio.draftSourceHint', '调整文件选区、PDF 页码、会话片段，或移除资料'),
			matchOnDetail: true,
			matchOnDescription: true,
			onDidTriggerItemButton: ({ item }) => {
				if (item.entry && !isReadOnlyStudioSource(item.entry) && current() && widget.attachmentModel.attachments.includes(item.entry)) {
					widget.attachmentModel.updateContext([item.entry.id], []);
					cancellation.cancel();
					instantiation.invokeFunction(showRemainingSources, widget, item.entry);
				}
			},
		}, cancellation.token);
		if (!selected || !current() || cancellation.token.isCancellationRequested) { return; }
		const entry = selected.entry;
		if (selected.id === 'history') { await commands.executeCommand('aiStudio.openInspector', 'context'); return; }
		if (!entry || isReadOnlyStudioSource(entry) || !widget.attachmentModel.attachments.includes(entry)) { return; }
		if (pdfSelectionTarget(entry)) { await instantiation.invokeFunction(pickStudioPdfSelection, widget, current, entry); }
		else if (fileSelectionTarget(entry)) { await instantiation.invokeFunction(pickStudioFileSelection, widget, current, entry); }
		else if (entry.kind === 'sessionReference' && entry.excerpt) { await instantiation.invokeFunction(pickStudioSessionExcerpt, widget, current, entry); }
	} finally { cancellation.cancel(); store.dispose(); }
}
