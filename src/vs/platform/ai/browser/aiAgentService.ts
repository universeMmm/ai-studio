/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio - Agent Service
 *  Agent lifecycle state machine + autonomous tool-execution loop.
 *  This is the canonical agent implementation, shared by the Chat panel,
 *  the status bar, and any future surface.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer, timeout } from '../../../base/common/async.js';
import { createSingleCallFunction } from '../../../base/common/functional.js';
import { StringSHA1 } from '../../../base/common/hash.js';
import { isAbsolute, resolve } from '../../../base/common/path.js';
import { env } from '../../../base/common/process.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { URI } from '../../../base/common/uri.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { createDecorator } from '../../../platform/instantiation/common/instantiation.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { IMarkerService } from '../../../platform/markers/common/markers.js';
import { IWorkspaceContextService } from '../../../platform/workspace/common/workspace.js';
import type { IWorkspaceTrustManagementService } from '../../../platform/workspace/common/workspaceTrust.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { localize } from '../../../nls.js';
import { IAIModelService, ModelNotConfiguredError } from './aiModelService.js';
import { ModelConnectionError } from '../common/modelTransport.js';
import { IAIIndexService } from './aiIndexService.js';
import { IAIContextService } from './aiContextService.js';
import { ConversationMemory, mergeArchivedReasoning, type NativeHistoryTurn } from '../common/conversationMemory.js';
import { resolveAgentContextLimits, compactAgentContext } from '../common/contextCompaction.js';
import { appendProjectMemory } from '../common/projectMemoryContext.js';
import { type AgentSkill, type SkillInvocation, TurnSkills } from '../common/agentSkills.js';
import type { ProjectMemorySnapshot } from '../common/projectMemoryStore.js';
import { readSessionMaterials, type SessionReadInput } from '../common/sessionReading.js';
import { SessionBatchError } from '../common/sessionBatch.js';
import { ToolExecutor } from './toolExecutor.js';
import { IStudioFileEdits } from './studioFileEdits.js';
import { IStudioAgentMiddlewareService, type StudioReadRedirect, withStudioMiddleware } from '../common/agentMiddleware.js';
import type { IStudioBackgroundTasks } from '../common/backgroundTasks.js';
import { MemoryStore } from '../common/memoryStore.js';
import { AgentRunJournal, type AgentRunResult, type AgentToolProgress, type ToolProgressValue } from '../common/agentRunResult.js';
import { RunChecks } from '../common/runChecks.js';
import { captureCheckFiles } from '../common/checkFileVersions.js';
import type { ToolCheck } from '../common/toolCheck.js';
import { IDiffRecorder } from '../common/diffRecorder.js';
import { getBuiltInTools, withoutCommandOutputFile } from '../common/aiTools.js';
import { getUserAIConfiguration } from '../common/aiSecurityConfiguration.js';
import { type InputRecorder, snippetFingerprint } from '../common/inputRecord.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import type { StudioArtifactReceipt, StudioArtifactTurn } from '../common/studioArtifacts.js';
import { ITaskManager } from '../common/taskManager.js';
import { ISubAgentManager } from '../common/subAgentManager.js';
import { DelegationRun, type DelegationRecord, type DelegationRetry, type DelegationRetryContext } from '../common/delegation.js';
import type { ToolProviderMetadata } from '../common/toolProvider.js';
import { runRuleChange, type RuleChange } from './ruleChange.js';
import { hasKey } from '../../../base/common/types.js';
import { completeRuleScope, ruleIntent } from '../common/ruleRequest.js';
import { getToolRule, resolveConfiguredToolPolicy, toolPermissionKey, toolPermissionsSetting, type ExternalToolIdentity } from '../common/toolPermissions.js';
import type { ProjectModelRoute } from '../common/projectModel.js';
import type { TurnProject } from '../common/projectConfiguration.js';
import { allowedInPlan } from '../common/toolPolicy.js';
import type { DeleteTarget } from '../common/fileDeletion.js';
import { assistantToolMessage, collectAgentTurn, executeToolBatch, toolResult, validateToolCall, type AgentToolCall, type AgentTurn, type CommandApprovalScope, type ToolOutcome } from '../common/toolRuntime.js';
import { isAuditedTool, type AuditCall } from '../common/toolAudit.js';
import { IUserMemoryStore } from '../common/userMemoryStore.js';
import { getAgentTools } from '../common/agentTools.js';
import { currentTeamBinding, sessionTeamSource, teamAgentTool, teamAssignments, teamMemberIdentity, teamRequest, type ModelTeam } from '../common/modelTeam.js';
import { coordinationInstruction, dynamicTeamInstruction, dynamicTeamIssues, matchesTeamRequest, teamParticipation } from '../common/teamCoordination.js';
import { splitTeamRules, validateTeamRules } from '../common/teamAssignment.js';
import { teamResearchInstruction } from '../common/teamSubagents.js';
import { AgentExecution, type ExecutionSnapshot, type ExecutionSupplement } from '../common/agentExecution.js';
import type {
	AITool, AgentStep, AgentStatus, AIMessage, AIMessageContent, AIRequestOptions,
	AgentSession, Task, AskUserQuestionInput, ModelWindow,
} from '../common/aiTypes.js';

export const IAIAgentService = createDecorator<IAIAgentService>('aiAgentService');

type RetryTarget = Pick<TurnProject, 'root' | 'target'> & DelegationRetryContext;

export interface AgentRunOptions {
	/** Issued by a single foreground submission, never copied to delegates. */
	ruleChange?: RuleChange;
	sessionRules?: string;
	artifacts?: StudioArtifactTurn;
	backgroundTasks?: IStudioBackgroundTasks;
	/** Host-only handle to one failed or newly unblocked foreground item. */
	delegationRetry?: DelegationRetry;
	/** Host-enforced for the complete lifetime of a read-only attempt. */
	readOnly?: boolean;
	/** Only visible assistant text. Summaries, reasoning and tool arguments stay in the runtime. */
	onTextDelta?: (text: string) => void;
	/** Delimit main-model drafts without delaying streamed text or affecting tool cards. */
	onBeginAnswer?: () => void;
	onToolPreamble?: () => void;
	inputRecorder?: InputRecorder;
	modelWindow?: ModelWindow;
	projectModel?: ProjectModelRoute;
	team?: ModelTeam;
	/** Host-resolved [role] tasks for an explicit, one-turn model assignment. */
	teamPipeline?: string;
	/** Shared task from a user-named list. The coordinator allocates each member's work. */
	teamCoordination?: string;
	project?: TurnProject;
	userMemoryTrust?: Pick<IWorkspaceTrustManagementService, 'isWorkspaceTrusted' | 'onDidChangeTrust'>;
	skills?: readonly AgentSkill[];
	projectMemory?: {
		read: () => Promise<ProjectMemorySnapshot | undefined>;
		propose?: (text: string) => Promise<boolean>;
	};
	sessionId?: string;
	requestId?: string;
	sourceUserMessage?: string;
	/** Never infer authorization from generated messages or replays. */
	systemInitiated?: boolean;
	/** May include a selected template or unsaved text. Used only to build this request. */
	requestInstruction?: string;
	/** Current request only. Never put selected session text in the index query, step log or archived instruction. */
	sessionExcerpt?: string;
	sessionRead?: SessionReadInput;
	/** Explicit images for the current user turn; never reused across unrelated turns. */
	images?: readonly AIMessageContent[];
	history?: readonly NativeHistoryTurn[];
	/** Request-scoped adapters. The host retains discovery, trust, approval and transport. */
	externalTools?: readonly AgentExternalTool[];
}

export interface AgentExternalTool {
	readonly identity?: ExternalToolIdentity;
	readonly provider?: ToolProviderMetadata & { readonly extensionId: string };
	readonly definition: AITool;
	/** Check host registration and availability without preparing or executing a call. */
	readonly isCurrent?: () => boolean;
	/** The host calls onDispatch after approval, immediately before handing off the operation. */
	readonly reportsDispatch?: boolean;
	invoke(call: AgentToolCall, signal: AbortSignal, approvalSignal?: AbortSignal, onDispatch?: () => void, onApproval?: (decision: 'requested' | 'approved') => void): Promise<StudioArtifactReceipt & { text: string; outcome: ToolOutcome; images?: AIMessageContent[] }>;
}

function externalToolIsCurrent(tool: AgentExternalTool, name: string): boolean {
	try { return tool.definition.name === name && (tool.isCurrent === undefined || tool.isCurrent() === true); }
	catch { return false; }
}

export interface DeleteApprovalRequest extends DeleteTarget {
	readonly sessionId?: string;
	readonly executionId: string;
	readonly requestId: string;
	readonly toolCallId: string;
}

export interface CommandApprovalRequest extends CommandApprovalScope {
	sessionId?: string;
	executionId: string;
	requestId: string;
	toolCallId: string;
	command: string;
	cwd: string;
}

export interface IAIAgentService {
	readonly _serviceBrand: undefined;
	readonly status: AgentStatus;
	readonly sessionId?: string;
	readonly isRunning: boolean;
	/** Includes comparisons and confirmed task restores, which have no chat execution. */
	readonly isBusy: boolean;
	/** Changes on every start, even if a task also ends while a dialog is open. */
	readonly taskRevision: number;
	tryAcquireTaskSlot(): (() => void) | undefined;
	readonly execution?: ExecutionSnapshot;
	readonly onDidChangeExecution: Event<void>;
	pause(id: string): boolean;
	resume(id: string, supplement?: ExecutionSupplement): boolean;
	readonly onDidRequestCommandApproval: Event<CommandApprovalRequest>;
	readonly onDidRequestDeleteApproval: Event<DeleteApprovalRequest>;
	respondToDeleteApproval(requestId: string, approved: boolean): void;
	respondToCommandApproval(requestId: string, approved: boolean): void;
	readonly onDidChangeStatus: Event<AgentStatus>;
	readonly onDidAddStep: Event<AgentStep>;
	readonly onDidProgressTool: Event<AgentToolProgress>;
	readonly onDidChangeTasks: Event<Task[]>;
	readonly onDidChangeDelegations: Event<void>;
	readonly delegations: readonly DelegationRecord[];
	delegationRetryTarget(sessionId: string, retry: DelegationRetry, team?: ModelTeam): RetryTarget | undefined;
	messageDelegation(sessionId: string, requestId: string, id: string, text: string, messageId?: string): Promise<boolean>;
	readonly steps: readonly AgentStep[];
	readonly lastResult?: AgentRunResult;
	readonly toolProgress?: readonly AgentToolProgress[];
	readonly lastChecks?: RunChecks;
	readonly tasks: readonly Task[];
	readonly onDidAskQuestion: Event<AskUserQuestionInput & { requestId: string }>;
	readonly onDidEnterPlanMode: Event<{ planFile: string; content: string; requestId: string }>;
	maxSteps: number;
	run(instruction: string, options?: AgentRunOptions): Promise<void>;
	answerQuestion(answer: string, requestId?: string): void;
	approvePlan(approved: boolean, requestId?: string): void;
	stop(): void;
	clearHistory(): void;
	readonly memory: ConversationMemory;
}

