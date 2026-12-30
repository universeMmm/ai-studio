/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { resolve } from '../../../../../base/common/path.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastDeepPartial, upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import type { IStudioFileEdits } from '../../../../../platform/ai/browser/studioFileEdits.js';
import { TaskEditHistory } from '../../../../../platform/ai/common/taskEditHistory.js';
import { IFileContent, IFileService, IFileStatWithMetadata } from '../../../../../platform/files/common/files.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { DiffApplyController } from '../../browser/diffApplyController.js';
import { IDiffStore } from '../../browser/diffStore.js';
import type { DiffGroup, DiffHunk } from '../../common/diffTypes.js';

suite('DiffApplyController', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('ordinary text undo cannot follow an alias to a notebook', async () => {
		const root = URI.file(resolve('workspace'));
		const alias = URI.joinPath(root, 'alias.txt');
		const hunk: DiffHunk = {
			id: 'edit', filePath: alias.fsPath, kind: 'edit', status: 'applied',
			originalStartLine: 1, originalEndLine: 1, modifiedStartLine: 1, modifiedEndLine: 1,
			originalText: 'before', modifiedText: 'after',
		};
		const store = upcastPartial<IDiffStore>({
			groups: [{ id: 'group', chatMessageId: '', createdAt: 1, hunks: [hunk] }],
			taskHistory: new TaskEditHistory(),
		});
		const files = upcastPartial<IFileService>({
			async realpath(resource) { return resource.fsPath === alias.fsPath ? URI.joinPath(root, 'actual.ipynb') : resource; },
			async readFile() { return assert.fail('must not read the aliased file as ordinary text'); },
		});
		const workspace = upcastDeepPartial<IWorkspaceContextService>({ getWorkspace: () => ({ folders: [{ uri: root }] }) });
		const controller = new DiffApplyController(store, upcastPartial<ITextFileService>({}), files, workspace, upcastPartial<IStudioFileEdits>({}));
		try {
			await assert.rejects(controller.rejectHunk('group', 'edit'), /文件已发生变化/);
			assert.strictEqual(hunk.status, 'applied');
		} finally { controller.dispose(); }
	});

	test('rejectHunk reverts the hunk at its modified line range when text repeats', async () => {
		const filePath = resolve('workspace', 'file.txt');
		const hunk: DiffHunk = {
			id: 'hunk_1',
			filePath,
			originalStartLine: 3,
			originalEndLine: 3,
			modifiedStartLine: 3,
			modifiedEndLine: 3,
			originalText: 'original\n',
			modifiedText: 'modified\n',
			status: 'applied',
		};
		const groups: DiffGroup[] = [{
			id: 'group_1',
			chatMessageId: '',
			createdAt: 1,
			hunks: [hunk],
		}];
		let written = '';
		const fileService = upcastPartial<IFileService>({
			async realpath(resource: URI) { return resource; },
			async readFile(_resource: URI) {
				return upcastPartial<IFileContent>({ value: VSBuffer.fromString('modified\nkeep\nmodified\nend\n') });
			},
			async writeFile(_resource: URI, content: VSBuffer) {
				written = content.toString();
				return upcastPartial<IFileStatWithMetadata>({});
			},
		});
		const diffStore = upcastPartial<IDiffStore>({
			groups,
			taskHistory: new TaskEditHistory(),
			rejectHunk(_groupId: string, _hunkId: string) {
				hunk.status = 'rejected';
			},
		});
		const textFiles = upcastPartial<ITextFileService>({ isDirty: () => false });
		const workspace = upcastDeepPartial<IWorkspaceContextService>({ getWorkspace: () => ({ folders: [{ uri: URI.joinPath(URI.file(filePath), '..') }] }) });
		const controller = new DiffApplyController(diffStore, textFiles, fileService, workspace, upcastPartial<IStudioFileEdits>({ useNative: false, dirtyDocument: async () => undefined }));

		await controller.rejectHunk('group_1', 'hunk_1');

		assert.strictEqual(written, 'modified\nkeep\noriginal\nend\n');
		controller.dispose();
	});
});
