/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../../base/browser/dom.js';
import { renderIcon } from '../../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../../../base/common/codicons.js';
import { isCancellationError } from '../../../../../../base/common/errors.js';
import { Disposable, type IDisposable } from '../../../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../../../base/common/uuid.js';
import { localize } from '../../../../../../nls.js';
import { ICommandService } from '../../../../../../platform/commands/common/commands.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../../../../../platform/files/common/files.js';
import { IWorkspaceContextService } from '../../../../../../platform/workspace/common/workspace.js';
import { IEditorService } from '../../../../../services/editor/common/editorService.js';
import { renderChangeFile } from '../../../../aiChat/browser/studioChangeFile.js';
import { studioUndoStatus } from '../../../../aiChat/browser/studioTurnChanges.js';
import { IDiffStore } from '../../../../aiDiffApply/browser/diffStore.js';
import type { IChatMultiDiffData, IChatMultiDiffDataSerialized, IChatMultiDiffInnerData, IMultiDiffResource } from '../../../common/chatService/chatService.js';
import type { IChatRendererContent, IChatResponseViewModel } from '../../../common/model/chatViewModel.js';
import type { IChatContentPart } from './chatContentParts.js';
import '../media/studioFileChanges.css';

const $ = dom.$;

// Older transcripts counted whole files. Don't add those numbers, or show
// a partial total when even one file lacks a reliable line count.
function lineCounts(resources: readonly IMultiDiffResource[]): { added: number; removed: number } | undefined {
	let added = 0, removed = 0;
	for (const entry of resources) {
		if (!(entry.goToFileUri ?? entry.modifiedUri ?? entry.originalUri) || !entry.studioChange || entry.added === undefined || entry.removed === undefined
			|| !Number.isSafeInteger(entry.added) || !Number.isSafeInteger(entry.removed) || entry.added < 0 || entry.removed < 0) { return undefined; }
		added += entry.added;
		removed += entry.removed;
		if (!Number.isSafeInteger(added) || !Number.isSafeInteger(removed)) { return undefined; }
	}
	return added || removed ? { added, removed } : undefined;
}

function renderCounts(target: HTMLElement, { added, removed }: { added: number; removed: number }): void {
	if (added) { dom.append(target, $('span.studio-files-added', undefined, '+' + added)); }
	if (removed) { dom.append(target, $('span.studio-files-removed', undefined, '−' + removed)); }
}

/** A settled Studio response is a record of that turn. Its previews must
 * use the recorded versions, even if the editor has moved on since then. */
export class StudioFileChangesPart extends Disposable implements IChatContentPart {
	readonly domNode = $('section.studio-file-changes');
	private readonly notice = $('.studio-files-notice');
	private readonly message = $('span', { id: generateUuid(), role: 'status', 'aria-live': 'polite' });
	private readonly retry = $<HTMLButtonElement>('button.studio-files-retry', { type: 'button', 'aria-describedby': this.message.id }, localize('studio.changes.retry', '重试'));
	private recovery?: { button: HTMLButtonElement; repeat: () => void };
	private sequence = 0;

