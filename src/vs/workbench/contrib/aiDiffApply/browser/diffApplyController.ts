/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Review changes that have already been written to the workspace.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../../base/common/objects.js';
import type { TaskDiskRestore, TaskEditFile, TaskEditDescription } from '../../../../platform/ai/common/taskEditHistory.js';
import { resolve } from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { extUri, extUriIgnorePathCase } from '../../../../base/common/resources.js';
import { Queue } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { URI } from '../../../../base/common/uri.js';
import { IStudioFileEdits, nativeFileOperation, type StudioFileData, normalizeFileRealpath } from '../../../../platform/ai/browser/studioFileEdits.js';
import { externalFileOperation, externalText } from '../../../../platform/ai/browser/externalFileOperation.js';
import { isNotebookPath } from '../../../../platform/ai/browser/notebookTools.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import { isWindowsFileRoot, sameWindowsFilePath } from '../../../../platform/ai/common/windowsFilePath.js';
import { isSourceTarget } from '../../../../platform/ai/common/fileDeletion.js';
import { FileOperationResult, FileSystemProviderCapabilities, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IDiffStore } from './diffStore.js';
import type { DiffGroup, DiffHunk } from '../common/diffTypes.js';

export const IDiffApplyController = createDecorator<DiffApplyController>('aiDiffApplyController');
const conflict = () => new Error('文件已发生变化。请打开文件，核对当前内容后再撤销。');

function originalContent(content: string, hunk: DiffHunk): string {
	if (hunk.kind === 'write') {
		if (content !== hunk.modifiedText) { throw conflict(); }
		return hunk.originalText;
	}

	let start = 0;
	for (let line = 1; line < hunk.modifiedStartLine; line++) {
		const newline = content.indexOf('\n', start);
		if (newline === -1) { throw conflict(); }
		start = newline + 1;
	}
	const lineEnd = content.indexOf('\n', start);
	const end = lineEnd === -1 ? content.length : lineEnd;
	if (hunk.modifiedStartColumn !== undefined) {
		if (hunk.modifiedStartColumn < 1 || start + hunk.modifiedStartColumn - 1 > end) { throw conflict(); }
		start += hunk.modifiedStartColumn - 1;
	} else {
		// Legacy changes recorded a line but no column. Only undo an unambiguous match on that line.
		if (!hunk.modifiedText) { throw conflict(); }
		const match = content.indexOf(hunk.modifiedText, start);
		const another = content.indexOf(hunk.modifiedText, match + 1);
		if (match < 0 || match > end || (another >= 0 && another <= end)) { throw conflict(); }
		start = match;
	}
	if (!content.startsWith(hunk.modifiedText, start)) { throw conflict(); }
	if (hunk.beforeAnchor !== undefined && !content.slice(0, start).endsWith(hunk.beforeAnchor)) { throw conflict(); }
	if (hunk.afterAnchor !== undefined && !content.startsWith(hunk.afterAnchor, start + hunk.modifiedText.length)) { throw conflict(); }
	return content.slice(0, start) + hunk.originalText + content.slice(start + hunk.modifiedText.length);
}

export class DiffApplyController extends Disposable {
	declare readonly _serviceBrand: undefined;
	private readonly edits = this._register(new Queue<void>());

	constructor(
		@IDiffStore private readonly store: IDiffStore,
		@ITextFileService private readonly textFiles: ITextFileService,
		@IFileService private readonly files: IFileService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IStudioFileEdits private readonly editsHost: IStudioFileEdits,
	) { super(); }

	acceptHunk(groupId: string, hunkId: string): Promise<void> {
		return this.edits.queue(async () => {
			if (this.reviewTarget(groupId, hunkId)) { this.store.acceptHunk(groupId, hunkId); }
		});
	}

	rejectHunk(groupId: string, hunkId: string): Promise<void> {
		return this.edits.queue(() => this.rejectOne(groupId, hunkId));
	}

	rejectAll(groupId: string): Promise<void> {
		return this.edits.queue(async () => {
			const group = this.store.groups.find(g => g.id === groupId);
			if (group) {
				for (const hunk of [...group.hunks].reverse()) { await this.rejectOne(groupId, hunk.id); }
			}
		});
	}

