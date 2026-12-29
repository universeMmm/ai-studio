/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import type { IDisposable } from '../../../base/common/lifecycle.js';
import { isWindows } from '../../../base/common/platform.js';
import { extUri } from '../../../base/common/resources.js';
import { hasKey } from '../../../base/common/types.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { localize } from '../../../nls.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { DiffHunk, NotebookCellChange } from '../common/aiTypes.js';
import { getAIStudioIpcRenderer } from '../common/desktopIpc.js';
import type { ExternalFileTarget } from '../common/externalFileAccess.js';
import { nativeFilePlatform, type NativeFileRequest } from '../common/nativeFileRequest.js';
import type { NativeFileExpected, NativeFileParentResult, NativeFileResult, NativeFileRevision } from '../common/nativeFileTypes.js';
import { isWindowsFileRoot } from '../common/windowsFilePath.js';
import type { TeamRequester } from '../common/teamSubagents.js';

export const IStudioFileEdits = createDecorator<IStudioFileEdits>('aiStudioFileEdits');

export interface StudioEditorSnapshot {
	readonly uri: URI;
	readonly id: string;
	readonly version: number;
	readonly value: string;
	readonly eol: string;
	isCurrent(): boolean;
	/** Synchronous check and mutation. May never save the working copy. */
	apply(value: string): void | (() => void);
}

export interface StudioEditReview {
	readonly teamRequester?: TeamRequester;
	notebook?: NotebookCellChange;
	uri: URI;
	before: string;
	after: string;
	dirty: boolean;
	refreshed: boolean;
	/** A live workspace review may expire while the two preview models stay unchanged. */
	source?: {
		readonly resources: readonly URI[];
		validate(): Promise<void>;
	};
}

export interface StudioNotebookEdit {
	readonly operation: 'insert' | 'update' | 'delete';
	readonly version: string;
	readonly cellId?: string;
	readonly position?: 'before' | 'after' | 'start';
	readonly cellKind?: 'markdown' | 'code';
	readonly language?: string;
	readonly source?: string;
}

export interface StudioNotebookPage {
	readonly version: string;
	readonly documentVersion: number;
	readonly dirty: boolean;
	readonly total: number;
	readonly nextOffset?: number;
	readonly cells: readonly {
		readonly cellId: string;
		readonly index: number;
		readonly language: string;
		readonly cellKind: 'markdown' | 'code';
		readonly source: string;
	}[];
}

export interface StudioNotebookProposal {
	readonly review: StudioEditReview;
	apply(disk: StudioFileData, roots: readonly URI[], check: () => void, signal?: AbortSignal): Promise<{
		hunk: DiffHunk;
		editor?: Pick<StudioEditorSnapshot, 'id' | 'value' | 'eol'>;
	}>;
}

/** A reference to one live notebook, retained for this agent turn only. */
export interface StudioNotebook extends IDisposable {
	read(disk: StudioFileData, offset: number, limit: number): Promise<StudioNotebookPage>;
	prepare(disk: StudioFileData, edit: StudioNotebookEdit): Promise<StudioNotebookProposal>;
}

export interface IStudioFileEdits {
	readonly _serviceBrand: undefined;
	readonly useNative: boolean;
	openNotebook?(uri: URI, aliases: readonly URI[], disk: StudioFileData, signal?: AbortSignal): Promise<StudioNotebook>;
	undoNotebookCell?(uri: URI, aliases: readonly URI[], roots: readonly URI[], hunk: DiffHunk, check: () => void): Promise<void>;
	restoreNotebook?(uri: URI, aliases: readonly URI[], roots: readonly URI[], original: string | undefined, applyDisk: () => Promise<StudioFileData | undefined>, check: () => void): Promise<void>;
	requestExternalAccess?(target: ExternalFileTarget, expiresAt: number, signal: AbortSignal): Promise<boolean>;
	isExternalSessionCurrent?(sessionId: string): boolean;
	watchExternalSession?(sessionId: string, cancel: () => void): IDisposable;
	dirtyDocument(uri: URI, aliases: readonly URI[]): Promise<StudioEditorSnapshot | undefined>;
	isDirty(uri: URI, aliases: readonly URI[]): boolean;
	/** A clean Git status cannot account for drafts in the workbench. */
	hasDirtyInRoot?(root: URI): boolean;
	review(request: StudioEditReview, signal?: AbortSignal): Promise<boolean>;
	/** Called only for the explicit whole-task restore, never for an individual review. */
	restoreTaskFile?(uri: URI, aliases: readonly URI[], disk: VSBuffer | undefined, originalEditor: { value: string; eol: string } | undefined, applyDisk: () => Promise<void>): Promise<void>;
}

export interface StudioFileData {
	value: VSBuffer;
	native?: { identity: string; version: string };
	etag?: string;
	mtime?: number;
}

export class StudioFileChanged extends Error { }
export class StudioFileDenied extends Error { }
export const fileAlreadyExistsMessage = localize('studio.fileAlreadyExists', '路径已存在，未覆盖原文件。');

