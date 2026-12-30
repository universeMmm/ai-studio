/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { decodeBase64, encodeBase64, VSBuffer } from '../../../../base/common/buffer.js';
import { DisposableStore, type IReference, toDisposable } from '../../../../base/common/lifecycle.js';
import { extUriBiasedIgnorePathCase as paths } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { nativeFileOperation, type StudioFileData, StudioFileChanged, StudioFileDenied, type StudioNotebook, type StudioNotebookEdit, type StudioNotebookPage, type StudioNotebookProposal, normalizeFileRealpath } from '../../../../platform/ai/browser/studioFileEdits.js';
import type { DiffHunk, NotebookCellChange } from '../../../../platform/ai/common/aiTypes.js';
import { nativeFilePlatform } from '../../../../platform/ai/common/nativeFileRequest.js';
import { maxNotebookBytes, NotebookDocument, notebookSource } from '../../../../platform/ai/common/notebookDocument.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IFilesConfigurationService } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { StoredFileWorkingCopy, StoredFileWorkingCopyState } from '../../../services/workingCopy/common/storedFileWorkingCopy.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import type { NotebookCellTextModel } from '../../notebook/common/model/notebookCellTextModel.js';
import type { NotebookTextModel } from '../../notebook/common/model/notebookTextModel.js';
import { CellEditType, CellKind, type ICellDto2, type IResolvedNotebookEditorModel, type NotebookData, NotebookWorkingCopyTypeIdentifier } from '../../notebook/common/notebookCommon.js';
import { INotebookEditorModelResolverService } from '../../notebook/common/notebookEditorModelResolverService.js';
import { INotebookExecutionStateService } from '../../notebook/common/notebookExecutionStateService.js';
import { INotebookService } from '../../notebook/common/notebookService.js';

const viewType = 'jupyter-notebook';
const change = () => new StudioFileChanged('Notebook 版本已变化，请重新读取后核对单元格。');
const lineCount = (value: string) => Math.max(1, value.split('\n').length);
const modelIds = new WeakMap<NotebookTextModel, string>();
const cellIds = new WeakMap<NotebookCellTextModel, string>();

function objectId<T extends object>(ids: WeakMap<T, string>, key: T): string {
	let id = ids.get(key);
	if (!id) { id = generateUuid(); ids.set(key, id); }
	return id;
}

function sameDisk(a: StudioFileData, b: StudioFileData): boolean {
	return a.native?.identity === b.native?.identity && a.native?.version === b.native?.version
		&& a.etag === b.etag && a.mtime === b.mtime && a.value.equals(b.value);
}

function cellKind(cell: NotebookCellTextModel): 'code' | 'markdown' {
	return cell.cellKind === CellKind.Markup ? 'markdown' : 'code';
}

/** Keep outputs and attachment metadata inside the bounded window-local undo
 * snapshot. Neither the tool response nor the persisted hunk carries them. */
function snapshot(model: NotebookTextModel): string {
	let size = 0;
	const data = {
		metadata: model.metadata,
		cells: model.cells.map(cell => ({
			cellKind: cell.cellKind, source: cell.getValue(), language: cell.language, mime: cell.mime,
			metadata: cell.metadata, internalMetadata: cell.internalMetadata, collapseState: cell.collapseState,
			outputs: cell.outputs.map(output => ({
				outputId: output.outputId, metadata: output.metadata,
				outputs: output.outputs.map(item => {
					size += item.data.byteLength;
					if (size > maxNotebookBytes) { throw new StudioFileDenied('单元格输出超出撤销容量，未修改。'); }
					return { mime: item.mime, data: encodeBase64(item.data) };
				}),
			})),
		})),
	};
	const value = JSON.stringify(data);
	if (value.length > 8 * 1024 * 1024) { throw new StudioFileDenied('未保存的笔记本超出撤销容量，未修改。'); }
	return value;
}