	/** The caller owns the confirmation. Serialize against individual reviews
	 * and compare the live task to the exact description the user approved. */
	async undoTask(session: string, message: string, expected: TaskEditDescription, failureLabel = (path: string) => path): Promise<{ restored: string[]; failed: string[]; unverified: readonly string[] }> {
		const restored: string[] = [];
		const failed: string[] = [];
		let unverified = expected.unverified;
		const history = this.store.taskHistory;
		await this.edits.queue(async () => {
			const task = history.get(session, message);
			if (!task?.files.length || !equals(expected, history.describe(session, message))) {
				throw new Error('任务记录已变化或已失效，请重新核对。');
			}
			const pending = { ...expected, files: [...expected.files] };
			const verify = () => {
				if (!equals(pending, history.describe(session, message))) { throw new Error('任务记录已变化，请重新核对。'); }
			};
			for (const file of task.files) {
				let diskRestore: TaskDiskRestore | undefined;
				try {
					verify();
					if (file.external) {
						const original = file.disk;
						if (!original || file.editor || file.workspaceRoot || file.relativePath) { throw conflict(); }
						await this.restoreExternal(session, message, file.filePath, file.fileIdentity, verify, () => externalText(original));
					} else {
						await this.restoreTaskFile(file, verify, receipt => diskRestore = receipt);
					}
					verify();
					pending.files = pending.files.filter(item => item.filePath !== file.filePath);
					pending.restoredFiles++;
					this.store.taskFileRestored(session, message, file.filePath);
					restored.push(file.filePath);
				} catch (error) {
					if (diskRestore && history.recordDiskRestore(session, message, file, diskRestore)) {
						pending.files = pending.files.map(item => item.filePath === file.filePath ? { ...item, editorPending: true } : item);
					}
					const stage = diskRestore ? (file.disk ? '磁盘已还原。' : '文件已移除。') : file.diskRestore ? '未再次写入磁盘。' : '';
					failed.push(failureLabel(file.filePath) + ' · ' + stage + (error instanceof Error && error.message ? error.message : '未能完整恢复'));
				}
			}
			// Store listeners can publish new changes or verification notices even
			// while the final restored file is being marked as reviewed.
			const remaining = history.describe(session, message);
			if (remaining) { unverified = remaining.unverified; }
			if (!failed.length) {
				if (!remaining || remaining.files.length || remaining.restoredFiles !== pending.restoredFiles || remaining.totalFiles !== pending.totalFiles) {
					failed.push('任务记录已变化，请重新核对。');
				} else { history.forget(session, message); }
			}
		});
		return { restored, failed, unverified };
	}

	private async restoreExternal(sessionId: string | undefined, requestId: string, path: string, identity: string | undefined, check: () => void, restore: (text: string) => string): Promise<void> {
		if (!sessionId || !requestId || !identity) { throw conflict(); }
		await externalFileOperation(this.editsHost, { sessionId, requestId, toolCallId: generateUuid(), path, tool: 'undo' }, {
			check, update: (text, current) => {
				if (current !== identity) { throw conflict(); }
				return restore(text);
			},
		});
	}

