/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { appendEscapedMarkdownInlineCode, MarkdownString } from '../../../../base/common/htmlContent.js';
import { localize } from '../../../../nls.js';
import { teamRequesterLabel } from '../../../../platform/ai/common/teamSubagents.js';
import type { CommandApprovalScope } from '../../../../platform/ai/common/toolRuntime.js';

type Approval = CommandApprovalScope & { command: string; cwd: string };

function field(markdown: MarkdownString, label: string, value?: string): void {
	if (markdown.value) { markdown.appendMarkdown('\n\n'); }
	markdown.appendMarkdown('**').appendText(label).appendMarkdown('** ');
	if (value) { markdown.appendText(value); }
}

/** Only the runtime classifies a request. Tool arguments and model prose must
 * never become permission claims. Presentation does not alter execution input. */
export function studioApproval(request: Approval) {
	const worktree = request.kind === 'worktree';
	const sandboxed = !worktree && request.sandbox === 'required';
	const output = sandboxed && request.stdoutFile;
	const test = !worktree && request.purpose === 'test';
	const message = new MarkdownString();
	const disclaimer = new MarkdownString();
	let escaped = false;
	const visible = (value: string) => {
		// Reveal hidden formatting and line breaks instead of letting them
		// reorder the command or introduce another Markdown block.
		if (!/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) && value.trim() === value) { return value; }
		escaped = true;
		return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, character =>
			character.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
	};
	const path = (value: string) => appendEscapedMarkdownInlineCode(visible(value));
	if (request.teamRequester) {
		const { model, role } = request.teamRequester;
		field(message, localize('studio.approval.requester', '请求方'));
		// Keep the trusted ordinal before a potentially long display name.
		message.appendText(teamRequesterLabel(request.teamRequester));
		message.appendMarkdown(' · ' + path(role) + ' · ' + path(model));
	}
	field(message, localize('studio.approval.purpose', '目的'), worktree
		? localize('studio.approval.worktreePurpose', '为子智能体创建独立的 Git 工作树')
		: output ? localize('studio.approval.output', '成功后保存标准输出，限 1 MiB 内的 UTF-8 文本')
			: test ? localize('studio.approval.tests', '运行测试') : localize('studio.approval.unknown', '未提供'));
	field(message, localize('studio.approval.command', '命令'));
	if (request.command.length <= 120 && !/[\p{Cc}\p{Cf}`\u2028\u2029]/u.test(request.command)) {
		message.appendMarkdown(path(request.command));
	} else {
		message.appendCodeblock('text', visible(request.command));
	}

	// The workbench collapses long confirmation bodies. Permission details
	// belong in the separate notice, which remains visible beneath the command.
	if (output) {
		field(disclaimer, request.outputExists ? localize('studio.approval.overwrite', '替换内容') : localize('studio.approval.createFile', '新建文件'));
		disclaimer.appendMarkdown(path(output));
	}
	field(disclaimer, localize('studio.approval.cwd', '工作目录'));
	disclaimer.appendMarkdown(path(request.cwd));
	field(disclaimer, localize('studio.approval.write', '写入范围'));
	if (worktree) {
		disclaimer.appendText(localize('studio.approval.gitWrites', '更新仓库的 Git 元数据，创建工作树'));
		disclaimer.appendMarkdown('　').appendMarkdown(request.worktreePath ? path(request.worktreePath) : localize('studio.approval.unknownTarget', '目标路径未提供'));
	} else if (output) {
		disclaimer.appendText(localize('studio.approval.readOnly', '命令对工作区只读，可写入临时目录和缓存。'));
	} else if (sandboxed) {
		const roots = new Set(request.writeRoots);
		disclaimer.appendText(roots.delete(request.cwd)
			? localize('studio.approval.tempAndCwd', '工作目录及本次命令的临时目录')
			: localize('studio.approval.temp', '本次命令的临时目录'));
		if (roots.size) {
			disclaimer.appendText(localize('studio.approval.roots', '，以及工作区根目录')).appendMarkdown('　' + [...roots].map(path).join('、'));
		} else if (!request.writeRoots) {
			disclaimer.appendText(localize('studio.approval.unknownRoots', '，工作区写入范围未提供'));
		}
	} else {
		disclaimer.appendText(localize('studio.approval.unsandboxedWrites', '按当前用户权限，可写入工作区外的文件'));
	}
	field(disclaimer, localize('studio.approval.network', '网络权限'), sandboxed
		? localize('studio.approval.blocked', '沙箱默认阻止联网。沙箱不可用时不运行。')
		: worktree ? localize('studio.approval.gitNetwork', 'Git 在命令沙箱外运行，联网由系统权限决定。')
			: localize('studio.approval.unrestricted', '命令沙箱已关闭，联网由系统权限决定。'));
	field(disclaimer, localize('studio.approval.skip', '跳过后'), worktree
		? localize('studio.approval.worktreeSkipped', '不创建工作树，本次子智能体任务无法启动。')
		: output ? localize('studio.approval.outputSkipped', '不运行命令，也不修改目标文件。')
			: test ? localize('studio.approval.testsSkipped', '不运行这次测试，助手收不到测试结果。')
				: localize('studio.approval.commandSkipped', '不运行这条命令，助手会收到拒绝结果。'));
	if (escaped) {
		disclaimer.appendMarkdown('\n\n').appendText(localize('studio.approval.escaped', '含控制字符或首尾空白的内容以 JSON 字符串显示。'));
	}
	return {
		invocationMessage: worktree ? localize('studio.approval.create', '创建 Git 工作树') : localize('studio.command', '运行命令'),
		confirmationMessages: {
			title: worktree ? localize('studio.approval.gitTitle', '允许子智能体创建 Git 工作树吗？')
				: output ? localize('studio.approval.outputTitle', '允许在沙箱中运行命令并保存标准输出吗？')
					: sandboxed ? localize('studio.approval.sandboxedTitle', '允许在沙箱中运行这条命令吗？')
						: localize('studio.approval.offTitle', '允许在沙箱外运行这条命令吗？'),
			message, disclaimer, allowAutoConfirm: false,
		},
	};
}

export function approvalOutcome(kind: Approval['kind'], result: 'expired' | 'skipped' | 'denied' | 'approved'): string {
	const worktree = kind === 'worktree';
	if (result === 'approved') {
		return worktree ? localize('studio.approval.gitAllowed', '已允许子智能体创建工作树') : localize('studio.commandAllowed', '已允许运行命令');
	}
	const reason = result === 'expired' ? localize('studio.approval.expired', '审批已失效')
		: result === 'skipped' ? localize('studio.approval.skipped', '已跳过') : localize('studio.approval.denied', '未获允许');
	return worktree ? localize('studio.approval.gitNotStarted', '{0} · 未创建工作树', reason)
		: localize('studio.approval.notStarted', '{0} · 命令未运行', reason);
}
