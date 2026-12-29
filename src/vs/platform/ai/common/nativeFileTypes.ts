/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export type NativeFileRevision = { identity: string; version: string };
export type NativeFileExpected = NativeFileRevision | { create: true; parentIdentity?: string };

export type NativeFileResult =
	| { ok: true; bytes: Uint8Array; identity: string; version: string }
	| { ok: false; reason: 'unsupported' | 'invalidTarget' | 'sensitive' | 'notFound' | 'alreadyExists' | 'identityChanged' | 'versionChanged' | 'tooLarge' | 'cancelled' | 'io' | 'incomplete'; recovery?: string };

export type NativeFileParentResult =
	| { ok: true; parentIdentity: string }
	| Extract<NativeFileResult, { ok: false }>;

export type NativeFileProbeResult =
	| { ok: true; binding: string }
	| Extract<NativeFileResult, { ok: false }>;
