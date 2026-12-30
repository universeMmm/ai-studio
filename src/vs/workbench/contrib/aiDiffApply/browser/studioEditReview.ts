/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { DeferredPromise } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../base/common/observable.js';
import { basename, extUriBiasedIgnorePathCase, relativePath } from '../../../../base/common/resources.js';
import type { ThemeIcon } from '../../../../base/common/themables.js';
import { DiffEditorWidget } from '../../../../editor/browser/widget/diffEditor/diffEditorWidget.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { localize } from '../../../../nls.js';
import type { StudioEditReview } from '../../../../platform/ai/browser/studioFileEdits.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from '../../../../platform/instantiation/common/serviceCollection.js';
import { emptyProgressRunner, IEditorProgressService } from '../../../../platform/progress/common/progress.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { appendReviewRequester, inlineReviewTarget } from './studioInlineReview.js';
import { notebookChangeLabel, notebookVersionLabel, snapshotLanguage } from './studioNotebookReview.js';
import './media/studioEditReview.css';

const $ = dom.$;
let reviewing = false;

/** Keep one validation queue for the full diff and its inline continuation.
 * A late notification must never restart a completed review. */
function watchReviewSource(accessor: ServicesAccessor, source: NonNullable<StudioEditReview['source']>, store: DisposableStore,
	decision: DeferredPromise<boolean>, pending: (checking: boolean) => void): void {
	const files = accessor.get(IFileService);
	const copies = accessor.get(IWorkingCopyService);
	const active = () => !decision.isSettled && !store.isDisposed;
	let checking = false;
	let again = false;
	const verify = async () => {
		if (!active()) { return; }
		if (checking) { again = true; return; }
		checking = true;
		pending(true);
		try {
			do {
				again = false;
				await source.validate();
			} while (again && active());
			if (active()) { pending(false); }
		} catch (error) {
			if (active()) { void decision.error(error); }
		} finally {
			checking = false;
		}
	};
	const changed = (copy: { resource: StudioEditReview['uri'] }) => {
		if (source.resources.some(uri => extUriBiasedIgnorePathCase.isEqual(uri, copy.resource))) { void verify(); }
	};
	store.add(copies.onDidChangeContent(changed));
	store.add(copies.onDidChangeDirty(changed));
	store.add(copies.onDidUnregister(changed));
	store.add(copies.onDidSave(event => changed(event.workingCopy)));
	store.add(files.onDidFilesChange(event => {
		if (source.resources.some(uri => event.contains(uri))) { void verify(); }
	}));
	// Close the gap between taking the snapshot and subscribing to changes.
	void verify();
}

