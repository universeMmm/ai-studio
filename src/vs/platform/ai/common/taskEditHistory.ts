/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import { Emitter } from '../../../base/common/event.js';
import { isAbsolute, join, normalize } from '../../../base/common/path.js';
import { isWindows } from '../../../base/common/platform.js';
import { isSensitiveFile } from './sensitiveFiles.js';
import type { DiffHunk } from './aiTypes.js';

interface OriginalEditor {
	readonly value: string;
	readonly eol: string;
	readonly id?: string;
}

/** Version returned by the completed disk step. The absence of original
 * disk bytes means a removal, which requires the path to remain absent. */
export interface TaskDiskRestore {
	readonly identity?: string;
	readonly version?: string;
	readonly etag?: string;
	readonly mtime?: number;
}

export interface TaskEditFile {
	readonly filePath: string;
	readonly notebook?: true;
	/** External files have no workspace root. A fresh single-file approval is required for undo. */
	readonly external?: true;
	readonly workspaceRoot: string;
	readonly relativePath: string;
	/** Absent for a new file. A zero-byte buffer represents an existing, empty file. */
	readonly disk?: VSBuffer;
	/** Present only for an originally dirty working copy. Never persist this snapshot. */
	readonly editor?: OriginalEditor;
	readonly hunkId: string;
	readonly kind: NonNullable<DiffHunk['kind']>;
	readonly fileIdentity?: string;
	readonly restoreParent?: string;
	readonly diskRestore?: TaskDiskRestore;
}

export interface TaskEditSnapshot {
	/** Only the paths that still need to be restored. */
	readonly files: readonly TaskEditFile[];
	readonly totalFiles: number;
	readonly restoredFiles: number;
	readonly unverified: readonly string[];
	/** Whether attribution and capture are complete, independent of restoration progress. */
	readonly complete: boolean;
}

export interface TaskEditMetadata extends Omit<TaskEditFile, 'disk' | 'editor' | 'diskRestore'> {
	readonly existedBefore: boolean;
	readonly dirtyBefore: boolean;
	readonly editorPending?: true;
}

export interface TaskEditDescription extends Omit<TaskEditSnapshot, 'files'> {
	readonly files: readonly TaskEditMetadata[];
}

/** Current-window review information. Contains no hunk text or undo snapshots. */
export interface TaskEditNotice {
	readonly sessionId?: string;
	readonly chatMessageId: string;
	readonly createdAt: number;
	readonly unverified: readonly string[];
	readonly restoredFiles: number;
}

interface Task extends Omit<TaskEditNotice, 'unverified' | 'restoredFiles'> {
	// Keep the path slot after a restore or failed capture. null means an
	// individually rejected creation. Only a fresh creation can reopen it.
	readonly files: Map<string, TaskEditFile | null | undefined>;
	readonly unverified: Set<string>;
	/** A completed restore can be followed by a new tool change in the same turn.
	 * Retain only its last hunk ID to distinguish duplicates from fresh writes. */
	readonly restoredHunks: Map<string, string>;
	bytes: number;
}

type Id = string | undefined;
const taskKey = (session: Id, message: Id) => message && message.length <= 512 && (session?.length ?? 0) <= 4096
	? JSON.stringify([session, message]) : undefined;
const pathKey = (path: string) => isWindows ? normalize(path).toLowerCase() : normalize(path);
const size = (disk?: VSBuffer, editor?: OriginalEditor) => (disk?.byteLength ?? 0) + (editor?.value.length ?? 0) * 2;

function matchesWorkspaceFile(filePath: string, root: string, relative: string): boolean {
	return typeof root === 'string' && root.length <= 8192 && isAbsolute(root)
		&& typeof relative === 'string' && relative.length <= 8192 && !isAbsolute(relative)
		&& !relative.split(/[\\/]/).some(part => !part || part === '.' || part === '..')
		&& pathKey(join(root, relative)) === pathKey(filePath);
}

const cellFields = new Set(['operation', 'cellId', 'persistentId', 'index', 'cellKind', 'language', 'version']);

