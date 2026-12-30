/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isEqualOrParent } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import type { IFileService } from '../../files/common/files.js';
import { isSensitiveFile } from './sensitiveFiles.js';
import { auditKey } from './toolAudit.js';
import type { ToolCheck } from './toolCheck.js';

export interface CheckFileVersion {
	readonly path: string;
	readonly stamp?: string;
}

export interface CheckFileVersions {
	readonly files: readonly CheckFileVersion[];
	readonly incomplete: boolean;
}

export interface CheckFileAccess {
	root(uri: URI): URI | undefined;
	dirty(uri: URI): boolean;
	readonly files: Pick<IFileService, 'realpath' | 'stat'>;
}

/** Metadata only. Never open a document, load its contents or follow a new
 * symlink from a historical location. An etag is not a content digest. */
export async function checkFileVersion(path: string, access: CheckFileAccess): Promise<string | undefined> {
	try {
		const uri = URI.file(path);
		const root = access.root(uri);
		if (!root || root.scheme !== 'file' || uri.authority || isSensitiveFile(path) || !isEqualOrParent(uri, root) || access.dirty(uri)) { return undefined; }
		const [real, parent] = await Promise.all([access.files.realpath(uri), access.files.realpath(root)]);
		if (!real || !parent || real.toString() !== uri.toString() || !isEqualOrParent(real, parent)) { return undefined; }
		const stat = await access.files.stat(real);
		if (!stat.isFile || !stat.etag || access.dirty(uri) || access.root(uri)?.toString() !== root.toString()) { return undefined; }
		return auditKey(JSON.stringify([root.toString(), real.toString(), stat.etag]));
	} catch { return undefined; }
}

export async function captureCheckFiles(check: ToolCheck, edits: ReadonlySet<string>, access: CheckFileAccess): Promise<CheckFileVersions> {
	const paths = check.kind === 'command' ? [...edits] : check.path ? [check.path] : [...new Set(check.items.map(item => item.path))];
	const files = await Promise.all(paths.slice(0, 16).map(async path => ({ path, stamp: await checkFileVersion(path, access) })));
	return { files, incomplete: files.length < paths.length || check.kind === 'diagnostics' && check.truncated };
}

export async function compareCheckFiles(versions: CheckFileVersions, access: CheckFileAccess) {
	const results = await Promise.all(versions.files.map(async file => {
		const current = file.stamp && await checkFileVersion(file.path, access);
		return !current ? 'unknown' : current === file.stamp ? 'same' : 'changed';
	}));
	if (results.includes('changed')) { return 'changed'; }
	return !results.length || versions.incomplete || results.includes('unknown') ? 'unknown' : 'same';
}
