/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../../../base/common/event.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { AgentExecution } from './agentExecution.js';
import type { AskUserQuestionInput, ModelWindow, SubAgentConfig, SubAgentType } from './aiTypes.js';
import type { DeleteTarget } from './fileDeletion.js';
import type { TurnProject } from './projectConfiguration.js';
import type { ProjectModelRoute } from './projectModel.js';
import type { CommandApprovalScope } from './toolRuntime.js';

export interface BackgroundOwner {
	readonly sessionId: string;
	readonly requestId: string;
	readonly id: string;
}

export type BackgroundStatus = 'running' | 'waiting' | 'stopping' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export type BackgroundDecision =
	| { readonly kind: 'question'; readonly question: AskUserQuestionInput }
	| { readonly kind: 'review'; readonly path: string }
	| { readonly kind: 'delete'; readonly target: DeleteTarget }
	| { readonly kind: 'command'; readonly command: string; readonly cwd: string; readonly scope: CommandApprovalScope };
export type BackgroundApproval = BackgroundDecision & { readonly id: string };

export interface BackgroundTask extends BackgroundOwner {
	readonly name: string;
	readonly type: SubAgentType;
	readonly description: string;
	readonly prompt: string;
	readonly model: string;
	readonly provider: string;
	readonly status: BackgroundStatus;
	readonly startedAt: number;
	readonly finishedAt?: number;
	readonly text?: string;
	readonly toolCalls: number;
	readonly edits: number;
	readonly cwd?: string;
	readonly retryOf?: string;
	readonly collected?: boolean;
	readonly approvals: readonly BackgroundApproval[];
}

/** Bound to one host turn. No model-supplied owner, approval, or restart. */
export interface BackgroundTaskTools {
	start(config: SubAgentConfig): BackgroundTask;
	query(id: string, action: 'get' | 'stop' | 'wait', timeoutMs?: number): Promise<BackgroundTask>;
}

export interface BackgroundTurn {
	readonly sessionId: string;
	readonly requestId: string;
	readonly signal: AbortSignal;
	readonly control: AgentExecution;
	readonly project: TurnProject;
	readonly projectModel?: ProjectModelRoute;
	readonly modelWindow?: ModelWindow;
	readonly connection?: object;
}

export const IStudioBackgroundTasks = createDecorator<IStudioBackgroundTasks>('studioBackgroundTasks');

export interface IStudioBackgroundTasks {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<void>;
	bind(turn: BackgroundTurn): BackgroundTaskTools | undefined;
	list(sessionId: string): readonly BackgroundTask[];
	stop(owner: BackgroundOwner): boolean;
	answer(owner: BackgroundOwner, approvalId: string, answer: string): boolean;
	review(owner: BackgroundOwner, approvalId: string): Promise<boolean>;
	collect(owner: BackgroundOwner): boolean;
	restart(owner: BackgroundOwner): Promise<BackgroundTask>;
	forgetSession(sessionId: string): void;
}

export function isBackgroundActive(status: BackgroundStatus): boolean {
	return status === 'running' || status === 'waiting' || status === 'stopping';
}
