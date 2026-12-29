/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { MAX_PAGING_CASE_BYTES, pagingCaseJson, parsePagingCase } from '../../../../platform/ai/common/pagingCase.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';

const $ = dom.$;

/** Deliberately takes no chat, model or project data. Imported bytes are only
 * used to verify a known built-in example, never as file paths or commands. */
export class StudioPagingCase extends Disposable {
	constructor(
		parent: HTMLElement,
		showVerified: () => void,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IFileService private readonly files: IFileService,
	) {
		super();
		const trigger = dom.append(parent, $<HTMLButtonElement>('button.compare-case', { type: 'button', 'aria-haspopup': 'dialog' }, renderIcon(Codicon.files), '案例文件'));
		const dialog = dom.append(parent, $<HTMLDialogElement>('dialog.compare-case-dialog', { 'aria-label': '离线案例文件' }));
		const header = dom.append(dialog, $('.case-head'));
		dom.append(header, $('h2', undefined, '离线案例文件'));
		const close = dom.append(header, $('button', { type: 'button', 'aria-label': '关闭案例文件' }, renderIcon(Codicon.close)));
		dom.append(dialog, $('p', undefined, '只支持内置的「修复分页边界」案例。打开文件时会核对版本和内容，整个过程无需联网，也不会运行代码。'));
		const choose = dom.append(dialog, $<HTMLButtonElement>('button.case-open', { type: 'button' }, renderIcon(Codicon.folderOpened), '打开本地案例'));
		const input = dom.append(dialog, $<HTMLInputElement>('input', { type: 'file', accept: '.json', hidden: true }));
		const preview = dom.append(dialog, $('section.case-preview'));
		dom.append(preview, $('h3', undefined, '导出预览'), $('p', undefined, '相同检查 · 合成数据 v1'));
		dom.append(preview, $('p', undefined, '包含示例源码、输入选区、两份修改和检查结果。不会包含当前项目、会话或密钥。'));
		const details = dom.append(preview, $<HTMLDetailsElement>('details'));
		dom.append(details, $('summary', undefined, '查看完整 JSON'), $('pre', { tabindex: 0, 'aria-label': '导出内容' }, pagingCaseJson()));
		const status = dom.append(dialog, $('p.case-status', { role: 'status' }));
		const footer = dom.append(dialog, $('.case-actions'));
		const cancel = dom.append(footer, $('button', { type: 'button' }, '取消'));
		const save = dom.append(footer, $<HTMLButtonElement>('button.case-save', { type: 'button' }, '另存为 JSON…'));

		let epoch = 0;
		const busy = (value: boolean) => {
			save.disabled = choose.disabled = value;
			dialog.setAttribute('aria-busy', String(value));
		};
		const dismiss = () => {
			epoch++;
			dialog.close();
			trigger.focus();
		};
		this._register(dom.addDisposableListener(trigger, 'click', () => {
			details.open = false;
			status.textContent = '';
			busy(false);
			dialog.showModal();
			choose.focus();
		}));
		this._register(dom.addDisposableListener(dialog, 'keydown', (event: KeyboardEvent) => {
			event.stopPropagation();
			if (event.key === 'Escape') { event.preventDefault(); dismiss(); }
		}));
		this._register(dom.addDisposableListener(close, 'click', dismiss));
		this._register(dom.addDisposableListener(cancel, 'click', dismiss));
		this._register(dom.addDisposableListener(choose, 'click', () => input.click()));
		this._register(dom.addDisposableListener(input, 'change', async () => {
			const file = input.files?.[0];
			input.value = '';
			if (!file) { return; }
			const current = ++epoch;
			busy(true);
			try {
				if (file.size > MAX_PAGING_CASE_BYTES) { status.textContent = '文件过大。请选择内置案例导出的 JSON 文件。'; return; }
				const result = parsePagingCase(new Uint8Array(await file.arrayBuffer()));
				if (epoch !== current || !dialog.open) { return; }
				if (!result.ok) {
					status.textContent = result.reason === 'unsupported' ? '此版本暂不支持，请检查案例版本。' : '文件与内置案例不符，已停止打开。';
					return;
				}
				dismiss();
				showVerified();
			} catch {
				if (epoch === current) { status.textContent = '无法读取文件，请重新选择。'; }
			} finally {
				if (epoch === current) { busy(false); }
			}
		}));
		this._register(dom.addDisposableListener(save, 'click', async () => {
			const current = ++epoch;
			busy(true);
			status.textContent = '';
			try {
				const directory = await this.dialogs.defaultFilePath('file');
				if (current !== epoch || !dialog.open) { return; }
				const target = await this.dialogs.showSaveDialog({
					title: '保存离线案例', defaultUri: URI.joinPath(directory, 'ai-studio-paging-v1.json'),
					availableFileSystems: ['file'], filters: [{ name: 'JSON', extensions: ['json'] }],
				});
				if (current !== epoch || !dialog.open || !target) { return; }
				if (target.scheme !== 'file' || !/\.json$/i.test(target.path)) { status.textContent = '请选择本地的 .json 文件。'; return; }
				await this.files.createFile(target, VSBuffer.fromString(pagingCaseJson()), { overwrite: false });
				if (current === epoch) { status.textContent = '案例已保存。可在另一台设备上用「打开本地案例」查看。'; }
			} catch {
				if (current === epoch) { status.textContent = '无法新建文件，请换一个文件名或保存位置。'; }
			} finally {
				if (current === epoch) { busy(false); save.focus(); }
			}
		}));
		this._register(toDisposable(() => { epoch++; dialog.close(); }));
	}
}
