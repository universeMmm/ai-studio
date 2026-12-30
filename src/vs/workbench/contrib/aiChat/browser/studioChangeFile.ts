/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { basename, dirname, extname, relativePath } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { changeRootLabel } from '../../../../platform/ai/common/changeRootLabel.js';
import type { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import './media/studioChangeFile.css';

/** Keep matching files recognizable when moving from a reply to its review.
 * The second line identifies the containing directory, including the root
 * for multi-root projects. The full label remains available to the caller. */
export function renderChangeFile(target: HTMLElement, uri: URI, workspace: IWorkspaceContextService, kind?: string): string {
	const name = basename(uri);
	const directory = dirname(uri);
	const folder = workspace.getWorkspaceFolder(uri);
	const { folders } = workspace.getWorkspace();
	const dir = folder && relativePath(folder.uri, directory);
	const parent = folder && dir !== undefined
		? [folders.length > 1 || !dir ? changeRootLabel(folder, folders) : '', dir].filter(Boolean).join(' / ')
		: directory.fsPath;
	const location = !folder && uri.scheme === 'file'
		? localize('studio.changes.external', '工作区外 · {0}', basename(directory) || parent) : parent;

	target.classList.add('studio-change-file');
	const ext = extname(uri).slice(1).toUpperCase();
	const glyph = append(target, $('span.studio-files-icon', { 'aria-hidden': 'true' }));
	if (/^[A-Z0-9]{1,4}$/.test(ext)) {
		glyph.dataset.extension = ext;
		append(glyph, $('span', undefined, ext));
	} else { append(glyph, renderIcon(ext === 'IPYNB' ? Codicon.notebook : Codicon.code)); }
	const meta = append(target, $('span.studio-files-meta'));
	append(meta, $('bdi.studio-files-name', undefined, name));
	if (kind) { append(meta, $('span.studio-files-kind', undefined, kind)); }
	append(meta, $('bdi.studio-files-dir', undefined, location));
	return parent ? localize('studio.changes.path', '{0} / {1}', parent, name) : name;
}
