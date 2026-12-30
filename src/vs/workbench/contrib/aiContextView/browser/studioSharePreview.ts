/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, isHTMLElement } from '../../../../base/browser/dom.js';
import { CancellationTokenSource, type CancellationToken } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { validArtifactBytes } from '../../../../platform/ai/common/artifactVersions.js';
import { deletedShareSource, shareLabels } from '../../../../platform/ai/common/shareDocument.js';
import { IStudioShareService, type StudioShareDraft, type StudioShareItem, type StudioSharePhase } from '../../../../platform/ai/common/studioShare.js';
import { ByteSize } from '../../../../platform/files/common/files.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import './media/studioSharePreview.css';

const phases: Record<StudioSharePhase, string> = { preparing: '正在准备已选内容…', writing: '正在写入本机文件…', verifying: '正在核对导出文件…' };
const previewLimit = 900;

function icon(name: string) {
	return $('span.codicon.codicon-' + name, { 'aria-hidden': 'true' });
}

function button(parent: HTMLElement, name: string, label: string) {
	return append(parent, $<HTMLButtonElement>('button.studio-share-' + name, { type: 'button' }, label));
}

function deleted(item: StudioShareItem): boolean {
	return item.kind === 'reference' && item.source === deletedShareSource;
}

function included(item: StudioShareItem): boolean {
	return !!item.source || item.selected && !item.disabled;
}

/** Show only the share service's redacted items. No chat model or original file is rendered here. */
export class StudioSharePreview extends Disposable {
	private readonly dialog = $<HTMLDialogElement>('dialog.studio-share-preview', { 'aria-label': '导出会话' });
	private readonly header = append(this.dialog, $('header.studio-share-head'));
	private readonly close: HTMLButtonElement;
	private readonly switcher = append(this.dialog, $('.studio-share-switch', { role: 'group', 'aria-label': '导出视图' }));
	private readonly showChoices = button(this.switcher, 'show-choices', '选择内容');
	private readonly showPreview = button(this.switcher, 'show-preview', '导出预览');
	private readonly main = append(this.dialog, $('.studio-share-main'));
	private readonly choices = append(this.main, $('section.studio-share-choices', { id: generateUuid(), 'aria-label': '选择内容' }));
	private readonly document = append(this.main, $('section.studio-share-document', { id: generateUuid(), 'aria-label': '导出预览', tabindex: '0' }));
	private readonly footer = append(this.dialog, $('footer.studio-share-footer'));
	private readonly notice = append(this.footer, $('.studio-share-notice', { role: 'status', 'aria-atomic': 'true' }));
	private readonly picker = append(this.footer, $('label.studio-share-picker'));
	private readonly format = append(this.picker, $<HTMLSelectElement>('select.studio-share-format', { 'aria-label': '导出格式' },
		$('option', { value: 'zip' }, '离线分享包 (.zip)'), $('option', { value: 'html' }, '可读记录 (.html)')));
	private readonly save = button(this.footer, 'save', '保存到本机…');
	private readonly cancel = button(this.footer, 'cancel', '取消');
	private readonly images = this._register(new DisposableStore());
	private readonly collapsed = new Set<number>();
	private readonly expanded = new Set<string>();
	private readonly focusable = new Map<string, HTMLElement>();
	private readonly articles = new Map<string, HTMLElement>();
	private draft?: StudioShareDraft;
	private pending?: CancellationTokenSource;
	private saving = false;
	private lastChoice?: string;

