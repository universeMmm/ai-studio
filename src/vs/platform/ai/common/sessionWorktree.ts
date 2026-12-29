/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { GitBaseline, GitBaselineFailure } from './gitBaseline.js';

/** Hint for narrowing the registration lookup only. The name is never proof of ownership. */
export function worktreeIdPrefix(path: string): string | undefined {
	return /-studio-([a-f0-9]{8})$/.exec(path)?.[1];
}

/** Display data, never an authorization to open an arbitrary path. */
export interface SessionWorktree {
	readonly id: string;
	readonly source: string;
	readonly path: string;
	readonly commit: string;
	readonly createdAt: number;
}

export type SessionWorktreeRequest =
	| { kind: 'list' }
	| { kind: 'preview'; root: string }
	| { kind: 'create'; proposal: string }
	| { kind: 'open'; id: string };

export type SessionWorktreeResult =
	| { ok: true; kind: 'list'; current?: SessionWorktree; trees: SessionWorktree[] }
	| { ok: true; kind: 'preview'; source: string; path: string; proposal: string; baseline: Extract<GitBaseline, { ok: true }> }
	| { ok: true; kind: 'open'; tree: SessionWorktree }
	| { ok: false; reason: GitBaselineFailure | 'expired' | 'missing' | 'exists' | 'overlap'; retainedPath?: string };
