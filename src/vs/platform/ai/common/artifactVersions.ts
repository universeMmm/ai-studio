/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import { isValidBasename } from '../../../base/common/extpath.js';
import { readImageDimensions } from '../../../base/common/image.js';
import { posix } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { isUUID } from '../../../base/common/uuid.js';
import { isSensitiveFile } from './sensitiveFiles.js';
import type { StudioArtifact, StudioArtifactReference } from './studioArtifacts.js';

export const artifactCountLimit = 512;
export const artifactStorageLimit = 64 * 1024 * 1024;
export const artifactByteLimit = (kind: StudioArtifact['kind']) => (kind === 'image' ? 5 : 8) * 1024 * 1024;

const formats = new Map<string, Pick<StudioArtifact, 'kind' | 'mime'>>([
	['.txt', { kind: 'text', mime: 'text/plain' }],
	['.csv', { kind: 'text', mime: 'text/csv' }],
	['.tsv', { kind: 'text', mime: 'text/tab-separated-values' }],
	['.md', { kind: 'markdown', mime: 'text/markdown' }],
	['.markdown', { kind: 'markdown', mime: 'text/markdown' }],
	['.png', { kind: 'image', mime: 'image/png' }],
	['.jpg', { kind: 'image', mime: 'image/jpeg' }],
	['.jpeg', { kind: 'image', mime: 'image/jpeg' }],
	['.gif', { kind: 'image', mime: 'image/gif' }],
	['.webp', { kind: 'image', mime: 'image/webp' }],
]);

function bounded(value: unknown, length: number): value is string {
	return typeof value === 'string' && !!value.trim() && value.length <= length && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);
}

export function artifactFormat(name: string) {
	if (!bounded(name, 255) || !isValidBasename(name, true) || name.startsWith('.') || isSensitiveFile(name)) { return undefined; }
	return formats.get(posix.extname(name).toLowerCase());
}

export function localArtifactPath(uri: URI): boolean {
	return uri.scheme === 'file' && !uri.authority && !uri.query && !uri.fragment && bounded(uri.path, 8192)
		&& uri.path.startsWith('/') && !uri.path.startsWith('//') && !uri.path.includes('\\') && !isSensitiveFile(uri.path)
		&& !uri.path.split('/').some(part => ['.', '..', '.ai-studio', '.vscode'].includes(part.toLowerCase()));
}

export function artifactLocation(root: string, relative: string): URI | undefined {
	if (!bounded(root, 8192) || !bounded(relative, 4096) || !relative.split('/').every(part => isValidBasename(part, true) && !part.startsWith('.'))) { return undefined; }
	try {
		const base = URI.parse(root, true);
		if (!localArtifactPath(base) || base.toString() !== root) { return undefined; }
		const uri = URI.joinPath(base, relative);
		return localArtifactPath(uri) ? uri : undefined;
	} catch { return undefined; }
}

export function validArtifactBytes(kind: StudioArtifact['kind'], mime: string, value: VSBuffer): boolean {
	if (value.byteLength > artifactByteLimit(kind)) { return false; }
	if (kind !== 'image') {
		try { return !new TextDecoder('utf-8', { fatal: true }).decode(value.buffer).includes('\0'); }
		catch { return false; }
	}
	const size = readImageDimensions(value);
	if (!size || size.width <= 0 || size.height <= 0 || Math.max(size.width, size.height) > 8192 || size.width * size.height > 16 * 1024 * 1024) { return false; }
	// readImageDimensions checks the signature. Also require the advertised MIME to agree.
	const actual = value.buffer[0] === 0x89 ? 'png' : value.buffer[0] === 0xff ? 'jpeg' : value.buffer[0] === 0x47 ? 'gif' : 'webp';
	return mime === 'image/' + actual;
}

export async function artifactDigest(value: VSBuffer): Promise<string> {
	return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(value.buffer)))));
}

export function readArtifactReference(value: unknown): StudioArtifactReference | undefined {
	if (!value || typeof value !== 'object') { return undefined; }
	const { id, key, version, digest } = value as StudioArtifactReference;
	return typeof id === 'string' && isUUID(id) && typeof key === 'string' && isUUID(key)
		&& Number.isSafeInteger(version) && version > 0 && typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)
		? { id, key, version, digest } : undefined;
}

/** Reconstruct only known metadata. In particular, a persisted URI is never an archive address. */
export function readArtifact(value: unknown): StudioArtifact | undefined {
	const ref = readArtifactReference(value);
	if (!ref) { return undefined; }
	const { name, kind, mime, bytes, createdAt, sessionId, requestId, toolCallId, root, relativePath, hunkId, source } = value as StudioArtifact;
	const format = artifactFormat(name);
	if (!format || format.kind !== kind || format.mime !== mime || !bounded(sessionId, 4096) || !bounded(requestId, 512) || !bounded(toolCallId, 512)
		|| !Number.isSafeInteger(bytes) || bytes < 0 || bytes > artifactByteLimit(kind) || !Number.isSafeInteger(createdAt) || createdAt < 0) { return undefined; }
	const common = { ...ref, name, kind, mime, bytes, createdAt, sessionId, requestId, toolCallId, source };
	if (source === 'image') { return kind === 'image' && !root && !relativePath && !hunkId ? common : undefined; }
	if (kind === 'image' || !['write', 'edit', 'command'].includes(source) || !root || !relativePath || typeof hunkId !== 'string' || !isUUID(hunkId)
		|| !artifactLocation(root, relativePath) || posix.basename(relativePath) !== name) { return undefined; }
	return { ...common, root, relativePath, hunkId };
}

export function sameArtifact(a: Pick<StudioArtifact, 'sessionId' | 'root' | 'relativePath' | 'name'>, b: StudioArtifact): boolean {
	return a.sessionId === b.sessionId && a.root === b.root && a.relativePath === b.relativePath && a.name === b.name;
}
