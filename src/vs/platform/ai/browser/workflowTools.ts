/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import type { CommandApprovalHandler, ToolOutcome } from '../common/toolRuntime.js';
import type { ToolDecision } from '../common/toolPolicy.js';
import type { WorkflowStep } from '../common/workflow.js';
import type { ToolExecutor } from './toolExecutor.js';

export type WorkflowToolStep = Exclude<WorkflowStep, { type: 'skill' }>;
export interface WorkflowToolResult {
	readonly outcome: ToolOutcome | 'unknown';
	readonly digest?: string;
	readonly beforeDigest?: string;
	readonly hunkId?: string;
	readonly exitCode?: number;
	readonly code?: 'studio.commandNotRun';
	readonly message?: string;
}

/** Per-call host evidence. Never pass these fields through tool input or store the buffers. */
export interface WorkflowInvocation {
	read?: VSBuffer;
	readRule?: ToolDecision;
	committed?: { bytes: VSBuffer; hunkId: string };
	dispatched?: boolean;
	exitCode?: number;
	message?: string;
	intent(after?: string): Promise<void>;
}

export async function workflowDigest(text: string): Promise<string> {
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const unknown: WorkflowToolResult = { outcome: 'unknown', message: '无法确定步骤是否已生效，请核对后再继续。' };

/** One executor per step. A resumed edit always obtains a fresh, authorized
 * read on that same executor before comparing the recorded input digest. */
export async function executeWorkflowTool(
	executor: ToolExecutor, step: WorkflowToolStep, callId: string, approve: CommandApprovalHandler, expectedDigest?: string,
	intent?: (expectedAfter?: string, beforeDigest?: string) => Promise<void>,
): Promise<WorkflowToolResult> {
	step = { ...step };
	let beforeDigest: string | undefined;
	let expectedAfter: string | undefined;
	let prepared = false;
	const invocation: WorkflowInvocation = {
		async intent(after) {
			if (!intent || prepared) { throw new Error('Workflow intent unavailable'); }
			prepared = true;
			if (after === undefined) { await intent(); return; }
			expectedAfter = await workflowDigest(after);
			await intent(expectedAfter, beforeDigest);
		},
	};
	const failure = (outcome: ToolOutcome): WorkflowToolResult => ({
		outcome: outcome === 'success' ? 'error' : outcome,
		message: invocation.message ?? (outcome === 'denied' ? '未获授权，步骤未执行。' : outcome === 'cancelled' ? '步骤已取消。' : '工作流工具未能完成。'),
	});
	const run = (name: string, input: Record<string, unknown>, id = callId) =>
		executor.executeCall(name, input, undefined, approve, id, undefined, undefined, undefined, invocation);
	try {
		if (step.type === 'read' || step.type === 'check' || step.type === 'edit') {
			if (step.type === 'edit' && !expectedDigest) { return { outcome: 'denied', message: '缺少前置读取记录。' }; }
			const read = await run('read_file', { path: step.path }, step.type === 'edit' ? callId + '.read' : callId);
			if (read.outcome !== 'success' || read.editorOnly || !invocation.read) { return failure(read.outcome); }
			const text = invocation.read.toString();
			const digest = await workflowDigest(text);
			if (step.type === 'read') { return { outcome: 'success', digest }; }
			if (step.type === 'check') {
				return text.includes(step.contains) ? { outcome: 'success', digest }
					: { outcome: 'error', digest, message: '文件中没有找到预期内容。' };
			}
			if (expectedDigest !== digest) { return { outcome: 'denied', message: '原文件已变化，请重新读取并核对。' }; }
			if (!step.before || step.before === step.after || text.indexOf(step.before) < 0 || text.indexOf(step.before) !== text.lastIndexOf(step.before)) {
				return { outcome: 'error', message: '请指定唯一且需要修改的原文。' };
			}
			beforeDigest = digest;
		}
		if (!intent) { return { outcome: 'denied', message: '无法保存步骤记录，未执行。' }; }
		if (step.type === 'command') {
			const result = await run('run_command', { command: step.command });
			const exitCode = invocation.exitCode;
			if (!invocation.dispatched) { return { ...failure(result.outcome), code: 'studio.commandNotRun' }; }
			if (exitCode === undefined) { return unknown; }
			// Bind the receipt to the invocation and actual process exit. Commands,
			// stdout and stderr may contain secrets and never enter the journal.
			const digest = await workflowDigest(JSON.stringify(['command', callId, exitCode]));
			return exitCode === 0 ? { outcome: 'success', digest, exitCode }
				: { outcome: 'error', digest, exitCode, message: '命令未通过，退出码 ' + exitCode + '。' };
		}
		const result = step.type === 'write'
			? await run('write_file', { path: step.path, content: step.content })
			: await run('edit_file', { path: step.path, old_string: step.before, new_string: step.after });
		if (!invocation.dispatched) { return failure(result.outcome); }
		if (!invocation.committed || result.editorOnly || result.outcome !== 'success') { return unknown; }
		const digest = await workflowDigest(invocation.committed.bytes.toString());
		if (digest !== expectedAfter) { return unknown; }
		return { outcome: 'success', digest, beforeDigest, hunkId: invocation.committed.hunkId };
	} catch {
		return invocation.dispatched ? unknown : failure('error');
	}
}