	private async restoreTaskFile(file: TaskEditFile, verify: () => void, didRestoreDisk: (receipt: TaskDiskRestore) => void): Promise<void> {
		if (!this.editsHost.restoreTaskFile) { throw new Error('当前环境不支持整次撤销。'); }
		const resource = URI.file(file.filePath);
		const identity = isWindows ? extUriIgnorePathCase : extUri;
		const root = URI.file(file.workspaceRoot);
		const authorized = () => {
			verify();
			return this.workspace.getWorkspace().folders.some(folder => identity.isEqual(folder.uri, root));
		};
		if (!authorized() || !identity.isEqual(resource, URI.joinPath(root, file.relativePath))) { throw conflict(); }
		const missing = file.diskRestore ? !file.disk : file.kind === 'delete';
		const { uri, editorResources, canonicalRoots } = await this.resolveWorkspaceFile(resource, missing);
		if (isNotebookPath(uri.fsPath) !== !!file.notebook) { throw conflict(); }
		if (!identity.isEqual(resource, uri) || !canonicalRoots.some(candidate => identity.isEqual(candidate, root))) { throw conflict(); }
		const writeDisk = async (): Promise<StudioFileData | undefined> => {
			if (!authorized()) { throw conflict(); }
			if (file.kind === 'delete') {
				if (!file.restoreParent || !this.editsHost.useNative || !isSourceTarget(file.relativePath)
					|| await nativeFileOperation(canonicalRoots, uri, undefined, 'probeParent') !== file.restoreParent) { throw conflict(); }
				if (!authorized()) { throw conflict(); }
				if (file.disk) {
					return nativeFileOperation(canonicalRoots, uri, undefined, { expected: { create: true, parentIdentity: file.restoreParent }, bytes: file.disk.buffer });
				}
				return;
			}
			// Later edits to the same file are intentionally overwritten. A different
			// target, unverified parent or concurrent change is still a conflict.
			const latest: StudioFileData | undefined = this.editsHost.useNative ? await nativeFileOperation(canonicalRoots, uri) : await this.files.readFile(uri);
			if (!latest || !authorized()) { throw conflict(); }
			if (this.editsHost.useNative) {
				const revision = latest.native;
				if (!revision || revision.identity !== file.fileIdentity) { throw conflict(); }
				if (!file.disk) { await nativeFileOperation(canonicalRoots, uri, undefined, { remove: revision }); }
				else if (!file.disk.equals(latest.value)) { return nativeFileOperation(canonicalRoots, uri, undefined, { expected: revision, bytes: file.disk.buffer }); }
			} else if (!file.disk) {
				await this.removeCreatedFile(uri, latest.value, () => !authorized());
			} else if (!file.disk.equals(latest.value)) {
				const current = await this.resolveWorkspaceFile(resource);
				if (!authorized() || !identity.isEqual(current.uri, uri)) { throw conflict(); }
				const stat = await this.files.writeFile(uri, file.disk, { mtime: latest.mtime, etag: latest.etag });
				return { value: file.disk, mtime: stat.mtime, etag: stat.etag };
			}
			return file.disk ? latest : undefined;
		};
		const applyOrVerifyDisk = async (): Promise<StudioFileData | undefined> => {
			const receipt = file.diskRestore;
			if (!receipt) {
				const result = await writeDisk();
				if (!!result !== !!file.disk) { throw conflict(); }
				didRestoreDisk(result?.native ?? { etag: result?.etag, mtime: result?.mtime });
				return result;
			}
			// A previous attempt completed the disk step but not the editor step.
			// Recheck the exact post-restore state without ever rewriting it.
			if (!authorized()) { throw conflict(); }
			if (!file.disk) {
				if (this.editsHost.useNative) {
					await nativeFileOperation(canonicalRoots, uri, undefined, 'probeParent');
				} else {
					try { await this.files.stat(uri); throw conflict(); }
					catch (error) { if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { throw error; } }
				}
				if (!authorized()) { throw conflict(); }
				return;
			}
			const latest: StudioFileData | undefined = this.editsHost.useNative ? await nativeFileOperation(canonicalRoots, uri) : await this.files.readFile(uri);
			if (!latest || !authorized() || !file.disk.equals(latest.value)
				|| latest.native?.identity !== receipt.identity || latest.native?.version !== receipt.version
				|| latest.etag !== receipt.etag || latest.mtime !== receipt.mtime) {
				throw new Error('上次恢复后磁盘文件已变化，请核对当前文件和编辑器。');
			}
			return latest;
		};
		let diskChecked = false;
		const restoreDisk = async () => {
			const result = await applyOrVerifyDisk();
			diskChecked = true;
			return result;
		};
		if (file.notebook) {
			if (!this.editsHost.restoreNotebook || !file.disk || file.kind !== 'edit') { throw conflict(); }
			await this.editsHost.restoreNotebook(uri, editorResources, canonicalRoots, file.editor?.value, restoreDisk, () => {
				if (!authorized()) { throw conflict(); }
			});
		} else {
			await this.editsHost.restoreTaskFile(uri, editorResources, file.disk, file.editor, async () => { await restoreDisk(); });
		}
		if (!diskChecked) { throw new Error('未能核对磁盘状态，请重试。'); }
	}

