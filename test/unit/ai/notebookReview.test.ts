/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastDeepPartial, upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { DiffGroup, DiffHunk, NotebookCellChange } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { DiffApplyController } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/diffApplyController.js';
import { MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

const root = URI.file('/workspace');
const file = URI.joinPath(root, '实验.IPYNB');
const archive = URI.joinPath(root, '.ai-studio', 'diffs.json');
const code: NotebookCellChange = {
	operation: 'update', index: 0, version: 0, cellId: 'sum-1', persistentId: 'sum-1', cellKind: 'code', language: 'python',
};
const edit: DiffHunk = {
	id: 'cell', kind: 'edit', status: 'applied', origin: 'tool', notebook: code,
	filePath: file.fsPath, workspaceRoot: root.fsPath, relativePath: '实验.IPYNB',
	originalText: 'a = 1', modifiedText: 'a = 2', originalStartLine: 1, originalEndLine: 1, modifiedStartLine: 1, modifiedEndLine: 1,
};

function group(id: string, ...hunks: DiffHunk[]): DiffGroup {
	return { id, sessionId: 'chat', chatMessageId: 'turn', createdAt: 1, hunks };
}

suite('Notebook review history', () => {
	let files: MockFileService;
	let store: MockDiffStore;

	setup(() => {
		files = new MockFileService();
		store = new MockDiffStore(files);
	});
	teardown(async () => { await store.whenSaved(); store.dispose(); files.dispose(); });

	test('round-trips cell edits and empty insertions or deletions without restoring draft contents or undo authority', async () => {
		const cells = [
			{ ...edit, originalText: 'a = 1\r\nb = 2', originalEndLine: 2 },
			{ ...edit, id: 'empty', originalText: '', modifiedText: '', notebook: {
				operation: 'insert', cellKind: 'markdown', language: 'markdown', cellId: 'local', index: 1, version: 2,
			} },
			{ ...edit, id: 'removed', modifiedText: '', status: 'accepted', notebook: { ...code, operation: 'delete' } },
		] satisfies DiffHunk[];
		await store.initialize(root.fsPath);
		store.addGroup(group('edits', ...cells, { ...edit, editorModel: 'draft', modifiedText: 'private source' }));
		await store.whenSaved();
		assert.doesNotMatch((await files.readFile(archive)).value.toString(), /private source/);
		await store.initialize('');
		await store.initialize(root.fsPath);
		assert.deepEqual(store.groups, [group('edits', ...cells)]);
		assert.equal(store.taskHistory.get('chat', 'turn'), undefined);
	});

	test('drops malformed records as whole groups and preserves valid file and notebook previews', async () => {
		const ordinary = { ...edit, id: 'text', notebook: undefined, filePath: URI.joinPath(root, 'app.ts').fsPath, relativePath: 'app.ts' };
		const malformed = [
			null, false, [], 'cell', {}, { ...code, operation: 'replace' }, { ...code, operation: 'insert' }, { ...code, operation: 'delete' },
			{ ...code, cellKind: 'raw' }, { ...code, language: 3 }, { ...code, language: 'x\ny' }, { ...code, language: '' },
			{ ...code, cellKind: 'markdown' }, { ...code, cellId: '' }, { ...code, cellId: 'x'.repeat(65), persistentId: undefined },
			{ ...code, cellId: ['cell'] }, { ...code, persistentId: 'wrong' }, { ...code, persistentId: null },
			{ ...code, index: -1 }, { ...code, index: 2.1 }, { ...code, index: 10000 }, { ...code, index: Number.MAX_SAFE_INTEGER + 1 },
			{ ...code, version: '1' }, { ...code, version: -1 }, { ...code, version: 0.1 }, { ...code, outputs: ['private'] },
		];
		const bad = [
			...malformed.map(notebook => ({ ...edit, notebook })), { ...ordinary, notebook: code }, { ...edit, kind: 'write' },
			{ ...edit, kind: 'create' }, { ...edit, kind: 'delete' }, { ...edit, restoreParent: 'parent' },
			{ ...edit, external: true }, { ...edit, editorModel: 'draft' }, { ...edit, modifiedStartLine: 2 }, { ...edit, originalEndLine: 8 },
			{ ...edit, modifiedText: edit.originalText }, { ...edit, modifiedText: 'x'.repeat(64001) }, { ...edit, relativePath: 'app.ts' },
			{ ...edit, modifiedText: '\u0000' }, { ...edit, modifiedText: '\ud800' }, { ...edit, fileIdentity: ['invalid'] },
			{ ...edit, filePath: file.fsPath + '/.', notebook: undefined, relativePath: undefined },
		];
		const good = [group('ordinary', ordinary), group('notebook', edit)];
		const groups = bad.map((hunk, index) => ({ ...group('bad' + index), hunks: [ordinary, hunk] }));
		files.setFile(archive.fsPath, JSON.stringify({ groups: [good[0], ...groups, good[1]] }));
		await store.initialize(root.fsPath);
		assert.deepEqual(store.groups.map(g => g.id), ['ordinary', 'notebook']);
		store.acceptHunk('ordinary', 'text');
		await store.whenSaved();
		assert.doesNotMatch((await files.readFile(archive)).value.toString(), /private|draft|"bad/);
	});

	test('an ambiguous preview or undo key never selects the first of two changes', async () => {
		const other = { ...edit, modifiedText: 'a = 3' };
		const groups = [
			group('same-group', edit), group('same-group', other), group('same-hunk', edit, other),
			group('distinct', edit, { ...other, id: 'other' }),
		];
		files.setFile(archive.fsPath, JSON.stringify({ groups }));
		await store.initialize(root.fsPath);
		assert.deepEqual(store.groups.map(g => g.id), ['distinct']);
	});

	test('an absent cell marker cannot route a restored notebook to file deletion or text undo', async () => {
		const document = '{"nbformat":4,"cells":[]}';
		files.setFile(file.fsPath, document);
		const groups = ['create', 'edit', 'write', 'delete'].map(kind => ({
			...group(kind), hunks: [{ ...edit, kind, notebook: undefined, originalText: '', modifiedText: document }],
		}));
		files.setFile(archive.fsPath, JSON.stringify({ groups }));
		await store.initialize(root.fsPath);
		const review = new DiffApplyController(store,
			upcastPartial<ConstructorParameters<typeof DiffApplyController>[1]>({ isDirty: () => false }), files,
			upcastDeepPartial<ConstructorParameters<typeof DiffApplyController>[3]>({ getWorkspace: () => ({ folders: [{ uri: root }] }) }), testFileEdits);
		try {
			for (const { id } of groups) { await review.rejectAll(id); }
			assert.equal((await files.readFile(file)).value.toString(), document);
			assert.equal(store.groups.length, 0);
		} finally { review.dispose(); }
	});

	test('a conflicting file operation retires a previous cell snapshot instead of changing the undo method', () => {
		const history = store.taskHistory;
		const conflicts: DiffHunk[] = [
			{ ...edit, notebook: undefined }, { ...edit, kind: 'create' }, { ...edit, kind: 'delete', restoreParent: 'parent' },
			{ ...edit, notebook: { ...code, persistentId: 'other' } }, { ...edit, editorModel: 'draft' },
		];
		for (const [i, invalid] of conflicts.entries()) {
			const message = String(i);
			const disk = VSBuffer.fromString('original bytes');
			history.record('chat', message, edit, disk);
			assert.equal(history.describe('chat', message)?.files[0].notebook, true);
			history.record('chat', message, invalid, disk);
			assert.equal(history.get('chat', message)?.complete, false);
			assert.equal(history.hasFiles('chat', message), false);
		}
	});
});