/** Track permissions for personal rules and memory already included in this turn. */
class TurnPersonalInputs extends Disposable {
	private grant?: 'allow' | 'confirm';
	private rule = false;
	private trustLost = false;

	constructor(
		private readonly configuration: IConfigurationService,
		private readonly control: AgentExecution,
		private readonly turn: AgentRunOptions,
		private readonly signal: AbortSignal,
		private readonly revoke: (kind: 'memory' | 'rule') => void,
	) {
		super();
		if (!this.trusted()) { control.restrictTools(['LocalMemoryRecall']); }
		if (turn.userMemoryTrust) {
			this._register(turn.userMemoryTrust.onDidChangeTrust(trusted => {
				if (!trusted) {
					this.trustLost = true;
					control.restrictTools(['LocalMemoryRecall']);
					this.check();
				}
			}));
		}
	}

	private trusted(): boolean {
		return !this.trustLost && this.turn.project?.trusted !== false && this.turn.userMemoryTrust?.isWorkspaceTrusted() !== false;
	}

	private policy() {
		return this.trusted() && this.control.permits('LocalMemoryRecall')
			? resolveConfiguredToolPolicy(this.configuration, 'LocalMemoryRecall') : 'deny';
	}

	get used(): boolean { return !!this.grant || this.rule; }

	canIncludeRule(): boolean {
		return !this.signal.aborted && this.trusted() && this.control.permits('read_file')
			&& resolveConfiguredToolPolicy(this.configuration, 'read_file') === 'allow';
	}

	includedRule(): void {
		this.watch();
		this.rule = true;
		this.check();
	}

	canInclude(): boolean { return !this.signal.aborted && this.policy() === 'allow'; }

	private watch(): void {
		if (!this.used) {
			this._register(this.configuration.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration(toolPermissionsSetting)) { this.check(); }
			}));
		}
	}

	included(confirmed: boolean): void {
		this.watch();
		// A later one-call approval cannot authorize a previously injected summary.
		if (!this.grant || !confirmed) { this.grant = confirmed ? 'confirm' : 'allow'; }
		this.check();
	}

	check(): void {
		if (this.signal.aborted) { return; }
		if (this.rule && !this.canIncludeRule()) { this.revoke('rule'); return; }
		if (!this.grant) { return; }
		const policy = this.policy();
		if (policy === 'deny' || policy === 'confirm' && this.grant === 'allow') { this.revoke('memory'); }
	}
}

export class AIAgentService extends Disposable implements IAIAgentService {
	declare readonly _serviceBrand: undefined;

	private _status: AgentStatus = 'idle';
	private _steps: AgentStep[] = [];
	private _lastResult?: AgentRunResult;
	private _currentJournal?: AgentRunJournal;
	get toolProgress(): readonly AgentToolProgress[] | undefined { return this._currentJournal?.toolProgressEvents; }
	private _checks?: RunChecks;
	get lastChecks(): RunChecks | undefined { return this.isRunning ? undefined : this._checks; }
	get lastResult(): AgentRunResult | undefined { return this._lastResult; }
	private _stepCounter = 0;
	private _sessionId?: string;
	private _projectRoot?: string;
	get sessionId(): string | undefined { return this._sessionId; }
	get isRunning(): boolean { return this._toolAbortController !== null; }
	private _taskRevision = 0;
	private _reservedTask?: number;
	get taskRevision(): number { return this._taskRevision; }
	get isBusy(): boolean { return this.isRunning || this._reservedTask !== undefined; }

	tryAcquireTaskSlot(): (() => void) | undefined {
		if (this.isBusy || this._store.isDisposed) { return undefined; }
		const lease = ++this._taskRevision;
		this._reservedTask = lease;
		this._onDidChangeExecution.fire();
		return () => {
			if (this._reservedTask !== lease) { return; }
			this._reservedTask = undefined;
			this._onDidChangeExecution.fire();
		};
	}

	private _control?: AgentExecution;
	get execution(): ExecutionSnapshot | undefined { return this._control?.snapshot; }
	private readonly _onDidChangeExecution = this._register(new Emitter<void>());
	readonly onDidChangeExecution = this._onDidChangeExecution.event;

	private readonly _onDidRequestCommandApproval = this._register(new Emitter<CommandApprovalRequest>());
	readonly onDidRequestCommandApproval = this._onDidRequestCommandApproval.event;
	private readonly _commandApprovals = new Map<string, (approved: boolean) => void>();
	private readonly _onDidRequestDeleteApproval = this._register(new Emitter<DeleteApprovalRequest>());
	readonly onDidRequestDeleteApproval = this._onDidRequestDeleteApproval.event;
	private readonly _deleteApprovals = new Map<string, (approved: boolean) => void>();
	private readonly _externalFileApprovals = new Set<symbol>();
	private _toolAbortController: AbortController | null = null;
	private _toolExecutor: ToolExecutor | null = null;
	private _memory: ConversationMemory = new ConversationMemory();
	private _runUsage: { inputTokens: number; outputTokens: number } | null = null;

	private readonly _onDidChangeStatus = this._register(new Emitter<AgentStatus>());
	readonly onDidChangeStatus = this._onDidChangeStatus.event;

	private readonly _onDidAddStep = this._register(new Emitter<AgentStep>());
	readonly onDidAddStep = this._onDidAddStep.event;
	private readonly _onDidProgressTool = this._register(new Emitter<AgentToolProgress>());
	readonly onDidProgressTool = this._onDidProgressTool.event;

	private readonly _onDidChangeTasks = this._register(new Emitter<Task[]>());
	readonly onDidChangeTasks = this._onDidChangeTasks.event;
	private readonly _onDidChangeDelegations = this._register(new Emitter<void>());
	readonly onDidChangeDelegations = this._onDidChangeDelegations.event;
	private _delegations?: DelegationRun;
	private _delegationScope?: {
		project?: Pick<TurnProject, 'root' | 'target' | 'trusted' | 'restrictRoot'>;
		model: string; connection: string; workspace: string; disabled: readonly string[];
	};
	get delegations(): readonly DelegationRecord[] { return this._delegations?.records ?? []; }

	private readonly _onDidAskQuestion = this._register(new Emitter<AskUserQuestionInput & { requestId: string }>());
	readonly onDidAskQuestion = this._onDidAskQuestion.event;

	private _questionRequestId?: string;
	private _planRequestId?: string;
	private _questionResolve: ((answer: string) => void) | null = null;

	private _planMode: boolean = false;
	private _planApproval: Promise<boolean> | null = null;
	private _planApprovalResolve: ((approved: boolean) => void) | null = null;
	private readonly _onDidEnterPlanMode = this._register(new Emitter<{ planFile: string; content: string; requestId: string }>());
	readonly onDidEnterPlanMode = this._onDidEnterPlanMode.event;

	maxSteps = 20;

	constructor(
		@IAIModelService private readonly aiModelService: IAIModelService,
		@IAIIndexService private readonly indexService: IAIIndexService,
		@IAIContextService private readonly contextService: IAIContextService,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IDiffRecorder private readonly diffStore: IDiffRecorder,
		@IMarkerService private readonly markerService: IMarkerService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		// Phase 2:
		@ITaskManager private readonly taskManager: ITaskManager,
		@ISubAgentManager private readonly subAgentManager: ISubAgentManager,
		@IUserMemoryStore private readonly userMemoryStore: IUserMemoryStore,
		@IStudioFileEdits private readonly fileEdits: IStudioFileEdits,
		@IStudioAgentMiddlewareService private readonly middlewareService: IStudioAgentMiddlewareService,
	) {
		super();
		this._register(this.taskManager.onDidChange(tasks => this._onDidChangeTasks.fire(tasks)));
	}

	get status(): AgentStatus { return this._status; }
	get steps(): readonly AgentStep[] { return this._steps; }
	get tasks(): readonly Task[] { return this.taskManager?.tasks ?? []; }
	get memory(): ConversationMemory { return this._memory; }

	// --- Public API ---------------------------------------------------------

	delegationRetryTarget(sessionId: string, retry: DelegationRetry, team?: ModelTeam): RetryTarget | undefined {
		const context = this._delegations?.retryContext(sessionId, retry);
		if (this.isRunning || !context || !this._delegationScope || team && !this._delegations?.retry(sessionId, retry, team)) { return undefined; }
		const { root, target } = this._delegationScope.project ?? {};
		return { root, target, ...context };
	}

	async messageDelegation(sessionId: string, requestId: string, id: string, text: string, messageId = generateUuid()): Promise<boolean> {
		if (!text.trim() || text.length > 4096 || this.execution?.state !== 'running' || this._status !== 'running'
			|| this.execution.sessionId !== sessionId || this.execution.requestId !== requestId || !this._toolExecutor
			|| !this.delegations.some(item => item.id === id && item.requestId === requestId && item.status === 'running')) { return false; }
		const result = await this._toolExecutor.executeCall('SendMessage', { to: id, message: text, messageId }, undefined, undefined, messageId);
		return result.outcome === 'success';
	}

