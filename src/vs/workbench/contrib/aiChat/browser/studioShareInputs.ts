/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError, ExpectedError } from '../../../../base/common/errors.js';
import { hash } from '../../../../base/common/hash.js';
import { basename, isEqual } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { isLocation } from '../../../../editor/common/languages.js';
import type { IModelService } from '../../../../editor/common/services/model.js';
import { artifactDigest, localArtifactPath, validArtifactBytes } from '../../../../platform/ai/common/artifactVersions.js';
import { samePhysicalFile } from '../../../../platform/ai/common/physicalFile.js';
import type { InputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { deletedShareSource, shareText } from '../../../../platform/ai/common/shareDocument.js';
import type { IStudioArtifacts, StudioArtifact } from '../../../../platform/ai/common/studioArtifacts.js';
import { formatStudioPdfRange } from '../../../../platform/ai/common/studioPdf.js';
import type { StudioShareItem } from '../../../../platform/ai/common/studioShare.js';
import type { IFileService } from '../../../../platform/files/common/files.js';
import type { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import type { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import type { IChatRequestSessionReferenceVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { createWholeSessionReference, excerptDisplayRange, isPeerSession, MAX_STUDIO_SESSION_CHARS, readExcerptMessages, resolveSessionExcerpt, sessionWorkspaceName, type IStudioSessionSource } from '../../chat/common/attachments/studioSessionExcerpt.js';
import type { IChatService } from '../../chat/common/chatService/chatService.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { resolveStudioAttachments } from './studioAttachments.js';
import { restoreRetrySources, sameRetryVersion, type RetrySource } from './studioRetryDraft.js';

export interface SharePayload {
	readonly text: string;
	readonly image?: StudioShareItem['image'];
	readonly bytes?: number;
	readonly redacted?: boolean;
}

export interface ShareChoice {
	readonly kind: StudioShareItem['kind'];
	readonly label: string;
	readonly text?: string;
	readonly selected?: boolean;
	readonly bytes?: number;
	readonly issue?: string;
	readonly resource?: URI;
	readonly source?: string;
	readonly key?: string;
	readonly load?: (token: CancellationToken) => Promise<SharePayload>;
	readonly verify?: (token: CancellationToken) => Promise<void>;
	readonly related?: readonly string[];
}

/** Re-encode a single rendered frame to drop file metadata, additional frames
 * and embedded payloads. The user previews exactly this copy before saving. */
async function shareImage(bytes: VSBuffer, mime: string, token: CancellationToken): Promise<SharePayload> {
	const invalid = () => new ExpectedError('图片不可用或超过大小限制。');
	if (!validArtifactBytes('image', mime, bytes)) { throw invalid(); }
	const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes.buffer)], { type: mime }));
	try {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (Math.max(bitmap.width, bitmap.height) > 8192 || bitmap.width * bitmap.height > 16 * 1024 * 1024) { throw invalid(); }
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const context = canvas.getContext('2d');
		if (!context) { throw invalid(); }
		context.drawImage(bitmap, 0, 0);
		const png = await canvas.convertToBlob({ type: 'image/png' });
		if (png.size > 5 * 1024 * 1024) { throw invalid(); }
		const data = VSBuffer.wrap(new Uint8Array(await png.arrayBuffer()));
		return { text: '', bytes: data.byteLength, image: { mime: 'image/png', data } };
	} finally { bitmap.close(); }
}

export function artifactChoice(artifacts: IStudioArtifacts, item: StudioArtifact): ShareChoice {
	return {
		kind: 'artifact', label: item.name + ' · v' + item.version + (item.kind === 'image' ? ' · 静态图片' : ''), key: item.key, bytes: item.bytes,
		related: item.hunkId ? ['change:' + item.hunkId] : [],
		load: async token => {
			const data = await artifacts.read(item);
			return item.kind === 'image' ? shareImage(data, item.mime, token) : shareText(data.toString());
		},
		verify: async () => { await artifacts.read(item); },
	};
}

interface InputAccess {
	readonly files: IFileService;
	readonly copies: IWorkingCopyService;
	readonly models: IModelService;
	readonly workspace: IWorkspaceContextService;
}

