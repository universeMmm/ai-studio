/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '../../../../base/common/uri.js';
import { getCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { editorSelectionPrefix, type IStudioEditorContext } from '../../../../platform/ai/browser/studioEditorContext.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';

export class StudioEditorContext implements IStudioEditorContext {
	declare readonly _serviceBrand: undefined;

	constructor(@IEditorService private readonly editors: IEditorService) { }

	readActiveEditor(selectionLimit: number, include?: (uri: URI) => boolean) {
		const editor = getCodeEditor(this.editors.activeTextEditorControl);
		const model = editor?.getModel();
		if (!editor || !model || model.uri.scheme !== 'file' || (include && !include(model.uri))) { return undefined; }
		const sel = editor.getSelection();
		const selection = sel ? model.getValueInRange(sel) : '';
		const start = sel?.getStartPosition() ?? { lineNumber: 1, column: 1 };
		const end = selection.length > selectionLimit
			? model.getPositionAt(model.getOffsetAt(start) + editorSelectionPrefix(selection, selectionLimit).length)
			: sel?.getEndPosition() ?? start;
		return {
			uri: model.uri,
			languageId: model.getLanguageId(),
			line: sel?.positionLineNumber ?? 0,
			column: sel?.positionColumn ?? 0,
			selection,
			modelId: model.id,
			version: model.getVersionId(),
			range: { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column },
		};
	}
}
