/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { realpath } from 'fs/promises';
import { isAbsolute } from '../../../base/common/path.js';
import { hasKey } from '../../../base/common/types.js';
import type { URI } from '../../../base/common/uri.js';
import { nativeFileLimit, type NativeFileRequest } from '../common/nativeFileRequest.js';
import type { NativeFileParentResult, NativeFileResult } from '../common/nativeFileTypes.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { isWindowsFileRelative, isWindowsFileRoot, sameWindowsFilePath } from '../common/windowsFilePath.js';
import { probeNativeAIFileParent, readNativeAIFile, removeNativeAIFile, writeNativeAIFile } from './nativeFile.js';

/** A separate, fixed target. Never grant the home directory to file tools,
 * create a path from model output, remove the file or overwrite legacy rules. */
export async function operateGlobalRule(home: URI, request: NativeFileRequest, executable: string, signal: AbortSignal): Promise<NativeFileResult | NativeFileParentResult> {
	if (!request || request.path !== '.ai-studio/AGENT.md' && !(request.operation === 'read' && request.path === '.ai-studio/CLAUDE.md')
		|| request.operation === 'remove' || request.operation === 'write' && (!(request.bytes instanceof Uint8Array) || request.bytes.byteLength > 256 * 1024)) {
		return { ok: false, reason: 'invalidTarget' };
	}
	return operateWorkspaceFile([home], request, executable, signal);
}

/** The roots come exclusively from the originating workbench window. The
 * renderer may select a root but cannot grant one or select a helper. */
export async function operateWorkspaceFile(roots: readonly URI[], request: NativeFileRequest, executable: string, signal: AbortSignal): Promise<NativeFileResult | NativeFileParentResult> {
	const invalid = { ok: false, reason: 'invalidTarget' } as const;
	if (!request || typeof request.root !== 'string' || !isAbsolute(request.root) || typeof request.path !== 'string'
		|| request.path.length > 4096 || request.path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
		return invalid;
	}
	const windows = process.platform === 'win32';
	if (windows && (!isWindowsFileRoot(request.root) || !isWindowsFileRelative(request.path))) { return invalid; }
	if (isSensitiveFile(request.path) || isSensitiveFile(request.root)) { return { ok: false, reason: 'sensitive' }; }
	let canonical: string | undefined;
	for (const root of roots) {
		if (root.scheme !== 'file' || root.authority || root.query || root.fragment || isSensitiveFile(root.fsPath)) { continue; }
		if (windows) {
			// Bind the original root before any path resolution. The Windows
			// helper must see each component to reject junctions and aliases.
			if (sameWindowsFilePath(root.fsPath, request.root)) { canonical = root.fsPath; break; }
			continue;
		}
		const path = await realpath(root.fsPath).catch(() => undefined);
		if (path === request.root) { canonical = path; break; }
	}
	if (!canonical) { return invalid; }
	if (signal.aborted) { return { ok: false, reason: 'cancelled' }; }
	if (request.operation === 'read') {
		return readNativeAIFile(canonical, request.path, nativeFileLimit, signal, executable);
	}
	if (request.operation === 'probeParent') {
		return probeNativeAIFileParent(canonical, request.path, signal, executable);
	}
	if (request.operation === 'remove') {
		if (Object.hasOwn(request, 'bytes')) { return invalid; }
		return removeNativeAIFile(canonical, request.path, request.expected, signal, executable);
	}
	if (request.operation !== 'write' || !(request.bytes instanceof Uint8Array) || !request.expected || typeof request.expected !== 'object') { return invalid; }
	if (request.bytes.byteLength > nativeFileLimit) { return { ok: false, reason: 'tooLarge' }; }
	const expected = request.expected;
	if (hasKey(expected, { create: true }) ? expected.create !== true || typeof expected.parentIdentity !== 'string' || Object.keys(expected).length !== 2
		: typeof expected.identity !== 'string' || typeof expected.version !== 'string') { return invalid; }
	return writeNativeAIFile(canonical, request.path, request.bytes, expected, signal, executable);
}
