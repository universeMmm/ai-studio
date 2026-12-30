/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isWindows } from '../../../base/common/platform.js';
import { isEqualOrParent } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import type { IFileService } from '../../files/common/files.js';
import { nativeFilePlatform } from './nativeFileRequest.js';
import { isWindowsFileRoot } from './windowsFilePath.js';

// The disk provider can supply a native path in URI.path. Rebuild a
// Windows file URI so separators and the drive letter compare consistently.
export function normalizeFileRealpath(resource: URI | undefined): URI | undefined {
	if (!isWindows || !nativeFilePlatform || !resource || resource.scheme !== 'file') { return resource; }
	if (resource.authority || resource.query || resource.fragment || !isWindowsFileRoot(resource.fsPath)) { return undefined; }
	return URI.file(resource.fsPath);
}

/** FileService, URI.file and language providers can spell the same Windows
 * drive differently. Keep every component below the drive case-sensitive,
 * including for containment tests made before a realpath lookup. */
export function isWithinFileRoot(uri: URI, root: URI): boolean {
	if (uri.scheme !== 'file' || root.scheme !== 'file') { return false; }
	if (!isWindows) { return isEqualOrParent(uri, root); }
	const file = normalizeFileRealpath(uri);
	const folder = normalizeFileRealpath(root);
	return !!file && !!folder && isEqualOrParent(file, folder);
}

// Only local physical identities are eligible for artifact, export and
// source navigation checks. Never turn two failed lookups into a match.
export async function physicalFile(files: Pick<IFileService, 'realpath'>, uri: URI): Promise<URI | undefined> {
	const resolved = normalizeFileRealpath(await files.realpath(uri));
	return resolved?.scheme === 'file' && !resolved.authority && !resolved.fragment && !resolved.query ? resolved : undefined;
}

export async function samePhysicalFile(files: Pick<IFileService, 'realpath'>, uri: URI): Promise<boolean> {
	const expected = normalizeFileRealpath(uri);
	if (!expected || expected.scheme !== 'file') { return false; }
	const resolved = await physicalFile(files, uri);
	return !!resolved && resolved.path === expected.path && resolved.toString() === expected.toString();
}
