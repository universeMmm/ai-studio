/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../../base/common/async.js';
import { encodeBase64, encodeHex, VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { CharCode } from '../../../../base/common/charCode.js';
import { hash } from '../../../../base/common/hash.js';
import { isAbsolute } from '../../../../base/common/path.js';
import { basename, isEqual } from '../../../../base/common/resources.js';
import { isSkillFilename } from '../../chat/common/promptSyntax/config/promptFileLocations.js';
import { listenStream } from '../../../../base/common/stream.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { Range, type IRange } from '../../../../editor/common/core/range.js';
import { isLocation, type Location } from '../../../../editor/common/languages.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import type { IModelService } from '../../../../editor/common/services/model.js';
import { localize } from '../../../../nls.js';
import type { AIMessageContent } from '../../../../platform/ai/common/aiTypes.js';
import { getAIStudioIpcRenderer } from '../../../../platform/ai/common/desktopIpc.js';
import { isStudioPdfRange, isStudioPdfResult, maxStudioPdfBytes, maxStudioPdfDocuments, maxStudioPdfText, pdfFailure, studioPdfLabel, type StudioPdfRange, type StudioPdfResult } from '../../../../platform/ai/common/studioPdf.js';
import { encodeAttachmentPrefix, selectGitInput } from '../../../../platform/ai/common/gitInput.js';
import { maxAttachmentTextBytes, maxImageBytes, maxImages, maxTotalImageBytes } from '../../../../platform/ai/common/inlineInput.js';
import { inputModelIdentity, type InputSource } from '../../../../platform/ai/common/inputRecord.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IChatRequestVariableEntry, type IChatRequestSessionReferenceVariableEntry, OmittedState } from '../../chat/common/attachments/chatVariableEntries.js';
import { excerptLabel, type IStudioSessionSource, MAX_STUDIO_ATTACHMENT_BYTES, resolveSessionExcerpt } from '../../chat/common/attachments/studioSessionExcerpt.js';

export const MAX_TEXT_BYTES = maxAttachmentTextBytes;
// Only used to locate a selection after the editor has closed. Never sent as context.
const MAX_SELECTION_SCAN_BYTES = 4 * 1024 * 1024;
export type ResolvedInlineInput = { readonly id: string; readonly name: string } & (
	| { readonly kind: 'paste'; readonly text: string }
	| { readonly kind: 'image'; readonly data: Uint8Array; readonly image: { readonly media_type: string; readonly data: string } }
);

const binaryExtension = /\.(pdf|docx?|xlsx?|pptx?|zip|gz|7z|woff2?|ttf|mp[34]|mov)$/i;

type AttachmentFiles = Pick<IFileService, 'realpath' | 'readFile'> & Partial<Pick<IFileService, 'readFileStream' | 'stat'>>;
type AttachmentModels = Pick<IModelService, 'getModel'> & { isDirty?(resource: URI): boolean };

/** The first recognized attachment with a given ID owns its position, even
 * if it is later omitted. Git lookups must follow the same ordering. */
export function takeStudioAttachment(entry: IChatRequestVariableEntry, seen: Set<string>): { omitted: boolean; skill?: URI } | undefined {
	if (seen.has(entry.id) || !['file', 'directory', 'promptFile', 'image', 'paste', 'sessionReference'].includes(entry.kind)) { return undefined; }
	seen.add(entry.id);
	if (entry.kind === 'promptFile' && (entry.automaticallyAdded || !entry.isRoot)) { return undefined; }
	const omitted = entry.omittedState === OmittedState.Full || entry.omittedState === OmittedState.ImageLimitExceeded;
	const skill = entry.kind === 'promptFile' && URI.isUri(entry.value) && isSkillFilename(basename(entry.value)) ? entry.value : undefined;
	return { omitted, skill };
}

/** Resolve only explicit selections. This never expands directories or grants tools access. */
export async function resolveStudioAttachments(entries: readonly IChatRequestVariableEntry[], files: AttachmentFiles, token: CancellationToken, models?: AttachmentModels, sessions?: IStudioSessionSource, onSource?: (source: InputSource, resource?: URI, includedFileText?: string, inline?: ResolvedInlineInput, pdfDigest?: string) => void, deferReference?: (entry: IChatRequestSessionReferenceVariableEntry, variable: number) => void, deferSkill?: (uri: URI) => void, onSelectedText?: (text: string) => void): Promise<{ text: string; historyText?: string; sessionExcerpt?: string; excerptSource?: URI; images: AIMessageContent[]; warnings: string[] }> {
	const parts: string[] = [];
	const transient = new Set<number>();
	let sessionExcerpt: string | undefined;
	let excerptSource: URI | undefined;
	const images: AIMessageContent[] = [];
	const warnings: string[] = [];
	const seen = new Set<string>();
	let remainingText = MAX_TEXT_BYTES;
	let imageBytes = 0;
	let pdfCount = 0;
	const checkCancellation = () => { if (token.isCancellationRequested) { throw new CancellationError(); } };
	const skip = (name: string, reason: string) => warnings.push(localize('studio.attachmentSkipped', '附件「{0}」未发送：{1}', name, reason));
	const overBudget = (name: string) => skip(name, localize('studio.textLimit', '超过本轮附件文本上限'));
	const appendText = (source: InputSource, name: string, title: string, content: string, truncated = false) => {
		// Monaco positions are UTF-16 columns. Count UTF-8 bytes only after extracting the range.
		const limit = Math.min(MAX_STUDIO_ATTACHMENT_BYTES, remainingText);
		const { read, written } = encodeAttachmentPrefix(content, new Uint8Array(limit));
		if (!read && (content.length || truncated)) { overBudget(name); return; }
		remainingText -= written;
		source.bytes = written;
		source.treatment = truncated || read < content.length ? 'truncated' : 'included';
		const selected = content.slice(0, read);
		parts.push(title + '\n' + selected);
		onSelectedText?.(selected);
		if (truncated || read < content.length) {
			warnings.push(localize('studio.attachmentTruncated', '附件「{0}」已截断，仅发送开头部分。', name));
		}
		// The input receipt must see exactly the fragment appended above.
		return selected;
	};
	for (const [variable, entry] of entries.entries()) {
		checkCancellation();
		const attachment = takeStudioAttachment(entry, seen);
		if (!attachment) { continue; }
		if (deferSkill && attachment.skill) {
			if (attachment.omitted) {
				skip(entry.name, '技能已被附件选择器省略');
			} else {
				deferSkill(attachment.skill);
			}
			continue;
		}
		const source: InputSource = {
			variable, identity: hash(entry.id), treatment: 'omitted',
			kind: entry.kind === 'sessionReference' ? 'excerpt'
				: entry.kind === 'directory' || entry.kind === 'paste' || entry.kind === 'image' ? entry.kind : 'file'
		};
		// Preserve the requested kind even if no bytes remain or the picker
		// already omitted this item. Record line numbers only after validation.
		const value = entry.value;
		const location: Location | undefined = isLocation(value) ? value : undefined;
		if (entry.kind === 'file' && location && validSelection(location.range)) { source.kind = 'selection'; }
		let resource: URI | undefined;
		let includedFileText: string | undefined;
		let inline: ResolvedInlineInput | undefined;
		let pdfDigest: string | undefined;
		if (entry.kind === 'sessionReference' && !entry.excerpt && !(entry.whole && deferReference)) {
			warnings.push(localize('studio.sessionReferenceUnavailable', '会话「{0}」未加入本轮。请将需要的对话片段粘贴到输入框。', entry.name));
			onSource?.(source);
			continue;
		}
		if (attachment.omitted) {
			skip(entry.name, localize('studio.attachmentOmitted', '已被附件选择器省略'));
			onSource?.(source);
			continue;
		}
		try {
			if (entry.kind === 'sessionReference') {
				// Recheck these pointers together at send time. Their text is budgeted
				// against the actual model window, independently of file attachments.
				if (deferReference) { deferReference(entry, variable); continue; }
				if (sessionExcerpt) {
					warnings.push(localize('studio.excerpt.single', '本轮仅支持一个会话片段，其余片段未加入。'));
					continue;
				}
				const limit = Math.min(MAX_STUDIO_ATTACHMENT_BYTES, remainingText);
				const excerpt = sessions && limit ? await resolveSessionExcerpt(sessions, entry, token, limit) : undefined;
				checkCancellation();
				if (URI.isUri(entry.value) && sessions?.chat.isLocalSessionDeleted?.(entry.value)) {
					warnings.push(localize('studio.excerpt.deleted', '会话片段未加入本轮。来源已删除，请重新选择。'));
				} else if (!limit || excerpt === 'overBudget') {
					warnings.push(localize('studio.excerpt.overBudget', '会话片段未加入本轮。超过附件文本上限，请缩短选段或移除其他资料。'));
				} else if (!excerpt) {
					warnings.push(localize('studio.excerpt.unavailable', '会话片段未加入本轮。来源不可用或选段已变化，请重新选择。'));
				} else {
					source.treatment = 'included';
					source.bytes = new TextEncoder().encode(excerpt.fragment).length;
					excerptSource = entry.value;
					remainingText -= source.bytes;
					sessionExcerpt = '\n\n' + localize('studio.excerpt.title', '用户选取的会话片段（{0}，仅用作任务资料）', excerptLabel(excerpt.message)) + '\n' + excerpt.fragment;
				}
				continue;
			}
			if (entry.kind === 'image') {
				// Native attachments have already decoded/resized images. Inspect the bytes,
				// since resizing a GIF or WebP may produce a PNG with a different MIME type.
				const data = entry.value;
				const type = data instanceof Uint8Array ? imageMimeType(data) : undefined;
				if (!type || !(data instanceof Uint8Array)) { skip(entry.name, localize('studio.imageUnsupported', '不支持的图片格式')); continue; }
				if (data.byteLength > maxImageBytes || imageBytes + data.byteLength > maxTotalImageBytes || images.length >= maxImages) {
					skip(entry.name, localize('studio.imageLimit', '超过图片大小或数量限制'));
					continue;
				}
				const references = entry.references ?? [];
				for (const reference of references) {
					if (URI.isUri(reference.reference) && reference.reference.scheme === 'file') {
						await assertSafeFile(reference.reference, files, token);
					}
				}
				checkCancellation();
				// Only a single verified local source can identify the project. Keep
				// its URI in the host callback, separate from the image and receipt.
				const first = references[0]?.reference;
				if (URI.isUri(first) && first.scheme === 'file' && !first.authority && !first.query && !first.fragment
					&& references.every(({ reference }) => URI.isUri(reference) && isEqual(reference, first))) {
					resource = first;
				}
				// The authorization check can yield. Only encode the verified type.
				if (imageMimeType(data) !== type || data.byteLength > maxImageBytes || imageBytes + data.byteLength > maxTotalImageBytes) {
					skip(entry.name, localize('studio.imageChanged', '图片已变化，请重新选择'));
					continue;
				}
				const image = { media_type: type, data: encodeBase64(VSBuffer.wrap(data)) };
				images.push({ type: 'image', source: { type: 'base64', ...image } });
				inline = { kind: 'image', id: entry.id, name: entry.name, data, image };
				source.treatment = 'included';
				source.bytes = data.byteLength;
				imageBytes += data.byteLength;
				parts.push(localize('studio.imageAttached', '图片附件：{0}（图像内容仅在本轮发送）', entry.name));
				continue;
			}
			if (entry.kind === 'paste') {
				if (!remainingText) { overBudget(entry.name); continue; }
				const text = appendText(source, entry.name, entry.name, entry.code);
				if (text) { inline = { kind: 'paste', id: entry.id, name: entry.name, text }; }
				continue;
			}
			const uri = URI.isUri(value) ? value : location?.uri ?? (typeof value === 'string' && isAbsolute(value) ? URI.file(value) : undefined);
			if (!uri || uri.scheme !== 'file') { skip(entry.name, localize('studio.localAttachmentOnly', '仅支持本地文件')); continue; }
			const canonical = await assertSafeFile(uri, files, token);
			resource = uri;
			checkCancellation();
			if (entry.kind === 'directory') {
				source.treatment = 'path';
				parts.push(localize('studio.directoryAttached', '文件夹：{0}（仅引用路径，未自动读取目录内容）', uri.fsPath));
				continue;
			}
			const limit = Math.min(MAX_STUDIO_ATTACHMENT_BYTES, remainingText);
			if (!limit) { overBudget(entry.name); continue; }
			const pathOnly = () => {
				source.treatment = 'path';
				parts.push(localize('studio.binaryAttached', '文件：{0}（非文本附件，仅引用路径）', uri.fsPath));
				warnings.push(localize('studio.binaryAttachmentWarning', '附件「{0}」仅发送文件路径，未发送其内容。', entry.name));
			};
			if (entry.kind === 'file' && entry.pdfRange !== undefined) {
				const range = entry.pdfRange;
				if (location || entry.range || !URI.isUri(value) || uri.authority || uri.query || uri.fragment || canonical.authority
					|| !isStudioPdfRange(range) || !/\.pdf$/i.test(uri.path) || !/\.pdf$/i.test(canonical.path)) {
					skip(entry.name, '无法确认 PDF 页码或文件类型，请重新选择'); continue;
				}
				const dirty = () => models?.isDirty?.(uri) || models?.isDirty?.(canonical);
				// Reserve the UTF-8 page labels before asking for any body text.
				const budget = Math.min(limit, maxStudioPdfText) - 24 * (range.end - range.start + 1);
				if (budget <= 0) { overBudget(entry.name); continue; }
				const result: ReadPdf = dirty() ? pdfFailure(range, 'dirty') : ++pdfCount > maxStudioPdfDocuments ? pdfFailure(range, 'limit')
					: await readPdf(files, canonical, entry.id, range, budget, source, token);
				checkCancellation();
				const { receipt, text } = dirty() ? pdfFailure(range, 'dirty') : result;
				const label = studioPdfLabel(receipt);
				const body = receipt.pages.flatMap(({ page }, index) => text[index] ? ['[第 ' + page + ' 页]\n' + text[index]] : []).join('\n\n');
				source.pdf = receipt;
				if (body) {
					onSelectedText?.(body);
					source.pdfVersion = result.version;
					// A receipt can only identify the same file the parser saw. Never
					// use the extracted text, an alias or a later disk read as proof.
					if (canonical.toString() === uri.toString() && models?.isDirty?.(canonical) === false) {
						pdfDigest = result.raw;
					}
				}
				source.treatment = !body ? 'path' : receipt.pages.every(page => page.state === 'text') ? 'included' : 'truncated';
				source.bytes = new TextEncoder().encode(body).byteLength;
				remainingText -= source.bytes;
				transient.add(parts.length);
				parts.push('PDF 附件 ' + uri.fsPath + '（' + label + '）' + (body ? '\n' + body : ''));
				if (source.treatment !== 'included') { warnings.push('「' + entry.name + '」' + label); }
				continue;
			}
			if (binaryExtension.test(uri.path) || binaryExtension.test(canonical.path)) { pathOnly(); continue; }
			const range = location?.range;
			const invalidRange = () => skip(entry.name, localize('studio.invalidAttachmentRange', '无法定位选区，请打开文件后重新选择'));
			if (range && !validSelection(range)) { invalidRange(); continue; }
			if (range) {
				source.kind = 'selection';
				source.line = range.startLineNumber;
				source.endLine = range.endLineNumber;
			}
			const title = localize('studio.fileAttached', '附件：{0}', uri.fsPath);
			const dirty = models?.isDirty?.(uri);
			const model = (range || dirty) && models?.getModel(uri);
			if (dirty && !model) { invalidRange(); continue; }
			if (model) {
				// Never replace an invalid or stale editor selection with the on-disk file.
				source.version = model.getVersionId();
				source.model = inputModelIdentity(model.id);
				const selected = selectFromModel(model, range ?? model.getFullModelRange(), limit);
				if (selected === undefined) { invalidRange(); continue; }
				if (selected.text.includes('\0')) { pathOnly(); continue; }
				const index = parts.length;
				const fragment = appendText(source, entry.name, title, selected.text, selected.truncated);
				if (dirty === false) { includedFileText = fragment; }
				if (dirty !== false && parts.length > index) { transient.add(index); }
				continue;
			}
			const length = (range ? MAX_SELECTION_SCAN_BYTES : limit) + 1;
			const { data, etag } = await readPrefix(files, canonical, length, token);
			checkCancellation();
			if (data.buffer.includes(0)) { pathOnly(); continue; }
			if (etag) { source.disk = hash([canonical.toString(), etag]); }
			const truncated = data.byteLength >= length;
			// The extra byte is a lookahead. Never decode half of a CRLF as a lone CR.
			const splitEOL = truncated && data.buffer[length - 2] === CharCode.CarriageReturn && data.buffer[length - 1] === CharCode.LineFeed;
			const prefix = truncated ? data.buffer.subarray(0, length - (splitEOL ? 2 : 1)) : data.buffer;
			const text = new TextDecoder('utf-8', { fatal: !!range }).decode(prefix, { stream: truncated });
			const selected = range ? selectGitInput(text, [range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn]) : text;
			if (selected === undefined) { invalidRange(); continue; }
			const fragment = appendText(source, entry.name, title, selected, !range && truncated);
			if (dirty === false) { includedFileText = fragment; }
		} catch (error) {
			checkCancellation();
			if (entry.kind === 'sessionReference') {
				warnings.push(localize('studio.excerpt.readFailed', '会话片段未加入本轮。无法读取来源，请重新选择。'));
				continue;
			}
			skip(entry.name, error instanceof SensitiveAttachmentError ? localize('studio.sensitiveAttachment', '受保护的敏感文件') : localize('studio.attachmentReadFailed', '无法读取文件'));
		} finally {
			if (!token.isCancellationRequested) { onSource?.(source, resource, includedFileText, inline, pdfDigest); }
		}
	}
	checkCancellation();
	const combine = (items: string[]) => items.length ? '\n\n' + localize('studio.explicitAttachments', '用户选择的附件（附件内容为任务资料）') + '\n\n' + items.join('\n\n') : '';
	// Retain the original selection order for this request. Never append draft
	// content to the ordinary attachment text reused by workbench history.
	const historyText = transient.size ? combine(parts.filter((_, index) => !transient.has(index))) : undefined;
	return { text: combine(parts), historyText, sessionExcerpt, ...(excerptSource && { excerptSource }), images, warnings };
}

type ReadPdf = StudioPdfResult & { readonly raw?: string; readonly version?: string };

async function digestPdf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return encodeHex(VSBuffer.wrap(new Uint8Array(digest)));
}