	constructor(
		sessionId: string,
		onClose: () => void,
		@IStudioShareService service: IStudioShareService,
		@IWorkbenchLayoutService layout: IWorkbenchLayoutService,
	) {
		super();
		const hint = generateUuid();
		this.dialog.setAttribute('aria-describedby', hint);
		append(this.header, icon('export'));
		append(this.header, $('.studio-share-title', {}, $('h2', {}, '导出会话'),
			$('p', { id: hint }, '仅保存到本机。自动脱敏可能有遗漏，请核对文字和图片。')));
		const close = this.close = button(this.header, 'close', '');
		close.setAttribute('aria-label', '关闭导出');
		append(close, icon('close'));
		this.showChoices.setAttribute('aria-controls', this.choices.id);
		this.showPreview.setAttribute('aria-controls', this.document.id);
		this.showChoices.onclick = () => this.showPanel(false);
		this.showPreview.onclick = () => {
			this.showPanel(true);
			if (this.lastChoice) { this.reveal(this.lastChoice); }
		};
		this.showPanel(false);
		append(this.picker, icon('chevron-down'));
		this.save.onclick = () => this.saveFile();
		this.cancel.onclick = () => this.cancelPending();
		const dismiss = () => {
			if (this.saving) { this.cancelPending(); } else { this.dispose(); }
		};
		close.onclick = dismiss;
		this._register(addDisposableListener(this.dialog, 'keydown', event => {
			event.stopPropagation();
			if (event.isComposing) { return; }
			if (event.key === 'Escape') { event.preventDefault(); dismiss(); return; }
			// On macOS a page key can otherwise target the outer workbench.
			// Page the focused reader only, leaving form controls and shortcuts alone.
			if (event.target !== this.document || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) { return; }
			const page = Math.max(1, this.document.clientHeight - 32);
			switch (event.key) {
				case 'Home': this.document.scrollTop = 0; break;
				case 'End': this.document.scrollTop = this.document.scrollHeight; break;
				case 'PageDown': this.document.scrollTop += page; break;
				case 'PageUp': this.document.scrollTop -= page; break;
				default: return;
			}
			event.preventDefault();
		}));
		this._register(addDisposableListener(this.dialog, 'cancel', event => { event.preventDefault(); dismiss(); }));
		this._register(addDisposableListener(this.main, 'focusin', event => {
			if (isHTMLElement(event.target)) { this.showPanel(this.document.contains(event.target)); }
		}));
		this._register(toDisposable(() => {
			this.pending?.cancel();
			this.dialog.close();
			this.dialog.remove();
			onClose();
		}));
		append(layout.activeContainer, this.dialog);
		this.dialog.showModal();
		close.focus();
		void this.run('正在准备导出预览…', async token => {
			const draft = await service.prepare(sessionId, token);
			if (token.isCancellationRequested || this._store.isDisposed) { draft.dispose(); return; }
			this.draft = this._register(draft);
			this._register(draft.onDidChange(() => {
				this.render(draft);
				if (!this.pending && !draft.invalid) { this.notice.textContent = '来源有变化，预览已更新。'; }
			}));
			this.render(draft);
			if (this.dialog.ownerDocument.activeElement === close) {
				const first = draft.items.find(item => !item.disabled && !deleted(item));
				if (first) { this.focusable.get('choice:' + first.id)?.focus({ preventScroll: true }); }
			}
		});
	}

	private showPanel(preview: boolean): void {
		this.main.dataset.panel = preview ? 'preview' : 'choices';
		this.showChoices.setAttribute('aria-pressed', String(!preview));
		this.showPreview.setAttribute('aria-pressed', String(preview));
	}

