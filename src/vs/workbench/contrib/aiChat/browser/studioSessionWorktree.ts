/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { isAbsolute } from '../../../../base/common/path.js';
import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { hasKey } from '../../../../base/common/types.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import { getAIStudioIpcRenderer } from '../../../../platform/ai/common/desktopIpc.js';
import { nativeFilePlatform } from '../../../../platform/ai/common/nativeFileRequest.js';
import { type SessionWorktree, type SessionWorktreeRequest, type SessionWorktreeResult, worktreeIdPrefix } from '../../../../platform/ai/common/sessionWorktree.js';
import { baselineFailureMessage } from '../../../../platform/ai/common/turnBaseline.js';
import { IWorkspaceContextService, type IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import './media/studioSessionWorktree.css';

const $ = dom.$;
const title = localize('studio.worktree.title', '独立工作树');
type Preview = Extract<SessionWorktreeResult, { kind: 'preview' }>;
type Failure = Extract<SessionWorktreeResult, { ok: false }>;

function problem(result: Failure): string {
	switch (result.reason) {
		case 'expired': return localize('studio.worktree.expired', '预览已过期，请重新核对。');
		case 'missing': return localize('studio.worktree.missing', '找不到原工作树，可能已移动或删除。');
		case 'exists': return localize('studio.worktree.exists', '目标目录已存在，请重新核对。');
		case 'overlap': return localize('studio.worktree.overlap', '新工作树会位于另一个已打开的项目中。请在单独的窗口打开所选仓库后再创建。');
		default: return baselineFailureMessage(result.reason);
	}
}

async function request(scope: DisposableStore, workspace: string, payload: SessionWorktreeRequest): Promise<SessionWorktreeResult> {
	const ipc = getAIStudioIpcRenderer();
	if (!ipc || scope.isDisposed) { return { ok: false, reason: 'unsupported' }; }
	const id = generateUuid();
	let pending = true;
	const cancel = scope.add(toDisposable(() => {
		if (pending) { void ipc.invoke('vscode:ai-studio:cancelExec', id).catch(() => {}); }
	}));
	try {
		return await ipc.invoke<SessionWorktreeResult>('vscode:ai-studio:sessionWorktrees', id, workspace, payload);
	} catch {
		return { ok: false, reason: 'git' };
	} finally {
		pending = false;
		scope.delete(cancel);
	}
}

function location(parent: HTMLElement, source: string, path: string, commit: string): void {
	const fields = dom.append(parent, $('dl.studio-worktree-location'));
	dom.append(fields,
		$('dt', {}, localize('studio.worktree.repo', '原仓库')), $('dd.studio-worktree-origin', { dir: 'ltr', title: source }, source),
		$('dt', {}, localize('studio.worktree.commit', '起始提交')), $('dd.studio-worktree-commit', { title: commit }, commit.slice(0, 8)),
		$('dt', {}, localize('studio.worktree.destination', '工作树目录')), $('dd.studio-worktree-path', { dir: 'ltr', title: path }, path));
}

function showPreview(parent: HTMLElement, preview: Preview): void {
	const { staged, changed, ignored, untracked, commit } = preview.baseline;
	location(parent, preview.source, preview.path, commit);
	dom.append(parent,
		$('p.studio-worktree-counts', {}, localize('studio.worktree.summary', '相对 HEAD 改动 {0} 项 · 已暂存 {1} 项', changed, staged)),
		$('p', {}, localize('studio.worktree.tracked', '带入已跟踪文件的保存版本及暂存状态，包括暂存的新文件。')));
	if (ignored || untracked) {
		dom.append(parent, $('p', {}, localize('studio.worktree.excluded', '未跟踪 {0} 项、已忽略 {1} 项，仅留在原目录。', untracked ?? 0, ignored)));
	}
}

/** A managed worktree opens as its own workspace. The original window keeps
 * all its editor state, tool roots and permissions, including ordinary forks. */
export class StudioSessionWorktrees extends Disposable {
	private readonly button: HTMLButtonElement;
	private readonly modal = this._register(new MutableDisposable<DisposableStore>());
	private readonly lookup = this._register(new MutableDisposable<DisposableStore>());

	constructor(
		primary: HTMLElement,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@IWorkingCopyService private readonly copies: IWorkingCopyService,
		@IHostService private readonly host: IHostService,
	) {
		super();
		this.button = dom.append(primary, $<HTMLButtonElement>('button.studio-worktree-button', {
			type: 'button', title, 'aria-label': title, 'aria-haspopup': 'dialog', 'aria-expanded': 'false'
		}, renderIcon(Codicon.gitBranch), $('span', {}, title)));
		this._register(dom.addDisposableListener(this.button, 'click', () => this.show()));
		this._register(workspace.onDidChangeWorkspaceFolders(() => this.refresh()));
		this._register(workspace.onDidChangeWorkbenchState(() => this.refresh()));
		this._register(trust.onDidChangeTrust(() => this.refresh()));
		this.refresh();
	}

	private refresh(): void {
		this.modal.clear();
		this.lookup.clear();
		const { id, folders } = this.workspace.getWorkspace();
		this.button.hidden = !nativeFilePlatform || !getAIStudioIpcRenderer() || !folders.some(folder => folder.uri.scheme === Schemas.file);
		this.button.classList.remove('studio-worktree-current');
		if (this.button.hidden || folders.length !== 1 || !this.trust.isWorkspaceTrusted() || !worktreeIdPrefix(folders[0].uri.fsPath)) { return; }
		// List reads the window's own records. Only an explicit preview can
		// capture a Git baseline, and no stored path is passed back as a target.
		const scope = this.lookup.value = new DisposableStore();
		void request(scope, id, { kind: 'list' }).then(result => {
			if (!scope.isDisposed && result.ok && result.kind === 'list') {
				this.button.classList.toggle('studio-worktree-current', !!result.current);
			}
		});
	}

	private show(): void {
		if (this.modal.value) { return; }
		this.lookup.clear();
		const { id, folders } = this.workspace.getWorkspace();
		const lifetime = this.modal.value = new DisposableStore();
		const dialog = dom.append(this.layout.activeContainer, $<HTMLDialogElement>('dialog.studio-worktree-dialog', { 'aria-label': title }));
		const header = dom.append(dialog, $('header', {}, renderIcon(Codicon.gitBranch), $('h2', {}, title)));
		const close = dom.append(header, $<HTMLButtonElement>('button.studio-worktree-close', {
			type: 'button', 'aria-label': localize('studio.worktree.close', '关闭')
		}, renderIcon(Codicon.close)));
		const sources = dom.append(dialog, $('.studio-worktree-sources'));
		const choices = new Map<IWorkspaceFolder, HTMLButtonElement>();
		const preview = dom.append(dialog, $('.studio-worktree-preview'));
		const notice = dom.append(dialog, $('.studio-worktree-notice', { role: 'status', 'aria-live': 'polite' }));
		const existing = dom.append(dialog, $('.studio-worktree-existing'));
		const footer = dom.append(dialog, $('footer'));
		const retry = dom.append(footer, $<HTMLButtonElement>('button.studio-worktree-refresh', { type: 'button', hidden: true }, localize('studio.worktree.retry', '重新核对')));
		const create = dom.append(footer, $<HTMLButtonElement>('button.studio-worktree-create', { type: 'button', disabled: true }, localize('studio.worktree.create', '创建并在新窗口打开')));
		const operation = lifetime.add(new MutableDisposable<DisposableStore>());
		let writing = false;
		let changed = false;
		const dismiss = () => { if (!writing) { this.modal.clear(); } };
		lifetime.add(toDisposable(() => {
			dialog.close();
			dialog.remove();
			this.button.setAttribute('aria-expanded', 'false');
			if (this.button.isConnected) { this.button.focus({ preventScroll: true }); }
		}));
		lifetime.add(dom.addDisposableListener(close, 'click', dismiss));
		lifetime.add(dom.addDisposableListener(dialog, 'close', dismiss));
		lifetime.add(dom.addDisposableListener(dialog, 'cancel', event => { event.preventDefault(); dismiss(); }));
		lifetime.add(dom.addDisposableListener(dialog, 'keydown', (event: KeyboardEvent) => {
			event.stopPropagation();
			if (event.key === 'Escape') { event.preventDefault(); dismiss(); }
		}));
		this.button.setAttribute('aria-expanded', 'true');
		dialog.showModal();
		close.focus({ preventScroll: true });

		const allowed = () => !lifetime.isDisposed && this.workspace.getWorkspace().id === id && this.trust.isWorkspaceTrusted();
		if (!allowed()) {
			notice.textContent = localize('studio.worktree.untrusted', '请先核对项目来源。受限模式下不能创建或打开工作树。');
			footer.hidden = true;
			return;
		}
		let selected: IWorkspaceFolder | undefined;
		let proposal: Preview | undefined;
		const dirty = () => this.copies.dirtyWorkingCopies.some(copy => selected && extUriBiasedIgnorePathCase.isEqualOrParent(copy.resource, selected.uri));
		const busy = (active: boolean) => {
			dialog.setAttribute('aria-busy', String(active));
			sources.inert = existing.inert = active;
			retry.disabled = active;
			create.disabled = active || !proposal;
		};
		const fail = (message: string, retained?: string) => {
			proposal = undefined;
			dom.clearNode(preview);
			notice.textContent = message;
			if (retained) { dom.append(notice, $('p', {}, localize('studio.worktree.retained', '已保留目录　{0}', retained))); }
			retry.hidden = false;
			busy(false);
		};
		const invalidate = () => {
			if (writing) {
				// Ask the desktop to stop but keep the dialog alive for any retained path.
				changed = true;
				operation.value?.clear();
				return;
			}
			operation.clear();
			fail(localize('studio.worktree.unsaved', '编辑状态已变化，请保存或撤销项目中的未保存编辑后重新核对。'));
		};
		const start = (message: string) => {
			const scope = operation.value = new DisposableStore();
			proposal = undefined;
			notice.textContent = message;
			busy(true);
			return scope;
		};
		const check = async (folder: IWorkspaceFolder) => {
			if (!allowed() || !folders.includes(folder) || folder.uri.scheme !== Schemas.file) { return; }
			selected = folder;
			for (const [root, choice] of choices) {
				choice.setAttribute('aria-pressed', String(root === folder));
			}
			dom.clearNode(preview);
			if (dirty()) { invalidate(); return; }
			const scope = start(localize('studio.worktree.checking', '正在核对已保存的本地文件…'));
			const result = await request(scope, id, { kind: 'preview', root: folder.uri.toString() });
			if (scope.isDisposed || !allowed()) { return; }
			if (!result.ok) { fail(problem(result)); return; }
			if (result.kind !== 'preview' || !isAbsolute(result.path)) { fail(baselineFailureMessage('scope')); return; }
			proposal = result;
			showPreview(preview, result);
			notice.textContent = localize('studio.worktree.retention', '新工作树处于分离 HEAD 状态，关闭窗口后仍保留。原项目不变。');
			retry.hidden = true;
			busy(false);
		};

		const open = async (expected: SessionWorktree | Preview) => {
			if (!allowed() || dialog.getAttribute('aria-busy') === 'true') { return; }
			const creating = hasKey(expected, { proposal: true });
			if (creating && expected !== proposal) { return; }
			if (creating && dirty()) { invalidate(); return; }
			const scope = start(creating ? localize('studio.worktree.creating', '正在创建工作树…') : localize('studio.worktree.opening', '正在核对工作树…'));
			changed = false;
			writing = close.disabled = creating;
			const result = await request(scope, id, creating ? { kind: 'create', proposal: expected.proposal } : { kind: 'open', id: expected.id });
			writing = close.disabled = false;
			if (scope.isDisposed || !allowed()) { return; }
			if (!result.ok) { fail(changed ? baselineFailureMessage('dirty') : problem(result), result.retainedPath); return; }
			if (result.kind !== 'open' || !isAbsolute(result.tree.path) || result.tree.path !== expected.path || result.tree.source !== expected.source
				|| (creating ? result.tree.commit !== expected.baseline.commit : result.tree.id !== expected.id || result.tree.commit !== expected.commit)) {
				fail(baselineFailureMessage('scope'));
				return;
			}
			if (changed) {
				fail(baselineFailureMessage('dirty'), result.tree.path);
				addTree(result.tree);
				return;
			}
			try {
				await this.host.openWindow([{ folderUri: URI.file(result.tree.path) }], { forceNewWindow: true });
				if (!scope.isDisposed) { dismiss(); }
			} catch {
				if (scope.isDisposed) { return; }
				fail(localize('studio.worktree.openFailed', '无法打开新窗口。请从已有工作树重新打开。'), result.tree.path);
				if (creating) { addTree(result.tree); }
			}
		};
		const addTree = (tree: SessionWorktree) => {
			if (!existing.childElementCount) { dom.append(existing, $('h3', {}, localize('studio.worktree.existing', '已有工作树'))); }
			const button = dom.append(existing, $<HTMLButtonElement>('button.studio-worktree-reopen', { type: 'button', title: tree.path },
				renderIcon(Codicon.gitBranch), $('bdi', {}, $('bdi', { dir: 'ltr' }, tree.path)), $('span', {}, localize('studio.worktree.reopen', '重新打开'))));
			lifetime.add(dom.addDisposableListener(button, 'click', () => void open(tree)));
		};
		const list = async () => {
			const scope = start(localize('studio.worktree.listing', '正在查找已有工作树…'));
			const result = await request(scope, id, { kind: 'list' });
			if (scope.isDisposed || !allowed()) { return; }
			if (!result.ok) { fail(problem(result)); return; }
			if (result.kind !== 'list') { fail(baselineFailureMessage('scope')); return; }
			this.button.classList.toggle('studio-worktree-current', !!result.current);
			busy(false);
			retry.hidden = true;
			if (result.current) {
				const { source, path, commit } = result.current;
				location(preview, source, path, commit);
				dom.append(preview, $('p', {}, localize('studio.worktree.thisWindow', '当前窗口的新会话和普通分支都共用此工作树，文件改动彼此可见。')));
				notice.textContent = localize('studio.worktree.kept', '关闭窗口后仍保留工作树。可在原项目的“独立工作树”中重新打开。');
				footer.hidden = true;
				return;
			}
			for (const tree of result.trees) { addTree(tree); }
			if (folders.length === 1) { await check(folders[0]); return; }
			notice.textContent = localize('studio.worktree.choose', '选择一个本地项目，核对创建时将带入的改动。');
			for (const folder of folders) {
				const choice = dom.append(sources, $<HTMLButtonElement>('button.studio-worktree-source', { type: 'button', 'aria-pressed': 'false', title: folder.uri.fsPath },
					renderIcon(Codicon.folder), $('bdi', {}, folder.name), $('small', {}, $('bdi', { dir: 'ltr' }, folder.uri.fsPath)), renderIcon(Codicon.check)));
				choice.dataset.root = folder.uri.fsPath;
				choices.set(folder, choice);
				choice.disabled = folder.uri.scheme !== Schemas.file;
				lifetime.add(dom.addDisposableListener(choice, 'click', () => void check(folder)));
			}
		};
		lifetime.add(this.copies.onDidChangeDirty(copy => {
			if (selected && extUriBiasedIgnorePathCase.isEqualOrParent(copy.resource, selected.uri)) { invalidate(); }
		}));
		lifetime.add(dom.addDisposableListener(create, 'click', () => { if (proposal) { void open(proposal); } }));
		lifetime.add(dom.addDisposableListener(retry, 'click', () => selected ? void check(selected) : void list()));
		void list();
	}
}
