/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { NativeFileResult } from './nativeFileTypes.js';

/** One call on one existing local file. A write also requires review of the proposed change. */
export interface ExternalFileTarget {
	readonly sessionId: string;
	readonly requestId: string;
	readonly toolCallId: string;
	readonly path: string;
	readonly tool: 'read_file' | 'edit_file' | 'write_file' | 'undo';
}

export type ExternalFileRequest = { readonly target: ExternalFileTarget } & (
	| { readonly kind: 'prepare' }
	| { readonly kind: 'read' | 'cancel'; readonly ticket: string }
	| { readonly kind: 'commit'; readonly ticket: string; readonly bytes: Uint8Array }
);

export type ExternalFileResult =
	| { ok: true; ticket: string; expiresAt: number }
	| NativeFileResult
	| { ok: false; reason: 'expired' | 'denied' };
