/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../base/common/uri.js';
import type { IFileService } from '../../files/common/files.js';
import type { InputRecorder } from '../common/inputRecord.js';
import { projectConfigPath, type TurnProject } from '../common/projectConfiguration.js';
import { inProject } from '../common/projectRules.js';
import { inspectProjectConfig } from './projectSettingsReview.js';

/** Use exactly the bytes resolved for this request. A later file must never
 * stand in for the configuration used by the agent. Templates have their own
 * receipt, covering both the file and the submitted prompt fragment. */
export async function captureProjectSettings(recorder: InputRecorder, project: TurnProject, files: IFileService, allowed: () => boolean): Promise<void> {
	const { root, config, configUri, configDigest, configDisk } = project;
	if (!project.trusted || !root || project.restrictRoot || config?.promptTemplate || !inProject(root, root, [root])) { return; }
	const current = () => {
		try { return !recorder.data.cancelled && !recorder.data.limited && allowed(); }
		catch { return false; }
	};
	if (!current()) { return; }
	if (config) {
		if (configDigest && configDisk !== undefined && configUri?.toString() === URI.joinPath(root, projectConfigPath).toString()) {
			recorder.expectProjectSettings(root, configDigest, current);
		}
	} else if (!configUri && configDisk === undefined && configDigest === undefined && await inspectProjectConfig(files, root, current) === 'absent') {
		recorder.expectProjectSettings(root, null, current);
	}
}
