/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AttemptSide } from './attemptComparison.js';
import type { GitBaseline } from './gitBaseline.js';

export type PagingLocation = 'source' | AttemptSide;
export type PagingVersions = Readonly<Record<PagingLocation, {
	readonly baseline: Extract<GitBaseline, { ok: true }>;
	readonly revision: string;
}>>;

/** The main process chooses all paths. No request can select an existing
 * folder or supply the command, test source or adoption contents. */
export type PagingOperation =
	| { readonly type: 'create' | 'inspect' | 'release' }
	| { readonly type: 'patch'; readonly side: AttemptSide; readonly text: string }
	| { readonly type: 'adopt'; readonly side: AttemptSide; readonly proposal: string; readonly revision: string }
	| { readonly type: 'undo'; readonly proposal: string };

export type PagingResponse =
	| { readonly ok: true; readonly directory: string; readonly versions: PagingVersions }
	| { readonly ok: false; readonly reason: 'unavailable' | 'busy' | 'conflict' | 'incomplete' | 'closed' };