function unpack(value: string): NotebookData {
	const stored = JSON.parse(value) as NotebookData;
	for (const cell of stored.cells) {
		for (const output of cell.outputs) {
			output.outputs = output.outputs.map(item => {
				if (typeof item.data !== 'string') { throw change(); }
				return { mime: item.mime, data: decodeBase64(item.data) };
			});
		}
	}
	return stored;
}

interface State {
	readonly token: string;
	readonly version: number;
	readonly dirty: boolean;
	readonly disk: StudioFileData;
	readonly document: NotebookDocument;
	readonly cells: readonly NotebookCellTextModel[];
	readonly ids: readonly string[];
}

function capture(model: NotebookTextModel, dirty: boolean, disk: StudioFileData, document = new NotebookDocument(disk.value)): State {
	if (!dirty && model.length !== document.cells.length) { throw change(); }
	const cells = model.cells.slice();
	const ids = cells.map((cell, index) => {
		const saved = document.cells[index];
		const id = cell.metadata.id;
		if (cell.language === 'raw' || !dirty && saved?.kind === 'raw') { throw new StudioFileDenied('当前仅支持代码与 Markdown 单元格。'); }
		if (!dirty && (!saved || saved.kind !== cellKind(cell) || saved.id !== undefined && saved.id !== id
			|| saved.source !== notebookSource(cell.getValue()))) { throw change(); }
		return typeof id === 'string' && /^[\w-]{1,64}$/.test(id) ? id : objectId(cellIds, cell);
	});
	if (new Set(ids).size !== ids.length) { throw new StudioFileDenied('单元格 ID 重复，无法唯一定位。'); }
	return { document, cells, ids, disk, version: model.versionId, dirty, token: generateUuid() };
}

function page(state: State, offset: number, limit: number): StudioNotebookPage {
	const cells: StudioNotebookPage['cells'][number][] = [];
	let size = 0;
	for (let i = offset; i < Math.min(state.cells.length, offset + limit); i++) {
		const cell = state.cells[i];
		const source = cell.getValue();
		size += source.length;
		if (size > 64000) {
			if (!cells.length) { throw new StudioFileDenied('该单元格超出单次读取上限，请先拆分源码。'); }
			break;
		}
		cells.push({ cellId: state.ids[i], index: i, language: cell.language, cellKind: cellKind(cell), source });
	}
	const end = offset + cells.length;
	return {
		version: state.token, documentVersion: state.version, dirty: state.dirty,
		total: state.cells.length, cells, ...(end < state.cells.length && { nextOffset: end }),
	};
}

function describe(state: State, edit: StudioNotebookEdit): NotebookCellChange {
	const { operation, position } = edit;
	const anchor = state.ids.findIndex(id => id === edit.cellId);
	if (operation === 'insert') {
		if (position === 'start' ? state.cells.length || edit.cellId : anchor < 0 || position !== 'before' && position !== 'after') { throw change(); }
		const index = position === 'start' ? 0 : anchor + (position === 'after' ? 1 : 0);
		if (!edit.cellKind) { throw change(); }
		const cellId = generateUuid();
		const language = edit.cellKind === 'markdown' ? 'markdown' : edit.language ?? state.cells.find(cell => cell.cellKind === CellKind.Code)?.language ?? 'plaintext';
		return { operation, index, cellId, persistentId: state.document.supportsIds ? cellId : undefined, cellKind: edit.cellKind, language, version: state.version };
	}
	const target = state.cells[anchor];
	if (!target || anchor < 0) { throw change(); }
	const persistentId = target.metadata.id === state.ids[anchor] ? state.ids[anchor] : undefined;
	return { operation, index: anchor, cellId: state.ids[anchor], persistentId, cellKind: cellKind(target), language: target.language, version: state.version };
}

function insertCell(info: NotebookCellChange, source: string): ICellDto2 {
	return {
		source, language: info.language, cellKind: info.cellKind === 'markdown' ? CellKind.Markup : CellKind.Code,
		metadata: { ...(info.persistentId && { id: info.persistentId }), metadata: {},
			...(info.cellKind === 'code' && { execution_count: null }) }, mime: undefined, outputs: [],
	};
}

