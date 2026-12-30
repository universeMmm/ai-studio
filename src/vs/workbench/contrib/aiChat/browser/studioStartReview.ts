/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { CancellationTokenSource, type CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { hash } from '../../../../base/common/hash.js';
import { DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { renderAsPlaintext } from '../../../../base/browser/markdownRenderer.js';
import { equals } from '../../../../base/common/objects.js';
import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { localRuleDocumentsMatch, reviewLocalRules, reviewRootRule, rootRuleDocumentMatches } from '../../../../platform/ai/browser/localRuleReview.js';
import { agentRuleName } from '../../../../platform/ai/common/ruleFiles.js';
import { startPersonalRuleReview } from '../../../../platform/ai/browser/personalRuleReview.js';
import { IProjectMemoryService } from '../../../../platform/ai/browser/projectMemoryService.js';
import { inspectProjectConfig, loadReviewedProjectConfiguration, reviewProjectSettings } from '../../../../platform/ai/browser/projectSettingsReview.js';
import { reviewProjectTemplate, templateDocumentMatches, type TemplateState } from '../../../../platform/ai/browser/projectTemplateReview.js';
import { startUserMemoryReview } from '../../../../platform/ai/browser/userMemoryReview.js';
import { getUserAIConfiguration } from '../../../../platform/ai/common/aiSecurityConfiguration.js';
import { maxGitInputs } from '../../../../platform/ai/common/gitInput.js';
import { readInputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { matchesLocalRuleScope } from '../../../../platform/ai/common/localRuleInput.js';
import { compareSessionRule } from '../../../../platform/ai/common/sessionRuleInput.js';
import { sessionRuleSnapshot } from '../../chat/common/chatService/studioSessionRules.js';
import { projectConfigPath } from '../../../../platform/ai/common/projectConfiguration.js';
import { projectSettingsScope, projectSettingsVersion } from '../../../../platform/ai/common/projectSettingsInput.js';
import { readSlashCommands } from '../../../../platform/ai/common/slashCommands.js';
import { reviewSlashInput, type SlashInputState } from '../../../../platform/ai/common/slashInput.js';
import { localRuleBinding, modelInputBinding, personalRuleBinding, projectMemoryBinding, projectSettingsBinding, projectSkillsBinding, projectTemplateBinding, reviewProjectMemory, rootRuleBinding, sessionRuleBinding, slashInputBinding, toolPolicyBinding, userMemoryBinding, type MemoryState } from '../../../../platform/ai/common/startReview.js';
import { getToolRule, toolPermissionsSetting } from '../../../../platform/ai/common/toolPermissions.js';
import { builtInPolicy, reviewToolPolicy } from '../../../../platform/ai/common/toolPolicyInput.js';
import { reviewBuiltIns } from '../../../../platform/ai/common/builtInInput.js';
import { teamInputOverview } from '../../../../platform/ai/common/teamModelInput.js';
import { reviewMemberTools } from '../../../../platform/ai/common/teamToolInput.js';
import type { VerifiedStart } from '../../../../platform/ai/common/turnContents.js';
import { isTurnPairStart } from '../../../../platform/ai/common/turnPair.js';
import { IUserMemoryStore } from '../../../../platform/ai/common/userMemoryStore.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../services/layout/browser/layoutService.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import type { IChatModel, IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import { isStudioConversation, readStudioBranches, studioBranchStorageKey, studioForkTurns } from '../../chat/common/model/studioSessionBranches.js';
import { getPromptText } from '../../chat/common/requestParser/chatParserTypes.js';
import { reviewGitSources, watchPdfSelection } from './studioGitInputs.js';
import { directoryRuleTargets, referencesMatch, watchTurnSession } from './studioInputLocation.js';
import { checkHistoryInput, type HistoryCheck, watchHistoryInput } from './studioHistoryInput.js';
import { watchModelInput, watchTeamConnections } from './studioModelInput.js';
import { startProjectSkillReview } from './studioProjectSkills.js';
import { checkQuestion, type QuestionCheck } from './studioQuestion.js';
import { checkInlineInputs, type InlineInputCheck } from './studioInlineInputs.js';
import { watchSessionInputs, type SessionInputCheck } from './studioSessionInputs.js';
import { captureTurnBaseline, watchTurnReadAccess } from './studioTurnBaseline.js';
import { canCompareTurn, originalSelection, watchTurnSelection } from './studioTurnSelection.js';
import { IStudioTurnComparison } from './studioTurnComparison.js';
import { createStartReviewView, reason, showContents, showResult, showSelectionDifference, type SourceReview } from './studioStartReviewView.js';

export { exactInputSize } from './studioStartReviewView.js';
export { watchTurnSession } from './studioInputLocation.js';

const $ = dom.$;

/** The inspector may be showing a previous turn. Never fall back to the
 * latest request or load a session on behalf of a stale control. */
export async function reviewInspectorStart(accessor: ServicesAccessor, request: IChatRequestModel, turn: number, lifetime: DisposableStore): Promise<boolean> {
	const resource = request.session.sessionResource;
	const chat = accessor.get(IChatService);
	const instantiation = accessor.get(IInstantiationService);
	const model = chat.getSession(resource);
	if (!model || !LocalChatSessionUri.isLocalSession(resource) || model.getRequests()[turn - 1] !== request || chat.isLocalSessionDeleted?.(resource)) { return false; }
	const storage = accessor.get(IStorageService);
	watchTurnSession(accessor, resource, lifetime);
	lifetime.add(model.onDidDispose(() => lifetime.dispose()));
	const present = (await chat.getLocalSessionHistory()).some(entry => entry.sessionResource.toString() === resource.toString());
	if (lifetime.isDisposed || !present || chat.isLocalSessionDeleted?.(resource) || chat.getSession(resource) !== model
		|| model.getRequests()[turn - 1] !== request || !isStudioConversation(model, readStudioBranches(storage.get(studioBranchStorageKey, StorageScope.WORKSPACE)))) {
		return false;
	}
	return instantiation.invokeFunction(showStartReview, model, { id: request.id, turn }, lifetime);
}

/** Display a point-in-time comparison. A missing or invalid source never
 * initiates a fresh Git read. Lifetime also covers the native modal and IPC. */
export async function showStartReview(accessor: ServicesAccessor, model: IChatModel, point: { id: string; turn: number }, lifetime: DisposableStore): Promise<boolean> {
	const session = model.sessionResource.toString();
	const request = model.getRequests()[point.turn - 1];
	if (!request || request.id !== point.id || !studioForkTurns(model).some(turn => turn.id === point.id)) { return false; }
	const readRecord = () => readInputRecord(request.response?.result?.metadata?.studioInput, session, point.id);
	const canCheck = readRecord()?.baseline?.ok === true;
	const chat = accessor.get(IChatService);
	const sourceLifetime = lifetime.add(new DisposableStore());
	const instantiation = accessor.get(IInstantiationService);
	const configuration = accessor.get(IConfigurationService);
	const workspace = accessor.get(IWorkspaceContextService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const files = accessor.get(IFileService);
	const copies = accessor.get(IWorkingCopyService);
	const memories = accessor.get(IProjectMemoryService);
	const editors = accessor.get(IEditorService);
	const profiles = accessor.get(IUserDataProfileService);
	const storage = accessor.get(IStorageService);
	const container = accessor.get(IWorkbenchLayoutService).activeContainer;
	const { dialog, close, refresh, question, showQuestion, body, checkSessions, checkPersonal, checkPersonalRule, checkSkills,
		compareSelection, selectionPanel, disclosure, panel, caption, inspect, userCommand } =
		createStartReviewView(container, point.turn, canCheck, readRecord);
	const selectionLifetime = lifetime.add(new DisposableStore());
	let worktreeCreation = false;
	const collapseDetails = () => {
		selectionLifetime.clear();
		for (const [button, contents] of [[compareSelection, selectionPanel], [inspect, panel]] as const) {
			contents.hidden = true;
			contents.textContent = '';
			button.setAttribute('aria-expanded', 'false');
		}
	};
	let expected: VerifiedStart | undefined;
	let reviewedGit: ReturnType<typeof reviewGitSources> | undefined;
	let originalRange: ReturnType<typeof originalSelection>;
	let verifyGit: (() => Promise<boolean>) | undefined;
	let verifyQuestion: QuestionCheck | undefined;
	let verifyHistory: HistoryCheck | undefined;
	let verifyInline: InlineInputCheck | undefined;
	let verifyPdf: (() => boolean) | undefined;
	let verifySources: SessionInputCheck | undefined;
	let sourceAction: ((kind: 'memory' | 'rule' | 'skills') => Promise<void>) | undefined;
	let skillReview: ReturnType<typeof startProjectSkillReview> | undefined;
	let verifySkills: (() => boolean) | undefined;
	let personalReview: ReturnType<typeof startUserMemoryReview> | undefined;
	let personalRuleReview: ReturnType<typeof startPersonalRuleReview> | undefined;
	let verifyPersonalRule: (() => boolean) | undefined;
	let verifySessionRule: (() => boolean) | undefined;
	let verifyRootRule: (() => boolean) | undefined;
	let checkRootRule: ((token: CancellationToken) => ReturnType<typeof reviewRootRule>) | undefined;
	let verifyMemory: (() => boolean) | undefined;
	let checkMemory: (() => Promise<MemoryState>) | undefined;
	let verifyTemplate: (() => boolean) | undefined;
	let checkTemplate: ((token: CancellationToken) => Promise<TemplateState>) | undefined;
	let verifySettings: (() => boolean) | undefined;
	let verifyModel: (() => boolean) | undefined;
	let verifyPolicy: (() => boolean) | undefined;
	let checkSettings: ((token: CancellationToken) => ReturnType<typeof reviewProjectSettings>) | undefined;
	let verifyRules: (() => boolean) | undefined;
	let checkRules: ((token: CancellationToken) => ReturnType<typeof reviewLocalRules>) | undefined;
	let verifyCommand: (() => boolean) | undefined;
	let checkCommand: ((token: CancellationToken) => Promise<SlashInputState>) | undefined;
	const resetContents = () => {
		if ([inspect, compareSelection, checkSessions, checkPersonal, checkPersonalRule, checkSkills].some(button => button === dialog.ownerDocument.activeElement)
			|| body.contains(dialog.ownerDocument.activeElement)) { refresh.focus({ preventScroll: true }); }
		expected = undefined;
		reviewedGit = undefined;
		originalRange = undefined;
		verifyGit = undefined;
		verifyQuestion = undefined;
		verifyHistory = undefined;
		verifyInline = undefined;
		verifyPdf = undefined;
		sourceLifetime.clear();
		verifySources = undefined;
		sourceAction = undefined;
		skillReview = undefined;
		verifySkills = undefined;
		personalReview = undefined;
		personalRuleReview = undefined;
		verifyPersonalRule = undefined;
		verifySessionRule = undefined;
		verifyRootRule = undefined;
		checkRootRule = undefined;
		verifyMemory = undefined;
		checkMemory = undefined;
		verifyTemplate = undefined;
		checkTemplate = undefined;
		verifySettings = undefined;
		verifyModel = undefined;
		verifyPolicy = undefined;
		checkSettings = undefined;
		verifyRules = undefined;
		checkRules = undefined;
		verifyCommand = undefined;
		checkCommand = undefined;
		question.remove();
		disclosure.hidden = true;
		collapseDetails();
	};
	resetContents();
	let pending: CancellationTokenSource | undefined;
	const stopChecking = () => {
		const current = pending;
		pending = undefined;
		current?.dispose(true);
		refresh.removeAttribute('aria-disabled');
		inspect.removeAttribute('aria-disabled');
		compareSelection.removeAttribute('aria-disabled');
		checkPersonal.removeAttribute('aria-disabled');
		checkPersonalRule.removeAttribute('aria-disabled');
		checkSkills.removeAttribute('aria-disabled');
		checkSessions.removeAttribute('aria-disabled');
		body.removeAttribute('aria-busy');
	};
	const closed = new Promise<void>(resolve => {
		lifetime.add(toDisposable(() => {
			stopChecking();
			dialog.close();
			dialog.remove();
			resolve();
		}));
	});
	let dismissed = false;
	const finish = () => { dismissed = true; lifetime.dispose(); };
	lifetime.add(model.onDidDispose(() => lifetime.dispose()));
	lifetime.add(model.onDidChange(event => {
		if (event.kind === 'removeRequest' || event.kind === 'setHidden') { lifetime.dispose(); }
		if (event.kind === 'changedRequest' && (verifyHistory || (event.request === request && (reviewedGit || verifyRootRule || verifySessionRule || verifyPdf || verifyTemplate || verifySettings || verifyRules || verifySkills || verifyCommand)))) {
			inputsAllowRead();
		}
	}));
	lifetime.add(dom.addDisposableListener(close, 'click', finish));
	lifetime.add(dom.addDisposableListener(dialog, 'close', finish));
	lifetime.add(dom.addDisposableListener(dialog, 'keydown', (event: KeyboardEvent) => {
		event.stopPropagation();
		if (event.key === 'Escape') { event.preventDefault(); finish(); }
	}));
	// Both entry points dispose this lifetime on trust or root changes.
	// Other notifications only invalidate, even when a read is in flight.
	// Reading again always requires an explicit action.
	let stale = false;
	const invalidate = () => {
		if (lifetime.isDisposed) { return; }
		stale = true;
		stopChecking();
		resetContents();
		const denied = getToolRule(configuration, 'read_file') === 'deny';
		const dirty = copies.dirtyWorkingCopies.some(copy => workspace.isInsideWorkspace(copy.resource));
		const title = denied ? localize('studio.start.denied', '当前没有读取项目文件的权限')
			: dirty ? localize('studio.start.unsaved', '项目有未保存的编辑') : localize('studio.start.stale', '项目已更新，请重新核对');
		const hint = denied ? localize('studio.start.deniedHint', '上次结果已失效。恢复读取权限后，可重新核对。')
			: dirty ? localize('studio.start.saveFirst', '保存或撤销编辑后，可重新核对起始条件。')
			: localize('studio.start.checkAgain', '上次结果已失效。重新核对会读取当前项目，不会修改文件。');
		dom.reset(body, $('.studio-start-notice', { 'data-kind': 'stale' }, renderIcon(Codicon.history), $('strong', undefined, title)), $('p', undefined, hint));
		dialog.scrollTop = 0;
	};
	// The checked text can change while the host reads Git or while the
	// dialog is open. Never leave a previous match available for expansion.
	const stopForSource = (warning: string) => {
		if (lifetime.isDisposed) { return; }
		stale = true;
		stopChecking();
		resetContents();
		dom.reset(body, $('.studio-start-notice', { 'data-kind': 'source' }, renderIcon(Codicon.info),
			$('div', undefined, $('strong', undefined, warning), $('small', undefined,
				localize('studio.start.sourceStopped', '已停止核对。你仍可查看原回答。')))));
		dialog.scrollTop = 0;
	};
	const stopForPersonal = () => stopForSource(localize('studio.start.summaryStale', '用户记忆或读取权限已变化，请重新核对。'));
	const stopForPersonalRule = () => stopForSource(localize('studio.start.personalRuleStale', '全局规则或读取权限已变化，请重新核对。'));
	const stopForSessionRule = () => stopForSource(localize('studio.start.sessionRuleStale', '会话规则已变化，请重新核对。'));
	const stopForSkills = () => stopForSource(localize('studio.start.skillsStale', '项目技能或读取权限已变化，请重新核对。'));
	const stopForMemory = () => stopForSource(localize('studio.start.memoryStale', '项目记忆已更新，请重新核对。'));
	const stopForTemplate = () => stopForSource(localize('studio.start.templateStale', '无法确认项目提示模板的来源，请重新核对。'));
	const stopForSettings = () => stopForSource(localize('studio.start.settingsStale', '无法确认项目配置的版本，请重新核对。'));
	const stopForModel = () => stopForSource(localize('studio.start.modelStale', '模型设置或连接已更新，请重新核对。'));
	const stopForPolicy = () => stopForSource(localize('studio.start.policyStale', '工具权限或命令设置已更新，请重新核对。'));
	const stopForRules = () => stopForSource(localize('studio.start.rulesStale', '无法确认本地规则的来源，请重新核对。'));
	const stopForRootRule = () => stopForSource(localize('studio.start.rootRuleStale', '项目规则文件或读取权限已变化，请重新核对。'));
	const stopForCommand = () => stopForSource(localize('studio.start.commandStale', '命令来源已更新，请重新核对。'));
	const inputsAllowRead = () => {
		const live = reviewedGit ? readRecord() : undefined;
		if (verifyHistory && !verifyHistory.current()) {
			stopForSource(localize('studio.start.historyStale', '历史问答已变化，请重新核对。'));
			return false;
		}
		if (verifyCommand && !verifyCommand()) { stopForCommand(); return false; }
		if (verifyTemplate && !verifyTemplate()) { stopForTemplate(); return false; }
		if (verifySettings && !verifySettings()) { stopForSettings(); return false; }
		if (verifyModel && !verifyModel()) { stopForModel(); return false; }
		if (verifyPolicy && !verifyPolicy()) { stopForPolicy(); return false; }
		if (verifyRules && !verifyRules()) { stopForRules(); return false; }
		if (verifyRootRule && !verifyRootRule()) { stopForRootRule(); return false; }
		if (verifySkills && !verifySkills() || skillReview && !skillReview.current()) { stopForSkills(); return false; }
		if (verifyPersonalRule && !verifyPersonalRule() || personalRuleReview && !personalRuleReview.current()) { stopForPersonalRule(); return false; }
		if (verifySessionRule && !verifySessionRule()) { stopForSessionRule(); return false; }
		if (personalReview && !personalReview.current()) { stopForPersonal(); return false; }
		if (verifyMemory && !verifyMemory()) { stopForMemory(); return false; }
		const warning = verifySources?.warning();
		if (warning) { stopForSource(warning); return false; }
		if (verifyPdf && !verifyPdf()) {
			stopForSource(localize('studio.start.pdfSelectionChanged', 'PDF 附件或所选页已变化。'));
			return false;
		}
		if (verifyInline && !verifyInline.current()) {
			resetContents();
			dom.reset(body, $('.studio-start-notice', { 'data-kind': 'inline' }, renderIcon(Codicon.info),
				$('span', undefined, localize('studio.start.inlineChanged', '资料已变化，已停止读取。请重新核对本轮输入。'))));
			dialog.scrollTop = 0;
			return false;
		}
		const state = verifyQuestion?.();
		if (!state || state === 'same') {
			if (!reviewedGit || reviewedGit.current(live) && (!originalRange
				|| equals(originalRange, originalSelection(live, request.variableData.variables)))) { return true; }
			stopForSource(localize('studio.start.inputVersionChanged', '本轮资料的版本记录已变化，请重新核对。'));
			return false;
		}
		resetContents();
		showQuestion(state);
		dom.reset(body, $('.studio-start-notice', { 'data-kind': 'changed' },
			renderIcon(Codicon.info), $('span', undefined, request.response?.isCanceled
				? localize('studio.question.interrupted', '本轮回答已中断，无法核对原提问。')
				: localize('studio.question.stop', '已停止核对项目。你仍可查看原回答。'))));
		dialog.scrollTop = 0;
		return false;
	};
	const projectStillMatches = async (source: CancellationTokenSource) => {
		const compare = checkSettings ?? checkTemplate;
		if (compare && await compare(source.token) !== 'same') {
			if (pending === source) {
				const stop = checkSettings ? stopForSettings : stopForTemplate;
				stop();
			}
			return false;
		}
		return pending === source && !lifetime.isDisposed && inputsAllowRead();
	};
	const check = async (readSessions = false) => {
		if (pending || lifetime.isDisposed) { return; }
		if (model.getRequests()[point.turn - 1] !== request || !studioForkTurns(model).some(turn => turn.id === point.id)) {
			lifetime.dispose();
			return;
		}
		if (canCheck && getToolRule(configuration, 'read_file') === 'deny') { invalidate(); return; }
		const record = readRecord();
		stale = false;
		resetContents();
		const cancellation = pending = new CancellationTokenSource();
		refresh.setAttribute('aria-disabled', 'true');
		body.setAttribute('aria-busy', 'true');
		body.textContent = localize('studio.start.read', '正在核对本地仓库…');
		try {
			const settings = projectSettingsBinding(record);
			const modelInput = modelInputBinding(record);
			const team = teamInputOverview(record);
			const toolPolicy = toolPolicyBinding(record);
			const memberTools = team?.scope && team.requests.some(request => request.memberTools);
			const policy = toolPolicy || memberTools ? builtInPolicy(configuration) : undefined;
			if (toolPolicy || memberTools) {
				const commands = !!toolPolicy || team?.requests.some(request => request.memberTools?.commands);
				const current = () => {
					if (!equals(toolPolicy, toolPolicyBinding(readRecord()))) { return false; }
					const latest = builtInPolicy(configuration);
					return commands ? equals(policy, latest) : equals(policy?.rules, latest?.rules);
				};
				verifyPolicy = current;
				sourceLifetime.add(configuration.onDidChangeConfiguration(event => {
					if (verifyPolicy === current && [toolPermissionsSetting, 'ai.commandApproval', 'ai.commandSandbox'].some(key => event.affectsConfiguration(key))
						&& !current()) { stopForPolicy(); }
				}));
			}
			let preferred: string | undefined;
			const skills = projectSkillsBinding(record);
			if (skills) { verifySkills = () => equals(skills, projectSkillsBinding(readRecord())); }
			let skillsAllowed = settings?.present === false;
			const onSettings = (id: string | undefined, disabledTools: readonly string[]) => {
				preferred = id;
				skillsAllowed = !disabledTools.includes('Skill') && !disabledTools.includes('read_file');
			};
			const sameBinding = () => {
				const current = readRecord();
				return equals(modelInput, modelInputBinding(current)) && equals(team, teamInputOverview(current));
			};
			if (modelInput || team) { verifyModel = sameBinding; }
			if (settings) {
				const { id, folders } = workspace.getWorkspace();
				const folder = folders[0];
				const current = () => !sourceLifetime.isDisposed && !stale && folders.length === 1 && !!folder
					&& workspace.getWorkspace().id === id && workspace.getWorkspace().folders.length === 1
					&& workspace.getWorkspace().folders[0].uri.toString() === folder.uri.toString()
					&& hash(folder.uri.toString()) === settings.root && equals(settings, projectSettingsBinding(readRecord()));
				verifySettings = current;
				checkSettings = token => reviewProjectSettings(settings, files, folder, token, () =>
					verifySettings === current && current() && trust.isWorkspaceTrusted() && getToolRule(configuration, 'read_file') !== 'deny'
					&& !copies.dirtyWorkingCopies.some(copy => workspace.isInsideWorkspace(copy.resource)) && verifyQuestion?.() === 'same', true, onSettings);
			}
			const command = slashInputBinding(record);
			if (command) {
				const { id, folders } = workspace.getWorkspace();
				const folder = folders[0];
				const profile = profiles.currentProfile.id;
				const current = () => !sourceLifetime.isDisposed && !stale && folders.length === 1 && !!folder
					&& workspace.getWorkspace().id === id && workspace.getWorkspace().folders.length === 1
					&& workspace.getWorkspace().folders[0].uri.toString() === folder.uri.toString()
					&& (command.root === undefined || hash(folder.uri.toString()) === command.root)
					&& profile === profiles.currentProfile.id && equals(command, slashInputBinding(readRecord()));
				verifyCommand = current;
				sourceLifetime.add(profiles.onDidChangeCurrentProfile(stopForCommand));
				if (command.origin === 'user') {
					sourceLifetime.add(configuration.onDidChangeConfiguration(event => {
						if (event.affectsConfiguration('ai.slashCommands')) { stopForCommand(); }
					}));
				}
				const allowed = () => verifyCommand === current && current() && trust.isWorkspaceTrusted()
					&& getToolRule(configuration, 'read_file') !== 'deny' && verifyQuestion?.() === 'same'
					&& !copies.dirtyWorkingCopies.some(copy => workspace.isInsideWorkspace(copy.resource));
				checkCommand = token => reviewSlashInput(command, getPromptText(request.message).message, request.response?.result?.metadata?.studioSlash,
					folder.uri.toString(), profile, async () => command.origin === 'project'
						? (await loadReviewedProjectConfiguration(files, folder, token, allowed))?.config.slashCommands
						: readSlashCommands(getUserAIConfiguration(configuration, 'ai.slashCommands', {})),
					() => !token.isCancellationRequested && allowed());
			}
			const template = projectTemplateBinding(record);
			if (template) {
				const { id, folders } = workspace.getWorkspace();
				const folder = folders[0];
				const current = () => !sourceLifetime.isDisposed && !stale && folders.length === 1 && !!folder
					&& workspace.getWorkspace().id === id && workspace.getWorkspace().folders.length === 1
					&& workspace.getWorkspace().folders[0].uri.toString() === folder.uri.toString()
					&& equals(template, projectTemplateBinding(readRecord()))
					&& templateDocumentMatches(template, folder.uri, request.response?.usedContext?.documents);
				verifyTemplate = current;
				checkTemplate = token => reviewProjectTemplate(template, files, folder, token, () =>
					verifyTemplate === current && current() && trust.isWorkspaceTrusted() && getToolRule(configuration, 'read_file') !== 'deny'
					&& !copies.dirtyWorkingCopies.some(copy => workspace.isInsideWorkspace(copy.resource)) && verifyQuestion?.() === 'same', true, onSettings);
			}
			const homeRule = personalRuleBinding(record);
			if (homeRule) {
				verifyPersonalRule = () => equals(homeRule, personalRuleBinding(readRecord()));
			}
			const rules = localRuleBinding(record);
			if (rules) {
				const { id, folders } = workspace.getWorkspace();
				const root = folders[0]?.uri;
				const documents = () => request.response?.usedContext?.documents;
				const current = () => !sourceLifetime.isDisposed && !stale && folders.length === 1 && !!root
					&& workspace.getWorkspace().id === id && workspace.getWorkspace().folders.length === 1
					&& workspace.getWorkspace().folders[0].uri.toString() === root.toString()
					&& equals(rules, localRuleBinding(readRecord())) && localRuleDocumentsMatch(rules, root, documents());
				verifyRules = current;
				checkRules = async token => {
					const allowed = () => !token.isCancellationRequested && verifyRules === current && current() && trust.isWorkspaceTrusted()
						&& getToolRule(configuration, 'read_file') !== 'deny' && !copies.dirtyWorkingCopies.some(copy => workspace.isInsideWorkspace(copy.resource))
						&& verifyQuestion?.() === 'same';
					// Older records have no configuration proof. Never open a
					// newly discovered config to authorize their rule reads.
					if (!settings && !template && (record?.project?.version === 1 || await inspectProjectConfig(files, root, allowed) !== 'absent')) { return 'unavailable'; }
					return reviewLocalRules(rules, root, documents(), files, token, allowed);
				};
			}
			const binding = projectMemoryBinding(record);
			if (binding) {
				const root = workspace.getWorkspace().folders[0]?.uri;
				const current = () => !sourceLifetime.isDisposed && !stale && !!root && hash(root.toString()) === binding.root
					&& equals(binding, projectMemoryBinding(readRecord()));
				verifyMemory = current;
				sourceLifetime.add(profiles.onDidChangeCurrentProfile(stopForMemory));
				sourceLifetime.add(memories.onDidChange(uri => { if (uri.toString() === root?.toString()) { stopForMemory(); } }));
				if (root) {
					checkMemory = () => reviewProjectMemory(binding, origin => memories.read(root, origin,
						() => verifyMemory === current && current() && getToolRule(configuration, 'read_file') !== 'deny' && verifyQuestion?.() === 'same'));
				}
			}
			verifyPdf = watchPdfSelection(record, readRecord, () => request.variableData.variables);
			if (!inputsAllowRead()) { return; }
			const questionCheck = checkQuestion(request, record);
			const inlineCheck = checkInlineInputs(request, record);
			const sources = await watchSessionInputs(chat, request, record, sourceLifetime.add(new DisposableStore()), stopForSource, renderAsPlaintext);
			if (lifetime.isDisposed || pending !== cancellation) { return; }
			verifySources = sources;
			if (!inputsAllowRead()) { return; }
			const [checked, inline] = await Promise.all([questionCheck, inlineCheck]);
			if (lifetime.isDisposed || pending !== cancellation) { return; }
			verifyQuestion = checked;
			verifyInline = inline;
			if (!inputsAllowRead()) { return; }
			if (checked && record?.historyInput) {
				const history = await checkHistoryInput(request, record);
				if (lifetime.isDisposed || pending !== cancellation) { return; }
				verifyHistory = history;
				if (history) { watchHistoryInput(request, sourceLifetime, inputsAllowRead); }
				if (!inputsAllowRead()) { return; }
			}
			if (rules) {
				const root = workspace.getWorkspace().folders[0]?.uri;
				const matches = root && await matchesLocalRuleScope(rules, request.response?.usedContext?.documents, root);
				if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
				if (!matches) { stopForRules(); return; }
			}
			if (settings) {
				const root = workspace.getWorkspace().folders[0]?.uri;
				const matches = root && settings.scope === await projectSettingsScope(settings.repository, settings.question, root, settings.present)
					&& (settings.present || settings.version === await projectSettingsVersion(settings.scope, null));
				if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
				if (!matches) { stopForSettings(); return; }
			}
			const git = reviewedGit = reviewGitSources(record);
			const queries = git.queries;
			if (record && queries.length) {
				const { folders } = workspace.getWorkspace();
				verifyGit = async () => {
					const live = readRecord();
					return !!live && folders.length === 1 && git.current(live)
						&& await referencesMatch(folders[0].uri, request, live).catch(() => false)
						&& git.current(readRecord());
				};
				const valid = await verifyGit();
				if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
				if (!valid) {
					body.textContent = localize('studio.start.contextMismatch', '无法确认资料的原始来源，已停止核对。');
					return;
				}
			}
			const current = canCheck && record?.baseline?.ok
				? await instantiation.invokeFunction(captureTurnBaseline, cancellation.token, queries, record.baseline.repository)
				: { matches: [] };
			// Cancellation is asynchronous across IPC. A newer, explicit
			// review may already be showing results when this one resolves.
			if (lifetime.isDisposed || pending !== cancellation) { return; }
			if (!equals(readRecord()?.baseline, record?.baseline)) { lifetime.dispose(); return; }
			if (!inputsAllowRead()) { return; }
			const verified = !!checked && current.baseline?.ok === true;
			const repository = verified && current.baseline?.ok ? current.baseline.repository : undefined;
			const settingsState = settings && repository === settings.repository ? await checkSettings?.(cancellation.token) : undefined;
			if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
			const templateState = template && repository === template.repository ? await checkTemplate?.(cancellation.token) : undefined;
			if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
			const projectMatches = !!repository && record?.baseline?.ok && repository === record.baseline.repository
				&& (!settings || settingsState === 'same') && (!template || templateState === 'same');
			const modelReview = projectMatches && modelInput && (settings || template)
				? instantiation.invokeFunction(watchModelInput, modelInput, preferred, sourceLifetime, stopForModel) : undefined;
			// A named pipeline may dispatch its members before the first chat
			// request. Its roster comparison is not proof of a submitted question.
			const teamReview = team?.scope && current.baseline?.ok && team.scope.repository === current.baseline.repository
				&& (!settings || settingsState === 'same') && (!template || templateState === 'same')
				? instantiation.invokeFunction(watchTeamConnections, team, sourceLifetime, stopForModel) : undefined;
			if (modelReview || teamReview) {
				verifyModel = () => sameBinding() && (!modelReview || modelReview.current()) && (!teamReview || teamReview.current());
			}
			const modelState = modelInput && projectMatches ? await modelReview?.state ?? 'unavailable' : undefined;
			const [policyState, builtIns, teamConnections] = await Promise.all([
				toolPolicy && projectMatches ? reviewToolPolicy(toolPolicy, policy) : undefined,
				toolPolicy?.builtIns && projectMatches ? reviewBuiltIns(toolPolicy.repository, toolPolicy.question, toolPolicy.builtIns) : undefined,
				teamReview?.state,
			]);
			const memberPolicy = memberTools && teamReview && (teamConnections === 'same' || teamConnections === 'windowChanged')
				? await reviewMemberTools(team, teamReview.profile, policy) : undefined;
			if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
			let sessions: SourceReview | undefined;
			if (projectMatches && sources && record?.sessionVersion) {
				if (readSessions) { body.textContent = localize('studio.start.readSessions', '正在本机核对会话来源…'); }
				const state = readSessions ? await sources.compare(cancellation.token) : 'ready';
				if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
				sessions = { state, button: checkSessions };
			}
			const memory = projectMatches && checkMemory ? await checkMemory() : undefined;
			if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
			const primary = rootRuleBinding(record);
			let rootRule: Awaited<ReturnType<typeof reviewRootRule>> | undefined;
			if (record && primary && projectMatches && repository === primary.repository && trust.isWorkspaceTrusted() && verifyQuestion?.() === 'same') {
				const profile = profiles.currentProfile.id;
				const { id, folders } = workspace.getWorkspace();
				const root = folders[0]?.uri;
				const documents = () => request.response?.usedContext?.documents;
				if (root && folders.length === 1 && rootRuleDocumentMatches(primary, root, documents())) {
					const targets = (value: typeof record | undefined) => value && primary.v === 4 && primary.witness === null
						? directoryRuleTargets(root, folders[0].name, request, value) : [];
					const original = targets(record);
					const identity = (uri: URI) => [uri.toString(), uri.fsPath];
					const requested = original.map(identity);
					const stillBound = () => {
						const live = readRecord();
						return equals(primary, rootRuleBinding(live)) && equals(requested, targets(live).map(identity));
					};
					const same = () => !sourceLifetime.isDisposed && !stale && workspace.getWorkspace().id === id
						&& workspace.getWorkspace().folders.length === 1 && workspace.getWorkspace().folders[0].uri.toString() === root.toString()
						&& profile === profiles.currentProfile.id && stillBound() && rootRuleDocumentMatches(primary, root, documents());
					verifyRootRule = same;
					sourceLifetime.add(profiles.onDidChangeCurrentProfile(stopForRootRule));
					checkRootRule = async token => {
						const allowed = () => !token.isCancellationRequested && verifyRootRule === same && same() && trust.isWorkspaceTrusted()
							&& getToolRule(configuration, 'read_file') !== 'deny' && !copies.dirtyWorkingCopies.some(copy => workspace.isInsideWorkspace(copy.resource))
							&& verifyQuestion?.() === 'same';
						if (!settings && !template && (record?.project?.version === 1 || await inspectProjectConfig(files, root, allowed) !== 'absent')) { return 'unavailable'; }
						return reviewRootRule(primary, root, profile, session, documents(), files, token, allowed, original);
					};
					rootRule = await checkRootRule(cancellation.token);
					if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
				} else { rootRule = 'unavailable'; }
			}
			const originalSessionRule = sessionRuleBinding(record);
			let sessionRule: 'same' | 'different' | 'unavailable' | undefined;
			if (originalSessionRule && projectMatches && repository === originalSessionRule.repository && trust.isWorkspaceTrusted()
				&& !chat.isLocalSessionDeleted?.(model.sessionResource) && verifyQuestion?.() === 'same') {
				const profile = profiles.currentProfile.id;
				const { id, folders } = workspace.getWorkspace();
				const root = folders[0]?.uri;
				const snapshot = root && folders.length === 1 && sessionRuleSnapshot(storage, workspace.getWorkspace(), profile, model.sessionResource);
				if (snapshot) {
					verifySessionRule = () => trust.isWorkspaceTrusted() && profile === profiles.currentProfile.id && snapshot.current()
						&& !chat.isLocalSessionDeleted?.(model.sessionResource) && workspace.getWorkspace().id === id
						&& equals(originalSessionRule, sessionRuleBinding(readRecord()));
					sourceLifetime.add(storage.onDidChangeValue(snapshot.scope, snapshot.key, sourceLifetime)(stopForSessionRule));
					sourceLifetime.add(profiles.onDidChangeCurrentProfile(stopForSessionRule));
					sessionRule = await compareSessionRule(originalSessionRule, profile, root, session, snapshot.value);
					if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
				} else { sessionRule = 'unavailable'; }
			}
			const ruleState = projectMatches && checkRules && repository === rules?.repository
				? await checkRules(cancellation.token) : undefined;
			if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
			// A changed project command can still be diagnosed from the same
			// configuration file. Never read a newly appeared configuration.
			const commandState = command && repository === command.repository && checkCommand && (projectMatches || command.origin === 'project'
				&& (settings?.present && settingsState === 'different' || templateState === 'different'))
				? await checkCommand(cancellation.token) : undefined;
			if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
			if (verifyGit && !await verifyGit()) {
				if (pending === cancellation) { invalidate(); }
				return;
			}
			if (lifetime.isDisposed || pending !== cancellation || !inputsAllowRead()) { return; }
			if (verified) { showQuestion('same'); }
			if (verified && queries.length + 2 <= maxGitInputs && git.matches(current.matches)) {
				originalRange = originalSelection(record, request.variableData.variables);
			}
			const summaries = userMemoryBinding(record);
			let summaryState: SourceReview['state'] | undefined = projectMatches && summaries && repository === summaries.repository ? 'ready' : undefined;
			let ruleStatus: SourceReview['state'] | undefined = projectMatches && homeRule && repository === homeRule.repository ? 'ready' : undefined;
			let skillStatus: SourceReview['state'] | undefined = projectMatches && skills && repository === skills.repository
				&& (settings || template) && skillsAllowed ? 'ready' : undefined;
			// Reuse only within this observation while the optional checks settle.
			const contextDetails = $<HTMLDetailsElement>('details');
			const render = () => {
				const result = showResult(body, record, current, verified, {
					sessions, contextDetails, inline: verified ? inline : undefined, memory, template: templateState, projectSettings: settingsState,
					modelInput: modelState, teamConnections, memberPolicy, toolPolicy: policyState, builtIns, localRules: ruleState, commandState,
					rootRule, sessionRule, history: verified ? verifyHistory?.state : undefined,
					personal: summaryState && { state: summaryState, button: checkPersonal },
					personalRule: ruleStatus && { state: ruleStatus, button: checkPersonalRule },
					projectSkills: skillStatus && { state: skillStatus, button: checkSkills },
				});
				expected = result.expected;
				disclosure.hidden = !expected;
				if (expected && originalRange && result.selectionRow) {
					dom.append(result.selectionRow, compareSelection);
					result.selectionRow.parentElement?.after(selectionPanel);
				}
				if (expected) { caption.textContent = localize('studio.start.tracked', '{0} 个跟踪文件', expected.tracked); }
				return result;
			};
			if (summaryState || ruleStatus || skillStatus) {
				const { id, folders } = workspace.getWorkspace();
				const folder = folders[0];
				const profile = profiles.currentProfile.id;
				const current = () => !lifetime.isDisposed && !stale && trust.isWorkspaceTrusted()
					&& workspace.getWorkspace().id === id && workspace.getWorkspace().folders.length === 1 && !!folder
					&& workspace.getWorkspace().folders[0].uri.toString() === folder.uri.toString()
					&& profiles.currentProfile.id === profile && verifyQuestion?.() === 'same';
				// Each action permits only the selected source. A refresh discards
				// the optional checks and their watches without rereading them.
				sourceAction = async kind => {
					if (pending || lifetime.isDisposed || !inputsAllowRead()) { return; }
					const { button, state, invalidate } = {
						skills: { button: checkSkills, state: skillStatus, invalidate: stopForSkills },
						rule: { button: checkPersonalRule, state: ruleStatus, invalidate: stopForPersonalRule },
						memory: { button: checkPersonal, state: summaryState, invalidate: stopForPersonal },
					}[kind];
					if (!body.contains(button) || state !== 'ready') { return; }
					const source = pending = new CancellationTokenSource();
					for (const action of [refresh, inspect, compareSelection, checkPersonal, checkPersonalRule, checkSkills, checkSessions]) {
						action.setAttribute('aria-disabled', 'true');
					}
					body.setAttribute('aria-busy', 'true');
					collapseDetails();
					try {
						if (!await projectStillMatches(source)) { return; }
						const ctx = { folder, profile, configuration, files };
						sourceLifetime.add(profiles.onDidChangeCurrentProfile(invalidate));
						if (kind === 'skills' && skills) {
							const review = sourceLifetime.add(instantiation.invokeFunction(startProjectSkillReview, {
								root: folder.uri, profile, binding: skills, session: model.sessionResource, invalidate,
								variables: () => request.variableData.variables,
								current: () => current() && skillsAllowed && verifySkills?.() === true
									&& (!verifySettings || verifySettings()) && (!verifyTemplate || verifyTemplate()),
							}));
							const result = await review.compare(source.token);
							if (lifetime.isDisposed || pending !== source || !inputsAllowRead()) { return; }
							if (result !== 'unavailable' && review.current()) { skillReview = review; }
							else { review.dispose(); }
							skillStatus = skillReview ? result : 'unavailable';
						} else if (kind === 'rule' && homeRule) {
							const review = sourceLifetime.add(startPersonalRuleReview({
								...ctx, binding: homeRule, invalidate, isDirty: uri => copies.isDirty(uri),
								current: () => current() && verifyPersonalRule?.() === true,
							}));
							const listener = sourceLifetime.add(copies.onDidChangeDirty(() => {
								if (!review.current()) { invalidate(); }
							}));
							const result = await review.compare(source.token);
							if (lifetime.isDisposed || pending !== source || !inputsAllowRead()) { return; }
							if (result !== 'unavailable' && review.current()) { personalRuleReview = review; }
							else { listener.dispose(); review.dispose(); }
							ruleStatus = personalRuleReview ? result : 'unavailable';
						} else if (kind === 'memory' && summaries) {
							const review = sourceLifetime.add(startUserMemoryReview({
								...ctx, binding: summaries, invalidate,
								current: () => current() && equals(summaries, userMemoryBinding(readRecord())),
								store: () => instantiation.invokeFunction(a => a.get(IUserMemoryStore)),
							}));
							const result = await review.compare(source.token);
							if (lifetime.isDisposed || pending !== source || !inputsAllowRead()) { return; }
							if (result !== 'unavailable' && review.current()) { personalReview = review; }
							else { review.dispose(); }
							summaryState = personalReview ? result : 'unavailable';
						}
						if (!await projectStillMatches(source)) { return; }
						const focused = button === dialog.ownerDocument.activeElement;
						const rendered = render();
						const row = kind === 'skills' ? rendered.skillRow : kind === 'rule' ? rendered.personalRuleRow : rendered.summaryRow;
						if (focused && row) {
							row.tabIndex = -1;
							row.focus({ preventScroll: true });
						}
						row?.scrollIntoView({ block: 'nearest' });
					} finally {
						if (pending === source) { stopChecking(); }
					}
				};
			}
			render();
			dialog.scrollTop = 0;
		} finally {
			if (pending === cancellation) { stopChecking(); }
		}
	};
	if (canCheck) {
		lifetime.add(dom.addDisposableListener(refresh, 'click', () => void check()));
		lifetime.add(dom.addDisposableListener(checkSessions, 'click', () => void check(true)));
		lifetime.add(dom.addDisposableListener(checkPersonal, 'click', () => void sourceAction?.('memory')));
		lifetime.add(dom.addDisposableListener(checkPersonalRule, 'click', () => void sourceAction?.('rule')));
		lifetime.add(dom.addDisposableListener(checkSkills, 'click', () => void sourceAction?.('skills')));
		const expand = async (selection: boolean) => {
			if (pending || !expected || !reviewedGit || lifetime.isDisposed) { return; }
			const git = reviewedGit;
			const source = originalRange;
			if (selection && (!source || !body.contains(compareSelection))) { return; }
			if (model.getRequests()[point.turn - 1] !== request || !studioForkTurns(model).some(turn => turn.id === point.id)
				|| !equals(readRecord()?.baseline, expected)) { lifetime.dispose(); return; }
			if (!inputsAllowRead()) { return; }
			const button = selection ? compareSelection : inspect;
			const target = selection ? selectionPanel : panel;
			const opening = target.hidden;
			collapseDetails();
			if (!opening) { return; }
			const cancellation = pending = new CancellationTokenSource();
			const active = () => !lifetime.isDisposed && pending === cancellation && reviewedGit === git && inputsAllowRead();
			const selectionChanged = () => {
				if (lifetime.isDisposed || target.hidden) { return; }
				if (pending === cancellation) { stopChecking(); }
				selectionLifetime.clear();
				target.textContent = localize('studio.selection.changed', '编辑器或选区已变化，请收起后重新对比。');
			};
			for (const action of [refresh, inspect, compareSelection, checkPersonal, checkPersonalRule, checkSkills, checkSessions]) { action.setAttribute('aria-disabled', 'true'); }
			button.setAttribute('aria-expanded', 'true');
			target.hidden = false;
			target.textContent = localize('studio.start.checkContents', '正在读取已跟踪文件…');
			try {
				const root = workspace.getWorkspace().folders[0]?.uri;
				const editor = selection && source && root ? watchTurnSelection(editors, root, source,
					selectionLifetime.add(new DisposableStore()), selectionChanged) : undefined;
				if (selection && (!editor || editor.tooLarge)) {
					selectionLifetime.clear();
					target.textContent = editor?.tooLarge
						? localize('studio.selection.tooLarge', '文件过长，暂时无法对比选区。')
						: localize('studio.selection.missing', '请先在原文件中选中一段代码，再打开本轮核对。');
					return;
				}
				// Other windows can edit local sources without notifying us.
				// Confirm the same inputs on both sides of the disk read.
				const compare = async () => {
					if (verifyGit && !await verifyGit()) {
						if (pending === cancellation) { invalidate(); }
						return false;
					}
					if (!active()) { return false; }
					if (!await projectStillMatches(cancellation)) { return false; }
					if (skillReview && await skillReview.compare(cancellation.token) !== 'same') {
						if (pending === cancellation) { stopForSkills(); }
						return false;
					}
					if (!active()) { return false; }
					if (personalReview && await personalReview.compare(cancellation.token) !== 'same') {
						if (pending === cancellation) { stopForPersonal(); }
						return false;
					}
					if (!active()) { return false; }
					if (personalRuleReview && await personalRuleReview.compare(cancellation.token) !== 'same') {
						if (pending === cancellation) { stopForPersonalRule(); }
						return false;
					}
					if (!active()) { return false; }
					if (checkMemory && await checkMemory() !== 'same') {
						if (pending === cancellation) { stopForMemory(); }
						return false;
					}
					if (!active()) { return false; }
					if (checkCommand && await checkCommand(cancellation.token) !== 'same') {
						if (pending === cancellation) { stopForCommand(); }
						return false;
					}
					if (!active()) { return false; }
					if (checkRules && await checkRules(cancellation.token) !== 'same') {
						if (pending === cancellation) { stopForRules(); }
						return false;
					}
					if (!active()) { return false; }
					if (checkRootRule && await checkRootRule(cancellation.token) !== 'same') {
						if (pending === cancellation) { stopForRootRule(); }
						return false;
					}
					return active();
				};
				if (!await compare() || !active()) { return; }
				// The submitted range is already among the original queries. Add only
				// the active range and full document, without shifting any ordinals.
				const queries = editor ? [...git.queries, ...editor.queries.slice(1)] : git.queries;
				const result = await instantiation.invokeFunction(captureTurnBaseline, cancellation.token, queries, expected);
				if (!active()) { return; }
				if (!result.contents || !git.matches(result.matches.slice(0, git.queries.length)) || !equals(readRecord()?.baseline, expected)) {
					invalidate();
					if (result.baseline && !result.baseline.ok) {
						dom.append(body, $('p', undefined, reason(result.baseline.reason)));
					}
					return;
				}
				const original = editor && git.queries.findIndex(query => equals(query, editor.queries[0]));
				const matches = original !== undefined && original >= 0 ? [result.matches[original], ...result.matches.slice(git.queries.length)] : [];
				const difference = editor && await editor.compare(matches, active);
				if (!active() || !await compare() || !active()) { return; }
				if (!selection) { showContents(panel, result.contents); }
				else if (difference && editor?.current()) {
					showSelectionDifference(target, difference);
					const record = readRecord();
					const same = equals(editor.queries[0].range, editor.queries[1].range);
					const start = { type: 'create', baseline: expected, queries: editor.queries, matches, ...(same && { compareModels: true }) };
					const check = verifyQuestion;
					if (!root || !record || !editor.eligible || !canCompareTurn(record) || !isTurnPairStart(start) || check?.() !== 'same') { return; }
					const frozen = structuredClone(record);
					const current = () => !chat.isLocalSessionDeleted?.(model.sessionResource) && chat.getSession(model.sessionResource) === model
						&& model.getRequests()[point.turn - 1] === request && check() === 'same' && equals(readRecord(), frozen)
						&& equals(source, originalSelection(record, request.variableData.variables));
					const trigger = dom.append(target, $<HTMLButtonElement>('button.studio-turn-run', { type: 'button', 'aria-haspopup': 'dialog' },
						renderIcon(Codicon.gitCompare), same ? localize('studio.turn.models', '用两个模型分别尝试…') : localize('studio.turn.run', '对比选区或模型…')));
					selectionLifetime.add(instantiation.invokeFunction(a => a.get(IStudioTurnComparison).offer(trigger, {
						model, root, start, question: getPromptText(request.message).message, current,
						read: async () => {
							const input = await editor.read(start.matches, () => !lifetime.isDisposed && !stale && !pending && current() && inputsAllowRead());
							if (input) {
								worktreeCreation = true;
								selectionLifetime.add(toDisposable(() => { worktreeCreation = false; }));
							}
							return input;
						},
						leave: () => lifetime.dispose(),
					})));
				}
				else {
					selectionLifetime.clear();
					target.textContent = localize('studio.selection.unavailable', '无法核对选区。请确认编辑器与磁盘内容一致，选区不超过 24 KB。');
				}
			} catch {
				if (pending === cancellation) { invalidate(); }
			} finally {
				if (pending === cancellation) { stopChecking(); }
				if (button === dialog.ownerDocument.activeElement && !target.hidden) {
					(selection ? target : disclosure).scrollIntoView({ block: 'nearest' });
				}
			}
		};
		lifetime.add(dom.addDisposableListener(inspect, 'click', () => void expand(false)));
		lifetime.add(dom.addDisposableListener(compareSelection, 'click', () => void expand(true)));
		lifetime.add(watchTurnReadAccess(configuration, invalidate));
		lifetime.add(copies.onDidChangeDirty(copy => { if (workspace.isInsideWorkspace(copy.resource)) { invalidate(); } }));
		lifetime.add(files.onDidFilesChange(event => {
			if (stale) { return; }
			const root = workspace.getWorkspace().folders[0]?.uri;
			if (!root || !event.affects(root)) { return; }
			if (verifyRules && event.affects(URI.joinPath(root, '.ai-studio/rules'))) { invalidate(); return; }
			if (verifyRootRule && event.affects(URI.joinPath(root, agentRuleName))) { invalidate(); return; }
			if (event.affects(URI.joinPath(root, projectConfigPath)) && (verifySettings || verifyTemplate || verifyRules || verifyRootRule || verifySkills || verifyPersonalRule || verifyCommand && !userCommand || userMemoryBinding(readRecord()))) { invalidate(); return; }
			// The baseline explicitly excludes the workbench's own history and index.
			const internal = URI.joinPath(root, '.ai-studio');
			// A new detached worktree changes the common Git administration
			// directory. Only ignore bookkeeping while this specific selection
			// is approved. Changes to HEAD, refs, the index and files still count.
			const git = URI.joinPath(root, '.git');
			const registration = URI.joinPath(git, 'worktrees');
			if ([event.rawAdded, event.rawDeleted, event.rawUpdated].some(paths => paths.some(uri => {
				if (worktreeCreation && (extUriBiasedIgnorePathCase.isEqualOrParent(uri, registration)
					|| paths === event.rawUpdated && extUriBiasedIgnorePathCase.isEqual(uri, git))) { return false; }
				return extUriBiasedIgnorePathCase.isEqualOrParent(uri, root) && !extUriBiasedIgnorePathCase.isEqualOrParent(uri, internal)
					|| extUriBiasedIgnorePathCase.isEqualOrParent(root, uri);
			}))) { invalidate(); }
		}));
	}
	dialog.showModal();
	close.focus({ preventScroll: true });
	await check();
	await closed;
	return dismissed;
}
