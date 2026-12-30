/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isHighSurrogate } from '../../../base/common/strings.js';
import type { URI } from '../../../base/common/uri.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

export const IStudioEditorContext = createDecorator<IStudioEditorContext>('studioEditorContext');

/** Both the prompt and the source range must end at a valid editor position. */
export function editorSelectionPrefix(text: string, limit: number): string {
	if (text.length <= limit) { return text; }
	const split = isHighSurrogate(text.charCodeAt(limit - 1)) || text[limit - 1] === '\r' && text[limit] === '\n';
	return text.slice(0, split ? limit - 1 : limit);
}

/** Shared verbatim by prompt assembly and the cursor observation for this turn. */
export function editorContextHeader(uri: URI, languageId: string, line: number, column: number): string {
	return '\n## Current Editor\nFile: ' + uri.fsPath + ' (' + languageId + ')\nCursor: line ' + line + ', col ' + column;
}

/** Capture the active local editor once. Keep the full selection for callers
 * and report the range of just the prefix included in an AI request. */
export interface IStudioEditorContext {
	readonly _serviceBrand: undefined;
	readActiveEditor(selectionLimit: number, include?: (uri: URI) => boolean): {
		readonly uri: URI;
		readonly languageId: string;
		readonly line: number;
		readonly column: number;
		readonly selection: string;
		readonly modelId: string;
		readonly version: number;
		readonly range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
	} | undefined;
}
