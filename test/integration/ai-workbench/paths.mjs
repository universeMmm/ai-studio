/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// URI.fsPath lowercases Windows drive letters, while fs.realpath can return
// uppercase ones. Keep the rest of the path exact, including the project name.
export function workbenchFsPath(file) {
	return file.replace(/^[A-Z](?=:[\\/])/, drive => drive.toLowerCase());
}
