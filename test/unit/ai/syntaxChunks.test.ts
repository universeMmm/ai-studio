/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { indexSyntaxVersion, syntaxChunkFile } from '../../../src/vs/platform/ai/browser/indexSyntax.js';
import type { ChunkedCode } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { chunkFile } from '../../../src/vs/platform/ai/common/chunker.js';

async function parse(file: string, text: string, language: string) {
	const chunks = await syntaxChunkFile(file, text, language, new AbortController().signal);
	assert.ok(chunks, 'Expected the installed Tree-sitter grammar to parse ' + file);
	const lines = text.split('\n'), coverage = lines.map(() => 0);
	let previous = 0;
	for (const chunk of chunks) {
		assert.equal(chunk.filePath, file);
		assert.equal(chunk.id, file + ':' + chunk.startLine);
		assert.ok(chunk.startLine > previous && chunk.endLine >= chunk.startLine && chunk.endLine <= lines.length);
		assert.equal(chunk.content, lines.slice(chunk.startLine - 1, chunk.endLine).join('\n'));
		assert.ok(chunk.content.trim() && chunk.content.length <= 8000);
		for (let row = chunk.startLine - 1; row < chunk.endLine; row++) { coverage[row]++; }
		previous = chunk.startLine;
	}
	for (const [row, line] of lines.entries()) {
		assert.ok(!line.trim() || coverage[row] >= 1, 'Uncovered source at line ' + (row + 1));
		assert.ok(coverage[row] <= 3, 'Excessive duplicated context at line ' + (row + 1));
	}
	return chunks;
}

type Target = [kind: ChunkedCode['kind'], name: string, opening: string, closing?: string];

// Anchors keep the annotated corpus independent of license header length and line endings.
async function compare(file: string, language: string, targets: Target[]) {
	const source = await readFile(file, 'utf8');
	const lines = source.split(/\r?\n/);
	const before = chunkFile(file, source, language);
	const after = await parse(file, source, language);
	let baseline = 0;
	for (const [kind, name, opening, closing] of targets) {
		const start = lines.findIndex(line => line.startsWith(opening));
		const end = closing ? lines.indexOf(closing, start) : start;
		assert.ok(start >= 0 && end >= start, 'Missing corpus anchor for ' + name);
		const exact = (chunk: ChunkedCode) => chunk.kind === kind && chunk.name === name && chunk.startLine === start + 1 && chunk.endLine === end + 1;
		if (before.some(exact)) { baseline++; }
		assert.ok(after.some(exact), 'Missing exact syntax range for ' + name);
	}
	return baseline;
}