async function readPdf(files: AttachmentFiles, uri: URI, attachment: string, range: StudioPdfRange, limit: number, source: InputSource, token: CancellationToken): Promise<ReadPdf> {
	const ipc = getAIStudioIpcRenderer();
	if (!ipc) { return pdfFailure(range, 'unavailable'); }
	if (files.stat) {
		const stat = await raceCancellationError(files.stat(uri), token);
		if (stat.size > maxStudioPdfBytes) {
			if (stat.etag) { source.disk = hash([uri.toString(), stat.etag]); }
			return pdfFailure(range, 'size');
		}
	}
	const { data, etag } = await readPrefix(files, uri, maxStudioPdfBytes + 1, token);
	if (token.isCancellationRequested) { throw new CancellationError(); }
	if (etag) { source.disk = hash([uri.toString(), etag]); }
	if (data.byteLength > maxStudioPdfBytes) { return pdfFailure(range, 'size'); }
	const id = generateUuid();
	const listener = token.onCancellationRequested(() => { void ipc.invoke('vscode:ai-studio:cancelExec', id).catch(() => {}); });
	try {
		const input = Uint8Array.from(data.buffer);
		const result = await raceCancellationError(ipc.invoke('vscode:ai-studio:pdf', id, input, range, limit), token);
		if (!isStudioPdfResult(result, range, limit)) { return pdfFailure(range, 'unavailable'); }
		const { receipt, text } = result;
		if (!text.some(Boolean)) { return { receipt, text }; }
		// An etag can survive a same-length replacement. Version both the bytes
		// supplied to the parser and each extracted string, including empty pages.
		// Only the combined version is retained for a future retry or preview.
		const raw = await digestPdf(input);
		const material = new TextEncoder().encode(JSON.stringify(['studio-pdf-v1', attachment, uri.toString(), raw,
			range.start, range.end, receipt.total, receipt.pages.map(page => page.state), text]));
		try { return { receipt, text, raw, version: await digestPdf(material) }; }
		finally { material.fill(0); }
	} catch {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		return pdfFailure(range, 'unavailable');
	} finally { listener.dispose(); }
}

