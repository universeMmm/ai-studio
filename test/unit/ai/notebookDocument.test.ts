/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import type { NotebookCellChange } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { maxNotebookBytes, NotebookDocument, notebookSource } from '../../../src/vs/platform/ai/common/notebookDocument.js';

const markdown = (source: string) => '{"id":"intro","cell_type":"markdown","metadata":{"tags":["保持"]},"source" : ' + source
	+ ',"attachments":{"plot.png":{"image/png":"YWJjZA=="}}}';
const code = (source: string) => '{"execution_count":17, "outputs":[{"output_type":"stream","name":"stdout","text":["旧值\\n"]}],'
	+ '"metadata":{"custom":1.5000,"nested":{"source":"unchanged"}},"cell_type":"code","source":' + source + ',"id":"run_1"}';
const raw = '{"cell_type":"raw","source":"\\u7ec8","metadata":{}}';
const oldCode = code('"print(\\"😀\\")"');
const oldText = markdown('[ "抬头\\r\\n", "正文" ]');
const indent = '\r\n\t\t';
const notebook = (...cells: string[]) => '\uFEFF{\r\n\t"metadata" : {"title":"项目 🧪","custom":1.0e3},\r\n\t"cells": ['
	+ indent + cells.join(',' + indent) + '\r\n\t],\r\n\t"nbformat_minor" : 5, "nbformat": 4\r\n}\r\n';
const compact = (cells: string, minor = 5) => '{"nbformat":4,"nbformat_minor":' + minor + ',"metadata":{},"cells":[' + cells + ']}';

function parse(value: string): NotebookDocument {
	return new NotebookDocument(VSBuffer.fromString(value));
}

function change(operation: NotebookCellChange['operation'], index: number, id?: string, kind: NotebookCellChange['cellKind'] = 'markdown'): NotebookCellChange {
	return { operation, index, cellKind: kind, cellId: id ?? 'window-only-id', persistentId: id, version: 5, language: kind === 'code' ? 'python' : 'markdown' };
}

function patch(original: string, edit: NotebookCellChange, value: string, expected: string): NotebookDocument {
	const bytes = VSBuffer.fromString(original);
	const result = new NotebookDocument(bytes).patch(edit, value);
	assert.ok(result.equals(VSBuffer.fromString(expected)), 'the byte sequence must match the exact splice');
	assert.ok(bytes.equals(VSBuffer.fromString(original)), 'never mutate the input buffer');
	return new NotebookDocument(result);
}

