/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { disposableTimeout } from '../../../../../base/common/async.js';
import { cancelOnDispose } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import { isStudioPdfRange, maxStudioPdfPages, parseStudioPdfRange } from '../../../../../platform/ai/common/studioPdf.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import type { IChatRequestFileEntry, IChatRequestVariableEntry } from '../../common/attachments/chatVariableEntries.js';
import { pdfSelectionTarget, revisePdfSelection } from '../../common/attachments/studioFileSelection.js';
import type { IChatWidget } from '../chat.js';
import { previewStudioAttachments } from './studioDraftPreview.js';
import { rememberPdfPreviewWarning } from './studioAttachmentCard.js';
import type { SelectionDraft } from './studioFileSelectionPicker.js';
import '../widget/media/studioPdfSelection.css';

/** Preview the proposed range without mutating the draft. A retry owns a
 * separate entry list and must never write back to the live composer. */
export async function pickStudioPdfSelection(accessor: ServicesAccessor, widget: IChatWidget, isCurrent: () => boolean, entry: IChatRequestVariableEntry, draft?: SelectionDraft): Promise<void> {
	const file = pdfSelectionTarget(entry);
	const entries = () => draft?.entries ?? widget.attachmentModel.attachments;
	const active = () => isCurrent() && entries().includes(entry);
	if (!file || !active()) { return; }
	const instantiation = accessor.get(IInstantiationService);
	const store = new DisposableStore();
	const preview = store.add(new DisposableStore());
	const picker = store.add(accessor.get(IQuickInputService).createQuickWidget());
	picker.title = localize('studio.pdf.title', '选择 PDF 页码');
	const panel = dom.$('.studio-pdf-picker');
	const name = dom.append(panel, dom.$('.studio-pdf-name', { title: file.value.fsPath }));
	dom.append(name, renderIcon(Codicon.filePdf), dom.$('strong', {}, file.name));
	const hintId = generateUuid();
	const input = dom.append(panel, dom.$<HTMLInputElement>('input.studio-pdf-input', {
		type: 'text', autocomplete: 'off', spellcheck: 'false',
		'aria-label': localize('studio.pdf.range', '页码或连续页段'), 'aria-describedby': hintId,
		placeholder: localize('studio.pdf.example', '例如 2 或 2-4')
	}));
	const existing = file.pdfRange;
	if (isStudioPdfRange(existing)) { input.value = existing.start === existing.end ? String(existing.start) : existing.start + '-' + existing.end; }
	dom.append(panel, dom.$('.studio-pdf-hint', { id: hintId }, localize('studio.pdf.hint', '最多连续选择 {0} 页，正文仅用于本轮。', maxStudioPdfPages)));
	const status = dom.append(panel, dom.$('.studio-pdf-status', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }));
	const actions = dom.append(panel, dom.$('.studio-pdf-actions'));
	const clear = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-pdf-clear', { type: 'button' }, localize('studio.pdf.clear', '仅保留路径')));
	clear.hidden = !existing;
	const cancel = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-pdf-cancel', { type: 'button' }, localize('studio.pdf.cancel', '取消')));
	const applyLabel = localize('studio.pdf.apply', '使用所选页');
	const apply = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-pdf-apply', { type: 'button' }, applyLabel));

	const render = (state: 'empty' | 'invalid' | 'loading' | 'ready', message: string, warning = false) => {
		panel.dataset.state = state;
		input.setAttribute('aria-invalid', String(state === 'invalid'));
		const icon = state === 'ready' ? warning ? Codicon.warning : Codicon.pass : undefined;
		if (icon) {
			const glyph = renderIcon(icon);
			glyph.setAttribute('aria-hidden', 'true');
			dom.reset(status, glyph, dom.$('span', {}, message));
		} else { status.textContent = message; }
		apply.disabled = state !== 'ready';
	};
	try {
		const selection = await new Promise<IChatRequestFileEntry | undefined>(resolve => {
			let choice: IChatRequestFileEntry | undefined;
			let confirmWhenReady = false;
			const update = () => {
				preview.clear();
				choice = undefined;
				apply.textContent = applyLabel;
				confirmWhenReady = false;
				const range = parseStudioPdfRange(input.value);
				if (!range) {
					if (!input.value.trim()) {
						render('empty', localize('studio.pdf.empty', '未选择页码时，仅发送文件路径。'));
					} else {
						render('invalid', localize('studio.pdf.invalid', '请输入正整数或不超过 {0} 页的连续页段，例如 2-4。', maxStudioPdfPages));
					}
					return;
				}
				const proposed = revisePdfSelection(file, entries(), range);
				if (!proposed || !active()) { picker.hide(); return; }
				render('loading', localize('studio.pdf.loading', '正在核对所选页…'));
				const token = cancelOnDispose(preview);
				preview.add(disposableTimeout(async () => {
					// Earlier attachments consume the same budget as at send time.
					// Later attachments cannot affect this page range.
					const before = entries().slice(0, entries().indexOf(file));
					const result = await instantiation.invokeFunction(previewStudioAttachments, widget, [...before, proposed], token);
					if (token.isCancellationRequested || !active()) { return; }
					const row = result.rows[before.length];
					if (row.warning) {
						const treatment = result.treatment(before.length);
						const short = treatment === 'path' ? localize('studio.pdf.pathOnly', '仅路径')
							: treatment === 'truncated' ? localize('studio.pdf.partial', '部分正文') : localize('studio.pdf.check', '待核对');
						rememberPdfPreviewWarning(proposed, short, row.label);
						apply.textContent = localize('studio.pdf.keep', '保留页码');
					}
					choice = proposed;
					render('ready', row.label, row.warning);
					// A fast Enter may precede the parser. Surface warnings before
					// accepting a range that will send fewer pages than requested.
					if (confirmWhenReady && !row.warning && dom.isActiveElement(input)) { resolve(choice); }
				}, 250));
			};
			const hide = () => picker.hide();
			store.add(picker.onDidHide(() => resolve(undefined)));
			store.add(widget.onDidHide(hide));
			store.add(widget.onDidChangeViewModel(hide));
			store.add(widget.onDidAcceptInput(hide));
			store.add(widget.inputEditor.onDidDispose(hide));
			if (!draft) { store.add(widget.attachmentModel.onDidChange(hide)); }
			store.add(dom.addDisposableListener(input, 'input', update));
			store.add(dom.addDisposableListener(panel, 'keydown', e => {
				if (e.isComposing) { return; }
				if (e.key === 'Escape') { dom.EventHelper.stop(e, true); hide(); }
				if (e.key === 'Enter' && e.target === input) {
					dom.EventHelper.stop(e, true);
					if (choice) { resolve(choice); }
					else { confirmWhenReady = true; }
				}
			}));
			store.add(dom.addDisposableListener(cancel, 'click', hide));
			store.add(dom.addDisposableListener(clear, 'click', () => resolve(revisePdfSelection(file, entries(), undefined))));
			store.add(dom.addDisposableListener(apply, 'click', () => { if (choice) { resolve(choice); } }));
			picker.widget = panel;
			picker.show();
			input.focus();
			input.select();
			update();
		});
		if (!selection || !active()) { return; }
		picker.hide();
		if (draft) { draft.replace(selection); }
		else {
			widget.attachmentModel.updateContext([], [selection]);
			widget.focusInput();
		}
	} finally { store.dispose(); }
}
