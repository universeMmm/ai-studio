/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { MAX_PAGING_CASE_BYTES, pagingCase, pagingCaseJson, parsePagingCase } from '../../../src/vs/platform/ai/common/pagingCase.js';
import { pagingComparison } from '../../../src/vs/platform/ai/common/pagingComparison.js';

suite('Read-only offline paging case', () => {
	const json = pagingCaseJson();
	const compact = JSON.stringify(pagingCase);
	const encoder = new TextEncoder();

	function accepts(input: string | Uint8Array): void {
		const result = parsePagingCase(input);
		assert.ok(result.ok);
		assert.equal(result.value, pagingCase);
	}

	function rejects(input: string | Uint8Array, reason = 'mismatch'): void {
		// Errors are safe to surface. They must never echo a payload or return a partial case.
		assert.deepEqual(parsePagingCase(input), { ok: false, reason });
	}

	test('pins the reviewed v1 payload without commands, logs, local identities or run metadata', () => {
		assert.equal(pagingCase.kind, 'ai-studio.paging');
		assert.equal(pagingCase.version, 1);
		assert.equal(pagingCase.file, 'src/page.mjs');
		assert.equal(pagingCase.question, pagingComparison.question);
		assert.equal(pagingCase.before, pagingComparison.before);
		assert.deepEqual(pagingCase.cases, pagingComparison.cases);
		assert.doesNotMatch(json, /node --test|test\/page|https?:|\/Users\/|[A-Z]:\\|[0-9a-f]{40}|command|runId|session|environment|repository|sourceIdentity|fingerprint|revision|output/i);
		for (const side of ['A', 'B'] as const) {
			const { inputs, original, verification } = pagingComparison.evidence[side];
			const { startLine, startColumn, endLine, endColumn } = inputs.selections[0];
			assert.deepEqual(pagingCase[side].selection, { startLine, startColumn, endLine, endColumn });
			assert.equal(pagingCase[side].after, pagingComparison.after[side]);
			for (const [actual, expected] of [[pagingCase.original, original], [pagingCase[side], verification]] as const) {
				assert.equal(actual.exitCode, expected.exitCode);
				assert.deepEqual(actual.passed, expected.passed);
				assert.deepEqual(actual.failed, expected.failed);
			}
		}
		assert.equal(createHash('sha256').update(json).digest('hex'), 'ad72c2e8ebe627ad13754e50bc5f8899325ba42c26ad8b2dbad10a22d22c82ad');
	});

	test('the public quick start example is the reviewed offline export', async () => {
		const example = await readFile('examples/paging-v1.json', 'utf8');
		accepts(example);
		assert.equal(example.replaceAll('\r\n', '\n'), json);
	});

	test('text and UTF-8 imports return only the same frozen built-in preview across formatting changes', () => {
		accepts(json);
		accepts(compact);
		accepts(encoder.encode(json));
		const reordered = Object.fromEntries(Object.entries(pagingCase).reverse());
		const windows = '\uFEFF' + JSON.stringify(reordered, null, '\t').replaceAll('\n', '\r\n');
		accepts(windows);
		accepts(encoder.encode(windows));
		for (const value of [pagingCase, pagingCase.cases, pagingCase.original, pagingCase.original.failed, pagingCase.A, pagingCase.A.selection, pagingCase.B.passed]) {
			assert.ok(Object.isFrozen(value));
		}
		assert.equal(pagingCaseJson(), json);
	});

	test('rejects unknown formats, malformed JSON and invalid UTF-8', () => {
		for (const input of ['', 'null', '[]', '{}', 'false', '{"version":1}', json + '\0', compact + compact, '// note\n' + json, new Uint8Array([0xff])]) {
			rejects(input, 'invalid');
		}
		for (const change of [{ version: 0 }, { version: 2 }, { version: '1' }, { kind: 'ai-studio.session' }]) {
			rejects(JSON.stringify({ ...pagingCase, ...change }), 'unsupported');
		}
	});

	test('limits bytes before parsing, including UTF-8 text and a byte order mark', () => {
		assert.equal(MAX_PAGING_CASE_BYTES, 16 * 1024);
		const exact = json + ' '.repeat(MAX_PAGING_CASE_BYTES - encoder.encode(json).length);
		accepts(exact);
		accepts(encoder.encode(exact));
		assert.ok(exact.length + 1 < MAX_PAGING_CASE_BYTES);
		rejects(exact + ' ', 'tooLarge');
		rejects(encoder.encode(exact + ' '), 'tooLarge');
		rejects('\uFEFF' + exact, 'tooLarge');
		rejects(' '.repeat(MAX_PAGING_CASE_BYTES + 1), 'tooLarge');
	});

	test('rejects extra fields, full evidence, command text, sensitive content and deleted references at any depth', () => {
		for (const change of [
			{ session: 'private-session' }, { evidence: pagingComparison.evidence.A },
			{ command: pagingComparison.command }, { command: 'echo example' }, { question: 'Authorization: Bearer private-example' },
			{ file: '../src/page.mjs' }, { file: '/Users/example/src/page.mjs' }, { file: 'file:///example' },
			{ A: { ...pagingCase.A, selection: { ...pagingCase.A.selection, deleted: true } } },
			{ B: { ...pagingCase.B, reference: { status: 'deleted', id: 'missing' } } },
			{ original: { ...pagingCase.original, output: 'private-example' } },
			{ cases: { ...pagingCase.cases, constructor: null } },
		]) {
			rejects(JSON.stringify({ ...pagingCase, ...change }));
		}
		rejects(compact.replace('{', '{"__proto__":{},'));
		rejects(compact.replace('{', '{"extra":' + '['.repeat(6000) + ']'.repeat(6000) + ','));
	});

	test('requires the exact synthetic source, selections, test names and outcomes, including order', () => {
		for (const change of [
			{ before: pagingCase.B.after }, { question: undefined }, { description: '' },
			{ original: { ...pagingCase.original, failed: [] } }, { cases: { 'case-1': 'replacement' } },
			{ A: pagingCase.B }, { B: pagingCase.A }, { A: { ...pagingCase.A, exitCode: 0 } },
			{ A: { ...pagingCase.A, selection: pagingCase.B.selection } },
			{ B: { ...pagingCase.B, after: 'console.log("example")' } }, { B: { ...pagingCase.B, passed: [...pagingCase.B.passed].reverse() } },
			{ B: { ...pagingCase.B, failed: {} } }, { B: { ...pagingCase.B, status: 'notRun' } },
		]) {
			rejects(JSON.stringify({ ...pagingCase, ...change }));
		}
	});

	test('rejects hidden duplicate keys and numbers rounded by JSON.parse, even when the final value matches', () => {
		for (const text of [
			compact.replace('{', '{"question":"private-example",'),
			compact.replace('{', '{"\\u0071uestion":"private-example",'),
			compact.replace('"selection":{', '"selection":{"endLine":0,'),
			compact.replace('"exitCode":0', '"exitCode":-0'),
			compact.replace('"version":1', '"version":1.00000000000000001'),
			compact.replace('"startLine":2', '"startLine":2e0'),
		]) {
			assert.deepEqual(JSON.parse(JSON.stringify(JSON.parse(text))), pagingCase);
			rejects(text);
		}
	});
});
