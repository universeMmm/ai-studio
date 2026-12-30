/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Schemas } from '../../../../base/common/network.js';
import { extUriBiasedIgnorePathCase as paths } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';
import type { IFileService } from '../../../../platform/files/common/files.js';
import { isValidPromptFolderPath } from '../../chat/common/promptSyntax/utils/promptFilesLocator.js';

/** A user-local setting applies across projects. Do not promote a workspace
 * directory to that scope, including when opened through a filesystem alias. */
export async function personalSkillLocation(files: Pick<IFileService, 'realpath'>, home: URI, folder: URI, projects: readonly URI[]): Promise<string | undefined> {
	if ([home, folder].some(uri => uri.scheme !== Schemas.file || uri.authority || uri.query || uri.fragment)) { return undefined; }
	const relative = paths.relativePath(home, folder);
	if (!relative || !paths.isEqualOrParent(folder, home) || relative.split('/').includes('..')) { return undefined; }
	const location = '~/' + relative;
	if (location.trim() !== location || /[\p{Cc}\p{Cf}]/u.test(location) || !isValidPromptFolderPath(location)) { return undefined; }
	const [base, target] = await Promise.all([files.realpath(home), files.realpath(folder)]);
	if (!base || !target || !paths.isEqual(paths.joinPath(base, relative), target)) { return undefined; }
	for (const project of projects) {
		if (project.scheme !== Schemas.file) { continue; }
		const root = await files.realpath(project);
		if (!root || paths.isEqualOrParent(target, root) || paths.isEqualOrParent(root, target)) { return undefined; }
	}
	return location;
}
