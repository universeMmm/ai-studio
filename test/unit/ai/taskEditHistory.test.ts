/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { join } from '../../../src/vs/base/common/path.js';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { DiffHunk } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { TaskEditHistory } from '../../../src/vs/platform/ai/common/taskEditHistory.js';
import { MockDiffStore, MockFileService } from './helpers/testMocks.js';

const project = isWindows ? 'C:\\workspace\\甲 项目' : '/workspace/甲 项目';
const second = isWindows ? 'D:\\workspace\\乙' : '/workspace/乙';
const buffer = (text: string) => VSBuffer.fromString(text);

function hunk(relativePath: string, overrides: Partial<DiffHunk> = {}): DiffHunk {
	const workspaceRoot = overrides.workspaceRoot ?? project;
	return {
		id: 'change', kind: 'edit', status: 'applied', filePath: join(workspaceRoot, relativePath), workspaceRoot, relativePath,
		originalStartLine: 1, originalEndLine: 1, modifiedStartLine: 1, modifiedEndLine: 1,
		originalText: 'only a changed fragment', modifiedText: 'replacement', fileIdentity: 'original-identity', ...overrides,
	};
}

suite('Task edit history', () => {
	test('a reviewed external edit keeps the first disk bytes but never acquires a folder', () => {
		const history = new TaskEditHistory();
		const edit = hunk('shared.ts', { external: true, workspaceRoot: undefined, relativePath: undefined });
		history.record('chat', 'turn', edit, buffer('first text'));
		history.record('chat', 'turn', { ...edit, id: 'second', kind: 'write' }, buffer('updated text'));
		const summary = history.describe('chat', 'turn')!;
		assert.equal(summary.complete, true);
		assert.equal(summary.files.length, 1);
		assert.equal(summary.files[0].external, true);
		assert.equal(summary.files[0].workspaceRoot, '');
		assert.equal(summary.files[0].relativePath, '');
		assert.equal(summary.files[0].hunkId, 'second');
		assert.ok(!JSON.stringify(summary).includes('first text'));
		assert.equal(history.get('chat', 'turn')?.files[0].disk?.toString(), 'first text');
		assert.equal(history.hasFiles('elsewhere', 'turn'), false);
		assert.equal(new TaskEditHistory().hasFiles('chat', 'turn'), false);
	});

	test('external task undo rejects unrelated roots, replaced files, drafts, creation and deletion', () => {
		const edit = hunk('shared.ts', { external: true, workspaceRoot: undefined, relativePath: undefined });
		for (const next of [
			{ ...edit, fileIdentity: 'replacement' }, { ...edit, fileIdentity: undefined }, hunk('shared.ts'),
			{ ...edit, kind: 'create' as const }, { ...edit, kind: 'delete' as const }, { ...edit, workspaceRoot: project },
		]) {
			const history = new TaskEditHistory();
			history.record('chat', 'turn', edit, buffer('first text'));
			history.record('chat', 'turn', next, buffer('later text'));
			assert.equal(history.hasFiles('chat', 'turn'), false);
			assert.equal(history.describe('chat', 'turn')?.complete, false);
		}
		const history = new TaskEditHistory();
		history.record('chat', 'turn', edit, buffer('disk'), { value: 'draft', eol: '\n' });
		assert.equal(history.hasFiles('chat', 'turn'), false);
	});

	test('the store owns the history, and session, request and root boundaries never collide', () => {
		const files = new MockFileService();
		const firstStore = new MockDiffStore(files);
		const secondStore = new MockDiffStore(files);
		const proxy = new Proxy(firstStore, {});
		const history = proxy.taskHistory;
		assert.equal(firstStore.taskHistory, history);
		assert.notEqual(secondStore.taskHistory, history);
		firstStore.dispose();
		secondStore.dispose();
		files.dispose();
		const a = hunk('src/parser.ts');
		const b = hunk('src/parser.ts', { workspaceRoot: second });
		history.record('a:b', 'c', a, buffer('甲'));
		history.record('a:b', 'c', b, buffer('乙'));
		history.record('a', 'b:c', a, buffer('other task'));
		history.record(undefined, 'c', a, buffer('anonymous'));
		history.record('a:b', undefined, a, buffer('no task'));
		const task = history.get('a:b', 'c')!;
		assert.equal(task.complete, true);
		assert.equal(task.totalFiles, 2);
		assert.deepEqual(task.files.map(f => [f.workspaceRoot, f.relativePath, f.disk?.toString()]),
			[[project, 'src/parser.ts', '甲'], [second, 'src/parser.ts', '乙']]);
		assert.equal(history.get('a', 'b:c')?.files[0].disk?.toString(), 'other task');
		assert.equal(history.get(undefined, 'c')?.files[0].disk?.toString(), 'anonymous');
		assert.equal(history.get('a:b', undefined), undefined);
		assert.equal(history.get('a:b', 'other'), undefined);
	});

	test('first committed content survives edit, create, delete, then another edit to the first file', () => {
		const history = new TaskEditHistory();
		history.record('s', 'm', hunk('a.ts', { status: 'rejected' }), buffer('failed proposal'));
		history.record('s', 'm', hunk('a.ts'), buffer('whole first file\r\n'));
		history.record('s', 'm', hunk('b.ts', { kind: 'create' }), undefined);
		history.record('s', 'm', hunk('c.ts', { kind: 'delete', restoreParent: 'parent' }), buffer(''));
		history.record('s', 'm', hunk('a.ts', { kind: 'write', fileIdentity: 'latest', id: 'again' }), buffer('intermediate'), { value: 'new draft', eol: '\n' });
		history.record('s', 'm', hunk('b.ts', { fileIdentity: 'after-edit' }), buffer('new file'));
		const { files, complete, totalFiles } = history.get('s', 'm')!;
		assert.equal(complete, true);
		assert.equal(totalFiles, 3);
		assert.deepEqual(files.map(f => [f.relativePath, f.disk?.toString(), f.editor, f.fileIdentity, f.restoreParent, f.hunkId, f.kind]), [
			['a.ts', 'whole first file\r\n', undefined, 'latest', undefined, 'again', 'write'],
			['b.ts', undefined, undefined, 'after-edit', undefined, 'change', 'edit'],
			['c.ts', '', undefined, undefined, 'parent', 'change', 'delete'],
		]);
	});

	test('captures dirty text separately from exact disk bytes and retains no editor methods or mutable buffers', () => {
		const history = new TaskEditHistory();
		const disk = VSBuffer.fromByteArray([0xef, 0xbb, 0xbf, 0x0d, 0x0a]);
		const dirty = { id: 'model', value: '未保存\r\n', eol: '\r\n', apply() { throw new Error('unreachable'); } };
		const edit = hunk('src/a.ts', { editorModel: dirty.id });
		history.record('s', 'm', edit, disk, dirty);
		dirty.value = 'mutated';
		disk.buffer.fill(0);
		edit.id = 'changed';
		const file = history.get('s', 'm')!.files[0];
		assert.deepEqual(file.editor, { id: 'model', value: '未保存\r\n', eol: '\r\n' });
		assert.equal(file.hunkId, 'change');
		file.disk!.buffer.fill(1);
		history.record('s', 'm', hunk('src/a.ts', { kind: 'delete', restoreParent: 'verified' }), buffer('edited'));
		const after = history.get('s', 'm')!.files[0];
		assert.deepEqual([...after.disk!.buffer], [0xef, 0xbb, 0xbf, 0x0d, 0x0a]);
		assert.equal(after.editor?.value, '未保存\r\n');
		assert.equal(after.restoreParent, 'verified');
		assert.equal(after.fileIdentity, undefined);
	});

	test('unattributed operations can be reviewed without a diff or undo button, scoped by session and turn', () => {
		const history = new TaskEditHistory();
		const notifications: number[] = [];
		const listener = history.onDidChangeUnverified(() => notifications.push(history.listUnverified().length));
		try {
			history.markUnverified('s', undefined, 'missing turn');
			history.markUnverified('s', 'm', '命令影响范围无法核对');
			history.markUnverified('s', 'm', '命令影响范围无法核对');
			history.markUnverified('s', 'm', '无法核对 src/generated.ts');
			history.markUnverified('other', 'm', '外部工具的改动无法核对');
			history.markUnverified(undefined, 'm', '未指定会话');
			history.record('s', 'ordinary', hunk('clean.ts'), buffer('private'));
			const notices = history.listUnverified();
			assert.deepEqual(notices.map(item => [item.sessionId, item.chatMessageId, item.restoredFiles, item.unverified]), [
				['s', 'm', 0, ['命令影响范围无法核对', '无法核对 src/generated.ts']],
				['other', 'm', 0, ['外部工具的改动无法核对']],
				[undefined, 'm', 0, ['未指定会话']],
			]);
			assert.ok(notices.every(item => Number.isFinite(item.createdAt) && !history.hasFiles(item.sessionId, item.chatMessageId)));
			history.clear();
			assert.deepEqual(notifications, [1, 1, 2, 3, 0]);
		} finally { listener.dispose(); }
	});

	test('successful partial undo drops only restored paths and retains counts and unverifiable effects', () => {
		const history = new TaskEditHistory();
		const first = hunk('a.ts');
		history.markUnverified('s', 'm', '命令影响范围无法核对');
		history.record('s', 'm', first, buffer('first'));
		history.record('s', 'm', hunk('b.ts'), buffer('second'));
		history.forgetFile('s', 'm', first.filePath);
		history.forgetFile('s', 'm', first.filePath);
		history.record('s', 'm', first, buffer('user edits after undo'));
		const partial = history.get('s', 'm')!;
		assert.deepEqual(partial.files.map(f => f.relativePath), ['b.ts']);
		assert.equal(partial.restoredFiles, 1);
		assert.equal(partial.totalFiles, 2);
		assert.deepEqual(partial.unverified, ['命令影响范围无法核对']);
		assert.equal(partial.complete, false);
		const [notice] = history.listUnverified();
		assert.equal(notice.restoredFiles, 1);
		assert.deepEqual(notice.unverified, partial.unverified);
		history.forgetFile('s', 'm', join(project, 'b.ts'));
		assert.equal(history.get('s', 'm')?.restoredFiles, 2);
		assert.equal(history.get('s', 'm')?.complete, false);
		history.forget('s', 'm');
		assert.equal(history.get('s', 'm'), undefined);
		assert.equal(history.describe('s', 'm'), undefined);
		assert.equal(history.hasFiles('s', 'm'), false);
		assert.deepEqual(history.listUnverified(), [{ ...notice, restoredFiles: 2 }]);
		const [released] = history.listUnverified();
		(released.unverified as string[]).splice(0);
		assert.deepEqual(history.listUnverified()[0].unverified, partial.unverified);
		history.markUnverified('s', 'm', '补充核实路径');
		assert.equal(history.get('s', 'm'), undefined);
		assert.deepEqual(history.listUnverified(), [{ ...notice, restoredFiles: 2, unverified: [...partial.unverified, '补充核实路径'] }]);
		history.clear();
		assert.deepEqual(history.listUnverified(), []);
	});

	test('a new change after a successful restore reuses the path slot and captures the next disk and draft', () => {
		const history = new TaskEditHistory(15, 1);
		const first = hunk('a.ts');
		history.record('s', 'm', first, buffer('first baseline'));
		history.forgetFile('s', 'm', first.filePath);
		history.record('s', 'm', first, buffer('late duplicate'));
		assert.equal(history.hasFiles('s', 'm'), false);
		const next = { ...first, id: 'new edit', fileIdentity: 'current' };
		history.record('s', 'm', next, buffer('saved'), { value: 'draft', eol: '\n' });
		history.record('s', 'm', { ...next, id: 'third' }, buffer('later'));
		const state = history.get('s', 'm')!;
		assert.equal(state.totalFiles, 1);
		assert.equal(state.restoredFiles, 0);
		assert.equal(state.complete, true);
		assert.equal(state.files[0].hunkId, 'third');
		assert.equal(state.files[0].disk?.toString(), 'saved');
		assert.equal(state.files[0].editor?.value, 'draft');
	});

	test('restored paths can be created or deleted again but a missing new baseline can never be filled in later', () => {
		const history = new TaskEditHistory(64, 3);
		const creation = hunk('a.ts', { kind: 'create' });
		const existing = hunk('b.ts');
		const missing = hunk('c.ts');
		history.record('s', 'm', creation, undefined);
		history.record('s', 'm', existing, buffer('initial'));
		history.record('s', 'm', missing, buffer('initial'));
		for (const file of [creation, existing, missing]) { history.forgetFile('s', 'm', file.filePath); }
		history.record('s', 'm', { ...creation, id: 'recreated', fileIdentity: 'new' }, undefined);
		history.record('s', 'm', { ...existing, id: 'removed', kind: 'delete', restoreParent: 'parent' }, buffer('saved again'));
		history.record('s', 'm', { ...missing, id: 'no baseline' }, undefined);
		history.record('s', 'm', { ...missing, id: 'later' }, buffer('intermediate'));
		const state = history.get('s', 'm')!;
		assert.equal(state.totalFiles, 3);
		assert.equal(state.restoredFiles, 0);
		assert.equal(state.complete, false);
		assert.equal(state.unverified.length, 1);
		assert.deepEqual(state.files.map(file => [file.kind, file.fileIdentity, file.restoreParent, file.disk?.toString()]), [
			['create', 'new', undefined, undefined],
			['delete', undefined, 'parent', 'saved again'],
		]);
	});

	test('unverified review data is bounded separately from snapshots and never contains originals, edits or drafts', () => {
		const history = new TaskEditHistory(64, 1, 1);
		history.record('s', 'a', hunk('src/parser.ts'), buffer('disk before'), { value: 'private draft', id: 'model', eol: '\n' });
		history.record('s', 'a', hunk('extra.ts'), buffer('extra'));
		const [first] = history.listUnverified();
		assert.match(first.unverified[0], /记录上限/);
		assert.deepEqual(Object.keys(first).sort(), ['chatMessageId', 'createdAt', 'restoredFiles', 'sessionId', 'unverified']);
		assert.doesNotMatch(JSON.stringify(first), /disk before|private draft|model|fragment|replacement|parser/);
		history.markUnverified('s', 'b', '另一轮');
		assert.equal(history.get('s', 'a'), undefined);
		assert.deepEqual(history.listUnverified()[0], first);
		history.markUnverified('s', 'c', '最后一轮');
		assert.deepEqual(history.listUnverified().map(item => item.chatMessageId), ['b', 'c']);
		history.forget('s', 'c');
		assert.deepEqual(history.listUnverified().map(item => item.chatMessageId), ['c']);
		history.markUnverified('s', 'c', '后续补充');
		assert.deepEqual(history.listUnverified().map(item => item.unverified), [['最后一轮', '后续补充']]);
	});

	test('a rejected creation reopens only for another verified creation by the same task', () => {
		const history = new TaskEditHistory(8, 1);
		const first = hunk('a.ts', { kind: 'create' });
		history.record('s', 'm', first, undefined);
		history.recordIndividualUndo('s', 'm', { ...first, fileIdentity: 'other' });
		assert.equal(history.hasFiles('s', 'm'), true);
		history.recordIndividualUndo('s', 'm', first);
		history.recordIndividualUndo('s', 'm', first);
		assert.equal(history.hasFiles('s', 'm'), false);
		assert.equal(history.describe('s', 'm')?.restoredFiles, 1);
		const second = { ...first, id: 'second', fileIdentity: 'new' };
		history.record('s', 'm', second, undefined);
		const reopened = history.get('s', 'm')!;
		assert.equal(reopened.restoredFiles, 0);
		assert.equal(reopened.totalFiles, 1);
		assert.equal(reopened.files[0].fileIdentity, 'new');
		assert.equal(reopened.files[0].disk, undefined);
		history.recordIndividualUndo('s', 'm', second);
		history.record('s', 'm', hunk('a.ts'), buffer('another'));
		assert.equal(history.hasFiles('s', 'm'), false);
		assert.equal(history.get('s', 'm')?.complete, false);
	});

	test('only the verified replacement can reopen a deletion, retaining the first disk and draft through both individual undos', () => {
		const history = new TaskEditHistory();
		const deletion = hunk('a.ts', { id: 'deleted', kind: 'delete', restoreParent: 'original parent' });
		const creation = hunk('a.ts', { id: 'created', kind: 'create', fileIdentity: 'new' });
		history.record('s', 'm', hunk('a.ts'), buffer('first disk'), { value: 'draft', eol: '\n' });
		history.record('s', 'm', deletion, buffer('intermediate'));
		history.record('s', 'm', creation, undefined);
		history.record('s', 'm', hunk('a.ts', { id: 'updated', fileIdentity: 'new' }), buffer('new contents'));
		const before = history.get('s', 'm')!;
		history.recordIndividualUndo('s', 'm', { ...creation, id: 'stale' });
		history.recordIndividualUndo('s', 'm', { ...creation, workspaceRoot: second });
		history.recordIndividualUndo('s', 'm', { ...creation, fileIdentity: 'unrelated' });
		assert.deepEqual(history.get('s', 'm'), before);
		history.recordIndividualUndo('s', 'm', creation);
		const absent = history.get('s', 'm')!;
		assert.equal(absent.restoredFiles, 0);
		assert.equal(absent.files[0].kind, 'delete');
		assert.equal(absent.files[0].restoreParent, 'original parent');
		assert.equal(absent.files[0].fileIdentity, undefined);
		assert.equal(history.recordDiskRestore('s', 'm', before.files[0], { identity: 'new' }), false);
		history.recordIndividualUndo('s', 'm', { ...deletion, id: 'stale' }, 'stale');
		assert.deepEqual(history.get('s', 'm'), absent);
		history.recordIndividualUndo('s', 'm', deletion, 'recovered');
		const [file] = history.get('s', 'm')!.files;
		assert.equal(file.fileIdentity, 'recovered');
		assert.equal(file.kind, 'write');
		assert.equal(file.disk?.toString(), 'first disk');
		assert.equal(file.editor?.value, 'draft');
	});

	test('a late individual undo cannot complete a creation while its editor is still pending', () => {
		const history = new TaskEditHistory();
		const creation = hunk('a.ts', { kind: 'create' });
		history.record('s', 'm', creation, undefined);
		const file = history.get('s', 'm')!.files[0];
		assert.equal(history.recordDiskRestore('s', 'm', file, {}), true);
		history.recordIndividualUndo('s', 'm', creation);
		assert.equal(history.editorPending('s', 'm', creation.filePath), true);
		assert.equal(history.describe('s', 'm')!.restoredFiles, 0);
	});

	test('only a matching deletion receipt can rebind the task-created file for removal', () => {
		const history = new TaskEditHistory();
		const deletion = hunk('a.ts', { kind: 'delete', id: 'delete', restoreParent: 'parent' });
		history.record('s', 'm', hunk('a.ts', { kind: 'create' }), undefined);
		history.record('s', 'm', deletion, buffer('new'));
		const prior = history.describe('s', 'm');
		history.recordIndividualUndo('s', 'm', { ...deletion, id: 'wrong' }, 'unrelated');
		history.recordIndividualUndo('s', 'm', { ...deletion, restoreParent: 'wrong' }, 'unrelated');
		history.recordIndividualUndo('s', 'm', deletion);
		assert.deepEqual(history.describe('s', 'm'), prior);
		history.recordIndividualUndo('s', 'm', deletion, 'recreated');
		const [file] = history.describe('s', 'm')!.files;
		assert.equal(file.fileIdentity, 'recreated');
		assert.equal(file.existedBefore, false);
		assert.equal(file.kind, 'create');
		assert.equal(file.restoreParent, undefined);
	});

	test('lightweight confirmation metadata excludes both originals, editor IDs and fragment text', () => {
		const history = new TaskEditHistory();
		assert.equal(history.describe('s', 'm'), undefined);
		assert.equal(history.hasFiles('s', 'm'), false);
		history.markUnverified('s', 'm', '未知命令改动');
		assert.equal(history.hasFiles('s', 'm'), false);
		assert.equal(history.describe('s', 'm')?.complete, false);
		const edit = hunk('a.ts');
		history.record('s', 'm', edit, buffer('disk before'), { id: 'model-id', value: 'private draft', eol: '\n' });
		history.record('s', 'm', hunk('b.ts', { kind: 'create' }), undefined);
		assert.equal(history.hasFiles('s', 'm'), true);
		const preview = history.describe('s', 'm')!;
		assert.deepEqual(preview.files.map(f => [f.relativePath, f.existedBefore, f.dirtyBefore, f.kind]), [
			['a.ts', true, true, 'edit'], ['b.ts', false, false, 'create'],
		]);
		assert.doesNotMatch(JSON.stringify(preview), /disk before|private draft|model-id|changed fragment|replacement/);
		for (const file of preview.files) {
			assert.equal(Object.hasOwn(file, 'disk'), false);
			assert.equal(Object.hasOwn(file, 'editor'), false);
		}
		history.forgetFile('s', 'm', edit.filePath);
		assert.equal(history.describe('s', 'm')?.restoredFiles, 1);
		assert.equal(history.hasFiles('s', 'm'), true);
		history.forgetFile('s', 'm', join(project, 'b.ts'));
		assert.equal(history.hasFiles('s', 'm'), false);
		assert.deepEqual(history.describe('s', 'm'), {
			files: [], restoredFiles: 2, totalFiles: 2, complete: false, unverified: ['未知命令改动'],
		});
	});

	test('a disk receipt belongs to its live hunk and never exposes the version or draft in confirmation metadata', () => {
		const history = new TaskEditHistory();
		const edit = hunk('a.ts');
		history.record('s', 'm', edit, buffer('disk before'), { value: 'private draft', eol: '\n' });
		const first = history.get('s', 'm')!.files[0];
		history.record('s', 'm', { ...edit, id: 'next' }, buffer('intermediate'));
		const receipt = { identity: 'new binding', version: 'restored version' };
		assert.equal(history.recordDiskRestore('s', 'm', first, receipt), false);
		const current = history.get('s', 'm')!.files[0];
		assert.equal(history.recordDiskRestore('s', 'm', current, receipt), true);
		assert.equal(history.recordDiskRestore('s', 'm', current, receipt), false);
		receipt.version = 'mutated';
		assert.equal(history.get('s', 'm')!.files[0].diskRestore?.version, 'restored version');
		assert.equal(history.describe('s', 'm')!.files[0].editorPending, true);
		assert.doesNotMatch(JSON.stringify(history.describe('s', 'm')), /disk before|private draft|new binding|restored version/);
		assert.equal(history.editorPending('s', 'other', edit.filePath), false);
		history.forgetFile('s', 'm', edit.filePath);
		assert.equal(history.editorPending('s', 'm', edit.filePath), false);
	});

	test('the shared byte budget evicts whole older tasks and protects a live first baseline', () => {
		const history = new TaskEditHistory(6);
		history.record('s', 'a', hunk('a.ts'), buffer('123'));
		history.record('s', 'b', hunk('b.ts'), buffer('456'));
		history.record('s', 'a', hunk('c.ts'), buffer('789'));
		assert.equal(history.hasFiles('s', 'b'), false);
		assert.equal(history.describe('s', 'b'), undefined);
		assert.deepEqual(history.get('s', 'a')?.files.map(file => file.disk?.toString()), ['123', '789']);
		history.record('s', 'b', hunk('b.ts'), buffer('new'));
		assert.equal(history.get('s', 'b'), undefined);
		assert.equal(history.describe('s', 'a')?.complete, true);
	});

	test('inconsistent roots, missing originals and unverified deletion parents cannot yield complete undo', () => {
		const history = new TaskEditHistory();
		history.record('s', 'm', hunk('a.ts', { filePath: join(second, 'a.ts') }), buffer('wrong root'));
		history.record('s', 'm', hunk('b.ts'), undefined);
		history.record('s', 'm', hunk('c.ts', { kind: 'delete' }), buffer('deleted'));
		const task = history.get('s', 'm')!;
		assert.equal(task.complete, false);
		assert.equal(task.unverified.length, 3);
		assert.deepEqual(task.files.map(f => f.relativePath), ['c.ts']);
	});

	test('disk and dirty text share a budget and an omitted original cannot be replaced later', () => {
		const history = new TaskEditHistory(5);
		history.record('s', 'm', hunk('first.ts'), buffer('abc'), { value: '甲', eol: '\n' });
		history.record('s', 'm', hunk('second.ts'), buffer('x'));
		history.record('s', 'm', hunk('first.ts', { id: 'final' }), buffer('a large later version'));
		const task = history.get('s', 'm')!;
		assert.equal(task.complete, false);
		assert.equal(task.files.length, 1);
		assert.equal(task.files[0].hunkId, 'final');
		assert.equal(task.files[0].disk?.toString(), 'abc');
		history.forgetFile('s', 'm', join(project, 'first.ts'));
		history.record('s', 'm', hunk('second.ts'), buffer('later'));
		assert.deepEqual(history.get('s', 'm')?.files, []);
		history.record('s', 'm', hunk('third.ts'), buffer('fits'));
		assert.deepEqual(history.get('s', 'm')?.files.map(f => f.relativePath), ['third.ts']);
		assert.equal(history.get('s', 'm')?.complete, false);
	});

	test('entry limits include empty creates, cap unknown effects and never resurrect an evicted baseline', () => {
		const history = new TaskEditHistory(8, 1, 2);
		history.record('s', 'a', hunk('a.ts', { kind: 'create' }), undefined);
		history.record('s', 'a', hunk('b.ts', { kind: 'create' }), undefined);
		assert.equal(history.get('s', 'a')?.complete, false);
		assert.equal(history.get('s', 'a')?.files.length, 1);
		for (let i = 0; i < 100; i++) { history.markUnverified('s', 'a', i + 'x'.repeat(1000)); }
		assert.ok(history.get('s', 'a')!.unverified.length < 100);
		assert.ok(history.get('s', 'a')!.unverified.every(reason => reason.length <= 512));
		history.record('s', 'b', hunk('b.ts'), buffer('first'));
		history.record('s', 'c', hunk('c.ts'), buffer('new'));
		assert.equal(history.get('s', 'a'), undefined);
		history.record('s', 'a', hunk('a.ts'), buffer('later'));
		assert.equal(history.get('s', 'a'), undefined);
		history.record('s', 'c', hunk('c.ts'), buffer('later'));
		assert.equal(history.get('s', 'c')?.files[0].disk?.toString(), 'new');
		history.clear();
		assert.equal(history.get('s', 'c'), undefined);
	});

	test('the persisted diff archive never acquires dirty editor contents from the history', async () => {
		const files = new MockFileService();
		const store = new MockDiffStore(files);
		try {
			await store.initialize(project);
			const edit = hunk('a.ts', { editorModel: 'model' });
			store.addGroup({ id: 'group', sessionId: 's', chatMessageId: 'm', hunks: [edit], createdAt: 1 });
			store.taskHistory.record('s', 'm', edit, buffer('disk before'), { value: 'private draft', eol: '\n' });
			await store.whenSaved();
			const archive = (await files.readFile(URI.file(join(project, '.ai-studio', 'diffs.json')))).value.toString();
			assert.doesNotMatch(archive, /private draft|disk before/);
			assert.equal(store.taskHistory.get('s', 'm')!.files[0].editor?.value, 'private draft');
		} finally { store.dispose(); files.dispose(); }
	});

	test('switching workspaces clears active and released notices, while saved diffs keep only their origin labels', async () => {
		const files = new MockFileService();
		const store = new MockDiffStore(files);
		try {
			await store.initialize(project);
			store.taskHistory.markUnverified('s', 'm', '未核实的命令影响');
			store.taskHistory.markUnverified('s', 'other', '未核实的工具影响');
			store.taskHistory.forget('s', 'other');
			const command = hunk('generated.ts', { origin: 'command' });
			const delegate = hunk('helper.ts', { id: 'second', origin: 'delegate' });
			store.addGroup({ id: 'group', sessionId: 's', chatMessageId: 'm', hunks: [command, delegate], createdAt: 1 });
			await store.whenSaved();
			const archive = (await files.readFile(URI.file(join(project, '.ai-studio', 'diffs.json')))).value.toString();
			assert.doesNotMatch(archive, /未核实/);
			assert.equal(store.taskHistory.listUnverified().length, 2);
			await store.initialize(second);
			assert.deepEqual(store.taskHistory.listUnverified(), []);
			assert.equal(store.groups.length, 0);
			await store.initialize(project);
			assert.deepEqual(store.taskHistory.listUnverified(), []);
			assert.deepEqual(store.groups.flatMap(group => group.hunks.map(change => change.origin)), ['command', 'delegate']);
			assert.equal(store.taskHistory.hasFiles('s', 'm'), false);
		} finally { store.dispose(); files.dispose(); }
	});
});