	async run(instruction: string, turn: AgentRunOptions = {}): Promise<void> {
		if (this.isBusy) { return; }
		const startTime = Date.now();
		const cfgMaxSteps = this.configurationService.getValue<number>('ai.agent.maxSteps');
		if (cfgMaxSteps && cfgMaxSteps > 0) { this.maxSteps = cfgMaxSteps; }
		// Keep the existing workspace-wide archive for unscoped conversations.
		const folders = this.workspaceContextService.getWorkspace().folders;
		let root: string;
		const project = turn.project;
		const source = turn.sourceUserMessage ?? '';
		if (turn.ruleChange) {
			const intent = turn.ruleChange.clarifiedDraft ? completeRuleScope(turn.ruleChange.clarifiedDraft, source) : ruleIntent(source);
			const request = turn.ruleChange.request;
			if (!intent || hasKey(intent, { clarification: true }) || intent.scope !== request.scope || intent.action !== request.action || intent.body !== request.body
				|| !turn.sessionId || !turn.requestId || !project?.trusted || turn.systemInitiated || turn.readOnly || turn.team || turn.delegationRetry
				|| turn.sessionRead || turn.sessionExcerpt || turn.images?.length || instruction !== source
				|| request.scope === 'project' && (!project.root || !folders.some(folder => folder.uri.toString() === project.root?.toString())
					|| folders.length > 1 && !project.restrictRoot) || this.aiModelService.supportsTools?.(turn.projectModel) === false) {
				throw new ExpectedError('请在受信任的本地对话中直接发送一条完整的规则变更请求。');
			}
		}
		const teamRules = turn.team && !turn.delegationRetry ? splitTeamRules(source).rules : undefined;
		if (teamRules !== undefined) { validateTeamRules(teamRules, turn.team!.map(member => ({ name: member.label.model, modelId: member.label.modelId }))); }
		if (turn.teamCoordination !== undefined && (!turn.team || turn.delegationRetry)) {
			throw new ExpectedError('本轮协作需要重新点名参与模型。');
		}
		if (turn.team && (!turn.team.length || !project?.trusted || !project.root || !turn.sessionId || !turn.requestId || turn.readOnly
			|| !turn.delegationRetry && (turn.systemInitiated || !matchesTeamRequest(source, turn.team, turn.teamPipeline, turn.teamCoordination,
				getUserAIConfiguration(this.configurationService, 'ai.modelName', '')))
			|| turn.team.some(member => !teamMemberIdentity(member))
			|| folders.length > 1 && !project.restrictRoot || !folders.some(folder => folder.uri.toString() === project.root?.toString())
			|| project.config?.disabledTools.includes('Agent') || getToolRule(this.configurationService, 'Agent') === 'deny'
			|| this.aiModelService.supportsTools?.(turn.projectModel) === false)) {
			throw new ExpectedError('无法启动模型团队，请核对本轮任务、工作区和委派权限。');
		}
		if (project?.restrictRoot && project.root) {
			root = project.root.fsPath;
		} else if (folders.length > 0) {
			root = folders[0].uri.fsPath;
		} else {
			const home = env.HOME || env.USERPROFILE || '.';
			root = (home + '/.ai-studio/global').replace(/\\/g, '/');
		}

		const cfgModel = this.aiModelService.currentModelId;
		const retry = turn.delegationRetry;
		const previous = retry && this._delegations;
		const repeated = retry && turn.sessionId ? previous?.retry(turn.sessionId, retry, turn.team) : undefined;
		const prior = this._delegationScope;
		const connection = new StringSHA1();
		connection.update(JSON.stringify([this.aiModelService.currentProviderId, getUserAIConfiguration(this.configurationService, 'ai.apiBase', '')]));
		const scope = {
			project: project && { root: project.root, target: project.target, trusted: project.trusted, restrictRoot: project.restrictRoot },
			model: turn.projectModel?.modelId ?? cfgModel, connection: connection.digest(),
			workspace: JSON.stringify(folders.map(folder => [folder.name, folder.uri.toString()])),
			disabled: [...new Set([...(retry && prior ? prior.disabled : []), ...(project?.config?.disabledTools ?? [])])],
		};
		if (retry && (!repeated || !prior || !turn.requestId || turn.readOnly || prior.model !== scope.model || prior.connection !== scope.connection
			|| prior.workspace !== scope.workspace || prior.project?.trusted !== project?.trusted || prior.project?.restrictRoot !== project?.restrictRoot
			|| prior.project?.root?.toString() !== project?.root?.toString() || prior.project?.target?.toString() !== project?.target?.toString())) {
			throw new Error('子任务、项目或模型已变化，无法单独重试。');
		}
		const cfgMaxTokens = this.configurationService.getValue<number>('ai.chat.maxTokens');
		const options: AIRequestOptions = {
			model: turn.projectModel?.modelId ?? cfgModel ?? '', projectModel: turn.projectModel, connection: this.aiModelService.connection,
			temperature: 0, thinking: false, cacheSystemPrompt: true,
			...resolveAgentContextLimits(this.configurationService, cfgMaxTokens, turn.modelWindow, turn.projectModel),
		};
		const memoryStore = new MemoryStore(root, this.fileService, this.logService);
		const controller = new AbortController();
		const runId = new Date(startTime).toISOString().replace(/[:.]/g, '-') + '-' + generateUuid();
		const journal = new AgentRunJournal({ runId, chatSessionId: turn.sessionId, requestId: turn.requestId });
		const attempts = turn.inputRecorder?.trackAttempts((attempt, revision) => {
			journal.attempt(attempt.sequence, attempt.cancelled ? 'cancelled' : attempt.stage === 'submitted' ? 'sent'
				: attempt.stage === 'response' ? 'received' : 'failed', revision ?? null);
		});
		const steps = this.onDidAddStep(step => journal.step(step));
		const cancelRecording = () => {
			journal.cancelRequested();
			turn.inputRecorder?.cancel();
		};
		controller.signal.addEventListener('abort', cancelRecording, { once: true });
		this._taskRevision++;
		this._toolAbortController = controller;
		this._runUsage = null;
		this._planMode = false;
		this._planApproval = null;
		const projectRoot = project?.restrictRoot ? project.root?.toString() : undefined;
		const switched = this._sessionId !== turn.sessionId || this._projectRoot !== projectRoot;
		this._sessionId = turn.sessionId;
		this._projectRoot = projectRoot;
		// A session switch clears the task list synchronously. Publish the new
		// request identity first so only its own chat observes that reset.
		const control = this._control = new AgentExecution(turn.sessionId, turn.requestId, () => this._onDidChangeExecution.fire(), turn.readOnly, !!turn.team);
		if (switched) { this.taskManager.clear(); }
		this.clearHistory();
		this._delegationScope = scope;
		this._delegations = new DelegationRun({
			sessionId: turn.sessionId, requestId: turn.requestId, retryOf: retry?.id,
			cwd: project?.restrictRoot || folders.length === 1 ? root : undefined,
		}, this.taskManager, () => this._onDidChangeDelegations.fire(), previous, turn.team, turn.teamCoordination !== undefined, teamRules);
		this._onDidChangeDelegations.fire();
		this._checks = new RunChecks(runId);
		this._currentJournal = journal;
		if (project?.restrictRoot && project.root) { control.restrictProject(project.root); }
		control.restrictTools(scope.disabled);
		const observeControl = () => {
			if (this._status === 'stopped' || this._status === 'error') { return; }
			const { state, readOnly } = control.snapshot;
			journal.control(state === 'running' && this._status === 'waiting_for_approval' ? 'waiting_for_approval' : state, control.revision, readOnly);
		};
		const controlListener = this.onDidChangeExecution(observeControl);
		const statusListener = this.onDidChangeStatus(observeControl);
		const teamSignal = turn.team && AbortSignal.any(turn.team.map(member => currentTeamBinding(member.route)?.signal ?? AbortSignal.abort()));
		const revokeTeam = () => {
			if (controller.signal.aborted || journal.ended) { return; }
			this._addStep('error', '工作区、模型团队或委派权限已变更，本轮已停止。');
			this.stop();
		};
		teamSignal?.addEventListener('abort', revokeTeam, { once: true });
		this._setStatus('running');
		this._onDidChangeExecution.fire();
		try {
			if (teamSignal?.aborted) { revokeTeam(); }
			const personalInputs = new TurnPersonalInputs(this.configurationService, control, turn, controller.signal, kind => {
				this._addStep('error', kind === 'rule' ? '全局规则读取权限已变化，本轮已停止。' : '用户记忆权限已变化，本轮已停止。');
				this.stop();
			});
			try {
				await this._runSteps(instruction, root, memoryStore, options, controller.signal, turn, switched, control, journal, personalInputs, repeated);
			} catch (err) {
				if (!controller.signal.aborted) {
					this.logService.error('[AIAgentService] Run failed.');
					this._addStep('error', err instanceof Error ? err.message : String(err));
					this._setStatus('error');
				}
			} finally {
				teamSignal?.removeEventListener('abort', revokeTeam);
				if (turn.team && (controller.signal.aborted || control.revision || control.snapshot.readOnly)) {
					this._delegations?.discardTeamRetries();
				}
				personalInputs.dispose();
			}
			if (controller.signal.aborted && this._status !== 'stopped') { this._setStatus('stopped'); }
			if (controller.signal.aborted) { journal.finish('cancelled'); }
			else if (!journal.ended) { journal.finish('failed'); }
			this._lastResult = journal.result();
			// Management turns remain visible only in the originating chat. Do
			// not copy global or session rule text into a project archive.
			if (turn.ruleChange || controller.signal.aborted && !this._steps.length) { return; }
			const agentSession: AgentSession = {
				sessionId: runId,
				runArchive: journal.archive(),
				startedAt: startTime,
				chatSessionId: turn.sessionId,
				endedAt: Date.now(),
				instruction,
				steps: [...this._steps],
				taskSnapshot: this.taskManager?.tasks ?? null,
				turns: [...this._memory.turns],
				status: this._status,
				usage: this._runUsage,
				meta: {
					modelId: options.model || '',
					maxSteps: this.maxSteps,
					maxTokens: options.maxTokens || 0,
				},
			};
			await memoryStore.saveSessionFull(agentSession);
		} finally {
			steps.dispose();
			controlListener.dispose();
			statusListener.dispose();
			attempts?.dispose();
			controller.signal.removeEventListener('abort', cancelRecording);
			this._toolExecutor?.dispose();
			this._toolExecutor = null;
			this._toolAbortController = null;
			this._control = undefined;
			this._currentJournal = undefined;
			this._onDidChangeExecution.fire();
		}
	}

