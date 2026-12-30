/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IAIIndexService } from '../../../../platform/ai/browser/aiIndexService.js';
import { loadProjectConfiguration } from '../../../../platform/ai/browser/projectConfiguration.js';
import { IStudioFileEdits } from '../../../../platform/ai/browser/studioFileEdits.js';
import { ToolExecutor } from '../../../../platform/ai/browser/toolExecutor.js';
import { executeWorkflowTool, workflowDigest } from '../../../../platform/ai/browser/workflowTools.js';
import { AgentExecution } from '../../../../platform/ai/common/agentExecution.js';
import { type SkillInvocation } from '../../../../platform/ai/common/agentSkills.js';
import { IDiffRecorder } from '../../../../platform/ai/common/diffRecorder.js';
import type { CommandApprovalHandler } from '../../../../platform/ai/common/toolRuntime.js';
import type { WorkflowStep } from '../../../../platform/ai/common/workflow.js';
import type { WorkflowHost, WorkflowStepResult } from '../../../../platform/ai/common/workflowRun.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IMarkerService } from '../../../../platform/markers/common/markers.js';
import { IWorkspaceContextService, type IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { discoverStudioSkills } from '../../chat/browser/attachments/studioSkills.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';

/** Each step gets a fresh set of authorized reads and a single tool approval.
 * Only the fingerprint of an input crosses a checkpoint boundary. */
export function createStepTools(accessor: ServicesAccessor, folder: IWorkspaceFolder, runId: string, signal: AbortSignal, background = false): Pick<WorkflowHost, 'execute' | 'reconcile'> {
	const files = accessor.get(IFileService);
	const log = accessor.get(ILogService);
	const diffs = accessor.get(IDiffRecorder);
	const index = accessor.get(IAIIndexService);
	const markers = accessor.get(IMarkerService);
	const workspace = accessor.get(IWorkspaceContextService);
	const config = accessor.get(IConfigurationService);
	const edits = accessor.get(IStudioFileEdits);
	const dialogs = accessor.get(IDialogService);
	const instantiation = accessor.get(IInstantiationService);
	const session = LocalChatSessionUri.forSession(runId);
	let waiting = false;
	const permit = async (message: string, detail: string) => {
		if (signal.aborted) { return false; }
		if (background) { waiting = true; return false; }
		const result = await dialogs.confirm({ type: 'question', message, detail, primaryButton: '允许一次', cancelButton: '拒绝' });
		return result.confirmed && !signal.aborted;
	};
	const approve: CommandApprovalHandler = async (command, cwd, _signal, scope) => {
		if (scope?.kind !== 'command' || scope.sandbox !== 'required') { return false; }
		return permit('允许工作流运行这条命令？', [command, '', '工作目录　' + cwd, '沙箱可写目录　' + (scope.writeRoots?.join('、') || '无')].join('\n'));
	};

	async function dispatch(step: WorkflowStep, input?: string, intent?: Parameters<WorkflowHost['execute']>[3]): Promise<WorkflowStepResult> {
		// A timer authorizes a read-only inspection, never a tool approval.
		// Leave the pending step for the user in the owning project's task list.
		if (background && step.type !== 'read' && step.type !== 'check') { return { outcome: 'waiting' }; }
		const callId = generateUuid();
		const control = new AgentExecution(session.toString(), runId, () => {});
		const source = new CancellationTokenSource();
		const stop = () => { control.stop(); source.cancel(); };
		signal.throwIfAborted();
		signal.addEventListener('abort', stop, { once: true });
		try {
			const project = await loadProjectConfiguration(files, folder, source.token);
			signal.throwIfAborted();
			control.restrictProject(folder.uri);
			control.restrictTools(project?.config.disabledTools ?? []);
			const executor = new ToolExecutor(files, log, diffs, index, markers, workspace, config, signal,
				undefined, undefined, undefined, undefined, undefined, undefined, undefined,
				{ sessionId: session.toString(), requestId: runId, control,
					confirmTool: async ({ toolConfirmation: request }) =>
						request && await permit('允许工作流调用 ' + request.name + '？', request.detail) ? 'allow-once' : '',
				}, edits);
			if (step.type !== 'skill') {
				const result = await executeWorkflowTool(executor, step, callId, approve, input, intent);
				return waiting ? { outcome: 'waiting' } : result;
			}

			// This is an explicit local skill read. A skill body cannot contribute
			// new executable steps, change tool policy or trigger an inference.
			const catalog = await instantiation.invokeFunction(discoverStudioSkills, session, folder.uri, source.token);
			const matches = catalog.filter(skill => skill.name === step.skill && skill.scope === 'project' && skill.manual);
			if (matches.length !== 1) { return { outcome: 'denied' }; }
			const skill = matches[0];
			let digest: string | undefined;
			const invocation: SkillInvocation = {
				receipt: { name: skill.name, source: skill.source, scope: skill.scope, mode: 'manual' },
				run: async (abort, interrupt, permitted) => {
					const content = await skill.load(source.token);
					digest = await workflowDigest(content);
					abort.throwIfAborted();
					interrupt.throwIfAborted();
					if (!permitted()) { throw new Error('技能权限已变更。'); }
					return '已加载项目技能。';
				},
			};
			const result = await executor.executeCall('Skill', { id: callId }, undefined, approve, callId, undefined, invocation);
			return { outcome: result.outcome, digest };
		} finally {
			signal.removeEventListener('abort', stop);
			source.dispose(true);
		}
	}

	return {
		execute: (step, input, _signal, intent) => dispatch(step, input, intent),
		async reconcile(step, expected) {
			if ((step.type !== 'edit' && step.type !== 'write') || !expected) { return; }
			const current = await dispatch({ id: step.id, type: 'read', path: step.path });
			return current.outcome === 'success' && current.digest === expected ? expected : undefined;
		},
	};
}
