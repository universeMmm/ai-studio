/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioProjectMemory.css';
import * as dom from '../../../../base/browser/dom.js';
import { CancellationToken, cancelOnDispose } from '../../../../base/common/cancellation.js';
import { ExpectedError } from '../../../../base/common/errors.js';
import { escapeIcons } from '../../../../base/common/iconLabels.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import type { IProjectMemoryService } from '../../../../platform/ai/browser/projectMemoryService.js';
import { type ProjectMemoryEntry, type ProjectMemorySnapshot, projectMemoryId, validateProjectMemory } from '../../../../platform/ai/common/projectMemoryStore.js';
import type { IFileService } from '../../../../platform/files/common/files.js';
import type { ILabelService } from '../../../../platform/label/common/label.js';
import type { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import type { IWorkspaceContextService, IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import type { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';

interface MemorySection { section: HTMLElement; description: HTMLElement; actions: HTMLElement }
type Draft = { kind: 'write'; entry?: ProjectMemoryEntry; text: string } | { kind: 'remove'; entry: ProjectMemoryEntry };

// A session title can come from a different project in the same conversation.
// Only show the confirmed source identifier, without opening any chat history.
function sourceId(source: string): string {
	try {
		const id = LocalChatSessionUri.parseLocalSessionId(URI.parse(source));
		if (id && /^[\w-]+$/.test(id)) { return id; }
	} catch { /* Older records can carry a bare ID. */ }
	return source;
}

/** Keep one draft bound to the project and revision the user actually saw. */
export class StudioProjectMemory extends Disposable {
	private readonly controls = this._register(new DisposableStore());
	private readonly pending = this._register(new DisposableStore());
	private readonly open: HTMLButtonElement;
	private readonly panel: HTMLElement;
	private readonly status: HTMLElement;
	private folder?: IWorkspaceFolder;
	private snapshot?: ProjectMemorySnapshot;
	private draft?: Draft;
	private input?: HTMLTextAreaElement;
	private busy = false;
	private stale = false;

	constructor(
		private readonly host: MemorySection,
		private readonly memories: IProjectMemoryService,
		private readonly workspace: IWorkspaceContextService,
		private readonly trust: IWorkspaceTrustManagementService,
		private readonly files: IFileService,
		private readonly labels: ILabelService,
		private readonly quickInput: IQuickInputService,
	) {
		super();
		this.panel = dom.append(host.section, dom.$('div.studio-memory-panel', { id: generateUuid() }));
		this.open = dom.append(host.actions, dom.$<HTMLButtonElement>('button.studio-settings-action.studio-memory-open', { type: 'button', 'aria-controls': this.panel.id }));
		this.status = dom.append(host.section, dom.$('div.studio-memory-status', { role: 'status', id: generateUuid() }));
		this._register(dom.addDisposableListener(this.open, 'click', () => {
			if (this.busy || this.draft) { return; }
			if (this.folder) { this.reset(); } else { this.choose(); }
		}));
		this._register(dom.addDisposableListener(this.panel, 'keydown', event => {
			if (event.isComposing || !this.draft || event.key !== 'Escape') { return; }
			event.preventDefault();
			event.stopPropagation();
			if (!this.busy) { this.cancel(); }
		}));
		this._register(workspace.onDidChangeWorkspaceFolders(() => this.reset()));
		this._register(trust.onDidChangeTrust(() => this.reset()));
		this._register(memories.onDidChange(root => {
			// Never rebase an edit or a pending deletion behind the user's back.
			if (!this.folder || !isEqual(root, this.folder.uri) || this.busy) { return; }
			if (this.draft) { this.stale = true; } else { this.load(this.folder); }
		}));
		this.reset();
	}

	private projects(): IWorkspaceFolder[] {
		return this.workspace.getWorkspace().folders.filter(folder => folder.uri.scheme === 'file' && !folder.uri.authority);
	}

	focus(): void {
		if (dom.isAncestorOfActiveElement(this.panel)) { return; }
		const target = this.input ?? (this.open.disabled ? this.host.section : this.open);
		target.focus({ preventScroll: true });
	}

	reset(): void {
		this.pending.clear();
		this.busy = false;
		this.stale = false;
		this.panel.removeAttribute('aria-busy');
		this.open.removeAttribute('aria-busy');
		this.folder = this.snapshot = this.draft = undefined;
		const available = this.projects().length > 0;
		this.host.description.textContent = !available ? localize('studio.memory.noProject', '打开本地项目后，即可保存项目约定。')
			: !this.trust.isWorkspaceTrusted() ? localize('studio.memory.untrusted', '信任工作区后，才能查看和管理项目记忆。')
				: localize('studio.memory.about', '约定保存在本机，可随本项目的后续请求发送给模型。');
		this.render();
	}

	/** Inspector links carry an opaque identity. Never accept a path or read other projects' entries. */
	reveal(projectId: string): void {
		if (this.draft) {
			this.status.textContent = localize('studio.memory.finish', '请先完成或取消当前修改，再切换项目。');
			return;
		}
		this.reset();
		this.choose(projectId);
	}

	private choose(projectId?: string): void {
		this.run(async token => {
			const folders = this.projects();
			let folder: IWorkspaceFolder | undefined;
			if (projectId !== undefined) {
				const ids = await Promise.all(folders.map(item => projectMemoryId(this.files, item.uri).catch(() => undefined)));
				if (token.isCancellationRequested) { return; }
				folder = folders.find((_, index) => ids[index] === projectId);
				if (!folder) { throw new ExpectedError(localize('studio.memory.notFound', '当前工作区找不到原项目，请重新选择。')); }
			} else {
				folder = folders.length === 1 ? folders[0] : (await this.quickInput.pick(folders.map(item => ({
					label: escapeIcons(item.name), description: escapeIcons(this.labels.getUriLabel(item.uri)), folder: item,
				})), { title: localize('studio.memory.select', '选择要管理记忆的项目'), matchOnDescription: true }, token))?.folder;
			}
			if (!folder || token.isCancellationRequested) { return; }
			this.folder = folder;
			this.snapshot = undefined;
			this.render();
			await this.read(folder, token, projectId);
		});
	}

	private load(folder: IWorkspaceFolder): void {
		this.run(token => this.read(folder, token, this.snapshot?.projectId));
	}

	private async read(folder: IWorkspaceFolder, token: CancellationToken, expected?: string): Promise<void> {
		const latest = await this.memories.read(folder.uri);
		if (token.isCancellationRequested) { return; }
		if (expected && latest.projectId !== expected) {
			this.reset();
			this.status.textContent = localize('studio.memory.changedProject', '项目位置已变化，请重新选择。');
			return;
		}
		this.snapshot = latest;
		this.stale = false;
		// Refresh is explicit when editing. Keep the text and show what changed before another save.
		if (this.draft?.kind === 'remove') { this.draft = undefined; }
		this.render(this.draft ? 'input' : undefined);
	}

	private run(operation: (token: CancellationToken) => Promise<void>): void {
		if (this.busy || this._store.isDisposed || !this.projects().length || !this.trust.isWorkspaceTrusted()) { return; }
		this.busy = true;
		this.status.textContent = '';
		this.panel.setAttribute('aria-busy', 'true');
		this.open.setAttribute('aria-busy', 'true');
		const token = cancelOnDispose(this.pending);
		const input = this.input;
		if (input) { input.readOnly = true; }
		void operation(token).catch(error => {
			if (token.isCancellationRequested) { return; }
			this.stale = true;
			this.render();
			const message = error instanceof ExpectedError ? error.message : localize('studio.memory.failure', '暂时无法访问项目记忆，请稍后重试。');
			this.status.append(dom.$('span.studio-memory-error', undefined, message));
			const folder = this.folder;
			if (folder) {
				this.button(this.status, 'reload', localize('studio.memory.reload', '重新加载'), () => this.load(folder));
			}
		}).finally(() => {
			if (token.isCancellationRequested) { return; }
			this.busy = false;
			this.pending.clear();
			this.panel.removeAttribute('aria-busy');
			this.open.removeAttribute('aria-busy');
			if (input) { input.readOnly = false; }
		});
	}

	private submit(): void {
		const { folder, draft, snapshot } = this;
		if (!folder || !draft || !snapshot || this.busy) { return; }
		if (draft.kind === 'write') {
			const issue = validateProjectMemory(draft.text);
			if (issue) {
				dom.reset(this.status, dom.$('span.studio-memory-error', undefined, issue));
				this.input?.setAttribute('aria-invalid', 'true');
				this.input?.focus();
				return;
			}
		}
		this.run(async token => {
			const result = draft.kind === 'remove'
				? await this.memories.remove(folder.uri, snapshot.revision, draft.entry.id)
				: await this.memories.save(folder.uri, snapshot.revision, { text: draft.text, id: snapshot.entries.find(entry => entry.id === draft.entry?.id)?.id });
			if (token.isCancellationRequested) { return; }
			this.snapshot = result;
			this.stale = false;
			this.draft = undefined;
			this.render('add');
			this.status.textContent = draft.kind === 'remove' ? localize('studio.memory.removed', '已删除这条记忆。') : localize('studio.memory.saved', '已保存，下次发送时生效。');
		});
	}

	private cancel(): void {
		const current = this.draft;
		this.draft = undefined;
		this.render(current?.entry ? current.kind === 'remove' ? 'delete' : 'edit' : 'add', current?.entry);
		if (this.stale && this.folder) { this.load(this.folder); }
	}

	private button(parent: HTMLElement, name: string, text: string, action: () => void): HTMLButtonElement {
		const button = dom.append(parent, dom.$<HTMLButtonElement>('button.studio-memory-action.studio-memory-' + name, { type: 'button' }, text));
		this.controls.add(dom.addDisposableListener(button, 'click', () => { if (!this.busy) { action(); } }));
		return button;
	}

	private render(focus?: string, target?: ProjectMemoryEntry): void {
		const { folder, snapshot, draft } = this;
		const active = dom.isAncestorOfActiveElement(this.panel);
		this.controls.clear();
		this.input = undefined;
		dom.clearNode(this.panel);
		this.status.textContent = '';
		this.host.section.append(this.status);
		this.open.textContent = folder ? localize('studio.memory.close', '收起') : localize('studio.memory.open', '管理记忆');
		this.open.disabled = !!draft || !this.projects().length || !this.trust.isWorkspaceTrusted();
		this.open.setAttribute('aria-expanded', String(!!folder));
		this.panel.hidden = !folder;
		if (!folder) {
			if (active) { (this.open.disabled ? this.host.section : this.open).focus(); }
			return;
		}
		const header = dom.append(this.panel, dom.$('div.studio-memory-header'));
		const project = dom.append(header, dom.$('div.studio-memory-project'));
		dom.append(project, dom.$('strong', undefined, folder.name));
		const path = this.labels.getUriLabel(folder.uri);
		dom.append(project, dom.$('div.studio-memory-path', { title: path, 'aria-label': path, role: 'group' }, dom.$('bdi', { dir: 'ltr', 'aria-hidden': 'true' }, path)));
		if (!draft && this.projects().length > 1) { this.button(header, 'switch', localize('studio.memory.switch', '切换项目'), () => this.choose()); }
		if (!snapshot) { return; }

		const add = !draft && this.button(header, 'add', localize('studio.memory.add', '新增记忆'), () => {
			this.draft = { kind: 'write', text: '' };
			this.render('input');
		});
		let focusTarget: HTMLElement | undefined;
		if (draft) {
			focusTarget = this.form(draft, snapshot);
			this.panel.append(this.status);
		}
		if (!snapshot.entries.length && !draft) {
			dom.append(this.panel, dom.$('div.studio-memory-empty', undefined, localize('studio.memory.empty', '还没有项目记忆。可以先记下一条构建或测试约定。')));
		}
		for (const entry of snapshot.entries) {
			if (entry.id === draft?.entry?.id) { continue; }
			const row = dom.append(this.panel, dom.$('div.studio-memory-entry'));
			const copy = dom.append(row, dom.$('div.studio-memory-copy'));
			const text = dom.append(copy, dom.$('div.studio-memory-text', { id: generateUuid() }, entry.text));
			const source = dom.append(copy, dom.$('div.studio-memory-source'));
			const id = entry.sessionId && sourceId(entry.sessionId);
			const origin = id ? localize('studio.memory.source', '来源会话 · {0}', id.slice(-8)) : localize('studio.memory.manual', '手动添加');
			dom.append(source, dom.$('span', { title: id }, origin));
			const updated = new Date(entry.updatedAt);
			dom.append(source, dom.$('time', { datetime: updated.toISOString() }, localize('studio.memory.updated', '更新于 {0}', updated.toLocaleString())));
			if (!draft) {
				const actions = dom.append(row, dom.$('div.studio-memory-actions'));
				const edit = this.button(actions, 'edit', localize('studio.memory.edit', '编辑'), () => {
					this.draft = { kind: 'write', entry, text: entry.text };
					this.render('input');
				});
				const remove = this.button(actions, 'delete', localize('studio.memory.delete', '删除'), () => {
					this.draft = { kind: 'remove', entry };
					this.render('cancel');
				});
				edit.setAttribute('aria-describedby', text.id);
				remove.setAttribute('aria-describedby', text.id);
				if (target?.id === entry.id) { focusTarget = focus === 'delete' ? remove : edit; }
			}
		}
		if (focus || active) { (focusTarget || add || this.open).focus(); }
	}

	private form(draft: Draft, snapshot: ProjectMemorySnapshot): HTMLElement {
		const label = generateUuid();
		const form = dom.append(this.panel, dom.$('div.studio-memory-form', { role: 'group', 'aria-labelledby': label }));
		const title = dom.append(form, dom.$('div.studio-memory-label', { id: label }));
		let deleted = false;
		if (draft.kind === 'remove') {
			title.textContent = localize('studio.memory.askDelete', '删除这条项目记忆？新会话将不再使用它。');
			dom.append(form, dom.$('div.studio-memory-text', undefined, draft.entry.text));
		} else {
			title.textContent = draft.entry ? localize('studio.memory.editTitle', '编辑项目记忆') : localize('studio.memory.newTitle', '新增项目记忆');
			if (draft.entry) {
				const latest = snapshot.entries.find(item => item.id === draft.entry?.id);
				if (!latest) {
					title.textContent = localize('studio.memory.deleted', '原记忆已删除，可将草稿另存为新记忆。');
					deleted = true;
				} else if (latest.text !== draft.entry.text) {
					dom.append(form, dom.$('div.studio-memory-text', undefined, localize('studio.memory.other', '当前版本是“{0}”。保存将用下方草稿替换它。', latest.text)));
				}
			}
			const field = dom.append(form, dom.$<HTMLTextAreaElement>('textarea.studio-memory-input', {
				rows: '2', 'aria-labelledby': title.id, 'aria-describedby': this.status.id, spellcheck: 'false', placeholder: localize('studio.memory.example', '例如，提交前运行 npm test。'),
			}));
			this.input = field;
			field.value = draft.text;
			this.controls.add(dom.addDisposableListener(field, 'input', () => {
				draft.text = field.value;
				if (field.hasAttribute('aria-invalid')) { this.status.textContent = ''; field.removeAttribute('aria-invalid'); }
			}));
			this.controls.add(dom.addDisposableListener(field, 'keydown', event => {
				if (event.isComposing || event.key !== 'Enter') { return; }
				event.preventDefault();
				event.stopPropagation();
				this.submit();
			}));
		}
		const actions = dom.append(form, dom.$('div.studio-memory-actions'));
		if (this.input) {
			const field = this.input;
			const count = dom.append(actions, dom.$('span.studio-memory-count'));
			const update = () => { count.textContent = field.value.length + ' / 240'; };
			this.controls.add(dom.addDisposableListener(field, 'input', update));
			update();
		}
		const cancel = this.button(actions, 'cancel', localize('studio.memory.cancel', '取消'), () => this.cancel());
		if (draft.kind === 'remove') {
			this.button(actions, 'confirm', localize('studio.memory.confirm', '确认删除'), () => this.submit());
		} else {
			this.button(actions, 'save', deleted ? localize('studio.memory.saveNew', '另存为新记忆') : localize('studio.memory.save', '保存'), () => this.submit());
		}
		return this.input ?? cancel;
	}
}
