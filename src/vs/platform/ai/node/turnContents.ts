/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { GitInputCapture, GitInputQuery } from '../common/gitInput.js';
import { isTurnContents, isVerifiableStart, type TurnContents } from '../common/turnContents.js';
import { GitBaselineUnavailable } from './gitBaseline.js';
import { verifiedTurnCounts } from './turnSnapshot.js';

type Report = GitInputCapture & { readonly contents?: TurnContents };

/** The index and all file names are confined to the verified source read.
 * Count differences against staged blobs without invoking filters or
 * materializing an older version of any file. */
export async function inspectTurnContents(scope: Parameters<typeof verifiedTurnCounts>[0], signal: AbortSignal, expected: unknown,
	queries: readonly GitInputQuery[] = []): Promise<Report> {
	if (!isVerifiableStart(expected)) { return { baseline: { ok: false, reason: 'unsafe' }, matches: [] }; }
	try {
		const report = await verifiedTurnCounts(scope, signal, expected, queries);
		if (!isTurnContents(report.contents, report.baseline)) { throw new GitBaselineUnavailable('changed'); }
		return report;
	} catch (error) {
		const reason = signal.aborted ? 'cancelled' : error instanceof GitBaselineUnavailable ? error.reason : 'git';
		return { baseline: { ok: false, reason }, matches: [] };
	}
}
