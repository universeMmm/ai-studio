/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { URI } from '../../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../../src/vs/base/test/common/mock.js';
import type { IFileService } from '../../../../src/vs/platform/files/common/files.js';
import { type IWorkspaceContextService, WorkspaceFolder } from '../../../../src/vs/platform/workspace/common/workspace.js';
import { DiffApplyController } from '../../../../src/vs/workbench/contrib/aiDiffApply/browser/diffApplyController.js';
import type { teamEditor } from './teamDraft.js';
import { type MockDiffStore, type MockWorkspaceContextService, testFileEdits } from './testMocks.js';

/** The shell can have untracked side effects. Undo only verified workspace
 * edits. Never infer ownership from a test's exit code or an adjacent root. */
export async function prepareTeamUndo(session: string, root: URI, other: URI, workspace: MockWorkspaceContextService, files: IFileService,
	store: MockDiffStore, original: ReadonlyMap<string, string | undefined>, draft?: ReturnType<typeof teamEditor>) {
	const names = [...original.keys()];
	const folders = [other, root].map((uri, index) => new WorkspaceFolder({ uri, index, name: index ? 'login' : 'other' }));
	let active = folders;
	workspace.getWorkspace = () => ({ id: 'team-fixture', folders: active });
	await mkdir(other.fsPath, { recursive: true });
	for (const name of names) { await writeFile(join(other.fsPath, name), 'other project\n', { flag: 'wx' }); }

	return async (ranCommand: boolean, withdrawRoot = false) => {
		const preview = store.taskHistory.describe(session, 'first');
		assert.ok(preview);
		assert.deepEqual(preview.files.map(file => [file.workspaceRoot, file.relativePath, file.existedBefore]),
			names.map(name => [root.fsPath, name, original.get(name) !== undefined]));
		assert.equal(preview.totalFiles, names.length);
		assert.equal(preview.restoredFiles, 0);
		assert.equal(preview.unverified.some(reason => reason.includes('命令可能写入')), ranCommand);
		const calls: string[] = [];
		const later = '// user typing after the task\n';
		let interrupted = false;
		if (draft) {
			assert.deepEqual(preview.files.filter(file => file.dirtyBefore).map(file => file.filePath), [draft.path]);
			assert.equal(draft.document, undefined);
			draft.state(later);
		}
		const controller = new DiffApplyController(store, upcastPartial<ConstructorParameters<typeof DiffApplyController>[1]>({
			isDirty: uri => draft?.files.isDirty(uri, []) ?? false,
		}), files, upcastPartial<IWorkspaceContextService>(workspace), {
			...testFileEdits, ...draft?.files, useNative: true,
			restoreTaskFile: async (uri, _aliases, _disk, editor, applyDisk) => {
				await applyDisk();
				if (draft && uri.fsPath === draft.path) {
					assert.equal(editor?.value, draft.original);
					assert.equal(editor.eol, '\n');
					assert.equal(draft.document, later);
					if (!interrupted) {
						interrupted = true;
						throw new Error('editor reload interrupted');
					}
					draft.state(editor.value);
				} else { assert.equal(editor, undefined); }
				calls.push(uri.fsPath);
			},
		});
		try {
			for (const name of names) {
				await writeFile(join(other.fsPath, name), 'independent user edit\n');
				await writeFile(join(root.fsPath, name), 'later saved edit\n', { flag: name === 'legacy.ts' ? 'wx' : 'r+' });
			}
			const undo = (description = preview) => controller.undoTask(session, 'first', description);
			const deleted = join(root.fsPath, 'legacy.ts');
			let approved = preview;
			const newWork = new Set<string>();
			if (draft) {
				// The deleted path now holds a replacement. The first editor reload
				// fails after its disk write. Other files must still be restored.
				const partial = await undo();
				assert.ok(interrupted);
				assert.equal(partial.failed.length, 2, JSON.stringify(partial));
				assert.deepEqual(partial.unverified, preview.unverified);
				assert.deepEqual(partial.restored, ['login.test.cjs', 'README.md'].map(file => join(root.fsPath, file)));
				assert.equal(await readFile(draft.path, 'utf8'), original.get('login.cjs'));
				assert.equal(draft.document, later);
				assert.equal(await readFile(deleted, 'utf8'), 'later saved edit\n');
				const remaining = store.taskHistory.describe(session, 'first');
				assert.ok(remaining);
				assert.equal(remaining.restoredFiles, 2);
				assert.deepEqual(remaining.files.map(file => [file.filePath, !!file.editorPending]), [[draft.path, true], [deleted, false]]);
				await assert.rejects(undo(), /已变化或已失效/);
				for (const file of partial.restored) {
					await writeFile(file, 'independent new work\n', { flag: 'wx' });
					newWork.add(file);
				}
				await rename(deleted, deleted + '.saved');
				approved = remaining;
			} else if (withdrawRoot || original.has('legacy.ts')) {
				if (withdrawRoot) { active = [folders[0]]; }
				const refused = await undo();
				assert.deepEqual(refused.restored, []);
				assert.equal(refused.failed.length, names.length);
				assert.deepEqual(calls, []);
				for (const name of names) { assert.match(await readFile(join(root.fsPath, name), 'utf8'), /^later saved edit/); }
				active = folders;
				if (original.has('legacy.ts')) { await rename(deleted, deleted + '.saved'); }
			}
			const result = await undo(approved);
			assert.deepEqual(result.failed, []);
			assert.deepEqual(result.unverified, preview.unverified);
			assert.deepEqual(result.restored.sort(), approved.files.map(file => file.filePath).sort());
			assert.deepEqual(calls.sort(), names.map(name => join(root.fsPath, name)).sort());
			if (draft) { assert.equal(draft.document, draft.original); }
			for (const [name, bytes] of original) {
				const file = join(root.fsPath, name);
				if (newWork.has(file)) { assert.equal(await readFile(file, 'utf8'), 'independent new work\n'); }
				else if (bytes === undefined) { await assert.rejects(readFile(file), { code: 'ENOENT' }); }
				else { assert.deepEqual(await readFile(file), Buffer.from(bytes)); }
				assert.equal(await readFile(join(other.fsPath, name), 'utf8'), 'independent user edit\n');
			}
			if (original.has('legacy.ts')) { assert.equal(await readFile(deleted + '.saved', 'utf8'), 'later saved edit\n'); }
			assert.equal(store.taskHistory.hasFiles(session, 'first'), false);
			assert.ok(store.groups.flatMap(group => group.hunks).every(hunk => hunk.status === 'rejected'));
			await writeFile(join(root.fsPath, names[0]), 'new user work\n');
			await assert.rejects(undo(), /已变化或已失效/);
			assert.equal(await readFile(join(root.fsPath, names[0]), 'utf8'), 'new user work\n');
			assert.equal(calls.length, names.length);
		} finally { controller.dispose(); }
	};
}