function cellSource(text: string, first: number, last: number): boolean {
	return typeof text === 'string' && text.length <= 64000 && text.isWellFormed() && !text.includes('\u0000')
		&& first === 1 && last === text.split('\n').length;
}

/** A cell has a source diff, never a whole-file operation. Check both sides
 * of the discriminator so a missing or false marker cannot enable text undo. */
export function hasConsistentNotebookChange(hunk: DiffHunk): boolean {
	const { notebook: cell, filePath, workspaceRoot, relativePath, originalText, modifiedText } = hunk;
	if (cell === undefined) {
		return !/\.ipynb[.\\/\s]*$/i.test(filePath) && !(typeof relativePath === 'string' && /\.ipynb$/i.test(relativePath));
	}
	if (!cell || typeof cell !== 'object' || Array.isArray(cell) || Object.keys(cell).some(key => !cellFields.has(key))
		|| !isAbsolute(filePath) || !filePath.isWellFormed() || !/\.ipynb$/i.test(filePath) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(filePath)
		|| (workspaceRoot !== undefined || relativePath !== undefined) && !matchesWorkspaceFile(filePath, workspaceRoot ?? '', relativePath ?? '')
		|| hunk.kind !== 'edit' || hunk.external !== undefined || hunk.restoreParent !== undefined
		|| hunk.fileIdentity !== undefined && (typeof hunk.fileIdentity !== 'string' || !hunk.fileIdentity || hunk.fileIdentity.length > 512)
		|| hunk.origin !== undefined && hunk.origin !== 'tool' || hunk.modifiedStartColumn !== undefined && hunk.modifiedStartColumn !== 1
		|| hunk.beforeAnchor !== undefined || hunk.afterAnchor !== undefined) { return false; }
	const { operation, cellId, persistentId, index, version, cellKind, language } = cell;
	if (typeof cellId !== 'string' || !/^[\w-]{1,64}$/.test(cellId) || persistentId !== undefined && persistentId !== cellId
		|| !Number.isSafeInteger(index) || index < 0 || index >= 10000 || !Number.isSafeInteger(version) || version < 0
		|| cellKind !== 'code' && cellKind !== 'markdown' || typeof language !== 'string' || !/^[a-zA-Z0-9][\w+.#-]{0,63}$/.test(language)
		|| cellKind === 'markdown' && language !== 'markdown'
		|| !cellSource(originalText, hunk.originalStartLine, hunk.originalEndLine)
		|| !cellSource(modifiedText, hunk.modifiedStartLine, hunk.modifiedEndLine)) { return false; }
	switch (operation) {
		case 'insert': return originalText === '';
		case 'delete': return modifiedText === '';
		case 'update': return originalText.replace(/\r\n?/g, '\n') !== modifiedText.replace(/\r\n?/g, '\n');
		default: return false;
	}
}

function notice(task: Task): TaskEditNotice {
	const { sessionId, chatMessageId, createdAt, restoredHunks, unverified } = task;
	return { sessionId, chatMessageId, createdAt, restoredFiles: restoredHunks.size, unverified: [...unverified] };
}

function addReason(reasons: Set<string>, reason: string): boolean {
	const previous = reasons.size;
	const message = reason.trim().slice(0, 512) || '有操作无法核实归属。';
	if (reasons.has(message)) { return false; }
	reasons.add(previous < 32 ? message : '还有其他无法核实的操作。');
	return previous !== reasons.size;
}

function summary(task: Task): Omit<TaskEditSnapshot, 'files'> {
	return {
		totalFiles: task.files.size, restoredFiles: task.restoredHunks.size,
		unverified: [...task.unverified], complete: !task.unverified.size,
	};
}

/** Session-local undo data. No model, editor, disk service or diff-store references are retained. */
export class TaskEditHistory {
	private readonly tasks = new Map<string, Task>();
	// A create following a deletion can itself be rejected. Keep the prior
	// deletion receipt only for that live replacement, outside public snapshots.
	private readonly replacements = new WeakMap<TaskEditFile, { creationId: string; deletionId: string; parent: string }>();
	private readonly retired = new Set<string>();
	private readonly retainedNotices = new Map<string, TaskEditNotice>();
	private readonly noticesChanged = new Emitter<void>();
	readonly onDidChangeUnverified = this.noticesChanged.event;
	private bytes = 0;

	constructor(private readonly maxBytes = 64 * 1024 * 1024, private readonly maxFiles = 256, private readonly maxTasks = 32) { }

	private note(task: Task, reason: string): void {
		if (addReason(task.unverified, reason)) { this.noticesChanged.fire(); }
	}

	listUnverified(): readonly TaskEditNotice[] {
		const notices: TaskEditNotice[] = Array.from(this.retainedNotices.values(), item => ({ ...item, unverified: [...item.unverified] }));
		for (const task of this.tasks.values()) {
			if (task.unverified.size) { notices.push(notice(task)); }
		}
		return notices;
	}

	private dropSnapshot(id: string, task: Task): void {
		this.bytes -= task.bytes;
		this.tasks.delete(id);
		// Releasing undo data does not resolve effects outside the captured files.
		if (task.unverified.size) {
			this.retainedNotices.set(id, notice(task));
			if (this.retainedNotices.size > this.maxTasks) {
				this.retainedNotices.delete(this.retainedNotices.keys().next().value!);
			}
		}
	}

	private evict(): void {
		const oldest = this.tasks.keys().next().value;
		if (!oldest) { return; }
		this.dropSnapshot(oldest, this.tasks.get(oldest)!);
		this.retired.add(oldest);
	}

	private acquire(session: Id, message: Id): Task | undefined {
		const id = taskKey(session, message);
		if (!id || !message || this.retired.has(id)) { return undefined; }
		const existing = this.tasks.get(id);
		// Never resurrect a partially evicted task. Once the small key ledger is
		// exhausted, additional tasks have no undo record until the store is cleared.
		if (!existing && (this.maxTasks < 1 || this.retired.size + this.tasks.size >= 4096)) { return undefined; }
		this.tasks.delete(id);
		const prior = this.retainedNotices.get(id);
		this.retainedNotices.delete(id);
		if (this.tasks.size >= this.maxTasks) { this.evict(); }
		const task: Task = existing ?? {
			sessionId: session, chatMessageId: message, createdAt: prior?.createdAt ?? Date.now(),
			files: new Map(), unverified: new Set(prior?.unverified), restoredHunks: new Map(), bytes: 0,
		};
		this.tasks.set(id, task);
		return task;
	}

	/** Call only after the mutation and its hunk registration both succeed. */
	record(session: Id, message: Id, hunk: DiffHunk, disk: VSBuffer | undefined, editor?: OriginalEditor): void {
		if (hunk.status !== 'applied') { return; }
		const task = this.acquire(session, message);
		if (!task) { return; }
		const { filePath, kind, id } = hunk;
		const workspaceRoot = hunk.workspaceRoot ?? '';
		const relativePath = hunk.relativePath ?? '';
		if (!filePath || filePath.length > 8192 || !isAbsolute(filePath) || isSensitiveFile(filePath)) {
			this.note(task, '无法核对文件路径。');
			return;
		}
		const key = pathKey(filePath);
		const previous = task.files.get(key);
		const restored = task.restoredHunks.get(key);
		if (restored) {
			if (restored === id) { return; }
			// A file independently put back at the same name isn't ours to remove.
			if (previous === null && (kind !== 'create' || disk || editor)) {
				this.note(task, '逐项撤销后原路径已有其他文件：' + filePath);
				return;
			}
			task.restoredHunks.delete(key);
		} else if (!previous && task.files.has(key)) {
			// Failed captures cannot be replaced by a later intermediate version.
			return;
		} else if (!previous && task.files.size >= this.maxFiles) {
			this.note(task, '文件数超出本次撤销的记录上限。');
			return;
		}
		const validTarget = hunk.external
			? !workspaceRoot && !relativePath && !!disk && !editor && !!hunk.fileIdentity && (kind === 'edit' || kind === 'write')
				&& (!previous || previous.external && previous.fileIdentity === hunk.fileIdentity)
			: matchesWorkspaceFile(filePath, workspaceRoot, relativePath) && (!previous || !previous.external && pathKey(previous.workspaceRoot) === pathKey(workspaceRoot));
		if (!validTarget || previous?.diskRestore || !hasConsistentNotebookChange(hunk)
			|| hunk.notebook && (!disk || editor?.id !== hunk.editorModel || editor && !editor.id)
			|| !kind || !id || [id, hunk.fileIdentity, hunk.restoreParent, editor?.id, editor?.eol].some(text => text && text.length > 512)
			|| (!previous && (kind === 'create') !== (disk === undefined))) {
			if (previous) { this.release(task, previous); }
			task.files.set(key, undefined);
			this.note(task, '无法核对文件变更：' + filePath);
			return;
		}

		const bytes = previous ? 0 : size(disk, editor);
		if (task.bytes + bytes > this.maxBytes) {
			task.files.set(key, undefined);
			this.note(task, '原始内容超出本次撤销的容量上限：' + filePath);
			return;
		}
		while (this.bytes + bytes > this.maxBytes) { this.evict(); }
		this.bytes += bytes;
		task.bytes += bytes;
		const original = previous ?? {
			filePath, workspaceRoot, relativePath, disk: disk?.clone(), ...(hunk.external && { external: true as const }),
			...(hunk.notebook && { notebook: true as const }),
			editor: editor && { value: editor.value, eol: editor.eol, id: editor.id },
		};
		const file: TaskEditFile = {
			...original, hunkId: id, kind,
			fileIdentity: kind === 'delete' ? undefined : hunk.fileIdentity,
			restoreParent: kind === 'delete' ? hunk.restoreParent : undefined,
		};
		const replacement = previous && this.replacements.get(previous);
		if (kind === 'create' && !disk && !editor && file.fileIdentity && previous?.disk && previous.kind === 'delete' && previous.restoreParent) {
			this.replacements.set(file, { creationId: id, deletionId: replacement?.deletionId ?? previous.hunkId, parent: previous.restoreParent });
		} else if (replacement && (kind === 'edit' || kind === 'write') && file.fileIdentity && file.fileIdentity === previous?.fileIdentity) {
			this.replacements.set(file, replacement);
		}
		task.files.set(key, file);
		if (kind === 'delete' && !hunk.restoreParent) { this.note(task, '无法核对已删除文件的父目录：' + filePath); }
		if (restored && task.unverified.size) { this.noticesChanged.fire(); }
	}

	/** Call only after a successful individual review changes file existence.
	 * Rejecting an ordinary edit never discards the task's first disk or draft. */
	recordIndividualUndo(session: Id, message: Id, hunk: DiffHunk, recreatedIdentity?: string): void {
		const task = this.lookup(session, message);
		const key = pathKey(hunk.filePath);
		const file = task?.files.get(key);
		if (!task || !file || file.diskRestore || file.notebook || hunk.notebook || !hunk.workspaceRoot || pathKey(file.workspaceRoot) !== pathKey(hunk.workspaceRoot)) { return; }
		const replacement = this.replacements.get(file);
		if (hunk.kind === 'create' && file.kind !== 'delete' && file.fileIdentity === hunk.fileIdentity) {
			if (!file.disk && !file.editor) {
				task.files.set(key, null);
				task.restoredHunks.set(key, hunk.id);
				if (task.unverified.size) { this.noticesChanged.fire(); }
			} else if (replacement?.creationId === hunk.id) {
				// Keep the latest hunk ID so a preview from before the replacement
				// cannot authorize a restore after the path becomes absent again.
				const absent: TaskEditFile = { ...file, kind: 'delete', fileIdentity: undefined, restoreParent: replacement.parent };
				this.replacements.set(absent, replacement);
				task.files.set(key, absent);
			}
		} else if (hunk.kind === 'delete' && file.kind === 'delete' && hunk.id === (replacement?.deletionId ?? file.hunkId) && file.restoreParent === hunk.restoreParent
			&& recreatedIdentity && recreatedIdentity.length <= 512) {
			// Undoing a deletion creates a different object. It may still contain
			// earlier task edits, so bind the original to this exact write receipt.
			task.files.set(key, { ...file, kind: file.disk ? 'write' : 'create', fileIdentity: recreatedIdentity, restoreParent: undefined });
		}
	}

	/** A host-provided explanation suitable for display. Do not pass raw commands or tool output. */
	markUnverified(session: Id, message: Id, reason: string): void {
		// A late report must not recreate released undo state or reset the restored count.
		const id = taskKey(session, message);
		const retained = id && this.retainedNotices.get(id);
		if (id && retained) {
			const reasons = new Set(retained.unverified);
			if (addReason(reasons, reason)) {
				this.retainedNotices.set(id, { ...retained, unverified: [...reasons] });
				this.noticesChanged.fire();
			}
			return;
		}
		const task = this.acquire(session, message);
		if (task) { this.note(task, reason); }
	}

	private lookup(session: Id, message: Id): Task | undefined {
		const id = taskKey(session, message);
		return id ? this.tasks.get(id) : undefined;
	}

	hasFiles(session: Id, message: Id): boolean {
		const task = this.lookup(session, message);
		if (task) {
			for (const file of task.files.values()) { if (file) { return true; } }
		}
		return false;
	}

	editorPending(session: Id, message: Id, path: string): boolean {
		return !!this.lookup(session, message)?.files.get(pathKey(path))?.diskRestore;
	}

	/** A failed editor reload must never cause another disk write on retry.
	 * Only the same live task entry can acquire this in-memory receipt. */
	recordDiskRestore(session: Id, message: Id, expected: TaskEditFile, receipt: TaskDiskRestore): boolean {
		const task = this.lookup(session, message);
		const key = pathKey(expected.filePath);
		const current = task?.files.get(key);
		if (!task || !current || current.external || current.diskRestore || current.hunkId !== expected.hunkId
			|| current.kind !== expected.kind || current.fileIdentity !== expected.fileIdentity || current.restoreParent !== expected.restoreParent) { return false; }
		task.files.set(key, { ...current, diskRestore: Object.freeze({ ...receipt }) });
		return true;
	}

	/** Safe for the confirmation preview. Never copy a disk buffer or the editor value. */
	describe(session: Id, message: Id): TaskEditDescription | undefined {
		const task = this.lookup(session, message);
		if (!task) { return undefined; }
		const files: TaskEditMetadata[] = [];
		for (const file of task.files.values()) {
			if (!file) { continue; }
			const { filePath, workspaceRoot, relativePath, hunkId, kind, fileIdentity, restoreParent } = file;
			files.push({
				filePath, workspaceRoot, relativePath, hunkId, kind, fileIdentity, restoreParent, ...(file.external && { external: true as const }),
				...(file.notebook && { notebook: true as const }),
				...(file.diskRestore && { editorPending: true as const }),
				existedBefore: file.disk !== undefined, dirtyBefore: !!file.editor,
			});
		}
		return { ...summary(task), files };
	}

	/** No snapshot means undo is unavailable, never a successful empty undo. */
	get(session: Id, message: Id): TaskEditSnapshot | undefined {
		const task = this.lookup(session, message);
		if (!task) { return undefined; }
		const files: TaskEditFile[] = [];
		for (const file of task.files.values()) {
			if (file) { files.push({ ...file, disk: file.disk?.clone(), editor: file.editor && { ...file.editor } }); }
		}
		return { ...summary(task), files };
	}

	private release(task: Task, file: TaskEditFile): void {
		const bytes = size(file.disk, file.editor);
		this.bytes -= bytes;
		task.bytes -= bytes;
	}

	forgetFile(session: Id, message: Id, filePath: string): void {
		const task = this.lookup(session, message);
		if (!task) { return; }
		const key = pathKey(filePath);
		const file = task.files.get(key);
		if (!file) { return; }
		this.release(task, file);
		task.files.set(key, undefined);
		task.restoredHunks.set(key, file.hunkId);
		if (task.unverified.size) { this.noticesChanged.fire(); }
	}

	forget(session: Id, message: Id): void {
		const id = taskKey(session, message);
		const task = id && this.tasks.get(id);
		if (id && task) { this.dropSnapshot(id, task); }
	}

	clear(): void {
		this.tasks.clear();
		this.retired.clear();
		this.retainedNotices.clear();
		this.bytes = 0;
		this.noticesChanged.fire();
	}
}
