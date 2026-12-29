/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CharCode } from '../../../base/common/charCode.js';
import { type GitInputQuery, isGitInputQueryList, isGitInputRange } from './gitInput.js';

/** Translate the submitted UTF-8 prefix into a one-based, end-exclusive editor
 * range. The caller supplies the complete selection (or file) as editor text,
 * without a disk BOM, and separately checks the source version and binding. */
export function gitInputRevealRange(query: GitInputQuery, selectedText: string): readonly [number, number, number, number] | undefined {
	if (!isGitInputQueryList([query]) || query.pdf || query.cursor || typeof selectedText !== 'string' || !selectedText || !selectedText.isWellFormed()) { return undefined; }
	const { range, prefixBytes } = query;
	let end = selectedText.length;
	if (prefixBytes !== undefined) {
		// Match the host encoder without allocating a copy of the unsubmitted tail.
		const bytes = new Uint8Array(prefixBytes);
		const { read, written } = new TextEncoder().encodeInto(selectedText, bytes);
		bytes.fill(0);
		if (written !== prefixBytes || read === selectedText.length) { return undefined; }
		end = read;
	}

	const first = range?.[0] ?? 1;
	const start = range?.[1] ?? 1;
	let line = first;
	let column = start;
	let reveal: NonNullable<GitInputQuery['range']> | undefined;
	// Check the original selection's end even if only its beginning was sent.
	const limit = range ? selectedText.length : end;
	for (let i = 0; i < limit;) {
		const code = selectedText.charCodeAt(i++);
		if (code === CharCode.CarriageReturn || code === CharCode.LineFeed) {
			// CRLF has no editor position between its two code units.
			if (code === CharCode.CarriageReturn && selectedText.charCodeAt(i) === CharCode.LineFeed) { i++; }
			line++;
			column = 1;
		} else {
			column++;
		}
		if (i === end) { reveal = [first, start, line, column]; }
	}
	if (range && (range[2] !== line || range[3] !== column)) { return undefined; }
	return isGitInputRange(reveal) ? reveal : undefined;
}