function attachment({ entry, original }: RetrySource, label: string, host: InputAccess): ShareChoice {
	const failed = () => new ExpectedError('附件缺失或版本已变化，请取消选择或重新核对。');
	const base = { kind: 'attachment' as const, label, bytes: original?.bytes };
	if (!original || !entry || (original.treatment !== 'included' && original.treatment !== 'truncated') || !original.bytes) {
		return { ...base, issue: '缺少可验证的正文或仅引用了路径。' };
	}
	const uri = URI.isUri(entry.value) ? entry.value : isLocation(entry.value) ? entry.value.uri : undefined;
	const read = async (token: CancellationToken) => {
		if (uri) {
			const root = host.workspace.getWorkspaceFolder(uri);
			if (!localArtifactPath(uri) || !root || original.root !== hash(root.uri.toString()) || original.resource !== hash(uri.toString())
				|| !await samePhysicalFile(host.files, uri) || host.copies.isDirty(uri)) { throw failed(); }
		}
		if (entry.kind === 'image') {
			for (const { reference } of entry.references ?? []) {
				if (!URI.isUri(reference) || !localArtifactPath(reference) || !host.workspace.getWorkspaceFolder(reference)
					|| !await samePhysicalFile(host.files, reference) || !(await host.files.stat(reference)).isFile) { throw failed(); }
			}
		}
		let body: string | undefined;
		let verified = false;
		const result = await resolveStudioAttachments([entry], host.files, token,
			{ getModel: file => host.models.getModel(file), isDirty: file => host.copies.isDirty(file) },
			undefined, (current, file) => {
				if (file) { current.resource = hash(file.toString()); }
				verified = sameRetryVersion(original, current) && current.treatment !== 'omitted' && current.treatment !== 'path';
			}, undefined, undefined, value => { body = value; });
		if (!verified || token.isCancellationRequested) { throw failed(); }
		if (entry.kind === 'image' && entry.value instanceof Uint8Array && entry.value.byteLength === original.bytes && result.images[0]?.source) {
			return { data: VSBuffer.wrap(entry.value), mime: result.images[0].source.media_type };
		}
		if (!body || original.bytes === undefined) { throw failed(); }
		const encoded = VSBuffer.fromString(body);
		if (encoded.byteLength < original.bytes || original.treatment === 'included' && encoded.byteLength !== original.bytes) { throw failed(); }
		// Preserve the actual UTF-8 truncation budget, including earlier attachments in the turn.
		const data = encoded.slice(0, original.bytes);
		new TextDecoder('utf-8', { fatal: true }).decode(data.buffer);
		return { data, mime: undefined };
	};
	let digest: string | undefined;
	return {
		...base,
		load: async token => {
			const { data, mime } = await read(token);
			digest = await artifactDigest(data);
			return mime ? shareImage(data, mime, token) : shareText(data.toString());
		},
		verify: async token => {
			const { data } = await read(token);
			if (!digest || await artifactDigest(data) !== digest) { throw failed(); }
		},
	};
}

export function attachmentChoices(request: IChatRequestModel, record: InputRecord | undefined, host: InputAccess): ShareChoice[] {
	const entries = request.attachedContext ?? request.variableData.variables;
	const sources = record ? restoreRetrySources(request, record) : [];
	const choices: ShareChoice[] = [];
	for (const [index, entry] of entries.entries()) {
		if (!['file', 'image', 'paste', 'promptFile'].includes(entry.kind) || entry.kind === 'promptFile' && (entry.automaticallyAdded || !entry.isRoot)) { continue; }
		const source = sources.find(item => item.original?.variable === index);
		const title = entry.kind === 'paste' ? '粘贴的内容' : URI.isUri(entry.value) ? basename(entry.value)
			: isLocation(entry.value) ? basename(entry.value.uri) : entry.kind === 'image' ? '图片' : '文件';
		const label = title + (entry.kind === 'image' ? ' · 静态图片' : entry.kind === 'file' && entry.pdfRange ? ' · ' + formatStudioPdfRange(entry.pdfRange) + (source?.original?.treatment === 'truncated' ? ' · 部分正文' : '')
			: source?.original?.kind === 'selection' ? ' · 已选片段' : source?.original?.treatment === 'truncated' ? ' · 已读部分' : '');
		choices.push(source ? attachment(source, label, host) : { kind: 'attachment', label, issue: '找不到此附件的原始读取记录。' });
	}
	return choices;
}

/** The historical title can itself quote content outside the selected range.
 * Label the scope without reading a single source message until opt-in. */
export function referenceChoice(entry: IChatRequestSessionReferenceVariableEntry, chat: IChatService, current: URI, ordinal: number, plainText: IStudioSessionSource['plainText']): ShareChoice {
	const resource = entry.value;
	const whole = entry.whole === true && !entry.excerpt;
	const workspace = sessionWorkspaceName(entry) ?? '当前工作区';
	const source = workspace + ' · 会话 ' + ordinal + ' · ' + (whole ? '整个会话' : excerptDisplayRange(entry.name) ?? '选中片段');
	const owner = { current, chat, plainText };
	const permitted = () => !isEqual(current, resource) && !chat.isLocalSessionDeleted?.(resource)
		&& (!isPeerSession(resource) || !!chat.studioPeers?.includes(resource, entry.id) && !chat.studioPeers.isUnavailable(resource));
	const missing = () => new ExpectedError('来源不可用或原选段已改变，请重新检查来源。');
	return {
		kind: 'reference', label: '会话引用', resource, source: chat.isLocalSessionDeleted?.(resource) ? deletedShareSource : source,
		load: async token => {
			if (!permitted()) { throw missing(); }
			if (whole) {
				if ((await createWholeSessionReference(resource)).id !== entry.id) { throw missing(); }
				// Only direct visible messages. Nested references are separate scopes and
				// never authorize exporting their own attached bodies or files.
				const messages = await readExcerptMessages(owner, resource, token);
				if (!messages.length || !permitted()) { throw missing(); }
				let size = 0;
				const text = messages.map(message => {
					size += message.text.length;
					if (size > MAX_STUDIO_SESSION_CHARS) { throw new ExpectedError('引用内容过长，请改选较短的片段。'); }
					return '第 ' + message.turn + ' 轮 · ' + (message.role === 'user' ? '提问' : '回答') + '\n' + message.text;
				}).join('\n\n');
				return shareText(text);
			}
			const selection = await resolveSessionExcerpt(owner, entry, token, MAX_STUDIO_SESSION_CHARS * 4);
			if (!selection || selection === 'overBudget' || !permitted() || entry.id !== 'studio.sessionExcerpt.' + entry.excerpt?.digest) { throw missing(); }
			return shareText(selection.fragment);
		},
		verify: async () => { if (!permitted()) { throw missing(); } },
	};
}
