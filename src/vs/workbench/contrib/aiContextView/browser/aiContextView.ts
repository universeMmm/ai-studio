/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Native session inspector. All sections use live workbench state.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, append, $, DisposableResizeObserver, getWindow, isHTMLElement } from '../../../../base/browser/dom.js';
import { delegationType, inspectorDisclosure, renderDelegationDetails } from './studioDelegationDetails.js';
import { renderInputAttemptHeading, renderTaskInputChecks } from './studioInputAttempt.js';
import { renderAsPlaintext } from '../../../../base/browser/markdownRenderer.js';
import { status as announce } from '../../../../base/browser/ui/aria/aria.js';
import { SelectBox } from '../../../../base/browser/ui/selectBox/selectBox.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { safeIntl } from '../../../../base/common/date.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isEqual, isEqualOrParent, relativePath } from '../../../../base/common/resources.js';
import { fileChangePreview, type ChangeSample } from '../../../../platform/ai/common/fileChangePreview.js';
import { projectConfigPath } from '../../../../platform/ai/common/projectConfiguration.js';
import { parseSlashInput, qualifiedSlashName, readSlashSelection } from '../../../../platform/ai/common/slashSelection.js';
import { sameProjectFile } from '../../../../platform/ai/common/projectRules.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { AI_STUDIO_VENDOR_ID } from '../../chat/common/languageModels.js';
import { ILanguageModelsConfigurationService } from '../../chat/common/languageModelsConfiguration.js';
import { hash } from '../../../../base/common/hash.js';
import type { IRange } from '../../../../editor/common/core/range.js';
import { isLocation } from '../../../../editor/common/languages.js';
import { baselineDescription, type TurnBaseline } from '../../../../platform/ai/common/turnBaseline.js';
import { studioProviderCapabilities } from '../../../../platform/ai/common/toolProvider.js';
import { InputAttempt, inputDocumentIdentity, type InputRecord, InputSource, readInputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { compareRetryInputs, type RetryInputChange } from '../../../../platform/ai/common/retryComparison.js';
import { submittedGitContext, submittedGitInputs } from '../../../../platform/ai/common/startReview.js';
import { studioPdfLabel } from '../../../../platform/ai/common/studioPdf.js';
import { readArtifactReference } from '../../../../platform/ai/common/artifactVersions.js';
import { IStudioArtifacts, type StudioArtifact } from '../../../../platform/ai/common/studioArtifacts.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import type { ExternalFileTarget } from '../../../../platform/ai/common/externalFileAccess.js';
import { hasKey } from '../../../../base/common/types.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { AgentSession, AgentStep, DiffGroup, DiffHunk, Task } from '../../../../platform/ai/common/aiTypes.js';
import type { DelegationRecord } from '../../../../platform/ai/common/delegation.js';
import { BackgroundStatus, IStudioBackgroundTasks, isBackgroundActive } from '../../../../platform/ai/common/backgroundTasks.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { MAX_HISTORY_FILES, MemoryStore } from '../../../../platform/ai/common/memoryStore.js';
import { OpenToolSteps, readAgentRun, type AgentRunResult, type AgentRunStep, type AgentToolProgress } from '../../../../platform/ai/common/agentRunResult.js';
import { compareCheckFiles } from '../../../../platform/ai/common/checkFileVersions.js';
import { changeRootLabel, workspaceChangePath } from '../../../../platform/ai/common/changeRootLabel.js';
import { readRunSummary, summarizeRun } from '../../../../platform/ai/common/runSummary.js';
import type { TaskEditNotice } from '../../../../platform/ai/common/taskEditHistory.js';
import type { AuditEvent } from '../../../../platform/ai/common/toolAudit.js';
import { taskCommandBlock } from '../../../../platform/ai/common/taskManager.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { IAIIndexService } from '../../../../platform/ai/browser/aiIndexService.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextViewService } from '../../../../platform/contextview/browser/contextView.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILabelService, Verbosity } from '../../../../platform/label/common/label.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { defaultSelectBoxStyles } from '../../../../platform/theme/browser/defaultStyles.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IChatRequestSessionReferenceVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { excerptDisplayRange, MAX_STUDIO_SESSION_CHARS, resolveSessionExcerpt, reuseSessionReference, sessionWorkspaceName } from '../../chat/common/attachments/studioSessionExcerpt.js';
import { isResponseVM } from '../../chat/common/model/chatViewModel.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { ACTIVE_GROUP, IEditorService } from '../../../services/editor/common/editorService.js';
import { IDiffStore } from '../../aiDiffApply/browser/diffStore.js';
import { showExternalAccess } from '../../aiDiffApply/browser/studioExternalAccess.js';
import { notebookChangeLabel, notebookVersionLabel, openNotebookChange } from '../../aiDiffApply/browser/studioNotebookReview.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { progressLabel, studioToolLabel } from '../../aiChat/browser/studioToolLabels.js';
import { renderChangeFile } from '../../aiChat/browser/studioChangeFile.js';
import { checkInspectorDocument } from '../../aiChat/browser/studioInputLocation.js';
import { exactInputSize, reviewInspectorStart } from '../../aiChat/browser/studioStartReview.js';
import { StudioBackgroundActions } from '../../aiChat/browser/studioBackgroundActions.js';
import { studioBackgroundRows } from '../../aiChat/browser/studioBackgroundTasks.js';
import { issueTeamRetryClick } from '../../aiChat/browser/studioTeamRetry.js';
import { visibleToolArgument } from '../../aiChat/browser/studioToolConfirmation.js';
import { IStudioWorkflows } from '../../aiChat/browser/studioWorkflowService.js';
import { auditAction, auditView } from './studioAudit.js';
import { artifactIcon, artifactPath, StudioArtifactPreview } from './studioArtifactPreview.js';
import './media/inspector.css';

export type InspectorTab = 'changes' | 'activity' | 'context';
const tabs: Record<InspectorTab, string> = { changes: '变更', activity: '执行记录', context: '本轮输入' };
const auditTimestamp = safeIntl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const auditTime = safeIntl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

interface ChangeReview {
	readonly groups: readonly DiffGroup[];
	readonly notices: readonly TaskEditNotice[];
	readonly pending: readonly DiffHunk[];
	readonly pendingEditors: number;
	readonly outsideSession: boolean;
}

interface InspectorPosition {
	readonly scroll: number;
	/** Innermost control first, then its enclosing task if the control disappears. */
	readonly keys?: readonly string[];
	readonly innerScroll?: number;
	readonly reveal?: boolean;
}

export class AIContextView extends ViewPane {
	static readonly ID = 'ai-studio.context';
	private content?: InspectorContent;
	private tab: InspectorTab = 'changes';

	protected override renderBody(parent: HTMLElement): void {
		super.renderBody(parent);
		this.content = this._register(this.instantiationService.createInstance(InspectorContent, parent));
		this.content.selectTab(this.tab);
	}
	selectTab(tab: InspectorTab): void { this.tab = tab; this.content?.selectTab(tab, true); }
	rememberOpener(element: Element | null): void { this.content?.rememberOpener(element); }
	revealChanges(session: string, request: string): void { this.content?.revealChanges(session, request); }
	revealBackground(session: string, id: string): void { this.content?.revealBackground(session, id); }
	async requestExternalAccess(target: ExternalFileTarget, expiresAt: number, signal: AbortSignal): Promise<boolean> {
		return this.content?.requestExternalAccess(target, expiresAt, signal) ?? false;
	}
	override focus(): void { super.focus(); this.content?.focus(); }
	override getOptimalWidth(): number { return 304; }
}

const sourceLabels: Record<InputSource['kind'], string> = {
	instruction: '本轮提问', supplement: '暂停后补充', file: '文件', selection: '选区', directory: '文件夹', paste: '粘贴片段',
	image: '图片', excerpt: '会话片段', rules: '项目规则', editor: '发送时的编辑器', memory: '个人记忆目录', projectMemory: '项目记忆',
	skill: '技能', extensionTool: '扩展工具', commands: '自定义命令', history: '历史消息', retrieval: '代码检索'
};

const inputTreatments = {
	included: '原文', omitted: '未加入', path: '仅路径', truncated: '已截断', summary: '摘要', mixed: '部分摘要', unknown: '未记录'
};

interface InputLabels {
	readonly included: string;
	readonly name: string;
	readonly path: string;
}

function inputTreatmentLabel(kind: InputSource['kind'], treatment: InputSource['treatment'], expanded: boolean): string {
	if (expanded && treatment === 'included') {
		if (kind === 'instruction') { return '已展开'; }
		if (kind === 'commands') { return '已应用'; }
	}
	return inputTreatments[treatment];
}

const backgroundStatus: Record<BackgroundStatus, string> = {
	running: '进行中', waiting: '待确认', stopping: '正在停止', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断',
};
type Workflow = NonNullable<IStudioWorkflows['current']>;
type WorkflowStep = Workflow['steps'][number];
const workflowStatus: Record<Workflow['status'] | WorkflowStep['status'], string> = {
	pending: '待执行', running: '执行中', completed: '已完成', failed: '失败', skipped: '已跳过', review: '待核对', paused: '已暂停', cancelled: '已取消',
};
const workflowType: Record<WorkflowStep['type'], string> = {
	read: '读取', edit: '修改', write: '写入', check: '检查', command: '命令', skill: '技能',
};
const workflowIcon: Record<WorkflowStep['status'], string> = {
	pending: 'circle-outline', running: 'circle-filled', completed: 'pass', failed: 'error', skipped: 'circle-slash', review: 'warning',
};

function workflowProgress({ steps }: Workflow): string {
	return steps.filter(step => step.status === 'completed').length + '/' + steps.length;
}

function icon(parent: HTMLElement, name: string): void {
	append(parent, $('span.codicon.codicon-' + name, { 'aria-hidden': 'true' }));
}

/** A call ID may be reused on a later model request. Match each result only once. */
function pairToolSteps(steps: readonly AgentStep[], delegations: readonly DelegationRecord[], parent: string | undefined) {
	const pending = new OpenToolSteps<AgentStep>();
	const results = new Map<AgentStep, AgentStep>();
	const paired = new Set<AgentStep>();
	// Suppress generic Agent details only when every occurrence of this ID
	// in the same parent run has its own row. Providers may reuse call IDs.
	const coverage = new Map<string, number>();
	for (const { requestId, toolCallId } of delegations) {
		if (requestId === parent && toolCallId) { coverage.set(toolCallId, (coverage.get(toolCallId) ?? 0) + 1); }
	}
	for (const step of steps) {
		const id = step.toolCallId;
		if (!id) { continue; }
		if (step.type === 'tool_use') {
			if (step.toolName === 'Agent') { coverage.set(id, (coverage.get(id) ?? 0) - 1); }
			pending.accept(step);
		} else if (step.type === 'tool_result') {
			const call = pending.accept(step);
			if (call) { results.set(call, step); paired.add(step); }
		}
	}
	const visible = steps.filter(step => !paired.has(step)
		&& !(step.type === 'tool_use' && step.toolName === 'Agent' && step.toolCallId && coverage.get(step.toolCallId) === 0));
	return { results, visible };
}

function outcomeLabel(step: AgentRunStep & { isError?: boolean }): string {
	return step.code === 'studio.commandNotRun' ? '未运行' : step.outcome ? { success: '完成', error: '失败', denied: '已拒绝', cancelled: '已取消' }[step.outcome] : step.isError ? '失败' : '完成';
}

function controlHistory(run: AgentRunResult) {
	const labels: { label: string; step?: number; phase?: string }[] = [];
	const pending = new OpenToolSteps();
	const names = new Map<number, string>();
	const showTools = run.timeline.some(event => event.type === 'toolProgress');
	const milestone = (step: number, phase: string, text: string) => {
		labels.push({ step, phase, label: `#${step} · ${names.get(step)} · ${text}` });
	};
	const control = (label: string) => labels.push({ label });
	let paused = false;
	let stopping = false;
	for (const event of run.timeline) {
		if (showTools && event.type === 'step' && event.step.toolCallId) {
			const start = pending.accept(event.step);
			if (event.step.type === 'tool_use') {
				names.set(event.step.stepNumber, studioToolLabel(event.step.toolName ?? '工具调用'));
				milestone(event.step.stepNumber, 'start', '开始');
			} else if (start) {
				milestone(start.stepNumber, 'end', outcomeLabel(event.step));
			}
		} else if (event.type === 'toolProgress') {
			milestone(event.stepNumber, event.phase, progressLabel(event));
		} else if (event.type === 'attempt' && event.phase === 'sent' && event.revision) {
			control(`补充要求已随第 ${event.index} 次请求发出`);
		} else if (event.type === 'control') {
			switch (event.state) {
				case 'waiting_for_approval': control('等待确认'); break;
				case 'pausing': control('请求暂停'); break;
				case 'paused': paused = true; control('已暂停'); break;
				case 'running':
					if (paused) { control(event.readOnly ? '以只读模式继续' : '继续执行'); paused = false; }
					break;
				case 'stopping':
					if (!stopping) { control('请求停止'); stopping = true; }
					break;
			}
		} else if (event.type === 'cancelRequested' && !stopping) {
			control('请求停止');
			stopping = true;
		} else if (event.type === 'finished' && event.status === 'cancelled') {
			control('已停止');
		}
	}
	return labels;
}

function empty(parent: HTMLElement, symbol: string, title: string, text: string): void {
	const box = append(parent, $('.studio-inspector-empty'));
	icon(box, symbol);
	append(box, $('h3', {}, title));
	append(box, $('p', {}, text));
}

class InspectorContent extends Disposable {
	private readonly root: HTMLElement;
	private readonly status: HTMLElement;
	private readonly metrics = new Map<InspectorTab, HTMLElement>();
	private readonly nav: HTMLElement;
	private readonly body: HTMLElement;
	private readonly tabButtons = new Map<InspectorTab, HTMLButtonElement>();
	private readonly tabCounts = new Map<InspectorTab, HTMLElement>();
	private readonly focusableElements = new Map<string, HTMLElement>();
	private opener?: WeakRef<HTMLElement>;
	private failed?: InspectorPosition;
	private tab: InspectorTab = 'changes';
	private allChanges = false;
	private showAudit?: boolean;
	private auditFile?: string;
	private session?: string;
	private archive: AgentSession | null = null;
	private archiveResult?: AgentRunResult;
	private loadingHistory = false;
	private inputRequestId?: string;
	private unresolvedSource?: { source: InputSource; message: string };
	private readonly inputListener = this._register(new MutableDisposable());
	private readonly responseListener = this._register(new MutableDisposable());
	private readonly renderedControls = this._register(new DisposableStore());
	private readonly externalRequest = this._register(new MutableDisposable());
	private readonly startReview = this._register(new MutableDisposable<DisposableStore>());
	private readonly artifactPreview = this._register(new MutableDisposable<StudioArtifactPreview>());
	private readonly refresh = this._register(new RunOnceScheduler(() => this.render(), 35));
	private readonly expanded = new Set<string>();
	private readonly busy = new Set<string>();
	private readonly cellErrors = new WeakMap<DiffHunk, string>();
	private readonly backgroundActions: StudioBackgroundActions;