	constructor(
		private readonly content: IChatMultiDiffData | IChatMultiDiffDataSerialized,
		data: IChatMultiDiffInnerData,
		private readonly response: IChatResponseViewModel,
		@ICommandService private readonly commands: ICommandService,
		@IEditorService private readonly editors: IEditorService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IFileService private readonly files: IFileService,
		@IDiffStore diffs: IDiffStore,
	) {
		super();

		const header = dom.append(this.domNode, $('.studio-files-heading'));
		const toggle = dom.append(header, $<HTMLButtonElement>('button.studio-files-toggle', { type: 'button' }));
		const title = $('span.studio-files-title', undefined, data.title);
		dom.append(toggle, renderIcon(Codicon.chevronRight), title);
		const counts = lineCounts(data.resources);
		const total = counts && dom.append(toggle, $('span.studio-files-total', { 'aria-hidden': 'true' }));
		if (total && counts) { renderCounts(total, counts); }
		const list = dom.append(this.domNode, $('.studio-files-body', { id: generateUuid(), role: 'list' }));
		toggle.setAttribute('aria-controls', list.id);
		const paths = new Set(data.resources.map(r => (r.goToFileUri ?? r.modifiedUri ?? r.originalUri)?.fsPath).filter((p): p is string => !!p));
		const tracked = data.studioTurnSummary && !content.readOnly && response.sessionResource && response.requestId && paths.size === data.resources.length;
		const refresh = () => {
			const state = tracked ? studioUndoStatus(diffs, response.sessionResource.toString(), response.requestId, paths) : undefined;
			const label = state === 'all' ? localize('studio.changes.undone', '已撤销 · {0} 个文件', paths.size)
				: state === 'partial' ? localize('studio.changes.partialUndo', '部分撤销 · {0} 个文件', paths.size) : data.title;
			title.textContent = label;
			this.domNode.setAttribute('aria-label', label);
			this.domNode.classList.toggle('studio-files-historical', !!state);
			if (state) {
				toggle.title = localize('studio.changes.historical', '行数和对比保留本轮修改时的记录');
				toggle.setAttribute('aria-label', label + '，' + toggle.title);
				if (total) { total.hidden = true; }
			} else {
				toggle.removeAttribute('title');
				if (total && counts) { total.hidden = !list.hidden; }
				toggle.setAttribute('aria-label', list.hidden && counts
					? localize('studio.changes.total', '{0}，共增加 {1} 行，删除 {2} 行', label, counts.added, counts.removed) : label);
			}
		};
		if (tracked) { this._register(diffs.onDidChange(refresh)); }
		const setOpen = (expanded: boolean) => {
			toggle.setAttribute('aria-expanded', String(expanded));
			list.hidden = !expanded;
			refresh();
			if (!expanded) { this.dismiss(); }
		};
		setOpen(!content.collapsed);
		this._register(dom.addDisposableListener(toggle, 'click', () => setOpen(!!list.hidden)));
		if (!content.readOnly) {
			if (data.resources.length > 1) {
				const all = dom.append(header, $<HTMLButtonElement>('button.studio-files-all', { type: 'button' }, localize('studio.changes.all', '全部对比')));
				this._register(dom.addDisposableListener(all, 'click', (e: MouseEvent) => this.preview(all, undefined, e.altKey)));
			}
			const review = dom.append(header, $<HTMLButtonElement>('button.studio-files-review', { type: 'button' }, localize('studio.changes.review', '审查变更')));
			dom.append(review, renderIcon(Codicon.chevronRight));
			this._register(dom.addDisposableListener(review, 'click', () => {
				void this.open(review, localize('studio.changes.reviewError', '无法打开本轮审查。'), () =>
					this.commands.executeCommand('aiStudio.openInspector', 'changes', this.response.sessionResource.toString(), this.response.requestId));
			}));
		}
		const mixed = data.resources.some(entry => entry.studioChange !== data.resources[0].studioChange);
		for (const resource of data.resources) { this.row(list, resource, mixed); }
		this.notice.hidden = true;
		const close = $<HTMLButtonElement>('button.studio-files-dismiss', { type: 'button', 'aria-label': localize('studio.changes.dismiss', '关闭提示') }, renderIcon(Codicon.close));
		dom.append(this.notice, renderIcon(Codicon.info), this.message, this.retry, close);
		dom.append(this.domNode, this.notice);
		this._register(dom.addDisposableListener(close, 'click', () => this.dismiss(true)));
		this._register(dom.addDisposableListener(this.retry, 'click', () => this.recovery?.repeat()));
		this._register(dom.addDisposableListener(this.domNode, 'keydown', (e: KeyboardEvent) => {
			if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); }
			if (e.key === 'Escape' && this.recovery) { e.stopPropagation(); e.preventDefault(); this.dismiss(true); }
		}));
	}

	private dismiss(restoreFocus = false): void {
		this.sequence++;
		if (restoreFocus) { this.recovery?.button.focus(); }
		this.recovery = undefined;
		this.notice.hidden = true;
		this.message.textContent = '';
	}

	/** Retry only the original navigation. It must never submit a new turn,
	 * replay the edit, or open an unrelated turn after a virtualized remount. */
	private async open(button: HTMLButtonElement, fallback: string, operation: (current: () => boolean) => Promise<unknown>, fileLabel?: string): Promise<void> {
		if (this._store.isDisposed || button.getAttribute('aria-busy') === 'true') { return; }
		this.dismiss(this.notice.contains(this.domNode.ownerDocument.activeElement));
		const sequence = this.sequence;
		const current = () => !this._store.isDisposed && sequence === this.sequence && this.domNode.isConnected;
		button.setAttribute('aria-busy', 'true');
		let reason = fallback;
		try {
			if (await operation(current) !== false) { return; }
		} catch (error) {
			if (isCancellationError(error)) { return; }
			const result = error instanceof Error ? toFileOperationResult(error) : undefined;
			if (fileLabel && result === FileOperationResult.FILE_NOT_FOUND) {
				reason = localize('studio.changes.missing', '找不到 {0}，文件可能已移动或删除。仍可查看本轮对比。', fileLabel);
			} else if (fileLabel && result === FileOperationResult.FILE_PERMISSION_DENIED) {
				reason = localize('studio.changes.denied', '没有权限打开 {0}。', fileLabel);
			}
		} finally { button.removeAttribute('aria-busy'); }
		if (!current()) { return; }
		this.recovery = { button, repeat: () => void this.open(button, fallback, operation, fileLabel) };
		this.notice.hidden = false;
		this.message.textContent = reason;
		if (button === this.domNode.ownerDocument.activeElement) { this.retry.focus(); }
	}

	private preview(button: HTMLButtonElement, path: string | undefined, beside: boolean): void {
		void this.open(button, localize('studio.changes.previewError', '未能打开本轮对比，记录可能已失效。'), () =>
			this.commands.executeCommand('aiDiff.openTaskPreview', this.response.sessionResource.toString(), this.response.requestId, path, beside, true));
	}

	private row(list: HTMLElement, item: IMultiDiffResource, mixed: boolean): void {
		const uri = item.goToFileUri ?? item.modifiedUri ?? item.originalUri;
		if (!uri) { return; }
		const deleted = item.studioChange === 'deleted';
		const label = deleted ? localize('studio.changes.deleted', '已删除') : item.studioChange === 'created'
			? localize('studio.changes.created', '已新增') : localize('studio.changes.modified', '已修改');
		const row = dom.append(list, $('.studio-files-row', { role: 'listitem' }));
		const file = dom.append(row, $<HTMLButtonElement>('button.studio-files-file', { type: 'button', title: uri.fsPath }));
		file.disabled = !!this.content.readOnly;
		const fileLabel = renderChangeFile(file, uri, this.workspace, mixed && item.studioChange ? label : undefined);
		if (uri.scheme !== 'file') { file.title = fileLabel; }
		const fileAction = this.content.readOnly ? fileLabel
			: deleted ? localize('studio.changes.deletedAction', '查看已删除文件 {0} 的对比', fileLabel)
				: item.studioChange ? localize('studio.changes.fileAction', '打开{0}的文件 {1}', label, fileLabel)
					: localize('studio.changes.open', '打开文件 {0}', fileLabel);
		file.setAttribute('aria-label', fileAction);
		this._register(dom.addDisposableListener(file, 'click', (e: MouseEvent) => {
			if (deleted) { this.preview(file, uri.fsPath, e.altKey); return; }
			void this.open(file, localize('studio.changes.fileError', '未能打开 {0}。', fileLabel), async current => {
				// Allow an existing editor (including a deleted, dirty file) to be revealed.
				if (!this.editors.findEditors(uri).length && !(await this.files.stat(uri)).isFile) { return false; }
				if (!current()) { return; }
				return !!await this.editors.openEditor({ resource: uri, options: { pinned: true, ignoreError: true } });
			}, fileLabel);
		}));

		const counts = lineCounts([item]);
		if (this.content.readOnly && !counts) { return; }
		const title = this.content.readOnly ? fileLabel : localize('studio.changes.compare', '查看 {0} 的变更对比', fileLabel);
		const diff = dom.append(row, $<HTMLButtonElement>('button.studio-files-diff', { type: 'button', title, 'aria-label': title }));
		diff.disabled = !!this.content.readOnly;
		if (counts) {
			renderCounts(diff, counts);
			diff.setAttribute('aria-label', localize('studio.changes.counts', '{0}，增加 {1} 行，删除 {2} 行', title, counts.added, counts.removed));
			if (!this.content.readOnly) { dom.append(diff, $('span.studio-files-compare', undefined, localize('studio.changes.diff', '对比'))); }
		} else {
			dom.append(diff, $('span', undefined, localize('studio.changes.compareShort', '查看对比')));
		}
		this._register(dom.addDisposableListener(diff, 'click', (e: MouseEvent) => this.preview(diff, uri.fsPath, e.altKey)));
	}

	hasSameContent(other: IChatRendererContent): boolean {
		return other === this.content;
	}

	addDisposable(disposable: IDisposable): void { this._register(disposable); }
}
