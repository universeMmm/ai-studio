/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { generateUuid } from '../../../base/common/uuid.js';
import type { DiffHunk } from './aiTypes.js';

export type FileProposal = { kind: 'write'; content: string } | { kind: 'edit'; oldText: string; replacement: string; all: boolean };

export function proposeFileText(text: string, operation: FileProposal): string | undefined {
	if (operation.kind === 'write') { return operation.content; }
	const { oldText, replacement, all } = operation;
	const index = text.indexOf(oldText);
	if (!oldText || index < 0) { return undefined; }
	return all ? text.split(oldText).join(replacement) : text.slice(0, index) + replacement + text.slice(index + oldText.length);
}

export function appliedFileHunk(filePath: string, before: string, after: string, operation: FileProposal, created: boolean): DiffHunk {
	const edit = operation.kind === 'edit' && !(operation.all && before.indexOf(operation.oldText) !== before.lastIndexOf(operation.oldText))
		&& proposeFileText(before, operation) === after ? operation : undefined;
	const prefix = edit ? before.slice(0, before.indexOf(edit.oldText)) : '';
	const startLine = prefix.split('\n').length;
	const originalText = edit ? edit.oldText : before;
	const modifiedText = edit ? edit.replacement : after;
	return {
		id: generateUuid(), filePath, status: 'applied', kind: created ? 'create' : edit ? 'edit' : 'write',
		modifiedStartColumn: prefix.length - prefix.lastIndexOf('\n'),
		originalStartLine: startLine, originalEndLine: startLine + originalText.split('\n').length - 1,
		modifiedStartLine: startLine, modifiedEndLine: startLine + modifiedText.split('\n').length - 1,
		originalText, modifiedText,
		beforeAnchor: edit ? prefix.slice(-64) : undefined,
		afterAnchor: edit ? after.slice(prefix.length + modifiedText.length, prefix.length + modifiedText.length + 64) : undefined,
	};
}