	private async _runSteps(instruction: string, root: string, memoryStore: MemoryStore, options: AIRequestOptions, signal: AbortSignal, turn: AgentRunOptions, switched: boolean, control: AgentExecution, journal: AgentRunJournal, personalInputs: TurnPersonalInputs, repeated?: AgentToolCall): Promise<void> {
		const checks = this._checks;
		const checkpoint = () => control.checkpoint(signal);
		await checkpoint();
		const previous = turn.sessionId
			? await memoryStore.loadLatestForChat(turn.sessionId)
			: (turn.history ? undefined : await memoryStore.loadLastSession());
		if (signal.aborted) { return; }
		if (switched && previous?.taskSnapshot) { this.taskManager.restore(previous.taskSnapshot); }
		const history = turn.history ? mergeArchivedReasoning(turn.history, previous?.turns ?? []) : previous?.turns ?? [];
		for (const t of history) {
			this._memory.addTurn(t.userMessage, t.assistantMessage, t.reasoningContent, t);
		}

		if (signal.aborted) { return; }

		if (turn.ruleChange) {
			this._addStep('thought', instruction, { messageKind: 'instruction' });
			const { request } = turn.ruleChange;
			const required = ['read_file', 'write_file', 'edit_file', ...(request.action === 'remove' ? ['delete_file'] : [])];
			const permitted = () => this._control === control && !control.revision && !control.snapshot.readOnly && control.snapshot.state === 'running'
				&& turn.userMemoryTrust?.isWorkspaceTrusted() !== false && this.aiModelService.connection === options.connection
				&& (request.scope === 'session' || personalInputs.canIncludeRule() && required.every(tool => control.permits(tool) && getToolRule(this.configurationService, tool) !== 'deny'));
			const active = AbortSignal.any([signal, control.interruptSignal]);
			const change = turn.ruleChange;
			const answer = await runRuleChange({ ...change, confirm: async (review, signal) => {
				this._setStatus('waiting_for_approval');
				try { return await change.confirm(review, signal); }
				finally { if (this._control === control) { this._finishApproval(); } }
			} }, active, permitted, async (messages, tool) => {
				if (request.scope === 'global' && request.action !== 'add') { personalInputs.includedRule(); }
				const tools = [tool];
				const onRequestTrace = turn.inputRecorder?.observe('chat', { messages, tools, options, revision: 0 });
				const result = await this._streamToCompletion(messages, tools, { ...options, onRequestTrace }, active, journal, personalInputs);
				return result.calls;
			});
			this._addStep('thought', answer, { messageKind: 'answer' });
			this._memory.addTurn(instruction, answer, undefined, { requestId: turn.requestId, sourceUserMessage: turn.sourceUserMessage });
			journal.finish('success', answer, this._memory.turns.length - 1);
			this._setStatus('stopped');
			return;
		}

		const questions = new Sequencer();
		const notebooks = !!(turn.sessionId && turn.requestId && turn.project?.trusted && !turn.systemInitiated && !repeated
			&& this.fileEdits?.openNotebook && this.workspaceContextService.getWorkspace().folders.some(f => f.uri.scheme === 'file' && !f.uri.authority));
		let proposal = !turn.readOnly && !turn.systemInitiated && !turn.sessionRead && !turn.sessionExcerpt
			&& !repeated && turn.project?.trusted && turn.project.root ? turn.projectMemory?.propose : undefined;
		const team = turn.team;
		const shared = team && turn.teamCoordination !== undefined ? team : undefined;
		const dynamic = team && !turn.teamPipeline && !shared && !repeated && sessionTeamSource(team) !== undefined;
		const assigned = team && !dynamic && !shared && !repeated ? teamAssignments(team, turn.teamPipeline ?? teamRequest(splitTeamRules(turn.sourceUserMessage!).task)!) : undefined;
		const backgroundTasks = !team && turn.sessionId && turn.requestId && turn.project?.trusted && !turn.readOnly && !turn.systemInitiated
			? turn.backgroundTasks?.bind({ sessionId: turn.sessionId, requestId: turn.requestId, signal, control, project: turn.project,
				projectModel: turn.projectModel, modelWindow: turn.modelWindow, connection: options.connection })
			: undefined;
		// 0.3: Reuse a single ToolExecutor for the entire agent run
		this._toolExecutor = new ToolExecutor(
			this.fileService, this.logService, this.diffStore,
			this.indexService, this.markerService, this.workspaceContextService,
			this.configurationService, signal,
			this.taskManager, this.subAgentManager, this.userMemoryStore,
			// Phase 3: AskUserQuestion callback
			(qInput: AskUserQuestionInput) => questions.queue(() => {
				if (signal.aborted || control.interruptSignal.aborted || this._control !== control) { return Promise.resolve(''); }
				if (!this._onDidAskQuestion.hasListeners()) { throw new Error('No user interface is available for questions.'); }
				return new Promise<string>((resolve) => {
					this._questionResolve = resolve;
					this._questionRequestId = generateUuid();
					if (qInput.workspaceTarget || qInput.toolConfirmation) { this._setStatus('waiting_for_approval'); }
					this._onDidAskQuestion.fire({ ...qInput, requestId: this._questionRequestId });
				});
			}),
			// Phase 3: EnterPlanMode callback
			() => { this._planMode = true; },
			// Phase 3: ExitPlanMode callback
			(planFile: string, content: string) => {
				this._addStep('plan', content);
				control.interruptSignal.throwIfAborted();
				const requestId = this._planRequestId = generateUuid();
				this._planApproval = new Promise(resolve => { this._planApprovalResolve = resolve; });
				this._setStatus('waiting_for_approval');
				if (this._onDidEnterPlanMode.hasListeners()) { this._onDidEnterPlanMode.fire({ planFile, content, requestId }); }
				else { queueMicrotask(() => this.approvePlan(false, requestId)); }
			},
			undefined, { sessionId: turn.sessionId, requestId: turn.requestId, inputRecorder: turn.inputRecorder, control, delegations: this._delegations,
				backgroundTasks, notebooks, team,
				onUserMemoryRecalled: confirmed => personalInputs.included(confirmed),
				onExternalApproval: () => {
					const id = Symbol();
					this._externalFileApprovals.add(id);
					this._setStatus('waiting_for_approval');
					return () => {
						this._externalFileApprovals.delete(id);
						if (this._control === control) { this._finishApproval(); }
					};
				},
				artifacts: turn.artifacts,
				onCommittedEdit: (hunk, id) => {
					journal.change(hunk, id);
					if (!journal.ended && !hunk.external) { checks?.edited(hunk.filePath); }
				},
				modelWindow: turn.modelWindow, projectModel: turn.projectModel, connection: options.connection,
				sourceUserMessage: turn.systemInitiated ? undefined : turn.sourceUserMessage,
				approveDelete: (id, target, childSignal) => this._requestDeleteApproval(id, target, childSignal) }, this.fileEdits,
			proposal ? async text => {
				// Only the main agent gets this capability. Consume it even on
				// refusal, so a second call in the same batch cannot prompt again.
				const confirm = proposal;
				proposal = undefined;
				return confirm ? confirm(text) : false;
			} : undefined,
		);

		this._addStep('thought', instruction, { messageKind: 'instruction' });
		await checkpoint();
		if (!repeated && turn.sourceUserMessage && !turn.systemInitiated && !turn.readOnly && control.permits('delete_file') && this.fileEdits?.useNative) {
			await this._toolExecutor.prepareNamedDeletions(turn.sourceUserMessage);
			await checkpoint();
		}

		let requestInstruction = (turn.readOnly ? '本次任务只读，请仅分析资料，禁止修改、执行命令或发起外部工具调用。\n\n' : '')
			+ (turn.requestInstruction ?? instruction) + (turn.sessionExcerpt ?? '');
		let messages = await this.contextService.buildContext({
			instruction: requestInstruction,
			canIncludeUserMemory: () => !repeated && personalInputs.canInclude(),
			onUserMemoryIncluded: () => personalInputs.included(false),
			personalRule: { allowed: () => personalInputs.canIncludeRule(), included: () => personalInputs.includedRule() },
			sessionRules: turn.project?.trusted && (!turn.systemInitiated || !!turn.delegationRetry) ? turn.sessionRules : undefined,
			onInstructions: (block, scope) => control.setProjectInstructions(block, scope),
			project: turn.project && {
				root: turn.project.root, target: turn.project.target, trusted: turn.project.trusted,
				canVerifyLocalRules: () => !signal.aborted && !repeated && !turn.systemInitiated && !turn.readOnly
					&& turn.userMemoryTrust?.isWorkspaceTrusted() !== false && control.permits('read_file')
					&& getToolRule(this.configurationService, 'read_file') !== 'deny',
				configUri: turn.project.configUri, configDisk: turn.project.configDisk, configDigest: turn.project.configDigest,
				promptTemplate: turn.project.config?.promptTemplate,
			},
			excludeActiveEditor: turn.readOnly || !!repeated,
			inputRecorder: turn.inputRecorder,
			memory: this._memory,
			topK: 5,
		});
		if (signal.aborted) { return; }
		if (repeated) {
			// The parent model is deliberately not re-entered: that could replay
			// successful siblings or propose the same write a second time.
			const agentTool = getAgentTools().find(tool => tool.name === 'Agent')!;
			const definition = team ? teamAgentTool(agentTool, team) : agentTool;
			await executeToolBatch([repeated], (call, blocked) => this._executeTool(call, root, signal,
				control.denial('Agent', 0) ?? blocked, validateToolCall(call, definition), undefined, undefined, definition),
			signal, checkpoint, this._delegations);
			const item = this.delegations.find(row => row.retryOf === turn.delegationRetry?.id);
			if (item?.status !== 'completed') { throw new Error(item?.text || '子任务未完成。'); }
			const answer = item.text || '子任务已完成。';
			this._addStep('thought', answer, { messageKind: 'answer' });
			this._memory.addTurn(instruction, answer, undefined, { requestId: turn.requestId });
			journal.finish('success', answer, this._memory.turns.length - 1);
			this._setStatus('stopped');
			return;
		}
		if (turn.images?.length) {
			const current = messages.findLast(message => message.role === 'user');
			if (current) {
				current.content = [...(typeof current.content === 'string' ? [{ type: 'text' as const, text: current.content }] : current.content), ...turn.images];
				turn.inputRecorder?.bindImages(current);
			}
		}
		// Inject relevant code from index
		if (this.indexService?.isReady && !turn.readOnly && turn.project?.trusted !== false) {
			await checkpoint();
			try {
				// Indexing provider files does not authorize sending their contents to a model.
				const results = await this.indexService.search(instruction, 5, signal, control.projectRoot, 'local');
				const snippets = results.flatMap(snippet => {
					if (snippet.resource && snippet.resource.scheme !== 'file') { return []; }
					const { filePath, startLine, endLine } = snippet;
					if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) { return []; }
					// Relative index entries are always relative to the index's
					// primary folder, even when this turn selected another one.
					const uri = URI.file(isAbsolute(filePath) ? filePath : resolve(this.workspaceContextService.getWorkspace().folders[0]?.uri.fsPath ?? root, filePath));
					const folder = this.workspaceContextService.getWorkspaceFolder(uri);
					if (turn.project?.restrictRoot && folder?.uri.toString() !== turn.project.root?.toString()) { return []; }
					return folder?.uri.scheme === 'file' && !isSensitiveFile(uri.fsPath) ? [{ snippet, uri, root: folder.uri }] : [];
				});
				if (snippets.length && typeof messages[0]?.content === 'string') {
					let codeBlock = '\n\n## Relevant Code\n\n';
					for (const { snippet: s, uri, root } of snippets) {
						const ext = (s.filePath.split('.').pop() || '');
						codeBlock += '```' + ext + ':' + s.filePath + ':' + s.startLine + '\n';
						const offset = messages[0].content.length + codeBlock.length;
						codeBlock += s.content + '\n```\n\n';
						// A line-oriented CRLF hit may retain the last carriage return.
						// Monaco's full-line range ends before that line terminator.
						const content = s.content.replace(/\r$/, '');
						turn.inputRecorder?.document({ kind: 'retrieval', treatment: 'included', snippet: snippetFingerprint(uri, content) }, uri, root, {
							startLineNumber: s.startLine, startColumn: 1, endLineNumber: s.endLine,
							endColumn: content.slice(content.lastIndexOf('\n') + 1).length + 1
						}, messages[0], { offset, length: content.length });
					}
					messages[0].content += codeBlock;
				}
			} catch { /* index unavailable */ }
		}