interface Recovery {
	readonly hunk: DiffHunk;
	readonly previous?: string;
	readonly original: VSBuffer;
	readonly after: StudioFileData;
	readonly editor?: { readonly model: string; readonly version: number; readonly original: string };
}

/** The host owns working copies. A model reference and an unguessable token
 * bind every proposal to the exact version returned by NotebookRead. */
export class StudioNotebookEdits {
	private readonly recovery = new Map<string, Recovery>();
	private readonly held = new WeakSet<NotebookTextModel>();
	private retainedBytes = 0;

	constructor(
		@INotebookEditorModelResolverService private readonly resolver: INotebookEditorModelResolverService,
		@INotebookService private readonly notebooks: INotebookService,
		@INotebookExecutionStateService private readonly execution: INotebookExecutionStateService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IWorkingCopyService private readonly copies: IWorkingCopyService,
		@IFilesConfigurationService private readonly configuration: IFilesConfigurationService,
		@IFileService private readonly files: IFileService,
	) { }

	private checkResource(uri: URI): void {
		if (!this.trust.isWorkspaceTrusted() || uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment || !/\.ipynb$/i.test(uri.path)) {
			throw new StudioFileDenied('仅支持受信任项目中的本地 .ipynb 文件。');
		}
	}

	private async acquire(uri: URI, aliases: readonly URI[]): Promise<IReference<IResolvedNotebookEditorModel>> {
		this.checkResource(uri);
		const opened = [...new Map([uri, ...aliases].filter(item => this.notebooks.getNotebookTextModel(item)).map(item => [item.toString(), item])).values()];
		if (opened.length > 1) { throw new StudioFileDenied('同一笔记本有多个编辑器版本，请先关闭重复的版本。'); }
		const resource = opened[0] ?? uri;
		if (!paths.isEqual(normalizeFileRealpath(await this.files.realpath(resource)), uri)) { throw change(); }
		this.checkResource(resource);
		const existing = this.notebooks.getNotebookTextModel(resource);
		if (existing && existing.viewType !== viewType) { throw new StudioFileDenied('此文件已用其他笔记本类型打开，请关闭后重试。'); }
		return this.resolver.resolve(resource, viewType, { limits: { size: maxNotebookBytes } });
	}

	private check(model: IResolvedNotebookEditorModel, aliases: readonly URI[], writing: boolean): void {
		const uri = model.resource;
		this.checkResource(uri);
		if (!model.isResolved() || model.isOrphaned() || model.hasErrorState || model.viewType !== viewType
			|| model.notebook !== this.notebooks.getNotebookTextModel(uri) || writing && model.isReadonly()) { throw change(); }
		for (const path of [uri, ...aliases]) {
			if (!paths.isEqual(uri, path) && this.notebooks.getNotebookTextModel(path)) { throw change(); }
			for (const copy of this.copies.getAll(path) ?? []) {
				if (copy instanceof StoredFileWorkingCopy
					&& (copy.hasState(StoredFileWorkingCopyState.PENDING_SAVE) || copy.hasState(StoredFileWorkingCopyState.CONFLICT))) { throw change(); }
				if (copy.isDirty() && (!paths.isEqual(uri, path) || !NotebookWorkingCopyTypeIdentifier.parse(copy.typeId))) {
					throw new StudioFileDenied('此笔记本还有其他类型的未保存编辑，请先核对。');
				}
			}
		}
		if (writing && (this.execution.getCellExecutionsForNotebook(uri).length || this.execution.getExecution(uri))) {
			throw new StudioFileDenied('笔记本正在运行，请等执行结束后再修改。');
		}
	}

	private hold(model: IResolvedNotebookEditorModel): DisposableStore | undefined {
		const notebook = model.notebook;
		if (this.held.has(notebook)) { return undefined; }
		const hold = new DisposableStore();
		hold.add(this.configuration.disableAutoSave(model.resource));
		this.held.add(notebook);
		hold.add(toDisposable(() => this.held.delete(notebook)));
		hold.add(model.onDidChangeDirty(() => { if (!model.isDirty()) { hold.dispose(); } }));
		hold.add(model.onDidSave(() => hold.dispose()));
		hold.add(model.notebook.onWillDispose(() => hold.dispose()));
		return hold;
	}