	private render(draft: StudioShareDraft): void {
		const active = this.dialog.ownerDocument.activeElement;
		const key = isHTMLElement(active) ? active.dataset.focus : undefined;
		const turn = isHTMLElement(active) && this.choices.contains(active) ? active.parentElement?.dataset.turn : undefined;
		const scroll = [this.choices.scrollTop, this.document.scrollTop];
		this.images.clear();
		this.focusable.clear();
		this.articles.clear();
		this.choices.replaceChildren();
		this.document.replaceChildren();
		if (draft.invalid) {
			this.pending?.cancel();
			this.notice.textContent = draft.invalid;
			this.updateButtons();
			if (this.dialog.open) { this.close.focus({ preventScroll: true }); }
			return;
		}
		const turns = new Map<number, StudioShareItem[]>();
		const visible = new Map<string, StudioShareItem>();
		for (const item of draft.items) {
			const turn = turns.get(item.turn);
			if (turn) { turn.push(item); } else { turns.set(item.turn, [item]); }
			if (included(item)) { visible.set(item.id, item); }
		}
		const count = draft.items.filter(item => item.selected && !deleted(item)).length;
		const heading = append(this.choices, $('.studio-share-heading', {}, $('h3', {}, '选择内容'), $('span', {}, `已勾选 ${count} 项`)));
		const total = visible.size > count ? `${visible.size} 项 · 含 ${visible.size - count} 条来源说明` : `${visible.size} 项`;
		append(this.document, $('.studio-share-heading', {}, $('h3', {}, '导出预览'), $('span', {}, total)));
		const groups = new Map<number, HTMLDetailsElement>();
		const toggle = turns.size > 1 ? button(heading, 'fold', '') : undefined;
		const updateFold = () => {
			if (!toggle) { return; }
			const open = [...groups.values()].some(group => group.open);
			toggle.textContent = open ? '全部收起' : '全部展开';
			toggle.setAttribute('aria-label', open ? '收起全部轮次' : '展开全部轮次');
		};
		if (toggle) {
			this.track(toggle, 'fold');
			toggle.onclick = () => {
				const expand = ![...groups.values()].some(group => group.open);
				for (const [turn, group] of groups) {
					group.open = expand;
					if (expand) { this.collapsed.delete(turn); } else { this.collapsed.add(turn); }
				}
				this.choices.scrollTop = 0;
				updateFold();
			};
		}
		if (draft.items.some(item => item.kind === 'reference')) {
			append(this.choices, $('p.studio-share-hint', {}, '引用默认只列来源，勾选后附上正文。'));
		}
		if (!turns.size) { append(this.choices, $('p.studio-share-empty', {}, '当前会话暂无可导出的内容。')); }
		if (!visible.size) { append(this.document, $('p.studio-share-empty', {}, '勾选想要保留的内容后，即可在这里预览。')); }
		for (const [turn, items] of turns) {
			const title = `第 ${turn} 轮`;
			const group = append(this.choices, $<HTMLDetailsElement>('details.studio-share-turn', { 'data-turn': turn }));
			groups.set(turn, group);
			group.open = !this.collapsed.has(turn);
			group.ontoggle = () => {
				if (!group.isConnected || group.open !== this.collapsed.has(turn)) { return; }
				if (group.open) { this.collapsed.delete(turn); } else { this.collapsed.add(turn); }
				updateFold();
			};
			const status = items.find(item => item.kind === 'status')?.text.split(' · ', 1)[0];
			const subject = items.find(item => item.kind === 'request')?.text.slice(0, 64).replace(/\s+/g, ' ').trim();
			const info = $('span.studio-share-turn-title', {}, $('strong', {}, title));
			if (status) { append(info, $('span', {}, status)); }
			if (subject) { append(info, $('small', {}, subject)); }
			const checked = items.filter(item => item.selected && !deleted(item)).length;
			const summary = append(group, $('summary', {}, icon('chevron-right'), info, $('span', {}, `${checked} / ${items.length}`)));
			summary.setAttribute('aria-label', [title, status, subject, `已勾选 ${checked} 项，共 ${items.length} 项`].filter(Boolean).join('，'));
			this.track(summary, 'turn:' + turn);
			for (const item of items) { this.addChoice(group, item); }
			const selected = items.filter(item => visible.has(item.id));
			if (selected.length) {
				append(this.document, $('h4', {}, title));
				for (const item of selected) { this.addArticle(item, visible); }
			}
		}
		updateFold();
		this.updateButtons();
		this.choices.scrollTop = scroll[0];
		this.document.scrollTop = scroll[1];
		if (key && this.dialog.open) {
			const target = this.focusable.get(key);
			if (target && !target.hasAttribute('disabled') && target.getClientRects().length) {
				target.focus({ preventScroll: true });
			} else {
				// A permanently deleted reference disables its checkbox. Keep focus
				// in its own turn, even when the preview column is hidden.
				const fallback = turn ? this.focusable.get('turn:' + turn) : this.document;
				const next = fallback?.getClientRects().length ? fallback : this.close;
				next.focus({ preventScroll: true });
				next.scrollIntoView({ block: 'nearest' });
			}
		}
	}

