/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

// Copy only these repository files, without executing them or opening the checkout as the project.
const paths = [
	'src/vs/base/common/hash.ts',
	'src/vs/base/common/buffer.ts',
	'src/vs/workbench/contrib/webview/browser/pre/service-worker.js',
	'extensions/theme-seti/build/update-icon-theme.js',
];

// Body phrases identify a retrieval topic. No line numbers, declaration names or
// parser outputs enter the vectorizer. Query aliases cannot trigger literal hits.
const topics = {
	'hash.ts': {
		doHash: 'numberHash(349,', numberHash: 'initialHashVal << 5', booleanHash: '433 : 863',
		stringHash: 'numberHash(149417,', arrayHash: 'numberHash(104579,', objectHash: 'numberHash(181387,',
		leftRotate: 'totalBits - bits', update: 'strings.computeCodePoint(charCode, nextCharCode)',
		_push: 'codePoint < 0x0080', digest: 'this._finished = true', _wrapUp: 'this._buffDV.setUint32(56,', _step: 'bigBlock32.setUint32(j,',
	},
	'buffer.ts': {
		readableToBuffer: 'streams.consumeReadable<VSBuffer>', bufferToReadable: 'streams.toReadable<VSBuffer>',
		streamToBuffer: 'streams.consumeStream<VSBuffer>', bufferedStreamToBuffer: 'if (bufferedStream.ended)',
		bufferToStream: 'streams.toStream<VSBuffer>', prefixedBufferReadable: 'streams.prefixedReadable(prefix,',
	},
	'service-worker.js': {
		RequestStore: 'this.requestPool = 0', resolve: 'entry.resolve({ status: \'ok\', value: result })',
		getWebviewIdForClient: 'requesterClientUrl.searchParams', getOuterIframeClient: 'hasExpectedPathName &&',
		getWorkerClientForId: '...allDedicatedWorkerClients',
	},
	'update-icon-theme.js': { copyFile: 'rd.pipe(wr)', handleError: 'e(err);\n\t\t\t\tcbCalled', darkenColor: 'color.substr(i, 2)' },
	'nested.ts': { formatLabel: 'const greeting = ', normalizeLabel: 'return value.normalize(\'NFC\')' },
	'long.ts': { accumulate: 'return Math.floor(total)' },
	'broken.ts': { incomplete: 'BROKEN_FALLBACK_MARK' },
	'notes.py': { python: 'PYTHON_UNCHANGED_MARK' },
};

export const dimensions = 1536;
export const probes = Object.entries(topics).flatMap(([file, symbols]) => Object.entries(symbols).map(([name, phrase]) => ({
	file, name, phrase, real: paths.some(p => path.basename(p) === file),
}))).map((item, index) => ({ ...item, query: 'D5Lookup' + String(index).padStart(3, '0') }));

export function vector(text, query) {
	const result = new Array(dimensions).fill(0);
	if (query) { result[probes.indexOf(query)] = 1; }
	else {
		const normalized = text.replace(/\r\n/g, '\n');
		for (const [i, probe] of probes.entries()) {
			if (normalized.includes(probe.phrase)) { result[i] = 1; }
		}
		// Prefer the more focused of two overlapping passages about the same topic.
		result[dimensions - 1] = 1 + text.length / 8000;
	}
	return result;
}

export async function corpus() {
	const files = Object.fromEntries(await Promise.all(paths.map(async file => [path.basename(file), await fs.readFile(file, 'utf8')])));
	files['nested.ts'] = [
		'// 多字节，含代理对 🌱', 'export function makeFormatter() {', '\tclass Label {',
		'\t\tformatLabel(name: string) {', '\t\t\tconst greeting = \'你好，🌏\';',
		'\t\t\tfunction normalizeLabel(value: string) {', '\t\t\t\treturn value.normalize(\'NFC\');', '\t\t\t}',
		'\t\t\treturn greeting + normalizeLabel(name);', '\t\t}', '\t}', '\treturn new Label();', '}', '',
	].join('\r\n');
	files['long.ts'] = [
		'export function accumulate(seed: number) {', '\tlet total = seed;',
		...Array.from({ length: 400 }, (_, i) => '\ttotal += Math.sqrt(seed + ' + i + '); // 计算每一项'),
		'\treturn Math.floor(total);', '}', '',
	].join('\n');
	files['broken.ts'] = 'export function incomplete(value: string) {\n\treturn "BROKEN_FALLBACK_MARK" + value;\n';
	files['notes.py'] = 'def unchanged():\n    return "PYTHON_UNCHANGED_MARK"\n';
	for (const { query } of probes) { assert.ok(Object.values(files).every(text => !text.includes(query))); }
	return files;
}

// Independent TypeScript compiler positions for both TS and JS. Report inclusive
// source lines, not substring offsets or the new chunker's own boundaries.
export function reference(files) {
	const ranges = new Map();
	for (const [file, text] of Object.entries(files)) {
		if (file.endsWith('.py')) { continue; }
		const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
		assert.equal(source.parseDiagnostics.length > 0, file === 'broken.ts');
		if (file === 'broken.ts') { continue; }
		const line = pos => source.getLineAndCharacterOfPosition(pos).line + 1;
		const visit = node => {
			if (ts.isClassDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) {
				const name = node.name?.text;
				if (Object.hasOwn(topics[file], name)) {
					assert.ok(!ranges.has(name));
					assert.ok(node.getText(source).replace(/\r\n/g, '\n').includes(topics[file][name]));
					ranges.set(name, [line(node.getStart(source)), line(node.end - 1)]);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	assert.equal(ranges.size, probes.length - 2);
	return ranges;
}