	private async removeCreatedFile(uri: URI, expected: VSBuffer, invalidated: () => boolean): Promise<void> {
		const captured = URI.joinPath(uri, '..', '.ai-studio-review-' + generateUuid());
		await this.files.move(uri, captured, false);
		try {
			const latest = await this.files.readFile(captured);
			if (!latest.value.equals(expected) || invalidated()) { throw conflict(); }
			await this.files.del(captured, { useTrash: this.files.hasCapability(captured, FileSystemProviderCapabilities.Trash) });
		} catch (error) {
			try { await this.files.move(captured, uri, false); }
			catch { throw new Error('文件在撤销期间发生变化。原文件保存在 ' + captured.fsPath); }
			throw error;
		}
	}

	// Check inside the queue. An earlier whole-task undo may have restored
	// the disk while leaving the editor pending since this action was clicked.
	private reviewTarget(groupId: string, hunkId: string): { group: DiffGroup; hunk: DiffHunk } | undefined {
		const group = this.store.groups.find(g => g.id === groupId);
		const hunk = group?.hunks.find(h => h.id === hunkId && h.status === 'applied');
		if (!group || !hunk) { return; }
		if (this.store.taskHistory.editorPending(group.sessionId, group.chatMessageId, hunk.filePath)) {
			throw new Error('磁盘已还原，请在“变更”中选择“继续撤销”来恢复编辑器。');
		}
		return { group, hunk };
	}

	private async rejectOne(groupId: string, hunkId: string): Promise<void> {
		const target = this.reviewTarget(groupId, hunkId);
		if (!target) { return; }
		const { group, hunk } = target;
		if (hunk.external) {
			if (hunk.kind !== 'write' && hunk.kind !== 'edit' || hunk.editorModel || hunk.workspaceRoot || hunk.relativePath) { throw conflict(); }
			await this.restoreExternal(group.sessionId, group.chatMessageId, hunk.filePath, hunk.fileIdentity, () => {
				if (!this.store.groups.includes(group) || !group.hunks.includes(hunk) || hunk.status !== 'applied') { throw conflict(); }
			}, text => originalContent(text, hunk));
			this.store.rejectHunk(groupId, hunkId);
			return;
		}
		if (isWindows && this.editsHost.useNative && !isWindowsFileRoot(hunk.filePath)) { throw conflict(); }
		const { uri, editorResources, canonicalRoots } = await this.resolveWorkspaceFile(URI.file(resolve(hunk.filePath)), hunk.kind === 'delete');
		if (isNotebookPath(uri.fsPath) !== !!hunk.notebook) { throw conflict(); }
		if (hunk.notebook) {
			if (!this.editsHost.undoNotebookCell || hunk.kind !== 'edit' || hunk.filePath !== uri.fsPath) { throw conflict(); }
			await this.editsHost.undoNotebookCell(uri, editorResources, canonicalRoots, hunk, () => {
				if (!this.store.groups.includes(group) || !group.hunks.includes(hunk) || hunk.status !== 'applied') { throw conflict(); }
			});
			this.store.rejectHunk(groupId, hunkId);
			return;
		}
		const isDirty = () => editorResources.some(resource => this.textFiles.isDirty(resource));
		if (!hunk.editorModel && isDirty()) { throw new Error('请先保存文件中的编辑，再撤销助手的变更。'); }
		if (hunk.kind === 'delete') {
			const root = canonicalRoots.filter(root => extUri.isEqualOrParent(uri, root)).sort((a, b) => b.path.length - a.path.length)[0];
			if (!root || !this.editsHost.useNative || !hunk.restoreParent || !isSourceTarget(extUri.relativePath(root, uri) ?? '')
				|| hunk.modifiedText || hunk.editorModel || await nativeFileOperation(canonicalRoots, uri, undefined, 'probeParent') !== hunk.restoreParent || isDirty()) {
				throw conflict();
			}
			const restored = await nativeFileOperation(canonicalRoots, uri, undefined, {
				expected: { create: true, parentIdentity: hunk.restoreParent }, bytes: VSBuffer.fromString(hunk.originalText).buffer,
			});
			if (!restored?.native) { throw conflict(); }
			this.store.taskHistory.recordIndividualUndo(group.sessionId, group.chatMessageId, hunk, restored.native.identity);
			this.store.rejectHunk(groupId, hunkId);
			return;
		}
		const file: StudioFileData | undefined = this.editsHost.useNative
			? await nativeFileOperation(canonicalRoots, uri)
			: await this.files.readFile(uri);
		if (!file || hunk.fileIdentity && hunk.fileIdentity !== file.native?.identity) { throw conflict(); }
		const editor = await this.editsHost.dirtyDocument(uri, editorResources);
		if (editor) {
			if (!hunk.editorModel || hunk.editorModel !== editor.id || !editor.isCurrent()) { throw conflict(); }
			editor.apply(originalContent(editor.value, hunk));
			this.store.rejectHunk(groupId, hunkId);
			return;
		}
		if (isDirty()) { throw conflict(); }
		const content = file.value.toString();
		if (hunk.kind === 'create') {
			if (content !== hunk.modifiedText) { throw conflict(); }
			if (file.native) {
				await nativeFileOperation(canonicalRoots, uri, undefined, { remove: file.native });
			} else {
				// Capture the file before deleting. A concurrent replacement at its original path
				// must survive even when it has the same size as the agent's version.
				await this.removeCreatedFile(uri, file.value, isDirty);
			}
			this.store.taskHistory.recordIndividualUndo(group.sessionId, group.chatMessageId, hunk);
		} else {
			const previous = originalContent(content, hunk);
			const value = VSBuffer.fromString(previous);
			if (file.native) {
				await nativeFileOperation(canonicalRoots, uri, undefined, { expected: file.native, bytes: value.buffer });
			} else {
				await this.files.writeFile(uri, value, { etag: file.etag, mtime: file.mtime });
			}
		}
		this.store.rejectHunk(groupId, hunkId);
	}