suite('Notebook document splices', () => {
	test('preserves UTF-8 BOM, CRLF, astral offsets, output, attachment, metadata and unknown JSON spelling', () => {
		const initial = notebook(oldCode, oldText, raw);
		const source = '# 说明 🛰️\n\n正文 "甲"\n';
		const updated = markdown('["# 说明 🛰️\\n","\\n","正文 \\"甲\\"\\n"]');
		const result = patch(initial, change('update', 1, 'intro'), source, notebook(oldCode, updated, raw));
		assert.equal(result.cells[1].source, source);
		assert.equal(result.cells[1].id, 'intro');
		assert.equal(result.cells[2].kind, 'raw');
		assert.equal(result.cells[2].source, '终');
	});

	test('updates a string source in place while keeping its own output and original execution count', () => {
		const next = 'x = "🙂"\nprint(x)\n';
		const result = patch(notebook(oldText, oldCode), change('update', 1, 'run_1', 'code'), next, notebook(oldText, code(JSON.stringify(next))));
		assert.equal(result.cells[1].source, next);
		assert.equal(result.cells[0].source, '抬头\n正文');
	});

	test('normalizes source lines like the bundled ipynb reader and preserves whitespace-only and empty updates', () => {
		const split = markdown('["one", "two\\n", "", "  three  "]');
		assert.equal(parse(compact(split)).cells[0].source, 'one\ntwo\n\n  three  ');
		assert.equal(notebookSource('one\r\ntwo\rthree\n'), 'one\ntwo\nthree\n');
		const spaces = markdown('["  \\n","\\t  "]');
		const target = change('update', 0, 'intro');
		patch(compact(split), target, '  \n\t  ', compact(spaces));
		patch(compact(spaces), target, '', compact(markdown('[]')));
		patch(compact(oldCode), change('update', 0, 'run_1', 'code'), '', compact(code('""')));
	});

	test('inserts before the first cell, between cells and after the last cell without reformatting neighbours', () => {
		const inserted = '{"cell_type":"markdown","id":"new-id","metadata":{},"source":["一\\n","二"]}';
		for (const index of [0, 1, 2]) {
			const cells = [oldText, oldCode];
			cells.splice(index, 0, inserted);
			const edit = change('insert', index, 'new-id');
			const result = patch(notebook(oldText, oldCode), edit, '一\n二', notebook(...cells));
			assert.equal(result.cells[index].source, '一\n二');
			patch(compact(oldText + ',' + oldCode), edit, '一\n二', compact(cells.join(',')));
		}
	});

	test('creates an empty code cell with no output or execution count in a previously empty document', () => {
		const created = '{"cell_type":"code","id":"new_code","metadata":{"vscode":{"languageId":"python"}},"execution_count":null,"outputs":[],"source":[]}';
		const result = patch(compact(''), change('insert', 0, 'new_code', 'code'), '', compact(created));
		assert.equal(result.cells[0].source, '');
		assert.equal(result.cells[0].kind, 'code');
	});

	test('old nbformat documents never acquire a window-only identity or require changing format', () => {
		const inserted = '{"cell_type":"markdown","metadata":{},"source":[]}';
		const result = patch(compact('', 4), change('insert', 0), '', compact(inserted, 4));
		assert.equal(result.supportsIds, false);
		assert.equal(result.cells[0].id, undefined);
		patch(compact(inserted, 4), change('delete', 0), '', compact('', 4));
	});

	test('removes exactly the selected first, interior, final or only cell and one separator when applicable', () => {
		patch(notebook(oldText, oldCode, raw), change('delete', 0, 'intro'), '', notebook(oldCode, raw));
		patch(notebook(oldCode, oldText, raw), change('delete', 1, 'intro'), '', notebook(oldCode, raw));
		patch(notebook(raw, oldText, oldCode), change('delete', 2, 'run_1', 'code'), '', notebook(raw, oldText));
		patch(notebook(oldText), change('delete', 0, 'intro'), '', notebook());
	});

	test('rejects mismatched type, stale id, raw cell, duplicate insert id, missing required id and impossible ordinals', () => {
		const doc = parse(notebook(oldText, oldCode, raw));
		for (const target of [
			change('update', 1, 'run_1'), change('delete', 0, 'previous'), change('delete', 0), change('update', 2, undefined, 'code'),
			change('insert', 0, 'intro'), change('insert', 3), change('delete', 3), change('insert', 4, 'new'),
			change('update', -1), change('delete', 0.25), change('insert', NaN, 'new'),
		]) { assert.throws(() => doc.patch(target, ''), ExpectedError); }
	});

	test('does not interpret an unknown operation as a deletion or insert a raw cell', () => {
		const doc = parse(notebook(oldText));
		const unknown = { ...change('delete', 0, 'intro'), operation: 'move' } as unknown as NotebookCellChange;
		const unsupported = { ...change('insert', 0, 'new'), cellKind: 'raw' } as unknown as NotebookCellChange;
		assert.throws(() => doc.patch(unknown, ''), ExpectedError);
		assert.throws(() => doc.patch(unsupported, ''), ExpectedError);
	});

	test('rejects duplicate or invalid persisted identities including non-scalar JSON values', () => {
		assert.throws(() => parse(compact(oldText + ',' + oldText)), ExpectedError);
		for (const id of ['', 'bad id', 'a'.repeat(65), null, false, 7, [], {}]) {
			const text = compact(oldText.replace('"intro"', JSON.stringify(id)));
			assert.throws(() => parse(text), ExpectedError, JSON.stringify(id));
		}
	});

	test('never inserts an identity that the next read would reject', () => {
		const doc = parse(compact(''));
		for (const id of ['bad id', 'a'.repeat(65)]) {
			assert.throws(() => doc.patch(change('insert', 0, id), 'ok'), ExpectedError);
		}
	});

	test('rejects duplicate root and cell fields, invalid cell sources and malformed or non-UTF-8 documents', () => {
		for (const value of [
			'', 'null', '[]', '{}', 'not JSON', compact('{},'), compact('/* comment */'), compact('null'),
			compact('').replace('"cells":[]', '"cells":[],"ce\\u006cls":[]'),
			compact(oldText.replace('"id":', '"id":"other","id":')),
			compact(oldText.replace('"source"', '"source":"other","source"')),
			compact('').replace('"nbformat":4', '"nbformat":3'), compact('', -1), compact('', 5.5),
			compact('{"cell_type":"markdown"}'), compact('{"cell_type":"unknown","source":[]}'),
			compact(markdown('null')), compact(markdown('[1]')), compact(markdown('[{"content":"raw"}]')),
		]) { assert.throws(() => parse(value), ExpectedError, value); }
		const [prefix, suffix] = compact(markdown('"marker"')).split('marker');
		const invalid = VSBuffer.concat([VSBuffer.fromString(prefix), VSBuffer.wrap(new Uint8Array([0xc0, 0xaf])), VSBuffer.fromString(suffix)]);
		assert.throws(() => new NotebookDocument(invalid), ExpectedError);
	});

	test('enforces the byte limit before and after mutation, including multibyte expansion', () => {
		const base = compact(code('"x"'));
		const exact = base + ' '.repeat(maxNotebookBytes - VSBuffer.fromString(base).byteLength);
		const doc = parse(exact);
		assert.throws(() => parse(exact + ' '), ExpectedError);
		assert.throws(() => doc.patch(change('update', 0, 'run_1', 'code'), '中'), ExpectedError);
	});

	test('enforces the cell count both on load and on insertion', () => {
		const contents = Array(10000).fill(raw).join(',');
		const doc = parse(compact(contents));
		assert.throws(() => doc.patch(change('insert', 0, 'new'), 'x'), ExpectedError);
		assert.throws(() => parse(compact(contents + ',' + raw)), ExpectedError);
	});
});
