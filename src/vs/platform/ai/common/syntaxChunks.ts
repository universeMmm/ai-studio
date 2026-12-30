/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Node } from '@vscode/tree-sitter-wasm';
import type { ChunkedCode } from './aiTypes.js';

const languages = new Set(['typescript', 'typescriptreact', 'javascript', 'javascriptreact']);
const kinds = new Map<string, ChunkedCode['kind']>([
	['class_declaration', 'class'], ['abstract_class_declaration', 'class'], ['interface_declaration', 'class'],
	['function_declaration', 'function'], ['generator_function_declaration', 'function'], ['function_signature', 'function'],
	['method_definition', 'method'], ['method_signature', 'method'], ['abstract_method_signature', 'method'],
	['class', 'class'], ['arrow_function', 'function'], ['function_expression', 'function'], ['generator_function', 'function'],
]);
const wrappers = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression']);
const expressions = new Set(['arrow_function', 'function_expression', 'generator_function', 'class']);
const maxCharacters = 8000;

interface SymbolRange {
	readonly start: number;
	end: number;
	readonly kind: ChunkedCode['kind'];
	readonly name: string;
}

/** Select the binding, not just the anonymous arrow or class expression on its right. */
function symbolRange(node: Node, kind: ChunkedCode['kind']): SymbolRange | undefined {
	let name = node.childForFieldName('name');
	let parent = node.parent;
	if (expressions.has(node.type)) {
		while (parent && wrappers.has(parent.type)) {
			node = parent;
			parent = node.parent;
		}
		if (parent?.type === 'variable_declarator' || parent?.type === 'field_definition' || parent?.type === 'public_field_definition'
			|| parent?.type === 'pair' || parent?.type === 'assignment_expression') {
			const field = parent.type === 'field_definition' ? 'property' : parent.type === 'pair' ? 'key' : parent.type === 'assignment_expression' ? 'left' : 'name';
			name = parent.childForFieldName(field) ?? name;
			if (name?.type === 'member_expression') { name = name.childForFieldName('property'); }
			if (kind === 'function' && (field === 'property' || field === 'key' || parent.type === 'public_field_definition')) { kind = 'method'; }
			node = parent;
			parent = node.parent;
			if ((parent?.type === 'lexical_declaration' || parent?.type === 'variable_declaration') && parent.namedChildCount === 1) {
				node = parent;
				parent = node.parent;
			}
		}
	}
	while (parent?.type === 'export_statement' || parent?.type === 'ambient_declaration') {
		node = parent;
		parent = node.parent;
	}
	const label = name?.text ?? (node.type === 'export_statement' ? 'default' : undefined);
	if (!label) { return undefined; }
	const start = node.startPosition.row, end = node.endPosition;
	// Tree-sitter ends are exclusive. Avoid consuming the next line at column zero.
	return { start, end: end.row - Number(end.column === 0 && end.row > start), kind, name: label };
}

function declarations(root: Node, lineCount: number): SymbolRange[] | undefined {
	if (root.descendantCount > 50000) { return undefined; }
	const byStart = new Map<number, SymbolRange>();
	const cursor = root.walk();
	try {
		// Iterative traversal avoids recursive calls for deeply nested expressions.
		for (;;) {
			if (cursor.currentDepth > 128) { return undefined; }
			const kind = kinds.get(cursor.nodeType);
			if (kind && cursor.nodeIsNamed) {
				const range = symbolRange(cursor.currentNode, kind);
				if (range) {
					if (range.start < 0 || range.end < range.start || range.end >= lineCount) { return undefined; }
					const previous = byStart.get(range.start);
					// Two declarations starting on one line share one navigation target.
					if (previous) { previous.end = Math.max(previous.end, range.end); }
					else { byStart.set(range.start, range); }
				}
			}
			if (cursor.gotoFirstChild()) { continue; }
			while (!cursor.gotoNextSibling()) {
				if (!cursor.gotoParent()) { return [...byStart.values()].sort((a, b) => a.start - b.start); }
			}
		}
	} finally { cursor.delete(); }
}

/** Build line-addressable chunks from a complete parse. The caller owns the tree and fallback. */
export function syntaxChunks(filePath: string, content: string, languageId: string, root: Node): ChunkedCode[] | undefined {
	if (!languages.has(languageId) || root.type !== 'program' || root.hasError || root.endIndex !== content.length) { return undefined; }
	const lines = content.split('\n');
	if (lines.length > 1000 || lines.some(line => line.length > maxCharacters)) { return undefined; }
	const ranges = declarations(root, lines.length);
	if (!ranges) { return undefined; }
	const chunks: ChunkedCode[] = [];
	const moduleName = filePath.split(/[\\/]/).pop() || filePath;
	const emit = (start: number, end: number, symbol?: SymbolRange) => {
		const text = lines.slice(start, end + 1).join('\n');
		if (!text.trim()) { return; }
		const startLine = start + 1;
		chunks.push({
			id: filePath + ':' + startLine, filePath, startLine, endLine: end + 1, content: text,
			kind: symbol?.kind ?? 'module', name: symbol?.name ?? moduleName,
		});
	};

	// Prefer exact inner definitions. A class, method and local function may all
	// cover one line, but deeper nesting cannot multiply embedding cost unboundedly.
	const coverage = new Uint8Array(lines.length);
	const owners = new Array<SymbolRange | undefined>(lines.length);
	for (const range of ranges) { owners.fill(range, range.start, range.end + 1); }
	for (const range of ranges.reverse()) {
		let size = 0;
		for (let row = range.start; row <= range.end; row++) {
			size += lines[row].length + 1;
			if (size > maxCharacters || coverage[row] >= 3) { break; }
			if (row === range.end) {
				emit(range.start, row, range);
				for (let i = range.start; i <= row; i++) { coverage[i]++; }
			}
		}
	}
	// Fill the gaps, including imports, comments, top-level statements and long
	// declarations, on whole lines using the same newline budget as splitChunk.
	for (let start = 0; start < lines.length;) {
		if (coverage[start]) { start++; continue; }
		const owner = owners[start];
		let end = start, size = lines[start].length + 1;
		while (end + 1 < lines.length && !coverage[end + 1] && owners[end + 1] === owner && size + lines[end + 1].length + 1 <= maxCharacters) {
			size += lines[++end].length + 1;
		}
		emit(start, end, owner);
		start = end + 1;
	}
	return chunks.sort((a, b) => a.startLine - b.startLine);
}