	private track(element: HTMLElement, key: string): void {
		element.dataset.focus = key;
		this.focusable.set(key, element);
	}

	private addChoice(parent: HTMLElement, item: StudioShareItem): void {
		const row = append(parent, $('label.studio-share-choice', { 'data-id': item.id, 'data-kind': item.kind, 'data-turn': item.turn }));
		const input = append(row, $<HTMLInputElement>('input', { type: 'checkbox' }));
		const removed = deleted(item);
		input.checked = item.selected && !removed;
		input.disabled = !!item.disabled || removed;
		this.track(input, 'choice:' + item.id);
		const info = append(row, $('span.studio-share-info'));
		if (removed) { append(info, $('span', {}, deletedShareSource)); return; }
		append(info, $('span', {}, item.label));
		if (item.source) { append(info, $('small', {}, item.source)); }
		const meta: string[] = [];
		if (item.kind === 'reference') { meta.push('附上引用正文'); }
		if (item.kind === 'attachment' || item.kind === 'artifact' || item.kind === 'diff') { meta.push(shareLabels[item.kind]); }
		if (item.bytes !== undefined && (item.kind === 'attachment' || item.kind === 'artifact')) { meta.push(ByteSize.formatSize(item.bytes)); }
		if (item.redacted) { meta.push('已脱敏'); }
		if (meta.length) { append(info, $('small', {}, meta.join(' · '))); }
		if (item.issue) { append(info, $('small.studio-share-issue', {}, item.issue)); }
		input.setAttribute('aria-label', [`第 ${item.turn} 轮`, item.label, item.source, ...meta, item.issue].filter(Boolean).join('，'));
		input.onchange = () => {
			const draft = this.draft;
			const selected = input.checked;
			if (!draft || this.pending || draft.invalid) { input.checked = item.selected; return; }
			void this.run('正在更新预览…', async token => {
				try {
					await draft.setSelected(item.id, selected, token);
					if (token.isCancellationRequested || this._store.isDisposed) { return; }
					this.lastChoice = item.id;
					this.reveal(item.id);
					return draft.items.find(entry => entry.id === item.id)?.issue;
				} finally {
					if (input.isConnected) { input.checked = !!draft.items.find(entry => entry.id === item.id)?.selected; }
				}
			});
		};
	}