		const MAX_BACKOFF_MS = 30_000;
		const BASE_BACKOFF_MS = 500;
		let step = 0;
		let consecutiveErrors = 0;
		let revision = 0;

		// Reserve aliases before checking availability. Losing a registration
		// must never redirect its calls to another adapter with the same name.
		const skills = new TurnSkills(!turn.readOnly && !turn.systemInitiated && turn.project?.trusted ? turn.skills ?? [] : []);
		const builtIns = [...getBuiltInTools(), ...getAgentTools().map(tool => team && tool.name === 'Agent' ? teamAgentTool(tool, team) : tool)];
		const skillDefinition = skills.definition(builtIns.find(tool => tool.name === 'Skill')!, options);
		const externalTools = new Map<string, AgentExternalTool>();
		for (const external of turn.externalTools ?? []) {
			const name = external.definition.name;
			if (!builtIns.some(tool => tool.name === name) && !externalTools.has(name)) {
				externalTools.set(name, external);
				const key = toolPermissionKey(name, external.identity ?? true);
				if (key && turn.project?.config?.disabledTools.includes(key)) { control.restrictTools([name]); }
			}
		}
		const catalog = [...builtIns.flatMap(tool => tool.name === 'Skill' ? skillDefinition ?? [] : tool),
			...Array.from(externalTools.values(), tool => ({ ...tool.definition }))];
		const available = ({ name }: AITool) => {
			const external = externalTools.get(name);
			return this.aiModelService.supportsTools?.(turn.projectModel) !== false && control.permits(name)
				&& (name !== 'NotebookRead' && name !== 'NotebookEdit' || notebooks)
				&& (name !== 'BackgroundTask' || !!backgroundTasks)
				&& (name !== 'ProposeProjectMemory' || !!proposal && !control.revision)
				&& getToolRule(this.configurationService, name, external ? external.identity ?? true : undefined) !== 'deny'
				&& (!external || externalToolIsCurrent(external, name))
				&& !(turn.readOnly && (name === 'TaskGet' || name === 'TaskList')) && (name !== 'delete_file' || this.fileEdits?.useNative);
		};
		for (const id of skills.manual) {
			await checkpoint();
			const call = { id: generateUuid(), name: 'Skill', input: { id } };
			const skill = skills.invocation(id, 'manual', call.id, { messages, tools: catalog.filter(available), options, recorder: turn.inputRecorder });
			const result = await this._executeTool(call, root, signal, control.denial(call.name, 0), undefined, undefined, skill);
			if (signal.aborted) { return; }
			if (result.is_error) { throw new ExpectedError(typeof result.content === 'string' ? result.content : '未加载所选技能。'); }
		}
		let reading: Awaited<ReturnType<typeof readSessionMaterials>> | undefined;
		if (turn.sessionRead) {
			await checkpoint();
			reading = await readSessionMaterials(turn.sessionRead, {
				signal, options, task: turn.sourceUserMessage ?? '', messages, tools: catalog.filter(available),
				read: async (history, budget, abort) => {
					await checkpoint();
					abort.throwIfAborted();
					const onRequestTrace = turn.inputRecorder?.observe('summary', { messages: history, tools: [], options: budget, sessionReading: true });
					const result = await this._streamToCompletion(history, [], { ...budget, onRequestTrace }, abort, journal, personalInputs);
					if (result.calls.length) { throw new SessionBatchError('read'); }
					return result.text;
				},
			});
			requestInstruction += reading.material;
			turn.inputRecorder?.appendSessionMaterial(reading.material);
		}
		let usedProjectMemory = false;
		if (turn.project?.trusted && turn.project.root && turn.projectMemory) {
			await checkpoint();
			const snapshot = await turn.projectMemory.read();
			if (signal.aborted) { return; }
			if (snapshot) { usedProjectMemory = appendProjectMemory(snapshot, turn.project.root, messages, catalog.filter(available), options, turn.inputRecorder); }
			else { proposal = undefined; }
		}
		if (team && !signal.aborted) {
			const definition = builtIns.find(tool => tool.name === 'Agent')!;
			if (!available(definition)) { throw new ExpectedError('本轮无法使用团队委派。'); }
			if (typeof messages[0]?.content !== 'string' || messages[0].role !== 'system') { throw new ExpectedError('无法加载团队分工。'); }
			if (assigned) {
				// Host-issued calls go through the same permission checks, middleware,
				// dependency scheduler and change journal as model-issued calls.
				const blocks = await executeToolBatch(assigned, (call, blocked) => this._executeTool(call, root, signal,
					control.denial('Agent', 0) ?? blocked, validateToolCall(call, definition), undefined, undefined, definition),
				signal, checkpoint, this._delegations);
				messages[0].content += '\nThe user explicitly assigned this pipeline. Summarize the actual task results by role, including failures and blocked work. Do not repeat any task.';
				messages.push(assistantToolMessage({ text: '', calls: assigned }), { role: 'tool', content: blocks });
			} else {
				messages[0].content += '\nWorkspace team enabled for this turn. Act as coordinator. Use Agent to assign the requested work by role: '
					+ JSON.stringify(team.map(item => item.label.role)) + '. Include the relevant context and names of intended peers. Use dependsOn for handoffs. Report only verified outcomes.';
				if (shared) { messages[0].content += '\n' + coordinationInstruction; }
				if (dynamic) { messages[0].content += '\n' + dynamicTeamInstruction; }
				if (sessionTeamSource(team) !== undefined) { messages[0].content += '\n' + teamResearchInstruction; }
				if (splitTeamRules(turn.sourceUserMessage ?? '').rules) {
					messages[0].content += '\nThe host attaches the user’s shared rules verbatim to each task. Do not repeat those rules in Agent prompts. They do not grant tool permissions.';
				}
			}
		}
		if (!signal.aborted) { await turn.inputRecorder?.prepareGitContext(messages[0]); }
		let reminded = false;
		const sourceMessage = turn.sourceUserMessage ?? '';
		const participation = () => shared && teamParticipation(shared, this.delegations, turn.sessionId!, turn.requestId!);
		const unfinished = () => team && !shared && !repeated && sessionTeamSource(team) !== undefined
			? dynamicTeamIssues(team, this.delegations, turn.sessionId!, turn.requestId!) : undefined;
		const finishIncomplete = (state: Pick<ReturnType<typeof teamParticipation>, 'completed' | 'report'>) => {
			const answer = state.report(sourceMessage);
			this._addStep('thought', answer, { messageKind: 'answer' });
			this._memory.addTurn(instruction, answer, undefined, { requestId: turn.requestId, sourceUserMessage: turn.sourceUserMessage });
			journal.finish(state.completed ? 'partial' : 'failed', answer, this._memory.turns.length - 1);
			this._setStatus('stopped');
		};
		while (step < this.maxSteps && !signal.aborted && this._status === 'running') {
			await checkpoint();
			revision = control.appendSupplements(messages, revision, turn.inputRecorder);
			// Recompute tools each iteration so plan-mode restrictions take effect immediately
			let tools = assigned ? [] : (this._planMode ? builtIns.filter(t => allowedInPlan(t.name)) : catalog).filter(available);
			const state = participation();
			const needsPlan = dynamic && !this.delegations.length;
			const issues = unfinished();
			const withholdAnswer = state?.incomplete || needsPlan || !!issues;
			if (dynamic) { tools = tools.filter(tool => tool.name === 'Agent' || tool.name === 'SendMessage'); }
			if (state) {
				// A named coordinator delegates through the host only. Never offer
				// completed roles again, even if it chooses a different task name.
				if (!state.remaining.length && state.incomplete) { finishIncomplete(state); return; }
				tools = state.remaining.length ? tools.flatMap(tool => tool.name === 'Agent'
					? [teamAgentTool(tool, state.remaining)] : tool.name === 'SendMessage' ? [tool] : []) : [];
			}
			if (!tools.some(tool => tool.name === 'write_file') || getUserAIConfiguration<string>(this.configurationService, 'ai.commandSandbox', 'required') !== 'required') {
				tools = tools.map(withoutCommandOutputFile);
			}
			let result: AgentTurn;
			let displayed = false;
			try {
				const recorder = turn.inputRecorder;
				recorder?.trackToolResults(messages);
				messages = await compactAgentContext({
					messages, tools, options, instruction: requestInstruction, signal,
					origins: recorder?.origins, includeDefaultPrompt: true,
					onCompacted: stats => recorder?.compacted(stats),
					summarize: async (history, maxTokens, coverage) => {
						await checkpoint();
						const summaryOptions = { ...options, maxTokens };
						const onRequestTrace = recorder?.observe('summary', { messages: history, tools: [], options: summaryOptions, coverage });
						return (await this._streamToCompletion(history, [], { ...summaryOptions, onRequestTrace }, signal, journal, personalInputs)).text;
					},
				});
				await checkpoint();
				if (control.revision !== revision) { continue; }
				// A summary request or a pause can outlive an external registration.
				// Only remove tools here to stay within the previously computed budget.
				if (externalTools.size) { tools = tools.filter(available); }
				step++;
				const onRequestTrace = recorder?.observe('chat', { messages, tools, options, revision });
				const publish = turn.onTextDelta;
				turn.onBeginAnswer?.();
				let prefix = '';
				result = await this._streamToCompletion(messages, tools, { ...options, onRequestTrace }, signal, journal, personalInputs, delta => {
					// A coordinator can claim completion before it calls a single
					// member. Only publish the summary after all reports arrived.
					if (withholdAnswer) { return; }
					journal.answerDelta(delta.length);
					if (!publish) { return; }
					if (!displayed) {
						prefix += delta;
						if (!prefix.trim()) { return; }
						delta = prefix;
						prefix = '';
						displayed = true;
					}
					publish(delta);
				});
				reading?.finish(!!result.text.trim() || result.calls.length > 0);
			} catch (err) {
				if (signal.aborted) { return; }
				consecutiveErrors++;
				// Retrying a reply already visible in chat would append it a second time.
				const isRetryable = !displayed && _isRetryableError(err);
				if (!(err instanceof ExpectedError)) {
					this.logService.error('[AIAgentService] stream error (retryable=' + isRetryable + ')');
				}

				if (!isRetryable || consecutiveErrors >= 5) {
					const code = err instanceof ModelConnectionError || err instanceof ModelNotConfiguredError ? 'studio.modelConnection' : undefined;
					this._addStep('error', (displayed ? '回复已中断，以上内容可能不完整。' : '任务已停止。') + describeModelError(err)
						+ (consecutiveErrors >= 5 ? '（已达到重试上限）' : ''), { code });
					this._setStatus('error');
					return;
				}

				const backoffMs = Math.min(BASE_BACKOFF_MS * Math.pow(2, consecutiveErrors - 1), MAX_BACKOFF_MS);
				this._addStep('thought', '请求失败，' + (backoffMs / 1000).toFixed(1) + ' 秒后重试（' + consecutiveErrors + '/5）。', { isRetry: true });
				if (signal.aborted) { return; }
				const interrupt = control.interruptSignal;
				if (interrupt.aborted) { continue; }
				const delay = timeout(backoffMs);
				const cancelDelay = () => delay.cancel();
				interrupt.addEventListener('abort', cancelDelay, { once: true });
				try { await delay; } catch (error) { if (!interrupt.aborted) { throw error; } }
				finally { interrupt.removeEventListener('abort', cancelDelay); }
				continue;
			}

			await checkpoint();
			if (this._status !== 'running') { break; }
			consecutiveErrors = 0;

			if (!result.calls.length) {
				if (needsPlan && !reminded && !revision && step < this.maxSteps && tools.some(tool => tool.name === 'Agent')
					&& typeof messages[0]?.content === 'string') {
					reminded = true;
					messages[0].content += '\nNo team task has run yet. Choose the first concrete task from the goal and dispatch it with Agent now.';
					continue;
				}
				if (state?.incomplete) {
					if (!reminded && !revision && step < this.maxSteps && state.canRemind
						&& tools.some(tool => tool.name === 'Agent') && typeof messages[0]?.content === 'string') {
						reminded = true;
						messages[0].content += '\nThere are unassigned roles. Call Agent now only for ' + JSON.stringify(state.remaining.map(item => item.label.role)) + '. Do not repeat earlier work.';
						continue;
					}
					finishIncomplete(state);
					return;
				}
				if (issues) { finishIncomplete(issues); return; }
				if (team && !this.delegations.some(row => row.member)) {
					throw new ExpectedError('本轮没有启动团队成员。请检查委派权限，或用“[@模型配置名] 任务”逐行指定分工。');
				}
				// Emit the model's text response so it shows in the chat
				if (result.text && result.text.trim()) {
					this._addStep('thought', result.text.trim(), { messageKind: 'answer' });
				} else {
					// Empty response — show an actionable error message
					this.logService.warn('[AIAgentService] Empty response from model — check apiType, endpoint, and model ID.');
					this._addStep('thought', '模型返回了空回复。请检查模型设置中的接口类型、服务地址、模型 ID 和 API 密钥。当前模型为 ' + (this.aiModelService.currentModelId || '(未设置)') + '，接口类型为 ' + this.aiModelService.currentProviderId);
				}
				await checkpoint();
				if (control.revision !== revision) {
					if (result.text) { messages.push(assistantToolMessage(result)); }
					continue;
				}
				// A provider may repeat memory, a template or a selected excerpt in hidden reasoning.
				// Keep its tool continuation within this run, out of future turns.
				this._memory.addTurn(instruction, result.text, !this._toolExecutor.hasReadNotebook && !skills.hasLoaded && !usedProjectMemory && !personalInputs.used && turn.requestInstruction === undefined && turn.sessionExcerpt === undefined && !turn.sessionRead ? result.reasoningContent : undefined, {
					requestId: turn.requestId,
					sourceUserMessage: turn.sourceUserMessage ?? instruction,
				});
				journal.finish('success', result.text, this._memory.turns.length - 1);
				this._setStatus('stopped');
				break;
			}

			if (!withholdAnswer && result.text.trim()) { this._addStep('thought', result.text.trim(), { messageKind: 'preamble' }); }
			turn.onToolPreamble?.();
			messages.push(assistantToolMessage(withholdAnswer ? { ...result, text: '' } : result));
			// Check both the advertised set and current mode. A sibling call can enter plan mode.
			let planPresented = false;
			const blocks = await executeToolBatch(result.calls, async (call, dependencyBlock) => {
				const definition = tools.find(t => t.name === call.name);
				const external = externalTools.get(call.name);
				// MCP accepts full JSON Schema, including unions and references. Do
				// not run our intentionally smaller built-in schema validator on it.
				const invalid = call.inputError ?? (definition && !external ? validateToolCall(call, definition) : undefined);
				let blocked = definition ? dependencyBlock : 'Tool was not offered for this turn.';
				if (call.name === 'run_command' && Object.hasOwn(call.input, 'stdoutFile') && !definition?.input_schema.properties.stdoutFile) {
					blocked = 'Saving command output was not offered for this turn.';
				}
				if (planPresented) { blocked = 'Wait for a new model turn after plan review.'; }
				if (this._planMode && !allowedInPlan(call.name)) { blocked = 'Tool is unavailable during read-only planning.'; }
				if (!this._planMode && call.name === 'ExitPlanMode') { blocked = 'Enter plan mode before submitting a plan.'; }
				blocked = control.denial(call.name, revision) ?? blocked;
				const skill = call.name === 'Skill' && definition && !invalid ? skills.invocation(call.input.id, 'automatic', call.id,
					{ messages, tools, options, recorder: turn.inputRecorder }) : undefined;
				const block = await this._executeTool(call, root, signal, blocked, invalid, external, skill, definition);
				if (this._planApproval) { planPresented = true; }
				return block;
			}, signal, checkpoint, this._delegations);
			const results: AIMessage = { role: 'tool', content: blocks };
			messages.push(results);
			if (turn.inputRecorder) {
				// Bind the receipt to the actual tool message, including after compaction.
				for (const [index, block] of blocks.entries()) {
					const call = result.calls[index];
					const external = externalTools.get(call.name);
					if (!external?.provider || block.type !== 'tool_result' || block.tool_use_id !== call.id) { continue; }
					const { extensionId, name, capabilities } = external.provider;
					if (external.identity?.type !== 'extension' || external.identity.id !== 'ai.' + extensionId.toLowerCase() + '.' + name) { continue; }
					turn.inputRecorder.source({
						kind: 'extensionTool', treatment: 'included',
						provider: { extensionId, name, capabilities, isError: !!block.is_error },
					}, results);
				}
			}

			// Phase 3: Pause for plan approval — wait inline so listeners stay alive
			if (this._planApproval) {
				const approved = await this._planApproval;
				this._planApproval = null;
				this._planApprovalResolve = null;
				if (signal.aborted) { return; }
				if (control.interruptSignal.aborted || revision !== control.revision) {
					this._setStatus('running');
					messages.push({ role: 'user', content: '计划确认已失效，请保持规划模式并重新提交计划。' });
					continue;
				}
				if (approved) {
					this._planMode = false;
					this._setStatus('running');
					messages.push({
						role: 'user',
						content: 'The user has approved your implementation plan. Proceed with the implementation using the full tool set.',
					});
					continue;
				} else {
					this._planMode = false;
					this._setStatus('stopped');
					this._addStep('thought', '用户已拒绝计划。');
					break;
				}
			}
			continue;
		}

