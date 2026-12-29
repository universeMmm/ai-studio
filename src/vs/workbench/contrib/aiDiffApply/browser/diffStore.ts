/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Workspace edit review state.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { refineServiceDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IDiffRecorder } from '../../../../platform/ai/common/diffRecorder.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { URI } from '../../../../base/common/uri.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { hasConsistentNotebookChange, TaskEditHistory } from '../../../../platform/ai/common/taskEditHistory.js';
import { ToolAudit } from '../../../../platform/ai/common/toolAudit.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import type { DiffEditStatus, DiffGroup, DiffHunk } from '../common/diffTypes.js';

export const IDiffStore = refineServiceDecorator<IDiffRecorder, IDiffStore>(IDiffRecorder);

export const toolAuditStorageKey = 'aiStudio.toolAudit.v1';

export interface IDiffStore extends IDiffRecorder {
	readonly groups: readonly DiffGroup[];
	readonly taskHistory: TaskEditHistory;
	readonly audit: ToolAudit;
	readonly auditStorageFailed: boolean;
	readonly onDidChange: Event<void>;
	initialize(workspacePath: string | URI): Promise<void>;
	whenSaved(): Promise<void>;
	acceptHunk(groupId: string, hunkId: string): void;
	rejectHunk(groupId: string, hunkId: string): void;
	rejectAll(groupId: string): void;
	taskFileRestored(sessionId: string, requestId: string, filePath: string): void;
	getAppliedHunksForFile(filePath: string): DiffHunk[];
	getAllAppliedHunks(): DiffHunk[];
}

function isStoredHunk(h: DiffHunk): boolean {
	return !!h && h.external === undefined && h.editorModel === undefined && typeof h.id === 'string' && !!h.id
		&& typeof h.filePath === 'string' && !!h.filePath && typeof h.modifiedText === 'string' && typeof h.originalText === 'string'
		&& Number.isSafeInteger(h.modifiedStartLine) && h.modifiedStartLine > 0 && ['applied', 'accepted', 'rejected'].includes(h.status)
		&& hasConsistentNotebookChange(h);
}

function isReviewGroup(value: Partial<DiffGroup> | null): value is DiffGroup {
	return !!value && typeof value.id === 'string' && !!value.id && typeof value.chatMessageId === 'string'
		&& (value.sessionId === undefined || typeof value.sessionId === 'string') && Number.isFinite(value.createdAt)
		&& Array.isArray(value.hunks) && value.hunks.length > 0 && value.hunks.every(isStoredHunk)
		&& new Set(value.hunks.map(h => h.id)).size === value.hunks.length;
}

export class DiffStore extends Disposable implements IDiffStore {
	declare readonly _serviceBrand: undefined;
	// Keep the ledger on the service itself. The instantiation service can
	// expose a lazy proxy to callers while internal methods use the real instance.
	readonly taskHistory = new TaskEditHistory();
	readonly audit = this._register(new ToolAudit());
	auditStorageFailed = false;
	private _groups: DiffGroup[] = [];
	private storageUri?: URI;
	private loading?: Promise<void>;
	private saving?: Promise<void>;
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	get groups(): readonly DiffGroup[] { return this._groups; }

	constructor(
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IStorageService storage?: IStorageService,
	) {
		super();
		if (storage) { this.connectAudit(storage); }
	}

	// The workspace's review file can be shared or committed. Keep audit events
	// in machine-local workbench storage, outside both the repo and chat exports.
	private connectAudit(storage: IStorageService): void {
		const scope = StorageScope.WORKSPACE;
		let saved: string | undefined;
		try {
			saved = storage.get(toolAuditStorageKey, scope);
			if (saved !== undefined && !this.audit.load(saved)) {
				this.auditStorageFailed = true;
				this.logService.warn('[AI Studio] Local tool audit format is unreadable.');
				return;
			}
		} catch {
			// Do not overwrite unreadable history with this window's partial view.
			this.auditStorageFailed = true;
			this.logService.warn('[AI Studio] Could not load local tool audit.');
			return;
		}
		const save = () => {
			const failed = this.auditStorageFailed;
			try {
				const encoded = this.audit.serialize();
				const next = this.audit.size ? encoded : undefined;
				if (next !== saved) {
					if (next === undefined) { storage.remove(toolAuditStorageKey, scope); }
					else { storage.store(toolAuditStorageKey, next, scope, StorageTarget.MACHINE); }
					saved = next;
				}
				this.auditStorageFailed = false;
			} catch {
				this.auditStorageFailed = true;
				if (!failed) { this.logService.warn('[AI Studio] Could not save local tool audit.'); }
			}
			if (failed !== this.auditStorageFailed) { this.changed.fire(); }
		};
		this._register(this.audit.onDidChange(save));
		this._register(storage.onWillSaveState(save));
		save();
	}

