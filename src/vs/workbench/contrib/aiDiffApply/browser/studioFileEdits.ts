/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../../base/common/async.js';
import type { VSBuffer } from '../../../../base/common/buffer.js';
import { EndOfLineSequence } from '../../../../editor/common/model.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { commonPrefixLength, commonSuffixLength, isHighSurrogate, isLowSurrogate } from '../../../../base/common/strings.js';
import type { URI } from '../../../../base/common/uri.js';
import { Range } from '../../../../editor/common/core/range.js';
import { IStudioFileEdits, type StudioEditReview, type StudioEditorSnapshot, StudioFileChanged, type StudioFileData, StudioFileDenied, normalizeFileRealpath } from '../../../../platform/ai/browser/studioFileEdits.js';
import type { DiffHunk } from '../../../../platform/ai/common/aiTypes.js';
import type { ExternalFileTarget } from '../../../../platform/ai/common/externalFileAccess.js';
import { nativeFilePlatform } from '../../../../platform/ai/common/nativeFileRequest.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IFilesConfigurationService } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { ITextFileService, TextFileEditorModelState, type IResolvedTextFileEditorModel } from '../../../services/textfile/common/textfiles.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import type { AIContextView } from '../../aiContextView/browser/aiContextView.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { reviewStudioEdit } from './studioEditReview.js';
import { StudioNotebookEdits } from './studioNotebookEdits.js';

function splitsCharacter(text: string, index: number): boolean {
	return isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))
		|| text[index - 1] === '\r' && text[index] === '\n';
}

export class StudioFileEdits implements IStudioFileEdits {
	declare readonly _serviceBrand: undefined;
	readonly useNative = nativeFilePlatform;
	private readonly externalDecisions = new Sequencer();
	private notebookHost?: StudioNotebookEdits;

	constructor(
		@ITextFileService private readonly text: ITextFileService,
		@IWorkingCopyService private readonly copies: IWorkingCopyService,
		@IFilesConfigurationService private readonly configuration: IFilesConfigurationService,
		@IFileService private readonly files: IFileService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IEditorService private readonly editors: IEditorService,
	) { }

	private get notebooks(): StudioNotebookEdits {
		return this.notebookHost ??= this.instantiation.createInstance(StudioNotebookEdits);
	}

	openNotebook(uri: URI, aliases: readonly URI[], disk: StudioFileData, signal?: AbortSignal) {
		return this.notebooks.open(uri, aliases, disk, signal);
	}

	undoNotebookCell(uri: URI, aliases: readonly URI[], roots: readonly URI[], hunk: DiffHunk, check: () => void) {
		return this.notebooks.undo(uri, aliases, roots, hunk, check);
	}

	restoreNotebook(uri: URI, aliases: readonly URI[], roots: readonly URI[], original: string | undefined, applyDisk: () => Promise<StudioFileData | undefined>, check: () => void) {
		return this.notebooks.restore(uri, aliases, roots, original, applyDisk, check);
	}

	review(request: StudioEditReview, signal?: AbortSignal): Promise<boolean> {
		return this.instantiation.invokeFunction(reviewStudioEdit, request, signal);
	}

	isExternalSessionCurrent(sessionId: string): boolean {
		return this.instantiation.invokeFunction(accessor => {
			const resource = accessor.get(IChatWidgetService).lastFocusedWidget?.viewModel?.sessionResource;
			return !!resource && resource.toString() === sessionId && !accessor.get(IChatService).isLocalSessionDeleted?.(resource);
		});
	}

	watchExternalSession(sessionId: string, cancel: () => void): DisposableStore {
		const { chats, service, workspace } = this.instantiation.invokeFunction(accessor => ({
			chats: accessor.get(IChatWidgetService),
			service: accessor.get(IChatService), workspace: accessor.get(IWorkspaceContextService),
		}));
		const store = new DisposableStore();
		// Invalidate even a temporary switch during the native read or diff review.
		store.add(chats.onDidChangeFocusedSession(() => { if (!this.isExternalSessionCurrent(sessionId)) { cancel(); } }));
		const widget = chats.lastFocusedWidget;
		if (widget) { store.add(widget.onDidHide(cancel)); }
		store.add(service.onDidDisposeSession(e => {
			if (e.sessionResources.some(resource => resource.toString() === sessionId)) { cancel(); }
		}));
		store.add(workspace.onDidChangeWorkspaceFolders(cancel));
		return store;
	}