		if (this._status === 'running') { await checkpoint(); }
		if (step >= this.maxSteps && this._status === 'running' && !signal.aborted) {
			const state = participation();
			if (state?.incomplete) { finishIncomplete(state); return; }
			const issues = unfinished();
			if (issues) { finishIncomplete(issues); return; }
			this._addStep('thought', '已达到本次任务的步数上限（' + this.maxSteps + '）。');
		}
		if ((this._status as string) === 'running') {
			this._setStatus('stopped');
		}
	}

	pause(id: string): boolean {
		if (this._status !== 'running' && this._status !== 'waiting_for_approval') { return false; }
		if (!this._control?.pause(id)) { return false; }
		this._dismissPending();
		return true;
	}

	resume(id: string, supplement?: ExecutionSupplement): boolean {
		return this._control?.resume(id, supplement) ?? false;
	}

	stop(): void {
		if (!this._toolAbortController) { this._setStatus('stopped'); return; }
		this._control?.stop();
		this._toolAbortController.abort();
		this._dismissPending();
	}

	private _dismissPending(): void {
		this.answerQuestion('', this._questionRequestId);
		this.approvePlan(false);
		for (const resolve of this._commandApprovals.values()) { resolve(false); }
		for (const resolve of this._deleteApprovals.values()) { resolve(false); }
	}

	clearHistory(): void {
		this._checks = undefined;
		this._lastResult = undefined;
		this._steps = [];
		this._stepCounter = 0;
		this._memory.clear();
		this._delegations = undefined;
		this._delegationScope = undefined;
		this._onDidChangeDelegations.fire();
	}

	answerQuestion(answer: string, requestId?: string): void {
		if (this._questionResolve && requestId && requestId === this._questionRequestId) {
			this._questionResolve(answer);
			this._questionResolve = null;
			this._questionRequestId = undefined;
			if (this._status === 'waiting_for_approval') { this._finishApproval(); }
		}
	}

	approvePlan(approved: boolean, requestId?: string): void {
		if (this._planApprovalResolve && (!requestId || requestId === this._planRequestId)) {
			this._planRequestId = undefined;
			this._planApprovalResolve(approved);
			this._planApprovalResolve = null;
		}
	}

	// --- Internal ------------------------------------------------------------

	private _setStatus(s: AgentStatus) { this._status = s; this._onDidChangeStatus.fire(s); }

	private _addStep(type: AgentStep['type'], content: string, details?: StudioArtifactReceipt & { call?: AgentToolCall; toolUseStep?: number; outcome?: ToolOutcome; code?: AgentStep['code']; isRetry?: boolean; messageKind?: AgentStep['messageKind'] }) {
		const { call, outcome, code } = details ?? {};
		const step: AgentStep = {
			stepNumber: ++this._stepCounter, type, content, toolName: call?.name, toolInput: type === 'tool_use' ? call?.input : undefined, toolCallId: call?.id, outcome, isError: outcome && outcome !== 'success', timestamp: Date.now(),
			...(code ? { code } : {}),
			...(details?.toolUseStep !== undefined && { toolUseStep: details.toolUseStep }),
			...(details?.isRetry ? { isRetry: true } : {}),
			...(details?.messageKind ? { messageKind: details.messageKind } : {}),
			...(details?.artifacts?.length && { artifacts: details.artifacts }),
			...(details?.artifactIssue && { artifactIssue: details.artifactIssue }),
		};
		this._steps.push(step);
		this._onDidAddStep.fire(step);
		return step;
	}

	private _streamToCompletion(messages: AIMessage[], tools: AITool[], options: AIRequestOptions, signal: AbortSignal, journal: AgentRunJournal, personalInputs: TurnPersonalInputs, onTextDelta?: (text: string) => void): Promise<AgentTurn> {
		// Middleware may have awaited approval since the last check.
		return collectAgentTurn({ streamChat: (...args) => {
			personalInputs.check();
			signal.throwIfAborted();
			return this.aiModelService.streamChat(...args);
		} }, messages, tools, options, signal, usage => {
			this._runUsage = {
				inputTokens: (this._runUsage?.inputTokens ?? 0) + usage.inputTokens,
				outputTokens: (this._runUsage?.outputTokens ?? 0) + usage.outputTokens,
			};
			journal.usage(this._runUsage);
		}, onTextDelta, this.middlewareService);
	}

	private async _invokeExternal(external: AgentExternalTool, call: AgentToolCall, signal: AbortSignal, audit: AuditCall | undefined, progress: (value: ToolProgressValue) => void) {
		const control = this._control;
		const { sessionId, requestId } = control?.snapshot ?? {};
		const history = this.diffStore.taskHistory;
		const onDispatch = createSingleCallFunction(() => history.markUnverified(sessionId, requestId, '外部工具的文件改动无法逐项核实归属。'));
		if (external.reportsDispatch === true) {
			// A delayed notification can still invalidate task undo, but must
			// never replace a terminal audit result with "started".
			let state: 'pending' | 'requested' | 'approved' | 'sent' | 'finished' = 'pending';
			try {
				return await external.invoke(call, signal, control?.interruptSignal, () => {
					onDispatch();
					if (state !== 'finished' && state !== 'sent') {
						state = 'sent';
						audit?.record('started');
						progress({ phase: 'running' });
					}
				}, decision => {
					if (decision === 'requested' && state === 'pending') {
						state = 'requested';
						audit?.record('requested', 'user');
					} else if (decision === 'approved' && state === 'requested') {
						state = 'approved';
						audit?.record('approved', 'user');
					}
				});
			} finally {
				state = 'finished';
			}
		}
		// Legacy adapters cannot distinguish an approval request from execution.
		onDispatch();
		return external.invoke(call, signal, control?.interruptSignal);
	}

	private _executeTool(call: AgentToolCall, root: string, signal: AbortSignal, blocked?: string, invalid?: string, external?: AgentExternalTool, skill?: SkillInvocation, definition?: AITool): Promise<AIMessageContent> {
		if (blocked || invalid || !this.middlewareService.active) { return this._dispatchTool(call, root, signal, blocked, invalid, external, skill); }
		const control = this._control;
		const revision = control?.revision ?? 0;
		const path = !external && definition && call.name === 'read_file' && typeof call.input.path === 'string' ? call.input.path : undefined;
		return withStudioMiddleware(this.middlewareService, { kind: 'tool', tool: external ? 'external' : call.name, delegated: false, path }, signal, invocation => {
			const replacement = invocation.path;
			const actual = path && replacement ? { ...call, input: { ...call.input, path: replacement } } : call;
			const redirect = path && replacement ? { original: path, changedBy: invocation.changedBy, isCurrent: () => invocation.path === replacement } : undefined;
			const invalid = definition && !external ? validateToolCall(actual, definition) : undefined;
			const denied = signal.aborted || this._control !== control ? '任务已中断，操作未执行。'
				: this._planMode && !allowedInPlan(call.name) ? 'Tool is unavailable during read-only planning.'
					: control?.denial(call.name, revision);
			return this._dispatchTool(actual, root, signal, denied, invalid, external, skill, redirect);
		}, result => !result.is_error ? 'completed' : signal.aborted ? 'cancelled' : 'failed');
	}

	private async _dispatchTool(call: AgentToolCall, root: string, signal: AbortSignal, blocked?: string, invalid?: string, external?: AgentExternalTool, skill?: SkillInvocation, redirect?: StudioReadRedirect): Promise<AIMessageContent> {
		const fileChange = !external && (call.name === 'edit_file' || call.name === 'write_file' || call.name === 'delete_file');
		// Persistent tool details must not duplicate edits sourced from a draft.
		// An output path is a proposal. Only the verified target in the approval
		// and the result can describe which project received a command's output.
		const recorded = external?.provider ? { ...call, input: { extensionId: external.provider.extensionId, tool: external.provider.name } }
			: call.name === 'LocalMemoryRecall' ? { ...call, input: {} }
			: call.name === 'NotebookRead' || call.name === 'NotebookEdit' ? { ...call, input: { path: typeof call.input.path === 'string' ? call.input.path : undefined } }
			: call.name === 'BackgroundTask' ? { ...call, input: { action: call.input.action } }
			: call.name === 'Skill' ? { ...call, input: { ...skill?.receipt } } : call.name === 'Agent'
			? { ...call, input: { name: call.input.name, description: call.input.description, subagent_type: call.input.subagent_type, ...(call.input.run_in_background === true ? { run_in_background: true } : {}) } }
			: call.name === 'SendMessage' ? { ...call, input: { to: call.input.to } }
			: fileChange ? { ...call, input: { path: call.input.path } }
			: !external && call.name === 'run_command' && Object.hasOwn(call.input, 'stdoutFile')
				? { ...call, input: { command: call.input.command } } : call;
		const journal = this._currentJournal;
		const toolUseStep = this._addStep('tool_use', call.name, { call: recorded }).stepNumber;
		const progress = (value: ToolProgressValue) => {
			if (!journal || this._currentJournal !== journal || signal.aborted) { return; }
			const event = journal.toolProgress(toolUseStep, call.id, value);
			if (event) { this._onDidProgressTool.fire(event); }
		};
		if (this._control?.interruptSignal.aborted) { blocked = '任务已中断，操作未执行。'; }
		const images: AIMessageContent[] = [];
		if (!blocked && !invalid && external && resolveConfiguredToolPolicy(this.configurationService, call.name, {
			external: external.identity ?? true, planMode: this._planMode, readOnly: this._control?.snapshot.readOnly,
		}) === 'deny') { blocked = '当前权限不允许调用此外部工具。'; }
		if (!blocked && !invalid && external && !externalToolIsCurrent(external, call.name)) { blocked = '外部工具已失效，未执行本次调用。'; }
		const { sessionId, requestId } = this._control?.snapshot ?? {};
		// Executable built-ins record decisions and results inside ToolExecutor.
		const audit = external ? this.diffStore.audit.begin(sessionId, requestId, call.id, 'external', 'external', false)
			: (blocked || invalid) && isAuditedTool(call.name) ? this.diffStore.audit.begin(sessionId, requestId, call.id, call.name, 'workspace', false) : undefined;
		let check: ToolCheck | undefined;
		const result: Awaited<ReturnType<AgentExternalTool['invoke']>> & { code?: 'studio.commandNotRun'; editorOnly?: true; externalRead?: true } = blocked ? { text: 'Error: ' + blocked, outcome: 'denied' as const }
			: invalid ? { text: invalid, outcome: 'error' as const }
				: external ? await this._invokeExternal(external, call, signal, audit, progress).catch(error => ({ text: error instanceof Error ? error.message : String(error), outcome: signal.aborted ? 'cancelled' as const : 'error' as const }))
					: await this._toolExecutor!.executeCall(call.name, call.input,
						source => images.push({ type: 'image', source }), (command, cwd, childSignal, scope) => this._requestCommandApproval(call.id, command, cwd, childSignal ?? signal, scope), call.id,
						value => { check = value; }, skill, redirect, undefined, progress);
		audit?.record(result.outcome === 'success' ? 'completed' : result.outcome === 'error' ? 'failed' : result.outcome);
		if (redirect && result.outcome !== 'success') { images.length = 0; }
		if (call.name === 'Agent') { this._delegations?.finish(call, result.outcome, result.text, invalid ? undefined : blocked); }
		if (Array.isArray(result.images)) { images.push(...result.images); }

		const checks = this._checks;
		const versions = check && checks && !signal.aborted ? await captureCheckFiles(check, checks.editedFiles, {
			files: this.fileService,
			root: uri => this.workspaceContextService.getWorkspaceFolder(uri)?.uri,
			dirty: uri => this.fileEdits.isDirty(uri, []),
		}) : undefined;
		let text = redirect && result.outcome === 'success'
			? '[实际读取文件 ' + JSON.stringify(call.input.path) + ']\n' + result.text : result.text;
		if (call.name === 'LocalMemoryRecall') {
			// Keep the query and matching personal entries out of the project's
			// step archive and tool-output files, including oversized results.
			this._addStep('tool_result', result.outcome === 'success' ? '已检索用户记忆。' : text,
				{ call: recorded, toolUseStep, outcome: result.outcome });
			return toolResult(call.id, text, result.outcome);
		}
		if (call.name === 'NotebookRead' || call.name === 'NotebookEdit') {
			// A cell source may contain a draft. Keep it in the current model
			// context only, never in the step journal or tool-output archive.
			this._addStep('tool_result', call.name === 'NotebookRead' && result.outcome === 'success'
				? '已读取笔记本单元格，源码仅用于本次任务。' : text, { call: recorded, toolUseStep, outcome: result.outcome });
			return toolResult(call.id, text, result.outcome);
		}
		if ((result.editorOnly || result.externalRead) && call.name === 'read_file') {
			this._addStep('tool_result', result.externalRead ? '已获准读取外部文件，原文仅用于本次任务。' : '已读取编辑器中未保存的内容，正文仅用于本次任务。', { call, toolUseStep, outcome: result.outcome });
			return toolResult(call.id, text, result.outcome, images);
		}
		if (text.length > 2000 && !signal.aborted && !result.editorOnly && call.name !== 'BackgroundTask') {
			const path = '.ai-studio/tool-outputs/' + generateUuid() + '.txt';
			try {
				await this.fileService.createFolder(URI.file(root + '/.ai-studio/tool-outputs'));
				await this.fileService.writeFile(URI.file(root + '/' + path), VSBuffer.fromString(text));
				text = text.slice(0, 1600) + '\n[Full output: ' + path + ']';
			} catch { /* If archiving fails, retain the output. */ }
		}
		const step = this._addStep('tool_result', call.name === 'BackgroundTask' && result.outcome === 'success' ? '已更新后台任务状态。' : text,
			{ call, toolUseStep, outcome: result.outcome, code: external ? undefined : result.code, artifacts: result.artifacts, artifactIssue: result.artifactIssue });
		if (!external && !signal.aborted && checks && this._checks === checks) {
			if (check) {
				checks.record(step.stepNumber, check, result.text, versions);
			} else if (call.name === 'run_command' && result.code === 'studio.commandNotRun' && typeof call.input.command === 'string') {
				checks.record(step.stepNumber, { kind: 'notRun', command: call.input.command }, result.text);
			}
		}
		return toolResult(call.id, text, result.outcome, images);
	}

	private async _requestDeleteApproval(toolCallId: string, target: DeleteTarget, signal: AbortSignal): Promise<boolean> {
		const execution = this.execution;
		if (signal.aborted || execution?.state !== 'running' || execution.readOnly || !this._onDidRequestDeleteApproval.hasListeners()) { return false; }
		const requestId = generateUuid();
		const cancel = () => this.respondToDeleteApproval(requestId, false);
		try {
			return await new Promise<boolean>(resolve => {
				this._deleteApprovals.set(requestId, resolve);
				signal.addEventListener('abort', cancel, { once: true });
				this._setStatus('waiting_for_approval');
				if (!signal.aborted && !this._control?.interruptSignal.aborted) {
					this._onDidRequestDeleteApproval.fire({ ...target, sessionId: execution.sessionId, executionId: execution.id, requestId, toolCallId });
				}
			});
		} finally {
			this._deleteApprovals.delete(requestId);
			signal.removeEventListener('abort', cancel);
			this._finishApproval();
		}
	}

	respondToDeleteApproval(requestId: string, approved: boolean): void {
		const resolve = this._deleteApprovals.get(requestId);
		this._deleteApprovals.delete(requestId);
		resolve?.(approved && this.execution?.state === 'running' && !this.execution.readOnly);
	}

	private _finishApproval(): void {
		if (!this._toolAbortController?.signal.aborted && !this._questionResolve && !this._commandApprovals.size && !this._deleteApprovals.size && !this._externalFileApprovals.size) { this._setStatus('running'); }
	}

	private async _requestCommandApproval(toolCallId: string, command: string, cwd: string, signal: AbortSignal, scope?: CommandApprovalScope): Promise<boolean> {
		const execution = this.execution;
		if (!scope || execution?.state !== 'running' || signal.aborted || !this._onDidRequestCommandApproval.hasListeners()) { return false; }
		const requestId = generateUuid();
		const cancel = () => this.respondToCommandApproval(requestId, false);
		try {
			return await new Promise<boolean>(resolve => {
				this._commandApprovals.set(requestId, resolve);
				signal.addEventListener('abort', cancel, { once: true });
				this._setStatus('waiting_for_approval');
				if (!signal.aborted && !this._control?.interruptSignal.aborted) {
					this._onDidRequestCommandApproval.fire({ ...scope, sessionId: execution.sessionId, executionId: execution.id, requestId, toolCallId, command, cwd });
				}
			});
		} finally {
			this._commandApprovals.delete(requestId);
			signal.removeEventListener('abort', cancel);
			this._finishApproval();
		}
	}

	respondToCommandApproval(requestId: string, approved: boolean): void {
		const resolve = this._commandApprovals.get(requestId);
		if (!resolve) { return; }
		this._commandApprovals.delete(requestId);
		resolve(approved && this.execution?.state === 'running');
	}


}