	async open(uri: URI, aliases: readonly URI[], initial: StudioFileData, signal?: AbortSignal): Promise<StudioNotebook> {
		signal?.throwIfAborted();
		let parsed: NotebookDocument | undefined = new NotebookDocument(initial.value);
		const identity = initial.native?.identity;
		let last = initial;
		const resources = [uri, ...aliases];
		const store = new DisposableStore();
		store.add(this.trust.onDidChangeTrust(() => store.dispose()));
		let model: IResolvedNotebookEditorModel;
		try {
			const ref = await this.acquire(uri, aliases);
			if (store.isDisposed) { ref.dispose(); throw change(); }
			model = store.add(ref).object;
			signal?.throwIfAborted();
		} catch (error) { store.dispose(); throw error; }
		let state: State | undefined;
		const verify = (disk: StudioFileData, writing: boolean) => {
			if (store.isDisposed) { throw change(); }
			if (identity !== disk.native?.identity) { throw new StudioFileDenied('磁盘上的笔记本已被替换，请核对后重新发起任务。'); }
			this.check(model, resources, writing);
		};
		const matches = (read: State, disk: StudioFileData) => model.notebook.versionId === read.version
			&& model.isDirty() === read.dirty && sameDisk(read.disk, disk)
			&& read.cells.length === model.notebook.length && read.cells.every((cell, index) => model.notebook.cells[index] === cell);
		return {
			dispose: () => { state = undefined; store.dispose(); },
			read: async (disk, offset, limit) => {
				verify(disk, false);
				if (!state || !matches(state, disk)) {
					if (!sameDisk(last, disk)) {
						if (model.isDirty()) { throw new StudioFileDenied('笔记本在磁盘和编辑器中均有修改，请先处理两份版本。'); }
						parsed = undefined;
						await model.load({ forceReadFromFile: true, limits: { size: maxNotebookBytes } });
						verify(disk, false);
						if (model.isDirty()) { throw change(); }
					}
					state = capture(model.notebook, model.isDirty(), disk, parsed);
					last = disk;
					parsed = undefined;
				}
				return page(state, offset, limit);
			},
			prepare: async (disk, edit) => {
				verify(disk, true);
				const read = state;
				if (!read || read.token !== edit.version || !matches(read, disk)) { throw change(); }
				const info = describe(read, edit);
				const before = info.operation === 'insert' ? '' : read.cells[info.index].getValue();
				const after = info.operation === 'delete' ? '' : notebookSource(edit.source ?? '');
				if (after.length > 64000 || after.includes('\u0000') || !after.isWellFormed()) { throw new StudioFileDenied('单元格源码无效或超过 64000 字符。'); }
				if (info.operation === 'update' && notebookSource(before) === after) { throw new StudioFileDenied('单元格内容没有变化。'); }
				const bytes = read.dirty ? undefined : read.document.patch(info, after);
				let consumed = false;
				const proposal: StudioNotebookProposal = {
					review: { uri, before, after, dirty: read.dirty, refreshed: false, notebook: info },
					apply: async (current, roots, check, commitSignal) => {
						if (consumed) { throw change(); }
						consumed = true;
						const validate = () => {
							check();
							commitSignal?.throwIfAborted();
							verify(current, true);
							if (read !== state || !matches(read, current)) { throw change(); }
						};
						validate();
						const hunk: DiffHunk = {
							id: generateUuid(), kind: 'edit', filePath: uri.fsPath, notebook: info, status: 'applied',
							originalText: before, modifiedText: after, originalStartLine: 1, modifiedStartLine: 1,
							originalEndLine: lineCount(before), modifiedEndLine: lineCount(after),
						};
						if (bytes) {
							const written = await this.write(uri, roots, current, bytes, validate, commitSignal);
							hunk.fileIdentity = written.native?.identity;
							last = written;
							this.remember(current, { hunk, original: current.value, after: written });
							await this.refresh(model);
						} else {
							const original = snapshot(model.notebook);
							const id = objectId(modelIds, model.notebook);
							const hold = this.hold(model);
							try {
								validate();
								this.editDraft(model, info, after, info.operation === 'update' ? unpack(original).cells[info.index] : undefined);
							} catch (error) { hold?.dispose(); throw error; }
							hunk.fileIdentity = current.native?.identity;
							hunk.editorModel = id;
							this.remember(current, { hunk, original: current.value, after: current, editor: { model: id, version: model.notebook.versionId, original } });
							state = undefined;
							return { hunk, editor: { id, value: original, eol: '\n' } };
						}
						state = undefined;
						return { hunk };
					},
				};
				return proposal;
			},
		};
	}

