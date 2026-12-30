/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isLinux, isMacintosh, isWindows } from '../../../base/common/platform.js';
import { arch } from '../../../base/common/process.js';
import type { NativeFileExpected, NativeFileRevision } from './nativeFileTypes.js';

/** Use one capability decision for reads, edits, explicit removals and undo. */
export const nativeFilePlatform = isLinux || isMacintosh || isWindows && arch === 'x64';

export const nativeFileLimit = 16 * 1024 * 1024;
export type NativeFileRequest = {
	requestId: string;
	root: string;
	path: string;
} & ({ operation: 'read' | 'probeParent' }
	| { operation: 'write'; expected: NativeFileExpected; bytes: Uint8Array }
	| { operation: 'remove'; expected: NativeFileRevision });