	constructor(
		parent: HTMLElement,
		@IDiffStore private readonly diffs: IDiffStore,
		@IAIAgentService private readonly agent: IAIAgentService,
		@IAIIndexService private readonly index: IAIIndexService,
		@IEditorService private readonly editors: IEditorService,
		@IChatWidgetService private readonly chats: IChatWidgetService,
		@IChatService private readonly chatService: IChatService,
		@IAIModelService private readonly aiModels: IAIModelService,
		@ILanguageModelsConfigurationService private readonly savedModels: ILanguageModelsConfigurationService,
		@IWorkingCopyService private readonly workingCopies: IWorkingCopyService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IFileService private readonly files: IFileService,
		@ILabelService private readonly labels: ILabelService,
		@ICommandService private readonly commands: ICommandService,
		@ILogService private readonly log: ILogService,
		@INotificationService private readonly notifications: INotificationService,
		@IContextViewService private readonly contextViewService: IContextViewService,
		@IViewsService private readonly views: IViewsService,
		@IStudioBackgroundTasks private readonly backgrounds: IStudioBackgroundTasks,
		@IStudioWorkflows private readonly workflows: IStudioWorkflows,
		@IStudioArtifacts private readonly artifacts: IStudioArtifacts,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super();
		this.backgroundActions = this._register(instantiation.createInstance(StudioBackgroundActions));
		this.root = append(parent, $('.studio-inspector'));
		const overview = append(this.root, $('.studio-inspector-overview'));
		const heading = append(overview, $('.studio-inspector-overview-heading'));
		const projectName = append(heading, $('span.studio-inspector-eyebrow'));
		const updateProject = () => {
			const project = this.workspace.getWorkspace();
			projectName.title = projectName.textContent = project.configuration || project.folders.length
				? this.labels.getWorkspaceLabel(project, { verbose: Verbosity.SHORT }) : '任务详情';
		};
		updateProject();
		this._register(this.workspace.onDidChangeWorkspaceFolders(updateProject));
		this._register(this.workspace.onDidChangeWorkbenchState(updateProject));
		this._register(this.workspace.onDidChangeWorkspaceName(updateProject));
		// The chat already announces task transitions. Don't announce them again on inspector refresh.
		this.status = append(heading, $('span.studio-inspector-status'));
		const close = this.action(heading, '收起任务详情', () => this.dismiss(), 'close');
		close.classList.add('studio-inspector-close');
		close.setAttribute('aria-keyshortcuts', 'Escape');
		close.replaceChildren();
		icon(close, 'close');
		this._register(addDisposableListener(this.root, 'keydown', e => {
			if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || this.externalRequest.value) { return; }
			e.preventDefault();
			e.stopPropagation();
			this.dismiss();
		}));
		append(overview, $('p.studio-inspector-description', {}, '跟进执行进度，审查每一次修改。'));
		const panelId = generateUuid();
		const metrics = append(overview, $('.studio-inspector-metrics', { role: 'group', 'aria-label': '当前会话概览' }));
		for (const [tab, label, symbol] of [['changes', '变更', 'diff'], ['activity', '执行记录', 'history'], ['context', '本轮输入', 'references']] as const) {
			const button = this.action(metrics, label, () => this.selectTab(tab), 'metric:' + tab);
			button.classList.add('studio-inspector-metric');
			button.setAttribute('aria-controls', panelId);
			button.onkeydown = e => this.navigate(e, tab, true);
			button.replaceChildren();
			icon(button, symbol);
			append(button, $('span', {}, label));
			this.metrics.set(tab, append(button, $('strong', {}, '0')));
		}
		this.nav = append(this.root, $('.studio-inspector-tabs', { role: 'tablist', 'aria-label': '任务详情' }));
		this.body = append(this.root, $('.studio-inspector-body', { id: panelId, role: 'tabpanel', tabindex: '0' }));
		const resize = this._register(new DisposableResizeObserver('studio.inspector', () => this.revealTurnStart(), getWindow(this.body)));
		this._register(resize.observe(this.body));
		for (const tab of Object.keys(tabs) as InspectorTab[]) {
			const button = this.action(this.nav, tabs[tab], () => this.selectTab(tab), tab);
			const short = { changes: '变更', activity: '执行', context: '输入' }[tab];
			button.replaceChildren($('span.studio-inspector-tab-label', {}, tabs[tab]), $('span.studio-inspector-tab-short', {}, short));
			this.tabCounts.set(tab, append(button, $('span.studio-inspector-tab-count')));
			this.tabButtons.set(tab, button);
			button.setAttribute('role', 'tab');
			button.setAttribute('aria-controls', panelId);
			button.onkeydown = e => this.navigate(e, tab, false);
		}
		this._register(this.diffs.onDidChange(() => this.refresh.schedule()));
		this._register(this.diffs.taskHistory.onDidChangeUnverified(() => this.refresh.schedule()));
		this._register(this.diffs.audit.onDidChange(() => this.refresh.schedule()));
		this._register(this.artifacts.onDidChange(() => {
			if (this.tab === 'activity' && !this._store.isDisposed) { this.render(); }
		}));
		this._register(this.chatService.onDidDisposeSession(event => {
			if (event.sessionResources.some(uri => uri.toString() === this.session && this.chatService.isLocalSessionDeleted?.(uri))) {
				this.artifactPreview.clear();
				this.archive = null;
				this.archiveResult = undefined;
				this.loadingHistory = false;
				this.auditFile = undefined;
				this.expanded.clear();
				this.refresh.schedule();
			} else if (this.tab === 'context' && event.reason === 'cleared') {
				this.refresh.schedule();
			}
		}));
		this._register(this.agent.onDidChangeStatus(() => this.refresh.schedule()));
		this._register(this.agent.onDidChangeExecution(() => this.refresh.schedule()));
		this._register(this.agent.onDidProgressTool(() => this.refresh.schedule()));
		this._register(this.agent.onDidAddStep(() => this.refresh.schedule()));
		this._register(this.agent.onDidChangeTasks(() => this.refresh.schedule()));
		this._register(this.backgrounds.onDidChange(() => this.refresh.schedule()));
		this._register(this.workflows.onDidChange(() => this.refresh.schedule()));
		this._register(this.agent.onDidChangeDelegations(() => {
			if (this.tab === 'activity') { this.refresh.schedule(); }
		}));
		this._register(this.index.onDidChangeStats(() => this.refresh.schedule()));
		this._register(this.chats.onDidChangeFocusedSession(() => this.updateSession()));
		this.updateSession();
	}

	private navigate(e: KeyboardEvent, tab: InspectorTab, vertical: boolean): void {
		if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) { return; }
		const keys = Object.keys(tabs) as InspectorTab[];
		let next = keys.indexOf(tab);
		if (e.key === 'ArrowRight' || (vertical && e.key === 'ArrowDown')) { next = (next + 1) % keys.length; }
		else if (e.key === 'ArrowLeft' || (vertical && e.key === 'ArrowUp')) { next = (next + keys.length - 1) % keys.length; }
		else if (e.key === 'Home') { next = 0; }
		else if (e.key === 'End') { next = keys.length - 1; }
		else { return; }
		e.preventDefault();
		e.stopPropagation();
		this.selectTab(keys[next]);
		this.focus();
	}

	rememberOpener(element: Element | null): void {
		if (element && this.root.contains(element)) { return; }
		this.opener = isHTMLElement(element) && element !== element.ownerDocument.body ? new WeakRef(element) : undefined;
	}

	private dismiss(): void {
		this.startReview.clear();
		const target = this.opener?.deref();
		this.opener = undefined;
		// The inspector can be moved beside another view in advanced mode.
		this.views.closeView(AIContextView.ID);
		if (target?.isConnected && target.getClientRects().length) {
			target.focus({ preventScroll: true });
			if (target.ownerDocument.activeElement === target) { return; }
		}
		const chat = this.chats.lastFocusedWidget;
		if (chat?.domNode.getClientRects().length) { chat.focusInput(); }
	}

	selectTab(tab: InspectorTab, fromCommand = false): void {
		if (tab !== 'context') { this.startReview.clear(); this.unresolvedSource = undefined; }
		this.failed = undefined;
		if (fromCommand && tab === 'activity' && this.workflows.current) { this.showAudit = undefined; }
		this.tab = tab;
		for (const [key, button] of this.tabButtons) {
			const active = key === tab;
			button.setAttribute('aria-selected', String(active));
			button.tabIndex = active ? 0 : -1;
			this.metrics.get(key)?.parentElement?.setAttribute('aria-pressed', String(active));
		}
		this.body.setAttribute('aria-label', tabs[tab]);
		this.body.scrollTop = 0;
		this.render();
	}

	focus(): void {
		const tab = this.tabButtons.get(this.tab);
		// Basic mode presents these sections as overview rows, while advanced mode
		// retains the tab strip. Focus the currently visible control in either layout.
		if (tab?.offsetParent) { tab.focus(); }
		else { this.metrics.get(this.tab)?.parentElement?.focus(); }
	}

	// Keep this decision outside the body that is rebuilt for every task update.
	async requestExternalAccess(target: ExternalFileTarget, expiresAt: number, signal: AbortSignal): Promise<boolean> {
		if (this._store.isDisposed || this.externalRequest.value || this.session !== target.sessionId) { return false; }
		const session = this.chatService.getSession(URI.parse(this.session));
		if (!session || !session.getRequests().some(request => request.id === target.requestId)) { return false; }
		const lifetime = new AbortController();
		this.externalRequest.value = toDisposable(() => lifetime.abort());
		this.refresh.schedule();
		try {
			return await showExternalAccess(this.nav, target, session.title, expiresAt, AbortSignal.any([signal, lifetime.signal]));
		} finally {
			this.externalRequest.clear();
			if (!this._store.isDisposed) { this.refresh.schedule(); }
		}
	}

	/** Keep the other turns available, but start the review at the message the user selected. */
	revealChanges(session: string, request: string): void {
		if (this.session !== session || this.tab !== 'changes') { return; }
		if (this.allChanges) {
			this.allChanges = false;
			this.render();
		}
		const key = 'review:' + JSON.stringify([session, request]);
		if (this.failed) {
			this.failed = { scroll: 0, keys: [key], reveal: true };
			this.focusableElements.get('retry-view')?.focus();
			return;
		}
		const task = this.focusableElements.get(key);
		if (!task) { return; }
		task.focus({ preventScroll: true });
		task.scrollIntoView({ block: 'start', inline: 'nearest' });
	}

	revealBackground(session: string, id: string): void {
		if (this.session !== session || this.tab !== 'activity') { return; }
		this.showAudit = false;
		this.render({ scroll: 0, keys: ['background:' + id], reveal: true });
	}

	private updateSession(): void {
		const session = this.chats.lastFocusedWidget?.viewModel?.sessionResource.toString();
		// Opening a diff or code editor must keep the task being reviewed selected.
		if (!session || this.session === session) { return; }
		this.startReview.clear();
		this.artifactPreview.clear();
		this.failed = undefined;
		this.opener = undefined;
		this.session = session;
		this.showAudit = undefined;
		this.auditFile = undefined;
		this.body.scrollTop = 0;
		this.inputRequestId = undefined;
		const model = this.chatService.getSession(URI.parse(session));
		const observeResponse = () => {
			const response = model?.getRequests().at(-1)?.response;
			// Cancellation may complete the visible response before metadata arrives.
			// Avoid refreshing for each streamed text delta.
			this.responseListener.value = response?.onDidChange(() => {
				if (response.isComplete || response.result) { this.refresh.schedule(); }
			});
		};
		observeResponse();
		this.inputListener.value = model?.onDidChange(event => {
			if (event.kind === 'addRequest') { this.inputRequestId = undefined; this.startReview.clear(); }
			if (event.kind === 'removeRequest' || event.kind === 'setHidden') { this.artifactPreview.clear(); }
			if (event.kind === 'addRequest' || event.kind === 'addResponse' || event.kind === 'removeRequest') {
				observeResponse();
				this.refresh.schedule();
			} else if (event.kind === 'completedRequest' || event.kind === 'setHidden') {
				this.refresh.schedule();
			}
		});
		this.archive = null;
		this.archiveResult = undefined;
		this.allChanges = false;
		this.expanded.clear();
		const latest = model?.getRequests().findLast(request => request.response?.result?.metadata?.studioRun);
		const project = latest && readInputRecord(latest.response?.result?.metadata?.studioInput, session, latest.id)?.project;
		const folders = this.workspace.getWorkspace().folders;
		const folder = project ? this.projectFolder(project.root) : folders[0];
		this.loadingHistory = !!(session && folder);
		if (session && folder) {
			void new MemoryStore(folder.uri.fsPath, this.files, this.log).loadLatestForChat(session).then(value => {
				if (this.session === session && !this._store.isDisposed && !this.chatService.isLocalSessionDeleted?.(URI.parse(session))) {
					this.archive = value;
					this.archiveResult = value ? readAgentRun(value) : undefined;
					this.loadingHistory = false;
					this.refresh.schedule();
				}
			});
		}
		this.refresh.schedule();
	}

	private changeReview(): ChangeReview {
		const allGroups = this.diffs.groups;
		const allNotices = this.diffs.taskHistory.listUnverified();
		const outside = (entry: DiffGroup | TaskEditNotice) => entry.sessionId !== this.session;
		const outsideSession = !!this.session && (allGroups.some(outside) || allNotices.some(outside));
		const visible = (entry: DiffGroup | TaskEditNotice) => !this.session || this.allChanges || !outside(entry);
		const groups = allGroups.filter(visible);
		const notices = allNotices.filter(visible);
		// Each interrupted editor is one retry, even for files with several
		// hunks or hunks that had already been accepted.
		const pendingEditors = new Set<string>();
		const pending = groups.flatMap(group => group.hunks.filter(hunk => {
			if (this.diffs.taskHistory.editorPending(group.sessionId, group.chatMessageId, hunk.filePath)) {
				pendingEditors.add(JSON.stringify([group.sessionId, group.chatMessageId, hunk.filePath]));
				return false;
			}
			return hunk.status === 'applied';
		}));
		return { groups, notices, pending, pendingEditors: pendingEditors.size, outsideSession };
	}

	private position(): InspectorPosition {
		const scroll = this.body.scrollTop;
		const active = this.body.ownerDocument.activeElement;
		if (!isHTMLElement(active) || !this.body.contains(active)) { return { scroll }; }
		const keys: string[] = [];
		for (let node: HTMLElement | null = active; node && node !== this.body; node = node.parentElement) {
			if (node.dataset.focus) { keys.push(node.dataset.focus); }
		}
		const viewport = this.body.getBoundingClientRect();
		const bounds = active.getBoundingClientRect();
		return { scroll, keys, innerScroll: active.scrollTop, reveal: bounds.top >= viewport.top && bounds.bottom <= viewport.bottom };
	}

	private clearBody(): void {
		this.renderedControls.clear();
		this.focusableElements.clear();
		this.body.replaceChildren();
	}

	private render(position = this.position()): void {
		const review = this.readMetric('changes', () => this.changeReview());
		this.renderOverview(review);
		// Keep the retry control stable through unrelated background updates.
		if (this.failed) { return; }
		this.clearBody();
		try {
			if (this.tab === 'changes') {
				if (!review) { this.renderFailure(position); return; }
				this.renderChanges(review);
			} else if (this.tab === 'activity') {
				this.renderActivity();
			} else {
				this.renderContext();
			}
		} catch {
			// Discard partially built controls. Do not put tool payloads or file contents in logs.
			this.log.warn('[AI Studio] Unable to render inspector section', this.tab);
			this.renderFailure(position);
			return;
		}
		this.body.scrollTop = position.scroll;
		if (!position.keys) { return; }
		for (const key of position.keys) {
			const element = this.focusableElements.get(key);
			if (!element) { continue; }
			element.focus({ preventScroll: true });
			if (element.ownerDocument.activeElement !== element) { continue; }
			if (key === position.keys[0] && position.innerScroll) { element.scrollTop = position.innerScroll; }
			// A background refresh must not undo an intentional scroll away from a focused control.
			if (position.reveal) { element.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
			return;
		}
		this.body.focus({ preventScroll: true });
	}

	private renderFailure(position: InspectorPosition): void {
		this.failed = position;
		this.clearBody();
		const box = append(this.body, $('.studio-inspector-failure'));
		const title = append(box, $('h3', { role: 'alert' }));
		icon(title, 'warning');
		append(title, $('span', {}, '暂时无法显示' + tabs[this.tab]));
		append(box, $('p', {}, '可以查看其他详情，或重新加载此部分。'));
		const button = this.action(box, '重试', () => {
			if (!this.failed || !button.isConnected) { return; }
			const previous = this.failed;
			this.failed = undefined;
			this.render({ ...previous, keys: previous.keys ?? [], reveal: true });
		}, 'retry-view');
		button.classList.add('studio-inspector-retry');
		button.setAttribute('aria-label', '重新加载' + tabs[this.tab]);
		if (position.keys) { button.focus(); }
	}

	// Counts come from different services. A failed lookup must not disable the other tabs.
	private readMetric<T>(section: InspectorTab, read: () => T): T | undefined {
		try { return read(); }
		catch {
			this.log.warn('[AI Studio] Unable to read inspector metric', section);
			return undefined;
		}
	}

	private renderOverview(review: ChangeReview | undefined): void {
		const summary = this.readMetric('activity', () => this.lastRunSummary());
		const input = this.readMetric('context', () => this.selectedInput());
		const status = this.externalRequest.value ? 'waiting_for_approval' : this.live ? this.agent.status : this.archive?.status ?? (summary ? 'stopped' : undefined);
		const labels = { idle: '就绪', running: '执行中', waiting_for_approval: '等待确认', stopped: '已结束', error: '执行出错' };
		const cancelled = status === 'stopped' && input?.requests.at(-1)?.response?.isCanceled;
		const state = this.live ? this.agent.execution?.state : undefined;
		const transient = state === 'paused' ? '已暂停' : state === 'pausing' ? '正在暂停' : state === 'stopping' ? '正在停止' : undefined;
		const settled = summary?.status === 'partial' ? '部分完成' : summary?.status === 'failed' ? '执行出错'
			: summary?.status === 'cancelled' || cancelled ? '已停止' : undefined;
		this.status.textContent = this.externalRequest.value ? labels.waiting_for_approval : transient ?? (this.loadingHistory ? '读取中' : settled ?? (status ? labels[status] : '就绪'));
		this.status.dataset.state = summary?.status === 'failed' ? 'error' : status ?? 'idle';
		const rows = this.backgroundRows();
		const workflow = this.workflows.current;
		const foreground = status === 'running' || status === 'waiting_for_approval' || transient;
		if (!foreground && rows.some(({ task }) => isBackgroundActive(task.status))) {
			const waiting = rows.some(({ task }) => task.status === 'waiting');
			this.status.textContent = waiting ? '后台待确认' : '后台执行中';
			this.status.dataset.state = waiting ? 'waiting_for_approval' : 'running';
		} else if (!foreground && workflow && (workflow.status === 'running' || workflow.status === 'review'
			|| this.tab === 'activity' && !this.showAudit || !summary && (!status || status === 'idle'))) {
			const state = workflow.status;
			const label = $('span', {}, $('span.studio-workflow-prefix', {}, '工作流'), workflowStatus[state]);
			this.status.replaceChildren(label);
			this.status.dataset.state = state === 'review' ? 'waiting_for_approval' : state === 'failed' ? 'error' : state;
		}
		const changes = review ? review.pending.length + review.pendingEditors + review.notices.length : undefined;
		const activity = this.readMetric('activity', () => {
			const calls = this.steps.filter(step => step.type === 'tool_use').length;
			const audit = this.showAudit || !this.live || !calls ? this.auditEvents() : [];
			if (this.auditSelected(audit, rows.length)) { return new Set(audit.map(event => event.operation)).size; }
			return calls || rows.length || new Set(audit.map(event => event.operation)).size;
		});
		const inputs = input?.record?.sources.length;
		for (const [tab, value] of [['changes', changes ?? '—'], ['activity', activity ?? '—'], ['context', inputs ?? '—']] as const) {
			const metric = this.metrics.get(tab)!;
			const button = metric.parentElement!;
			let label = `${tabs[tab]}，${value === '—' ? '未记录' : value + ' 项'}`;
			if (tab === 'changes' && review && (review.pendingEditors || review.notices.length)) {
				const details = [tabs.changes];
				if (review.pending.length) { details.push(`${review.pending.length} 处待审查`); }
				if (review.pendingEditors) { details.push(`${review.pendingEditors} 个文件待恢复编辑器状态`); }
				if (review.notices.length) { details.push(`${review.notices.length} 个任务需核实`); }
				label = details.join('，');
			}
			let display = String(value);
			if (tab === 'activity') {
				// A project workflow is not a chat tool call. Keep actual counts
				// intact and show a step fraction only in an otherwise empty view.
				if (workflow && !this.showAudit) {
					const progress = workflowProgress(workflow);
					if (value === 0) { display = progress; label = tabs.activity; }
					label += `，项目工作流${workflowStatus[workflow.status]}，已完成 ${progress} 步`;
					button.title = label;
				} else { button.title = tabs.activity; }
			}
			metric.textContent = display;
			button.setAttribute('aria-label', label);
			if (tab === 'changes') { button.title = label; }
			const tabButton = this.tabButtons.get(tab)!;
			tabButton.setAttribute('aria-label', label);
			tabButton.title = label;
			this.tabCounts.get(tab)!.textContent = display;
		}
	}

	private action(parent: HTMLElement, label: string, run: (event: MouseEvent) => void, key: string, glyph?: string): HTMLButtonElement {
		const button = append(parent, $<HTMLButtonElement>('button', { type: 'button', title: label, 'aria-label': label, 'data-focus': key }));
		if (glyph) { icon(button, glyph); } else { button.textContent = label; }
		button.onclick = run;
		if (!this.focusableElements.has(key)) { this.focusableElements.set(key, button); }
		return button;
	}

	private async perform(key: string, operation: () => Promise<unknown>, cell?: DiffHunk): Promise<void> {
		if (this.busy.has(key)) { return; }
		if (cell) { this.cellErrors.delete(cell); }
		this.busy.add(key);
		this.render();
		try { await operation(); }
		catch (error) {
			if (cell) { this.cellErrors.set(cell, error instanceof Error ? error.message : String(error)); }
			else { this.notifications.error(error instanceof Error ? error : String(error)); }
		}
		finally {
			this.busy.delete(key);
			if (!this._store.isDisposed) { this.render(); }
		}
	}

	private section(text: string, detail?: string, parent = this.body): HTMLElement {
		const head = append(parent, $('.studio-inspector-heading'));
		append(head, $('h3', {}, text));
		if (detail) { append(head, $('span', {}, detail)); }
		return head;
	}

	private fileButton(parent: HTMLElement, uri: URI, path: string, id: string, hunk: DiffHunk): void {
		if (hunk.kind === 'delete' && hunk.status !== 'rejected') {
			const removed = append(parent, $('span.studio-inspector-file', { title: path }));
			renderChangeFile(removed, uri, this.workspace);
			return;
		}
		const open = () => hunk.notebook ? openNotebookChange(this.editors, uri, hunk)
			: this.editors.openEditor({ resource: uri, options: { selection: { startLineNumber: Math.max(1, hunk.modifiedStartLine), startColumn: 1 }, pinned: true } });
		const button = this.action(parent, '打开 ' + path, () => void this.perform('open:' + uri, open), 'file:' + id);
		button.textContent = '';
		button.classList.add('studio-inspector-file');
		renderChangeFile(button, uri, this.workspace);
		if (hunk.notebook) { button.setAttribute('aria-description', notebookChangeLabel(hunk.notebook)); }
		icon(button, 'go-to-file');
	}

	private scopeSelector(head: HTMLElement, key: string, ariaLabel: string, choices: string[], selected: number, select: (index: number) => void): void {
		const container = append(head, $('.studio-inspector-scope'));
		if (key === 'audit-scope') { container.classList.add('studio-audit-scope'); }
		const scope = this.renderedControls.add(new SelectBox(choices.map(text => ({ text })), selected, this.contextViewService, defaultSelectBoxStyles, { ariaLabel }));
		scope.render(container);
		// eslint-disable-next-line no-restricted-syntax -- Integrate with an existing widget whose DOM nodes are not exposed as handles.
		const button = container.querySelector<HTMLElement>('.monaco-select-box')!;
		button.dataset.focus = key;
		this.focusableElements.set(key, button);
		this.renderedControls.add(scope.onDidSelect(event => {
			select(event.index);
			this.render();
			this.focusableElements.get(key)?.focus({ preventScroll: true });
		}));
	}

	private renderChanges({ groups, notices, pending, pendingEditors, outsideSession }: ChangeReview): void {
		const head = this.section('文件变更');
		if (outsideSession) {
			this.scopeSelector(head, 'scope', '变更范围', ['当前会话', '工作区'], this.allChanges ? 1 : 0, index => this.allChanges = index === 1);
		}
		if (!groups.length && !notices.length) {
			empty(this.body, 'diff', '暂无文件变更记录', '助手编辑文件后，可以在这里查看对比、保留或撤销更改。');
			return;
		}
		const summary: string[] = [];
		if (pending.length) { summary.push(`${new Set(pending.map(h => h.filePath)).size} 个文件 · ${pending.length} 处待审查`); }
		if (pendingEditors) { summary.push(`${pendingEditors} 个文件待恢复编辑器状态`); }
		if (notices.length) { summary.push(`${notices.length} 个任务需核实`); }
		append(this.body, $('p.studio-inspector-summary', {}, summary.join(' · ') || '已记录的文件变更均已审查'));
		const noticesByTask = new Map(notices.map(item => [JSON.stringify([item.sessionId, item.chatMessageId]), item]));
		const entries = [...groups, ...notices].reverse();
		if (notices.length) { entries.sort((a, b) => b.createdAt - a.createdAt); }
		const sessions = new Set(entries.map(group => group.sessionId));
		const turns = new Map<string, { request: IChatRequestModel; label: string }>();
		// Only inspect already-loaded conversations. A saved diff may outlive its chat.
		for (const model of this.chatService.chatModels.get()) {
			const session = model.sessionResource.toString();
			if (!sessions.has(session)) { continue; }
			const suffix = this.allChanges || !this.session ? ' · ' + model.title : '';
			for (const [index, request] of model.getRequests().entries()) {
				turns.set(JSON.stringify([session, request.id]), { request, label: `第 ${index + 1} 轮${suffix}` });
			}
		}
		const tasks = new Map<string, HTMLElement>();
		for (const group of entries) {
			let parent = this.body;
			const { sessionId, chatMessageId } = group;
			const hasSession = typeof sessionId === 'string' && !!sessionId;
			const hasHunks = hasKey(group, { hunks: true });
			if (typeof chatMessageId === 'string' && chatMessageId && (hasSession || !hasHunks)) {
				const key = JSON.stringify([sessionId, chatMessageId]);
				let task = tasks.get(key);
				if (!task) {
					const turn = turns.get(key);
					const label = turn?.label ?? (Number.isFinite(group.createdAt) ? new Date(group.createdAt).toLocaleString() : '历史任务');
					task = append(this.body, $('section.studio-inspector-change-task', { 'aria-label': label, tabindex: '-1' }));
					task.dataset.focus = 'review:' + key;
					this.focusableElements.set(task.dataset.focus, task);
					const header = append(task, $('.studio-inspector-change-task-header'));
					append(header, $('h4.studio-inspector-change-task-label', { title: label }, label));
					if (sessionId) { this.undoTaskButton(header, sessionId, chatMessageId, turn?.request, 'undoTask:' + key); }
					const notice = noticesByTask.get(key);
					if (notice) { this.unverified(task, notice, 'unverified:' + key); }
					tasks.set(key, task);
				}
				parent = task;
			}
			if (hasHunks) {
				for (const hunk of group.hunks) { this.change(parent, group, hunk); }
			}
		}
	}

	private unverified(parent: HTMLElement, notice: TaskEditNotice, key: string): void {
		const block = append(parent, $('.studio-inspector-unverified'));
		const heading = append(block, $('strong'));
		icon(heading, 'warning');
		append(heading, $('span', {}, notice.restoredFiles ? `已恢复 ${notice.restoredFiles} 个文件，仍需核实` : '仍需核实'));
		const [first, ...remaining] = notice.unverified;
		append(block, $('p', {}, first));
		if (!remaining.length) { return; }
		const details = append(block, $<HTMLDetailsElement>('details'));
		details.open = this.expanded.has(key);
		details.ontoggle = () => {
			if (!details.isConnected) { return; }
			if (details.open) { this.expanded.add(key); } else { this.expanded.delete(key); }
		};
		const summary = append(details, $('summary', { 'data-focus': key }, `另有 ${remaining.length} 项需核实`));
		this.focusableElements.set(key, summary);
		for (const reason of remaining) { append(details, $('p', {}, reason)); }
	}

	private undoTaskButton(parent: HTMLElement, sessionId: string, messageId: string, request: IChatRequestModel | undefined, key: string): void {
		const history = this.diffs.taskHistory;
		const outstanding = history.describe(sessionId, messageId)?.files;
		if (!outstanding?.length) { return; }
		const resume = outstanding.some(file => file.editorPending);
		const pending = () => this.agent.isBusy || (!!request && !request.response?.isComplete);
		const button = this.action(parent, resume ? '继续撤销' : '撤销本次任务', () => {
			if (!parent.isConnected || pending() || !history.hasFiles(sessionId, messageId)) { return; }
			void this.perform(key, () => this.commands.executeCommand('aiDiff.undoTask', sessionId, messageId));
		}, key);
		button.classList.add('studio-inspector-undo-task');
		button.disabled = this.busy.has(key) || pending();
		button.title = pending() ? '任务结束后可撤销本次文件变更' : resume ? '核对仍待恢复的编辑器和文件后继续撤销' : '先查看本次任务可恢复的文件，再确认撤销';
	}

	private changePath(uri: URI): string {
		if (this.workspace.getWorkspace().folders.length > 1) {
			const path = workspaceChangePath(uri, this.workspace);
			if (path) { return path; }
		}
		return this.labels.getUriLabel(uri, { relative: true });
	}

	private change(parent: HTMLElement, group: DiffGroup, hunk: DiffHunk): void {
		const uri = URI.file(hunk.filePath);
		const path = hunk.external ? hunk.filePath : this.changePath(uri);
		const cell = hunk.notebook;
		const description = cell ? `${path}，${notebookChangeLabel(cell)}，${notebookVersionLabel(cell)}`
			: hunk.kind === 'delete' || hunk.kind === 'create' ? path : `${path}，第 ${hunk.modifiedStartLine} 行`;
		const item = append(parent, $('article.studio-inspector-change', { 'aria-label': description }));
		const id = group.id + '/' + hunk.id;
		this.fileButton(item, uri, path, id, hunk);
		if (cell) {
			item.dataset.operation = cell.operation;
			append(item, $('.studio-inspector-cell', {}, notebookChangeLabel(cell)));
		}
		const row = append(item, $('.studio-inspector-change-meta'));
		if (hunk.external && this.workspace.getWorkspaceFolder(uri)) { append(row, $('span', {}, '工作区外')); }
		if (hunk.origin === 'command' || hunk.origin === 'delegate') {
			append(row, $('span', {}, hunk.origin === 'command' ? '命令输出' : '子任务'));
		}
		if (cell) {
			append(row, $('span', {}, notebookVersionLabel(cell)));
			if (hunk.editorModel) { append(row, $('span', {}, '仅编辑器')); }
		} else {
			append(row, $('span', {}, hunk.editorModel ? '应用到编辑器' : hunk.kind === 'delete' ? '删除文件' : hunk.kind === 'create' ? '新增文件' : `第 ${hunk.modifiedStartLine} 行`));
		}
		const preview = this.action(row, '查看对比', () => void this.perform('diff:' + id, () => this.commands.executeCommand('aiDiff.openPreview', group.id, hunk.id)), 'diff:' + id);
		preview.classList.add('studio-inspector-link');
		preview.setAttribute('aria-description', description);
		if (hunk.status !== 'rejected' && this.diffs.taskHistory.editorPending(group.sessionId, group.chatMessageId, hunk.filePath)) {
			append(row, $('span.studio-inspector-reviewed', {}, '待恢复编辑器'));
			return;
		}
		if (hunk.status !== 'applied') {
			append(row, $('span.studio-inspector-reviewed', {}, hunk.status === 'accepted' ? '已保留' : '已撤销'));
			return;
		}
		const fragment = append(item, $('.studio-inspector-fragment', { 'aria-label': '变更片段' }));
		if (cell && !hunk.originalText && !hunk.modifiedText) {
			append(fragment, cell.operation === 'delete' ? $('code.removed', {}, '− 空白单元格') : $('code.added', {}, '+ 空白单元格'));
		}
		const { removed, added } = fileChangePreview(hunk.originalText, hunk.modifiedText);
		if (removed) { this.sample(fragment, 'removed', removed); }
		if (added) { this.sample(fragment, 'added', added); }
		const error = this.cellErrors.get(hunk);
		if (error) { append(item, $('.studio-inspector-cell-error', { role: 'alert' }, error)); }
		const actions = append(item, $('.studio-inspector-actions'));
		for (const [label, command] of [['保留', 'aiDiff.acceptHunk'], ['撤销', 'aiDiff.rejectHunk']]) {
			const button = this.action(actions, label, () => void this.perform(id, () => this.commands.executeCommand(command, group.id, hunk.id), cell ? hunk : undefined), command + id);
			button.setAttribute('aria-description', description);
			button.disabled = this.busy.has(id);
		}
	}

	private sample(fragment: HTMLElement, kind: 'removed' | 'added', { prefix, highlight, suffix }: ChangeSample): void {
		const sign = kind === 'removed' ? '− ' : '+ ';
		const line = append(fragment, $('code.' + kind, {}, sign + (prefix || highlight ? prefix : '（空行）')));
		if (highlight) {
			append(line, $('mark', {}, highlight));
			line.append(suffix);
		}
	}

	private get live(): boolean { return !!this.session && this.session === this.agent.sessionId; }
	private get steps(): readonly AgentStep[] { return this.live ? this.agent.steps : this.archive?.steps ?? []; }
	private get tasks(): readonly Task[] { return (this.live ? this.agent.tasks : this.archive?.taskSnapshot ?? []).filter(t => t.status !== 'deleted'); }

	private auditEvents(): readonly AuditEvent[] {
		return this.session && !this.chatService.isLocalSessionDeleted?.(URI.parse(this.session)) ? this.diffs.audit.list(this.session) : [];
	}

	private auditSelected(events: readonly AuditEvent[], backgroundCount: number): boolean {
		return this.showAudit ?? (!this.live && events.length > 0 && !backgroundCount && !this.workflows.current);
	}

	private renderAudit(events: readonly AuditEvent[]): void {
		const parent = append(this.body, $('section.studio-inspector-audit', { 'aria-label': '操作审计' }));
		if (this.diffs.auditStorageFailed) {
			const warning = append(parent, $('.studio-audit-warning', { role: 'status' }));
			icon(warning, 'warning');
			append(warning, $('span', {}, '本机审计存储异常，记录可能不完整。'));
		}
		if (!this.session || !events.length) {
			empty(parent, 'history', '暂无审计记录', '这里显示当前会话的工具审批、执行和文件审查结果。');
			return;
		}
		const requests = this.chatService.getSession(URI.parse(this.session))?.getRequests() ?? [];
		const { files, file, operations, source } = auditView(this.session, events, this.diffs.groups, requests.map(request => request.id), this.workspace, this.auditFile);
		const head = append(parent, $('.studio-inspector-heading'));
		append(head, $('h3', { title: '仅保存在本机，删除会话时一并清除。' }, '本机审计'));
		this.auditFile = file;
		if (files.size) {
			const keys = [undefined, ...files.keys()];
			this.scopeSelector(head, 'audit-scope', '审计范围', ['当前会话', ...files.values()], keys.indexOf(this.auditFile), index => {
				this.auditFile = keys[index];
				this.body.scrollTop = 0;
			});
		}
		append(parent, $('p.studio-inspector-summary', {}, '近 30 天 · 最多 512 条 · 随会话删除'));
		for (const operation of operations) {
			const timeline = operation.events;
			const last = timeline.at(-1)!;
			const targets = new Set(timeline.flatMap(event => event.file ? [files.get(event.file)!] : []));
			const title = last.tool === 'worktree' ? '创建工作树' : last.tool === 'external' ? '外部工具' : studioToolLabel(last.tool);
			const key = 'audit:' + operation.key;
			const details = append(parent, $<HTMLDetailsElement>('details.studio-audit-operation', {
				'data-delegated': String(last.delegated), 'data-tool': last.tool, 'data-action': last.action,
			}));
			details.open = this.expanded.has(key);
			details.ontoggle = () => {
				if (!details.isConnected) { return; }
				if (details.open) { this.expanded.add(key); } else { this.expanded.delete(key); }
			};
			const summary = append(details, $('summary', { 'data-focus': key }));
			this.focusableElements.set(key, summary);
			icon(summary, 'chevron-right');
			append(summary, $('strong', {}, title));
			append(summary, $('span.studio-audit-state', {}, auditAction(last)));
			if (targets.size) { append(summary, $('bdi', {}, targets.size === 1 ? [...targets][0] : `${targets.size} 个文件`)); }
			append(summary, $('small', {}, `${operation.turn} · ${last.delegated ? '子任务' : '主任务'} · ${auditTimestamp.value.format(last.time)}`));
			append(summary, $('small.studio-audit-scope-label', {}, `调用 ${operation.number} · ${operation.scope}`));
			const list = append(details, $('ol.studio-audit-timeline', { 'aria-label': '按执行顺序排列的事件' }));
			for (const event of timeline) {
				const row = append(list, $('li.studio-audit-event', { 'data-action': event.action }));
				if (event.action === 'approved' && event.approval) { row.dataset.approval = event.approval; }
				const action = append(row, $('span', {}, auditAction(event)));
				append(action, $('small', {}, `#${event.sequence}`));
				const time = auditTimestamp.value.format(event.time);
				append(row, $('time', { datetime: new Date(event.time).toISOString(), title: time, 'aria-label': time }, auditTime.value.format(event.time)));
				const info = [source(event), targets.size > 1 && event.file && files.get(event.file)].filter(Boolean).join(' · ');
				if (info) { append(row, $('small', {}, info)); }
			}
		}
	}

	private lastRunSummary() {
		if (!this.session || this.live && this.agent.isRunning) { return undefined; }
		const uri = URI.parse(this.session);
		if (this.chatService.isLocalSessionDeleted?.(uri)) { return undefined; }
		const last = this.chatService.getSession(uri)?.getRequests().at(-1);
		if (!last) { return undefined; }
		const run = this.live ? this.agent.lastResult : this.archiveResult;
		const summary = summarizeRun(run, this.session, last.id);
		if (summary) { return { ...summary, run }; }
		const saved = readRunSummary(last.response?.result?.metadata?.studioRun, this.session, last.id);
		return saved && { ...saved, run: undefined };
	}

	private disclosure(parent: HTMLElement, name: string, key: string, title: string | ((summary: HTMLElement) => void)): HTMLDetailsElement {
		return inspectorDisclosure(this.expanded, this.focusableElements, parent, name, key, title);
	}

	private renderChecks(box: HTMLElement, run: AgentRunResult): void {
		const rows = this.agent.lastChecks?.rows(run, this.diffs.groups, run.chatSessionId ? this.diffs.audit.list(run.chatSessionId) : []);
		if (!rows?.length) { return; }
		const last = rows.findLast(row => row.check.kind === 'diagnostics');
		if (last?.check.kind === 'diagnostics') {
			const errors = last.check.items.filter(item => item.severity === 'error').length;
			if (errors) {
				append(box, $('span.studio-check-remaining', {}, `末次诊断仍有 ${errors} 项错误`));
			}
		}
		const key = 'checks:' + run.runId;
		const details = this.disclosure(box, 'studio-run-checks', key, `检查与复验 · ${rows.length} 次`);
		const targets = new Map<number, HTMLElement>();
		const note = (node: HTMLElement, text: string) => append(node, $('span.studio-check-note', {}, text));
		note(details, '仅本轮记录，结果对应检查时的文件。');
		const request = this.selectedInput().requests.find(request => request.id === run.requestId);
		const baseline = request && this.session && readInputRecord(request.response?.result?.metadata?.studioInput, this.session, request.id)?.baseline;
		if (baseline) { note(details, baseline.ok ? '起始代码 · ' + baseline.fingerprint.slice(0, 10) : '起始代码未记录指纹'); }
		const location = (container: HTMLElement, item: { path: string; line: number; column: number }, key: string, cwd?: string) => {
			const uri = URI.file(item.path);
			const label = this.changePath(uri) + `:${item.line}:${item.column}`;
			const link = this.action(container, label, () => void this.perform(key, async () => {
				const folder = this.workspace.getWorkspaceFolder(uri);
				const [real, root] = folder ? await Promise.all([this.files.realpath(uri), this.files.realpath(folder.uri)]) : [];
				if (this._store.isDisposed || this.lastRunSummary()?.run?.runId !== run.runId) { return; }
				if (!real || !root || !isEqual(real, uri) || isSensitiveFile(real.fsPath) || !isEqualOrParent(real, root)
					|| cwd && !isEqualOrParent(URI.file(cwd), root)
					|| !isEqual(this.workspace.getWorkspaceFolder(uri)?.uri, folder?.uri)) {
					this.notifications.info('文件已移动或不在当前项目内。');
					return;
				}
				await this.editors.openEditor({ resource: real, options: { pinned: true, selection: { startLineNumber: item.line, startColumn: item.column } } });
			}), key);
			link.classList.add('studio-check-file');
		};
		for (const { step, check, output, clipped, previous, changes, environmentChanged, added, absent, laterEdits, versions, cases, caseChanges, markerChanges, rolledBack, testEdits } of rows) {
			const row = append(details, $('.studio-run-check', { 'data-step': step }));
			targets.set(step, row);
			const id = key + ':' + step;
			row.dataset.focus = id;
			this.focusableElements.set(id, row);
			const heading = append(row, $('.studio-check-title'));
			const diagnostic = check.kind === 'diagnostics';
			const title = diagnostic ? '语言诊断' : check.kind === 'command' && check.test ? '测试' : '命令';
			append(heading, $('strong', {}, `第 ${step} 步 · ${title}`));
			const status = diagnostic ? `${check.items.length} 项`
				: check.kind === 'command' ? `退出码 ${check.exitCode}` : '未运行';
			const failed = diagnostic ? check.items.some(item => item.severity === 'error') : check.kind === 'command' && check.exitCode !== 0;
			append(heading, $('span', { class: failed ? 'studio-check-failure' : '' }, status));
			if (rolledBack) {
				append(row, $('span.studio-check-stale', {}, '检查后已撤销改动，请重新检查'));
			}
			if (previous) {
				const label = `复验第 ${previous} 步` + (absent === undefined ? '' : ` · 减少 ${absent}，新增 ${added}`);
				const link = this.action(row, label, () => targets.get(previous)?.focus(), id + ':previous');
				link.classList.add('studio-check-previous');
			}
			row.tabIndex = -1;
			if (diagnostic) {
				if (check.path && !check.items.length) { note(row, this.changePath(URI.file(check.path))); }
				for (const [i, item] of check.items.entries()) {
					const marker = append(row, $('.studio-check-marker'));
					if (markerChanges) {
						append(marker, $('span.studio-check-trend', {}, markerChanges[i] === 'added' ? '新增' : '仍有'));
					}
					location(marker, item, id + ':marker:' + i);
					const severity = { error: '错误', warning: '警告', info: '提示' }[item.severity];
					append(marker, $('span', {}, [severity, item.source, item.message].filter(Boolean).join(' · ')));
				}
				if (check.truncated) { note(row, '诊断已截短，无法完整比较。'); }
			} else {
				append(row, $('code', {}, check.command));
				if (check.kind === 'command') {
					const cwd = URI.file(check.cwd);
					const project = this.workspace.getWorkspaceFolder(cwd);
					const directory = project ? [changeRootLabel(project, this.workspace.getWorkspace().folders), relativePath(project.uri, cwd)].filter(Boolean).join(' / ') : this.labels.getUriLabel(cwd);
					note(row, `${directory} · ${check.sandbox === 'off' ? '无沙箱' : '使用沙箱'}`).title = this.labels.getUriLabel(cwd);
					if (environmentChanged) { note(row, '同名命令的目录、任务或沙箱设置发生过变化。'); }
					if (cases) {
						note(row, caseChanges ? '按测试名称与上次输出对照。' : '来自本次测试输出。');
						if (previous && !caseChanges && !testEdits) { note(row, '无法与上次用例逐项匹配。'); }
						for (const [i, item] of cases.entries()) {
							const earlier = caseChanges?.get(item.name);
							const status = item.failed ? earlier === undefined ? '未通过' : earlier ? '仍未通过' : '新增失败'
								: earlier ? '本次通过' : '通过';
							const entry = append(row, $('.studio-check-case'));
							const title = append(entry, $('.studio-check-title'));
							append(title, $('bdi', {}, item.name));
							append(title, $('span', { class: item.failed ? 'studio-check-failure' : '' }, status));
							if (item.location) { location(entry, item.location, id + ':test:' + i, check.cwd); }
						}
					} else if (check.test) { note(row, '退出码只代表整条命令，单项测试结果未核对。'); }
				}
			}
			for (const change of changes) {
				if (!change.target) { note(row, '相关变更记录已不可用。'); continue; }
				const { groupId, hunk } = change.target;
				const name = this.changePath(URI.file(hunk.filePath));
				const label = (previous ? '期间改动' : '检查前改动') + ' · ' + name + (hunk.status === 'rejected' ? '（已撤销）' : hunk.editorModel ? '（编辑器）' : '');
				const button = this.action(row, label, () => void this.perform('diff:' + hunk.id,
					() => this.commands.executeCommand('aiDiff.openPreview', groupId, hunk.id)), id + ':' + hunk.id);
				button.classList.add('studio-check-diff');
				if (/([./\\]|^)(?:__tests__|tests?|specs?|package\.json|pytest\.ini)(?:[./\\]|$)/i.test(hunk.filePath)) {
					note(row, '可能修改了测试定义，请核对差异。');
				}
			}
			if (laterEdits && check.kind !== 'notRun') { note(row, '检查后还有改动。'); }
			if (versions?.files.length) {
				const status = append(row, $('span.studio-check-note', { role: 'status' }));
				const button = this.action(row, `核对文件版本（${versions.files.length}）`, async () => {
					if (button.getAttribute('aria-busy') === 'true') { return; }
					button.setAttribute('aria-busy', 'true');
					const result = await compareCheckFiles(versions, {
						files: this.files,
						root: uri => this.workspace.getWorkspaceFolder(uri)?.uri,
						dirty: uri => this.workingCopies.isDirty(uri)
					});
					button.removeAttribute('aria-busy');
					if (!button.isConnected || this.lastRunSummary()?.run?.runId !== run.runId) { return; }
					status.textContent = { same: '核对时磁盘版本一致', changed: '检查后文件已变化，请重新检查', unknown: '版本不全或存在未保存的编辑，无法确认' }[result];
				}, id + ':version');
				button.classList.add('studio-check-version');
				button.title = '核对检查时记录的文件大小和修改时间，未覆盖整个项目';
			}
			const raw = this.disclosure(row, 'studio-check-output', id + ':output', clipped ? '工具输出（已截短）' : '工具输出');
			const outputKey = id + ':output-text';
			this.focusableElements.set(outputKey, append(raw, $('pre', { tabindex: '0', 'data-focus': outputKey }, output)));
		}
	}

	private renderLastResult(): boolean {
		const result = this.lastRunSummary();
		if (!result) { return false; }
		const box = append(this.body, $('.studio-run-result', { 'data-status': result.status, 'aria-label': '本轮结果' }));
		const label = { success: '已完成', partial: '部分完成', failed: '执行失败', cancelled: '已停止', unknown: '旧版记录' }[result.status];
		append(box, $('strong', undefined, result.errors ? `${label} · ${result.errors} 项未成功` : label));
		const lines: string[] = [];
		if (result.files) { lines.push(`曾修改 ${result.files} 个文件`); }
		if (result.sent || result.received) { lines.push(`发出 ${result.sent} 次，收到 ${result.received} 次响应`); }
		if (result.usage) { lines.push(`输入 ${result.usage.inputTokens} / 输出 ${result.usage.outputTokens} 个词元`); }
		if (!result.hasAnswer) { lines.push('本轮没有最终回答'); }
		for (const line of lines) { append(box, $('span', undefined, line)); }
		const run = result.run;
		if (run) {
			const labels = controlHistory(run);
			if (labels.length) {
				const key = 'controls:' + run.runId;
				const details = this.disclosure(box, 'studio-run-controls', key, '执行节点');
				const list = append(details, $('ol'));
				for (const { label, step, phase } of labels) {
					append(list, $('li', step !== undefined ? { 'data-step': step, 'data-phase': phase } : {}, label));
				}
			}
			this.renderChecks(box, run);
		}
		return true;
	}

	private visibleTurns(): ReadonlyMap<string, number> {
		if (!this.session) { return new Map(); }
		const requests = this.chatService.getSession(URI.parse(this.session))?.getRequests() ?? [];
		const turns = new Map<string, number>();
		requests.forEach((request, index) => {
			if (request.shouldBeRemovedOnSend || request.shouldBeBlocked.get() || request.response?.shouldBeBlocked.get()) { return; }
			turns.set(request.id, index + 1);
		});
		return turns;
	}

	private renderDelegations(turns: ReadonlyMap<string, number>): readonly DelegationRecord[] {
		const delegations = this.agent.delegations;
		if (!this.session || !delegations.length) { return []; }
		const records = delegations.filter(item => item.sessionId === this.session && item.requestId && turns.has(item.requestId));
		if (!records.length) { return []; }
		const names = new Map(records.map(record => [record.id, record.name]));
		const retried = new Set(records.map(record => record.retryOf).filter(Boolean));
		const latest = records.filter(record => !retried.has(record.id));
		this.section('子任务', `已完成 ${latest.filter(record => record.status === 'completed').length}/${latest.length}`);
		const list = append(this.body, $('.studio-delegations', { role: 'list', 'aria-label': '子任务' }));
		const execution = this.live ? this.agent.execution : undefined;
		for (const record of records) {
			const { id, name, status, requestId, sessionId } = record;
			const member = record.member ?? record.plannedMember;
			const active = status === 'running' && execution?.requestId === requestId;
			const key = 'delegation:' + id;
			// If an action disappears on completion, restore focus to this disclosure.
			const row = append(list, $('.studio-subtask.studio-delegation', {
				role: 'listitem', 'data-focus': key, 'data-delegation-id': id, 'data-status': status,
			}));
			const details = renderDelegationDetails(row, record, key, active && execution?.state === 'paused', this.expanded, this.focusableElements);
			const info = append(details, $('.studio-delegation-info'));
			if (record.retryOf) { append(info, $('span', {}, '重试来源 · ' + (names.get(record.retryOf) ?? '先前的子任务'))); }
			if (record.dependsOn.length) {
				append(info, $('span', {}, '依赖 · ' + record.dependsOn.map(dep => names.get(dep) ?? dep).join('、')));
			}
			if (record.toolCalls !== undefined) { append(info, $('span', {}, `调用工具 ${record.toolCalls} 次`)); }
			const tree = record.worktree;
			if (tree) {
				const note = append(info, $('.studio-delegation-worktree', { 'data-status': tree.status }));
				icon(note, tree.status === 'removed' ? 'check' : tree.status === 'kept' ? 'git-branch' : 'warning');
				const reason = tree.status === 'removed' ? '临时工作树已回收' : tree.reason || (tree.status === 'kept' ? '已保留工作树' : '请核对临时工作树');
				append(note, $('span', {}, reason));
			}
			const path = tree?.path ?? record.cwd;
			if (path) {
				const folder = this.labels.getUriBasenameLabel(URI.file(path)) || path;
				const pathKey = key + ':path';
				const expanded = this.expanded.has(pathKey);
				const caption = !tree ? '工作目录 · ' + folder : tree.status === 'removed' ? '原工作树路径' : tree.status === 'kept' ? '保留位置' : '待核对路径';
				const cwd = this.action(info, caption, () => {
					if (expanded) { this.expanded.delete(pathKey); } else { this.expanded.add(pathKey); }
					this.render();
				}, pathKey);
				cwd.classList.add('studio-delegation-cwd');
				cwd.title = path;
				cwd.setAttribute('aria-expanded', String(expanded));
				if (tree) { icon(cwd, expanded ? 'chevron-up' : 'chevron-down'); }
				if (expanded) { append(info, $('bdi.studio-delegation-path', {}, path)); }
			}
			const meta = append(row, $('.studio-delegation-meta'));
			const source = [`第 ${turns.get(requestId!)} 轮`, delegationType[record.type]];
			if (record.retryOf) { source.push('重试'); }
			if (record.messages) { source.push(`${record.messages} 条消息`); }
			append(meta, $('span', {}, source.join(' · ')));
			const message = active && execution?.state === 'running' && this.agent.status === 'running';
			const retry = record.retryable && this.live && !this.agent.isRunning;
			if (message || retry) {
				const label = message ? '发消息' : member && status === 'blocked' ? '继续此项' : '重试此项';
				const action = message ? 'message' : 'retry';
				const command = message ? 'aiStudio.messageDelegation' : 'aiStudio.retryDelegation';
				const actionKey = key + ':' + action;
				const button = this.action(meta, label, event => {
					if (!row.isConnected || this.session !== sessionId) { return; }
					const click = retry && member ? issueTeamRetryClick(event, record) : undefined;
					if (retry && member && !click) { return; }
					void this.perform(actionKey, () => this.commands.executeCommand(command, sessionId, requestId, id, ...(click ? [click] : [])));
				}, actionKey);
				button.classList.add('studio-delegation-' + action);
				const description = label + '，' + name + (retry && member ? '，原角色 ' + member.role + '，模型 ' + member.model + '（' + member.modelId + '）' : '');
				button.setAttribute('aria-label', description);
				if (retry && member) { button.title = description; }
				button.disabled = this.busy.has(actionKey);
			}
		}
		return records;
	}

	private backgroundRows() {
		const model = this.chats.lastFocusedWidget?.viewModel?.model;
		return model?.sessionResource.toString() === this.session ? studioBackgroundRows(this.backgrounds, this.chatService, model) : [];
	}

	private renderBackgrounds(rows: ReturnType<typeof studioBackgroundRows>): void {
		if (!rows.length) { return; }
		const retried = new Set(rows.map(({ task }) => task.retryOf));
		const latest = rows.filter(({ task }) => !retried.has(task.id));
		const waiting = latest.filter(({ task }) => task.status === 'waiting').length;
		const completed = latest.filter(({ task }) => task.status === 'completed').length;
		this.section('后台任务', waiting ? waiting + ' 项待确认' : `已完成 ${completed}/${latest.length}`);
		const list = append(this.body, $('.studio-background-list', { role: 'list', 'aria-label': '后台任务' }));
		for (const { task, turn } of rows) {
			const { id, name, status } = task;
			const key = 'background:' + id;
			const row = append(list, $('.studio-subtask.studio-background-task', {
				role: 'listitem', 'data-focus': key, 'data-task-id': id, 'data-status': status,
			}));
			const details = this.disclosure(row, 'studio-background-details', key, summary => {
				icon(summary, 'chevron-right');
				append(summary, $('bdi.studio-delegation-name', { title: name }, name));
				append(summary, $('span.studio-delegation-status', {}, task.collected ? '已收取' : backgroundStatus[status]));
				if (task.description && task.description !== name) {
					append(summary, $('bdi.studio-delegation-description', { title: task.description }, task.description));
				}
			});
			const showText = (parent: HTMLElement, kind: string, label: string, text: string) => {
				const textKey = key + ':' + kind;
				this.focusableElements.set(textKey, append(parent, $('pre.studio-delegation-output.studio-background-' + kind, {
					tabindex: '0', 'data-focus': textKey, 'aria-label': name + ' 的' + label,
				}, text)));
			};
			if (task.text) { showText(details, 'output', '执行结果', task.text); }
			const infoKey = key + ':info';
			const expanded = this.expanded.has(infoKey);
			const toggle = this.action(details, '模型与原始输入', () => {
				if (expanded) { this.expanded.delete(infoKey); } else { this.expanded.add(infoKey); }
				this.render();
			}, infoKey);
			toggle.classList.add('studio-background-info');
			toggle.setAttribute('aria-expanded', String(expanded));
			icon(toggle, expanded ? 'chevron-up' : 'chevron-down');
			if (expanded) {
				const info = append(details, $('.studio-delegation-info.studio-background-facts'));
				const field = (label: string, value: string) => {
					append(info, $('span', {}, label));
					append(info, $('bdi', {}, value));
				};
				field(delegationType[task.type], task.provider + ' / ' + task.model);
				if (task.cwd) { field('工作目录', task.cwd); }
				field('开始时间', auditTimestamp.value.format(task.startedAt));
				if (task.finishedAt) { field('结束时间', auditTimestamp.value.format(task.finishedAt)); }
				field('任务 ID', task.id);
				if (task.retryOf) { field('原任务 ID', task.retryOf); }
				append(info, $('span', {}, '原始输入'));
				showText(info, 'prompt', '原始输入', task.prompt);
			}
			const meta = append(row, $('.studio-delegation-meta.studio-background-meta'));
			const stats = ['第 ' + turn + ' 轮'];
			if (task.toolCalls) { stats.push(task.toolCalls + ' 次调用'); }
			if (task.edits) { stats.push(task.edits + ' 处修改'); }
			if (retried.has(id)) { stats.push('已重新发起'); }
			append(meta, $('span', {}, stats.join(' · ')));
			const controls = append(meta, $('.studio-background-actions'));
			const action = (kind: string, label: string, run: () => void | Promise<void>, approval?: string) => {
				const actionKey = key + ':' + kind + (approval ? ':' + approval : '');
				const button = this.action(controls, label, () => {
					if (row.isConnected && this.session === task.sessionId) { void this.perform(actionKey, async () => run()); }
				}, actionKey);
				button.classList.add('studio-background-' + kind);
				button.disabled = this.busy.has(actionKey);
				button.setAttribute('aria-label', label + ' · ' + name);
			};
			for (const approval of task.approvals) {
				const diff = approval.kind === 'review';
				const label = diff ? '审查差异' : approval.kind === 'delete' ? '查看删除请求'
					: approval.kind === 'command' ? approval.scope.kind === 'worktree' ? '查看工作树请求' : '查看命令'
						: approval.question.workspaceTarget ? '选择目标' : approval.question.toolConfirmation ? '查看请求' : '回答问题';
				action('review', label, () => this.backgroundActions.review(task, approval.id), approval.id);
				if (diff) { action('decline', '拒绝', () => this.backgroundActions.review(task, approval.id, true), approval.id); }
			}
			if (status === 'running' || status === 'waiting') {
				action('stop', '停止', () => this.backgroundActions.stop(task));
			} else if (status === 'completed' && task.text && !task.collected) {
				action('collect', '加入草稿', () => this.backgroundActions.collect(task));
			} else if (status !== 'completed' && !isBackgroundActive(status) && !retried.has(id)) {
				action('restart', '重新发起', () => this.backgroundActions.restart(task));
			}
		}
	}

	private openArtifact(item: StudioArtifact, turns: ReadonlyMap<string, number>, key: string): void {
		if (this.session !== item.sessionId || !this.focusableElements.has(key)) { return; }
		this.artifactPreview.value = this.instantiation.createInstance(StudioArtifactPreview, item, turns, () => {
			// The inspector may have refreshed while the dialog was open.
			(this.focusableElements.get(key) ?? this.body).focus({ preventScroll: true });
		});
	}

	private renderArtifacts(turns: ReadonlyMap<string, number>): Map<string, StudioArtifact> {
		const items = new Map<string, StudioArtifact>();
		if (!this.session || !turns.size) { return items; }
		const groups = new Map<string, StudioArtifact[]>();
		for (const item of this.artifacts.list(this.session)) {
			if (item.sessionId !== this.session || !turns.has(item.requestId)) { continue; }
			items.set(item.key, item);
			const versions = groups.get(item.id);
			if (versions) { versions.push(item); } else { groups.set(item.id, [item]); }
		}
		if (!groups.size) { return items; }
		this.section('任务产物', `${groups.size} 项`);
		const list = append(this.body, $('.studio-artifacts', { role: 'group', 'aria-label': '任务产物' }));
		for (const versions of [...groups.values()].sort((a, b) => b.at(-1)!.createdAt - a.at(-1)!.createdAt)) {
			const item = versions.at(-1)!;
			const path = artifactPath(item);
			const key = 'artifact:' + item.id;
			const turn = `第 ${turns.get(item.requestId)} 轮`;
			const count = versions.length > 1 ? `${versions.length} 个版本` : 'v' + item.version;
			const button = this.action(list, `预览 ${path}，${turn}，${count}`, () => this.openArtifact(item, turns, key), key);
			button.classList.add('studio-artifact-row');
			button.setAttribute('aria-haspopup', 'dialog');
			button.replaceChildren();
			icon(button, artifactIcon(item));
			const info = append(button, $('span.studio-artifact-info'));
			append(info, $('bdi', {}, item.name));
			append(info, $('small', {}, turn, path === item.name ? '' : ' · ' + path));
			append(button, $('span.studio-artifact-count', {}, count));
			icon(button, 'chevron-right');
		}
		return items;
	}

	/** Project runs survive a session switch. Keep their controls outside the chat task history. */
	private renderWorkflow(workflow: Workflow): void {
		const { status, steps } = workflow;
		const key = 'workflow';
		const box = append(this.body, $('section.studio-workflow', {
			'aria-label': '项目工作流', 'data-status': status, 'data-focus': key,
		}));
		const heading = append(box, $('.studio-inspector-heading'));
		append(heading, $('h3', {}, workflow.scheduledRunId ? '定时任务' : '项目工作流'));
		const cancel = status === 'running';
		if (cancel || status === 'paused' || status === 'cancelled' || status === 'review') {
			const action = cancel ? 'cancel' : workflow.scheduledRunId ? 'schedules' : 'resume';
			const label = cancel ? '取消运行' : workflow.scheduledRunId ? '查看计划' : status === 'review' ? '核对结果' : '继续运行';
			const actionKey = key + ':' + action;
			const button = this.action(heading, label, () => {
				const current = this.workflows.current;
				if (!button.isConnected || current?.status !== status || current.scheduledRunId !== workflow.scheduledRunId || current.name !== workflow.name || current.project !== workflow.project) { return; }
				void this.perform(actionKey, () => this.commands.executeCommand('aiStudio.workflow.' + action));
			}, actionKey);
			button.classList.add('studio-workflow-' + action);
			button.disabled = this.busy.has(actionKey);
		}

		const name = visibleToolArgument(workflow.name);
		const project = visibleToolArgument(workflow.project);
		const details = this.disclosure(box, 'studio-workflow-details', key, summary => {
			icon(summary, 'chevron-right');
			append(summary, $('bdi.studio-workflow-name', { title: name }, name));
			append(summary, $('span.studio-workflow-status', {}, workflow.scheduledRunId && status === 'paused' ? '等待审批' : workflowStatus[status]));
			append(summary, $('bdi.studio-workflow-project', { title: project }, project));
			append(summary, $('span.studio-workflow-progress', {}, $('span.studio-workflow-prefix', {}, '已完成 '), workflowProgress(workflow) + ' 步'));
		});
		const list = append(details, $('ol.studio-workflow-steps', { role: 'list', 'aria-label': '工作流步骤' }));
		for (const step of steps) {
			const row = append(list, $('li.studio-workflow-step', { 'data-step-id': step.id, 'data-status': step.status }));
			icon(row, workflowIcon[step.status]);
			append(row, $('bdi.studio-workflow-label', {}, visibleToolArgument(step.label)));
			append(row, $('span.studio-workflow-status', {}, workflowStatus[step.status]));
			const meta = append(row, $('span.studio-workflow-meta'));
			append(meta, $('bdi.studio-workflow-detail', {}, step.detail ?? workflowType[step.type]));
			if (step.attempts > 1) { append(meta, $('span', {}, `第 ${step.attempts} 次`)); }
		}
	}

	private renderActivity(): void {
		const workflow = this.workflows.current;
		if (this.session && this.chatService.isLocalSessionDeleted?.(URI.parse(this.session))) {
			if (workflow) { this.renderWorkflow(workflow); }
			empty(this.body, 'history', '会话已删除', '请选择其他会话。');
			return;
		}
		const events = this.auditEvents();
		const rows = this.backgroundRows();
		const audit = this.auditSelected(events, rows.length);
		const toolbar = append(this.body, $('.studio-share-tools'));
		const modes = append(toolbar, $('.studio-activity-modes', { role: 'group', 'aria-label': '记录类型' }));
		for (const [label, selected, key] of [['执行过程', false, 'activity'], ['操作审计', true, 'audit']] as const) {
			const button = this.action(modes, label, () => {
				this.showAudit = selected;
				this.body.scrollTop = 0;
				this.render();
			}, 'mode:' + key);
			button.setAttribute('aria-pressed', String(selected === audit));
			if (selected) { button.classList.add('studio-audit-open'); }
		}
		const session = this.session;
		if (session) {
			const key = 'share-session';
			const share = this.action(toolbar, '导出会话', async () => {
				if (!share.isConnected || this.session !== session) { return; }
				try { await this.commands.executeCommand('ai.exportSession', session); }
				catch (error) { this.notifications.error(error instanceof Error ? error : String(error)); }
				if (this.session === session && !share.isConnected) { this.focusableElements.get(key)?.focus({ preventScroll: true }); }
			}, key, 'export');
			share.classList.add('studio-share-entry');
			share.setAttribute('aria-haspopup', 'dialog');
			append(share, $('span', {}, '导出会话'));
		}
		if (audit) {
			this.renderAudit(events);
			return;
		}
		if (workflow) { this.renderWorkflow(workflow); }
		this.renderBackgrounds(rows);
		const hasResult = this.renderLastResult();
		const turns = this.visibleTurns();
		const artifacts = this.renderArtifacts(turns);
		const delegations = this.renderDelegations(turns);
		const tasks = this.tasks;
		if (tasks.length) {
			this.section('执行计划', `${tasks.filter(t => t.status === 'completed').length}/${tasks.length}`);
			for (const task of tasks) {
				const row = append(this.body, $('.studio-inspector-task'));
				const block = taskCommandBlock(task);
				icon(row, block ? 'warning' : task.status === 'completed' ? 'check' : task.status === 'in_progress' ? 'circle-filled' : 'circle-outline');
				const label = append(row, $('span', {}, task.subject));
				if (block) { append(label, $('br')); append(label, $('small', {}, block.message)); }
				else { append(row, $('small', {}, task.status === 'completed' ? '已完成' : task.status === 'in_progress' ? '进行中' : '待处理')); }
			}
		}
		const steps = this.steps;
		const parent = this.live ? this.agent.execution?.requestId ?? this.agent.lastResult?.requestId : this.archiveResult?.requestId;
		const { results, visible } = pairToolSteps(steps, delegations, parent);
		const progress = new Map<number, AgentToolProgress[]>();
		const progressEvents = this.live ? this.agent.toolProgress ?? this.agent.lastResult?.timeline : this.archiveResult?.timeline;
		for (const event of progressEvents ?? []) {
			if (event.type !== 'toolProgress') { continue; }
			const items = progress.get(event.stepNumber) ?? [];
			items.push(event);
			progress.set(event.stepNumber, items);
		}
		if (!visible.length && (delegations.length || rows.length || (artifacts.size || workflow) && !hasResult)) { return; }
		if (hasResult && !steps.length) {
			if (!this.loadingHistory) {
				append(this.body, $('p.studio-run-retention', {}, `本轮步骤已不可用。项目只保留最近 ${MAX_HISTORY_FILES} 次执行的详细记录。`));
			}
			return;
		}
		this.section('执行记录');
		if (!steps.length) {
			empty(this.body, 'history', this.loadingHistory ? '正在读取记录' : '暂无执行记录', '发送任务后，这里会显示工具调用、运行结果和执行计划。');
			return;
		}
		for (const step of visible) {
			const result = results.get(step);
			const message = step.messageKind === 'instruction' ? '任务要求' : step.messageKind === 'preamble' ? '执行说明'
				: step.messageKind === 'answer' ? '助手回复' : step.isRetry ? '重新请求' : '任务消息';
			const title = step.type === 'tool_use' ? studioToolLabel(step.toolName ?? '工具调用', step.toolInput) :
				{ thought: message, plan: '计划', error: '执行出错', tool_result: '工具结果' }[step.type];
			const key = 'step:' + step.stepNumber;
			const details = append(this.body, $<HTMLDetailsElement>('details.studio-inspector-event', { 'data-step': step.stepNumber }));
			details.open = this.expanded.has(key);
			details.ontoggle = () => {
				if (details.isConnected) {
					if (details.open) { this.expanded.add(key); } else { this.expanded.delete(key); }
				}
			};
			const summary = append(details, $('summary', { 'data-focus': key }));
			this.focusableElements.set(key, summary);
			icon(summary, step.type === 'error' || step.isError || result?.isError ? 'warning' : step.type === 'tool_use' ? 'tools' : step.type === 'plan' ? 'checklist' : 'comment');
			append(summary, $('span', {}, title));
			const items = step.type === 'tool_use' ? progress.get(step.stepNumber)?.filter(item => item.toolCallId === step.toolCallId) : undefined;
			const latest = items?.at(-1);
			const running = this.live && this.agent.isRunning;
			const runStatus = !running ? '未完成' : latest && this.agent.execution?.state === 'running' && this.agent.status === 'running'
				? progressLabel(latest) : this.status.textContent;
			const status = step.type === 'tool_use' && step.toolCallId ? (result ? outcomeLabel(result) : runStatus) : '';
			append(summary, $('small', {}, status || new Date(step.timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })));
			if (items?.length) {
				const list = append(details, $('ol.studio-step-progress', { 'aria-label': '工具进度' }));
				for (const item of items) { append(list, $('li', { 'data-phase': item.phase }, progressLabel(item))); }
			}
			const output = result?.content ?? (step.type === 'tool_use' ? '' : step.content);
			const outcome = result ?? step;
			if (typeof outcome.artifactIssue === 'string' && outcome.artifactIssue) { append(details, $('.studio-artifact-issue', {}, outcome.artifactIssue)); }
			for (const raw of Array.isArray(outcome.artifacts) ? outcome.artifacts : []) {
				const ref = readArtifactReference(raw);
				if (!ref) { continue; }
				const item = artifacts.get(ref.key);
				if (!item || item.id !== ref.id || item.version !== ref.version || item.digest !== ref.digest || item.requestId !== parent || item.toolCallId !== outcome.toolCallId) {
					append(details, $('.studio-artifact-issue', {}, `产物 v${ref.version} 的副本不可用`));
					continue;
				}
				const link = key + ':artifact:' + item.key;
				this.action(details, `预览 ${item.name} · v${item.version}`, () => this.openArtifact(item, turns, link), link).classList.add('studio-artifact-link');
			}
			if (step.toolName === 'Skill' && step.toolInput) {
				const skill = step.toolInput;
				const hint = append(details, $('.studio-inspector-summary.studio-skill-result'));
				if (typeof skill.source === 'string') {
					append(hint, $('div', {}, (skill.mode === 'manual' ? '手动附加' : '智能体选择') + ' · ' + skill.source));
				}
				if (output) { append(hint, $('div', {}, output)); }
				continue;
			}
			if (step.toolInput) { append(details, $('pre', {}, JSON.stringify(step.toolInput, null, 2))); }
			if (output) { append(details, $('pre', {}, output)); }
		}
	}

	private selectedInput() {
		const requests = this.session ? this.chatService.getSession(URI.parse(this.session))?.getRequests() ?? [] : [];
		const request = requests.find(request => request.id === this.inputRequestId) ?? requests.at(-1);
		const record = request && this.session ? readInputRecord(request.response?.result?.metadata?.studioInput, this.session, request.id) : undefined;
		return { requests, request, record };
	}

	private async reviewTurn(request: IChatRequestModel, turn: number): Promise<void> {
		if (this._store.isDisposed || this.startReview.value || this.tab !== 'context' || this.selectedInput().request !== request) { return; }
		const lifetime = this.startReview.value = new DisposableStore();
		try {
			const dismissed = await this.instantiation.invokeFunction(reviewInspectorStart, request, turn, lifetime);
			if (this._store.isDisposed || this.tab !== 'context' || this.selectedInput().request !== request) { return; }
			if (dismissed) {
				this.focusableElements.get('review-start')?.focus({ preventScroll: true });
			} else if (!lifetime.isDisposed) {
				this.notifications.info('这一轮已不可用，请重新选择。');
			}
		} catch {
			if (!lifetime.isDisposed) { this.notifications.info('暂时无法核对这轮对话的起始条件。'); }
		} finally {
			if (this.startReview.value === lifetime) { this.startReview.clear(); }
		}
	}

	// Keep the evidence with its keyboard action when the inspector narrows.
	// In a very short pane the button itself takes priority.
	private revealTurnStart(): void {
		const review = this.focusableElements.get('review-start');
		if (!review?.matches(':focus-visible')) { return; }
		const section = review.closest<HTMLElement>('.studio-turn-start');
		const target = section && section.offsetHeight <= this.body.clientHeight ? section : review;
		target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	private renderTurnStart(request: IChatRequestModel, turn: number, baseline: TurnBaseline): void {
		if (!baseline.ok) {
			this.section('起始代码', '未记录指纹');
			append(this.body, $('p.studio-inspector-summary.studio-turn-baseline', {}, baselineDescription(baseline)));
			return;
		}
		const group = append(this.body, $('section.studio-turn-start'));
		const heading = this.section('起始代码', undefined, group);
		if (request.response?.isComplete && !request.shouldBeRemovedOnSend && !request.shouldBeBlocked.get()) {
			const review = this.action(heading, '核对起始条件', () => void this.reviewTurn(request, turn), 'review-start', 'git-compare');
			review.classList.add('studio-turn-review');
			review.onfocus = () => this.revealTurnStart();
			review.setAttribute('aria-haspopup', 'dialog');
			review.setAttribute('aria-description', `只读核对第 ${turn} 轮的起始代码和输入版本`);
			append(review, $('span', {}, '核对', $('span.studio-review-subject', {}, '起始条件')));
		}
		const summary = append(group, $('.studio-turn-baseline.studio-inspector-summary'));
		const fields = append(summary, $('dl.studio-turn-versions'));
		const field = (label: string, value: string, code = false) => {
			const row = append(fields, $('div'));
			append(row, $('dt', {}, label));
			append(row, $('dd', {}, ' ', code ? $('code', {}, value) : value));
		};
		field('提交', baseline.commit.slice(0, 8), true);
		field('改动指纹', baseline.fingerprint.slice(0, 10), true);
		field('已暂存', `${baseline.staged} 项`);
		field('相对提交改动', `${baseline.changed} 项`);
		if (baseline.ignored) { field('已忽略', `${baseline.ignored} 项`); }
		if (baseline.untracked) { field('未跟踪，未纳入', `${baseline.untracked} 项`); }
		append(summary, $('div', {}, '仅供核对，不能还原代码。'));
	}

	private renderContext(): void {
		const { requests, request, record } = this.selectedInput();
		if (this.unresolvedSource && !record?.sources.includes(this.unresolvedSource.source)) { this.unresolvedSource = undefined; }
		const index = request ? requests.indexOf(request) : -1;
		const heading = this.section('本轮输入', request ? `第 ${index + 1} / ${requests.length} 轮` : undefined);
		if (requests.length > 1) {
			const move = (n: number) => {
				this.startReview.clear();
				this.inputRequestId = requests[n]?.id;
				this.render();
			};
			const nav = append(heading, $('.studio-turn-nav'));
			this.action(nav, '上一轮', () => move(index - 1), 'previous-turn', 'chevron-left').disabled = index < 1;
			this.action(nav, '下一轮', () => move(index + 1), 'next-turn', 'chevron-right').disabled = index >= requests.length - 1;
		}
		if (!record || !request) {
			const message = !request ? '发送任务后，这里会记录每轮的输入来源。'
				: request.response && !request.response.isComplete ? '正在处理，完成后可核对本轮输入。' : '本轮输入未记录';
			append(this.body, $('p.studio-inspector-summary', {}, message));
		} else {
			if (record.retryOf !== undefined) { this.renderRetryComparison(requests.slice(0, index), record); }
			if (record.cancelled) {
				const stopped = record.stopped;
				const parts = ['已停止'];
				if (stopped?.diskFiles) { parts.push(`已写入 ${stopped.diskFiles} 个文件`); }
				if (stopped?.deletedFiles) { parts.push(`已删除 ${stopped.deletedFiles} 个文件`); }
				if (stopped?.editorFiles) { parts.push(`已在编辑器修改 ${stopped.editorFiles} 个文件`); }
				append(this.body, $('p.studio-inspector-summary.studio-input-cancelled', {}, stopped ? parts.join(' · ') : '本轮已取消，仅列出停止前的记录。'));
			}
			const link = this.action(this.body, '定位本轮提问', () => {
				const widget = this.chats.getWidgetBySessionResource(request.session.sessionResource);
				const item = widget?.viewModel?.getItems().find(item => item.id === request.id);
				if (widget && item) { widget.reveal(item); }
				else { this.notifications.info('本轮消息已不可用。'); }
			}, 'input-message', 'comment');
			link.classList.add('studio-input-message');
			append(link, $('span', {}, '定位本轮提问'));
			if (record.project) { this.renderProject(record.project); }
			this.section('组装资料', record.sources.length + ' 项');
			const read = record.sessionRead;
			const expanded = !!readSlashSelection(request.response?.result?.metadata?.studioSlash) && record.sources.some(s => s.kind === 'commands');
			const sent = new Map(submittedGitInputs(record).map(({ variable, query }) => [variable, query.prefixBytes]));
			const cursors = new Map(submittedGitContext(record).map(({ source, query }) => [source, query.cursor]));
			const names = record.sources.map((source, index) => ({
				included: source.pdf ? '文字层' : inputTreatmentLabel(source.kind, 'included', expanded),
				path: cursors.get(index) ? '路径和光标' : inputTreatments.path,
				name: this.renderInputSource(request, source, read?.status === 'cancelled' || read?.status === 'failed', expanded,
					source.variable === undefined ? undefined : sent.get(source.variable), cursors.get(index)),
			}));
			if (read) {
				const info = read.total ? [`已读 ${read.completed}/${read.total} 批`] : ['没有可读内容'];
				if (read.status === 'failed') { info.push('读取中断'); }
				if (read.deleted) { info.push('来源已删除'); }
				if (read.missing) { info.push('部分来源不可用'); }
				const key = 'coverage:' + request.id;
				const box = this.disclosure(this.body, 'studio-session-coverage', key, info.join(' · '));
				if (this.chatService.hasDeletedNestedSource?.(request.session.sessionResource, request.id)) {
					append(this.body, $('p.studio-nested-deleted', {}, '嵌套来源已删除'));
				}
				if ((read.status === 'failed' || read.status === 'cancelled') && read.total > read.completed) {
					append(box, $('p.studio-session-unread', {}, `还有 ${read.total - read.completed} 批未读`));
				}
				const sent = record.attempts.filter(a => a.sessionReading && a.stage !== 'beforeSendFailed').length;
				if (sent) { append(box, $('p', {}, `阅读及汇总请求已发出 ${sent} 次`)); }
				if (read.ranges.length) {
					append(box, $('p', {}, '以下按引用时的消息顺序记录。UTF-16 偏移从 0 开始，结束位置不计入。'));
					const ranges = read.ranges.map(([source, message, start, end]) => `资料 ${source} · 消息 ${message}　[${start}, ${end})`);
					append(box, $('div', {}, ranges.join('\n')));
				}
			}
			this.section('模型请求', record.attempts.length + ' 次');
			if (!record.attempts.length) { append(this.body, $('p.studio-inspector-summary', {}, '未记录到模型请求。')); }
			for (const attempt of record.attempts) { this.renderAttempt(request.id, attempt, names); }
			if (record.baseline) { this.renderTurnStart(request, index + 1, record.baseline); }
			if (record.limited) { append(this.body, $('p.studio-inspector-summary', {}, '记录达到上限，部分资料或较早请求未显示。')); }
		}

		const root = this.workspace.getWorkspace().folders[0]?.uri;
		const head = this.section('代码索引');
		const stats = this.index.stats;
		this.action(head, stats.enabled ? '关闭索引' : '开启索引', () => void this.perform('toggle-index', () => this.commands.executeCommand('ai.index.toggle')), 'toggle-index');
		const reindex = this.action(head, stats.state === 'cancelled' ? '继续索引' : '更新索引', () => void this.perform('reindex', () => this.index.reindex()), 'reindex', 'refresh');
		reindex.disabled = this.busy.has('reindex') || !root || !stats.enabled || stats.state === 'indexing';
		if (stats.state === 'indexing') { this.action(head, '取消索引', () => this.index.cancel(), 'cancel-index', 'close'); }
		const status = !root ? '请先打开工作区' : !stats.enabled ? '索引已关闭' : stats.state === 'indexing' ? (stats.total ? `正在索引 ${stats.processed} / ${stats.total} 个文件` : '正在读取工作区文件') : stats.state === 'cancelled' ? '索引已暂停，点击继续索引可恢复' : stats.state === 'error' ? '索引更新失败，仍可使用关键词搜索；点击更新索引重试' : `${stats.totalFiles} 个文件` + (stats.totalChunks ? ` · ${stats.totalChunks} 个代码块` : '');
		append(this.body, $('p.studio-inspector-summary', {}, status + (stats.limited ? ' · 已达到文件数上限' : '') + (stats.memoryLimited ? ' · 已达到索引内存预算，可在设置中调整' : '')));
		if (stats.unavailableLanguages?.length) {
			const labels = new Map([['typescript', 'TypeScript'], ['typescriptreact', 'TSX'], ['python', 'Python'], ['javascript', 'JavaScript'], ['javascriptreact', 'JSX']]);
			const names = stats.unavailableLanguages.map(id => labels.get(id) ?? id).join('、');
			append(this.body, $('p.studio-inspector-summary', {}, names + ' 的向量检索暂不可用，仍可按关键词搜索。模型恢复后可点击“更新索引”。'));
		}
		if (stats.sources?.length) {
			append(this.body, $('p.studio-inspector-summary', {}, '以下来源仅在本窗口搜索，内容不会自动发送给模型。'));
		}
		stats.sources?.forEach((source, position) => {
			const id = 'uri-index-' + position;
			const folder = this.workspace.getWorkspaceFolder(source.root);
			const name = folder?.name && !folder.name.includes('@') && !folder.name.includes('://') ? folder.name : source.root.path.split('/').filter(Boolean).pop();
			const label = '来源 ' + (position + 1) + ' · ' + (isSensitiveFile(source.root.path) ? '受限目录' : name || '工作区');
			const row = append(this.body, $('section.studio-index-row', { 'aria-label': label }));
			const heading = append(row, $('.studio-index-title'));
			append(heading, $('h4', { title: label }, label));
			if (source.readOnly) { append(heading, $('span', {}, '只读')); }
			const search = this.action(heading, '搜索' + label, () => void this.perform(id, () => this.searchIndexSource(source.root, label)), id, 'search');
			search.disabled = !source.totalFiles || this.busy.has(id);
			const update = this.action(heading, '刷新' + label, () => void this.perform(id + '-refresh', () => this.index.reindex(source.root)), id + '-refresh', 'refresh');
			update.disabled = source.state === 'indexing' || source.state === 'differentHost' || stats.state === 'cancelled' || this.busy.has(id + '-refresh');
			const timestamp = source.lastIndexedAt ? new Date(source.lastIndexedAt) : undefined;
			const availability = {
				indexing: '正在读取', ready: source.receivedChanges ? '已接收文件变化' : '可手动刷新',
				differentHost: '请在连接到该主机的窗口中打开此目录',
				offline: '来源不可用，连接恢复后请刷新', unsupported: '无法读取，请检查文件提供方后刷新', cancelled: '已暂停',
			}[source.state];
			const summary = append(row, $('.studio-index-source', { role: 'status', 'aria-label': label, 'data-state': source.state }));
			append(summary, $('span', {}, availability));
			if (timestamp) {
				const time = timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
				const when = timestamp.toDateString() === new Date().toDateString() ? time : timestamp.toLocaleDateString() + ' ' + time;
				const prefix = source.state === 'ready' ? '更新于' : '快照于';
				append(summary, $('time', { datetime: timestamp.toISOString(), title: timestamp.toLocaleString() }, `${source.totalFiles} 个文件 · ${prefix} ${when}`));
			}
			if (source.memoryLimited || source.limited) { append(summary, $('span', {}, '仅索引部分文件')); }
		});
	}

	private async searchIndexSource(root: URI, label: string): Promise<void> {
		const quick = this.instantiation.invokeFunction(accessor => accessor.get(IQuickInputService));
		const query = await quick.input({ title: label, prompt: '搜索窗口内的关键词索引', placeHolder: '输入关键词' });
		if (!query?.trim() || this._store.isDisposed) { return; }
		try {
			const hits = await this.index.search(query, 50, undefined, root);
			if (this._store.isDisposed) { return; }
			if (!hits.length) { this.notifications.info('此来源的快照中没有匹配的内容。'); return; }
			const picked = await quick.pick(hits.map(hit => ({ label: hit.filePath, description: '第 ' + hit.startLine + ' 行', hit })), {
				title: label, placeHolder: '选择文件并定位到匹配行',
			});
			const uri = picked?.hit.resource;
			if (!picked || !uri || this._store.isDisposed) { return; }
			const source = this.index.stats.sources?.find(item => isEqual(item.root, root));
			if (!source || source.state === 'offline' || source.state === 'unsupported' || uri.scheme !== root.scheme || uri.authority !== root.authority
				|| !isEqualOrParent(uri, root) || isSensitiveFile(uri.path) || !isEqual(this.workspace.getWorkspaceFolder(uri)?.uri, root)) {
				this.notifications.info('该来源当前不可用，请恢复连接并刷新索引。');
				return;
			}
			const stat = await this.files.stat(uri);
			if (!stat.isFile || stat.isSymbolicLink) { this.notifications.info('文件已变化，请刷新索引。'); return; }
			await this.editors.openEditor({ resource: uri, options: { pinned: true, selection: { startLineNumber: picked.hit.startLine, startColumn: 1 } } });
		} catch {
			this.notifications.info('暂时无法打开来源，请检查连接并刷新索引。');
		}
	}

	private projectFolder(identity: number) {
		const matches = this.workspace.getWorkspace().folders.filter(folder => hash(folder.uri.toString()) === identity && folder.uri.scheme === 'file');
		return matches.length === 1 ? matches[0] : undefined;
	}

	private renderProject(project: NonNullable<InputRecord['project']>): void {
		const folder = this.projectFolder(project.root);
		const title = this.section(project.version ? '项目配置' : '本轮项目');
		title.classList.add('studio-project-heading');
		const ids = new Set([this.aiModels.currentModelId]);
		for (const group of this.savedModels.getLanguageModelsProviderGroups()) {
			const id = group.settings?.[group.name]?.modelId;
			if (group.vendor === AI_STUDIO_VENDOR_ID && typeof id === 'string') { ids.add(id); }
		}
		const matches = [...ids].filter(id => hash(id) === project.model);
		const source = { user: '用户设置', project: '项目偏好', fallback: '回退到用户设置' }[project.source];
		const detail = append(this.body, $('.studio-inspector-summary.studio-project-preferences'));
		const location = append(detail, $('div.studio-project-folder', {}, folder?.name ?? '项目已关闭'));
		if (folder) { location.title = this.labels.getUriLabel(folder.uri); }
		append(detail, $('div', {}, (matches.length === 1 && matches[0] || '模型已移除') + ' · ' + source));
		if (project.disabled) { append(detail, $('div', {}, '已禁用 ' + project.disabled + ' 个工具')); }
		if (folder && project.version) {
			const uri = URI.joinPath(folder.uri, projectConfigPath);
			const link = this.action(title, '打开配置', () => void this.perform('project-config', async () => {
				const [root, file] = await Promise.all([this.files.realpath(folder.uri), this.files.realpath(uri)]);
				if (!root || !sameProjectFile(file, URI.joinPath(root, projectConfigPath)) || !isEqual(this.workspace.getWorkspaceFolder(uri)?.uri, folder.uri)) {
					this.notifications.info('项目配置的位置已变化。');
					return;
				}
				await this.editors.openEditor({ resource: uri, options: { pinned: true } });
			}), 'project-config');
			link.title = this.labels.getUriLabel(uri, { relative: true });
		}
	}

	private renderRetryComparison(previous: readonly IChatRequestModel[], record: InputRecord): void {
		const matches = previous.filter(request => hash(request.id) === record.retryOf);
		const original = matches.length === 1 ? matches[0] : undefined;
		const before = original && this.session && readInputRecord(original.response?.result?.metadata?.studioInput, this.session, original.id);
		if (!before || !original || !before.readOnlyEligible || before.cancelled || before.limited || record.limited) {
			append(this.body, $('p.studio-inspector-summary', {}, '只读再试 · 原记录已缺失或不完整，无法比较输入。'));
			return;
		}
		const changes = compareRetryInputs(before, record).filter(change => change.change !== 'unchanged');
		const key = 'retry:' + record.request;
		const details = append(this.body, $<HTMLDetailsElement>('details.studio-retry-comparison'));
		details.open = this.expanded.has(key);
		details.ontoggle = () => {
			if (!details.isConnected) { return; }
			if (details.open) { this.expanded.add(key); } else { this.expanded.delete(key); }
		};
		const summary = append(details, $('summary', { 'data-focus': key }, `只读再试 · 输入差异 ${changes.length} 项`));
		this.focusableElements.set(key, summary);
		append(details, $('p.studio-inspector-summary', {}, `与第 ${previous.indexOf(original) + 1} 轮的组装资料比较。仅核对记录中的范围和处理方式，正文未比较。`));
		const describe = (value: RetryInputChange['before']) => {
			if (!value) { return ''; }
			if (value.pdf) { return studioPdfLabel(value.pdf); }
			const lines = value.line && (value.endLine && value.endLine !== value.line ? `第 ${value.line}–${value.endLine} 行` : `第 ${value.line} 行`);
			return [lines, value.bytes !== undefined ? `${value.bytes} 字节` : '', inputTreatments[value.treatment]].filter(Boolean).join(' · ');
		};
		for (const change of changes) {
			const label = change.change === 'added' ? '新增' : change.change === 'removed' ? '移除' : '调整';
			const row = append(details, $('div.studio-retry-difference'));
			append(row, $('span', {}, label + ' · ' + sourceLabels[change.kind]));
			const from = describe(change.before);
			const to = describe(change.after);
			append(row, $('small', {}, from && from === to ? from + ' · 来源或版本有变化' : [from, to].filter(Boolean).join(' → ')));
		}
	}

	private renderInputSource(request: IChatRequestModel, source: InputSource, readingInterrupted: boolean, expanded: boolean,
		prefixBytes?: number, cursor?: readonly [number, number]): string {
		const treatment = readingInterrupted && source.kind === 'excerpt' && source.treatment === 'omitted'
			? '未纳入回答' : inputTreatmentLabel(source.kind, source.treatment, expanded);
		const row = append(this.body, $('.studio-input-source'));
		const name = append(row, $('span', {}, source.globalRule ? '全局规则' : source.sessionRule ? '会话规则' : sourceLabels[source.kind]));
		const detail = append(row, $('span', {}, prefixBytes ? `仅前 ${exactInputSize(prefixBytes)}` : cursor ? '路径和光标' : treatment));
		if (prefixBytes) {
			detail.classList.add('studio-source-prefix');
			detail.title = `仅发送了开头的 ${exactInputSize(prefixBytes)}，文件版本按完整内容核对`;
		}
		if (source.count) { name.textContent += ' · ' + source.count; }
		if (source.kind === 'extensionTool' && source.provider) {
			const { extensionId, name: toolName, isError } = source.provider;
			name.textContent = '扩展工具 · ' + toolName;
			name.title = toolName;
			detail.textContent = isError ? '错误或跳过' : '工具结果';
			if (isError) { detail.classList.add('studio-source-warning'); }
			append(row, $('small.studio-provider-source', {}, extensionId + ' · ' + studioProviderCapabilities(source.provider)));
			return name.textContent;
		}
		if (source.kind === 'skill' && source.skill) {
			const { mode, name: skillName, source: location } = source.skill;
			name.textContent = (mode === 'manual' ? '手动技能' : '自动技能') + ' · ' + skillName;
			detail.textContent = source.treatment === 'included' ? '已加载' : '未加载';
			if (source.treatment !== 'included') { detail.classList.add('studio-source-warning'); }
			name.title = skillName;
			append(row, $('small.studio-skill-source', {}, location));
			return name.textContent;
		}
		if (source.kind === 'projectMemory' && source.projectId && source.root !== undefined) {
			const folder = this.projectFolder(source.root);
			if (source.treatment === 'omitted') {
				detail.textContent = '预算不足，未加入';
				detail.classList.add('studio-source-warning');
			}
			if (folder) {
				const key = 'project-memory:' + request.id + ':' + source.treatment;
				const button = this.action(row, '管理当前记忆', () => void this.perform(key,
					() => this.commands.executeCommand('aiStudio.settings.open', 'projectMemory/' + source.projectId)), key);
				button.classList.add('studio-source-location');
				button.title = folder.name + ' · 查看最新约定，内容可能已更改';
			} else {
				append(row, $('small.studio-source-location', {}, '项目已关闭'));
			}
			return name.textContent!;
		}
		if (source.kind === 'commands') {
			const selected = readSlashSelection(request.response?.result?.metadata?.studioSlash);
			const input = parseSlashInput(request.message.text);
			if (selected && input && selected.name === input.name && (!input.source || selected.source === input.source)) {
				name.textContent = selected.source === 'project' ? '项目命令' : '用户命令';
				const label = qualifiedSlashName(selected);
				const box = this.disclosure(row, 'studio-input-command', 'command:' + request.id, label);
				append(box, $('pre', {}, input.args || '无参数'));
				return label;
			}
		}
		if (source.treatment === 'omitted' || source.treatment === 'truncated') { detail.classList.add('studio-source-warning'); }
		const variable = source.variable !== undefined ? request.variableData.variables[source.variable] : undefined;
		const entry = variable && hash(variable.id) === source.identity ? variable : undefined;
		if (source.pdf) {
			const file = entry?.kind === 'file' && URI.isUri(entry.value) ? entry.value : undefined;
			const uri = file?.scheme === 'file' && !isSensitiveFile(file.fsPath) && source.resource === hash(file.toString()) ? file : undefined;
			name.textContent = uri ? this.labels.getUriBasenameLabel(uri) : 'PDF';
			name.title = name.textContent;
			if (source.treatment === 'included') { detail.textContent = '文字层'; }
			else { detail.classList.add('studio-source-warning'); }
			append(row, $('small.studio-excerpt-scope.studio-pdf-source', {}, studioPdfLabel(source.pdf)));
			return name.textContent;
		}
		if (source.kind === 'excerpt' && entry?.kind === 'sessionReference' && (entry.excerpt || entry.whole) && URI.isUri(entry.value)) {
			if (entry.whole) { name.textContent = '整个会话'; }
			const workspace = sessionWorkspaceName(entry);
			if (workspace) {
				name.textContent = workspace + ' · ' + name.textContent;
				name.title = name.textContent;
			}
			if (this.chatService.isLocalSessionDeleted?.(entry.value)) {
				append(row, $('small.studio-source-location.studio-source-warning', {}, '来源已删除'));
				return name.textContent!;
			}
			this.renderedControls.add(this.chatService.onDidDisposeSession(event => {
				if (event.sessionResources.some(item => item.toString() === entry.value.toString()) && this.chatService.isLocalSessionDeleted?.(entry.value)) {
					this.refresh.schedule();
				}
			}));
			const peers = this.chatService.studioPeers;
			let unavailable: HTMLElement | undefined;
			const syncAvailability = () => {
				if (peers?.isUnavailable(entry.value)) {
					unavailable ??= append(row, $('small.studio-source-location.studio-source-warning', {}, '来源工作区不可用'));
				} else {
					unavailable?.remove();
					unavailable = undefined;
				}
			};
			if (workspace && peers) {
				this.renderedControls.add(peers.onDidInvalidate(resources => {
					if (resources.some(r => r.toString() === entry.value.toString())) { this.refresh.schedule(); }
				}));
				syncAvailability();
			}
			if (source.treatment === 'omitted') { return name.textContent!; }
			const scope = entry.excerpt && excerptDisplayRange(entry.name);
			if (scope) { append(row, $('small.studio-excerpt-scope', {}, scope)); }
			const actions = append(row, $('.studio-excerpt-actions'));
			const key = 'reuse-excerpt:' + request.id + ':' + source.variable;
			const reuse = this.action(actions, '再次使用', () => void this.perform(key, () => this.reuseExcerpt(request, entry)), key);
			reuse.classList.add('studio-source-location', 'studio-source-reuse');
			if (scope) { reuse.setAttribute('aria-label', '再次使用，' + scope); }
			reuse.title = entry.whole ? '加入当前草稿，发送时读取最新会话和其中的引用' : '将原来选中的会话片段加入当前草稿';
			reuse.disabled = this.busy.has(key) || this.live && this.agent.isRunning;
			if (!entry.excerpt) { return name.textContent!; }
			if (workspace) {
				// A refreshed preview cannot keep the old excerpt. Return focus to its trigger.
				const previewKey = 'preview-peer:' + request.id + ':' + source.variable;
				const preview = append(row, $('pre.studio-peer-preview', { tabindex: '0', 'data-focus': previewKey }));
				preview.hidden = true;
				const toggle = this.action(actions, '查看片段', async () => {
					if (!preview.hidden) {
						preview.hidden = true;
						preview.textContent = '';
						toggle.setAttribute('aria-expanded', 'false');
						return;
					}
					toggle.disabled = true;
					const result = await resolveSessionExcerpt({ current: request.session.sessionResource, chat: this.chatService, plainText: renderAsPlaintext },
						entry, CancellationToken.None, 3 * MAX_STUDIO_SESSION_CHARS).catch(() => undefined);
					toggle.disabled = false;
					if (!preview.isConnected || this.selectedInput().request !== request || this.chatService.isLocalSessionDeleted?.(entry.value)) { return; }
					syncAvailability();
					preview.textContent = result && result !== 'overBudget' ? result.fragment : '来源不可用或选段已变化。';
					preview.hidden = false;
					toggle.setAttribute('aria-expanded', 'true');
				}, previewKey);
				toggle.classList.add('studio-source-location');
				toggle.setAttribute('aria-expanded', 'false');
				return name.textContent!;
			}
			const label = entry.excerpt.role === 'user' ? '定位原提问' : '定位原回答';
			const jump = this.action(actions, label, () => void this.perform('open-excerpt',
				() => this.openExcerpt(request, entry)), 'input-excerpt:' + source.variable);
			jump.classList.add('studio-source-location');
			if (scope) { jump.setAttribute('aria-label', label + '，' + scope); }
			return name.textContent!;
		}
		if (source.treatment === 'omitted') { return name.textContent!; }
		let uri = URI.isUri(entry?.value) ? entry.value : isLocation(entry?.value) ? entry.value.uri : undefined;
		let range = isLocation(entry?.value) ? entry.value.range : undefined;
		if (source.document !== undefined) {
			const doc = request.response?.usedContext?.documents[source.document];
			const recordedRange = doc?.ranges[0];
			if (doc && recordedRange && inputDocumentIdentity(doc.uri, recordedRange) === source.identity) {
				uri = doc.uri;
				range = recordedRange;
			}
		}
		if (uri?.scheme === 'file' && !isSensitiveFile(uri.fsPath)) {
			const folder = this.workspace.getWorkspaceFolder(uri);
			if (folder && hash(folder.uri.toString()) === source.root) {
				name.textContent = this.labels.getUriBasenameLabel(uri);
				name.title = this.labels.getUriLabel(uri, { relative: true });
				if (source.kind === 'rules') {
					const path = relativePath(folder.uri, uri);
					name.textContent = path === projectConfigPath ? '项目提示模板' : path || name.textContent;
				}
				if (source.kind === 'rules' || source.kind === 'editor' || source.kind === 'retrieval' || ((source.kind === 'selection' || source.kind === 'file') && source.treatment !== 'path')) {
					this.fileLink(row, name, detail, request, source, uri, folder.uri, range, prefixBytes, cursor);
				}
				return name.textContent!;
			}
		}
		if (source.document !== undefined || source.kind === 'selection' || source.kind === 'file' || source.kind === 'excerpt') {
			append(row, $('small.studio-source-location', {}, '来源不在当前项目或已失效'));
		}
		return name.textContent!;
	}

	private fileLink(row: HTMLElement, name: HTMLElement, detail: HTMLElement, request: IChatRequestModel, source: InputSource, uri: URI, root: URI,
		range?: IRange, prefixBytes?: number, cursor?: readonly [number, number]): void {
		const line = !source.line ? '查看文件' : source.line === source.endLine ? `第 ${source.line} 行` : `第 ${source.line}–${source.endLine} 行`;
		const origin = source.kind === 'retrieval' ? '检索' : source.kind === 'editor' ? '编辑器' : source.version === undefined ? '磁盘' : '选区';
		const label = cursor ? `第 ${cursor[0]} 行第 ${cursor[1]} 列 · 原光标`
			: prefixBytes ? (source.line ? `第 ${source.line} 行起 · 定位片段` : '定位已发送部分')
			: source.kind === 'rules' && relativePath(root, uri) === projectConfigPath ? '查看模板来源' : line + ' · ' + origin + (source.version === undefined ? '' : ' v' + source.version);
		const unavailable = cursor ? '无法确认发送时的文件版本，已停止定位。'
			: source.document !== undefined || prefixBytes !== undefined ? '无法确认发送时的文件版本，请重新选择资料。' : '发送时的文件或选段已变化，无法定位原内容。';
		const location = this.action(row, label, () => void this.perform('open-input', async () => {
			const { record } = this.selectedInput();
			if (!record || this.startReview.value || !record.sources.includes(source)) { return; }
			this.unresolvedSource = undefined;
			const lifetime = this.startReview.value = new DisposableStore();
			try {
				const target = await this.instantiation.invokeFunction(checkInspectorDocument, request, record, source, uri, range, lifetime, renderAsPlaintext).catch(() => undefined);
				if (this._store.isDisposed || this.startReview.value !== lifetime || this.selectedInput().request !== request) { return; }
				if (!target || target.warning !== undefined || lifetime.isDisposed) {
					const message = target?.warning ?? unavailable;
					this.unresolvedSource = { source, message };
					announce(message);
					return;
				}
				await this.editors.openEditor({ resource: uri, options: { pinned: true, selection: target.selection } });
			} finally {
				if (this.startReview.value === lifetime) { this.startReview.clear(); }
			}
		}), 'input-file:' + (source.variable ?? 'doc:' + source.document));
		row.classList.add('studio-input-file');
		location.classList.add('studio-source-location', 'studio-source-reveal');
		location.textContent = '';
		location.append(name, detail);
		const action = append(location, $('span.studio-source-action', {}, label));
		icon(action, 'chevron-right');
		if (prefixBytes) {
			location.title = (source.line ? `从第 ${source.line} 行起，` : '') + `定位已发送的前 ${exactInputSize(prefixBytes)}`;
		}
		location.setAttribute('aria-label', this.labels.getUriLabel(uri, { relative: true }) + '，' + location.title);
		if (this.unresolvedSource?.source === source) {
			const hint = append(row, $('small.studio-source-unavailable', { id: generateUuid() }));
			icon(hint, 'warning');
			append(hint, $('span', {}, this.unresolvedSource.message));
			location.setAttribute('aria-describedby', hint.id);
		}
	}

	private async reuseExcerpt(request: IChatRequestModel, entry: IChatRequestSessionReferenceVariableEntry): Promise<void> {
		const current = request.session.sessionResource;
		const widget = this.chats.getWidgetBySessionResource(current);
		if (!widget || widget.input !== widget.inputPart) {
			this.notifications.info('请先回到当前会话的输入框。');
			return;
		}
		const model = widget.attachmentModel;
		const last = request.session.getRequests().at(-1);
		const copy = await reuseSessionReference({ current, chat: this.chatService, plainText: renderAsPlaintext },
			entry, CancellationToken.None).catch(() => undefined);
		if (this._store.isDisposed || this.selectedInput().request !== request || this.chatService.isLocalSessionDeleted?.(current)
			|| request.session.getRequests().at(-1) !== last || this.live && this.agent.isRunning
			|| this.chats.getWidgetBySessionResource(current) !== widget || widget.input !== widget.inputPart || widget.attachmentModel !== model) { return; }
		if (!copy || this.chatService.isLocalSessionDeleted?.(copy.value)) {
			this.notifications.info(this.chatService.isLocalSessionDeleted?.(entry.value) ? '来源已删除。' : '来源不可用或片段已变化，请重新选择。');
			return;
		}
		if (!model.getAttachmentIDs().has(copy.id)) { model.addContext(copy); }
		widget.focusInput();
	}

	private async openExcerpt(request: IChatRequestModel, entry: IChatRequestSessionReferenceVariableEntry): Promise<void> {
		const result = await resolveSessionExcerpt({
			current: request.session.sessionResource, chat: this.chatService, plainText: renderAsPlaintext
		}, entry, CancellationToken.None, 3 * MAX_STUDIO_SESSION_CHARS).catch(() => undefined);
		if (this._store.isDisposed || this.selectedInput().request !== request) { return; }
		if (this.chatService.isLocalSessionDeleted?.(entry.value)) {
			this.notifications.info('来源已删除。');
			return;
		}
		if (result && result !== 'overBudget') {
			const widget = await this.chats.openSession(entry.value, ACTIVE_GROUP, { pinned: true });
			const { role, requestId } = result.message;
			const item = widget?.viewModel?.getItems().find(item => role === 'user' ? item.id === requestId : isResponseVM(item) && item.requestId === requestId);
			if (widget && item) { widget.reveal(item); return; }
		}
		this.notifications.info('来源不可用或选段已变化。');
	}

	private renderAttempt(requestId: string, attempt: InputAttempt, names: readonly InputLabels[]): void {
		const key = 'input-attempt:' + requestId + ':' + attempt.sequence;
		const row = append(this.body, $<HTMLDetailsElement>('details.studio-input-attempt'));
		const header = append(row, $('summary', { 'data-focus': key }));
		this.focusableElements.set(key, header);
		renderInputAttemptHeading(header, attempt);
		// Expanding is local to the request. Reopening history never invokes a provider.
		const body = append(row, $('.studio-request-detail'));
		const show = () => {
			if (!body.childElementCount) { this.renderRequestDetail(body, attempt, names); }
		};
		if (this.expanded.has(key)) { row.open = true; show(); }
		row.ontoggle = () => {
			if (!row.isConnected) { return; }
			if (row.open) { this.expanded.add(key); show(); }
			else { this.expanded.delete(key); body.replaceChildren(); }
		};
	}

	private renderRequestDetail(body: HTMLElement, attempt: InputAttempt, names: readonly InputLabels[]): void {
		const { budget, scope, compaction } = attempt;
		const format = (n: number) => n.toLocaleString('zh-CN');
		if (budget && budget.inputLimitTokens > 0) {
			const estimated = format(budget.estimatedInputTokens);
			const limit = format(budget.inputLimitTokens);
			const label = '预计输入 ' + estimated + ' / ' + limit + ' tokens';
			append(body, $('span.studio-budget-label', {}, label));
			const meter = append(body, $<HTMLMeterElement>('meter.studio-input-budget', { 'aria-label': '预计输入占可用预算', 'aria-valuetext': label }));
			meter.max = budget.inputLimitTokens;
			meter.value = budget.estimatedInputTokens;
			append(body, $('small', {}, '上下文 ' + format(budget.contextTokens) + ' · 输出预留 ' + format(budget.outputTokens)));
			if (budget.windowSource) {
				const source = { manual: '使用手动设置的上下文窗口', model: '使用模型列表声明的上下文窗口', fallback: '模型窗口未知，使用默认值' };
				append(body, $('small.studio-window-source', {}, source[budget.windowSource]));
			}
		} else { append(body, $('small', {}, '输入预算未记录')); }
		append(body, $('small', {}, '文本 ' + format(attempt.textBytes) + ' 字节 · ' + attempt.tools + ' 项可用工具'));
		if (compaction) {
			const retained = compaction.retainedHistoryMessages + compaction.retainedToolMessages;
			append(body, $('small', {}, `压缩了 ${compaction.compressedMessages} 条消息，保留 ${retained} 条历史和工具消息`));
		}
		renderTaskInputChecks(body, attempt);
		if (!scope || attempt.stage === 'beforeSendFailed') {
			append(body, $('small', {}, attempt.stage === 'beforeSendFailed' ? '请求未发出' : '本次请求的资料范围未记录'));
			return;
		}
		if (attempt.delegate !== undefined) {
			const owner = attempt.memberChild !== undefined ? '子代理' : attempt.memberTask !== undefined ? '团队成员' : '子助手';
			append(body, $('small', {}, owner + (attempt.memberRules || attempt.sharedRules || attempt.pauseUpdate ? '使用独立输入，其他资料的对应关系未记录。' : '使用独立输入，与本轮资料的对应关系未记录。')));
		} else {
			const list = append(body, $('dl.studio-request-sources', { 'aria-label': '本次请求的资料范围' }));
			for (const [index, { included, name, path }] of names.entries()) {
				const treatment = scope.sources[index] ?? 'unknown';
				append(list, $('dt', { title: name }, name), $('dd', {}, treatment === 'included' ? included : treatment === 'path' ? path : inputTreatments[treatment]));
			}
		}
		const counts = (label: string, { original, summary, omitted }: typeof scope.history) => {
			const parts: string[] = [];
			if (original) { parts.push('原文 ' + original); }
			if (summary) { parts.push('摘要 ' + summary); }
			if (omitted) { parts.push('未加入 ' + omitted); }
			if (parts.length) { append(body, $('small.studio-request-count', {}, label + ' · ' + parts.join('，'))); }
		};
		counts('历史消息', scope.history);
		counts('工具结果', scope.toolResults);
	}
}