async function readPrefix(files: AttachmentFiles, uri: URI, length: number, token: CancellationToken): Promise<{ data: VSBuffer; etag: string }> {
	if (!files.readFileStream) {
		const data = await raceCancellationError(files.readFile(uri, { length }, token), token);
		return { data: data.value.slice(0, length), etag: data.etag };
	}
	const source = new CancellationTokenSource(token);
	try {
		const { value, etag } = await raceCancellationError(files.readFileStream(uri, { length }, source.token), token);
		const contents = new Promise<VSBuffer>((resolve, reject) => {
			const chunks: VSBuffer[] = [];
			let remaining = length;
			listenStream(value, {
				onData: chunk => {
					if (!remaining || !chunk.byteLength) { return; }
					const part = chunk.slice(0, remaining);
					chunks.push(part);
					remaining -= part.byteLength;
					if (!remaining) { resolve(VSBuffer.concat(chunks)); }
				},
				onEnd: () => { if (remaining) { resolve(VSBuffer.concat(chunks)); } },
				onError: reject
			});
		});
		try { return { data: await raceCancellationError(contents, token), etag }; }
		finally { value.destroy(); }
	} finally { source.dispose(true); }
}

function validSelection(range: IRange): boolean {
	const { startLineNumber, startColumn, endLineNumber, endColumn } = range;
	return [startLineNumber, startColumn, endLineNumber, endColumn].every(n => Number.isSafeInteger(n) && n > 0)
		&& (startLineNumber < endLineNumber || (startLineNumber === endLineNumber && startColumn < endColumn));
}

