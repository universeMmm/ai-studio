/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AttemptRange } from './attemptComparison.js';
import { readGitInputRange } from './gitInput.js';

/** Count UTF-16 code units in the original text, including line endings. */
export const maxAttemptTextLength = 65536;

export function isAttemptText(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && !value.includes('\0') && value.isWellFormed();
}

/** The caller supplies the already authorized file and editor text. Preserve
 * original line endings outside the replacement, even on mixed-EOL input. */
export function readAttemptSelection(before: string, path: string, selection: AttemptRange): { start: number; end: number; text: string } | undefined {
	if (!isAttemptText(path) || selection?.path !== path || typeof before !== 'string'
		|| before.length > maxAttemptTextLength || !isAttemptText(before)) { return undefined; }
	const { startLine, startColumn, endLine, endColumn } = selection;
	return readGitInputRange(before, [startLine, startColumn, endLine, endColumn]);
}