suite('Tree-sitter index chunks', () => {
	test('locates all 11 annotated declarations in repository TypeScript and JavaScript, versus two with chunkFile', async () => {
		const ts = await compare('src/vs/platform/ai/common/indexWorkerScan.ts', 'typescript', [
			['function', 'emptyWorkerMetrics', 'export function emptyWorkerMetrics(', '}'],
			['class', 'IndexWorkerScan', 'export class IndexWorkerScan ', '}'],
			['method', 'diagnostics', '\tdiagnostics()'],
			['method', 'terminate', '\tprivate terminate()', '\t}'],
			['method', 'dispose', '\tdispose()', '\t}'],
			['method', 'search', '\tasync search(', '\t}'],
			['function', 'drain', '\t\tconst drain = ', '\t\t};'],
			['function', 'send', '\t\t\tconst send = ', '\t\t\t};'],
		]);
		const js = await compare('test/integration/ai-index/stress/vectors.mjs', 'javascript', [
			['function', 'vectorFor', 'export function vectorFor(', '}'],
			['function', 'recordFor', 'export function recordFor(', '}'],
			['function', 'percentile', 'export function percentile('],
		]);
		assert.equal(ts + js, 2);
	});

	test('Unicode and CRLF edits retain the original ranges of the class, method and nested generator', async () => {
		const rows = [
			'// 🚲 header', 'import type { 标签 } from "./类型";',
			'export abstract class 解析器<T> {', '  /* 🔎 */ public async 运行(input: T) {',
			'    function* 序列() {', '      yield "重试🪷";', '    }',
			'    return 序列();', '  }', '}', 'register(解析器);',
		];
		for (const extra of [[], ['// 修改前缀 🌇', '// 新行']]) {
			const text = [...extra, ...rows].join('\r\n');
			const result = await parse('解析器.ts', text, 'typescript');
			const offset = extra.length;
			assert.deepEqual(result.map(c => [c.kind, c.name, c.startLine, c.endLine]), [
				['module', '解析器.ts', 1, 2 + offset], ['class', '解析器', 3 + offset, 10 + offset],
				['method', '运行', 4 + offset, 9 + offset], ['function', '序列', 5 + offset, 7 + offset],
				['module', '解析器.ts', 11 + offset, 11 + offset],
			]);
		}
	});

	test('same-line bindings share one key, while later class fields and private methods keep their own', async () => {
		const text = [
			'const first = () => 1; const second = function () {', '  return 2;', '};',
			'export const Box = class {', '  field = () => second();', '  #read() { return this.field(); }', '};',
			'module.exports.build = () => new Box();',
		].join('\n');
		const result = await parse('box.cjs', text, 'javascript');
		assert.deepEqual(result.map(c => [c.name, c.startLine, c.endLine]), [
			['first', 1, 3], ['Box', 4, 7], ['field', 5, 5], ['#read', 6, 6], ['build', 8, 8],
		]);
		assert.deepEqual(await parse('box.cjs', text, 'javascript'), result);
	});

	test('JSX and TSX arrows retain the declaration, including the multiline export', async () => {
		for (const language of ['typescriptreact', 'javascriptreact']) {
			const typed = language === 'typescriptreact';
			const source = ['export const View =', typed ? '  (name: string) =>' : '  name =>', '    <section>{name}</section>;'].join('\n');
			const [chunk] = await parse(typed ? 'view.tsx' : 'view.jsx', source, language);
			assert.deepEqual([chunk.kind, chunk.name, chunk.startLine, chunk.endLine], ['function', 'View', 1, 3]);
		}
	});

	test('long functions split at complete source lines without swallowing nested declarations', async () => {
		const body = Array.from({ length: 240 }, (_, i) => '  // ' + i + ' ' + 'x'.repeat(96));
		body[117] = '  function nested() { return "inner"; }';
		const source = ['export function big() {', ...body, '  return nested();', '}'].join('\n');
		assert.ok(chunkFile('long.ts', source, 'typescript').some(c => c.content.length > 8000));
		const chunks = await parse('long.ts', source, 'typescript');
		assert.ok(chunks.length >= 4);
		assert.deepEqual(chunks.filter(c => c.name === 'nested').map(c => [c.startLine, c.endLine]), [[119, 119]]);
		assert.ok(chunks.every(c => c.name === 'big' || c.name === 'nested'));
		assert.equal(chunks.map(c => c.content).join('\n'), source);
	});

	test('deeply nested definitions bound duplication and an excessive syntax tree falls back', async () => {
		const source = ['function a() {', 'function b() {', 'function c() {', 'function d() {', 'return 42;', '}', '}', '}', '}'].join('\n');
		const chunks = await parse('nested.ts', source, 'typescript');
		assert.deepEqual(chunks.filter(c => c.startLine <= 4).map(c => c.name), ['a', 'b', 'c', 'd']);
		const excessive = 'const value = ' + '('.repeat(150) + '1' + ')'.repeat(150) + ';';
		assert.equal(await syntaxChunkFile('deep.ts', excessive, 'typescript', new AbortController().signal), undefined);
	});

	test('incomplete and unsupported sources can still be located by chunkFile', async () => {
		const signal = new AbortController().signal;
		for (const [file, source, language] of [
			['broken.ts', 'export function invalid( {\n  return "MARKER";', 'typescript'],
			['broken.js', 'class Incomplete {\n  method() { return "MARKER"', 'javascript'],
			['other.py', 'def other():\n  return "MARKER"', 'python'],
		]) {
			const parsed = await syntaxChunkFile(file, source, language, signal);
			assert.equal(parsed, undefined);
			assert.ok(chunkFile(file, source, language).some(c => c.content.includes('MARKER') && c.startLine === 1 && c.endLine === 2));
		}
		assert.equal(indexSyntaxVersion('python'), undefined);
		assert.ok(indexSyntaxVersion('typescript') && indexSyntaxVersion('typescript') !== indexSyntaxVersion('javascript'));
	});

	test('cancelled parsing is not reported as a syntax fallback', async () => {
		const controller = new AbortController();
		const pending = syntaxChunkFile('cancel.ts', 'function cancelled() {}', 'typescript', controller.signal);
		controller.abort();
		await assert.rejects(pending, { name: 'AbortError' });
	});
});
