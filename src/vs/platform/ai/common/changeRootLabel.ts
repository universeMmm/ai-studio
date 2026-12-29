/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { basename, isEqual, relativePath } from '../../../base/common/resources.js';
import type { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import type { IWorkspaceContextService, IWorkspaceFolder } from '../../workspace/common/workspace.js';

const key = (value: string) => value.trim().normalize('NFC').toLowerCase();
const title = (folder: IWorkspaceFolder) => folder.name || basename(folder.uri);

/** File names can be identical across roots. Resolve against all folders,
 * even when the current change or undo only mentions one of them. */
export function changeRootLabel(folder: IWorkspaceFolder, folders: readonly IWorkspaceFolder[]): string {
	const name = key(title(folder));
	const others = folders.filter(item => key(title(item)) === name && !isEqual(item.uri, folder.uri));
	if (!others.length) { return title(folder); }

	const parts = (item: IWorkspaceFolder) => item.uri.path.split('/').filter(Boolean);
	const segments = parts(folder);
	const peers = others.map(parts);
	for (let count = 1; count <= segments.length; count++) {
		const suffix = segments.slice(-count).join('/');
		const candidate = key(suffix);
		if (peers.some(path => key(path.slice(-count).join('/')) === candidate)) { continue; }
		if (candidate === name) { break; }
		const label = key(segments[segments.length - 1]) === name
			? suffix : localize('studio.changes.rootFolder', '{0}（{1}）', title(folder), suffix);
		if (!folders.some(item => key(title(item)) === key(label))) { return label; }
	}
	// Identical paths on different remote hosts must not expose connection
	// details in the change list. Folder ordering is visible in the explorer.
	return localize('studio.changes.rootIndex', '{0}（目录 {1}）', title(folder), folder.index + 1);
}

/** A display label only. Never resolve a restore or file operation from it. */
export function workspaceChangePath(uri: URI, workspace: IWorkspaceContextService): string | undefined {
	const folder = workspace.getWorkspaceFolder(uri);
	const child = folder && relativePath(folder.uri, uri);
	return folder && child ? changeRootLabel(folder, workspace.getWorkspace().folders) + '/' + child : undefined;
}