	private async write(uri: URI, roots: readonly URI[], current: StudioFileData, bytes: VSBuffer, validate: () => void, signal?: AbortSignal): Promise<StudioFileData> {
		validate();
		if (current.native) {
			const written = await nativeFileOperation(roots, uri, signal, { expected: current.native, bytes: bytes.buffer });
			if (!written?.native) { throw change(); }
			return written;
		}
		if (nativeFilePlatform || !current.etag || current.mtime === undefined) { throw change(); }
		const saved = await this.files.writeFile(uri, bytes, { etag: current.etag, mtime: current.mtime });
		return { value: bytes, etag: saved.etag, mtime: saved.mtime };
	}

	private async refresh(model: IResolvedNotebookEditorModel): Promise<void> {
		// The write has committed. Never hide its receipt or replace a new draft
		// if a watcher or editor was active while the native operation completed.
		if (model.isDirty() || !model.isResolved()) { return; }
		try { await model.load({ forceReadFromFile: true, limits: { size: maxNotebookBytes } }); }
		catch { /* The next read checks the live cells against the disk version. */ }
	}

	// A plain text edit can trigger the ipynb extension's deferred execution
	// count cleanup. Replace just the selected cell with its complete DTO so
	// the source changes without manufacturing an execution or losing outputs.
	private editDraft(model: IResolvedNotebookEditorModel, info: NotebookCellChange, source: string, original?: ICellDto2): void {
		const { index, operation } = info;
		if (operation === 'update' && !original) { throw change(); }
		const cells = operation === 'delete' ? [] : [original ? { ...original, source } : insertCell(info, source)];
		model.notebook.applyEdits([{
			editType: CellEditType.Replace, index, count: operation === 'insert' ? 0 : 1, cells,
		}], true, undefined, () => undefined, undefined, true);
		if (cells.length && !info.persistentId) { cellIds.set(model.notebook.cells[index], info.cellId); }
	}

	private size(entry: Recovery): number {
		return entry.original.byteLength + entry.after.value.byteLength + 2 * (entry.editor?.original.length ?? 0);
	}

	private forget(id: string): void {
		const entry = this.recovery.get(id);
		if (entry) {
			this.retainedBytes -= this.size(entry);
			this.recovery.delete(id);
		}
	}

	private remember(before: StudioFileData, entry: Recovery): void {
		const { hunk } = entry;
		const size = this.size(entry);
		while (this.recovery.size && (this.retainedBytes + size > 32 * 1024 * 1024 || this.recovery.size >= 128)) {
			this.forget(this.recovery.keys().next().value!);
		}
		// A new write changes the revision even when undo restores identical
		// bytes. Link only consecutive edits made to the exact same version.
		const prior = [...this.recovery.values()].findLast(item => item.hunk.filePath === hunk.filePath);
		const previous = prior && sameDisk(prior.after, before) && (entry.editor
			? prior.editor?.model === entry.editor.model && prior.editor.version === hunk.notebook?.version
			: !prior.editor) ? prior.hunk.id : undefined;
		this.retainedBytes += size;
		this.recovery.set(hunk.id, { ...entry, previous });
	}

	private async readDisk(uri: URI, roots: readonly URI[], expected: StudioFileData): Promise<StudioFileData> {
		const disk: StudioFileData | undefined = expected.native ? await nativeFileOperation(roots, uri) : await this.files.readFile(uri);
		if (!disk || !sameDisk(disk, expected)) { throw change(); }
		return disk;
	}

