/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Schemas } from '../../../../../base/common/network.js';
import { isAbsolute } from '../../../../../base/common/path.js';
import { URI } from '../../../../../base/common/uri.js';
import { Range, type IRange } from '../../../../../editor/common/core/range.js';
import { isLocation } from '../../../../../editor/common/languages.js';
import type { ITextModel } from '../../../../../editor/common/model.js';
import { localize } from '../../../../../nls.js';
import type { InputSource } from '../../../../../platform/ai/common/inputRecord.js';
import { isSensitiveFile } from '../../../../../platform/ai/common/sensitiveFiles.js';
import { isStudioPdfRange, studioPdfLabel, type StudioPdfRange } from '../../../../../platform/ai/common/studioPdf.js';
import type { IFileService } from '../../../../../platform/files/common/files.js';
import { type IChatRequestFileEntry, type IChatRequestVariableEntry, OmittedState, toFileVariableEntry } from './chatVariableEntries.js';
import { MAX_STUDIO_ATTACHMENT_BYTES } from './studioSessionExcerpt.js';

export function isReadOnlyStudioSource(entry: IChatRequestVariableEntry): boolean {
	return !!entry.range || entry.kind === 'implicit'
		|| entry.kind === 'promptFile' && (entry.automaticallyAdded || !entry.isRoot)
		|| entry.kind === 'promptText' && entry.automaticallyAdded;
}

export function draftBudgetTitle(totalLimit: number): string {
	return localize('studio.draft.budget', '本轮资料 · 文本单项 {0} KiB · 合计 {1} KiB', MAX_STUDIO_ATTACHMENT_BYTES / 1024, totalLimit / 1024);
}

function amount(bytes: number): string {
	return bytes % 1024 === 0 ? localize('studio.draft.kib', '{0} KiB', bytes / 1024) : localize('studio.draft.bytes', '{0} 字节', bytes);
}

function previewStatus(entry: IChatRequestVariableEntry, source: InputSource | undefined, remaining: number, unavailable: boolean) {
	if (entry.omittedState === OmittedState.Full || entry.omittedState === OmittedState.ImageLimitExceeded) {
		return { warning: true, label: localize('studio.draft.omitted', '未加入 · 请减少附件或重新选择') };
	}
	if (unavailable) {
		return { warning: true, label: localize('studio.draft.unavailable', '暂时无法核对 · 请重新打开') };
	}
	if (!source) {
		return isReadOnlyStudioSource(entry)
			? { warning: false, label: localize('studio.draft.automatic', '由系统在请求时核对') }
			: { warning: true, label: localize('studio.draft.unsupported', '未加入 · 不支持此附件或已有相同项') };
	}
	if (source.pdf) {
		return { warning: source.treatment !== 'included' || !!source.pdf.error || source.pdf.pages.some(page => page.state !== 'text'), label: studioPdfLabel(source.pdf) };
	}
	if (source.treatment === 'path') {
		return { warning: entry.kind !== 'directory', label: localize('studio.draft.path', '仅路径') };
	}
	if (source.treatment === 'truncated') {
		return { warning: true, label: localize('studio.draft.truncated', '预计截断 · 仅保留开头 {0}', amount(source.bytes ?? 0)) };
	}
	if (source.treatment === 'omitted') {
		if (entry.kind === 'sessionReference' && !entry.excerpt) {
			return { warning: true, label: localize('studio.draft.noExcerpt', '未加入 · 请改用会话片段') };
		}
		if (entry.kind === 'image') {
			return { warning: true, label: localize('studio.draft.image', '未加入 · 请检查图片格式、大小和数量') };
		}
		if (remaining <= 0 && entry.kind !== 'directory') {
			return { warning: true, label: localize('studio.draft.full', '未加入 · 文本额度已满，请减少附件') };
		}
		if (entry.kind === 'sessionReference') {
			return { warning: true, label: localize('studio.draft.checkExcerpt', '未加入 · 请核对来源和剩余额度') };
		}
		if (remaining < 4 && entry.kind !== 'directory') {
			return { warning: true, label: localize('studio.draft.almostFull', '未加入 · 文本仅余 {0}，请减少附件', amount(remaining)) };
		}
		return { warning: true, label: localize('studio.draft.check', '未加入 · 请检查文件或选区') };
	}
	return { warning: false, label: localize('studio.draft.planned', '预计加入 {0}', amount(source.bytes ?? 0)) };
}