	private reveal(id: string, focus = false): void {
		const target = this.articles.get(id);
		if (!target || !target.getClientRects().length) { return; }
		if (focus) { target.focus({ preventScroll: true }); }
		target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	private addArticle(item: StudioShareItem, visible: ReadonlyMap<string, StudioShareItem>): void {
		const article = append(this.document, $('article', { 'data-id': item.id, 'data-kind': item.kind, 'data-turn': item.turn, tabindex: '-1' }));
		this.articles.set(item.id, article);
		this.track(article, 'article:' + item.id);
		if (deleted(item)) { append(article, $('p', {}, deletedShareSource)); return; }
		append(article, $('h5', {}, item.label));
		if (item.source) { append(article, $('p.studio-share-source', {}, item.source)); }
		if (!item.selected || item.disabled) { return; }
		if (item.text) {
			const text = append(article, $('pre.studio-share-text'));
			const long = item.text.length > previewLimit || item.text.split('\n', 13).length > 12;
			if (long) {
				const toggle = button(article, 'expand', '');
				text.id = generateUuid();
				toggle.setAttribute('aria-controls', text.id);
				this.track(toggle, 'expand:' + item.id);
				const update = () => {
					const expanded = this.expanded.has(item.id);
					text.textContent = expanded ? item.text : item.text.slice(0, previewLimit).split('\n', 12).join('\n') + '…';
					toggle.textContent = expanded ? '收起全文' : '展开全文';
					toggle.setAttribute('aria-label', `${toggle.textContent} · 第 ${item.turn} 轮 · ${item.label}`);
					toggle.setAttribute('aria-expanded', String(expanded));
				};
				toggle.onclick = () => {
					if (this.expanded.has(item.id)) { this.expanded.delete(item.id); } else { this.expanded.add(item.id); }
					update();
					if (!this.expanded.has(item.id)) { this.reveal(item.id); }
				};
				update();
			} else { text.textContent = item.text; }
		}
		if (item.image) {
			const { mime, data } = item.image;
			if (validArtifactBytes('image', mime, data)) {
				const url = URL.createObjectURL(new Blob([new Uint8Array(data.buffer)], { type: mime }));
				this.images.add(toDisposable(() => URL.revokeObjectURL(url)));
				const image = $<HTMLImageElement>('img.studio-share-image', { alt: item.label, draggable: 'false' });
				image.onerror = () => image.replaceWith($('p.studio-share-issue', {}, '图片无法预览，请核对原图。'));
				image.src = url;
				append(article, image);
			} else { append(article, $('p.studio-share-issue', {}, '图片格式或尺寸不支持预览。')); }
		}
		for (const id of item.links ?? []) {
			const target = visible.get(id);
			if (!target || deleted(target)) { continue; }
			const link = button(article, 'link', '查看 ' + target.label);
			this.track(link, 'link:' + item.id + ':' + id);
			link.onclick = () => this.reveal(id, true);
		}
	}

	private updateButtons(): void {
		const ready = this.draft && !this.draft.invalid && this.draft.items.some(included);
		this.save.disabled = !!this.pending || !ready;
		this.format.disabled = !!this.pending || !ready;
		this.cancel.hidden = !this.pending || !this.draft;
		this.save.hidden = this.saving;
		this.choices.setAttribute('aria-busy', String(!!this.pending));
	}

	private cancelPending(): void {
		if (this.pending) {
			this.notice.textContent = '正在取消…';
			this.pending.cancel();
		}
	}

	private async run(message: string, operation: (token: CancellationToken) => Promise<string | undefined | void>): Promise<void> {
		if (this.pending) { return; }
		const pending = this.pending = new CancellationTokenSource();
		this.notice.textContent = message;
		this.updateButtons();
		try {
			const result = await operation(pending.token);
			if (!this._store.isDisposed && !this.draft?.invalid) {
				this.notice.textContent = result || (pending.token.isCancellationRequested ? '已取消。' : '');
			}
		} catch (error) {
			if (!this._store.isDisposed && !this.draft?.invalid) {
				this.notice.textContent = isCancellationError(error) ? '已取消。' : error instanceof Error ? error.message : '无法准备导出，请重试。';
			}
		} finally {
			this.pending = undefined;
			pending.dispose();
			if (!this._store.isDisposed) {
				const focus = this.saving || this.dialog.ownerDocument.activeElement === this.cancel;
				this.saving = false;
				this.updateButtons();
				if (focus) { (this.save.disabled ? this.close : this.save).focus({ preventScroll: true }); }
			}
		}
	}

	private saveFile(): void {
		const draft = this.draft;
		if (!draft || draft.invalid || this.pending) { return; }
		const format = this.format.value === 'html' ? 'html' : 'zip';
		this.saving = true;
		void this.run('请选择保存位置…', async token => {
			// Temporarily release modality so the workbench's own save picker can take focus.
			this.dialog.close();
			const reopen = () => {
				if (!this._store.isDisposed && !this.dialog.open) { this.dialog.showModal(); this.cancel.focus(); }
			};
			try {
				const result = await draft.save(format, token, phase => {
					if (this._store.isDisposed || token.isCancellationRequested) { return; }
					reopen();
					this.notice.textContent = phases[phase];
				});
				return result ? `已保存并验证 ${result.name} · ${ByteSize.formatSize(result.bytes)}` : '已取消保存。';
			} finally { reopen(); }
		});
	}
}
