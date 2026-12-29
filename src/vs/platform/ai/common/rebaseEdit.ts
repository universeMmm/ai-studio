/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const maxTextLength = 256 * 1024;
const maxTokens = 8192;
const maxCells = 4 * 1024 * 1024;

interface Token {
	readonly id: number;
	readonly offset: number;
	readonly end: number;
	readonly eol?: string;
}

interface Change {
	readonly start: number;
	readonly end: number;
	readonly text: string;
	readonly ambiguous: boolean;
}

function tokenize(text: string, lines: boolean, ids: Map<string, number>): Token[] | undefined {
	const result: Token[] = [];
	// Compare line bodies independently of EOL style. At finer granularity
	// never split CRLF or UTF-16 surrogate pairs.
	for (const match of text.matchAll(lines ? /([^\r\n]+)(\r\n?|\n)?/g : /(\r\n|[\s\S])/gu)) {
		if (result.length === maxTokens) { return undefined; }
		// A matrix cell always compares two integers, even for very long lines.
		const id = ids.get(match[1]) ?? ids.size;
		ids.set(match[1], id);
		result.push({ id, offset: match.index, end: match.index + match[1].length, eol: match[2] });
	}
	return result;
}

/**
 * A matching pair can occupy rank k in a longest common subsequence iff
 * the best prefix has length k and this pair plus the best suffix completes
 * the subsequence. Only a pair unique at its rank is safe as an anchor.
 * A single diff path could arbitrarily pick one of several identical lines.
 */
function anchors(a: Token[], b: Token[]): (readonly [Token, Token] | undefined)[] {
	const width = b.length + 1;
	const prefix = new Uint16Array((a.length + 1) * width);
	for (let i = 0; i < a.length; i++) {
		for (let j = 0; j < b.length; j++) {
			const p = i * width + j;
			prefix[p + width + 1] = a[i].id === b[j].id
				? prefix[p] + 1
				: Math.max(prefix[p + 1], prefix[p + width]);
		}
	}

	const length = prefix[prefix.length - 1];
	const result = new Array<readonly [Token, Token] | undefined>(length);
	const seen = new Uint8Array(length);
	const suffix = new Uint16Array(width);
	for (let i = a.length - 1; i >= 0; i--) {
		let diagonal = 0;
		for (let j = b.length - 1; j >= 0; j--) {
			const below = suffix[j];
			if (a[i].id === b[j].id) {
				const rank = prefix[i * width + j];
				if (rank + 1 + diagonal === length) {
					result[rank] = seen[rank] ? undefined : [a[i], b[j]];
					seen[rank] = 1;
				}
				suffix[j] = diagonal + 1;
			} else {
				suffix[j] = Math.max(below, suffix[j + 1]);
			}
			diagonal = below;
		}
	}
	return result;
}

function collectChanges(base: string, other: string, offset: number, lines: boolean, budget: { cells: number }, changes: Change[]): boolean {
	if (base === other) { return true; }
	if (!base || !other) {
		changes.push({ start: offset, end: offset + base.length, text: other, ambiguous: false });
		return true;
	}
	const ids = new Map<string, number>();
	const a = tokenize(base, lines, ids);
	const b = tokenize(other, lines, ids);
	if (!a || !b) { return false; }
	budget.cells -= (a.length + 1) * (b.length + 1);
	if (budget.cells < 0) { return false; }

	let start = 0;
	let target = 0;
	let ambiguous = false;
	function gap(end: number, targetEnd: number): boolean {
		const before = base.slice(start, end);
		const text = other.slice(target, targetEnd);
		if (before === text) { return true; }
		// Never break up a region of interchangeable lines by guessing at
		// character matches inside it. It can still merge as a whole elsewhere.
		if (lines && !ambiguous) {
			return collectChanges(before, text, offset + start, false, budget, changes);
		}
		changes.push({ start: offset + start, end: offset + end, text, ambiguous });
		return true;
	}
	for (const anchor of anchors(a, b)) {
		if (!anchor) {
			ambiguous = true;
			continue;
		}
		const [left, right] = anchor;
		if (!gap(left.offset, right.offset)) { return false; }
		start = left.end;
		target = right.end;
		// An inserted line after this one must not compete for the same EOL.
		if (left.eol && left.eol === right.eol) {
			start += left.eol.length;
			target += right.eol.length;
		}
		ambiguous = false;
	}
	return gap(base.length, other.length);
}

function conflict(left: Change, right: Change): boolean {
	if (left.end !== right.start) { return left.end > right.start; }
	// Two insertions at one boundary have no defined order. Even against a
	// replacement, require a separator: changing 1 to 2 while the user changes
	// 1 to 10 must not silently produce 20.
	if (left.start === left.end) {
		return right.start === right.end || right.ambiguous || !/\s$/u.test(left.text);
	}
	if (right.start === right.end) {
		return left.ambiguous || !/^\s/u.test(right.text);
	}
	return left.ambiguous && right.ambiguous;
}

/** Build a new preview only. A conflict, uncertain placement or exhausted budget requires a fresh proposal. */
export function rebaseEdit(base: string, proposed: string, current: string): string | undefined {
	if (base === current) { return proposed; }
	if (base === proposed) { return current; }
	if (!current || !proposed || Math.max(base.length, proposed.length, current.length) > maxTextLength) { return undefined; }

	const changes: Change[] = [];
	const budget = { cells: maxCells };
	if (!collectChanges(base, proposed, 0, true, budget, changes) || !collectChanges(base, current, 0, true, budget, changes)) {
		return undefined;
	}

	changes.sort((a, b) => a.start - b.start || a.end - b.end);
	let previous: Change | undefined;
	let result = '';
	for (const change of changes) {
		if (previous && conflict(previous, change)) { return undefined; }
		result += base.slice(previous?.end ?? 0, change.start) + change.text;
		previous = change;
	}
	return result + base.slice(previous?.end ?? 0);
}
