/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import { captureCheckFiles, checkFileVersion, compareCheckFiles, type CheckFileAccess } from '../../../src/vs/platform/ai/common/checkFileVersions.js';

const root = URI.file('/project');
const path = URI.joinPath(root, 'file.ts').fsPath;
const command = { kind: 'command', cwd: root.fsPath, sandbox: 'required', command: 'node --test', exitCode: 0, test: true } as const;

function fixture() {
	const state = { stamp: 'initial', dirty: false, changed: false, redirected: false, stats: 0 };
	const access: CheckFileAccess = {
		root: () => state.changed ? undefined : root,
		dirty: () => state.dirty,
		files: {
			realpath: async uri => state.redirected && uri.fsPath === path ? URI.file('/elsewhere') : uri,
			stat: async () => {
				state.stats++;
				return { isFile: true, etag: state.stamp } as Awaited<ReturnType<CheckFileAccess['files']['stat']>>;
			}
		}
	};
	return { state, access };
}

suite('Local check file versions', () => {
	test('does not inspect sensitive files, dirty files or redirected paths', async () => {
		const { state, access } = fixture();
		for (const uri of [URI.file('/outside/file.ts'), URI.joinPath(root, '.env'), URI.joinPath(root, '.git', 'config')]) {
			assert.equal(await checkFileVersion(uri.fsPath, access), undefined);
		}
		state.dirty = true;
		assert.equal(await checkFileVersion(path, access), undefined);
		state.dirty = false;
		state.redirected = true;
		assert.equal(await checkFileVersion(path, access), undefined);
		assert.equal(state.stats, 0);
	});
	test('empty follow-up diagnostics bind to the requested file even without an edit', async () => {
		const { state, access } = fixture();
		const versions = await captureCheckFiles({ kind: 'diagnostics', path, items: [], truncated: false }, new Set(), access);
		assert.equal(await compareCheckFiles(versions, access), 'same');
		state.stamp = 'updated';
		assert.equal(await compareCheckFiles(versions, access), 'changed');
		state.changed = true;
		assert.equal(await compareCheckFiles(versions, access), 'unknown');
	});
	test('bounded command evidence never confirms missing, incomplete or dirty file sets', async () => {
		const { state, access } = fixture();
		const paths = Array.from({ length: 20 }, (_, i) => URI.joinPath(root, 'file' + i).fsPath);
		const sample = await captureCheckFiles(command, new Set(paths), access);
		assert.equal(sample.files.length, 16);
		assert.equal(await compareCheckFiles(sample, access), 'unknown');
		assert.equal(await compareCheckFiles(await captureCheckFiles(command, new Set(), access), access), 'unknown');
		const one = await captureCheckFiles(command, new Set([path]), access);
		state.dirty = true;
		assert.equal(await compareCheckFiles(one, access), 'unknown');
	});
});
