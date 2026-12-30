/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { basename } from '../../../../base/common/resources.js';
import type { AgentRunResult, AgentRunStatus } from '../../../../platform/ai/common/agentRunResult.js';
import type { DiffHunk } from '../../../../platform/ai/common/aiTypes.js';
import { readRunSummary } from '../../../../platform/ai/common/runSummary.js';
import { shareText } from '../../../../platform/ai/common/shareDocument.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import type { IStudioArtifacts } from '../../../../platform/ai/common/studioArtifacts.js';
import { auditKey, type AuditEvent } from '../../../../platform/ai/common/toolAudit.js';
import type { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import type { IDiffStore } from '../../aiDiffApply/browser/diffStore.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { readShareHistory, shareCheckText, summarizeShareHistory } from './studioShareHistory.js';
import { artifactChoice, type ShareChoice } from './studioShareInputs.js';
import { studioToolLabel } from './studioToolLabels.js';

const statusText: Record<AgentRunStatus, string> = { success: '已完成', cancelled: '已取消', partial: '部分完成', failed: '执行失败', unknown: '结果未核实' };
const outcomes = { success: '调用完成', error: '调用失败', denied: '已拒绝', cancelled: '已取消', unknown: '结果未核实' };
const scopes = { workspace: '当前工作区', isolated: '隔离目录', external: '外部工具或文件' };
const approvals = { user: '用户确认', policy: '本机策略', explicit: '明确指令', review: '差异审查' };

export function visibleShareTurn(request: IChatRequestModel): boolean {
	return !request.isSystemInitiated && !request.shouldBeRemovedOnSend && !request.shouldBeBlocked.get()
		&& !request.response?.shouldBeRemovedOnSend && !request.response?.shouldBeBlocked.get();
}

function shareChange(hunk: DiffHunk, events: readonly AuditEvent[], workspace: IWorkspaceContextService): ShareChoice | undefined {
	if (hunk.external || hunk.editorModel || isSensitiveFile(hunk.filePath)) { return undefined; }
	const file = URI.file(hunk.filePath);
	if (!workspace.getWorkspaceFolder(file) || file.authority) { return undefined; }
	const key = auditKey(hunk.id);
	const history = events.filter(e => e.hunk === key && e.file === auditKey(hunk.filePath));
	const rolledBack = history.some(e => e.action === 'reverted' || e.action === 'restored');
	const state = hunk.status === 'accepted' ? '已保留' : hunk.status === 'applied' ? '待审查' : rolledBack ? '已撤销' : '已拒绝，恢复结果未核实';
	const operation = hunk.kind === 'delete' ? '删除' : hunk.kind === 'create' ? '新增' : '修改';
	const call = history.find(e => e.action === 'committed')?.call;
	const label = basename(file) + ' · ' + operation + ' · ' + state;
	if (hunk.originalText.length + hunk.modifiedText.length > 4 * 1024 * 1024) {
		return { kind: 'diff', label, issue: '差异过大，无法完整预览。' };
	}
	const lines = (value: string, sign: string) => value ? sign + value.replace(/\r\n?/g, '\n').replace(/\n/g, '\n' + sign) : '';
	// Freeze this version, but only expand and redact both sides on explicit selection.
	const { originalText, modifiedText, modifiedStartLine } = hunk;
	return {
		kind: 'diff', label, key: 'change:' + hunk.id, related: call ? ['call:' + call] : [],
		load: async () => shareText([`第 ${modifiedStartLine} 行 · ${state}`, lines(originalText, '− '), lines(modifiedText, '+ ')].filter(Boolean).join('\n')),
	};
}

/** Build a display-only projection from matching visible native messages,
 * reviewed edits and counts. Never serialize an entire chat or tool object. */
export function turnChoices(request: IChatRequestModel, run: AgentRunResult | undefined, inputs: readonly ShareChoice[], diffs: IDiffStore,
	workspace: IWorkspaceContextService, artifacts: IStudioArtifacts): ShareChoice[] {
	const session = request.session.sessionResource.toString();
	const response = request.response;
	const metadata = response?.result?.metadata;
	const summary = readRunSummary(metadata?.studioRun, session, request.id);
	const cancelled = !!response?.isCanceled || summary?.status === 'cancelled';
	const choices: ShareChoice[] = [];
	if (request.message.text.trim()) { choices.push({ kind: 'request', label: '提问', text: request.message.text, selected: true }); }
	choices.push(...inputs);
	const state = cancelled ? '已取消' : summary ? statusText[summary.status] : response?.result?.errorDetails ? '执行失败'
		: !response?.isComplete ? '未完成' : run ? statusText[run.status] : '回复已结束';
	const status = summary ? [state, `${summary.files} 个文件有变更记录`, `${summary.errors} 项错误`].join(' · ') : state;
	choices.push({ kind: 'status', label: '执行状态', text: status, selected: true });
	if (run?.plan) { choices.push({ kind: 'plan', label: '任务计划', text: run.plan }); }

	const events = diffs.audit.list(session).filter(event => event.request === auditKey(request.id));
	const saved = summary && readShareHistory(metadata?.studioShareHistory, summary.binding);
	const steps = saved ?? (run ? summarizeShareHistory(run, '', []).steps : []);
	for (const step of steps) {
		const operation = events.filter(event => event.call === step.call && !event.delegated);
		const approval = operation.find(event => event.approval)?.approval;
		const scope = operation[0]?.scope;
		const text = [outcomes[step.outcome], scope && scopes[scope], approval && approvals[approval]].filter(Boolean).join(' · ');
		const name = step.tool === 'external' ? '扩展工具' : studioToolLabel(step.tool);
		const key = step.call ? 'call:' + step.call : 'step:' + step.number;
		choices.push({ kind: 'step', label: `步骤 ${step.number} · ${name}`, key, text });
		if (step.check) {
			const previous = step.check.previous;
			choices.push({ kind: 'check', label: (previous ? '复验' : '检查') + ' · ' + name, text: shareCheckText(step.check), key: 'check:' + step.number,
				related: previous ? [key, 'check:' + previous] : [key] });
		} else if (step.tool === 'run_command' || step.tool === 'read_lints') {
			choices.push({ kind: 'check', label: '检查 · ' + name, text: '没有可验证的检查结果。', related: [key] });
		}
	}
	for (const group of diffs.groups) {
		if (group.sessionId !== session || group.chatMessageId !== request.id) { continue; }
		for (const hunk of group.hunks) {
			const choice = shareChange(hunk, events, workspace);
			if (choice) { choices.push(choice); }
		}
	}
	for (const item of artifacts.list(session, request.id)) {
		const choice = artifactChoice(artifacts, item);
		choices.push({ ...choice, related: [...(choice.related ?? []), 'call:' + auditKey(item.toolCallId)] });
	}
	// Only public answer blocks, never agent reasoning, follow-ups, command
	// payloads, partial cancellation drafts or the augmented model prompt.
	if (response?.isComplete && !cancelled && !response.result?.errorDetails && summary?.hasAnswer !== false) {
		const text = response.response.value.filter(part => part.kind === 'markdownContent').map(part => part.content.value).join('');
		if (text.trim()) { choices.push({ kind: 'answer', label: '回答', text, selected: true }); }
	}
	return choices;
}
