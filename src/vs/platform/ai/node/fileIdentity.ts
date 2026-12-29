/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHmac, randomBytes } from 'crypto';
import { constants, type BigIntStats } from 'fs';
import { lstat, open, realpath, type FileHandle } from 'fs/promises';
import { isAbsolute, join } from '../../../base/common/path.js';
import type { URI } from '../../../base/common/uri.js';
import type { AIFileObservation, AIFileRevision } from '../common/fileIdentity.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';

/** Node does not provide confined, directory-relative opens or conditional
 * replacement. On Windows we also need a native directory handle and FILE_ID_INFO. */
export function localFileObservationBackend(platform: NodeJS.Platform): 'posix' | 'windowsNativeRequired' | 'unsupported' {
	switch (platform) {
		case 'darwin':
		case 'linux': return 'posix';
		case 'win32': return 'windowsNativeRequired';
		default: return 'unsupported';
	}
}

type Failure = Extract<AIFileObservation, { status: 'unavailable' }>['reason'];
class ObservationError extends Error {
	constructor(readonly reason: Failure) { super(reason); }
}

function objectKey(stat: BigIntStats): string {
	if (stat.ino === 0n) { throw new ObservationError('unsupportedObject'); }
	return `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`;
}

function fileState(stat: BigIntStats): string {
	return `${objectKey(stat)}/${stat.nlink}/${stat.size}/${stat.mtimeNs}/${stat.ctimeNs}`;
}

async function entry(path: string): Promise<BigIntStats | undefined> {
	try { return await lstat(path, { bigint: true }); }
	catch (error) {
		if (error.code === 'ENOENT') { return undefined; }
		throw error;
	}
}

/**
 * Read-only native-side observation for an already selected canonical local
 * disk root. Use a separate instance per trusted provider/session/root.
 * File bytes, descriptors and absolute paths never leave this probe. Repeated
 * path checks do not prove confinement against concurrent directory changes.
 * Do not use this as an authorization check or a commit primitive.
 */
export class LocalFileIdentityProbe {
	private readonly key = randomBytes(32);
	private rootIdentity?: string;

	constructor(private readonly root: URI) { }

	private fingerprint(value: string): string {
		return createHmac('sha256', this.key).update(value).digest('hex');
	}

	async inspect(relativePath: string, maxBytes: number, signal?: AbortSignal): Promise<AIFileObservation> {
		const handles: FileHandle[] = [];
		let result: AIFileObservation;
		try {
			const revision = await this.observe(relativePath, maxBytes, handles, signal);
			result = { status: 'observed', revision };
		} catch (error) {
			result = { status: 'unavailable', reason: error instanceof ObservationError ? error.reason : 'io' };
		} finally {
			const closed = await Promise.allSettled(handles.map(handle => handle.close()));
			if (closed.some(close => close.status === 'rejected')) { result = { status: 'unavailable', reason: 'io' }; }
		}
		return signal?.aborted ? { status: 'unavailable', reason: 'cancelled' } : result;
	}

	private async observe(relativePath: string, maxBytes: number, handles: FileHandle[], signal?: AbortSignal): Promise<AIFileRevision> {
		signal?.throwIfAborted();
		if (this.root.scheme !== 'file' || this.root.authority || this.root.query || this.root.fragment) {
			throw new ObservationError('unsupportedProvider');
		}
		if (localFileObservationBackend(process.platform) !== 'posix' ||
			!constants.O_DIRECTORY || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) {
			throw new ObservationError('unsupportedPlatform');
		}
		const components = relativePath.split('/');
		// Keep the number of held directory handles bounded.
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !isAbsolute(this.root.fsPath) || components.length > 64 ||
			components.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
			throw new ObservationError('invalidTarget');
		}
		if (isSensitiveFile(relativePath) || isSensitiveFile(this.root.fsPath)) { throw new ObservationError('sensitive'); }
		if (await realpath(this.root.fsPath) !== this.root.fsPath) { throw new ObservationError('invalidTarget'); }

		const directories: { path: string; identity: string }[] = [];
		const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
		let path = this.root.fsPath;
		for (const component of components) {
			signal?.throwIfAborted();
			const named = await entry(path);
			if (!named?.isDirectory()) { throw new ObservationError('parentUnavailable'); }
			const dir = await open(path, flags | constants.O_DIRECTORY);
			handles.push(dir);
			const identity = objectKey(await dir.stat({ bigint: true }));
			if (identity !== objectKey(named)) { throw new ObservationError('unstable'); }
			if (!directories.length) {
				this.rootIdentity ??= identity;
				if (this.rootIdentity !== identity) { throw new ObservationError('unstable'); }
			}
			directories.push({ path, identity });
			path = join(path, component);
		}

		const location = this.fingerprint(JSON.stringify([relativePath, ...directories.map(d => d.identity)]));
		const named = await entry(path);
		let revision: AIFileRevision = { kind: 'absent', location };
		if (named) {
			if (!named.isFile() || named.nlink !== 1n) { throw new ObservationError('unsupportedObject'); }
			if (named.size > BigInt(maxBytes)) { throw new ObservationError('tooLarge'); }
			const file = await open(path, flags);
			handles.push(file);
			const state = fileState(named);
			if (fileState(await file.stat({ bigint: true })) !== state) { throw new ObservationError('unstable'); }
			const digest = createHmac('sha256', this.key).update(state).update('\0');
			const size = Number(named.size);
			const chunk = Buffer.alloc(Math.min(size, 64 * 1024));
			for (let offset = 0; offset < size;) {
				signal?.throwIfAborted();
				const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
				if (!bytesRead) { throw new ObservationError('unstable'); }
				digest.update(chunk.subarray(0, bytesRead));
				offset += bytesRead;
			}
			if (fileState(await file.stat({ bigint: true })) !== state) { throw new ObservationError('unstable'); }
			revision = { kind: 'file', location, identity: this.fingerprint(objectKey(named)), version: digest.digest('hex') };
		}

		const current = await entry(path);
		const changed = current && named ? fileState(current) !== fileState(named) : current !== named;
		if (changed) { throw new ObservationError('unstable'); }
		for (const directory of directories) {
			const latest = await entry(directory.path);
			if (!latest?.isDirectory() || objectKey(latest) !== directory.identity) { throw new ObservationError('unstable'); }
		}
		signal?.throwIfAborted();
		return revision;
	}
}
