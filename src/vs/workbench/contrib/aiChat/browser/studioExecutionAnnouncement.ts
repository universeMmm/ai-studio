/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../nls.js';
import type { ExecutionSnapshot } from '../../../../platform/ai/common/agentExecution.js';
import type { AgentRunControlState, AgentRunResult, AgentRunStatus } from '../../../../platform/ai/common/agentRunResult.js';
import type { AgentStatus } from '../../../../platform/ai/common/aiTypes.js';
import type { IChatResponseModel } from '../../chat/common/model/chatModel.js';

type Response = Pick<IChatResponseModel, 'requestId'> & { readonly session: Pick<IChatResponseModel['session'], 'sessionResource'> };
type Outcome = Pick<AgentRunResult, 'ended' | 'chatSessionId' | 'requestId' | 'status'>;
export interface ExecutionAnnouncement {
	readonly state: AgentRunControlState | AgentRunStatus;
	readonly text: string;
}

const terminal: Record<AgentRunStatus, string> = {
	success: localize('studio.execution.completed', '任务已完成'),
	partial: localize('studio.execution.partial', '任务部分完成'),
	failed: localize('studio.execution.failed', '任务执行失败'),
	cancelled: localize('studio.execution.cancelled', '任务已取消'),
	unknown: localize('studio.execution.unknown', '任务已结束，结果未知'),
};

/** One response can be visible in several editors. Keep only a weak key and
 * its last phase. The chat accessibility service already reads the answer. */
export class StudioExecutionAnnouncements {
	private readonly phases = new WeakMap<Response, AgentRunControlState | 'finished'>();

	progress(response: Response, execution: ExecutionSnapshot, status: AgentStatus): ExecutionAnnouncement | undefined {
		if (execution.requestId !== response.requestId || execution.sessionId !== response.session.sessionResource.toString()
			|| (status !== 'running' && status !== 'waiting_for_approval')) { return undefined; }
		const state = execution.state === 'running' && status === 'waiting_for_approval' ? status : execution.state;
		const previous = this.phases.get(response);
		if (previous === 'finished' || previous === state) { return undefined; }
		this.phases.set(response, state);
		switch (state) {
			case 'waiting_for_approval': return { state, text: localize('studio.execution.awaitingApproval', '任务等待审批') };
			case 'pausing': return { state, text: localize('studio.execution.pausePending', '任务正在暂停') };
			case 'paused': return { state, text: localize('studio.execution.onHold', '任务已暂停') };
			case 'stopping': return { state, text: localize('studio.execution.stopPending', '任务正在停止') };
			case 'running':
				if (execution.readOnly) {
					return { state, text: previous ? localize('studio.execution.resumedReadOnly', '任务以只读模式继续') : localize('studio.execution.startedReadOnly', '任务以只读模式执行中') };
				}
				return { state, text: previous ? localize('studio.execution.resumed', '任务已继续') : localize('studio.execution.started', '任务执行中') };
		}
	}

	finish(response: Response, result: Outcome | undefined, earlyExit?: 'cancelled' | 'failed'): ExecutionAnnouncement | undefined {
		const previous = this.phases.get(response);
		if (previous === 'finished') { return undefined; }
		// A stopped service can indicate success, a partial result or a
		// cancellation. Only a completed, matching journal can establish it.
		const state = previous && result?.ended && result.requestId === response.requestId
			&& result.chatSessionId === response.session.sessionResource.toString() ? result.status : earlyExit;
		if (!state) { return undefined; }
		this.phases.set(response, 'finished');
		return { state, text: terminal[state] };
	}
}
