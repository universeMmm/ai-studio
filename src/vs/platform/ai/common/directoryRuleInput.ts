/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isWindows } from '../../../base/common/platform.js';
import { equals } from '../../../base/common/objects.js';
import { extUri, extUriIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import { ruleDigest } from './localRuleInput.js';
import { inProject, type RootFileState, sameProjectFile } from './projectRules.js';
import { directoryRuleNames } from './ruleFiles.js';

const paths = isWindows ? extUriIgnorePathCase : extUri;
const maxLevels = 32;
type Files = Pick<IFileService, 'stat' | 'realpath'>;
type State = RootFileState | null;
export interface DirectoryRuleCapture {
	readonly target: URI;
	readonly states: readonly State[];
}
export interface DirectoryRuleProof {
	readonly scope: string;
	/** One pair per ancestor. A primary suppresses even the legacy lookup. */
	readonly versions: readonly string[];
}

export function validDirectoryRules(value: DirectoryRuleProof): boolean {
	const digest = (item: unknown) => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item);
	return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2
		&& Object.hasOwn(value, 'scope') && digest(value.scope) && Object.hasOwn(value, 'versions') && Array.isArray(value.versions)
		&& value.versions.length > 0 && value.versions.length <= maxLevels * 2 && value.versions.length % 2 === 0
		&& new Set(value.versions).size === value.versions.length && [...value.versions].every(digest);
}

function directoryParts(root: URI, target: URI) {
	const relative = paths.relativePath(root, target);
	if (!relative || !inProject(target, root, [root]) || relative.includes('\\') || relative.length > 4096) { return; }
	const canonical = URI.joinPath(root, relative);
	if (canonical.toString() !== target.toString() || canonical.fsPath !== target.fsPath) { return; }
	const parts = relative.split('/').slice(0, -1);
	if (!parts.length || parts.length > maxLevels || parts.some(part => !part || /^(?:\.git|\.ai-studio)$/i.test(part))) { return; }
	return parts;
}

/** Check fixed names only along the original file's ancestry. Never open
 * the target or any rule body. An empty file is distinct from absence. */
async function observe(files: Files, root: URI, physical: URI, parts: readonly string[], current: () => boolean,
	loaded?: ReadonlyMap<string, RootFileState>): Promise<State[] | undefined> {
	const pinned = async (expected: URI, actual: URI) => current() && sameProjectFile(await files.realpath(expected), actual) && current();
	const states: State[] = [];
	let directory = root;
	let actual = physical;
	if (!inProject(physical, physical, [physical]) || !await pinned(root, physical)) { return; }
	for (const part of parts) {
		directory = URI.joinPath(directory, part);
		actual = URI.joinPath(actual, part);
		if (!await pinned(directory, actual)) { return; }
		const folder = await files.stat(actual);
		if (!current() || !folder.isDirectory || folder.isSymbolicLink !== false || !sameProjectFile(folder.resource, actual)) { return; }
		for (const name of directoryRuleNames) {
			const path = URI.joinPath(directory, name);
			const uri = URI.joinPath(actual, name);
			const original = loaded?.get(paths.relativePath(root, path)!);
			if (!current()) { return; }
			let stat;
			try { stat = await files.stat(uri); }
			catch (error) {
				if (!current() || original || toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { return; }
				states.push(null);
				continue;
			}
			if (!current() || !stat.isFile || stat.isDirectory !== false || stat.isSymbolicLink !== false || !stat.etag
				|| !Number.isSafeInteger(stat.size) || stat.size < 0 || !Number.isFinite(stat.ctime) || !sameProjectFile(stat.resource, uri)
				|| loaded && (!original || original.etag !== stat.etag || original.ctime !== stat.ctime || original.size !== stat.size)
				|| !await pinned(path, uri)) { return; }
			states.push({ etag: stat.etag, ctime: stat.ctime, size: stat.size });
			if (name === directoryRuleNames[0]) { states.push(null); }
			break;
		}
		if (!await pinned(directory, actual)) { return; }
	}
	return await pinned(root, physical) ? states : undefined;
}

// A primary may appear while looking at a fallback or at another level.
// Confirm the whole observed chain before claiming an exact state.
async function stableStates(files: Files, root: URI, physical: URI, parts: readonly string[], current: () => boolean,
	loaded?: ReadonlyMap<string, RootFileState>): Promise<State[] | undefined> {
	const states = await observe(files, root, physical, parts, current, loaded);
	if (!states || !current()) { return; }
	const after = await observe(files, root, physical, parts, current, loaded);
	return current() && equals(states, after) ? states : undefined;
}

/** Undefined means no applicable subdirectory. Null means the request had
 * one but could not safely establish the complete set that was applied. */
export async function captureDirectoryRules(files: Files, root: URI, physical: URI, target: URI | undefined, current: () => boolean,
	loaded: ReadonlyMap<string, RootFileState>): Promise<DirectoryRuleCapture | null | undefined> {
	if (!target || !paths.relativePath(root, target)?.includes('/')) { return; }
	try {
		const parts = directoryParts(root, target);
		const states = parts && await stableStates(files, root, physical, parts, current, loaded);
		return states ? { target, states } : null;
	} catch { return null; }
}

function targetScope(scope: string, target: URI) {
	return ruleDigest(['studio-directory-rule-target-v1', scope, target.toString()]);
}

function versions(scope: string, states: readonly State[]) {
	return Promise.all(states.map((state, index) =>
		ruleDigest(['studio-directory-rule-file-v1', scope, index, state?.etag ?? null, state?.size ?? null, state?.ctime ?? null])));
}

export async function prepareDirectoryRules(rootScope: string, capture: DirectoryRuleCapture): Promise<DirectoryRuleProof> {
	const scope = await targetScope(rootScope, capture.target);
	return { scope, versions: await versions(scope, capture.states) };
}

/** The caller supplies live, user-selected candidates. No path in a stored
 * receipt can authorize a probe. Missing and substituted targets fail closed. */
export async function reviewDirectoryRules(files: Files, root: URI, physical: URI, rootScope: string, proof: DirectoryRuleProof,
	candidates: readonly URI[], current: () => boolean): Promise<'unavailable' | 'same' | { changed: string[] }> {
	try {
		if (!current() || !validDirectoryRules(proof)) { return 'unavailable'; }
		for (const candidate of candidates) {
			const parts = directoryParts(root, candidate);
			if (!parts || parts.length * 2 !== proof.versions.length || await targetScope(rootScope, candidate) !== proof.scope) { continue; }
			const states = await stableStates(files, root, physical, parts, current);
			if (!states || !current()) { return 'unavailable'; }
			const next = await versions(proof.scope, states);
			if (!current()) { return 'unavailable'; }
			const changed: string[] = [];
			for (let i = 0; i < next.length; i += 2) {
				const index = next[i] !== proof.versions[i] ? 0 : next[i + 1] !== proof.versions[i + 1] ? 1 : undefined;
				if (index !== undefined) { changed.push([...parts.slice(0, i / 2 + 1), directoryRuleNames[index]].join('/')); }
			}
			return changed.length ? { changed } : 'same';
		}
	} catch { /* The file, permissions or workspace may have changed. */ }
	return 'unavailable';
}
