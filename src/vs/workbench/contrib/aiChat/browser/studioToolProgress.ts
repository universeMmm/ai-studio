/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Adapt runtime tool calls to persistent workbench activity and approval controls.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { localize } from '../../../../nls.js';
import type { CommandApprovalRequest } from '../../../../platform/ai/browser/aiAgentService.js';
import { fileAlreadyExistsMessage } from '../../../../platform/ai/browser/studioFileEdits.js';
import type { AgentToolProgress } from '../../../../platform/ai/common/agentRunResult.js';
import type { AgentStep } from '../../../../platform/ai/common/aiTypes.js';
import type { DelegationRecord } from '../../../../platform/ai/common/delegation.js';
import { IChatToolInvocation, ToolConfirmKind, type IChatProgress } from '../../chat/common/chatService/chatService.js';
import { ChatToolInvocation } from '../../chat/common/model/chatProgressTypes/chatToolInvocation.js';
import { ToolDataSource, ToolInvocationPresentation } from '../../chat/common/tools/languageModelToolsService.js';

import { approvalOutcome, studioApproval } from './studioApproval.js';
import { progressLabel, studioToolLabel } from './studioToolLabels.js';

function activityLabel(tool: string, args: Record<string, unknown>, job?: DelegationRecord): string {
	const member = job?.plannedMember;
	if (!member) { return studioToolLabel(tool, args); }
	const model = member.model.trim().replace(/\s+/g, ' ');
	return member.role + ' · ' + (model.length > 64 ? model.slice(0, 61) + '…' : model);
}

export class StudioToolProgress {
	private readonly calls = new Map<number | string, ChatToolInvocation>();
	private readonly teamJobs = new Map<number, DelegationRecord>();
	private readonly conflicts = new Set<string>();

	constructor(
		private readonly requestId: string,
		private readonly progress: (parts: IChatProgress[]) => void,
		private readonly delegation?: (id: string) => DelegationRecord | undefined,
	) { }

	start(step: AgentStep): void {
		if (!step.toolCallId || !step.toolName) { return; }
		const args = step.toolInput ?? {};
		// Use the host's row, never an alias or status supplied by a tool.
		// Keep its identity across updates even if a provider reuses call IDs.
		const job = step.toolName === 'Agent' ? this.delegation?.(step.toolCallId) : undefined;
		if (job?.plannedMember) { this.teamJobs.set(step.stepNumber, job); }
		const label = activityLabel(step.toolName, args, job);
		const data = { id: step.toolName, displayName: label, modelDescription: studioToolLabel(step.toolName), source: ToolDataSource.Internal };
		const invocation = step.toolName === 'run_command'
			? ChatToolInvocation.createStreaming({ toolCallId: step.toolCallId, toolId: step.toolName, toolData: data, chatRequestId: this.requestId })
			: new ChatToolInvocation({ invocationMessage: label }, data, step.toolCallId, undefined, args, {}, this.requestId);
		invocation.parameters = args;
		this.calls.set(step.stepNumber, invocation);
		this.progress([invocation]);
	}

	update(event: AgentToolProgress): void {
		const invocation = this.calls.get(event.stepNumber);
		if (invocation?.toolCallId !== event.toolCallId || invocation.state.get().type !== IChatToolInvocation.StateKind.Executing) { return; }
		const title = activityLabel(invocation.toolId, invocation.parameters as Record<string, unknown>, this.teamJobs.get(event.stepNumber));
		invocation.acceptProgress({ message: title + ' · ' + progressLabel(event) });
	}

	async approve(command: CommandApprovalRequest, token: CancellationToken): Promise<boolean> {
		if (token.isCancellationRequested) { return false; }
		const prepared = studioApproval(command);
		const args = { command: command.command, cwd: command.cwd };
		const [start, current] = Array.from(this.calls).find(([key, item]) =>
			typeof key === 'number' && item.toolCallId === command.toolCallId && item.toolId === 'run_command'
			&& item.state.get().type === IChatToolInvocation.StateKind.Streaming) ?? [];
		const worktree = command.kind === 'worktree';
		// Provider IDs can repeat across models and their private workers.
		// Each delegated approval uses its own host-issued request ID.
		const shellCall = !worktree && !command.teamRequester && start !== undefined;
		let invocation: ChatToolInvocation;
		if (current && shellCall) {
			invocation = current;
			invocation.transitionFromStreaming(prepared, args, undefined);
		} else {
			// A delegated agent can ask for permission during its parent tool invocation.
			invocation = new ChatToolInvocation(prepared, {
				id: worktree ? 'studio.worktree' : 'run_command', displayName: prepared.invocationMessage,
				modelDescription: prepared.invocationMessage, source: ToolDataSource.Internal, icon: worktree ? Codicon.gitBranch : Codicon.terminal
			},
				command.requestId, undefined, args, {}, this.requestId);
			this.calls.set(command.requestId, invocation);
			this.progress([invocation]);
		}
		const key = shellCall ? start : command.requestId;
		const expire = () => {
			if (invocation.state.get().type === IChatToolInvocation.StateKind.WaitingForConfirmation) {
				invocation.invocationMessage = invocation.pastTenseMessage = approvalOutcome(command.kind, 'expired');
				IChatToolInvocation.confirmWith(invocation, { type: ToolConfirmKind.Denied });
			}
		};
		const cancellation = token.onCancellationRequested(expire);
		try {
			if (token.isCancellationRequested) { expire(); }
			const reason = await IChatToolInvocation.awaitConfirmation(invocation, token);
			const expired = token.isCancellationRequested || this.calls.get(key) !== invocation;
			const allowed = !expired && reason.type === ToolConfirmKind.UserAction;
			if (!allowed) {
				const label = approvalOutcome(command.kind, expired ? 'expired' : reason.type === ToolConfirmKind.Skipped ? 'skipped' : 'denied');
				// Native cancellation renders invocationMessage, while restored
				// progress can use pastTenseMessage. Neither implies execution.
				invocation.invocationMessage = invocation.pastTenseMessage = label;
				if (invocation.state.get().type === IChatToolInvocation.StateKind.Executing) {
					await invocation.didExecuteTool({ content: [], toolResultMessage: label, toolResultError: true });
				} else {
					invocation.notifyToolSpecificDataChanged();
				}
			} else if (!shellCall) {
				await invocation.didExecuteTool({ content: [], toolResultMessage: approvalOutcome(command.kind, 'approved') });
			}
			if ((!shellCall || !allowed) && this.calls.get(key) === invocation) { this.calls.delete(key); }
			return allowed;
		} finally { cancellation.dispose(); }
	}

