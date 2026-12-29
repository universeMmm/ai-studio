/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../../base/common/buffer.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError, ExpectedError, isCancellationError } from '../../../../base/common/errors.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, type IDisposable } from '../../../../base/common/lifecycle.js';
import { basename, dirname, extname, isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localArtifactPath } from '../../../../platform/ai/common/artifactVersions.js';
import { physicalFile } from '../../../../platform/ai/common/physicalFile.js';
import { buildShareDocument, deletedShareSource, redactShareText, shareText } from '../../../../platform/ai/common/shareDocument.js';
import { maxShareBytes } from '../../../../platform/ai/common/shareZip.js';
import type { StudioShareDraft, StudioShareFormat, StudioShareItem, StudioSharePhase } from '../../../../platform/ai/common/studioShare.js';
import type { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import type { IFileService } from '../../../../platform/files/common/files.js';
import type { IChatService } from '../../chat/common/chatService/chatService.js';
import type { ShareChoice } from './studioShareInputs.js';

interface Entry {
	readonly choice: ShareChoice;
	item: StudioShareItem;
}

export class StudioShareSelection extends Disposable implements StudioShareDraft {
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private readonly entries = new Map<string, Entry>();
	private revision = 0;
	private saving = false;
	invalid?: string;

	constructor(
		private readonly current: URI,
		private readonly chat: IChatService,
		private readonly files: IFileService,
		private readonly dialogs: IFileDialogService,
	) {
		super();
		this._register(chat.onDidDisposeSession(() => this.refreshDeletions()));
		if (chat.studioPeers) { this._register(chat.studioPeers.onDidInvalidate(() => this.refreshDeletions())); }
	}

	watch(listener: IDisposable): void { this._register(listener); }

	get items(): StudioShareItem[] { return Array.from(this.entries.values(), entry => entry.item); }

	invalidate(): void {
		if (this.invalid) { return; }
		this.invalid = '会话、工作区或权限已变化，请重新打开导出预览。';
		this.entries.clear();
		this.revision++;
		this.changed.fire();
	}

	addTurn(turn: number, choices: readonly ShareChoice[]): void {
		const ids = choices.map((_, index) => 'item-' + (this.entries.size + index + 1));
		const bindings = new Map<string, string | undefined>();
		for (const [i, choice] of choices.entries()) {
			if (choice.key) { bindings.set(choice.key, bindings.has(choice.key) ? undefined : ids[i]); }
		}
		const links = new Map<string, Set<string>>(ids.map(id => [id, new Set<string>()]));
		for (const [i, choice] of choices.entries()) {
			for (const key of choice.related ?? []) {
				const other = bindings.get(key);
				if (other && other !== ids[i]) { links.get(ids[i])!.add(other); links.get(other)!.add(ids[i]); }
			}
		}
		for (const [i, choice] of choices.entries()) {
			const id = ids[i];
			const tooLarge = choice.text !== undefined && choice.text.length > 8 * 1024 * 1024;
			const issue = tooLarge ? '正文超过 8 MiB，请缩小范围。' : choice.issue;
			const item: StudioShareItem = {
				id, turn, kind: choice.kind, label: redactShareText(choice.label),
				...shareText(tooLarge ? '' : choice.text ?? ''), ...(choice.bytes !== undefined && { bytes: choice.bytes }),
				links: [...links.get(id)!], source: choice.source && redactShareText(choice.source),
				selected: !issue && !!choice.selected, issue, disabled: !!issue,
			};
			this.entries.set(id, { choice, item });
		}
		this.refreshDeletions();
	}

	private refreshDeletions(): void {
		if (this.chat.isLocalSessionDeleted?.(this.current)) { this.invalidate(); return; }
		let changed = false;
		for (const entry of this.entries.values()) {
			const resource = entry.choice.resource;
			if (resource && entry.item.source !== deletedShareSource && this.chat.isLocalSessionDeleted?.(resource)
				|| entry.item.source === deletedShareSource && !entry.item.disabled) {
				entry.item = { id: entry.item.id, turn: entry.item.turn, kind: 'reference', label: '会话引用',
					text: '', source: deletedShareSource, disabled: true, selected: false };
				changed = true;
			}
		}
		if (changed) { this.revision++; this.changed.fire(); }
	}

	private check(token: CancellationToken, revision?: number): void {
		if (token.isCancellationRequested || this._store.isDisposed) { throw new CancellationError(); }
		this.refreshDeletions();
		if (this.invalid) { throw new ExpectedError(this.invalid); }
		if (revision !== undefined && revision !== this.revision) { throw new ExpectedError('来源或选择已发生变化，请核对预览后重新保存。'); }
	}

	async setSelected(id: string, selected: boolean, token: CancellationToken): Promise<void> {
		this.check(token);
		const entry = this.entries.get(id);
		if (!entry || entry.item.disabled || this.saving || selected === entry.item.selected) { return; }
		const before = entry.item;
		try {
			const data = entry.choice.load ? selected ? await entry.choice.load(token) : { text: '', image: undefined, bytes: entry.choice.bytes, redacted: false } : {};
			this.check(token);
			if (entry.item !== before || this.saving) { return; }
			entry.item = { ...before, ...data, issue: undefined, selected };
		} catch (error) {
			this.check(token);
			if (entry.item !== before || this.saving) { return; }
			const issue = error instanceof ExpectedError ? error.message : '无法读取此项，文件可能缺失或已变化。';
			entry.item = { ...before, selected: false, issue };
			throw new ExpectedError(before.label + ' · ' + issue);
		} finally {
			if (before !== entry.item) { this.revision++; this.changed.fire(); }
		}
	}

	private async verifyInputs(token: CancellationToken, revision: number): Promise<void> {
		for (const { item, choice } of this.entries.values()) {
			if (!item.selected || !choice.verify) { continue; }
			try { await choice.verify(token); }
			catch (error) {
				this.check(token, revision);
				const reason = error instanceof ExpectedError ? error.message : '文件缺失或无法读取。';
				throw new ExpectedError('第 ' + item.turn + ' 轮 · ' + item.label + ' · ' + reason + ' 请取消选择或重新核对。');
			}
			this.check(token, revision);
		}
	}

	private async write(target: URI, data: VSBuffer, revision: number, token: CancellationToken, progress: (phase: StudioSharePhase) => void): Promise<void> {
		const folder = await physicalFile(this.files, dirname(target));
		if (!folder || !localArtifactPath(folder) || await this.files.exists(target)) { throw new ExpectedError('请选择可写目录中的新文件名，已有文件不会被覆盖。'); }
		const output = URI.joinPath(folder, basename(target));
		const temp = URI.joinPath(folder, '.studio-' + generateUuid() + '.tmp');
		this.check(token, revision);
		progress('writing');
		let staged = false;
		try {
			await this.files.createFile(temp, data, { overwrite: false });
			staged = true;
			this.check(token, revision);
			progress('verifying');
			const copy = (await this.files.readFile(temp, { limits: { size: maxShareBytes } })).value;
			if (!copy.equals(data)) { throw new ExpectedError('文件写入不完整，未导出。'); }
			await this.verifyInputs(token, revision);
			this.check(token, revision);
			// Commit only a fully verified file. No partial target is ever offered to open.
			const stat = await this.files.move(temp, output, false);
			staged = false;
			try {
				this.check(token, revision);
				if (stat.size !== data.byteLength || !isEqual(await physicalFile(this.files, output), output)) { throw new ExpectedError('无法核对导出的文件。'); }
				this.check(token, revision);
			} catch (error) {
				// A late deletion or cancellation must not leave a revoked export. Never
				// remove a file another application replaced after our move.
				const current = await this.files.stat(output);
				if (current.etag === stat.etag && (await this.files.readFile(output, { limits: { size: maxShareBytes } })).value.equals(data)) {
					await this.files.del(output);
				}
				throw error;
			}
		} finally {
			if (staged) { await this.files.del(temp).catch(() => { throw new ExpectedError('无法清除导出临时文件，请检查目标目录。'); }); }
		}
	}

	async save(format: StudioShareFormat, token: CancellationToken, progress: (phase: StudioSharePhase) => void) {
		if (this.saving || !['html', 'zip'].includes(format)) { throw new ExpectedError('请等待当前导出结束。'); }
		this.check(token);
		this.saving = true;
		try {
			const directory = await this.dialogs.defaultFilePath('file');
			this.check(token);
			const target = await this.dialogs.showSaveDialog({
				title: '导出会话', defaultUri: URI.joinPath(directory, 'AI Studio 会话.' + format),
				availableFileSystems: ['file'], filters: [{ name: format === 'html' ? '离线可读记录' : '会话分享包', extensions: [format] }],
			});
			if (!target) { return undefined; }
			progress('preparing');
			this.check(token);
			if (!localArtifactPath(target) || extname(target).toLowerCase() !== '.' + format || basename(target).startsWith('.')) {
				throw new ExpectedError('请选择扩展名为 .' + format + ' 的本地文件。');
			}
			const revision = this.revision;
			const data = await buildShareDocument(this.items, format, token);
			this.check(token, revision);
			await this.verifyInputs(token, revision);
			await this.write(target, data, revision, token, progress);
			return { name: basename(target), bytes: data.byteLength };
		} catch (error) {
			if (isCancellationError(error) || error instanceof ExpectedError) { throw error; }
			throw new ExpectedError('未能完成导出。请检查目标目录、可用空间和文件名后重试。');
		} finally { this.saving = false; }
	}
}
