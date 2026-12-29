/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { hash } from '../../../base/common/hash.js';
import { isAbsolute } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, type IBaseFileStatWithMetadata, type IFileService, type IFileStatWithPartialMetadata, toFileOperationResult } from '../../files/common/files.js';
import type { IWorkspaceFolder } from '../../workspace/common/workspace.js';
import { projectConfigBytes, projectConfigPath } from '../common/projectConfiguration.js';
import { inProject, sameProjectFile } from '../common/projectRules.js';
import { projectSettingsScope, projectSettingsVersion, type ProjectSettingsBinding } from '../common/projectSettingsInput.js';
import { loadProjectConfiguration } from './projectConfiguration.js';

function local(uri: URI | undefined): uri is URI {
	if (!uri || !URI.isUri(uri) || !uri.path.isWellFormed() || !isAbsolute(uri.fsPath) || !inProject(uri, uri, [uri])) { return false; }
	const rebuilt = URI.from(uri, true);
	return rebuilt.fsPath === uri.fsPath && rebuilt.toString() === uri.toString() && URI.joinPath(rebuilt).fsPath === uri.fsPath;
}

function unchanged(before: IBaseFileStatWithMetadata | undefined, after: IBaseFileStatWithMetadata | undefined): boolean {
	if (!before || !after) { return before === after; }
	return before.etag === after.etag && before.ctime === after.ctime && before.mtime === after.mtime && before.size === after.size
		&& local(after.resource) && sameProjectFile(after.resource, before.resource);
}

type Observation = 'absent' | 'present' | 'unavailable';
type Loaded = Awaited<ReturnType<typeof loadProjectConfiguration>>;

/** Resolve the workspace link once. Only fixed descendants of that physical
 * root are eligible. A missing workspace is never an empty configuration. */
async function inspect(files: IFileService, root: URI, current: () => boolean,
	load?: { folder: IWorkspaceFolder; token: CancellationToken }): Promise<{ state: Observation; loaded?: Loaded }> {
	const unavailable = { state: 'unavailable' } as const;
	try {
		if (!current() || !local(root)) { return unavailable; }
		const provider = files.getProvider('file');
		if (!provider) { return unavailable; }
		const allowed = () => current() && files.getProvider('file') === provider
			&& (!load || (!load.token.isCancellationRequested && load.folder.uri === root));
		const guard = async <T>(run: () => Promise<T>): Promise<T> => {
			if (!allowed()) { throw new CancellationError(); }
			const result = await run();
			if (!allowed()) { throw new CancellationError(); }
			return result;
		};
		const physical = await guard(() => files.realpath(root));
		if (!local(physical)) { return unavailable; }
		const resolve = async (uri: URI, expected: URI) => {
			const actual = await guard(() => files.realpath(uri));
			if (!local(actual) || !sameProjectFile(actual, expected)) { throw new CancellationError(); }
			return actual;
		};
		const stat = async (uri: URI, file: boolean) => {
			const info = await guard(() => files.stat(uri));
			if (!info || info.isSymbolicLink !== false || info.isFile !== file || info.isDirectory !== !file
				|| typeof info.etag !== 'string' || !info.etag || !Number.isFinite(info.ctime) || !Number.isFinite(info.mtime)
				|| !Number.isSafeInteger(info.size) || info.size < 0 || !local(info.resource) || !sameProjectFile(info.resource, uri)) {
				throw new CancellationError();
			}
			return { ...info };
		};
		const paths = (relative: string) => ({ logical: URI.joinPath(root, relative), disk: URI.joinPath(physical, relative) });
		const directory = paths('.ai-studio');
		const target = paths(projectConfigPath);
		const child = async (path: typeof target) => {
			let info: IFileStatWithPartialMetadata;
			try { info = await stat(path.disk, path === target); }
			catch (error) {
				if (allowed() && toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND) { return; }
				throw error;
			}
			await resolve(path.logical, path.disk);
			return info;
		};
		const snapshot = async () => {
			// Unrelated changes to siblings can change the root's etag.
			const { ctime } = await stat(physical, false);
			const parent = await child(directory);
			const file = parent && await child(target);
			await resolve(root, physical);
			return { ctime, parent, file };
		};
		const { ctime, parent, file } = await snapshot();
		let loaded: Loaded;
		if (load && parent && file) {
			if (!file.size || file.size > projectConfigBytes) { return unavailable; }
			// Keep the same parser and exact byte digest as submission. Pin the
			// read to the physical file and verify the read's own metadata too.
			loaded = await guard(() => loadProjectConfiguration({
				stat: async uri => {
					const isFile = sameProjectFile(uri, target.logical);
					if (!isFile && !sameProjectFile(uri, directory.logical)) { throw new CancellationError(); }
					const info = await stat(isFile ? target.disk : directory.disk, isFile);
					if (!unchanged(isFile ? file : parent, info)) { throw new CancellationError(); }
					return info;
				},
				realpath: uri => {
					if (sameProjectFile(uri, root)) { return resolve(root, physical); }
					if (!sameProjectFile(uri, target.logical)) { throw new CancellationError(); }
					return resolve(target.logical, target.disk);
				},
				readFile: async uri => {
					if (!sameProjectFile(uri, target.logical)) { throw new CancellationError(); }
					const read = await guard(() => files.readFile(target.disk, { limits: { size: file.size }, atomic: true }, load.token));
					if (!unchanged(file, read) || read.value.byteLength !== file.size) { throw new CancellationError(); }
					return read;
				},
			}, load.folder, load.token));
			if (!loaded?.configDigest) { return unavailable; }
		}
		const after = await snapshot();
		if (!allowed() || ctime !== after.ctime || !unchanged(parent, after.parent) || !unchanged(file, after.file)) { return unavailable; }
		return { state: file ? 'present' : 'absent', loaded };
	} catch { return unavailable; }
}

