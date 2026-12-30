/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { DiffHunk } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { summarizeFileChanges } from '../../../src/vs/platform/ai/common/fileChangeSummary.js';
import { appliedFileHunk, proposeFileText } from '../../../src/vs/platform/ai/common/fileProposal.js';

const path = '/project/main.ts';
const write = (before: string, after: string, file = path) => appliedFileHunk(file, before, after, { kind: 'write', content: after }, false);
const create = (text: string, file = path) => appliedFileHunk(file, '', text, { kind: 'write', content: text }, true);
const remove = (text: string, file = path): DiffHunk => ({ ...write(text, '', file), kind: 'delete' });
function edit(before: string, oldText: string, replacement: string, all = false) {
	const operation = { kind: 'edit', oldText, replacement, all } as const;
	const after = proposeFileText(before, operation);
	assert.notEqual(after, undefined);
	return appliedFileHunk(path, before, after!, operation, false);
}
const modified = (added: number, removed: number) => [{ filePath: path, kind: 'modified', added, removed }];
const unknown = [{ filePath: path, kind: 'modified' }];

suite('Net line changes for applied files in one task', () => {
	test('notebook line changes follow cell identities across positions and omit inconsistent totals', () => {
		const cell = (cellId: string, operation: 'insert' | 'update' | 'delete', index: number, before: string, after: string): DiffHunk => ({
			...write(before, after), kind: 'edit', notebook: { cellId, operation, index, cellKind: 'code', language: 'python', version: 1 }
		});
		const inserted = cell('new', 'insert', 0, '', 'x = 1\n');
		const update = cell('old', 'update', 1, 'a\nb\n', 'a\nc\n');
		const more = cell('old', 'update', 0, 'a\nc\n', 'z\nc\n');
		assert.deepEqual(summarizeFileChanges([update, inserted, more]), modified(3, 2));
		assert.deepEqual(summarizeFileChanges([inserted, cell('new', 'delete', 0, 'x = 1\n', '')]), modified(0, 0));
		assert.deepEqual(summarizeFileChanges([inserted, cell('old', 'delete', 1, 'x = 1\n', '')]), modified(1, 1));
		assert.deepEqual(summarizeFileChanges([more, update]), unknown);
		assert.deepEqual(summarizeFileChanges([update, write('a', 'b')]), unknown);
	});

	test('counts actual lines, trailing blank lines, CRLF and empty files without a phantom final line', () => {
		for (const [text, count] of [['', 0], ['a', 1], ['a\n', 1], ['\n', 1], ['a\n\n', 2], ['a\r\nb\r\n', 2], ['a\rb\r', 2]] as const) {
			assert.deepEqual(summarizeFileChanges([create(text)]), [{ filePath: path, kind: 'created', added: count, removed: 0 }]);
			assert.deepEqual(summarizeFileChanges([remove(text)]), [{ filePath: path, kind: 'deleted', added: 0, removed: count }]);
		}
		assert.deepEqual(summarizeFileChanges([write('a\r\nb', 'a\nb\n')]), modified(0, 0));
		assert.deepEqual(summarizeFileChanges([write('a\n', 'a\n\n')]), modified(1, 0));
	});

	test('retains unchanged lines inside a rewrite and counts minimal changes with repeated lines', () => {
		assert.deepEqual(summarizeFileChanges([write('one\nkeep\nagain\nend\n', 'new\nkeep\nagain\nend\nextra\n')]), modified(2, 1));
		assert.deepEqual(summarizeFileChanges([write('a\nb\na\nc', 'a\na\nb\nc')]), modified(1, 1));
		assert.deepEqual(summarizeFileChanges([edit('abc\nabc\ndef\n', 'abc', 'x', true)]), modified(2, 2));
	});

	test('only considers applied changes, preserves file order and keeps editor-only modifications', () => {
		const editor = { ...edit('let x = 1;', '1', '2'), editorModel: 'editor-1' };
		const hunks = [
			{ ...create('accepted', '/accepted'), status: 'accepted' as const },
			editor, create('one\n', '/new'), { ...remove('temporary'), status: 'rejected' as const },
			remove('removed\n', '/old'), { ...edit('let x = 2;', '2', '3'), editorModel: 'editor-1' },
			write('one\n', 'one\ntwo\n', '/new'),
		];
		const copy = structuredClone(hunks);
		assert.deepEqual(summarizeFileChanges(hunks), [
			...modified(1, 1),
			{ filePath: '/new', kind: 'created', added: 2, removed: 0 },
			{ filePath: '/old', kind: 'deleted', added: 0, removed: 1 },
		]);
		assert.deepEqual(hunks, copy);
	});

	test('uses the first and final contents across rewrites, reversions, removal and recreation', () => {
		assert.deepEqual(summarizeFileChanges([write('one', 'a\nb\nc'), write('a\nb\nc', 'two')]), modified(1, 1));
		assert.deepEqual(summarizeFileChanges([write('one', 'a\nb\nc'), write('a\nb\nc', 'one')]), modified(0, 0));
		assert.deepEqual(summarizeFileChanges([write('one', 'a\nb\nc'), remove('a\nb\nc')]), [{ filePath: path, kind: 'deleted', added: 0, removed: 1 }]);
		assert.deepEqual(summarizeFileChanges([create('temporary'), remove('temporary')]), []);
		assert.deepEqual(summarizeFileChanges([remove('old\nkeep'), create('replacement\nkeep\nlast')]), modified(2, 1));
		assert.deepEqual(summarizeFileChanges([create('a'), remove('a'), create('b\n')]), [{ filePath: path, kind: 'created', added: 1, removed: 0 }]);
	});

	test('reconstructs local edits in both directions around a full snapshot', () => {
		const first = edit('header\nconst x = 1;\nfooter', '1', '100');
		const middle = write('header\nconst x = 100;\nfooter', 'header\nconst x = 2;\nfooter');
		const last = edit(middle.modifiedText, '2', '1');
		assert.deepEqual(summarizeFileChanges([first, middle]), modified(1, 1));
		assert.deepEqual(summarizeFileChanges([first, middle, last]), modified(0, 0));
		assert.deepEqual(summarizeFileChanges([first, remove(middle.originalText)]), [{ filePath: path, kind: 'deleted', added: 0, removed: 3 }]);
		assert.deepEqual(summarizeFileChanges([create('a\nb\n'), edit('a\nb\n', 'b\n', '')]), [{ filePath: path, kind: 'created', added: 1, removed: 0 }]);
	});

	test('uses complete lines around adjacent edits with truncated anchors and shifting line numbers', () => {
		const prefix = 'preamble\n'.repeat(14), suffix = 'footer\n'.repeat(18);
		const first = edit(prefix + 'cat\ndog\n' + suffix, 'cat', 'kitten\nlion');
		const second = edit(prefix + 'kitten\nlion\ndog\n' + suffix, 'lion\ndog', 'tiger');
		assert.equal(first.beforeAnchor?.length, 64);
		assert.equal(first.afterAnchor?.length, 64);
		assert.deepEqual(summarizeFileChanges([first, second]), modified(2, 2));
		assert.deepEqual(summarizeFileChanges([edit('x'.repeat(160) + 'cat', 'cat', 'dog')]), modified(1, 1));
	});

	test('counts changes in the surrounding line when a substring contains a newline', () => {
		assert.deepEqual(summarizeFileChanges([edit('a\nb\nc\n', '\n', ' ')]), modified(1, 2));
		assert.deepEqual(summarizeFileChanges([edit('ab\nc', 'b', '\nb')]), modified(2, 1));
		assert.deepEqual(summarizeFileChanges([edit('a\nb', 'b', '')]), modified(0, 1));
		assert.deepEqual(summarizeFileChanges([edit('a\nb\n', 'b', '')]), modified(1, 1));
	});

	test('omits both numbers on conflicting snapshots, foreign context, unsupported or ambiguous ranges', () => {
		const original = edit('head\nvalue\ntail', 'value', 'modified');
		const final = edit('head\nmodified\ntail', 'modified', 'last');
		for (const group of [
			[write('a', 'b'), write('outside change', 'c')],
			[original, { ...final, beforeAnchor: 'other' }],
			[original, { ...final, afterAnchor: 'other' }],
			[original, { ...final, modifiedStartColumn: 2 }],
			[original, { ...final, editorModel: 'unrelated' }],
			[{ ...write('a', 'b'), fileIdentity: 'one' }, { ...write('b', 'c'), fileIdentity: 'two' }],
			[{ ...original, kind: undefined }],
			[edit('x'.repeat(160) + 'cat', 'cat', 'dog\n')],
			[edit('one\n' + 'middle\n'.repeat(80) + 'two', 'one', 'A'), edit('A\n' + 'middle\n'.repeat(80) + 'two', 'two', 'B')],
		]) { assert.deepEqual(summarizeFileChanges(group), unknown); }
	});

	test('falls back to a file-only row on size, hunk or diff budget exhaustion', () => {
		assert.deepEqual(summarizeFileChanges([write('a', 'x'.repeat(512 * 1024 + 1))]), unknown);
		assert.deepEqual(summarizeFileChanges([write('a', 'a\n'.repeat(20_001))]), unknown);
		assert.deepEqual(summarizeFileChanges(Array.from({ length: 129 }, (_, index) => write(String(index), String(index + 1)))), unknown);
		assert.deepEqual(summarizeFileChanges([write('old\n'.repeat(1200), 'new\n'.repeat(1200))]), unknown);
	});
});
