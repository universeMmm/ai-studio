/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { sameSnapshot } from '../common/attemptComparison.js';
import { type GitInputCapture, type GitInputQuery, isGitInputQueryList } from '../common/gitInput.js';
import { isTurnBaseline, type TurnBaseline } from '../common/turnBaseline.js';
import { isVerifiableStart, type VerifiedStart } from '../common/turnContents.js';
import { captureGitCounts, captureGitInputs, GitBaselineUnavailable, type WorktreeSnapshot, withWorktreeSnapshot } from './gitBaseline.js';

type Scope = Parameters<typeof withWorktreeSnapshot>[0];
type Consumer<T> = (baseline: VerifiedStart, snapshot: WorktreeSnapshot, check: () => void) => Promise<T>;

function requireBaseline(value: TurnBaseline): asserts value is VerifiedStart {
	if (isVerifiableStart(value)) { return; }
	if (!isTurnBaseline(value)) { throw new GitBaselineUnavailable('unsafe'); }
	if (value.ok) { throw new GitBaselineUnavailable(value.untracked || value.ignored ? 'untracked' : 'unsafe'); }
	const { reason } = value;
	throw new GitBaselineUnavailable(reason === 'dirty' ? 'changed' : reason === 'multiRoot' || reason === 'untrusted' ? 'scope' : reason);
}

function verify(expected: VerifiedStart, actual: TurnBaseline): asserts actual is VerifiedStart {
	requireBaseline(actual);
	if (actual.repository !== expected.repository) { throw new GitBaselineUnavailable('repositoryMismatch'); }
	if (actual.sourceIdentity !== expected.sourceIdentity || !sameSnapshot(actual, expected)) {
		throw new GitBaselineUnavailable('changed');
	}
}

/**
 * Borrow one verified, live checkout for a turn. Historical data supplies only
 * fingerprints. Deleted files remain absent, even if the index has a blob.
 * The trusted consumer must call check between copies and publish results
 * only after this promise resolves. No snapshot is stored or sent over IPC.
 */
export async function withVerifiedTurnSnapshot<T>(scope: Scope, signal: AbortSignal, expected: TurnBaseline, use: Consumer<T>): Promise<T> {
	return (await withVerifiedTurnInputs(scope, signal, expected, [], use)).value;
}

/** Counts and materialized snapshots must satisfy exactly the same checks.
 * Keep the first observation private until both reads agree. */
function verification(scope: Scope, signal: AbortSignal, expected: TurnBaseline, queries: readonly GitInputQuery[]) {
	const authorized = () => {
		if (signal.aborted) { throw new GitBaselineUnavailable('cancelled'); }
		if (scope.roots.length !== 1 || !scope.isCurrent()) { throw new GitBaselineUnavailable('scope'); }
	};
	authorized();
	const original = { ...expected };
	requireBaseline(original);
	if (!isGitInputQueryList(queries)) { throw new GitBaselineUnavailable('unsafe'); }
	const requested = structuredClone(queries);
	const expectedModes = new Map<string, number>();
	const recheck = async (matches: GitInputCapture['matches']) => {
		authorized();
		const after = await captureGitInputs({
			roots: scope.roots, isCurrent: () => scope.isCurrent(), linkedDirectory: scope.linkedDirectory?.bind(scope), helper: scope.helper, expectedModes,
		}, signal, requested, original.repository);
		authorized();
		verify(original, after.baseline);
		// Compare ordered misses and selection versions as well as the portable
		// Git fingerprint, which ignores non-executable permission bits.
		if (!isDeepStrictEqual(matches, after.matches)) { throw new GitBaselineUnavailable('changed'); }
	};
	return { authorized, original, requested, expectedModes, recheck };
}

/** The read-only path streams file data into the existing Git digests. Only
 * explicitly queried text needs decoding, and no checkout buffers escape. */
export async function verifiedTurnCounts(scope: Scope, signal: AbortSignal, expected: TurnBaseline, queries: readonly GitInputQuery[]) {
	const { authorized, original, requested, expectedModes, recheck } = verification(scope, signal, expected, queries);
	const { baseline, matches, contents } = await captureGitCounts(scope, signal, requested, original.repository, expectedModes);
	authorized();
	verify(original, baseline);
	await recheck(matches);
	authorized();
	return { baseline, matches, contents };
}

/** Match requested inputs in the very same reads that supply the snapshot. */
export async function withVerifiedTurnInputs<T>(scope: Scope, signal: AbortSignal, expected: TurnBaseline,
	queries: readonly GitInputQuery[], use: (baseline: VerifiedStart, snapshot: WorktreeSnapshot, check: () => void,
		matches: GitInputCapture['matches']) => Promise<T>): Promise<{ value: T; matches: GitInputCapture['matches'] }> {
	const { authorized, original, requested, expectedModes, recheck } = verification(scope, signal, expected, queries);
	const result = await withWorktreeSnapshot(scope, signal, original.repository, async (baseline, source, matches) => {
		authorized();
		verify(original, baseline);
		// Retain ownership of every original buffer for zeroing, even if the
		// callback accidentally drops or replaces an entry in its view.
		const borrowed: WorktreeSnapshot = { index: source.index, files: new Map() };
		const digests = new Map<string, string>();
		for (const [path, file] of source.files) {
			expectedModes.set(path, file.mode);
			borrowed.files.set(path, { ...file });
			digests.set(path, createHash('sha256').update(file.bytes).digest('hex'));
		}
		let closed = false;
		const close = () => {
			if (closed) { return; }
			closed = true;
			borrowed.index = '';
			borrowed.files.clear();
			for (const { bytes } of source.files.values()) { bytes.fill(0); }
		};
		const check = () => {
			try {
				authorized();
				if (closed || borrowed.index !== source.index || borrowed.files.size !== source.files.size) { throw new GitBaselineUnavailable('changed'); }
				for (const [path, { mode, bytes }] of source.files) {
					const file = borrowed.files.get(path);
					if (!file || file.mode !== mode || file.bytes !== bytes || createHash('sha256').update(bytes).digest('hex') !== digests.get(path)) {
						throw new GitBaselineUnavailable('changed');
					}
				}
			} catch (error) {
				close();
				throw error;
			}
		};
		signal.addEventListener('abort', close, { once: true });
		try {
			const value = await use(Object.freeze(baseline), borrowed, check, structuredClone(matches));
			check();
			return { value, matches };
		} finally {
			signal.removeEventListener('abort', close);
			close();
		}
	}, requested);
	// Do not keep any file contents alive while rechecking the source.
	await recheck(result.matches);
	authorized();
	return result;
}
