/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import type { DiffGroup } from '../../../../platform/ai/common/aiTypes.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import { auditKey, type AuditAction, type AuditApproval, type AuditEvent, type AuditScope } from '../../../../platform/ai/common/toolAudit.js';
import type { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';

const actionLabels: Record<AuditAction, string> = {
	requested: '已请求', approved: '已批准', denied: '已拒绝', started: '开始执行', completed: '已完成',
	failed: '执行失败', cancelled: '已取消', committed: '已写入', accepted: '已保留',
	reverted: '已撤销', restored: '已恢复', notRun: '未运行'
};
const approvalLabels: Record<AuditApproval, string> = { user: '用户确认', policy: '本机策略', explicit: '明确指令', review: '差异审查' };
const scopeLabels: Record<AuditScope, string> = { workspace: '工作区', isolated: '隔离目录', external: '外部工具' };

export function auditAction(event: AuditEvent): string {
	return event.action === 'committed' && event.tool === 'delete_file' ? '已删除' : actionLabels[event.action];
}

/** Never use a command argument, a session title or a stored relative label as a target.
 * Only a matching local diff in this session can supply a name. */
function fileLabel(path: string, workspace: IWorkspaceContextService): string | undefined {
	if (isSensitiveFile(path) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path)) { return undefined; }
	const uri = URI.file(path);
	const folder = workspace.getWorkspaceFolder(uri);
	const relative = folder && relativePath(folder.uri, uri);
	if (!relative || /[:\\]/.test(relative) || relative.split('/').some(part => !part || part === '.' || part === '..')) { return undefined; }
	const multiRoot = workspace.getWorkspace().folders.length > 1;
	if (multiRoot && (!folder.name || /[:\\/\p{Cc}\p{Cf}\u2028\u2029]/u.test(folder.name) || isSensitiveFile(folder.name))) { return undefined; }
	const label = multiRoot ? folder.name + ' / ' + relative : relative;
	if (/(?:\bsk-|\bgh[pousr]_|\bgithub_pat_)[a-z0-9_-]{8,}|\b[a-z_][a-z0-9_]*=/i.test(label)) { return undefined; }
	return label;
}

/** Call numbers and file aliases are local to the displayed session. Never send them
 * back to the tool runtime or display the underlying correlation keys. */
export function auditView(session: string, events: readonly AuditEvent[], groups: readonly DiffGroup[], requestIds: readonly string[], workspace: IWorkspaceContextService, selected?: string) {
	const turns = new Map(requestIds.map((id, index) => [auditKey(id), `第 ${index + 1} 轮`]));
	const sessionKey = auditKey(session);
	const files = new Map<string, string>();
	const hunks = new Map<string, number>();
	const calls = new Map<string, AuditEvent[]>();
	for (const event of events) {
		if (event.session !== sessionKey) { continue; }
		if (event.file && !files.has(event.file)) { files.set(event.file, `文件 ${files.size + 1}`); }
		if (event.hunk && !hunks.has(event.hunk)) { hunks.set(event.hunk, hunks.size + 1); }
		if (!turns.has(event.request)) { turns.set(event.request, `请求 ${turns.size + 1}`); }
		const call = calls.get(event.operation);
		if (call) { call.push(event); } else { calls.set(event.operation, [event]); }
	}
	for (const group of groups) {
		if (group.sessionId !== session) { continue; }
		for (const hunk of group.hunks) {
			const key = auditKey(hunk.filePath);
			if (!files.has(key)) { continue; }
			const label = fileLabel(hunk.filePath, workspace);
			if (label) { files.set(key, label); }
		}
	}
	// Two folders can share the same display name. Prefix the whole set in that
	// case, so even a literal filename matching a generated alias stays distinct.
	if (new Set(files.values()).size < files.size) {
		let ordinal = 0;
		for (const [key, label] of files) { files.set(key, `${++ordinal} · ${label}`); }
	}
	const file = selected && files.has(selected) ? selected : undefined;
	const operations = [...calls.values()].flatMap((call, index) => {
		if (file && !call.some(event => event.file === file)) { return []; }
		const first = call[0];
		return [{
			number: index + 1, key: first.sequence, turn: turns.get(first.request)!,
			scope: first.scope === 'external' && first.tool !== 'external' ? '工作区外文件' : scopeLabels[first.scope],
			events: file ? call.filter(event => !event.file || event.file === file) : call,
		}];
	}).sort((a, b) => b.events.at(-1)!.sequence - a.events.at(-1)!.sequence);
	const source = (event: AuditEvent) => [
		event.action === 'approved' && event.approval && approvalLabels[event.approval],
		event.hunk && `差异 ${hunks.get(event.hunk)}`,
	].filter(Boolean).join(' · ');
	return { operations, files, file, source };
}
