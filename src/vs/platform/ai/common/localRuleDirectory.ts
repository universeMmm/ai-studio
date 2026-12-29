/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationError } from '../../../base/common/errors.js';
import { equals } from '../../../base/common/objects.js';
import { isAbsolute } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, FileType, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import { inProject, sameProjectFile } from './projectRules.js';

const directory = '.ai-studio/rules';
const directories = ['', '.ai-studio', directory];

function local(uri: URI | undefined): uri is URI {
	if (!uri || !URI.isUri(uri) || !uri.path.isWellFormed() || !isAbsolute(uri.fsPath) || !inProject(uri, uri, [uri])) { return false; }
	const rebuilt = URI.from(uri, true);
	return rebuilt.fsPath === uri.fsPath && rebuilt.toString() === uri.toString() && URI.joinPath(rebuilt).fsPath === uri.fsPath;
}

function classify(children: [string, FileType][], folder: URI): 'empty' | 'present' | 'unavailable' {
	if (!Array.isArray(children)) { return 'unavailable'; }
	let present = false;
	const seen = new Set<string>();
	for (const child of children) {
		if (!Array.isArray(child) || child.length !== 2) { return 'unavailable'; }
		const [name, type] = child;
		if (typeof name !== 'string' || !name || name === '.' || name === '..' || !name.isWellFormed()
			|| /[\\/\p{Cc}\p{Cf}]/u.test(name) || seen.has(name)) { return 'unavailable'; }
		seen.add(name);
		if (type !== FileType.File && type !== FileType.Directory) { return 'unavailable'; }
		if (!name.endsWith('.md') || type === FileType.Directory) { continue; }
		if (!inProject(URI.joinPath(folder, name), folder, [folder])) { return 'unavailable'; }
		present = true;
	}
	return present ? 'present' : 'empty';
}

/** A negative observation is meaningful only in a live, authorized project.
 * FileService.resolve converts a failed readdir into an empty children array.
 * Ask the local provider for names and types only, never for rule contents. */
export async function inspectLocalRuleDirectory(files: IFileService, root: URI, current: () => boolean): Promise<'empty' | 'present' | 'unavailable'> {
	try {
		if (!current() || !local(root)) { return 'unavailable'; }
		const provider = files.getProvider('file');
		if (!provider) { return 'unavailable'; }
		const allowed = () => current() && files.getProvider('file') === provider;
		const read = async <T>(run: () => Promise<T>): Promise<T> => {
			if (!allowed()) { throw new CancellationError(); }
			const result = await run();
			if (!allowed()) { throw new CancellationError(); }
			return result;
		};
		const physical = await read(() => files.realpath(root));
		if (!local(physical)) { return 'unavailable'; }
		const sameRoot = async () => {
			const latest = await read(() => files.realpath(root));
			return local(latest) && sameProjectFile(latest, physical);
		};

		// A linked workspace root is supported. Below that root a missing
		// component counts only after verifying its physical parent.
		const chain = async () => {
			const stamps = [];
			for (const relative of directories) {
				const uri = URI.joinPath(physical, relative);
				let stat;
				try {
					stat = await read(() => files.stat(uri));
				} catch (error) {
					if (relative && allowed() && toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND) { break; }
					throw error;
				}
				if (!stat || stat.isDirectory !== true || stat.isFile !== false || stat.isSymbolicLink !== false
					|| typeof stat.etag !== 'string' || !stat.etag || !Number.isFinite(stat.ctime)
					|| !local(stat.resource) || !sameProjectFile(stat.resource, uri)) { return; }
				if (relative) {
					const actual = await read(() => files.realpath(URI.joinPath(root, relative)));
					if (!local(actual) || !sameProjectFile(actual, uri)) { return; }
				}
				stamps.push([stat.ctime, stat.etag]);
			}
			return stamps;
		};
		const before = await chain();
		if (!before || !allowed()) { return 'unavailable'; }
		const stable = async () => await sameRoot() && equals(before, await chain()) && allowed();
		let state: 'empty' | 'present' | 'unavailable' = 'empty';
		if (before.length === directories.length) {
			const folder = URI.joinPath(physical, directory);
			const list = async () => classify(await read(() => provider.readdir(folder)), folder);
			state = await list();
			if (state === 'unavailable' || !await stable() || state !== await list()) { return 'unavailable'; }
		}
		return await stable() && await sameRoot() && allowed() ? state : 'unavailable';
	} catch { return 'unavailable'; }
}
