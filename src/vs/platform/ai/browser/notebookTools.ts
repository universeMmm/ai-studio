/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DisposableStore } from '../../../base/common/lifecycle.js';
import { StudioFileChanged, StudioFileDenied, type StudioFileData, type StudioNotebook, type StudioNotebookEdit } from './studioFileEdits.js';

export function isNotebookPath(path: string): boolean {
	return /\.ipynb$/i.test(path);
}

type Read = { path: string; offset: number; limit: number };
type Edit = { path: string; edit: StudioNotebookEdit };

/** Provider schemas are descriptive. Check the exact field set, including
 * operation-specific restrictions, before selecting a file or opening a model. */
export function notebookRequest(tool: 'NotebookRead' | 'NotebookEdit', input: Record<string, unknown>): Read | Edit {
	const { path, operation, version, cellId, cellKind, language, position, source } = input;
	const only = (...keys: string[]) => Object.keys(input).every(key => key === 'path' || keys.includes(key));
	if (typeof path !== 'string' || !isNotebookPath(path) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path)) {
		throw new StudioFileDenied('请选择当前工作区中的 .ipynb 文件。');
	}
	if (tool === 'NotebookRead') {
		const { offset = 0, limit = 20 } = input;
		if (!only('offset', 'limit') || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
			|| typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
			throw new StudioFileDenied('请只提供 path、从 0 开始的整数 offset 和 1 至 100 之间的整数 limit。');
		}
		return { path, offset, limit };
	}
	if (typeof version !== 'string' || !version || operation !== 'insert' && operation !== 'update' && operation !== 'delete') {
		throw new StudioFileDenied('请提供 NotebookRead 返回的版本和 insert、update 或 delete 操作。');
	}
	const empty = operation === 'insert' && position === 'start';
	if (empty ? Object.hasOwn(input, 'cellId') : typeof cellId !== 'string' || !cellId) {
		throw new StudioFileDenied('请使用 NotebookRead 返回的 cellId。仅向空笔记本插入第一格时省略它。');
	}
	const target = { version, cellId: typeof cellId === 'string' ? cellId : undefined };
	if (operation === 'delete' && only('version', 'operation', 'cellId')) {
		return { path, edit: { ...target, operation } };
	}
	if (operation === 'update' && typeof source === 'string' && only('version', 'operation', 'cellId', 'source')) {
		return { path, edit: { ...target, operation, source } };
	}
	if (operation === 'insert' && typeof source === 'string' && only('version', 'operation', 'cellId', 'cellKind', 'position', 'source', 'language')
		&& (position === 'before' || position === 'after' || position === 'start') && (cellKind === 'code' || cellKind === 'markdown')
		&& (language === undefined || typeof language === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_+.#-]{0,63}$/.test(language)
			&& (cellKind === 'code' || language === 'markdown'))) {
		return { path, edit: { ...target, operation, position, cellKind, language, source } };
	}
	throw new StudioFileDenied('单元格参数无效。仅插入时指定类型和位置。更新只接受源码，删除不接受源码。');
}

interface OpenNotebook {
	readonly model: Promise<StudioNotebook>;
	page?: { readonly version: string; readonly revision: number; readonly total: number; readonly ids: Set<string> };
}

/** One workbench reference per canonical file for the lifetime of the turn.
 * A document version alone must not authorize an unread cell or another file. */
export class NotebookTurn {
	private readonly store = new DisposableStore();
	private readonly documents = new Map<string, OpenNotebook>();

	get active(): boolean { return this.documents.size > 0; }

	async read(key: string, open: () => Promise<StudioNotebook>, disk: StudioFileData, request: Read, revision: number, check: () => void) {
		let document = this.documents.get(key);
		if (!document) {
			document = { model: open().then(model => {
				if (this.store.isDisposed) { model.dispose(); throw new StudioFileChanged(); }
				return this.store.add(model);
			}, error => { this.documents.delete(key); throw error; }) };
			this.documents.set(key, document);
		}
		const model = await document.model;
		check();
		const page = await model.read(disk, request.offset, request.limit);
		check();
		if (document.page?.version !== page.version || document.page.revision !== revision) {
			document.page = { version: page.version, revision, total: page.total, ids: new Set() };
		}
		for (const cell of page.cells) { document.page.ids.add(cell.cellId); }
		return page;
	}

	async prepare(key: string, read: () => Promise<StudioFileData>, edit: StudioNotebookEdit, revision: number) {
		const document = this.documents.get(key);
		const page = document?.page;
		if (!document || !page || page.version !== edit.version || page.revision !== revision
			|| (edit.cellId ? !page.ids.has(edit.cellId) : page.total !== 0)) {
			throw new StudioFileChanged();
		}
		const model = await document.model;
		const disk = await read();
		return { disk, proposal: await model.prepare(disk, edit) };
	}

	committed(key: string): void {
		const document = this.documents.get(key);
		if (document) { document.page = undefined; }
	}

	dispose(): void {
		this.documents.clear();
		this.store.dispose();
	}
}
