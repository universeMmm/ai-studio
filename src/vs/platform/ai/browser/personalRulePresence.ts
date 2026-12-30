/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute } from '../../../base/common/path.js';
import { extUriBiasedIgnorePathCase as paths } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import type { EmptyGlobalRule } from '../common/personalRuleInput.js';
import { inProject, sameProjectFile } from '../common/projectRules.js';
import { agentRuleName } from '../common/ruleFiles.js';

export function localRuleLocation(uri: URI | undefined): uri is URI {
	if (!uri || !URI.isUri(uri) || !uri.path.isWellFormed() || !isAbsolute(uri.fsPath) || !inProject(uri, uri, [uri])) { return false; }
	const rebuilt = URI.from(uri, true);
	return rebuilt.fsPath === uri.fsPath && rebuilt.toString() === uri.toString() && URI.joinPath(rebuilt).fsPath === uri.fsPath;
}

/** No listing or content access. Only a missing entry permits a fallback.
 * Neither a failed lookup nor an unreadable file proves absence. */
export async function inspectGlobalRulePresence(files: Pick<IFileService, 'realpath' | 'stat'>, root: URI, home: URI,
	current: () => boolean, expected?: { readonly project: URI; readonly base: URI }) {
	try {
		if (!current() || !localRuleLocation(root) || !localRuleLocation(home)) { return; }
		const project = await files.realpath(root);
		if (!localRuleLocation(project) || !current() || expected && !sameProjectFile(project, expected.project)) { return; }
		const base = await files.realpath(home);
		if (!localRuleLocation(base) || !current() || expected && !sameProjectFile(base, expected.base)) { return; }
		const directory = URI.joinPath(base, '.ai-studio');
		const logical = URI.joinPath(home, '.ai-studio');
		if ([root, project].some(folder => [directory, logical].some(uri => paths.isEqualOrParent(uri, folder) || paths.isEqualOrParent(folder, uri)))) { return; }
		const inspect = async (uri: URI, alias: URI, file: boolean) => {
			if (!current()) { return; }
			let stat;
			try { stat = await files.stat(uri); }
			catch (error) { return current() && toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND ? null : undefined; }
			if (!current() || stat.isSymbolicLink !== false || stat.isFile !== file || stat.isDirectory !== !file
				|| !localRuleLocation(stat.resource) || !sameProjectFile(stat.resource, uri)
				|| file && (!Number.isSafeInteger(stat.size) || stat.size < 0)) { return; }
			const actual = await files.realpath(alias);
			return current() && localRuleLocation(actual) && sameProjectFile(actual, uri) ? stat : undefined;
		};
		const folder = await inspect(directory, logical, false);
		if (folder === undefined) { return; }
		let state: EmptyGlobalRule | 'present' = 'missing';
		if (folder) {
			for (const name of [agentRuleName, 'CLAUDE.md']) {
				const entry = await inspect(URI.joinPath(directory, name), URI.joinPath(logical, name), true);
				if (entry === undefined) { return; }
				if (entry) {
					state = entry.size ? 'present' : name === agentRuleName ? 'empty' : 'legacyEmpty';
					break;
				}
			}
		}
		if (!current() || !sameProjectFile(await files.realpath(root), project) || !current()
			|| !sameProjectFile(await files.realpath(home), base) || !current()) { return; }
		return state;
	} catch { return; }
}
