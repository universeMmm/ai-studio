/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { extname } from '../../../../base/common/path.js';
import { basename, isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { linesDiffComputers } from '../../../../editor/common/diff/linesDiffComputers.js';
import { artifactLocation } from '../../../../platform/ai/common/artifactVersions.js';
import { IStudioArtifacts, type StudioArtifact } from '../../../../platform/ai/common/studioArtifacts.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ByteSize, IFileService } from '../../../../platform/files/common/files.js';
import { DEFAULT_EDITOR_ASSOCIATION } from '../../../common/editor.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import './media/studioArtifactPreview.css';

export function artifactPath(item: StudioArtifact): string {
	if (!item.relativePath) { return item.name; }
	const folder = item.root && basename(URI.parse(item.root));
	return folder ? folder + '/' + item.relativePath : item.relativePath;
}

export function artifactIcon(item: StudioArtifact): string {
	return item.kind === 'image' ? 'file-media' : item.kind === 'markdown' ? 'markdown' : 'file-text';
}

function button(parent: HTMLElement, name: string, text: string): HTMLButtonElement {
	return append(parent, $<HTMLButtonElement>('button.studio-artifact-' + name, { type: 'button' }, text));
}

function picker(parent: HTMLElement, name: string, label: string): HTMLSelectElement {
	const field = append(parent, $('label.studio-artifact-picker'));
	const select = append(field, $<HTMLSelectElement>('select.studio-artifact-' + name, { 'aria-label': label }));
	append(field, $('span.codicon.codicon-chevron-down', { 'aria-hidden': 'true' }));
	return select;
}

const maxPreviewCharacters = 128 * 1024;
const maxCompareCharacters = 32 * 1024;
const maxCompareLines = 1500;

interface TextPreview {
	readonly pre: HTMLElement;
	readonly text: string;
}

// Keep short files readable in full, including unchanged context on both sides.
function compareText(before: TextPreview, after: TextPreview): string {
	if (Math.max(before.text.length, after.text.length) > maxCompareCharacters) { return '内容较长，仅并排预览'; }
	const left = before.text.split(/\r\n|\n|\r/);
	const right = after.text.split(/\r\n|\n|\r/);
	if (Math.max(left.length, right.length) > maxCompareLines) { return '行数较多，仅并排预览'; }
	const diff = linesDiffComputers.getDefault().computeDiff(left, right, {
		maxComputationTimeMs: 50, ignoreTrimWhitespace: false, computeMoves: false
	});
	if (diff.hitTimeout) { return '比对超时，仅并排预览'; }
	if (!diff.changes.length) { return '文本相同，文件字节不同'; }
	for (const side of ['original', 'modified'] as const) {
		const { pre, text } = side === 'original' ? before : after;
		const starts = [0];
		for (const match of text.matchAll(/\r\n|\n|\r/g)) { starts.push(match.index + match[0].length); }
		pre.replaceChildren();
		let next = 0;
		for (const change of diff.changes) {
			const { startLineNumber, endLineNumberExclusive, isEmpty } = change[side];
			if (isEmpty) { continue; }
			const start = starts[startLineNumber - 1];
			if (next < start) { pre.append(text.slice(next, start)); }
			next = starts[endLineNumberExclusive - 1] ?? text.length;
			append(pre, $('mark.studio-artifact-' + side, {}, text.slice(start, next)));
		}
		if (next < text.length) { pre.append(text.slice(next)); }
	}
	return `${diff.changes.length} 处差异`;
}

/** The archive is always read-only. Only an explicit action opens a live workspace file. */
export class StudioArtifactPreview extends Disposable {
	private readonly content = this._register(new MutableDisposable<DisposableStore>());
	private readonly dialog = $<HTMLDialogElement>('dialog.studio-artifact-preview');
	private readonly header = append(this.dialog, $('header'));
	private readonly toolbar = append(this.dialog, $('.studio-artifact-toolbar'));
	private readonly version = picker(this.toolbar, 'version', '预览版本');
	private readonly compare = button(this.toolbar, 'compare', '对比版本');
	private readonly base = picker(this.toolbar, 'base', '对照版本');
	private readonly summary = append(this.toolbar, $('span.studio-artifact-summary', { role: 'status' }));
	private readonly panes = append(this.dialog, $('.studio-artifact-panes'));
	private readonly source = append(this.dialog, $('.studio-artifact-source', { role: 'status' }));
	private readonly notice = append(this.dialog, $('.studio-artifact-notice', { role: 'status' }));
	private readonly footer = append(this.dialog, $('footer'));
	private readonly remove = button(this.footer, 'remove', '清除副本');
	private readonly open = button(this.footer, 'open', '打开当前文件');
	private readonly save = button(this.footer, 'export', '导出副本');
	private readonly confirmation = append(this.dialog, $('footer.studio-artifact-confirmation', { hidden: true }));
	private readonly question = append(this.confirmation, $('span', { role: 'alert' }));
	private readonly cancel = button(this.confirmation, 'cancel', '取消');
	private readonly confirm = button(this.confirmation, 'confirm', '确认清除');
	private versions: StudioArtifact[] = [];
	private comparing = false;
	private busy = false;

	constructor(
		private item: StudioArtifact,
		private readonly turns: ReadonlyMap<string, number>,
		restoreFocus: () => void,
		@IStudioArtifacts private readonly artifacts: IStudioArtifacts,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IFileService private readonly files: IFileService,
		@IWorkingCopyService private readonly copies: IWorkingCopyService,
		@IEditorService private readonly editors: IEditorService,
		@IWorkbenchLayoutService layout: IWorkbenchLayoutService,
	) {
		super();
		this.dialog.setAttribute('aria-label', '任务产物预览 · ' + item.name);
		const path = artifactPath(item);
		append(this.header, $('span.codicon.codicon-' + artifactIcon(item), { 'aria-hidden': 'true' }));
		append(this.header, $('.studio-artifact-info', {}, $('h2', {}, $('bdi', {}, item.name)), $('small', { title: path }, path === item.name ? '只读预览' : path)));
		const close = button(this.header, 'close', '');
		close.setAttribute('aria-label', '关闭预览');
		append(close, $('span.codicon.codicon-close', { 'aria-hidden': 'true' }));
		this._register(toDisposable(() => {
			this.dialog.close();
			this.dialog.remove();
			this.panes.replaceChildren();
			restoreFocus();
		}));
		const dismiss = () => {
			if (this.busy) { return; }
			if (!this.confirmation.hidden) { this.confirmRemoval(false); } else { this.dispose(); }
		};
		this._register(addDisposableListener(this.dialog, 'keydown', event => {
			event.stopPropagation();
			if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); dismiss(); }
		}));
		this._register(addDisposableListener(this.dialog, 'cancel', event => { event.preventDefault(); dismiss(); }));
		close.onclick = dismiss;
		this.version.onchange = () => {
			const version = this.versions.find(entry => entry.version === Number(this.version.value));
			if (version) { this.item = version; this.render(); }
		};
		this.compare.onclick = () => { this.comparing = !this.comparing; this.render(); };
		this.base.onchange = () => this.render();
		this.open.onclick = () => void this.run(() => this.openCurrent());
		this.save.onclick = () => void this.run(() => this.exportVersion());
		this.remove.onclick = () => { if (!this.busy) { this.confirmRemoval(true); } };
		this.cancel.onclick = () => { if (!this.busy) { this.confirmRemoval(false); } };
		this.confirm.onclick = () => void this.run(async () => {
			await this.artifacts.remove(this.item);
			this.dispose();
		});
		this._register(this.artifacts.onDidChange(() => {
			if (!this.busy) { this.updateVersions(); }
		}));
		this.updateVersions();
		if (this._store.isDisposed) { return; }
		// Pick one size before first paint. Loading or switching versions must never resize the dialog.
		if (this.versions.every(entry => entry.kind !== 'image' && entry.bytes <= ByteSize.KB)) {
			this.dialog.classList.add('studio-artifact-compact');
		}
		append(layout.activeContainer, this.dialog);
		this.dialog.showModal();
		this.version.focus({ preventScroll: true });
	}

	private updateVersions(): void {
		const versions = this.artifacts.list(this.item.sessionId).filter(entry => entry.id === this.item.id && this.turns.has(entry.requestId));
		// Never replace a vanished version by the latest copy.
		if (!versions.some(entry => entry.key === this.item.key && entry.digest === this.item.digest)) { this.dispose(); return; }
		if (versions.length === this.versions.length && versions.every((entry, index) => entry.key === this.versions[index].key)) { return; }
		this.versions = versions;
		this.version.replaceChildren(...versions.map(entry => $('option', { value: entry.version }, `版本 ${entry.version} · 第 ${this.turns.get(entry.requestId)} 轮`)));
		this.version.value = String(this.item.version);
		this.render();
	}

	private render(): void {
		const scope = this.content.value = new DisposableStore();
		const item = this.item;
		const others = this.versions.filter(entry => entry.key !== item.key);
		const previous = others.find(entry => entry.version === Number(this.base.value)) ?? others.findLast(entry => entry.version < item.version) ?? others[0];
		this.compare.hidden = !previous;
		this.comparing = this.comparing && !!previous;
		this.compare.setAttribute('aria-pressed', String(this.comparing));
		this.base.hidden = !this.comparing;
		this.base.replaceChildren(...others.map(entry => $('option', { value: entry.version }, `对照 v${entry.version}`)));
		if (previous) { this.base.value = String(previous.version); }
		this.panes.classList.toggle('studio-artifact-split', this.comparing);
		this.panes.replaceChildren();
		this.notice.textContent = '';
		this.summary.textContent = '读取中…';
		this.save.disabled = true;
		this.watchSource(scope, item);
		const compared = this.comparing ? previous : undefined;
		const before = compared && this.preview(scope, compared, '对照');
		const after = this.preview(scope, item, compared ? '已选' : '只读');
		void Promise.all([before, after]).then(([left, right]) => {
			if (scope.isDisposed) { return; }
			this.save.disabled = !right;
			if (!compared || !left || !right) { this.summary.textContent = ''; return; }
			this.summary.textContent = compared.digest === item.digest ? '内容相同'
				: left === 'image' || right === 'image' ? '内容不同' : compareText(left, right);
		});
	}

	private async preview(scope: DisposableStore, item: StudioArtifact, label: string): Promise<TextPreview | 'image' | undefined> {
		const pane = append(this.panes, $('section'));
		const caption = append(pane, $('.studio-artifact-caption'));
		append(caption, $('strong', {}, `${label} · v${item.version}`));
		append(caption, $('span', {}, `第 ${this.turns.get(item.requestId)} 轮 · ${ByteSize.formatSize(item.bytes)}`));
		const stamp = new Date(item.createdAt);
		append(caption, $('time', { title: stamp.toLocaleString('zh-CN') }, stamp.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
		const body = append(pane, $('.studio-artifact-content', { tabindex: '0', role: 'region', 'aria-label': `版本 ${item.version} 只读预览` }));
		try {
			const bytes = await this.artifacts.read(item);
			if (scope.isDisposed) { return; }
			if (item.kind === 'image') {
				// read() verifies the digest, image signature and dimensions. No file URL, markup or external resources.
				if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(item.mime)) { throw new Error('该图片格式不支持预览。'); }
				const url = URL.createObjectURL(new Blob([new Uint8Array(bytes.buffer)], { type: item.mime }));
				scope.add(toDisposable(() => URL.revokeObjectURL(url)));
				const image = $<HTMLImageElement>('img.studio-artifact-image', { alt: item.name, src: url, draggable: 'false' });
				try { await image.decode(); } catch { throw new Error('无法解码图片，请检查原文件或选择其他版本。'); }
				if (scope.isDisposed) { return; }
				append(body, image);
				return 'image';
			}
			// Markdown is displayed as source, never as HTML or a clickable link.
			const text = bytes.toString();
			if (text.length > maxPreviewCharacters) { append(caption, $('span', {}, '仅显示开头，导出可查看全文')); }
			const pre = append(body, $('pre.studio-artifact-text', {}, text.slice(0, maxPreviewCharacters)));
			if (!text) { append(body, $('span.studio-artifact-empty', {}, '空文件')); }
			return { pre, text };
		} catch (error) {
			if (!scope.isDisposed) { append(body, $('.studio-artifact-error', { role: 'alert' }, error instanceof Error ? error.message : '无法读取此版本。')); }
			return undefined;
		}
	}

	private watchSource(scope: DisposableStore, item: StudioArtifact): void {
		const uri = item.root && item.relativePath && artifactLocation(item.root, item.relativePath);
		this.open.hidden = !uri;
		this.open.disabled = true;
		if (!uri) { this.source.textContent = '仅保存在本机'; return; }
		const lookup = scope.add(new MutableDisposable<DisposableStore>());
		const check = () => { void this.checkSource(lookup.value = new DisposableStore(), item); };
		const refresh = scope.add(new RunOnceScheduler(check, 150));
		scope.add(this.files.onDidFilesChange(event => { if (event.contains(uri)) { refresh.schedule(); } }));
		scope.add(this.copies.onDidChangeDirty(copy => { if (isEqual(copy.resource, uri)) { refresh.schedule(); } }));
		check();
	}

	private async checkSource(scope: DisposableStore, item: StudioArtifact): Promise<void> {
		this.source.textContent = '正在核对原文件…';
		try {
			const resource = await this.artifacts.source(item);
			if (scope.isDisposed) { return; }
			if (resource) {
				const same = !this.copies.isDirty(resource) && await this.artifacts.sourceMatches(item);
				if (scope.isDisposed) { return; }
				this.source.textContent = same ? '原文件与此版本一致' : '原文件已更改，打开的是工作区当前内容。';
				this.open.disabled = false;
				return;
			}
		} catch { /* The location may have changed since the archive was created. */ }
		if (!scope.isDisposed) { this.sourceUnavailable(item); }
	}

	private sourceUnavailable(item: StudioArtifact): void {
		this.open.disabled = true;
		this.source.textContent = '原文件不可用，请检查工作区中的 ' + artifactPath(item);
	}

	private confirmRemoval(show: boolean): void {
		this.footer.hidden = show;
		this.confirmation.hidden = !show;
		this.toolbar.inert = show;
		this.question.textContent = show ? `清除 v${this.item.version} 的本机副本？此操作无法撤销，不影响原文件。` : '';
		(show ? this.cancel : this.remove).focus();
	}

	private async run(operation: () => Promise<void>): Promise<void> {
		if (this.busy) { return; }
		this.busy = true;
		this.dialog.setAttribute('aria-busy', 'true');
		this.toolbar.inert = true;
		this.notice.textContent = '';
		try { await operation(); }
		catch (error) {
			if (!this._store.isDisposed) { this.notice.textContent = error instanceof Error ? error.message : '操作失败，请重试。'; }
		} finally {
			this.busy = false;
			if (!this._store.isDisposed) {
				this.toolbar.inert = false;
				this.dialog.removeAttribute('aria-busy');
				if (!this.confirmation.hidden) { this.confirmRemoval(false); }
				this.updateVersions();
			}
		}
	}

	private async openCurrent(): Promise<void> {
		const resource = await this.artifacts.source(this.item);
		if (this._store.isDisposed) { return; }
		if (!resource) { this.sourceUnavailable(this.item); return; }
		const pane = await this.editors.openEditor({ resource, options: { pinned: true, override: DEFAULT_EDITOR_ASSOCIATION.id } });
		if (this._store.isDisposed) { return; }
		if (!pane) { throw new Error('无法打开当前文件，请检查工作区中的 ' + artifactPath(this.item)); }
		this.dispose();
		pane.focus();
	}

	private async exportVersion(): Promise<void> {
		const { name, version } = this.item;
		const suffix = extname(name);
		const suggestion = name.slice(0, name.length - suffix.length) + '-v' + version + suffix;
		const directory = await this.dialogs.defaultFilePath(Schemas.file);
		if (this._store.isDisposed) { return; }
		// Workbench file pickers must remain reachable when native dialogs are disabled.
		this.dialog.close();
		let target: URI | undefined;
		try {
			target = await this.dialogs.showSaveDialog({
				title: '导出任务产物 · v' + version, defaultUri: URI.joinPath(directory, suggestion), availableFileSystems: [Schemas.file]
			});
		} finally {
			if (!this._store.isDisposed) { this.dialog.showModal(); this.save.focus(); }
		}
		if (!target || this._store.isDisposed) { return; }
		await this.artifacts.exportVersion(this.item, target);
		this.notice.textContent = `已导出 v${version} · ${basename(target)}`;
	}
}