	async undo(uri: URI, aliases: readonly URI[], roots: readonly URI[], hunk: DiffHunk, check: () => void): Promise<void> {
		const undo = this.recovery.get(hunk.id);
		const info = hunk.notebook;
		if (!undo || undo.hunk !== hunk || !info || hunk.filePath !== uri.fsPath) { throw new StudioFileDenied('当前窗口已没有这次单元格修改的撤销记录。'); }
		const ref = await this.acquire(uri, aliases);
		const model = ref.object;
		try {
			const validate = () => {
				check();
				this.check(model, aliases, true);
				if (undo.editor && !model.isDirty()) { throw new StudioFileDenied('草稿已保存或关闭，无法单独撤销这次修改。请打开笔记本核对。'); }
				if (this.recovery.get(hunk.id) !== undo || model.isDirty() !== !!undo.editor
					|| undo.editor && (modelIds.get(model.notebook) !== undo.editor.model || model.notebook.versionId !== undo.editor.version)) { throw change(); }
			};
			validate();
			const disk = await this.readDisk(uri, roots, undo.after);
			const prior = undo.previous && this.recovery.get(undo.previous);
			if (undo.editor) {
				const cell = unpack(undo.editor.original).cells[info.index];
				const operation = info.operation === 'update' ? 'update' : info.operation === 'delete' ? 'insert' : 'delete';
				validate();
				this.editDraft(model, { ...info, operation }, hunk.originalText, cell);
				if (prior && prior.editor && snapshot(model.notebook) === undo.editor.original) {
					this.recovery.set(prior.hunk.id, { ...prior, editor: { ...prior.editor, version: model.notebook.versionId } });
				}
			} else {
				const restored = await this.write(uri, roots, disk, undo.original, validate);
				if (prior && this.recovery.get(prior.hunk.id) === prior && restored.value.equals(prior.after.value)) {
					this.recovery.set(prior.hunk.id, { ...prior, after: restored });
				}
				await this.refresh(model);
			}
			this.forget(hunk.id);
		} finally { ref.dispose(); }
	}

	/** Whole-task rollback is explicitly destructive. Restore saved bytes first,
	 * then reinstate the original unsaved cells in the working copy, if any. */
	async restore(uri: URI, aliases: readonly URI[], roots: readonly URI[], original: string | undefined, applyDisk: () => Promise<StudioFileData | undefined>, check: () => void): Promise<void> {
		const data = original === undefined ? undefined : unpack(original);
		const ref = await this.acquire(uri, aliases);
		const model = ref.object;
		const pause = this.configuration.disableAutoSave(model.resource);
		let saved = false;
		const listener = model.onDidSave(() => saved = true);
		try {
			check();
			this.check(model, aliases, true);
			const version = model.notebook.versionId;
			const dirty = model.isDirty();
			const restored = await applyDisk();
			try {
				if (!restored) { throw change(); }
				await this.readDisk(uri, roots, restored);
				check();
				this.check(model, aliases, true);
				if (saved || model.isDirty() !== dirty || dirty && version !== model.notebook.versionId) { throw change(); }
				await model.revert({ force: true });
				await this.readDisk(uri, roots, restored);
				check();
				this.check(model, aliases, true);
				if (saved || model.isDirty()) { throw change(); }
			} catch {
				throw new StudioFileDenied('恢复期间笔记本状态发生变化，请核对磁盘文件和编辑器中的内容。');
			}
			if (data) {
				const hold = this.hold(model);
				try {
					model.notebook.applyEdits([
						{ editType: CellEditType.Replace, index: 0, count: model.notebook.length, cells: data.cells },
						{ editType: CellEditType.DocumentMetadata, metadata: data.metadata },
					], true, undefined, () => undefined, undefined, true);
					if (!model.isDirty()) { throw change(); }
				} catch (error) { hold?.dispose(); throw error; }
			}
		} finally { listener.dispose(); pause.dispose(); ref.dispose(); }
	}
}
