/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isValidBasename } from '../../../base/common/extpath.js';

// For the Windows native file helper only. Reject syntax that could turn into
// a different path or object after normalization, before any filesystem call.
function component(name: string): boolean {
	return isValidBasename(name, true) && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)
		&& !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)
		&& !/^[^.]{1,6}~[0-9]+(?:\.[^.]{1,3})?$/.test(name);
}

function segments(path: string, separator: string): boolean {
	if (!path || path.length > 4096 || !path.isWellFormed()) { return false; }
	const parts = path.split(separator);
	return parts.length <= 64 && parts.every(component);
}

/** Local drive only. UNC shares, drive-relative paths and namespaces are not native roots. */
export function isWindowsFileRoot(path: string): boolean {
	return /^[a-z]:\\/i.test(path) && (path.length === 3 || segments(path.slice(3), '\\'));
}

/** IPC and helper paths below an authorized root always use forward slashes. */
export function isWindowsFileRelative(path: string): boolean {
	return segments(path, '/');
}

/** URI.fsPath lowercases the drive. NTFS subdirectories can be case sensitive. */
export function sameWindowsFilePath(a: string, b: string): boolean {
	return isWindowsFileRoot(a) && isWindowsFileRoot(b) && a[0].toLowerCase() === b[0].toLowerCase() && a.slice(1) === b.slice(1);
}
