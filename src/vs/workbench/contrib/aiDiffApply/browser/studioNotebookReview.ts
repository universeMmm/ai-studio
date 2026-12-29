/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isEqual } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';
import type { ILanguageService } from '../../../../editor/common/languages/language.js';
import { localize } from '../../../../nls.js';
import type { IEditorService } from '../../../services/editor/common/editorService.js';
import { getNotebookEditorFromEditorPane } from '../../notebook/browser/notebookBrowser.js';
import { CellKind } from '../../notebook/common/notebookCommon.js';
import type { DiffHunk } from '../common/diffTypes.js';

type CellChange = NonNullable<DiffHunk['notebook']>;

export function notebookChangeLabel(cell: CellChange): string {
	const kind = cell.cellKind === 'markdown' ? 'Markdown' : localize('studio.cell.code', '代码');
	switch (cell.operation) {
		case 'insert': return localize('studio.cell.insert', '插入第 {0} 格 · {1}', cell.index + 1, kind);
		case 'delete': return localize('studio.cell.delete', '删除第 {0} 格 · {1}', cell.index + 1, kind);
		case 'update': return localize('studio.cell.update', '更新第 {0} 格 · {1}', cell.index + 1, kind);
	}
}

export function notebookVersionLabel(cell: CellChange): string {
	return localize('studio.cell.version', '文档版本 {0}', cell.version);
}

/** The diff snapshots hold source code, never the JSON document or output. */
export function snapshotLanguage(languages: ILanguageService, uri: URI, cell: CellChange | undefined) {
	if (!cell) { return languages.createByFilepathOrFirstLine(uri); }
	const language = cell.cellKind === 'markdown' ? 'markdown' : cell.language;
	return languages.createById(languages.isRegisteredLanguageId(language) ? language : 'plaintext');
}

/** Positions are historical. Never select today's cell by yesterday's ordinal. */
export async function openNotebookChange(editors: IEditorService, uri: URI, hunk: DiffHunk): Promise<void> {
	const info = hunk.notebook;
	const pane = await editors.openEditor({ resource: uri, options: { pinned: true } });
	if (!pane || editors.activeEditorPane !== pane || !info?.persistentId || info.operation === 'delete') { return; }
	const editor = getNotebookEditorFromEditorPane(pane);
	if (!editor?.hasModel() || !isEqual(editor.textModel.uri, uri)) { return; }
	const matches = editor.textModel.cells.filter(cell => cell.metadata.id === info.persistentId);
	const kind = info.cellKind === 'markdown' ? CellKind.Markup : CellKind.Code;
	if (matches.length !== 1 || matches[0].cellKind !== kind) { return; }
	const cell = editor.getCellByHandle(matches[0].handle);
	if (cell?.model === matches[0]) { await editor.focusNotebookCell(cell, 'container'); }
}
