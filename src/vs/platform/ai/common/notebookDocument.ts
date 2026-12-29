/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { findNodeAtLocation, type Node, type ParseError, parseTree } from '../../../base/common/json.js';
import type { NotebookCellChange } from './aiTypes.js';

export const maxNotebookBytes = 4 * 1024 * 1024;
const maxCells = 10000;

interface StoredCell {
	readonly id?: string;
	readonly kind: 'code' | 'markdown' | 'raw';
	readonly source: string;
	readonly node: ReturnType<typeof span>;
	readonly text: ReturnType<typeof span>;
}

// Nodes have parent pointers. Keep offsets without retaining the parse tree
// and every decoded output for the lifetime of the turn.
function span({ offset, length, type }: Node) {
	return { offset, length, type };
}

function invalid(): never {
	throw new ExpectedError('Notebook 结构不完整或单元格身份不唯一，请先检查 .ipynb 文件。');
}

function validCellId(id: unknown): id is string {
	return typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
}

function unique(node: Node): void {
	if (node.type !== 'object') { invalid(); }
	const names = node.children?.map(child => child.children?.[0].value);
	if (!names || new Set(names).size !== names.length) { invalid(); }
}

function cellSource(node: Node): string {
	if (node.type === 'string') { return node.value; }
	if (node.type !== 'array' || !node.children || node.children.some(v => v.type !== 'string')) { invalid(); }
	// Match the built-in ipynb serializer's handling of a source split into lines.
	return node.children.map((part, index, all) => index === all.length - 1 || part.value.endsWith('\n') ? part.value : part.value + '\n').join('');
}

export function notebookSource(source: string): string {
	return source.replace(/\r\n?/g, '\n');
}

/** The live working copy decides which cell to change. For a clean document
 * splice only its JSON range, preserving all unrelated bytes, outputs, ids,
 * attachments, metadata and the original newline style. */
export class NotebookDocument {
	readonly cells: readonly StoredCell[];
	private readonly raw: string;
	private readonly arrayOffset: number;
	readonly supportsIds: boolean;

	constructor(bytes: VSBuffer) {
		if (!bytes.byteLength || bytes.byteLength > maxNotebookBytes) { throw new ExpectedError('仅支持非空且不超过 4 MiB 的本地 Notebook。'); }
		const errors: ParseError[] = [];
		const root = (() => {
			try {
				const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.buffer);
				const json = text.replace(/^\uFEFF/, '');
				JSON.parse(json);
				return { text, tree: parseTree(json, errors) };
			} catch { return invalid(); }
		})();
		this.raw = root.text;
		unique(root.tree);
		const cells = findNodeAtLocation(root.tree, ['cells']);
		const minor = findNodeAtLocation(root.tree, ['nbformat_minor'])?.value;
		if (errors.length || cells?.type !== 'array' || !cells.children || cells.children.length > maxCells
			|| findNodeAtLocation(root.tree, ['nbformat'])?.value !== 4 || !Number.isInteger(minor) || minor < 0) { invalid(); }
		this.supportsIds = minor >= 5;
		this.arrayOffset = cells.offset;
		const seen = new Set<string>();
		this.cells = cells.children.map(node => {
			unique(node);
			const kind = findNodeAtLocation(node, ['cell_type'])?.value;
			const identity = findNodeAtLocation(node, ['id']);
			const text = findNodeAtLocation(node, ['source']);
			if (!text || !['code', 'markdown', 'raw'].includes(kind)) { invalid(); }
			// Object and array nodes have no scalar value. Only a missing field
			// may fall back to a window-local identity.
			if (identity) {
				if (!validCellId(identity.value) || seen.has(identity.value)) { invalid(); }
				seen.add(identity.value);
			}
			return { kind, id: identity?.value, node: span(node), text: span(text), source: notebookSource(cellSource(text)) };
		});
	}

	patch(change: NotebookCellChange, source: string): VSBuffer {
		const { operation, index, cellKind, language, persistentId } = change;
		const current = this.cells[index];
		const bom = this.raw.startsWith('\uFEFF') ? 1 : 0;
		let start: number, end: number, replacement: string;
		if (!Number.isSafeInteger(index) || index < 0 || index > this.cells.length
			|| operation !== 'insert' && operation !== 'update' && operation !== 'delete'
			|| cellKind !== 'code' && cellKind !== 'markdown'
			|| persistentId !== undefined && !validCellId(persistentId)) { invalid(); }
		if (operation === 'insert') {
			if (this.cells.length >= maxCells || this.supportsIds && !persistentId || persistentId && this.cells.some(cell => cell.id === persistentId)) { invalid(); }
			const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
			const cell = {
				cell_type: cellKind, ...(this.supportsIds && { id: persistentId }),
				metadata: cellKind === 'code' ? { vscode: { languageId: language } } : {},
				...(cellKind === 'code' && { execution_count: null, outputs: [] }), source: lines,
			};
			const last = this.cells.at(-1)?.node;
			start = end = current ? current.node.offset : last ? last.offset + last.length : this.arrayOffset + 1;
			// Appending writes after the last closing brace, but indentation
			// belongs to the opening brace, possibly many lines earlier.
			const anchor = (current?.node.offset ?? last?.offset ?? start) + bom;
			const line = this.raw.slice(this.raw.lastIndexOf('\n', anchor - 1) + 1, anchor);
			const spacing = /^\s*$/.test(line) ? (this.raw.includes('\r\n') ? '\r\n' : '\n') + line : '';
			replacement = (last && !current ? ',' + spacing : '') + JSON.stringify(cell) + (current ? ',' + spacing : '');
		} else {
			if (!current || current.kind !== cellKind || current.id !== persistentId) { invalid(); }
			if (operation === 'update') {
				start = current.text.offset;
				end = start + current.text.length;
				replacement = JSON.stringify(current.text.type === 'array' ? source.match(/[^\n]*\n|[^\n]+$/g) ?? [] : source);
			} else {
				const previous = this.cells[index - 1]?.node;
				const next = this.cells[index + 1]?.node;
				start = !next && previous ? previous.offset + previous.length : current.node.offset;
				end = next ? next.offset : current.node.offset + current.node.length;
				replacement = '';
			}
		}
		const result = VSBuffer.fromString(this.raw.slice(0, start + bom) + replacement + this.raw.slice(end + bom));
		if (result.byteLength > maxNotebookBytes) { throw new ExpectedError('修改后 Notebook 将超过 4 MiB，未写入。'); }
		return result;
	}
}