	async requestExternalAccess(target: ExternalFileTarget, expiresAt: number, signal: AbortSignal): Promise<boolean> {
		if (signal.aborted || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt || !this.isExternalSessionCurrent(target.sessionId)) { return false; }
		const views = this.instantiation.invokeFunction(accessor => accessor.get(IViewsService));
		const store = new DisposableStore();
		const lifetime = new AbortController();
		const interrupt = AbortSignal.any([signal, lifetime.signal]);
		const current = () => !interrupt.aborted && Date.now() < expiresAt && this.isExternalSessionCurrent(target.sessionId);
		try {
			return await this.externalDecisions.queue(async () => {
				if (!current()) { return false; }
				const view = await views.openView<AIContextView>('ai-studio.context', false);
				if (!view?.isBodyVisible() || !current()) { return false; }
				store.add(view.onDidChangeBodyVisibility(visible => { if (!visible) { lifetime.abort(); } }));
				const allowed = await view.requestExternalAccess(target, expiresAt, interrupt);
				return allowed && view.isBodyVisible() && current();
			});
		} finally {
			store.dispose();
		}
	}

	isDirty(uri: URI, aliases: readonly URI[]): boolean {
		return this.copies.isDirty(uri) || aliases.some(alias => this.copies.isDirty(alias));
	}

	hasDirtyInRoot(root: URI): boolean {
		return this.copies.dirtyWorkingCopies.some(({ resource }) => {
			const local = resource.scheme === 'untitled' ? resource.with({ scheme: 'file' }) : resource;
			return extUriBiasedIgnorePathCase.isEqualOrParent(local, root);
		});
	}

	private holdAutoSave(file: IResolvedTextFileEditorModel): DisposableStore {
		const hold = new DisposableStore();
		hold.add(this.configuration.disableAutoSave(file.resource));
		hold.add(file.onDidChangeDirty(() => { if (!file.isDirty()) { hold.dispose(); } }));
		hold.add(file.onDidSave(() => hold.dispose()));
		hold.add(file.textEditorModel.onWillDispose(() => hold.dispose()));
		return hold;
	}

