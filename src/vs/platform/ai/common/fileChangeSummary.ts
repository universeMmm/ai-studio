/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { LcsDiff } from '../../../base/common/diff/diff.js';
import type { DiffHunk } from './aiTypes.js';

export interface FileChangeSummary {
	readonly filePath: string;
	readonly kind: 'created' | 'modified' | 'deleted';
	readonly added?: number;
	readonly removed?: number;
}

type Counts = { added: number; removed: number };
type Budget = { characters: number; iterations: number; deadline: number };
type Frame = { text: string; firstLine: number; reachesEnd: boolean };
const maxLines = 20_000;
const maxCharacters = 512 * 1024;
const anchorSize = 64; // appliedFileHunk in fileProposal.ts

function lines(text: string): string[] {
	// A terminator ends the preceding line. A second one is a real blank line.
	const result = text.split(/\r\n|\r|\n/, maxLines + 2);
	if (result.at(-1) === '') { result.pop(); }
	return result;
}

function count(before: string, after: string, budget: Budget): Counts | undefined {
	if (before === after) { return { added: 0, removed: 0 }; }
	const old = lines(before), current = lines(after);
	if (old.length > maxLines || current.length > maxLines) { return undefined; }
	if (!old.length || !current.length) { return { added: current.length, removed: old.length }; }
	const diff = new LcsDiff({ getElements: () => old }, { getElements: () => current },
		() => --budget.iterations >= 0 && Date.now() < budget.deadline).ComputeDiff(false);
	if (diff.quitEarly) { return undefined; }
	let added = 0, removed = 0;
	for (const change of diff.changes) {
		added += change.modifiedLength;
		removed += change.originalLength;
	}
	return { added, removed };
}

// An edit stores a substring, not necessarily whole lines. Drop partial outer
// lines of truncated anchors. Everything outside the frame must stay unchanged.
function editFrame(first: DiffHunk): Frame | undefined {
	let { beforeAnchor: left, afterAnchor: right } = first;
	if (left === undefined || right === undefined || left.length > anchorSize || right.length > anchorSize) { return undefined; }
	if (left.length === anchorSize) {
		const newline = left.indexOf('\n');
		if (newline < 0 && first.modifiedStartColumn !== left.length + 1) { return undefined; }
		left = left.slice(newline + 1);
	}
	const firstLine = first.originalStartLine - (left.split('\n').length - 1);
	const reachesEnd = right.length < anchorSize;
	if (!reachesEnd) {
		const newline = right.lastIndexOf('\n');
		if (newline < 0) { return undefined; }
		right = right.slice(0, newline + 1);
	}
	return firstLine > 0 ? { text: left + first.originalText + right, firstLine, reachesEnd } : undefined;
}

function edit(frame: Frame, hunk: DiffHunk, reverse: boolean, budget: Budget): string | undefined {
	const { text, firstLine, reachesEnd } = frame;
	const { modifiedStartColumn: column, originalStartLine: line } = hunk;
	if (hunk.kind !== 'edit' || !column || !Number.isSafeInteger(column) || column < 1 ||
		!Number.isSafeInteger(line) || line < firstLine || line !== hunk.modifiedStartLine ||
		(budget.characters -= text.length) < 0 || Date.now() >= budget.deadline) { return undefined; }
	const from = reverse ? hunk.modifiedText : hunk.originalText;
	const to = reverse ? hunk.originalText : hunk.modifiedText;
	let offset = 0;
	for (let i = firstLine; i < line; i++) {
		const end = text.indexOf('\n', offset);
		if (end < 0) { return undefined; }
		offset = end + 1;
	}
	const start = offset + column - 1;
	const end = start + from.length;
	if (text.slice(offset, start).includes('\n') || start > text.length || !text.startsWith(from, start)
		|| !reachesEnd && end >= text.length || text.length - from.length + to.length > maxCharacters) { return undefined; }
	const left = hunk.beforeAnchor, right = hunk.afterAnchor;
	if (!from && (left === undefined || right === undefined)) { return undefined; }
	const prefix = text.slice(Math.max(0, start - anchorSize), start);
	const suffix = text.slice(end, end + anchorSize);
	if (left !== undefined && (firstLine === 1 ? left !== prefix : !left.endsWith(prefix))) { return undefined; }
	if (right !== undefined && (reachesEnd ? right !== suffix : !right.startsWith(suffix))) { return undefined; }
	return text.slice(0, start) + to + text.slice(end);
}

/** Count source lines per cell. Edited JSON, outputs and unchanged cells do
 * not contribute, and moving a cell does not change its identity. */
