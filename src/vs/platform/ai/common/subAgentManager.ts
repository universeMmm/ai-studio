/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { AskUserQuestionInput, DiffHunk, ModelWindow, SubAgentConfig, SubAgentResult, SubAgentType } from './aiTypes.js';
import type { InputRecorder } from './inputRecord.js';
import type { AgentExecution } from './agentExecution.js';
import type { ProjectModelRoute } from './projectModel.js';
import type { TeamParticipant } from './modelTeam.js';
import type { TeamCommandReceipt } from './teamToolResults.js';
import type { DelegationRun } from './delegation.js';
import type { DeleteApprovalHandler } from './fileDeletion.js';
import type { StudioArtifactTurn } from './studioArtifacts.js';
import type { CommandApprovalHandler } from './toolRuntime.js';

export const ISubAgentManager = createDecorator<ISubAgentManager>('subAgentManager');

/** The host supplies the parent identity. A retry retains its original message ID. */
export interface MessageScope {
	readonly sessionId?: string;
	readonly requestId?: string;
	readonly messageId?: string;
}

export interface MessageReceipt {
	/** New inbox deliveries only. A receipt does not assert that inference succeeded. */
	readonly delivered: number;
	readonly duplicate: boolean;
	readonly reason?: string;
}

/** Local, foreground task details only. Never included in SubAgentResult or sent as tool input. */
export interface DelegateWorktreeReceipt {
	readonly status: 'removed' | 'kept' | 'unknown';
	readonly path: string;
	readonly reason?: string;
}

export interface SubAgentExecutionContext {
	readonly artifacts?: StudioArtifactTurn;
	/** A background worker owns its own cancellation, review queue and terminal receipt. */
	readonly background?: {
		progress(toolCalls: number): void;
		onReview(path: string, show: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean>;
	};
	/** Assigned by the host for this invocation, never taken from tool arguments. */
	readonly delegate?: SubAgentType;
	readonly modelWindow?: ModelWindow;
	readonly projectModel?: ProjectModelRoute;
	/** Ephemeral binding for this member only. Never reconstructed from tool input. */
	readonly teamMember?: TeamParticipant;
	/** One-based position in this turn's host-owned task list. */
	readonly memberTask?: number;
	/** Set by the dispatcher only when it appended the user's shared rules. */
	readonly sharedRules?: boolean;
	/** Private, one-level scheduler supplied only for a live team member. */
	readonly memberTasks?: DelegationRun;
	readonly connection?: object;
	readonly onCommittedEdit?: (hunk: DiffHunk, toolCallId?: string) => void;
	/** Called once the inbox is available and again if an isolated directory is verified. */
	readonly onDelegateStarted?: (id: string, name: string, cwd?: string) => void;
	/** Local command metadata for this task only. Never forward to its peers. */
	readonly onDelegateCommand?: (id: string, receipt: TeamCommandReceipt) => void;
	/** The original output excludes the separate task-history notice about the directory. */
	readonly onDelegateWorktree?: (id: string, receipt: DelegateWorktreeReceipt, originalText?: string) => void;
	/** Fired for each real inbox append, excluding rejected or duplicate messages. */
	readonly onDelegateMessage?: (id: string, content: string) => void;
	control?: AgentExecution;
	approveDelete?: DeleteApprovalHandler;
	/** Provide only the host decision UI, even when a delegate has its own file scope. */
	confirmTool?: (input: AskUserQuestionInput) => Promise<string>;
	signal?: AbortSignal;
	approve?: CommandApprovalHandler;
	sessionId?: string;
	requestId?: string;
	/** Parent turn only. Each delegate creates a separate context tracker. */
	inputRecorder?: InputRecorder;
	/** In-memory file observations for agents operating on the same root. */
	fileScope?: object;
}

export interface ISubAgentManager {
	readonly _serviceBrand: undefined;
	execute(configs: SubAgentConfig[], context?: SubAgentExecutionContext): Promise<SubAgentResult[]>;
	sendMessage(from: string, to: string, summary: string, message: string | object, scope?: MessageScope): MessageReceipt;
	getRunningAgents(): string[];
}
