/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { cancelOnDispose, type CancellationToken } from '../../../../base/common/cancellation.js';
import type { Event } from '../../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import type { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import type { Position } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import type { InlineCompletionContext, InlineCompletions, InlineCompletionsProvider } from '../../../../editor/common/languages.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import type { IAICompletionService } from '../../../../platform/ai/browser/aiCompletionService.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';

interface CompletionHost {
	/** Only an enabled, local and trusted workspace with a focused text editor. */
	activeEditor(): ICodeEditor | undefined;
	readonly onDidInvalidate: Event<void>;
	dismiss(editor: ICodeEditor, list: InlineCompletions): void;
}

export class AIInlineCompletionProvider extends Disposable implements InlineCompletionsProvider {
	static readonly selector = [{ scheme: 'file' }, { scheme: 'untitled' }];
	readonly displayName = 'AI Studio';
	private readonly pending = this._register(new MutableDisposable<DisposableStore>());
	private readonly results = this._register(new DisposableMap<InlineCompletions, DisposableStore>());

	constructor(private readonly service: IAICompletionService, private readonly host: CompletionHost) {
		super();
	}

	async provideInlineCompletions(model: ITextModel, position: Position, context: InlineCompletionContext, token: CancellationToken): Promise<InlineCompletions | undefined> {
		const editor = this.host.activeEditor();
		const uri = model.uri;
		const draft = uri.scheme === 'untitled' && /^Untitled-\d+$/.test(uri.path);
		if (!editor || token.isCancellationRequested || !context.includeInlineCompletions || context.selectedSuggestionInfo
			|| (uri.scheme !== 'file' && uri.scheme !== 'untitled') || uri.authority || uri.query || uri.fragment
			|| (!draft && !uri.path.startsWith('/')) || uri.path.startsWith('//') || isSensitiveFile(uri.fsPath) || model.isDisposed()) { return undefined; }

		const version = model.getVersionId();
		const languageId = model.getLanguageId();
		const current = () => {
			if (this.host.activeEditor() !== editor || !editor.hasTextFocus() || editor.getModel() !== model
				|| model.isDisposed() || model.getVersionId() !== version || model.getLanguageId() !== languageId
				|| editor.getOption(EditorOption.readOnly) || !editor.getOption(EditorOption.inlineSuggest).enabled) { return false; }
			const selections = editor.getSelections();
			return selections?.length === 1 && selections[0].isEmpty() && position.equals(selections[0].getPosition());
		};
		if (!current()) { return undefined; }

		const guard = this.pending.value = new DisposableStore();
		const request = cancelOnDispose(guard);
		let list: InlineCompletions | undefined;
		const invalidate = () => {
			guard.dispose();
			if (list) { this.host.dismiss(editor, list); }
		};
		guard.add(this.host.onDidInvalidate(invalidate));
		guard.add(editor.onDidChangeModelContent(invalidate));
		guard.add(editor.onDidChangeModelLanguage(invalidate));
		guard.add(editor.onDidChangeModel(invalidate));
		guard.add(editor.onDidChangeCursorSelection(invalidate));
		guard.add(editor.onDidBlurEditorText(invalidate));
		guard.add(editor.onDidDispose(invalidate));
		guard.add(editor.onDidChangeConfiguration(e => {
			if (e.hasChanged(EditorOption.readOnly) || e.hasChanged(EditorOption.inlineSuggest)) { invalidate(); }
		}));
		const cancel = token.onCancellationRequested(invalidate);
		try {
			const offset = model.getOffsetAt(position);
			const prefix = model.getValueInRange(Range.fromPositions(model.getPositionAt(Math.max(0, offset - 2048)), position));
			const suffix = model.getValueInRange(Range.fromPositions(position, model.getPositionAt(offset + 512)));
			if (!prefix.trim() && !suffix.trim()) { return undefined; }
			const result = await this.service.provideInlineCompletion(prefix, suffix, {
				filePath: draft ? '' : uri.fsPath, content: '', languageId,
				cursorLine: position.lineNumber, cursorColumn: position.column,
			}, request);
			if (!result || token.isCancellationRequested || request.isCancellationRequested || !current()) { return undefined; }
			const insertText = result.text.replace(/[\r\n]+$/, '');
			if (!insertText.trim() || (/[\r\n]/.test(insertText) && position.column !== model.getLineMaxColumn(position.lineNumber))) { return undefined; }

			// Anchor the edit to the caret, never replacing a word or the suffix.
			// The editor owns Tab, Esc and undo. Guard the result through display as
			// well as transport so native prefix reuse cannot move a stale edit.
			const range = Range.fromPositions(position);
			list = { items: [{ insertText, range, showRange: range, doNotLog: true }], enableForwardStability: false };
			this.pending.clearAndLeak();
			this.results.set(list, guard);
			return list;
		} finally {
			cancel.dispose();
			if (this.pending.value === guard) { this.pending.clear(); }
		}
	}

	disposeInlineCompletions(list: InlineCompletions): void {
		this.results.deleteAndDispose(list);
	}
}
