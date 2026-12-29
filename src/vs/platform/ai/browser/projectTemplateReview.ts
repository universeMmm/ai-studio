/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { hash } from '../../../base/common/hash.js';
import { URI } from '../../../base/common/uri.js';
import type { IFileService } from '../../files/common/files.js';
import type { IWorkspaceFolder } from '../../workspace/common/workspace.js';
import { inputDocumentIdentity, type InputDocument } from '../common/inputRecord.js';
import { projectConfigPath } from '../common/projectConfiguration.js';
import { inProject } from '../common/projectRules.js';
import { projectTemplateBlock, projectTemplateVersion } from '../common/projectTemplateInput.js';
import type { TemplateBinding } from '../common/startReview.js';
import { loadReviewedProjectConfiguration } from './projectSettingsReview.js';

export type TemplateState = 'same' | 'different' | 'unavailable';

/** The native reference corroborates the source. It never determines which
 * file to read. The empty range refers to the file, not a JSON text range. */
export function templateDocumentMatches(binding: TemplateBinding, root: URI, documents: readonly InputDocument[] | undefined): boolean {
	const uri = URI.joinPath(root, projectConfigPath);
	const document = documents?.[binding.document];
	const range = document?.ranges?.[0];
	return inProject(uri, root, [root]) && hash(root.toString()) === binding.root && hash(uri.toString()) === binding.resource
		&& !!document && URI.isUri(document.uri) && document.uri.toString() === uri.toString() && document.version === 0
		&& !!range && document.ranges.length === 1 && range.startLineNumber === 1 && range.startColumn === 1
		&& range.endLineNumber === 1 && range.endColumn === 1 && inputDocumentIdentity(uri, range) === binding.identity;
}

/** Call only after the current repository, user question and workspace read
 * permissions have been confirmed. Never use the history's URI for I/O. */
export async function reviewProjectTemplate(binding: TemplateBinding, files: IFileService, folder: IWorkspaceFolder,
	token: CancellationToken, current: () => boolean, requireReadFile = false, onSettings?: (id: string | undefined, disabledTools: readonly string[]) => void): Promise<TemplateState> {
	const allowed = () => !token.isCancellationRequested && current();
	if (!allowed() || hash(folder.uri.toString()) !== binding.root || !inProject(folder.uri, folder.uri, [folder.uri])) { return 'unavailable'; }
	try {
		const loaded = await loadReviewedProjectConfiguration(files, folder, token, allowed);
		if (!allowed() || !loaded?.config.promptTemplate || !loaded.configDigest) { return 'unavailable'; }
		const block = projectTemplateBlock(loaded.config.promptTemplate);
		if (!block.isWellFormed() || new TextEncoder().encode(block).length !== binding.bytes) { return 'different'; }
		const version = await projectTemplateVersion(binding.repository, binding.question, loaded.configUri, loaded.configDigest, block);
		if (!allowed()) { return 'unavailable'; }
		if (version !== binding.version) { return 'different'; }
		if (requireReadFile && loaded.config.disabledTools.includes('read_file')) { return 'unavailable'; }
		onSettings?.(loaded.config.preferredModelId, loaded.config.disabledTools);
		return 'same';
	} catch { return 'unavailable'; }
}