// The disk provider can supply a native path in URI.path. Rebuild a
// Windows file URI so separators and the drive letter compare consistently.
export function normalizeFileRealpath(resource: URI | undefined): URI | undefined {
	if (!isWindows || !nativeFilePlatform || !resource || resource.scheme !== 'file') { return resource; }
	if (resource.authority || resource.query || resource.fragment || !isWindowsFileRoot(resource.fsPath)) { return undefined; }
	return URI.file(resource.fsPath);
}

type FileWrite = { expected: NativeFileExpected; bytes: Uint8Array };
type FileRemoval = { remove: NativeFileRevision };
export function nativeFileOperation(roots: readonly URI[], uri: URI, signal: AbortSignal | undefined, operation: 'probeParent'): Promise<string>;
export function nativeFileOperation(roots: readonly URI[], uri: URI, signal?: AbortSignal, operation?: FileWrite | FileRemoval, onDispatch?: () => void): Promise<StudioFileData | undefined>;
export function nativeFileOperation(roots: readonly URI[], uri: URI, signal?: AbortSignal, operation?: FileWrite | FileRemoval | 'probeParent', onDispatch?: () => void): Promise<StudioFileData | string | undefined> {
	return operateFile(roots, uri, signal, operation, onDispatch, 'vscode:ai-studio:workspaceFile');
}

/** Dedicated IPC pins the target to the application's own global rules.
 * General file tools always use the window's workspace channel. */
export function nativeGlobalRuleOperation(home: URI, uri: URI, signal: AbortSignal, operation: 'probeParent'): Promise<string>;
export function nativeGlobalRuleOperation(home: URI, uri: URI, signal: AbortSignal, operation?: FileWrite): Promise<StudioFileData | undefined>;
export function nativeGlobalRuleOperation(home: URI, uri: URI, signal: AbortSignal, operation?: FileWrite | 'probeParent'): Promise<StudioFileData | string | undefined> {
	return operateFile([home], uri, signal, operation, undefined, 'vscode:ai-studio:globalRule');
}

async function operateFile(roots: readonly URI[], uri: URI, signal: AbortSignal | undefined, operation: FileWrite | FileRemoval | 'probeParent' | undefined, onDispatch: (() => void) | undefined, channel: string): Promise<StudioFileData | string | undefined> {
	signal?.throwIfAborted();
	const local = (resource: URI) => resource.scheme === 'file' && !resource.authority && !resource.query && !resource.fragment;
	if (!local(uri)) { throw new StudioFileDenied('无法核对本地工作区和文件服务。'); }
	const root = roots.filter(r => local(r) && extUri.isEqualOrParent(uri, r)).sort((a, b) => b.path.length - a.path.length)[0];
	const path = root && extUri.relativePath(root, uri);
	const ipc = getAIStudioIpcRenderer();
	if (!path || !ipc?.invoke) { throw new StudioFileDenied('无法核对本地工作区和文件服务。'); }
	const requestId = generateUuid();
	const request: NativeFileRequest = { requestId, root: root.fsPath, path,
		...(typeof operation !== 'object' ? { operation: operation ?? 'read' }
			: hasKey(operation, { remove: true }) ? { operation: 'remove', expected: operation.remove } : { operation: 'write', ...operation }) };
	const cancel = () => void ipc.invoke('vscode:ai-studio:cancelExec', requestId).catch(() => {});
	signal?.addEventListener('abort', cancel, { once: true });
	try {
		onDispatch?.();
		const result = await ipc.invoke<NativeFileResult | NativeFileParentResult>(channel, request);
		if (result.ok) {
			if (operation === 'probeParent' && hasKey(result, { parentIdentity: true })) { return result.parentIdentity; }
			if (operation === 'probeParent' || hasKey(result, { parentIdentity: true })) { throw new StudioFileDenied('无法核对新文件的父目录。'); }
			const { identity, version } = result;
			return { value: VSBuffer.wrap(operation && hasKey(operation, { bytes: true }) ? operation.bytes : result.bytes), native: { identity, version } };
		}
		if (result.reason === 'incomplete') {
			throw new Error('文件操作未完整完成，请检查目标文件。' + (result.recovery ? '恢复材料位于 ' + result.recovery : ''));
		}
		signal?.throwIfAborted();
		switch (result.reason) {
			case 'notFound': if (!operation) { return undefined; } break;
			case 'versionChanged': throw new StudioFileChanged('文件已更新，需要重新核对差异。');
			case 'alreadyExists': throw new StudioFileDenied(fileAlreadyExistsMessage);
			case 'identityChanged': throw new StudioFileDenied('目标文件或目录已被替换，已停止写入。');
			case 'tooLarge': throw new StudioFileDenied('该文件超过本地工具的 16 MiB 上限。');
			case 'unsupported': throw new StudioFileDenied('本机缺少文件操作组件，无法安全执行此次操作。');
			case 'sensitive': throw new StudioFileDenied('无法访问受保护的文件。');
		}
		throw new StudioFileDenied('无法确认文件身份或完成操作，已停止。');
	} finally { signal?.removeEventListener('abort', cancel); }
}
