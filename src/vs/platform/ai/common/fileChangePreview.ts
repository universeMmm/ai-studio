/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { safeIntl } from '../../../base/common/date.js';
import { commonPrefixLength, commonSuffixLength, isHighSurrogate, isLowSurrogate } from '../../../base/common/strings.js';

const graphemes = safeIntl.Segmenter(undefined, { granularity: 'grapheme' });

export interface ChangeSample {
	readonly prefix: string;
	readonly highlight: string;
	readonly suffix: string;
}

// Keep the first edit visible even in a long, single-line document. Bound
// segmentation to the preview rather than allocating a copy of the file.
function sample(text: string, line: number, offset: number): string {
	if (!text) { return ''; }
	// Keep a short lead-in for edits beyond the first screenful.
	let start = offset - line >= 100 ? offset - 36 : line;
	if (start > line && isLowSurrogate(text.charCodeAt(start))) { start--; }
	let end = Math.min(start + 180, text.length);
	if (isHighSurrogate(text.charCodeAt(end - 1))) { end--; }
	const slice = text.slice(start, end);
	const newline = slice.search(/[\r\n]/);
	return (start > line ? '…' : '') + (newline >= 0 ? slice.slice(0, newline) : slice + (end < text.length ? '…' : ''));
}

function insideWord(text: string, at: number): boolean {
	return at > 0 && at < text.length && /[\w$]/.test(text[at - 1]) && /[\w$]/.test(text[at]);
}

/** Emphasis within the first differing line is a reading aid only. Keep the
 * original hunk for opening the full comparison and all review actions. */
export function fileChangePreview(before: string, after: string): { removed?: ChangeSample; added?: ChangeSample } {
	let offset = commonPrefixLength(before, after);
	if (before[offset - 1] === '\r' && (before[offset] === '\n' || after[offset] === '\n')) { offset--; }
	// The complete prefix, including any line break, is common to both sides.
	const start = offset ? Math.max(before.lastIndexOf('\n', offset - 1), before.lastIndexOf('\r', offset - 1)) + 1 : 0;
	const left = sample(before, start, offset);
	const right = sample(after, start, offset);
	const plain = (prefix: string): ChangeSample => ({ prefix, highlight: '', suffix: '' });
	// A complete inserted or removed line must not present the following
	// unchanged line as its replacement, even if both start with indentation.
	if (before.length !== after.length) {
		const insertion = before.length < after.length;
		const [base, longer] = insertion ? [before, after] : [after, before];
		const end = start + longer.length - base.length;
		if (start === base.length || (/[\r\n]/.test(longer[end - 1]) && longer.endsWith(base.slice(start)))) {
			return insertion ? { added: plain(right) } : { removed: plain(left) };
		}
	}
	if (before !== after && left === right) {
		const ending = (text: string) => text.startsWith('\r\n', offset) ? 'CRLF' : text[offset] === '\n' ? 'LF'
			: text[offset] === '\r' ? 'CR' : '无换行';
		const line = (text: string): ChangeSample => ({ prefix: left ? left + ' ' : '', highlight: ending(text), suffix: '' });
		return { removed: line(before), added: line(after) };
	}
	let prefix = commonPrefixLength(left, right);
	let suffix = Math.min(commonSuffixLength(left, right), Math.min(left.length, right.length) - prefix);
	// Keep a changed identifier or literal legible as a unit, e.g. 10 → 12.
	if (left !== right) {
		while (insideWord(left, prefix) && insideWord(right, prefix)) { prefix--; }
		while (insideWord(left, left.length - suffix) && insideWord(right, right.length - suffix)) { suffix--; }
	}
	const parts = (text: string): ChangeSample => {
		if (!left || !right || left === right || prefix + suffix === text.length) {
			return plain(text);
		}
		const segments = graphemes.value.segment(text);
		const start = segments.containing(prefix)?.index ?? prefix;
		const last = segments.containing(text.length - suffix - 1);
		const end = last ? last.index + last.segment.length : text.length - suffix;
		return { prefix: text.slice(0, start), highlight: text.slice(start, end), suffix: text.slice(end) };
	};
	return { removed: before ? parts(left) : undefined, added: after ? parts(right) : undefined };
}