function describeModelError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const status = error instanceof ModelConnectionError ? error.status?.toString() : /^(?:API|Anthropic) (\d{3})\b/.exec(message)?.[1];
	switch (status) {
		case '401': return localize('studio.model.unauthorized', '模型服务无法验证密钥（HTTP 401）。请在「模型设置」中更新 API 密钥。');
		case '403': return localize('studio.model.forbidden', '模型服务拒绝了请求（HTTP 403）。请检查密钥的访问权限。');
		case '404': return localize('studio.model.notFound', '模型或服务地址不存在（HTTP 404）。请检查模型 ID 和服务地址。');
		case '429': return localize('studio.model.rateLimited', '模型服务已达到请求限额（HTTP 429）。请稍后再试或检查服务配额。');
	}
	if (status) {
		return localize('studio.model.httpError', '模型服务返回错误（HTTP {0}）。请检查模型设置，详情见窗口日志。', status);
	}
	if (message === 'Failed to fetch' || message === 'fetch failed') {
		return localize('studio.model.networkError', '无法连接模型服务。请检查服务地址、网络连接和系统代理。');
	}
	return message;
}

function _isRetryableError(err: unknown): boolean {
	if (!err) { return true; }
	if (err instanceof ExpectedError || (err instanceof Error && err.name === 'AbortError')) { return false; }
	if (err instanceof ModelConnectionError) { return err.status === undefined || err.status === 408 || err.status >= 500; }
	if (err instanceof Error && err.name === 'TimeoutError') { return true; }
	const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
	if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests')) { return true; }
	if (msg.includes('503') || msg.includes('502') || msg.includes('504')) { return true; }
	if (msg.includes('econnrefused') || msg.includes('econnreset') || msg.includes('enotfound')) { return true; }
	if (msg.includes('timeout') || msg.includes('timed out')) { return true; }
	if (msg.includes('socket') || msg.includes('network')) { return true; }
	if (msg.includes('overloaded') || msg.includes('capacity')) { return true; }
	// Non-retryable: authentication, authorization, bad request
	if (msg.includes('401') || msg.includes('403') || msg.includes('unauthorized') || msg.includes('forbidden')) { return false; }
	if (msg.includes('invalid') && msg.includes('api key')) { return false; }
	if (msg.includes('400') || msg.includes('bad request') || msg.includes('invalid_request_error')) { return false; }
	return true;
}