	finish(step: AgentStep): void {
		const id = step.toolUseStep ?? Array.from(this.calls).find(([key, item]) => typeof key === 'number' && item.toolCallId === step.toolCallId)?.[0];
		if (id === undefined) { return; }
		const invocation = this.calls.get(id);
		if (!invocation || invocation.toolCallId !== step.toolCallId || step.toolName && invocation.toolId !== step.toolName) { return; }
		this.calls.delete(id);
		const job = typeof id === 'number' ? this.teamJobs.get(id) : undefined;
		if (typeof id === 'number') { this.teamJobs.delete(id); }
		if (invocation.state.get().type === IChatToolInvocation.StateKind.Cancelled) { return; }
		const args = invocation.parameters as Record<string, unknown>;
		const title = activityLabel(invocation.toolId, args, job);
		invocation.transitionFromStreaming({ invocationMessage: title }, args, undefined);
		const teamIssue = job?.status === 'blocked'
			? job.blockedByRole ? localize('studio.team.waitingFor', '未启动，「{0}」未完成', job.blockedByRole) : localize('studio.team.blocked', '任务受阻，未启动')
			: job?.teamToolFailure;
		const occupied = (invocation.toolId === 'write_file' || invocation.toolId === 'edit_file')
			&& step.outcome === 'denied' && step.content === fileAlreadyExistsMessage;
		// A series of calls can collapse into one activity row. Keep an unmade
		// change visible even if the model omits it from the final answer.
		if (occupied && !this.conflicts.has(title)) {
			this.conflicts.add(title);
			this.progress([{ kind: 'warning', content: new MarkdownString().appendText(title + ' · ' + fileAlreadyExistsMessage) }]);
		}
		// Successful steps live in the inspector. Keep errors and decisions visible in the conversation.
		if (step.outcome === 'success') { invocation.presentation = ToolInvocationPresentation.HiddenAfterComplete; }
		// The inspector already groups each child with its output and retry action.
		// Avoid expanding a second raw JSON block over its siblings in the chat.
		const delegated = invocation.toolId === 'Agent' || invocation.toolId === 'SendMessage' || invocation.toolId === 'BackgroundTask';
		const skill = invocation.toolId === 'Skill';
		const concise = skill || invocation.toolId === 'ProposeProjectMemory';
		void invocation.didExecuteTool({
			content: [{ kind: 'text', value: step.content }],
			toolResultMessage: teamIssue ? title + ' · ' + teamIssue
				: concise && step.outcome === 'success' ? step.content
				: skill && step.outcome === 'error' ? (typeof args.name === 'string' ? args.name + ' · ' + step.content : '所选技能不可用，请检查来源。')
				: step.code === 'studio.commandNotRun' ? step.content
				: occupied ? title + ' · ' + fileAlreadyExistsMessage
				: step.outcome === 'denied' ? localize('studio.toolDenied', '未获允许 · {0}', title)
					: step.outcome === 'cancelled' ? localize('studio.toolCancelled', '已停止 · {0}', title)
						: step.isError ? localize('studio.toolFailed', '失败 · {0}', title) : title,
			toolResultError: step.isError,
			// An unrun command has no process output. Its reason is already
			// the row label and the inspector keeps the original request.
			toolResultDetails: delegated || concise || step.code === 'studio.commandNotRun' ? undefined : { input: JSON.stringify(args, null, 2), output: [{ type: 'embed', value: step.content, isText: true }], isError: step.isError }
		});
	}

	dispose(): void {
		for (const invocation of this.calls.values()) {
			if (invocation.cancelFromStreaming(ToolConfirmKind.Skipped) || IChatToolInvocation.confirmWith(invocation, { type: ToolConfirmKind.Denied })) { continue; }
			if (invocation.state.get().type === IChatToolInvocation.StateKind.Executing) {
				void invocation.didExecuteTool({ content: [], toolResultMessage: localize('studio.stopped', "工具已停止") });
			}
		}
		this.calls.clear();
		this.teamJobs.clear();
	}
}