	private async resolveWorkspaceFile(resource: URI, missing = false): Promise<{ uri: URI; editorResources: URI[]; canonicalRoots: URI[] }> {
		const roots = this.workspace.getWorkspace().folders.map(folder => folder.uri).filter(uri => uri.scheme === 'file');
		const windows = isWindows && this.editsHost.useNative;
		if (windows && !isWindowsFileRoot(resource.fsPath)) { throw conflict(); }
		const canonicalPath = async (uri: URI) => {
			if (windows && (uri.authority || uri.query || uri.fragment || !isWindowsFileRoot(uri.fsPath))) { throw conflict(); }
			const resolved = await this.files.realpath(uri);
			const canonical = windows ? normalizeFileRealpath(resolved) : resolved;
			if (!canonical || canonical.scheme !== 'file') { throw new Error('无法验证文件的真实路径，不能撤销变更。'); }
			if (windows && !sameWindowsFilePath(uri.fsPath, canonical.fsPath)) { throw conflict(); }
			return canonical;
		};
		const [uri, ...canonicalRoots] = await Promise.all([missing ? resource : canonicalPath(resource), ...roots.map(canonicalPath)]);
		if (isSensitiveFile(resource.fsPath) || isSensitiveFile(uri.fsPath)) { throw new Error('不能通过审查记录修改受保护文件。'); }
		const identity = isWindows ? extUriIgnorePathCase : extUri;
		const editorResources = [resource, uri];
		let inside = false;
		for (let i = 0; i < roots.length; i++) {
			if (identity.isEqualOrParent(uri, canonicalRoots[i])) {
				inside = true;
				// Editors may use the workspace alias while tools record the canonical path.
				const relative = identity.relativePath(canonicalRoots[i], uri);
				if (relative !== undefined) { editorResources.push(URI.joinPath(roots[i], relative)); }
			}
		}
		if (!inside) { throw new Error('该文件位于当前工作区之外。'); }
		return { uri, editorResources, canonicalRoots };
	}
}