	async initialize(workspacePath: string | URI): Promise<void> {
		if (!workspacePath) {
			this.taskHistory.clear();
			this.storageUri = undefined;
			this.loading = undefined;
			this._groups = [];
			this.changed.fire();
			return;
		}
		const uri = URI.isUri(workspacePath) ? workspacePath : URI.joinPath(URI.file(workspacePath), '.ai-studio', 'diffs.json');
		if (uri.toString() === this.storageUri?.toString()) { return this.loading; }
		if (this.storageUri) {
			this.taskHistory.clear();
			this._groups = [];
			this.changed.fire();
		}
		this.storageUri = uri;
		// A workspace may be reopened before its previous writes have settled.
		this.loading = this.restore(uri, this._groups, this.saving);
		await this.loading;
		if (this.storageUri === uri) { this.loading = undefined; }
	}

	private async restore(uri: URI, groups: DiffGroup[], previousWrites?: Promise<void>): Promise<void> {
		try {
			if (previousWrites) { await previousWrites; }
			const file = await this.fileService.readFile(uri);
			const state = JSON.parse(file.value.toString());
			if (!Array.isArray(state?.groups)) { return; }
			// Snapshots and undo commands identify a change by group and hunk ID.
			// An ambiguous archive entry must not resolve to the first match.
			const currentIds = new Set(groups.map(g => g.id));
			const restored = new Map<string, DiffGroup | undefined>();
			for (const group of state.groups) {
				if (isReviewGroup(group) && !currentIds.has(group.id)) {
					restored.set(group.id, restored.has(group.id) ? undefined : group);
				}
			}
			groups.unshift(...Array.from(restored.values()).filter(group => group !== undefined));
			if (this.storageUri === uri) { this.changed.fire(); }
		} catch { /* A new workspace has no saved review state. */ }
	}

	addGroup(group: DiffGroup): void {
		this._groups.push(group);
		this.updated();
	}

	acceptHunk(groupId: string, hunkId: string): void { this.setStatus(groupId, 'accepted', hunkId); }
	rejectHunk(groupId: string, hunkId: string): void { this.setStatus(groupId, 'rejected', hunkId); }
	rejectAll(groupId: string): void { this.setStatus(groupId, 'rejected'); }

	taskFileRestored(sessionId: string, requestId: string, filePath: string): void {
		for (const group of this._groups) {
			if (group.sessionId !== sessionId || group.chatMessageId !== requestId) { continue; }
			for (const hunk of group.hunks) {
				if (hunk.filePath === filePath && hunk.status !== 'rejected') {
					this.audit.review(sessionId, requestId, filePath, hunk.id, 'restored');
					hunk.status = 'rejected';
				}
			}
		}
		this.taskHistory.forgetFile(sessionId, requestId, filePath);
		this.updated();
	}

	private setStatus(groupId: string, status: DiffEditStatus, hunkId?: string): void {
		const group = this._groups.find(g => g.id === groupId);
		if (!group) { return; }
		const hunks = group.hunks.filter(h => h.status === 'applied' && (!hunkId || h.id === hunkId));
		if (!hunks.length) { return; }
		for (const hunk of hunks) {
			// Legacy rejectAll only dismisses the group and proves no file was restored.
			if (hunkId) {
				this.audit.review(group.sessionId, group.chatMessageId, hunk.filePath, hunk.id, status === 'accepted' ? 'accepted' : 'reverted');
			}
			hunk.status = status;
		}
		this.updated();
	}

	getAppliedHunksForFile(filePath: string): DiffHunk[] {
		return this.getAllAppliedHunks().filter(hunk => hunk.filePath === filePath);
	}

	getAllAppliedHunks(): DiffHunk[] {
		return this._groups.flatMap(group => group.hunks.filter(h => h.status === 'applied'));
	}

	async whenSaved(): Promise<void> { await this.saving; }

	private updated(): void {
		const uri = this.storageUri;
		const groups = this._groups;
		const ready = this.loading;
		this.changed.fire();
		if (!uri) { return; }
		// Mutations during startup are merged with restored groups before the first save.
		// Serialize writes so accepting edits quickly cannot restore an older status on disk.
		const save = async () => {
			if (ready) { await ready; }
			// Never copy drafts or contents of an external file into the project.
			const persisted = groups.map(group => ({ ...group, hunks: group.hunks.filter(isStoredHunk) })).filter(group => group.hunks.length);
			await this.fileService.writeFile(uri, VSBuffer.fromString(JSON.stringify({ groups: persisted })));
		};
		const writing = (this.saving ? this.saving.then(save) : save()).catch(error => this.logService.error('[DiffStore] Saving changes', error));
		this.saving = writing;
		void writing.then(() => { if (this.saving === writing) { this.saving = undefined; } });
	}
}
