/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const maxBaselineEntries = 2048;

export type GitBaselineFailure = 'unsupported' | 'scope' | 'notRepository' | 'noCommit' | 'unsafe' | 'sensitive' |
	'untracked' | 'intentToAdd' | 'conflict' | 'tooLarge' | 'changed' | 'cancelled' | 'repositoryMismatch' | 'permission' | 'git';

/** Evidence for comparing a live checkout. Never contains a path, a patch or replayable file data. */
export type GitBaseline =
	| {
		readonly ok: true;
		readonly kind: 'fingerprint';
		readonly repository: string;
		readonly commit: string;
		readonly index: string;
		readonly fingerprint: string;
		/** Local file identities, independent of the portable saved delta. Absent in older records. */
		readonly sourceIdentity?: string;
		/** Ordinary files represented in the index, including staged additions. */
		readonly tracked: number;
		/** Number of paths different between HEAD and the index. */
		readonly staged: number;
		/** Number of paths different between HEAD and the saved files. */
		readonly changed: number;
		/** Ignored entries excluded from the fingerprint, with whole ignored directories counted once. */
		readonly ignored: number;
		/** Ordinary files left in the source directory. Present only for positive counts. */
		readonly untracked?: number;
	}
	| { readonly ok: false; readonly reason: GitBaselineFailure };