/** Show two disposable snapshots. The caller must revalidate the target and versions before applying. */
export async function reviewStudioEdit(accessor: ServicesAccessor, request: StudioEditReview, signal?: AbortSignal): Promise<boolean> {
	if (reviewing || signal?.aborted) { return false; }
	const container = accessor.get(IWorkbenchLayoutService).activeContainer;
	const instantiation = accessor.get(IInstantiationService);
	const models = accessor.get(IModelService);
	const languages = accessor.get(ILanguageService);
	const editors = accessor.get(IEditorService);
	if (!container.isConnected) { return false; }
	const previousFocus = dom.getActiveElement();
	const store = new DisposableStore();
	const dialog = dom.append(container, $<HTMLDialogElement>('dialog.studio-edit-review', {
		'aria-labelledby': 'studio-edit-review-title', 'aria-describedby': 'studio-edit-review-description'
	}));
	reviewing = true;
	let switched = false;
	try {
		const { uri, before, after, dirty, refreshed, notebook } = request;
		const decision = new DeferredPromise<boolean>();
		const finish = (accept: boolean) => {
			if (!decision.isSettled) { void decision.complete(accept && !signal?.aborted); }
		};
		const cancel = () => finish(false);
		dialog.dataset.dirty = String(dirty);
		dialog.dataset.refreshed = String(refreshed);
		const header = dom.append(dialog, $('header.studio-edit-review-header'));
		dom.append(header, renderIcon(notebook ? Codicon.notebook : Codicon.diff));
		const info = dom.append(header, $('.studio-edit-review-info'));
		const title = dom.append(info, $('h2#studio-edit-review-title'));
		const name = $('bdi.studio-edit-review-name', { title: basename(uri) }, basename(uri));
		const root = accessor.get(IWorkspaceContextService).getWorkspaceFolder(uri);
		const relative = root && relativePath(root.uri, uri);
		const displayPath = root && relative ? root.name + '/' + relative : uri.fsPath;
		if (notebook) {
			dialog.dataset.operation = notebook.operation;
			title.classList.add('studio-edit-review-cell');
			dom.append(title, $('strong', undefined, notebookChangeLabel(notebook)), $('span', undefined, notebookVersionLabel(notebook)));
			const path = dom.append(info, $('#studio-edit-review-file.studio-edit-review-path', { title: uri.fsPath }));
			dom.append(path, $('bdi', undefined, displayPath.slice(0, -basename(uri).length)), name);
			dialog.setAttribute('aria-describedby', 'studio-edit-review-file studio-edit-review-description');
		} else {
			dom.append(title, $('span', undefined, localize('studio.review.title', '审阅修改')), name);
			dom.append(info, $('.studio-edit-review-path', { title: uri.fsPath }, displayPath));
		}
		const iconButton = (parent: HTMLElement, cls: string, label: string, icon: ThemeIcon) => {
			const button = dom.append(parent, $<HTMLButtonElement>('button.' + cls, { type: 'button', 'aria-label': label, title: label }));
			dom.append(button, renderIcon(icon));
			return button;
		};
		const close = iconButton(header, 'studio-edit-review-close', localize('studio.review.close', '取消审阅'), Codicon.close);
		const details = dom.append(dialog, $('#studio-edit-review-description.studio-edit-review-description'));
		if (request.teamRequester) { appendReviewRequester(details, request.teamRequester, store); }
		if (notebook) {
			const state = dirty ? localize('studio.review.cellDirty', '有未保存的修改，仅应用到编辑器。')
				: localize('studio.review.cellSave', '确认后将保存文件。');
			const effect = notebook.operation === 'delete' ? localize('studio.review.cellDelete', '该格的内容、输出和元数据将一并移除。')
				: notebook.cellKind === 'code' && notebook.operation === 'update' ? localize('studio.review.cellKeepOutput', '保留原有输出，不运行代码。')
					: localize('studio.review.cellNoExecution', '不会运行代码。');
			dom.append(details, $('span.studio-edit-review-state', undefined, state), $('span', undefined, effect));
		} else {
			const state = dirty
				? refreshed ? localize('studio.review.both', '内容已更新，编辑器中有未保存的修改') : localize('studio.review.dirty', '编辑器含未保存的修改')
				: refreshed ? localize('studio.review.refreshed', '磁盘文件已变化，已重新生成建议') : localize('studio.review.latest', '基于最新文件内容');
			dom.append(details, $('strong.studio-edit-review-state', undefined, state),
				$('span', undefined, dirty ? localize('studio.review.noSave', '应用后仍由你决定何时保存。')
					: localize('studio.review.preserve', '请核对你的改动是否保留。')));
		}
		const content = dom.append(dialog, $('.studio-edit-review-content'));
		const legend = dom.append(content, $('.studio-edit-review-legend'));
		const originalLabel = notebook?.operation === 'insert' ? localize('studio.review.cellAbsent', '插入前')
			: dirty ? localize('studio.review.originalDirty', '编辑器当前内容') : localize('studio.review.original', '磁盘最新内容');
		const proposedLabel = notebook?.operation === 'delete' ? localize('studio.review.cellRemoved', '移除单元格')
			: localize('studio.review.proposed', '修改建议');
		dom.append(legend, $('span.studio-edit-review-before', undefined, originalLabel), $('span.studio-edit-review-after', undefined, proposedLabel));
		const host = dom.append(content, $('.studio-edit-review-diff'));
		const footer = dom.append(dialog, $('footer.studio-edit-review-footer'));
		const navigation = dom.append(footer, $('.studio-edit-review-navigation'));
		const summary = dom.append(navigation, $('span.studio-edit-review-count', { role: 'status' }, localize('studio.review.computing', '正在计算差异…')));
		const previous = iconButton(navigation, 'studio-edit-review-previous', localize('studio.review.previous', '上一处修改'), Codicon.chevronUp);
		const next = iconButton(navigation, 'studio-edit-review-next', localize('studio.review.next', '下一处修改'), Codicon.chevronDown);
		const actions = dom.append(footer, $('.studio-edit-review-actions'));
		const inline = dirty && !notebook ? dom.append(actions, $<HTMLButtonElement>('button.studio-edit-review-inline', { type: 'button' }, localize('studio.review.inline', '行内预览'))) : undefined;
		let preview: ReturnType<typeof inlineReviewTarget>;
		const switchToInline = new DeferredPromise<NonNullable<typeof preview>>();
		if (inline) {
			inline.disabled = true;
			store.add(dom.addDisposableListener(inline, 'click', () => {
				if (preview && !inline.disabled && dialog.open && !decision.isSettled) { void switchToInline.complete(preview); }
			}));
		}
		const reject = dom.append(actions, $<HTMLButtonElement>('button.studio-edit-review-reject', { type: 'button' }, localize('studio.review.reject', '拒绝')));
		const accept = dom.append(actions, $<HTMLButtonElement>('button.studio-edit-review-accept', { type: 'button' },
			dirty ? localize('studio.review.applyEditor', '仅应用到编辑器') : notebook?.operation === 'delete'
				? localize('studio.review.cellConfirmDelete', '删除并保存') : localize('studio.review.write', '确认写入')));
		accept.disabled = previous.disabled = next.disabled = true;
		store.add(dom.addDisposableListener(close, 'click', cancel));
		store.add(dom.addDisposableListener(reject, 'click', cancel));
		store.add(dom.addDisposableListener(accept, 'click', () => {
			if (!accept.disabled && dialog.open) { finish(true); }
		}));
		store.add(dom.addDisposableListener(dialog, 'cancel', cancel));
		store.add(dom.addDisposableListener(dialog, 'close', () => { if (!switched) { cancel(); } }));
		store.add(dom.addDisposableListener(dom.getWindow(dialog), 'pagehide', cancel));
		store.add(dom.addDisposableListener(dialog, 'keydown', (event: KeyboardEvent) => {
			if (event.repeat && (event.key === 'Enter' || event.key === ' ') && (event.target === accept || event.target === reject)) {
				event.preventDefault();
				event.stopPropagation();
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				cancel();
			}
		}, true));
		if (signal) { store.add(dom.addDisposableListener(signal, 'abort', cancel, { once: true })); }

		dialog.showModal();
		// An empty insertion or deletion is still a structural change. Don't
		// fabricate a text diff or enable accepting an identical source update.
		if (notebook && notebook.operation !== 'update' && !before && !after) {
			const label = notebook.operation === 'insert' ? localize('studio.review.emptyInsert', '插入空白单元格')
				: localize('studio.review.emptyDelete', '删除空白单元格');
			legend.hidden = navigation.hidden = true;
			host.classList.add('studio-edit-review-empty');
			dom.append(host, renderIcon(Codicon.notebook), $('span', undefined, label));
			accept.disabled = false;
			reject.focus({ preventScroll: true });
			return await decision.p && !signal?.aborted;
		}
		// This modal lives outside any editor group. Its status line already
		// announces progress, so avoid showing a bar on an unrelated editor.
		const services = new ServiceCollection();
		services.set(IEditorProgressService, {
			_serviceBrand: undefined,
			show: () => emptyProgressRunner,
			async showWhile(promise: Promise<unknown>) { await promise; },
		});
		// Dispose the widget before its child services and snapshots.
		const widget = store.add(new DisposableStore());
		const scoped = instantiation.createChild(services, store);
		// Neither model uses the user's file URI. Keep the original editor, undo stack
		// and dirty state entirely outside the preview.
		const previewOptions = { isSimpleWidget: true, contributions: [] };
		const diff = widget.add(scoped.createInstance(DiffEditorWidget, host, {
			readOnly: true, domReadOnly: true, originalEditable: false, tabFocusMode: true,
			originalAriaLabel: originalLabel, modifiedAriaLabel: proposedLabel,
			isInEmbeddedEditor: true, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true,
			renderSideBySideInlineBreakpoint: 740, enableSplitViewResizing: false,
			ignoreTrimWhitespace: false, renderMarginRevertIcon: false, renderGutterMenu: false,
			diffCodeLens: false, links: false, contextmenu: false, folding: false,
			minimap: { enabled: false }, stickyScroll: { enabled: false },
			diffWordWrap: 'on', scrollBeyondLastLine: false, renderOverviewRuler: false,
			padding: { top: 10, bottom: 10 }, lineNumbersMinChars: 3,
		}, { originalEditor: previewOptions, modifiedEditor: previewOptions }));
		const snapshot = (value: string) => {
			const model = store.add(models.createModel(value, snapshotLanguage(languages, uri, notebook), undefined, true));
			store.add(model.onDidChangeContent(cancel));
			store.add(model.onWillDispose(cancel));
			return model;
		};
		const layout = () => {
			diff.layout({ width: host.clientWidth, height: host.clientHeight });
			dialog.dataset.layout = diff.renderSideBySide ? 'split' : 'inline';
		};
		const resize = store.add(new dom.DisposableResizeObserver('studio.editReview', layout, dom.getWindow(dialog)));
		store.add(resize.observe(host));
		if (notebook) {
			// Actual wrapped lines and inline deletions can be taller than the
			// source. Let the grid clamp the viewport, keeping both actions visible.
			store.add(diff.onDidContentSizeChange(({ contentHeight }) => {
				host.style.setProperty('--studio-cell-height', contentHeight + 'px');
			}));
		}
		layout();
		let revealed = false;
		const checking = observableValue('studioEditReview.checking', false);
		let ready = false;
		const updateActions = () => {
			accept.disabled = checking.get() || !ready;
			if (inline) { inline.disabled = checking.get() || !preview; }
		};
		if (request.source) {
			watchReviewSource(accessor, request.source, store, decision, value => {
				checking.set(value, undefined);
				updateActions();
			});
		}
		store.add(diff.onDidUpdateDiff(() => {
			const result = diff.getDiffComputationResult();
			const count = result?.changes2.length ?? 0;
			ready = !!result && !result.quitEarly && !result.identical && count > 0;
			if (inline) {
				preview = result && ready && count === 1 ? inlineReviewTarget(editors, uri, before, after, result.changes2[0], request.teamRequester) : undefined;
				inline.title = preview ? localize('studio.review.inlineHint', '在当前编辑器的修改位置审查')
					: localize('studio.review.fullDiff', '仅当前编辑器的单处短修改可行内预览');
			}
			updateActions();
			previous.disabled = next.disabled = count < 2;
			if (!result) { return; }
			summary.textContent = result.quitEarly ? localize('studio.review.incomplete', '差异不完整，无法确认')
				: !count ? localize('studio.review.noChanges', '没有可展示的修改')
					: localize('studio.review.count', '{0} 处修改', count);
			if (!revealed && count) {
				revealed = true;
				const editor = diff.getModifiedEditor();
				const line = Math.min(result.changes2[0].modified.startLineNumber, editor.getModel()!.getLineCount());
				editor.setPosition({ lineNumber: line, column: 1 });
				editor.revealLineInCenterIfOutsideViewport(line);
			}
		}));
		store.add(dom.addDisposableListener(previous, 'click', () => diff.goToDiff('previous')));
		store.add(dom.addDisposableListener(next, 'click', () => diff.goToDiff('next')));
		diff.setModel({ original: snapshot(before), modified: snapshot(after) });
		reject.focus({ preventScroll: true });
		// Switching views is not a decision. A save can change the write target
		// from a draft to disk without changing the editor's text or version.
		const result = inline ? await Promise.race([decision.p, switchToInline.p]) : await decision.p;
		if (typeof result === 'boolean') { return result && !signal?.aborted; }
		switched = true;
		dialog.close();
		return await result(decision, checking, signal);
	} finally {
		try {
			try { store.dispose(); } finally {
				if (dialog.open) { dialog.close(); }
				dialog.remove();
			}
			if (!switched && dom.isHTMLElement(previousFocus) && previousFocus.isConnected) { previousFocus.focus({ preventScroll: true }); }
		} finally { reviewing = false; }
	}
}