function notebookCounts(hunks: DiffHunk[], budget: Budget): Counts | undefined {
	const cells = new Map<string, { before: string; after: string; deleted: boolean }>();
	for (const hunk of hunks) {
		const info = hunk.notebook;
		if (!info?.cellId || hunk.kind !== 'edit') { return undefined; }
		const first = cells.get(info.cellId);
		if (first && (first.deleted || first.after !== hunk.originalText || info.operation === 'insert')) { return undefined; }
		if (info.operation === 'insert' && hunk.originalText || info.operation === 'delete' && hunk.modifiedText) { return undefined; }
		cells.set(info.cellId, { before: first?.before ?? hunk.originalText, after: hunk.modifiedText, deleted: info.operation === 'delete' });
	}
	const result = { added: 0, removed: 0 };
	for (const cell of cells.values()) {
		const delta = count(cell.before, cell.after, budget);
		if (!delta) { return undefined; }
		result.added += delta.added;
		result.removed += delta.removed;
	}
	return result;
}

function summarize(hunks: DiffHunk[], budget: Budget): Counts | undefined {
	if (hunks.length > 128 || Date.now() >= budget.deadline) { return undefined; }
	const first = hunks[0];
	let exists = first.kind !== 'create';
	let identity: string | undefined;
	for (const hunk of hunks) {
		if (!hunk.kind || !['create', 'write', 'edit', 'delete'].includes(hunk.kind) || hunk.editorModel !== first.editorModel ||
			(hunk.kind === 'create' ? exists : !exists) || identity && hunk.fileIdentity && identity !== hunk.fileIdentity ||
			hunk.kind !== 'edit' && (hunk.originalStartLine !== 1 || hunk.modifiedStartLine !== 1) ||
			typeof hunk.originalText !== 'string' || typeof hunk.modifiedText !== 'string' ||
			hunk.originalText.length > maxCharacters || hunk.modifiedText.length > maxCharacters ||
			(budget.characters -= hunk.originalText.length + hunk.modifiedText.length) < 0) { return undefined; }
		exists = hunk.kind !== 'delete';
		identity = exists ? hunk.fileIdentity ?? identity : undefined;
	}
	if (hunks.some(hunk => hunk.notebook)) { return notebookCounts(hunks, budget); }
	// A full write, creation or deletion supplies a reliable pivot. Rewind
	// earlier edits against its preimage, then replay only the later ones.
	const pivot = hunks.findIndex(hunk => hunk.kind !== 'edit');
	const frame: Frame | undefined = pivot < 0 ? editFrame(first) : { text: hunks[pivot].originalText, firstLine: 1, reachesEnd: true };
	if (!frame) {
		// A nonempty inline substitution cannot affect any other line, even
		// if its enclosing line is longer than both captured anchors.
		if (hunks.length === 1 && first.originalText && first.modifiedText && !/[\r\n]/.test(first.originalText + first.modifiedText)) {
			const changed = first.originalText === first.modifiedText ? 0 : 1;
			return { added: changed, removed: changed };
		}
		return undefined;
	}
	const pivotText = frame.text;
	for (let i = pivot - 1; i >= 0; i--) {
		const previous = edit(frame, hunks[i], true, budget);
		if (previous === undefined) { return undefined; }
		frame.text = previous;
	}
	const initial = frame.text;
	frame.text = pivotText;
	for (let i = Math.max(0, pivot); i < hunks.length; i++) {
		const hunk = hunks[i];
		if (hunk.kind === 'edit') {
			const next = edit(frame, hunk, false, budget);
			if (next === undefined) { return undefined; }
			frame.text = next;
		} else {
			if (frame.text !== hunk.originalText || hunk.kind === 'create' && hunk.originalText || hunk.kind === 'delete' && hunk.modifiedText) { return undefined; }
			frame.text = hunk.modifiedText;
		}
	}
	return count(initial, frame.text, budget);
}

/** Applied task hunks in chronological order. Preserve first-seen file order
 * and omit both counts together if the net line delta cannot be established. */
export function summarizeFileChanges(hunks: readonly DiffHunk[]): readonly FileChangeSummary[] {
	const files = new Map<string, DiffHunk[]>();
	for (const hunk of hunks) {
		if (hunk.status !== 'applied') { continue; }
		const group = files.get(hunk.filePath);
		if (group) { group.push(hunk); }
		else { files.set(hunk.filePath, [hunk]); }
	}
	const result: FileChangeSummary[] = [];
	const budget: Budget = { characters: 2 * 1024 * 1024, iterations: 256, deadline: Date.now() + 25 };
	for (const [filePath, group] of files) {
		const created = group[0].kind === 'create', deleted = group[group.length - 1].kind === 'delete';
		if (created && deleted) { continue; }
		result.push({ filePath, kind: deleted ? 'deleted' : created ? 'created' : 'modified', ...summarize(group, budget) });
	}
	return result;
}
