/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { maxBaselineEntries, type GitBaseline } from './gitBaseline.js';
import { isTurnBaseline } from './turnBaseline.js';

export type VerifiedStart = Extract<GitBaseline, { ok: true }> & { readonly sourceIdentity: string };

/** Read-only counts for HEAD, the index and the saved files. A summary is
 * neither a file grant nor evidence that a comparison can be applied. */
export interface TurnContents {
	readonly files: number;
	readonly bytes: number;
	/** Index to disk. Content changes include those that also change the executable bit. */
	readonly modified: number;
	readonly modeOnly: number;
	readonly deleted: number;
	/** HEAD to index. A staged deletion no longer belongs to the index. */
	readonly staged: {
		readonly added: number;
		readonly modified: number;
		readonly modeOnly: number;
		readonly deleted: number;
	};
	/** Paths changed on both sides of the index. */
	readonly both: number;
	/** Of those, paths back at HEAD on disk, including absent additions. */
	readonly reverted: number;
}

export function isVerifiableStart(value: unknown): value is VerifiedStart {
	return isTurnBaseline(value) && value.ok && !!value.sourceIdentity && !value.untracked && !value.ignored
		&& [value.tracked, value.staged, value.changed].every(n => n <= maxBaselineEntries);
}

function hasOnly(value: object, keys: readonly string[]): boolean {
	return !!value && typeof value === 'object' && !Array.isArray(value)
		&& Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isTurnContents(value: unknown, baseline: VerifiedStart): value is TurnContents {
	const item = value as TurnContents;
	if (!isVerifiableStart(baseline) || !hasOnly(item, ['files', 'bytes', 'modified', 'modeOnly', 'deleted', 'staged', 'both', 'reverted'])
		|| !hasOnly(item.staged, ['added', 'modified', 'modeOnly', 'deleted'])) { return false; }
	const { files, bytes, modified, modeOnly, deleted, staged, both, reverted } = item;
	if (![files, bytes, modified, modeOnly, deleted, staged.added, staged.modified, staged.modeOnly, staged.deleted, both, reverted]
		.every(n => Number.isSafeInteger(n) && n >= 0)) { return false; }
	const indexed = staged.added + staged.modified + staged.modeOnly;
	const saved = modified + modeOnly + deleted;
	if (bytes > Math.min(files * 4 * 1024 * 1024, 32 * 1024 * 1024)
		|| files + deleted !== baseline.tracked || baseline.tracked + staged.deleted > maxBaselineEntries
		|| indexed + staged.deleted !== baseline.staged || saved > baseline.tracked
		|| both > Math.min(indexed, saved) || indexed + saved - both > baseline.tracked
		|| reverted > both || baseline.staged + saved - both - reverted !== baseline.changed) { return false; }

	// A staged addition missing on disk and two flips of the executable
	// bit always restore HEAD. Two content edits may or may not restore it.
	const possible = Math.min(staged.added, deleted) + Math.min(staged.modeOnly, modeOnly) + Math.min(staged.modified, modified);
	if (reverted > possible) { return false; }
	// Each of the non-restoring overlaps needs at least one change outside
	// each forced pair. Reserving a restoration of any other kind consumes
	// two such changes, one on each side of the index.
	const required = (from: number, to: number) => {
		const outside = (indexed - from) + (saved - to);
		return Math.max(0, Math.ceil((both + reverted - outside) / 2));
	};
	return required(staged.added, deleted) + required(staged.modeOnly, modeOnly) <= reverted;
}