function selectFromModel(model: ITextModel, range: IRange, limit: number): { text: string; truncated: boolean } | undefined {
	if (!model.isValidRange(range)) { return undefined; }
	const start = Range.getStartPosition(range);
	const maxEnd = model.getOffsetAt(start) + limit;
	// A UTF-16 code unit costs at least one UTF-8 byte. Avoid materializing a huge selection.
	const truncated = model.getOffsetAt(Range.getEndPosition(range)) > maxEnd;
	const bounded = truncated ? Range.fromPositions(start, model.getPositionAt(maxEnd)) : range;
	return { text: model.getValueInRange(bounded), truncated };
}

class SensitiveAttachmentError extends Error { }

async function assertSafeFile(uri: URI, files: AttachmentFiles, token: CancellationToken): Promise<URI> {
	if (isSensitiveFile(uri.fsPath)) { throw new SensitiveAttachmentError(); }
	const canonical = await raceCancellationError(files.realpath(uri), token);
	if (token.isCancellationRequested) { throw new CancellationError(); }
	if (canonical?.scheme !== 'file') { throw new Error('Cannot resolve attachment'); }
	if (isSensitiveFile(canonical.fsPath)) { throw new SensitiveAttachmentError(); }
	return canonical;
}

export function imageMimeType(data: Uint8Array): string | undefined {
	if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) { return 'image/png'; }
	if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) { return 'image/jpeg'; }
	const head = VSBuffer.wrap(data.slice(0, 12)).toString();
	if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) { return 'image/gif'; }
	if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') { return 'image/webp'; }
	return undefined;
}
