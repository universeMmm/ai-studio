/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio - Chat Agent with Tool-Use Loop
 *  Registers as VS Code's default chat agent. Delegates the agent loop to
 *  IAIAgentService so there is one canonical implementation shared across
 *  the Chat panel, the status bar, and any other surface.
 *--------------------------------------------------------------------------------------------*/

import { renderAsPlaintext } from '../../../../base/browser/markdownRenderer.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { studioToolConfirmation } from './studioToolConfirmation.js';
import { StudioSessionBridge } from './studioPeerSessions.js';
import { registerStudioDelegationCommands } from './studioDelegation.js';
import { createStudioModelTeam, StudioTeamToolAccess } from './studioModelTeam.js';
import { consumeTeamRetry } from './studioTeamRetry.js';
import { captureRuleSource } from './studioRuleSource.js';
import { consumeTeamSubmission, rememberRuleQuestion, submissionMode, submissionRuleAnswer } from '../../chat/browser/widget/studioTeamSubmission.js';
import { env } from '../../../../base/common/process.js';
import { openRuleFile, type RuleChange } from '../../../../platform/ai/browser/ruleChange.js';
import { IStudioFileEdits } from '../../../../platform/ai/browser/studioFileEdits.js';
import { hasKey } from '../../../../base/common/types.js';
import { ruleIntent } from '../../../../platform/ai/common/ruleRequest.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { sessionRuleSnapshot } from '../../chat/common/chatService/studioSessionRules.js';
import { type ModelTeam, teamRequest } from '../../../../platform/ai/common/modelTeam.js';
import { isTeamAssignment } from '../../../../platform/ai/common/teamAssignment.js';
import { IStudioBackgroundTasks } from '../../../../platform/ai/common/backgroundTasks.js';
import './studioBackgroundTaskService.js';
import { IStudioArtifacts } from '../../../../platform/ai/common/studioArtifacts.js';
import './studioArtifactService.js';
import { summarizeShareHistory, type StudioShareHistory } from './studioShareHistory.js';
import { escapeIcons } from '../../../../base/common/iconLabels.js';
import { relativePath } from '../../../../base/common/resources.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { captureTurnBaseline } from './studioTurnBaseline.js';
import { bindPdfScopes, captureInitialGitInputs, verifyGitContext } from './studioGitInputs.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { captureQuestion } from './studioQuestion.js';
import { InlineInputCapture } from './studioInlineInputs.js';
import { hash } from '../../../../base/common/hash.js';
import { studioTurnChanges } from './studioTurnChanges.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../workbench/common/contributions.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { IStudioLLMProviderService } from '../../../../platform/ai/common/llmProvider.js';
import type { AgentStep, AskUserQuestionInput } from '../../../../platform/ai/common/aiTypes.js';
import { summarizeRun, type RunSummary } from '../../../../platform/ai/common/runSummary.js';
import {
	IChatAgentService,
	type IChatAgentData,
	type IChatAgentImplementation,
	type IChatAgentRequest,
	type IChatAgentHistoryEntry,
	type IChatAgentResult,
} from '../../../../workbench/contrib/chat/common/participants/chatAgents.js';
import { IChatService, type IChatProgress } from '../../../../workbench/contrib/chat/common/chatService/chatService.js';
import { studioHistoryProvider, studioReplayProvider } from '../../chat/common/model/studioHistoryProvider.js';
import { historyAnswer, includedInHistory } from './studioHistoryInput.js';
import { ChatModeKind, ChatAgentLocation } from '../../../../workbench/contrib/chat/common/constants.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { ExpectedError } from '../../../../base/common/errors.js';
import { getUserAIConfiguration } from '../../../../platform/ai/common/aiSecurityConfiguration.js';
import { readSlashCommands } from '../../../../platform/ai/common/slashCommands.js';
import { parseSlashInput, resolveSlashCommand, type StudioSlashSelection } from '../../../../platform/ai/common/slashSelection.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { localize } from '../../../../nls.js';
import { StudioToolProgress } from './studioToolProgress.js';
import { StudioAnswerStream } from './studioAnswerStream.js';
import { confirmStudioDelete, confirmStudioRule } from './studioDeleteApproval.js';
import { IChatTodoListService } from '../../chat/common/tools/chatTodoListService.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IDiffStore } from '../../aiDiffApply/browser/diffStore.js';
import { URI } from '../../../../base/common/uri.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { canRecordSessionVersion, InputRecorder, readInputRecord, type InputSource } from '../../../../platform/ai/common/inputRecord.js';
import { sessionInputVersion } from '../../../../platform/ai/common/sessionInputVersion.js';
import { allowedInReadOnly } from '../../../../platform/ai/common/toolPolicy.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ProjectConfigurationError, resolveTurnProject } from '../../../../platform/ai/browser/projectConfiguration.js';
import { captureProjectSettings } from '../../../../platform/ai/browser/projectSettingsCapture.js';
import { IProjectMemoryService } from '../../../../platform/ai/browser/projectMemoryService.js';
import { memoryRequest, validMemoryProposal } from '../../../../platform/ai/common/projectMemoryContext.js';
import { getToolRule } from '../../../../platform/ai/common/toolPermissions.js';
import { chatModelPlan } from '../../../../platform/ai/common/modelPlan.js';
import type { ProjectModelFallback } from '../../../../platform/ai/common/projectModel.js';
import { resolveChatTurnModel } from '../../../../platform/ai/common/chatTurnModel.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { resolveStudioAttachments } from './studioAttachments.js';
import { matchesRetryPdfEntries, sameRetryVersion } from './studioRetryDraft.js';
import { discoverStudioSkills } from '../../chat/browser/attachments/studioSkills.js';
import type { AgentSkill } from '../../../../platform/ai/common/agentSkills.js';
import { resolveSessionSelections, watchSessionExcerpt } from '../../chat/common/attachments/studioSessionExcerpt.js';
import type { IChatRequestSessionReferenceVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import type { SessionReadInput } from '../../../../platform/ai/common/sessionReading.js';
import { SessionBatchError } from '../../../../platform/ai/common/sessionBatch.js';
import { createStudioExternalTools } from './studioExternalTools.js';
import { prepareStudioMcp } from './studioMcp.js';
import { ILanguageModelToolsService } from '../../chat/common/tools/languageModelToolsService.js';
import { ILanguageModelsService } from '../../chat/common/languageModels.js';
import { ILanguageModelsConfigurationService } from '../../chat/common/languageModelsConfiguration.js';
import { IMcpService } from '../../mcp/common/mcpTypes.js';
import './studioCapabilities.js';
import './studioRetry.js';

const AI_STUDIO_AGENT_ID = 'ai-studio.chat';
const notSentCode = 'studio.notSent';

const modelFallback: Record<ProjectModelFallback, string> = {
	unavailable: '未找到已保存的项目模型', ambiguous: '存在多个同名项目模型', connection: '项目模型不在当前连接上',
	policy: '模型由管理策略指定', vision: '项目模型未声明支持图片',
};

export class AIStudioChatAgentContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'vs.contrib.aiStudioChatAgent';
	private readonly teamToolAccess = new StudioTeamToolAccess();

	constructor(
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IChatAgentService private readonly chatAgentService: IChatAgentService,
		@IChatService private readonly chatService: IChatService,
		@IDiffStore private readonly diffStore: IDiffStore,
		@IChatTodoListService private readonly todos: IChatTodoListService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IFileService private readonly fileService: IFileService,
		@IModelService private readonly modelService: IModelService,
		@IWorkingCopyService private readonly workingCopies: IWorkingCopyService,
		@ILanguageModelToolsService private readonly languageModelTools: ILanguageModelToolsService,
		@ILanguageModelsService private readonly languageModels: ILanguageModelsService,
		@IMcpService private readonly mcpService: IMcpService,
	) {
		super();
		this._register(this.instantiationService.createInstance(StudioSessionBridge));
		this._register(registerStudioDelegationCommands());
		this._registerAgent();
	}

	private _registerAgent(): void {
		const data: IChatAgentData = {
			id: AI_STUDIO_AGENT_ID, name: 'AI Studio', fullName: 'AI Studio',
			description: localize('studio.agent', '帮助你完成任务的智能助手'),
			isDefault: true, isCore: true,
			extensionId: new ExtensionIdentifier('ai-studio'), extensionVersion: '1.0.0',
			extensionPublisherId: 'ai-studio', extensionDisplayName: 'AI Studio', publisherDisplayName: 'AI Studio',
			metadata: { themeIcon: ThemeIcon.fromId('sparkle'), sampleRequest: localize('studio.sample', '帮我整理这个项目的资料'), isSticky: false },
			slashCommands: [], locations: [ChatAgentLocation.Chat, ChatAgentLocation.EditorInline, ChatAgentLocation.Terminal],
			modes: [ChatModeKind.Agent, ChatModeKind.Ask, ChatModeKind.Edit],
			disambiguation: [{ category: 'ai_studio', description: 'AI Studio coding assistant', examples: ['write a function', 'fix this bug', 'explain this code'] }],
		};
		const impl: IChatAgentImplementation = {
			invoke: (request, progress, history, token) => this._invoke(request, progress, history, token),
			setRequestTools: (requestId, tools) => this.teamToolAccess.setRequestTools(requestId, tools),
		};
		this._register(this.chatAgentService.registerAgent(AI_STUDIO_AGENT_ID, data));
		this._register(this.chatAgentService.registerAgentImplementation(AI_STUDIO_AGENT_ID, impl));
	}

	private async _invoke(
		request: IChatAgentRequest,
		progress: (parts: IChatProgress[]) => void,
		history: IChatAgentHistoryEntry[],
		token: CancellationToken,
	): Promise<IChatAgentResult> {
		const agent = this.instantiationService.invokeFunction(a => a.get(IAIAgentService));
		if (token.isCancellationRequested) { return {}; }
		const busy = (): IChatAgentResult => ({ metadata: { studioSlash: request.studioSlash }, errorDetails: { code: notSentCode, isExpectedError: true,
			message: agent.isRunning
				? localize('studio.busy', '智能体正在另一个会话中执行任务。请等待完成，或先停止该任务。')
				: localize('studio.workspaceBusy', '当前窗口正在比较或恢复文件。请等操作完成后再发送。') } });
		if (agent.isBusy) { return busy(); }
		const taskRevision = agent.taskRevision;

		const retry = request.studioRetry;
		const pdfReplay = request.studioPdfReplay;
		const delegationRetry = request.studioDelegationRetry;
		const retryTarget = delegationRetry && agent.delegationRetryTarget(request.sessionResource.toString(), delegationRetry);
		const retrySources = retryTarget?.sourceRequests ?? (delegationRetry ? [delegationRetry.sourceRequestId] : []);
		const sourceAvailable = () => {
			if (!delegationRetry) { return true; }
			if (this.chatService.isLocalSessionDeleted?.(request.sessionResource)) { return false; }
			const requests = this.chatService.getSession(request.sessionResource)?.getRequests() ?? [];
			return retrySources.every(id => requests.some(item =>
				item.id === id && item.response?.isComplete && !item.response.isCanceled && item.response.agent?.id === AI_STUDIO_AGENT_ID
				&& !this.chatService.hasDeletedNestedSource?.(request.sessionResource, id)
				&& !item.variableData.variables.some(entry => entry.kind === 'sessionReference' && this.chatService.isLocalSessionDeleted?.(entry.value))
				&& !item.shouldBeRemovedOnSend && !item.shouldBeBlocked.get() && !item.response.shouldBeBlocked.get()));
		};
		let retryProject: number | undefined;
		const originalAvailable = () => {
			if (!retry) { return true; }
			const requests = this.chatService.getSession(request.sessionResource)?.getRequests() ?? [];
			const index = requests.findIndex(item => item.id === retry.sourceRequestId);
			const source = requests[index];
			if (index < 0 || index >= requests.findIndex(item => item.id === request.requestId) || !source.response?.isComplete
				|| source.response.agent?.id !== AI_STUDIO_AGENT_ID || source.shouldBeRemovedOnSend) { return false; }
			const record = readInputRecord(source.response.result?.metadata?.studioInput, request.sessionResource.toString(), source.id);
			retryProject = record?.project?.root;
			return record?.readOnlyEligible === true && !record.cancelled && !record.limited;
		};
		const invalidRetry: IChatAgentResult = { errorDetails: { code: notSentCode, isExpectedError: true,
			message: localize('studio.retry.changed', '原消息或资料已变化。请回到原提问重新核对，本次没有发送给模型。') } };
		if (!originalAvailable() || delegationRetry && (!retryTarget || retry || !sourceAvailable())
			|| pdfReplay && (retry || delegationRetry || !matchesRetryPdfEntries(request.variables.variables, pdfReplay))
			|| retry && !matchesRetryPdfEntries(request.variables.variables, retry.expected)) { return invalidRetry; }
		const recorder = new InputRecorder(request.sessionResource.toString(), request.requestId, documents => {
			if (!token.isCancellationRequested) { progress([{ kind: 'usedContext', documents }]); }
		});
		recorder.source({ kind: 'instruction', treatment: 'included' });
		if (retry) { recorder.data.retryOf = hash(retry.sourceRequestId); }
		const metadata: { studioRuleChange?: true; studioInput: typeof recorder.data; studioRun?: RunSummary; studioShareHistory?: StudioShareHistory; studioSlash?: StudioSlashSelection } = {
			studioInput: recorder.data, studioSlash: request.studioSlash,
		};
		const notSent = (message: string, restoreInput = !retry && !delegationRetry && !pdfReplay): IChatAgentResult => ({
			metadata, errorDetails: { code: notSentCode, isExpectedError: true, restoreInput, message },
		});
		const { models, extensions, configuration } = this.instantiationService.invokeFunction(a => ({
			models: a.get(IAIModelService), extensions: a.get(IStudioLLMProviderService), configuration: a.get(IConfigurationService),
		}));
		const connection = models.connection;
		// Opt in only from the actual foreground draft. Project templates,
		// attachments, generated retries and previous messages cannot opt in.
		let bindTeam: ((lifetime: DisposableStore) => ModelTeam) | undefined;
		let teamPipeline: string | undefined;
		let teamCoordination: string | undefined;
		const modeGrant = submissionMode(request.studioTeamSubmission);
		const answerToRule = submissionRuleAnswer(request.studioTeamSubmission);
		const rule = answerToRule?.request ?? ruleIntent(request.message);
		const ruleSource = rule && this.instantiationService.invokeFunction(captureRuleSource, request.sessionResource, request.userSelectedModelId);
		if (rule) {
			if (!consumeTeamSubmission(request.studioTeamSubmission, request.sessionResource.toString(), request.message)
				|| request.location !== ChatAgentLocation.Chat || request.isSystemInitiated || request.command || request.studioSlash
				|| request.subAgentInvocationId || request.parentRequestId || request.subAgentName
				|| request.attempt || retry || delegationRetry || pdfReplay || request.studioReplayProvider) {
				return notSent('请在本地对话中亲自发送规则变更，不能排队、转发或重试。', false);
			}
			metadata.studioRuleChange = true;
			if (!ruleSource) { return notSent('请在受信任的原会话中核对当前模型后重新发送。', false); }
			if (answerToRule && !answerToRule.current(this.chatService.getSession(request.sessionResource), request.requestId)) {
				return notSent('前一条规则请求已经变化，请重新写明规则和范围。', false);
			}
			if (request.variables.variables.some(entry => entry.kind !== 'implicit' && !(entry.kind === 'promptFile' && entry.automaticallyAdded))) {
				return notSent('请移除附件、引用和技能，直接写明要更改的规则。');
			}
			if (hasKey(rule, { clarification: true })) {
				if (rule.pendingRule && !rememberRuleQuestion(this.chatService.getSession(request.sessionResource), request.requestId, request.message, ruleSource.current)) {
					return notSent('请单独发送一条包含范围的规则，例如“增加项目规则：用 pnpm 运行测试”。');
				}
				progress([{ kind: 'markdownContent', content: new MarkdownString().appendText(rule.clarification) }]);
				return { metadata };
			}
		} else if (delegationRetry && retryTarget?.member) {
			if (!consumeTeamRetry(request.studioTeamSubmission, request.sessionResource.toString(), delegationRetry.sourceRequestId, delegationRetry.id)
				|| request.location !== ChatAgentLocation.Chat || request.subAgentInvocationId || request.parentRequestId || request.subAgentName
				|| request.attempt || request.command || request.studioSlash || request.studioReplayProvider) { return invalidRetry; }
			try {
				bindTeam = this.instantiationService.invokeFunction(createStudioModelTeam).prepare(
					retryTarget.member.role, retryTarget.assignment && [retryTarget.assignment]);
			} catch (error) {
				return notSent(error instanceof ExpectedError ? error.message : '原任务的模型连接已变化，请核对后重新分配。');
			}
		} else if (modeGrant || teamRequest(request.message) !== undefined || isTeamAssignment(request.message)) {
			const submitted = consumeTeamSubmission(request.studioTeamSubmission, request.sessionResource.toString(), request.message)
				&& request.location === ChatAgentLocation.Chat && !request.isSystemInitiated && !request.command && !request.studioSlash
				&& !request.subAgentInvocationId && !request.parentRequestId && !request.subAgentName
				&& !request.attempt && !retry && !delegationRetry && !pdfReplay && !request.studioReplayProvider;
			const team = this.instantiationService.invokeFunction(createStudioModelTeam);
			try {
				if (modeGrant) {
					if (!submitted) { return notSent('团队模式或草稿已变化，请核对后手动发送。'); }
					const roles = team.planRoles(request.message, modeGrant);
					if (roles) {
						progress([{ kind: 'markdownContent', content: new MarkdownString().appendText(roles) }]);
						return { metadata };
					}
				}
				const plan = await team.fromChat(request.message, submitted, async (choices, name) => {
					if (token.isCancellationRequested) { return; }
					const items = choices.map(model => ({
						label: escapeIcons(model.name), description: escapeIcons(model.modelId), detail: model.origin, model,
					}));
					if (name) {
						const selected = await this.quickInputService.pick(items, {
							title: '为“' + name + '”选择本轮模型', placeHolder: '多个连接匹配，请核对服务地址', matchOnDetail: true,
						}, token);
						return selected && [selected.model];
					}
					const selected = await this.quickInputService.pick(items, {
						canPickMany: true, title: '一起完成任务', placeHolder: '仅本轮使用所选模型，最多 8 个。任务和项目上下文可能发往对应服务。',
						matchOnDescription: true, matchOnDetail: true,
					}, token);
					return selected?.map(item => item.model);
				}, modeGrant);
				if (token.isCancellationRequested) { return {}; }
				bindTeam = plan?.bind;
				teamPipeline = plan?.pipeline;
				teamCoordination = plan?.coordination;
			} catch (error) {
				if (token.isCancellationRequested) { return {}; }
				return notSent(error instanceof ExpectedError ? error.message : '无法加载当前工作区的模型。');
			}
		}
		const extensionKey = models.currentProviderId === 'extension' ? getUserAIConfiguration(configuration, 'ai.apiBase', '') : undefined;
		const unavailable = '扩展模型不可用。请启用原扩展并重新加载，或新建会话使用其他模型。';
		if (extensionKey !== undefined && (!extensions.get(extensionKey) || models.connectionState === 'unavailable')) {
			return notSent(unavailable);
		}
		const current = extensionKey ?? 'builtin';
		const originalId = retry?.sourceRequestId ?? delegationRetry?.sourceRequestId;
		if (originalId) {
			// A retried member has only delegate attempts. The first request in
			// its provenance chain is the one that actually used the coordinator.
			const source = this.chatService.getSession(request.sessionResource)?.getRequests()
				.find(item => retryTarget?.sourceRequests?.includes(item.id) ?? item.id === originalId);
			if (!source || studioReplayProvider(source, configuration) !== current) { return invalidRetry; }
		}
		if (request.studioReplayProvider && request.studioReplayProvider !== current) { return invalidRetry; }
		// Check the exact turns that can be sent. A branch has new request IDs,
		// and a native retry may already have removed the original response.
		const sessionId = request.sessionResource.toString();
		const prior = rule ? [] : history.filter(entry => entry.request.sessionResource.toString() === sessionId && entry.request.requestId !== request.requestId
			&& includedInHistory(entry.result, entry.request.message));
		let origin: string | undefined;
		for (let i = prior.length - 1; i >= 0 && !origin; i--) {
			origin = studioHistoryProvider(prior[i].result.metadata, sessionId, prior[i].request.requestId);
		}
		if (prior.length && origin !== current && (origin || extensionKey)) {
			if (origin && origin !== 'builtin' && !extensions.get(origin)) { return notSent(unavailable); }
			const notice = '此会话的模型来源已变化。请重新选择原模型，或新建会话。';
			if (request.isSystemInitiated || retry || delegationRetry || request.studioReplayProvider) { return notSent(notice); }
			const decision = await this.instantiationService.invokeFunction(a => a.get(IDialogService)).confirm({
				type: 'question', custom: true, message: '将此会话的历史发送给新的模型提供方？',
				detail: '原提供方　' + (origin === 'builtin' ? '内置服务' : origin ?? '来源未知') + '\n当前提供方　' + (extensionKey ?? models.currentProviderId)
					+ '\n继续后，新提供方将接收本轮消息和相关历史。', primaryButton: '切换并发送', cancelButton: '取消', token,
			});
			if (!decision.confirmed || token.isCancellationRequested || models.connection !== connection) { return notSent(notice); }
		}
		const explicit: InputSource[] = [];
		const cancelled = () => {
			recorder.cancel();
			const disk = new Set<string>();
			const editor = new Set<string>();
			const deleted = new Set<string>();
			for (const group of this.diffStore.groups) {
				if (group.sessionId !== request.sessionResource.toString() || group.chatMessageId !== request.requestId) { continue; }
				for (const hunk of group.hunks) {
					if (hunk.status === 'rejected') { continue; }
					if (hunk.kind === 'delete') { deleted.add(hunk.filePath); disk.delete(hunk.filePath); }
					else { (hunk.editorModel ? editor : disk).add(hunk.filePath); }
				}
			}
			recorder.data.stopped = { diskFiles: disk.size, editorFiles: editor.size, deletedFiles: deleted.size };
			return { metadata };
		};
		let initial: Awaited<ReturnType<typeof captureInitialGitInputs>> | undefined;
		const { id: initialWorkspaceId, folders: initialFolders } = this.workspace.getWorkspace();
		const initialRoot = initialFolders.length === 1 ? initialFolders[0].uri : undefined;
		if (!rule && !delegationRetry && !request.isSystemInitiated && !request.attempt && !request.command) {
			// Replays and extension submissions cannot verify a new automatic editor source.
			const editor = retry || pdfReplay || request.studioReplayProvider || extensionKey ? undefined
				: () => this.instantiationService.invokeFunction(a => a.get(IEditorService));
			initial = await captureInitialGitInputs(initialRoot, request.variables.variables, editor,
				queries => this.instantiationService.invokeFunction(captureTurnBaseline, token, queries));
			recorder.data.baseline = initial.baseline;
			if (token.isCancellationRequested) { return cancelled(); }
		}
		const inline = recorder.data.baseline?.ok ? new InlineInputCapture(sessionId, request.requestId) : undefined;
		const references: { entry: IChatRequestSessionReferenceVariableEntry; variable: number }[] = [];
		const projectAttachments: URI[] = [];
		const manualSkills = new Set<string>();
		const sessionSource = { current: request.sessionResource, chat: this.chatService, plainText: renderAsPlaintext };
		const attachments = await resolveStudioAttachments(request.variables.variables, this.fileService, token, {
			getModel: uri => this.modelService.getModel(uri), isDirty: uri => this.workingCopies.isDirty(uri)
		}, sessionSource, (source, uri, text, content, pdfDigest) => {
			if (inline && content) { inline.add(source, content); }
			const root = uri && this.workspace.getWorkspaceFolder(uri);
			if (uri && (root || source.pdf)) { source.resource = hash(uri.toString()); }
			if (root && uri) {
				if (source.treatment !== 'omitted' && (source.kind === 'selection' || source.kind === 'file' || source.kind === 'image')) {
					projectAttachments.push(uri);
				}
				source.root = hash(root.uri.toString());
				if (text !== undefined) { initial?.verifier?.add(source, uri, text); }
				if (pdfDigest) { initial?.verifier?.addPdf(source, uri, pdfDigest); }
			}
			explicit.push(source);
			recorder.source(source);
		}, retry ? undefined : (entry, variable) => references.push({ entry, variable }), uri => {
			manualSkills.add(uri.toString());
			if (this.workspace.getWorkspaceFolder(uri)) { projectAttachments.push(uri); }
		}).catch(error => {
			if (token.isCancellationRequested) { return undefined; }
			throw error;
		});
		if (!attachments || token.isCancellationRequested) { return cancelled(); }
		const versions = await initial?.verifier?.finish((queries, repository) =>
			this.instantiationService.invokeFunction(captureTurnBaseline, token, queries, repository));
		const cursor = initial?.cursor;
		initial = undefined;
		if (token.isCancellationRequested) { return cancelled(); }
		if (pdfReplay && pdfReplay.some(previous => {
			const current = explicit.find(source => source.variable === previous.variable);
			return !current || !sameRetryVersion(previous, current);
		})) {
			return notSent('PDF 版本或所选页已变化。已保留原回复，请重新选择页码后发送。', false);
		}
		const trust = this.instantiationService.invokeFunction(a => a.get(IWorkspaceTrustManagementService));
		const trusted = trust.isWorkspaceTrusted();
		const memories = this.instantiationService.invokeFunction(a => a.get(IProjectMemoryService));
		if (rule && (!trusted || explicit.length || manualSkills.size || references.length)) {
			return notSent('请在受信任的本地对话中单独发送规则变更。');
		}
		const candidate = !rule && trusted && !retry && !delegationRetry && !request.isSystemInitiated && !request.command && !request.attempt
			&& !request.studioSlash && !explicit.length && !manualSkills.size && !request.variables.variables.some(entry => entry.kind === 'sessionReference')
			? memoryRequest(request.message) : undefined;
		let project;
		try {
			project = await resolveTurnProject({
				workspace: this.workspace, files: this.fileService, trusted, token, requireSingleRoot: !!bindTeam || rule?.scope === 'project',
				hasProjectMemory: async root => !!candidate || memories.has(root).catch(() => false),
				instruction: rule || delegationRetry || request.isSystemInitiated || request.command ? '' :
					request.studioSlash ? parseSlashInput(request.message)?.args ?? '' : request.message,
				attachments: retryTarget?.root ? [retryTarget.target ?? retryTarget.root] : projectAttachments,
				choose: async (folders, targets) => (await this.quickInputService.pick(folders.map(folder => {
					const target = targets.get(folder);
					const path = target && relativePath(folder.uri, target);
					return { label: escapeIcons(path ? folder.name + '/' + path : folder.name), description: escapeIcons(folder.uri.fsPath), folder };
				}), { title: '选择本轮项目', placeHolder: '使用所选项目的配置、规则、记忆和工具范围', matchOnDescription: true }, token))?.folder,
			});
		} catch (error) {
			if (token.isCancellationRequested) { return cancelled(); }
			if (error instanceof ProjectConfigurationError && error.resource) {
				progress([{ kind: 'command', command: { id: 'vscode.open', title: '打开项目配置', arguments: [error.resource] } }]);
			}
			return notSent(error instanceof ProjectConfigurationError ? error.message : '无法核对项目配置，本轮没有发送。');
		}
		if (token.isCancellationRequested) { return cancelled(); }
		if (!project) { return notSent('已取消项目选择，本轮没有发送。'); }
		if (rule?.scope === 'project' && !project.root) { return notSent('请先打开要更改规则的本地项目。'); }
		let skills: readonly AgentSkill[] = [];
		if (!rule && trusted && !retry && !delegationRetry && !request.isSystemInitiated && !request.attempt && !request.command
			&& !project.config?.disabledTools.includes('Skill')
			&& this.instantiationService.invokeFunction(a => getToolRule(a.get(IConfigurationService), 'Skill')) !== 'deny') {
			try {
				const catalog = await this.instantiationService.invokeFunction(discoverStudioSkills, request.sessionResource, project.root, token);
				skills = catalog.map(skill => manualSkills.has(skill.uri.toString()) && skill.manual ? { ...skill, selected: true } : skill);
			} catch {
				if (token.isCancellationRequested) { return cancelled(); }
				progress([{ kind: 'warning', content: new MarkdownString('未能获取技能清单，本轮不使用技能。') }]);
			}
		}
		if (token.isCancellationRequested) { return cancelled(); }
		if (skills.filter(skill => skill.selected).length !== manualSkills.size) {
			return notSent('所选技能不属于当前项目、已停用或不可手动加载。请移除或重新选择技能。');
		}
		let message = request.message;
		if (request.studioSlash) {
			try {
				const users = this.instantiationService.invokeFunction(a => readSlashCommands(getUserAIConfiguration(a.get(IConfigurationService), 'ai.slashCommands', {})));
				const resolved = resolveSlashCommand(request.message, request.studioSlash, users, project);
				message = resolved.instruction;
				metadata.studioSlash = resolved.selection;
				recorder.source({ kind: 'commands', treatment: 'included', count: 1 });
			} catch (error) {
				return notSent(error instanceof ExpectedError ? error.message : '无法解析命令，请重新选择。');
			}
		}
		const start = recorder.data.baseline;
		const contextRoot = trusted && project.root;
		if (start?.ok) {
			const original = retry || pdfReplay || request.studioReplayProvider ? undefined
				: this.chatService.getSession(request.sessionResource)?.getRequests().find(item => item.id === request.requestId);
			const profile = this.instantiationService.invokeFunction(a => a.get(IUserDataProfileService).currentProfile.id);
			const expansion = request.studioSlash && metadata.studioSlash && contextRoot ? {
				repository: start.repository, root: contextRoot.toString(), selection: metadata.studioSlash, instruction: message,
				profile,
			} : undefined;
			const question = await captureQuestion(original, request.message, expansion).catch(() => undefined);
			const [embedded, files] = await Promise.all([
				question ? inline?.finish() : undefined,
				bindPdfScopes(versions ?? [], explicit, request.variables.variables, question?.version),
			]);
			if (token.isCancellationRequested) { return cancelled(); }
			recorder.expectGitInputs(message + attachments.text + (attachments.sessionExcerpt ?? ''), files,
				contextRoot ? (inputs, slots, checking) => verifyGitContext(contextRoot, start, inputs, slots, (queries, repository) =>
					this.instantiationService.invokeFunction(captureTurnBaseline, checking, queries, repository), cursor) : undefined, question && { ...question, profile }, embedded);
			if (question && contextRoot && extensionKey === undefined && initialRoot?.toString() === contextRoot.toString()) {
				await captureProjectSettings(recorder, project, this.fileService, () => {
					const { id, folders } = this.workspace.getWorkspace();
					return !token.isCancellationRequested && trust.isWorkspaceTrusted() && getToolRule(configuration, 'read_file') !== 'deny'
						&& id === initialWorkspaceId && folders.length === 1 && folders[0].uri.toString() === contextRoot.toString()
						&& !this.workingCopies.dirtyWorkingCopies.some(copy => this.workspace.isInsideWorkspace(copy.resource));
				});
				if (token.isCancellationRequested) { return cancelled(); }
			}
		}
		if (retry) {
			const fields = ['kind', 'treatment', 'identity', 'version', 'model', 'disk', 'line', 'endLine', 'bytes'] as const;
			if (!originalAvailable() || (retryProject !== undefined && (!project.root || hash(project.root.toString()) !== retryProject)) || explicit.length !== retry.expected.length
				|| explicit.some((source, index) => source.treatment === 'omitted' || fields.some(key => source[key] !== retry.expected[index]?.[key])
					|| (source.pdf !== undefined || retry.expected[index]?.pdf !== undefined) && !sameRetryVersion(retry.expected[index], source))) {
				return invalidRetry;
			}
		}
		// A replay retains the historical tool scope and never starts external servers.
		const mcp = rule || retry || delegationRetry ? undefined : await prepareStudioMcp(this.mcpService, configuration, token);
		if (token.isCancellationRequested) { return cancelled(); }
		if (mcp?.warning) { progress([{ kind: 'warning', content: new MarkdownString().appendText(mcp.warning) }]); }
		const missingMcp = '必需的 MCP 连接未就绪，本轮没有发送。请在「技能与连接 → MCP 连接」中核对连接和必需设置。';
		if (mcp && !mcp.ready()) { return notSent(missingMcp); }
		let frozen: Awaited<ReturnType<typeof resolveSessionSelections>> | undefined;
		if (references.length) {
			try {
				frozen = await resolveSessionSelections(sessionSource, references.map(item => item.entry), token);
				if (frozen.roots.length !== references.length) { throw new SessionBatchError('invalidSelection'); }
			} catch (error) {
				if (token.isCancellationRequested) { return cancelled(); }
				return notSent(error instanceof SessionBatchError ? error.message : '读取会话失败，请重新选择来源。', false);
			}
			if (token.isCancellationRequested) { return cancelled(); }
		}
		if (mcp && !mcp.ready()) { return notSent(missingMcp); }
		const artifacts = !rule && trusted && !retry && !delegationRetry
			? this.instantiationService.invokeFunction(a => a.get(IStudioArtifacts)).beginTurn(sessionId, request.requestId) : undefined;
		const externalTools = rule || retry || delegationRetry ? [] : this.instantiationService.invokeFunction(accessor =>
			createStudioExternalTools(request, this.languageModelTools, this.languageModels, {
				artifacts, mcp, configuration: accessor.get(IConfigurationService), workspace: this.workspace, trust: accessor.get(IWorkspaceTrustManagementService),
				onProviderIssue: message => {
					if (!token.isCancellationRequested) {
						progress([{ kind: 'warning', content: new MarkdownString().appendText(message) }]);
					}
				},
			}));
		const externalToolNames = new Set(externalTools.map(tool => tool.definition.name));
		// Another task can start and finish while we read attachments or bind
		// the team. Do not send a mixed snapshot even if the window is idle again.
		const interrupted = () => agent.isBusy ? busy() : agent.taskRevision !== taskRevision
			? notSent('准备发送时有其他任务启动。请重新核对当前项目和输入后再发送。') : undefined;
		const changed = interrupted();
		if (changed) { return changed; }
		for (const warning of attachments.warnings) { progress([{ kind: 'warning', content: new MarkdownString(warning) }]); }
		const instruction = request.message + (attachments.historyText ?? attachments.text);
		const requestInstruction = request.studioSlash || attachments.historyText !== undefined ? message + attachments.text : undefined;
		const subscriptions = new DisposableStore();
		let revoked = false;
		let peerClosed = false;
		// Listeners also exist during preflight and while recording the final
		// session input. Never transfer progress, approval or cancellation across turns.
		const ownsRun = () => {
			const execution = agent.execution;
			return execution?.sessionId === sessionId && execution.requestId === request.requestId;
		};
		const revoke = () => {
			revoked = true;
			if (ownsRun()) { agent.stop(); }
		};
		if (delegationRetry) {
			const model = this.chatService.getSession(request.sessionResource);
			if (model) {
				// removeRequest fires before the original row leaves the model.
				subscriptions.add(model.onDidChange(event => {
					if (event.kind === 'removeRequest' && retrySources.includes(event.requestId)) { revoke(); }
				}));
			}
			subscriptions.add(this.chatService.onDidDisposeSession(() => { if (!sourceAvailable()) { revoke(); } }));
		}
		if (attachments.excerptSource) {
			subscriptions.add(watchSessionExcerpt(this.chatService, attachments.excerptSource, revoke));
		}
		let sessionRead: SessionReadInput | undefined;
		if (frozen) {
			const { resources, rootIndices, roots, snapshots } = frozen;
			const peers = this.chatService.studioPeers;
			if (peers) {
				const unavailable = () => [...resources.values()].some(uri => peers.isUnavailable(uri));
				subscriptions.add(peers.onDidInvalidate(() => {
					if (unavailable()) { peerClosed = true; revoke(); }
				}));
				if (unavailable()) { peerClosed = true; revoke(); }
			}
			const direct = new Set(roots.map(root => root.source));
			const isDeleted = (id: string) => {
				const uri = resources.get(id);
				return !!uri && !!this.chatService.isLocalSessionDeleted?.(uri);
			};
			let lastProgress = '';
			sessionRead = {
				roots, snapshots, isDeleted,
				onDidDelete: listener => this.chatService.onDidDisposeSession(event => {
					for (const [id, uri] of resources) {
						if (event.sessionResources.some(item => item.toString() === uri.toString()) && isDeleted(id)) { listener(id); }
					}
				}),
				onProgress: receipt => {
					recorder.data.sessionRead = receipt;
					// Only mark nested sessions actually covered by this read. The local
					// hint never supplies content, replaces the read receipt or grants access.
					if (receipt.status !== 'running' && receipt.ranges.length) {
						const selected = new Set(receipt.ranges.map(([ordinal]) => snapshots[ordinal - 1]?.source));
						const nested = [...selected].flatMap(id => {
							const resource = id && !direct.has(id) ? resources.get(id) : undefined;
							return resource ? [resource] : [];
						});
						this.chatService.rememberNestedSources?.(request.sessionResource, request.requestId, nested);
					}
					if (token.isCancellationRequested) { return; }
					const label = [receipt.total > 1 && `会话资料已读 ${receipt.completed}/${receipt.total} 批`, receipt.deleted && '来源已删除', receipt.missing && '部分来源不可用'].filter(Boolean).join(' · ');
					if (!label || lastProgress === label) { return; }
					lastProgress = label;
					progress([{ kind: 'progressMessage', content: new MarkdownString(label) }]);
				},
				onReady: (sources, summarized, unavailable) => {
					for (const [index, root] of roots.entries()) {
						if (unavailable.has(root.source) || !sources.has(root.source)) { continue; }
						const variable = references[rootIndices[index]].variable;
						const source = recorder.data.sources.find(s => s.variable === variable && s.kind === 'excerpt');
						if (!source) { continue; }
						source.treatment = summarized ? 'summary' : 'included';
						if (!root.whole) {
							const message = snapshots.find(s => s.source === root.source)?.messages.find(m => m.requestId === root.requestId && m.role === root.role);
							if (message) { source.bytes = new TextEncoder().encode(message.text.slice(root.start, root.end)).length; }
						}
					}
					for (const id of sources) {
						const uri = resources.get(id);
						if (uri) { subscriptions.add(watchSessionExcerpt(this.chatService, uri, revoke)); }
					}
				},
			};
		}
		const deletedSource = () => ({ ...cancelled(), errorDetails: {
			isExpectedError: true, message: rule ? '会话、模型、项目或权限已经变化，本次规则操作已停止。请重新核对后再发送。'
				: delegationRetry ? localize('studio.retry.removedSource', '原任务或依赖的消息已删除，本轮已停止。')
				: peerClosed ? localize('studio.excerpt.unavailableWorkspace', '来源工作区不可用，已停止本轮。请重新打开来源项目或移除引用。')
				: localize('studio.excerpt.revoked', '来源已删除，已停止本轮。请移除片段或重新选择。'),
		} });
		if (revoked) { subscriptions.dispose(); return deletedSource(); }
		const tools = subscriptions.add(new StudioToolProgress(request.requestId, progress, id =>
			agent.delegations.findLast(row => row.sessionId === sessionId && row.requestId === request.requestId && row.toolCallId === id)));
		subscriptions.add(agent.onDidProgressTool(event => { if (ownsRun()) { tools.update(event); } }));
		const answer = subscriptions.add(new StudioAnswerStream(token, progress));
		let firstThought = true;
		let failure: AgentStep | undefined;
		let startedWork = false;
		subscriptions.add(agent.onDidAddStep((step: AgentStep) => {
			if (!ownsRun()) { return; }
			switch (step.type) {
				case 'thought': {
					// The activity log keeps the complete step. Only append it here
					// if it did not already arrive as streamed text.
					if (answer.finish()) { return; }
					const echo = firstThought && step.content === instruction;
					firstThought = false;
					if (!echo) {
						if (!step.isRetry) { startedWork = true; }
						progress([{ kind: 'markdownContent', content: new MarkdownString(step.content) }]);
					}
					break;
				}
				// The native tool service already renders MCP progress and approval
				// cards in this request. Do not create a second generic tool card.
				case 'tool_use':
					startedWork = true;
					if (!externalToolNames.has(step.toolName ?? '')) { tools.start(step); }
					break;
				case 'tool_result': if (!externalToolNames.has(step.toolName ?? '')) { tools.finish(step); } break;
				case 'error': answer.finish(); failure = step; break;
			}
		}));
		subscriptions.add(token.onCancellationRequested(() => {
			recorder.cancel();
			if (ownsRun()) { agent.stop(); }
		}));
		subscriptions.add(agent.onDidChangeTasks(tasks => {
			if (!ownsRun()) { return; }
			this.todos.setTodos(request.sessionResource, tasks.flatMap((task, index) => task.status === 'deleted' ? [] : [{
				id: index + 1,
				title: task.subject,
				status: task.status === 'completed' ? 'completed' : task.status === 'in_progress' ? 'in-progress' : 'not-started',
			}]));
		}));
		const withDecision = async (decide: (decisionToken: CancellationToken) => Promise<void>) => {
			const execution = agent.execution;
			if (execution?.state !== 'running' || !ownsRun()) { return; }
			const source = new CancellationTokenSource(token);
			const listener = agent.onDidChangeExecution(() => {
				if (agent.execution?.id !== execution.id || agent.execution.state !== 'running') { source.cancel(); }
			});
			try { await decide(source.token); }
			finally { listener.dispose(); source.dispose(); }
		};
		subscriptions.add(agent.onDidRequestCommandApproval(command => withDecision(async decisionToken => {
			const allowed = await tools.approve(command, decisionToken);
			agent.respondToCommandApproval(command.requestId, allowed && !decisionToken.isCancellationRequested);
		})));
		subscriptions.add(agent.onDidRequestDeleteApproval(deletion => withDecision(async decisionToken => {
			const current = () => {
				const run = agent.execution;
				return !decisionToken.isCancellationRequested && !subscriptions.isDisposed && run?.state === 'running' && !run.readOnly
					&& run.id === deletion.executionId && run.requestId === request.requestId && run.sessionId === request.sessionResource.toString()
					&& (deletion.sessionId === undefined || run.sessionId === deletion.sessionId);
			};
			let approved = false;
			try {
				if (current()) {
					approved = await this.instantiationService.invokeFunction(confirmStudioDelete, deletion, request.sessionResource, request.requestId, decisionToken);
				}
			} finally {
				agent.respondToDeleteApproval(deletion.requestId, approved && current());
			}
		})));
		subscriptions.add(agent.onDidEnterPlanMode(({ content, requestId }) => withDecision(async decisionToken => {
			progress([{ kind: 'markdownContent', content: new MarkdownString('## ' + localize('studio.plan', '实施计划') + '\n\n' + content) }]);
			const choice = await this.quickInputService.pick([
				{ label: localize('studio.planAccept', '批准计划并开始执行'), approved: true },
				{ label: localize('studio.planReject', '拒绝计划'), approved: false },
			], { title: localize('studio.planTitle', '审查实施计划') }, decisionToken);
			if (!subscriptions.isDisposed && !decisionToken.isCancellationRequested) { agent.approvePlan(choice?.approved === true, requestId); }
		})));
		subscriptions.add(agent.onDidAskQuestion(question => withDecision(async decisionToken => {
			const answer = await this.ask(question, decisionToken);
			if (!subscriptions.isDisposed && !decisionToken.isCancellationRequested) { agent.answerQuestion(answer, question.requestId); }
		})));

		try {
			if (delegationRetry && (!sourceAvailable() || !agent.delegationRetryTarget(sessionId, delegationRetry))) { return invalidRetry; }
			// Native chat keeps preflight errors in the transcript. A cancelled
			// choice or rejected draft must never become a later user instruction.
			const turns = prior.map(entry => ({
				requestId: entry.request.requestId,
				hasSessionExcerpt: entry.request.variables.variables.some(variable => variable.kind === 'sessionReference' && !!(variable.excerpt || variable.whole)),
				userMessage: entry.request.message,
				assistantMessage: historyAnswer(entry.response),
			}));
			if (trust.isWorkspaceTrusted() !== trusted || project.root && !this.workspace.getWorkspace().folders.some(folder => folder.uri.toString() === project.root?.toString())) {
				return notSent('工作区或信任状态已变化，请重新发送。');
			}
			const turnModel = this.instantiationService.invokeFunction(accessor => resolveChatTurnModel(
				configuration, accessor.get(ILanguageModelsConfigurationService).getLanguageModelsProviderGroups(),
				project.config?.preferredModelId, !!attachments.images?.length, (bindTeam || rule) && {
					identifier: request.userSelectedModelId,
					metadata: request.userSelectedModelId ? this.languageModels.lookupLanguageModel(request.userSelectedModelId) : undefined,
				}));
			if (!turnModel) { return notSent('无法确认当前对话使用的模型。请在输入框重新选择模型，待连接就绪后再发送。'); }
			const { selection, preferredModelId } = turnModel;
			const { modelId, modelWindow, projectModel, reason } = selection;
			if (rule && models.supportsTools?.(projectModel) === false) { return notSent('当前模型不支持规则提案，请在输入框切换到支持工具调用的模型。'); }
			let team: ModelTeam | undefined;
			if (bindTeam) {
				if (!trusted || !project.root || project.config?.disabledTools.includes('Agent') || getToolRule(configuration, 'Agent') === 'deny'
					|| models.supportsTools?.(projectModel) === false) {
					return notSent('请确认当前项目受信任、对话模型支持工具调用，并允许 Agent 委派。');
				}
				const routes = this.teamToolAccess.authorize(request, subscriptions);
				if (!routes) { return notSent('本轮未获得委派权限。请在聊天工具中启用子智能体（runSubagent）后重新发送。'); }
				try { team = bindTeam(routes); }
				catch { return notSent('模型团队或工作区已变化，请核对后重新发送。'); }
				if (delegationRetry && !agent.delegationRetryTarget(sessionId, delegationRetry, team)) {
					return notSent('原任务的模型或项目已变化，请核对后重新分配。');
				}
			}
			if (start?.ok && trusted && contextRoot && !project.restrictRoot && extensionKey === undefined) {
				const ordinary = !team && !retry && !delegationRetry && !request.isSystemInitiated && !request.attempt && !request.command;
				recorder.expectModel(chatModelPlan(configuration, selection, preferredModelId), ordinary ? configuration : undefined);
				if (team) {
					await recorder.expectTeam(team, configuration);
					if (token.isCancellationRequested) { return cancelled(); }
				}
			}
			if (project.root && (project.config || project.restrictRoot)) {
				recorder.data.project = {
					root: hash(project.root.toString()), version: project.config?.version ?? 0, model: hash(modelId),
					source: reason ? 'fallback' : preferredModelId ? 'project' : 'user',
					disabled: project.config?.disabledTools.length ?? 0,
				};
			}
			if (reason) { progress([{ kind: 'warning', content: new MarkdownString().appendText(modelFallback[reason] + '，本轮沿用当前模型。') }]); }
			// Never use the archive fallback folder or a model-provided root. A
			// multi-root request must also be confined to its selected project.
			const root = trusted && (project.restrictRoot || this.workspace.getWorkspace().folders.length === 1) ? project.root : undefined;
			let memoryRevision: string | undefined;
			const current = () => !token.isCancellationRequested && !subscriptions.isDisposed && trust.isWorkspaceTrusted()
				&& ownsRun()
				&& this.chatService.getSession(request.sessionResource)?.getRequests().some(item => item.id === request.requestId) === true;
			const { storage, profiles } = this.instantiationService.invokeFunction(a => ({ storage: a.get(IStorageService), profiles: a.get(IUserDataProfileService) }));
			const profile = profiles.currentProfile.id;
			const session = trusted && !request.isSystemInitiated && !this.chatService.isLocalSessionDeleted?.(request.sessionResource)
				? sessionRuleSnapshot(storage, this.workspace.getWorkspace(), profile, request.sessionResource) : undefined;
			if (rule?.scope === 'session' && !session) { return notSent('无法核对本机会话，请在原会话和配置下重试。'); }
			if (rule && ruleSource) {
				ruleSource.watch(subscriptions, revoke, this.fileService, project, rule.scope !== 'session');
				if (revoked) { return deletedSource(); }
			}
			const ruleChange: RuleChange | undefined = rule && {
				request: rule, clarifiedDraft: answerToRule?.original,
				current: () => !revoked && current() && ruleSource?.current() === true
					&& !this.chatService.isLocalSessionDeleted?.(request.sessionResource)
					&& this.chatService.getSession(request.sessionResource)?.lastRequest?.id === request.requestId
					&& this.workspace.getWorkspace().id === initialWorkspaceId
					&& (!answerToRule || answerToRule.current(this.chatService.getSession(request.sessionResource), request.requestId))
					&& (!project.root || this.workspace.getWorkspace().folders.some(folder => folder.uri.toString() === project.root?.toString()))
					&& (rule.scope !== 'session' || session?.current() === true),
				open: async (signal, check) => {
					if (rule.scope === 'session' && session) { return session; }
					const homePath = env.HOME || env.USERPROFILE;
					const home = homePath ? URI.file(homePath) : undefined;
					const target = rule.scope === 'global' ? home && { home } : root && { home, project: root };
					if (!target) { throw new ExpectedError('无法核对规则归属，未写入。'); }
					const edits = this.instantiationService.invokeFunction(a => a.get(IStudioFileEdits));
					return openRuleFile(this.fileService, edits, target, signal, check);
				},
				confirm: async (review, signal) => {
					let approved = false;
					await withDecision(async decisionToken => {
						if (signal.aborted) { return; }
						approved = await this.instantiationService.invokeFunction(confirmStudioRule, review, request.sessionResource, request.requestId, decisionToken);
					});
					if (approved && !signal.aborted && !await ruleSource?.projectCurrent(this.fileService, project, token)) {
						throw new ExpectedError('项目配置已变化，请核对后重新发送规则变更。');
					}
					return approved && !signal.aborted;
				},
			};
			const propose = root && candidate ? async (text: string) => {
				if (!memoryRevision || !current() || !validMemoryProposal(candidate, text)) { return false; }
				const revision = memoryRevision;
				let saved = false;
				await withDecision(async decisionToken => {
					const { dialogs, configuration } = this.instantiationService.invokeFunction(a =>
						({ dialogs: a.get(IDialogService), configuration: a.get(IConfigurationService) }));
					const permitted = () => current() && !decisionToken.isCancellationRequested && !agent.execution?.readOnly
						&& getToolRule(configuration, 'ProposeProjectMemory') !== 'deny';
					const choice = await dialogs.prompt({
						type: 'question', custom: { disableCommandD: true }, token: decisionToken, message: '保存这条项目记忆？',
						detail: text + '\n\n' + root.fsPath + '\n以后在此项目提问时，这条约定可能随请求发送给模型。可在设置中修改或删除。',
						buttons: [{ label: '不保存', run: () => false }, { label: '保存到项目', run: () => true }],
					});
					if (!choice.result || !permitted()) { return; }
					await memories.save(root, revision, { text, sessionId }, permitted);
					saved = true;
				});
				return saved;
			} : undefined;
			if (revoked) { return deletedSource(); }
			if (token.isCancellationRequested) { return cancelled(); }
			const interruption = interrupted();
			if (interruption) { return interruption; }
			if (models.connection !== connection) { return notSent('当前模型或连接已更改，请确认后重新发送。'); }
			await agent.run(instruction, {
				userMemoryTrust: trust,
				ruleChange, sessionRules: session?.value,
				skills,
				artifacts, backgroundTasks: this.instantiationService.invokeFunction(a => a.get(IStudioBackgroundTasks)),
				projectMemory: root ? {
					propose,
					read: async () => {
						try {
							const snapshot = await memories.read(root);
							if (!current()) { return undefined; }
							memoryRevision = snapshot.revision;
							return snapshot;
						} catch {
							if (current()) {
								progress([{ kind: 'warning', content: new MarkdownString('项目记忆不可用，本轮未加入。可在设置中检查。') }]);
							}
							return undefined;
						}
					},
				} : undefined,
				modelWindow, projectModel, team, teamPipeline, teamCoordination,
				project: retryTarget && !retryTarget.target ? { ...project, target: undefined } : project, sessionRead, delegationRetry,
				readOnly: !!retry, systemInitiated: !!delegationRetry || request.isSystemInitiated || !!request.attempt || !!request.command,
				onBeginAnswer: answer.onBeginAnswer, onTextDelta: answer.onTextDelta, onToolPreamble: answer.onToolPreamble,
				inputRecorder: recorder, history: turns, sessionId, requestId: request.requestId,
				sourceUserMessage: request.message, requestInstruction, sessionExcerpt: attachments.sessionExcerpt, images: attachments.images, externalTools,
			});
			if (revoked) { return deletedSource(); }
			metadata.studioRun = summarizeRun(agent.lastResult, sessionId, request.requestId);
			if (metadata.studioRun && agent.lastResult) {
				metadata.studioShareHistory = summarizeShareHistory(agent.lastResult, metadata.studioRun.binding, agent.lastChecks?.rows(agent.lastResult, this.diffStore.groups) ?? []);
			}
			if (token.isCancellationRequested) { return cancelled(); }
			recorder.data.readOnlyEligible = !rule && !team && !recorder.data.limited && !failure && agent.status === 'stopped'
				&& agent.steps.every(step => step.type !== 'tool_use' || allowedInReadOnly(step.toolName ?? '', { external: externalToolNames.has(step.toolName ?? '') }));
			const summary = studioTurnChanges(this.diffStore, sessionId, request.requestId);
			if (summary.resources.length) { progress([{ kind: 'multiDiffData', collapsed: false, multiDiffData: summary }]); }
			if (failure?.code === 'studio.modelConnection') {
				progress([{ kind: 'command', command: { id: 'chat.modelConfiguration.open', title: localize('studio.checkConnection', "检查连接") } }]);
				return { metadata, errorDetails: { message: failure.content, code: failure.code, isExpectedError: true, restoreInput: !retry && !pdfReplay && !startedWork && !answer.hasText } };
			}
			return failure ? { metadata, errorDetails: { message: failure.content } } : { metadata };
		} catch (err) {
			if (revoked) { return deletedSource(); }
			return token.isCancellationRequested ? cancelled() : { metadata, errorDetails: { message: err instanceof Error ? err.message : String(err) } };
		} finally {
			const read = recorder.data.sessionRead;
			if (read?.status === 'running') { read.status = token.isCancellationRequested || revoked ? 'cancelled' : 'failed'; }
			// Direct reads finish after the main response. Summaries finish earlier.
			// Bind both to the final successful request using only the frozen selection.
			if (frozen && read && !revoked && !token.isCancellationRequested && canRecordSessionVersion(recorder.data)) {
				const { roots, snapshots } = frozen;
				const resources = new Map([...frozen.resources].map(([id, uri]) => [id, uri.toString()]));
				const version = await sessionInputVersion(sessionId, request.requestId, { roots, snapshots, resources }, read).catch(() => undefined);
				if (version && !revoked && !token.isCancellationRequested && recorder.data.sessionRead === read && canRecordSessionVersion(recorder.data)) {
					recorder.data.sessionVersion = version;
				}
			}
			subscriptions.dispose();
		}
	}

	private async ask(question: AskUserQuestionInput, token: CancellationToken): Promise<string> {
		if (question.toolConfirmation) {
			const dialogs = this.instantiationService.invokeFunction(a => a.get(IDialogService));
			const result = await dialogs.prompt({
				type: 'question', custom: { disableCommandD: true }, token,
				...studioToolConfirmation(question.toolConfirmation),
				buttons: [
					{ label: localize('studio.denyCall', '拒绝'), run: () => '' },
					{ label: localize('studio.approveCall', '仅允许一次'), run: () => 'allow-once' },
				],
			});
			return result.result ?? '';
		}
		if (question.workspaceTarget) {
			const repository = question.workspaceTarget === 'worktree';
			const files = question.options.map(option => ({
				label: escapeIcons(option.label), path: option.description, tooltip: option.description,
				description: repository ? escapeIcons(option.description) : undefined,
				iconClass: ThemeIcon.asClassName(repository ? Codicon.repo : Codicon.fileCode),
			}));
			const picked = await this.quickInputService.pick(files, { title: question.header, placeHolder: question.question }, token);
			return picked?.path ?? '';
		}
		const picks = question.options.map(option => ({ ...option, custom: false }));
		const options = { title: question.header || question.question, placeHolder: question.question };
		const cancelled = localize('studio.answerCancelled', '用户取消了回答');
		if (question.multiSelect) {
			const answers = await this.quickInputService.pick(picks, { ...options, canPickMany: true }, token);
			return answers?.map(item => item.label).join(', ') || cancelled;
		}
		picks.push({ label: localize('studio.customAnswer', '输入其他回答…'), description: '', custom: true });
		const picked = await this.quickInputService.pick(picks, options, token);
		if (!picked?.custom) { return picked?.label ?? cancelled; }
		return await this.quickInputService.input({ title: question.question }, token) ?? cancelled;
	}
}

registerWorkbenchContribution2(AIStudioChatAgentContribution.ID, AIStudioChatAgentContribution, WorkbenchPhase.BlockRestore);
