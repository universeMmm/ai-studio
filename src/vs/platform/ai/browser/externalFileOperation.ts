/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import { VSBuffer } from '../../../base/common/buffer.js';
import { isAbsolute, normalize } from '../../../base/common/path.js';
import { isWindows } from '../../../base/common/platform.js';
import { hasKey } from '../../../base/common/types.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { getAIStudioIpcRenderer } from '../common/desktopIpc.js';
import type { ExternalFileRequest, ExternalFileResult, ExternalFileTarget } from '../common/externalFileAccess.js';
import { nativeFileLimit } from '../common/nativeFileRequest.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { isWindowsFileRoot } from '../common/windowsFilePath.js';
import { type IStudioFileEdits, StudioFileDenied } from './studioFileEdits.js';

interface ExternalFileOptions {
	readonly signal?: AbortSignal;
	readonly check: () => void;
	readonly audit?: (action: 'requested' | 'approved' | 'started') => void;
	readonly update?: (before: string, identity: string) => string;
}

function failure(result: Extract<ExternalFileResult, { ok: false }>): never {
	switch (result.reason) {
		case 'incomplete': throw new Error('文件操作未完整完成，请检查目标文件。' + (result.recovery ? '恢复材料位于 ' + result.recovery : ''));
		case 'identityChanged':
		case 'versionChanged': throw new StudioFileDenied('外部文件或其目录已变化，本次授权已失效。');
		case 'expired': throw new StudioFileDenied('外部文件授权已过期，请重新发起。');
		case 'cancelled': throw new StudioFileDenied('已取消本次外部文件请求。');
		case 'tooLarge': throw new StudioFileDenied('外部文件超过 16 MiB，未执行操作。');
		case 'unsupported': throw new StudioFileDenied('当前环境无法验证外部文件。');
		default: throw new StudioFileDenied('无法授权此次访问。仅支持已有的普通文件，请检查绝对路径和访问权限。');
	}
}

/** The only bridge for external files. Neither the ticket nor any returned
 * bytes belong in the workspace's file cache, review archive or index. */
export async function externalFileOperation(host: IStudioFileEdits, target: ExternalFileTarget, options: ExternalFileOptions) {
	target = Object.freeze({ ...target });
	const lifetime = new AbortController();
	const watch = host.watchExternalSession?.(target.sessionId, () => lifetime.abort());
	try {
		return await performAccess(host, target, { ...options, signal: options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal });
	} finally {
		watch?.dispose();
	}
}

async function performAccess(host: IStudioFileEdits, target: ExternalFileTarget, options: ExternalFileOptions) {
	const { update } = options;
	const ipc = getAIStudioIpcRenderer();
	const path = target.path;
	if (!host.useNative || !host.requestExternalAccess || !ipc || !isAbsolute(path) || normalize(path) !== path
		|| (isWindows ? path.length === 3 || !isWindowsFileRoot(path) : /[\\\p{Cc}\p{Cf}\u2028\u2029]/u.test(path))
		|| isSensitiveFile(path)
		|| (target.tool === 'read_file') !== !update) {
		throw new StudioFileDenied('当前请求不能访问工作区外的文件。');
	}
	const uri = URI.file(path);
	const deadline = new AbortController();
	const signal = options.signal ? AbortSignal.any([deadline.signal, options.signal]) : deadline.signal;
	let expiry: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const check = () => {
		if (deadline.signal.aborted || expiry !== undefined && Date.now() >= expiry) { failure({ ok: false, reason: 'expired' }); }
		if (signal.aborted || !host.isExternalSessionCurrent?.(target.sessionId)) { failure({ ok: false, reason: 'cancelled' }); }
		options.check();
	};
	const invoke = async (request: ExternalFileRequest) => {
		check();
		const id = generateUuid();
		const cancel = () => void ipc.invoke('vscode:ai-studio:cancelExec', id).catch(() => {});
		signal.addEventListener('abort', cancel, { once: true });
		try {
			const result = await ipc.invoke<ExternalFileResult>('vscode:ai-studio:externalFile', id, request);
			if (!result.ok) { failure(result); }
			return result;
		} finally {
			signal.removeEventListener('abort', cancel);
		}
	};
	const prepared = await invoke({ kind: 'prepare', target });
	if (!hasKey(prepared, { ticket: true })) { throw new StudioFileDenied('无法核对外部文件。'); }
	const { ticket, expiresAt } = prepared;
	let consumed = false;
	try {
		expiry = expiresAt;
		check();
		timer = setTimeout(() => deadline.abort(), Math.max(0, expiresAt - Date.now()));
		options.audit?.('requested');
		const allowed = await host.requestExternalAccess(target, expiresAt, signal);
		check();
		if (!allowed) { throw new StudioFileDenied('未获允许或已撤销，本次未访问外部文件。'); }
		options.audit?.('approved');
		const ensureSaved = () => {
			check();
			if (host.isDirty(uri, [])) { throw new StudioFileDenied('外部文件含未保存的编辑，请先保存再重新授权。'); }
		};
		ensureSaved();
		options.audit?.('started');
		const read = await invoke({ kind: 'read', target, ticket });
		if (hasKey(read, { ticket: true })) { throw new StudioFileDenied('无法核对外部文件版本。'); }
		consumed = !update;
		ensureSaved();
		const before = VSBuffer.wrap(read.bytes);
		if (!update) { return { before, identity: read.identity }; }
		const current = externalText(before);
		const after = update(current, read.identity);
		if (typeof after !== 'string' || !after.isWellFormed() || after.includes('\0') || VSBuffer.fromString(after).byteLength > nativeFileLimit) {
			throw new StudioFileDenied('仅支持不超过 16 MiB 的 UTF-8 文本修改。');
		}
		if (after === current) { return { before, identity: read.identity }; }
		const approved = await host.review(Object.freeze({ uri, before: current, after, dirty: false, refreshed: false }), signal);
		ensureSaved();
		if (!approved) { throw new StudioFileDenied('已取消差异，未写入外部文件。'); }
		const committed = await invoke({ kind: 'commit', target, ticket, bytes: VSBuffer.fromString(after).buffer });
		// A completed write always needs a review record, even if Stop raced it.
		consumed = true;
		if (hasKey(committed, { ticket: true })) { throw new Error('无法核对外部文件写入结果。'); }
		return { before, after, identity: committed.identity };
	} finally {
		clearTimeout(timer);
		if (!consumed) {
			await ipc.invoke('vscode:ai-studio:externalFile', generateUuid(), { kind: 'cancel', target, ticket }).catch(() => {});
		}
	}
}

export function externalText(bytes: VSBuffer): string {
	const text = bytes.toString();
	if (text.includes('\0') || !VSBuffer.fromString(text).equals(bytes)) { throw new StudioFileDenied('外部文件不是可无损读取的 UTF-8 文本。'); }
	return text;
}
