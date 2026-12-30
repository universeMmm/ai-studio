/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { InputRecorder, type InputRecord, type InputSource, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { compareRetryInputs } from '../../../src/vs/platform/ai/common/retryComparison.js';
import { toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';

const root = URI.file('/private/project-a');
const file = URI.joinPath(root, 'note.ts');
const origin = { root: hash(root.toString()), resource: hash(file.toString()) };
const whole: InputSource = {
	kind: 'file', treatment: 'truncated', variable: 0, ...origin, identity: hash(toFileVariableEntry(file).id),
	disk: hash([file.toString(), 'etag-1']), bytes: 24 * 1024,
};
function selection(line: number, column = 1): InputSource {
	const entry = toFileVariableEntry(file, new Range(line, column, line, column + 6));
	return { kind: 'selection', treatment: 'included', variable: 0, ...origin, identity: hash(entry.id), model: 45, version: 9, line, endLine: line, bytes: 6 };
}
function record(...sources: InputSource[]): InputRecord {
	return { v: 1, session: 91, request: 92, sources, attempts: [], limited: false };
}

suite('Redacted retry input comparison', () => {
	test('links a whole disk file to a selected range in a live editor through the recorded root and resource', () => {
		const first = new InputRecorder('local', 'first');
		const second = new InputRecorder('local', 'second');
		first.source(whole);
		second.source(selection(3001));
		const before = readInputRecord(JSON.parse(JSON.stringify(first.data)), 'local', 'first');
		const after = readInputRecord(JSON.parse(JSON.stringify(second.data)), 'local', 'second');
		assert.ok(before && after);
		assert.deepEqual(compareRetryInputs(before, after), [{
			kind: 'selection', change: 'changed',
			before: { treatment: 'truncated', bytes: 24 * 1024 },
			after: { treatment: 'included', line: 3001, endLine: 3001, bytes: 6 },
		}]);
		assert.equal(compareRetryInputs(after, before)[0].kind, 'file');
	});

	test('does not associate same-named files across roots or conflicting resources, even with matching ordinals and fingerprints', () => {
		const duplicate = URI.file('/private/project-b/note.ts');
		const changed = [
			{ ...whole, root: hash(URI.file('/private/project-b').toString()), resource: hash(duplicate.toString()), identity: hash(toFileVariableEntry(duplicate).id) },
			{ ...whole, root: 0 }, { ...whole, resource: 0 }, { ...whole, root: undefined },
		];
		for (const other of changed) {
			assert.deepEqual(compareRetryInputs(record(whole), record(other)).map(item => item.change), ['added', 'removed']);
		}
	});

	test('preserves unchanged ranges before pairing an adjusted selection, regardless of order', () => {
		const original = selection(30);
		const retained = selection(40);
		const moved = selection(30, 2);
		const result = compareRetryInputs(record(original, retained), record(moved, { ...retained, variable: 7 }));
		assert.deepEqual(result.map(item => item.change), ['changed', 'unchanged']);
		assert.equal(result[0].before?.line, 30);
		assert.equal(result[1].before?.line, 40);
		// An equal byte count and line number do not imply equal columns.
		assert.deepEqual(result[0].before, result[0].after);
	});

	test('leaves ambiguous ranges unpaired and does not consume a single identity twice', () => {
		const ambiguous = compareRetryInputs(record(selection(2), selection(4)), record(selection(3), selection(5)));
		assert.deepEqual(ambiguous.map(item => item.change), ['added', 'added', 'removed', 'removed']);
		const repeated = compareRetryInputs(record(selection(2)), record(selection(2), selection(2)));
		assert.deepEqual(repeated.map(item => item.change), ['unchanged', 'added']);
	});

	test('requires a stable reference for legacy files and recognizes shared disk, editor and snippet evidence', () => {
		const old = { ...whole, resource: undefined };
		const range = { ...selection(3), resource: undefined };
		assert.deepEqual(compareRetryInputs(record(old), record(range)).map(item => item.change), ['added', 'removed']);
		const fromDisk = { ...range, model: undefined, version: undefined, disk: old.disk };
		assert.deepEqual(compareRetryInputs(record(old), record(fromDisk)).map(item => item.change), ['changed']);
		const later = { ...selection(4), resource: undefined };
		assert.deepEqual(compareRetryInputs(record(range), record(later)).map(item => item.change), ['changed']);
		const retrieval: InputSource = { kind: 'retrieval', treatment: 'included', document: 0, line: 10, root: 0, snippet: -7, identity: 8 };
		const relocated = { ...retrieval, document: 2, line: 14, identity: 11 };
		assert.deepEqual(compareRetryInputs(record(retrieval), record(relocated)).map(item => item.change), ['changed']);
	});

	test('compares metadata, not positions, request IDs or guesses about the original question', () => {
		const before = record(
			{ kind: 'instruction', treatment: 'included' },
			{ kind: 'editor', treatment: 'included', ...origin, document: 0, identity: 0, model: 4, version: 11 },
			{ kind: 'history', treatment: 'included', count: 2 },
			{ kind: 'image', treatment: 'included', variable: 1, identity: 112, bytes: 12 },
			{ kind: 'paste', treatment: 'included', variable: 2, identity: 113, bytes: 24 }
		);
		const [instruction, editor, history, image] = before.sources;
		const after = record(instruction, { ...image, variable: 8 }, { ...editor, document: 3, version: 12 },
			{ ...history, count: 4 }, { kind: 'excerpt', treatment: 'omitted', identity: 114, variable: 2 });
		after.request++;
		assert.deepEqual(compareRetryInputs(before, after).map(item => [item.kind, item.change]), [
			['instruction', 'unchanged'], ['image', 'unchanged'], ['editor', 'changed'], ['history', 'changed'], ['excerpt', 'added'], ['paste', 'removed']
		]);
	});

	test('projects a fixed, detached allowlist and ignores imported text or malformed metadata', () => {
		const extra = { ...selection(9), path: file.fsPath, content: 'private body', requestId: 'sensitive', digest: 'private digest' };
		const invalid = { kind: 'private-kind', treatment: 'private-treatment' } as unknown as InputSource;
		const malformed = { kind: 'paste', treatment: 'included', bytes: file.fsPath, line: -1, endLine: 0 } as unknown as InputSource;
		const before = record(extra, invalid);
		const after = record({ ...extra, treatment: 'omitted', bytes: 0 }, malformed);
		const original = structuredClone([before, after]);
		const result = compareRetryInputs(before, after);
		assert.deepEqual(result, [
			{ kind: 'selection', change: 'changed', before: { treatment: 'included', line: 9, endLine: 9, bytes: 6 }, after: { treatment: 'omitted', line: 9, endLine: 9, bytes: 0 } },
			{ kind: 'paste', change: 'added', after: { treatment: 'included' } },
		]);
		assert.deepEqual([before, after], original);
		result[0].before!.line = 99;
		assert.equal(before.sources[0].line, 9);
		assert.deepEqual(compareRetryInputs(record(), record()), []);
	});
});