/** Probe only metadata, even when a new file would be invalid or too large. */
export async function inspectProjectConfig(files: IFileService, root: URI, current: () => boolean): Promise<Observation> {
	return (await inspect(files, root, current)).state;
}

export async function loadReviewedProjectConfiguration(files: IFileService, folder: IWorkspaceFolder,
	token: CancellationToken, current: () => boolean): Promise<Loaded> {
	return (await inspect(files, folder.uri, current, { folder, token })).loaded;
}

export async function reviewProjectSettings(binding: ProjectSettingsBinding, files: IFileService, folder: IWorkspaceFolder,
	token: CancellationToken, current: () => boolean, requireReadFile = false, onSettings?: (id: string | undefined, disabledTools: readonly string[]) => void): Promise<'same' | 'different' | 'unavailable'> {
	try {
		const root = folder.uri;
		const { repository, question, present, scope, version } = binding;
		if (token.isCancellationRequested || !current() || !local(root) || hash(root.toString()) !== binding.root || typeof present !== 'boolean'
			|| ![repository, question, scope, version].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) { return 'unavailable'; }
		const provider = files.getProvider('file');
		const allowed = () => !token.isCancellationRequested && current() && folder.uri === root && files.getProvider('file') === provider;
		if (!provider || scope !== await projectSettingsScope(repository, question, root, present) || !allowed()) { return 'unavailable'; }
		if (!present) {
			if (version !== await projectSettingsVersion(scope, null) || !allowed()) { return 'unavailable'; }
			const state = await inspectProjectConfig(files, root, allowed);
			if (!allowed() || state === 'unavailable') { return 'unavailable'; }
			return state === 'absent' ? 'same' : 'different';
		}
		const loaded = await loadReviewedProjectConfiguration(files, folder, token, allowed);
		if (!allowed() || !loaded?.configDigest) { return 'unavailable'; }
		const actual = await projectSettingsVersion(scope, loaded.configDigest);
		if (!allowed()) { return 'unavailable'; }
		if (actual !== version) { return 'different'; }
		if (requireReadFile && loaded.config.disabledTools.includes('read_file')) { return 'unavailable'; }
		onSettings?.(loaded.config.preferredModelId, loaded.config.disabledTools);
		return 'same';
	} catch { return 'unavailable'; }
}