/** Keep only an estimate for this picker. Source indexes also preserve gaps for
 * automatic or unsupported entries that the explicit resolver does not examine. */
export function describeStudioDraft(entries: readonly IChatRequestVariableEntry[], totalLimit: number, sources: readonly InputSource[] | undefined) {
	const byIndex = new Map(sources?.map(source => [source.variable, source]));
	let used = 0;
	const rows = entries.map((entry, index) => {
		const source = byIndex.get(index);
		const row = previewStatus(entry, source, totalLimit - used, !sources);
		if (source && source.kind !== 'image') { used += source.bytes ?? 0; }
		return row;
	});
	return { rows, total: used > 0 ? localize('studio.draft.used', '预计使用文本 {0}', amount(used)) : undefined };
}

function isLocalTextFile(uri: URI): boolean {
	return uri.scheme === Schemas.file && !isSensitiveFile(uri.fsPath)
		&& !/\.(?:pdf|docx?|xlsx?|pptx?|zip|gz|7z|woff2?|ttf|mp[34]|mov|png|jpe?g|webp|gif|bmp|tiff|ico)$/i.test(uri.path);
}

export function fileSelectionTarget(entry: IChatRequestVariableEntry): { uri: URI; range?: IRange } | undefined {
	// 'entry.range' points into the typed prompt. Only the editor Location inside
	// the value can be changed without also editing the user's input.
	if (entry.kind !== 'file' || entry.range || (entry.omittedState !== undefined && entry.omittedState !== OmittedState.NotOmitted)) { return undefined; }
	const target = URI.isUri(entry.value) ? { uri: entry.value } : isLocation(entry.value) ? entry.value : undefined;
	return target && isLocalTextFile(target.uri) ? target : undefined;
}

export function canEditStudioFileSelection(entry: IChatRequestVariableEntry): boolean {
	return !!fileSelectionTarget(entry);
}

/** Only an explicit file attachment can opt into sending PDF pages. */
export function pdfSelectionTarget(entry: IChatRequestVariableEntry): (IChatRequestFileEntry & { readonly value: URI }) | undefined {
	if (entry.kind !== 'file' || entry.range || entry.omittedState || !URI.isUri(entry.value)) { return undefined; }
	const uri = entry.value;
	if (uri.scheme !== Schemas.file || uri.authority || uri.query || uri.fragment || !/\.pdf$/i.test(uri.path) || isSensitiveFile(uri.fsPath)) { return undefined; }
	return entry as IChatRequestFileEntry & { readonly value: URI };
}

/** Keep the file id and attachment order. Clearing the range restores the
 * original path-only entry, including its other provider-specific fields. */
export function revisePdfSelection(entry: IChatRequestVariableEntry, draft: readonly IChatRequestVariableEntry[], range: StudioPdfRange | undefined): IChatRequestFileEntry | undefined {
	const file = pdfSelectionTarget(entry);
	if (!file || !draft.includes(file) || (range !== undefined && !isStudioPdfRange(range))) { return undefined; }
	const { pdfRange: _previous, ...rest } = file;
	return range ? { ...rest, pdfRange: { start: range.start, end: range.end } } : rest;
}

/** Only compare known local sources. Folder membership, a filename alone or a
 * potential search hit is not evidence that the same file is still present. */