	async restoreTaskFile(uri: URI, aliases: readonly URI[], disk: VSBuffer | undefined, originalEditor: { value: string; eol: string } | undefined, applyDisk: () => Promise<void>): Promise<void> {
		const dirty = await this.dirtyDocument(uri, aliases);
		const open = new Set([uri, ...aliases, ...(dirty ? [dirty.uri] : [])].map(resource => this.text.files.get(resource)).filter(file => !!file));
		if (open.size > 1 || originalEditor && !disk) { throw new StudioFileDenied('无法唯一确定要恢复的编辑器。'); }
		const file = [...open][0];
		if (file && (!file.isResolved() || file.isReadonly() || file.hasState(TextFileEditorModelState.PENDING_SAVE))) {
			throw new StudioFileDenied('编辑器尚未就绪、为只读或正在保存。');
		}
		const pause = this.configuration.disableAutoSave(file?.resource ?? uri);
		try {
			if (dirty && !dirty.isCurrent() || !dirty && this.isDirty(uri, aliases)) { throw new StudioFileChanged(); }
			await applyDisk();
			if (dirty && !dirty.isCurrent() || !dirty && this.isDirty(uri, aliases)) {
				throw new StudioFileDenied('编辑器有新改动，已保留当前内容。');
			}
			if (!disk) {
				if (file) {
					await file.revert({ soft: true });
					await this.editors.closeEditors(this.editors.findEditors(file.resource));
				}
				return;
			}
			// A forced reload resets the model's saved version before rebuilding any
			// original unsaved edits. Never save a draft into the restored file.
			if (file) { await file.revert(); }
			if (!originalEditor) {
				if (file?.isDirty()) { throw new StudioFileDenied('编辑器仍有未保存内容，请核对。'); }
				return;
			}
			const document = file ?? await this.text.files.resolve(uri);
			if (!document.isResolved() || this.text.isDirty(document.resource) || document.isReadonly()) { throw new StudioFileDenied('无法恢复原有草稿。'); }
			const model = document.textEditorModel;
			const hold = this.holdAutoSave(document);
			try {
				model.pushStackElement();
				if (model.getEOL() !== originalEditor.eol) { model.pushEOL(originalEditor.eol === '\r\n' ? EndOfLineSequence.CRLF : EndOfLineSequence.LF); }
				model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: originalEditor.value }], () => null);
				model.pushStackElement();
				if (!document.isDirty() || model.getValue() !== originalEditor.value) { throw new StudioFileDenied('未能完整恢复草稿，请核对编辑器。'); }
			} catch (error) { hold.dispose(); throw error; }
		} finally { pause.dispose(); }
	}

	async dirtyDocument(uri: URI, aliases: readonly URI[]): Promise<StudioEditorSnapshot | undefined> {
		const matches: IResolvedTextFileEditorModel[] = [];
		for (const file of this.text.files.models) {
			if (file.resource.scheme !== 'file' || !file.isDirty()) { continue; }
			if (!extUriBiasedIgnorePathCase.isEqual(file.resource, uri) && !aliases.some(alias => extUriBiasedIgnorePathCase.isEqual(file.resource, alias))) {
				const real = normalizeFileRealpath(await this.files.realpath(file.resource).catch(() => undefined));
				if (!real || !extUriBiasedIgnorePathCase.isEqual(real, uri)) { continue; }
			}
			if (file.isDirty()) { matches.push(file); }
		}
		if (!matches.length && !this.isDirty(uri, aliases)) { return undefined; }
		if (matches.length !== 1) { throw new StudioFileDenied('该文件存在无法唯一确定的未保存编辑，请先核对打开的文档。'); }
		const file = matches[0];
		if (file.hasState(TextFileEditorModelState.PENDING_SAVE)) {
			await file.joinState(TextFileEditorModelState.PENDING_SAVE);
			throw new StudioFileChanged('文件刚刚保存，需要重新核对磁盘内容。');
		}
		if (!file.isDirty()) { return undefined; }
		const model = file.textEditorModel;
		const version = model.getVersionId();
		const current = () => !model.isDisposed() && file.isDirty() && file.textEditorModel === model
			&& !file.hasState(TextFileEditorModelState.PENDING_SAVE) && model.getVersionId() === version;
		return {
			uri: file.resource, id: model.id, version, value: model.getValue(), eol: model.getEOL(), isCurrent: current,
			apply: value => {
				if (!current()) { throw new StudioFileChanged('编辑器内容发生变化。'); }
				if (file.isReadonly()) { throw new StudioFileDenied('文档是只读的，未应用修改。'); }
				// Retain the user's unsaved state until an explicit save, revert, or close.
				const hold = this.holdAutoSave(file);
				try {
					const before = model.getValue();
					// Monaco expands a partial surrogate or CRLF selection. Keep both
					// ends of the replacement on the same boundaries as the selected text.
					let start = commonPrefixLength(before, value);
					if (splitsCharacter(before, start) || splitsCharacter(value, start)) { start--; }
					let end = Math.min(commonSuffixLength(before, value), before.length - start, value.length - start);
					if (splitsCharacter(before, before.length - end) || splitsCharacter(value, value.length - end)) { end--; }
					const range = Range.fromPositions(model.getPositionAt(start), model.getPositionAt(before.length - end));
					model.pushStackElement();
					model.pushEditOperations(null, [{ range, text: value.slice(start, value.length - end) }], () => null);
					model.pushStackElement();
					const appliedVersion = model.getVersionId();
					return () => {
						if (model.isDisposed() || model.getVersionId() !== appliedVersion || model.getValue() !== value) {
							throw new StudioFileDenied('未能登记审查记录，编辑器已有后续改动，请核对文档。');
						}
						model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: before }], () => null);
						model.pushStackElement();
						hold.dispose();
					};
				} catch (error) { hold.dispose(); throw error; }
			}
		};
	}
}