function attachmentFile(entry: IChatRequestVariableEntry): URI | undefined {
	if (entry.omittedState === OmittedState.Full || entry.omittedState === OmittedState.ImageLimitExceeded) { return undefined; }
	if (entry.kind === 'paste') { return entry.code ? entry.copiedFrom?.uri : undefined; }
	if (entry.kind === 'promptFile') { return entry.isRoot && !entry.automaticallyAdded ? entry.value : undefined; }
	if (entry.kind !== 'file') { return undefined; }
	const value = entry.value;
	return URI.isUri(value) ? value : isLocation(value) ? value.uri : typeof value === 'string' && isAbsolute(value) ? URI.file(value) : undefined;
}

export function remainingFileSourceNotice(removed: IChatRequestVariableEntry, remaining: readonly IChatRequestVariableEntry[], editor?: { uri: URI; hasSelection: boolean }): string | undefined {
	const file = attachmentFile(removed);
	if (!URI.isUri(file) || file.scheme !== Schemas.file || isSensitiveFile(file.fsPath)) { return undefined; }
	const matches = (uri?: URI) => uri?.scheme === Schemas.file && uri.fsPath === file.fsPath;
	const referenced = remaining.some(item => item.id !== removed.id && matches(attachmentFile(item)));
	const active = editor && matches(editor.uri);
	if (!referenced && !active) { return undefined; }
	const attachment = referenced ? localize('studio.source.remainingAttachment', '其他附件仍引用同一文件。') : '';
	const context = !active ? '' : editor.hasSelection
		? localize('studio.source.remainingSelection', '活动编辑器仍可能带入该文件的路径和选区前 200 个字符。')
		: localize('studio.source.remainingEditor', '活动编辑器仍可能带入该文件的路径和光标位置。');
	return localize('studio.source.removed', '已移除此项。') + attachment + context;
}

export async function resolveSelectionPath(files: Pick<IFileService, 'realpath'>, uri: URI): Promise<URI | undefined> {
	if (!isLocalTextFile(uri)) { return undefined; }
	const canonical = await files.realpath(uri);
	return canonical && isLocalTextFile(canonical) ? canonical : undefined;
}

export function inspectFileSelection(model: ITextModel, range: IRange | null | undefined) {
	if (!range) { return 'empty'; }
	if (![range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn].every(n => Number.isSafeInteger(n) && n > 0)
		|| !Range.equalsRange(range, Range.lift(range)) || !model.isValidRange(range)) { return 'invalid'; }
	if (Range.isEmpty(range)) { return 'empty'; }
	// Avoid materializing huge selections, including very long single lines.
	if (model.getValueLengthInRange(range) > MAX_STUDIO_ATTACHMENT_BYTES) { return 'overBudget'; }
	const text = model.getValueInRange(range);
	if (text.includes('\0')) { return 'binary'; }
	if (new TextEncoder().encode(text).length > MAX_STUDIO_ATTACHMENT_BYTES) { return 'overBudget'; }
	return 'valid';
}

/** Revalidate the source and the exact draft item before replacing it. A stale
 * picker must not reattach a removed item or overwrite a different selection. */
export function reviseFileSelection(entry: IChatRequestVariableEntry, draft: readonly IChatRequestVariableEntry[], canonical: URI, model: ITextModel, version: number, selection: IRange): IChatRequestFileEntry | 'duplicate' | undefined {
	const target = fileSelectionTarget(entry);
	if (!target || !draft.includes(entry) || !isLocalTextFile(canonical) || model.isDisposed() || model.getVersionId() !== version) { return undefined; }
	if (model.uri.toString() !== target.uri.toString() && model.uri.toString() !== canonical.toString()) { return undefined; }
	if (inspectFileSelection(model, selection) !== 'valid') { return undefined; }
	const replacement = toFileVariableEntry(target.uri, Range.lift(selection));
	return draft.some(item => item !== entry && item.id === replacement.id) ? 'duplicate' : replacement;
}
