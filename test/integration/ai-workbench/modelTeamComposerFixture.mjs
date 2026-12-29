/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createEditorServices } from '../../../src/vs/workbench/test/browser/componentFixtures/fixtureUtils.js';
import { installStudioTheme } from './studioComponentTheme.mjs';
import { mountApproval } from './modelTeamApprovalFixture.mjs';
import { registerChatFixtureServices } from '../../../src/vs/workbench/test/browser/componentFixtures/chat/chatFixtureUtils.js';
import { addDisposableListener } from '../../../src/vs/base/browser/dom.js';
import { Codicon } from '../../../src/vs/base/common/codicons.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { TrackedRangeStickiness } from '../../../src/vs/editor/common/model.js';
import { IActionWidgetService } from '../../../src/vs/platform/actionWidget/browser/actionWidget.js';
import { IMenuService, MenuId } from '../../../src/vs/platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../src/vs/platform/commands/common/commands.js';
import { IConfigurationService } from '../../../src/vs/platform/configuration/common/configuration.js';
import { IContextViewService } from '../../../src/vs/platform/contextview/browser/contextView.js';
import { ContextViewService } from '../../../src/vs/platform/contextview/browser/contextViewService.js';
import { getSingletonServiceDescriptors } from '../../../src/vs/platform/instantiation/common/extensions.js';
import { ILayoutService } from '../../../src/vs/platform/layout/browser/layoutService.js';
import { INotificationService } from '../../../src/vs/platform/notification/common/notification.js';
import { QuickInputService } from '../../../src/vs/platform/quickinput/browser/quickInputService.js';
import { IQuickInputService } from '../../../src/vs/platform/quickinput/common/quickInput.js';
import '../../../src/vs/platform/quickinput/browser/quickInputActions.js';
import { InMemoryStorageService, IStorageService } from '../../../src/vs/platform/storage/common/storage.js';
import { IChatWidgetService } from '../../../src/vs/workbench/contrib/chat/browser/chat.js';
import { ChatInputPart } from '../../../src/vs/workbench/contrib/chat/browser/widget/input/chatInputPart.js';
import { IChatService } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';
import { ChatAgentLocation } from '../../../src/vs/workbench/contrib/chat/common/constants.js';
import { ILanguageModelsService } from '../../../src/vs/workbench/contrib/chat/common/languageModels.js';
import { ILanguageModelsConfigurationService } from '../../../src/vs/workbench/contrib/chat/common/languageModelsConfiguration.js';
import { ChatModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { ChatViewModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatViewModel.js';
import { workspaceTeamModels } from '../../../src/vs/workbench/contrib/chat/common/workspaceTeamModels.js';
import { isStudioTeamDraft, studioTeamRoute } from '../../../src/vs/workbench/contrib/chat/common/chatService/studioTeamRoute.js';
import { bindRuleChat } from './modelTeamRuleChat.mjs';
import { ruleIntent } from '../../../src/vs/platform/ai/common/ruleRequest.js';
import { consumeTeamSubmission, rememberRuleQuestion, submissionMode, submissionRuleAnswer, takeTeamSubmission, watchTeamSubmission } from '../../../src/vs/workbench/contrib/chat/browser/widget/studioTeamSubmission.js';
import { resolveChatTurnModel } from '../../../src/vs/platform/ai/common/chatTurnModel.js';
import { splitTeamRules } from '../../../src/vs/platform/ai/common/teamAssignment.js';
import { createStudioModelTeam } from '../../../src/vs/workbench/contrib/aiChat/browser/studioModelTeam.js';
import { studioTeamMode } from '../../../src/vs/workbench/contrib/chat/common/studioTeamMode.js';
import { currentTeamBinding } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { matchesTeamRequest } from '../../../src/vs/platform/ai/common/teamCoordination.js';
import { IUserDataProfileService } from '../../../src/vs/workbench/services/userDataProfile/common/userDataProfile.js';
import '../../../src/vs/base/browser/ui/codicons/codicon/codicon.css';
import '../../../src/vs/workbench/contrib/studioShell/browser/media/studioShell.css';
import '../../../src/vs/workbench/contrib/chat/browser/widget/media/chat.css';
import { StudioChatSurface } from '../../../src/vs/workbench/contrib/aiChat/browser/studioChatSurface.js';
import { renderDelegationDetails } from '../../../src/vs/workbench/contrib/aiContextView/browser/studioDelegationDetails.js';
import { renderInputAttemptHeading, renderTaskInputChecks } from '../../../src/vs/workbench/contrib/aiContextView/browser/studioInputAttempt.js';
import '../../../src/vs/workbench/contrib/aiContextView/browser/media/inspector.css';

let current;

// The component fixtures use MockKeybindingService. Route the relevant keys
// to the registered production handlers, leaving all list edits to the widgets.
function bindKeys(root, services, input) {
	const menuKeys = { Escape: 'clearFilterCodeActionWidget', ArrowUp: 'selectPrevCodeAction', ArrowDown: 'selectNextCodeAction', Enter: 'acceptSelectedCodeAction' };
	const pickerKeys = { Escape: 'quickInput.hide', ArrowUp: 'quickInput.previous', ArrowDown: 'quickInput.next', Enter: 'quickInput.accept', ' ': 'quickInput.toggleCheckbox' };
	return addDisposableListener(root, 'keydown', event => {
		if (event.isComposing) { return; }
		if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z' && input.inputEditor.hasTextFocus()) {
			event.preventDefault();
			const model = input.inputEditor.getModel();
			void (event.shiftKey ? model.redo() : model.undo());
			return;
		}
		const picker = event.target.closest('.quick-input-widget');
		const action = event.target.closest('.action-widget');
		if (!picker && !action || event.key === ' ' && event.target.matches('input, textarea')) { return; }
		const command = (picker ? pickerKeys : menuKeys)[event.key];
		if (!command) { return; }
		event.preventDefault();
		event.stopPropagation();
		services.invokeFunction(CommandsRegistry.getCommand(command).handler);
	}, true);
}

function pausedAgent(model, team, store) {
	const changed = store.add(new Emitter());
	const request = model.addRequest({ text: '调研登录请求', parts: [] }, { variables: [] }, 0);
	const control = new AgentExecution(model.sessionResource.toString(), request.id, () => changed.fire(), false, team);
	const delivered = [];
	current.execution = () => ({ state: control.snapshot.state, readOnly: control.snapshot.readOnly, delivered });
	current.cancel = () => control.stop();
	return {
		status: 'running', onDidChangeExecution: changed.event, onDidChangeStatus: Event.None,
		get execution() { return control.snapshot; },
		pause(id) {
			if (!control.pause(id)) { return false; }
			void control.checkpoint(new AbortController().signal);
			return true;
		},
		resume(id, update) {
			if (!control.resume(id, update)) { return false; }
			control.appendSupplements(delivered, delivered.length);
			return true;
		},
	};
}

export function currentExecution() { return current.execution(); }

export function showExecution(visible) { current.show(visible); }

export async function mount({ dark = false, contrast = false, width = 560, count = 3, selected, project = 'AI Studio', longName, zoom = 1, running, ruleChat } = {}) {
	dispose();
	const root = document.getElementById('root');
	const store = new DisposableStore();
	const messages = [];
	current = { root, store, messages };
	const theme = await installStudioTheme(root, store, dark, contrast);
	document.body.style.margin = '0';
	root.style.cssText = 'position: relative; background: var(--vscode-editor-background); color: var(--vscode-foreground);';
	root.style.zoom = zoom;
	root.style.width = 100 / zoom + 'vw';
	root.style.height = 100 / zoom + 'vh';
	const editor = root.appendChild(document.createElement('div'));
	editor.style.cssText = 'margin: auto; max-width: 100%; width: ' + width + 'px;';
	const session = document.createElement('div');
	session.className = 'interactive-session';

	const names = Array.from({ length: count }, (_, i) => ['Claude', 'GPT', 'Gemini'][i] ?? 'Model' + (i + 1));
	if (longName && count >= 3) { names[2] = longName; }
	const primary = names[2] ?? names[0];
	const groups = names.map((name, index) => ({
		name, vendor: 'ai-studio', settings: { [name]: {
			apiType: name === 'Claude' ? 'anthropic' : 'openai', modelId: name.toLowerCase(), endpoint: 'https://fixture-' + index + '.invalid/v1',
		} },
	}));
	const metadata = new Map(names.map(name => ['ai-studio:' + name, {
		id: name, name, family: name.toLowerCase(), vendor: 'ai-studio', version: '1',
		isDefaultForLocation: { [ChatAgentLocation.Chat]: name === primary }, isUserSelectable: true,
		maxInputTokens: 8192, maxOutputTokens: 1024, capabilities: { agentMode: true, toolCalling: true },
	}]));
	const dimensions = () => ({ width: root.clientWidth, height: root.clientHeight });
	const offset = { top: 0, quickPickTop: 8 };
	const folder = { uri: URI.file('/fixture'), index: 0, name: 'fixture' };
	const services = createEditorServices(store, {
		colorTheme: theme,
		additionalServices(reg) {
			registerChatFixtureServices(reg);
			reg.definePartialInstance(ICommandService, {
				onWillExecuteCommand: Event.None, onDidExecuteCommand: Event.None,
				async executeCommand(id, ...args) {
					return services.invokeFunction(CommandsRegistry.getCommand(id).handler, ...args);
				},
			});
			reg.definePartialInstance(ILayoutService, {
				mainContainer: root, activeContainer: root, getContainer: () => root,
				get mainContainerDimension() { return dimensions(); }, get activeContainerDimension() { return dimensions(); },
				mainContainerOffset: offset, activeContainerOffset: offset, focus: () => current?.input?.focus(),
				onDidLayoutContainer: Event.None, onDidLayoutActiveContainer: Event.None, onDidChangeActiveContainer: Event.None,
			});
			// The action widget's implementation is registered, but not exported.
			reg.define(IActionWidgetService, getSingletonServiceDescriptors().find(([id]) => id === IActionWidgetService)[1].ctor);
			reg.define(IContextViewService, ContextViewService);
			reg.define(IQuickInputService, QuickInputService);
			reg.define(IStorageService, InMemoryStorageService);
			reg.definePartialInstance(IWorkspaceContextService, {
				getWorkspace: () => ({ id: 'fixture', folders: [folder] }), onDidChangeWorkspaceFolders: Event.None,
				getWorkspaceFolder: uri => uri.scheme === 'file' && (uri.path === '/fixture' || uri.path.startsWith('/fixture/')) ? folder : null,
				onDidChangeWorkbenchState: Event.None, onDidChangeWorkspaceName: Event.None,
			});
			reg.definePartialInstance(IWorkspaceTrustManagementService, { isWorkspaceTrusted: () => true, onDidChangeTrust: Event.None });
			reg.definePartialInstance(IUserDataProfileService, { currentProfile: { id: 'composer-fixture' }, onDidChangeCurrentProfile: Event.None });
			reg.definePartialInstance(ILanguageModelsConfigurationService, { getLanguageModelsProviderGroups: () => groups, onDidChangeLanguageModelGroups: Event.None });
			reg.definePartialInstance(ILanguageModelsService, {
				onDidChangeLanguageModels: Event.None, onDidChangeModelVisibility: Event.None,
				getLanguageModelIds: () => [...metadata.keys()], lookupLanguageModel: id => metadata.get(id), isModelHidden: () => false,
				getVendors: () => [{ vendor: 'ai-studio' }], hasResolvedVendor: () => true,
			});
		},
	});
	if (selected !== undefined) {
		const workspace = services.invokeFunction(workspaceTeamModels);
		const { all } = workspace.catalog();
		workspace.save(selected.map(name => {
			const choice = all.find(model => model.name === name);
			if (!choice) { throw new Error('Unknown fixture model ' + name); }
			return choice.id;
		}));
	}
	services.get(INotificationService).info = message => messages.push(String(message));
	const config = services.get(IConfigurationService);
	config.updateValue = async (key, value) => {
		await config.setUserConfiguration(key, value);
		config.onDidChangeConfigurationEmitter.fire({ affectsConfiguration: section => section === key || key.startsWith(section + '.') });
	};
	if (primary) {
		const group = groups.find(item => item.name === primary);
		const { modelId, endpoint, apiType } = group.settings[primary];
		await config.setUserConfiguration('ai', { modelName: primary, modelId, apiBase: endpoint, apiType });
	}
	const menus = services.get(IMenuService);
	menus.addItem(MenuId.ChatInput, { command: { id: 'workbench.action.chat.attachContext', title: '添加上下文', icon: Codicon.add }, group: 'navigation' });
	menus.addItem(MenuId.ChatInput, { command: { id: 'workbench.action.chat.openModelPicker', title: '选择模型' }, group: 'navigation' });
	menus.addItem(MenuId.ChatInput, { command: { id: 'workbench.action.chat.configureTools', title: '配置工具' }, group: 'tools' });
	const submitCommand = 'workbench.action.chat.submit';
	menus.addItem(MenuId.ChatExecute, { command: { id: submitCommand, title: '发送', icon: Codicon.arrowUp }, group: 'navigation' });
	const location = ChatAgentLocation.Chat;
	const model = store.add(services.createInstance(ChatModel, undefined, { initialLocation: location, canUseTools: true }));
	services.get(IChatService).addSession(model);
	const viewModel = store.add(services.createInstance(ChatViewModel, model, undefined));
	const agent = running ? pausedAgent(model, running === 'team', store) : { onDidChangeExecution: Event.None, onDidChangeStatus: Event.None };
	const input = store.add(services.createInstance(ChatInputPart, location, {
		renderFollowups: false, renderInputToolbarBelowInput: false, renderWorkingSet: false,
		menus: { executeToolbar: MenuId.ChatExecute, telemetrySource: 'fixture' }, widgetViewKindTag: 'editor', inputEditorMinLines: 2,
	}, {
		overlayBackground: 'var(--vscode-editor-background)', listForeground: 'var(--vscode-foreground)', listBackground: 'var(--vscode-editor-background)',
	}, false));
	// Mount the production welcome screen and its native toolbar alongside the
	// editor. The in-memory host stops submit at the local authorization boundary.
	const shown = store.add(new Emitter());
	const hidden = store.add(new Emitter());
	const widget = {
		domNode: session, viewModel, location, onDidChangeViewModel: Event.None, viewContext: {}, contribs: [], input, inputPart: input,
		onDidChangeEmptyState: Event.None, onDidShow: shown.event, onDidHide: hidden.event, visible: true, isEmpty: () => !running,
		render(thread) { thread.appendChild(session); input.render(session, '', this); },
		layout(_height, width) { input.layout(width); },
		get inputEditor() { return input.inputEditor; },
		getInput: () => input.inputEditor.getValue(), focusInput: () => input.focus(),
	};
	services.get(IChatWidgetService).getAllWidgets = () => [widget];
	current.show = visible => {
		widget.visible = visible;
		(visible ? shown : hidden).fire();
	};
	current.input = input;
	const surface = store.add(new StudioChatSurface(editor, widget, config, services.get(ICommandService), services.get(IWorkspaceContextService),
		{ getWorkspaceLabel: () => project }, { connectionState: primary ? 'configured' : 'unconfigured', onDidChangeConnectionState: Event.None },
		agent, {}, { list: () => [], onDidChange: Event.None },
		{ onDidDisposeSession: Event.None }));
	current.layout = () => surface.layout(editor.clientHeight, editor.clientWidth);
	store.add(bindKeys(root, services, input));
	const mode = services.invokeFunction(studioTeamMode);
	const service = services.invokeFunction(createStudioModelTeam);
	const other = store.add(services.createInstance(ChatModel, undefined, { initialLocation: location, canUseTools: true }));
	services.get(IChatService).addSession(other);
	current.other = () => mode.read(other.sessionResource).enabled;
	current.restrict = () => services.invokeFunction(workspaceTeamModels).save([]);
	store.add(watchTeamSubmission(widget, mode));
	if (ruleChat) { current.ruleChat = await bindRuleChat(services, widget, model, config, store); }
	// Stop at the last local check before dispatch. The host never contacts
	// a model and no production send handler is registered in this fixture.
	const submit = () => {
		const submission = takeTeamSubmission(widget);
		if (!submission) { return; }
		const text = widget.getInput();
		const uri = viewModel.sessionResource;
		const agent = { id: 'ai-studio.chat', isCore: true };
		const route = studioTeamRoute(uri, location, agent, { studioTeamSubmission: submission });
		const identifier = input.currentLanguageModel;
		const turn = resolveChatTurnModel(config, groups, 'project-override', false, { identifier, metadata: metadata.get(identifier) });
		if (current.ruleChat) {
			current.submitted = current.ruleChat.submit(text, submission, identifier);
			return;
		}
		const grant = submissionMode(submission);
		const answer = submissionRuleAnswer(submission);
		current.submitted = (async () => {
			if (!answer && !grant && !isStudioTeamDraft(text, () => groups) || !route?.options.noCommandDetection || route.options.agentIdSilent !== agent.id
				|| !turn || !consumeTeamSubmission(submission, uri.toString(), text)
				|| consumeTeamSubmission(submission, uri.toString(), text)) { throw new Error('Unverified submission ' + identifier); }
			const rule = answer?.request || ruleIntent(text);
			if (answer || rule?.pendingRule) {
				const request = model.addRequest({ text, parts: [] }, { variables: [] }, 0);
				if (answer && (!answer.current(model, request.id) || answer.current(undefined, request.id) || answer.current(model, 'unrelated'))) {
					throw new Error('Unbound rule reply');
				}
				if (rule.pendingRule && !rememberRuleQuestion(model, request.id, text, () => identifier === input.currentLanguageModel)) { throw new Error('No scoped grant'); }
				model.setResponse(request, { metadata: { studioRuleChange: true } });
				request.response.complete();
			}
			if (rule) { return { rule, model: turn.selection.modelId, teamGrant: !!grant }; }
			const fail = () => { throw new Error('Unexpected preset or manual assignment required'); };
			const currentName = config.getValue('ai.modelName');
			const roles = grant && service.planRoles(text, grant);
			if (roles) { return { roles }; }
			const plan = await service.fromChat(text, true, fail, grant);
			const team = plan.bind(store);
			current.signal = currentTeamBinding(team[0].route).signal;
			if (!matchesTeamRequest(text, team, plan.pipeline, plan.coordination, currentName)) { throw new Error('Incorrect participants'); }
			return { model: turn.selection.modelId, participants: team.map(item => item.label.model), rules: splitTeamRules(text).rules,
				...(grant && plan.pipeline && { pipeline: plan.pipeline }),
				...(grant && { roles: team.map(item => item.label.role), dynamic: !plan.pipeline && !plan.coordination }) };
		})().catch(error => ({ error: error.message }));
	};
	store.add(CommandsRegistry.registerCommand(submitCommand, submit));
	store.add(CommandsRegistry.registerCommand('aiStudio.settings.open', (_, section) => { current.settings = section; }));
	store.add(CommandsRegistry.registerCommand('workbench.action.chat.attachContext', () => { current.attached = true; }));
	store.add(addDisposableListener(session, 'keydown', event => {
		if (event.key !== 'Enter' || event.shiftKey || !input.inputEditor.hasTextFocus()) { return; }
		event.preventDefault();
		event.stopPropagation();
		submit();
	}, true));
	current.layout();
	await document.fonts.ready;
	await new Promise(resolve => requestAnimationFrame(resolve));
	current.layout();
	input.focus();
}

export function ruleChatState(cancel) {
	if (cancel) { current.ruleChat.cancel(); }
	return current.ruleChat.status();
}

export function interruptRule(kind) {
	return current.ruleChat.interrupt(kind);
}

export function submitted() {
	return current.submitted;
}

export function resetDraft() {
	current.submitted = undefined;
	current.input.inputEditor.setValue('');
	current.input.focus();
}

export function restrict() {
	current.restrict();
}

export function modeState() {
	return { other: current.other(), aborted: current.signal?.aborted, settings: current.settings, attached: current.attached };
}

// Let Monaco track the range through insertions and undo at both boundaries.
export function trackReference(text) {
	const editor = current.input.inputEditor;
	const model = editor.getModel();
	const index = model.getValue().indexOf(text);
	if (!text || index < 0) { throw new Error('The reference must occur in the draft'); }
	current.reference ??= editor.createDecorationsCollection();
	current.reference.set([{
		range: Range.fromPositions(model.getPositionAt(index), model.getPositionAt(index + text.length)),
		options: { description: 'composer-reference', stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges },
	}]);
}

export function state() {
	const { input, messages } = current;
	const editor = input.inputEditor;
	const { lineNumber, column } = editor.getPosition();
	const range = current.reference?.getRange(0);
	return {
		value: editor.getValue(), focused: editor.hasTextFocus(), selected: input.selectedLanguageModel.get()?.metadata.name ?? '',
		lineNumber, column, version: editor.getModel().getVersionId(), messages: [...messages],
		reference: range ? editor.getModel().getValueInRange(range) : undefined,
	};
}

export async function mountMemberTasks({ dark, contrast, zoom, long }) {
	dispose();
	const root = document.getElementById('root');
	const store = new DisposableStore();
	current = { root, store };
	await installStudioTheme(root, store, dark, contrast);
	root.style.cssText = 'background: var(--vscode-sideBar-background, var(--vscode-editor-background)); color: var(--vscode-foreground);';
	root.style.zoom = zoom;
	root.style.height = 100 / zoom + 'vh';
	const inspector = root.appendChild(document.createElement('section'));
	inspector.className = 'studio-inspector studio-advanced';
	const body = inspector.appendChild(document.createElement('div'));
	body.className = 'studio-inspector-body';
	const expanded = new Set();
	const member = { role: '后端', model: long ? 'Claude-Development-Application-Server' : 'Claude', modelId: 'example-api', apiType: 'anthropic' };
	const base = { sessionId: 'here', requestId: 'now', member, retryable: false, dependsOn: [], messages: 0, type: 'general-purpose' };
	const children = [
		{ ...base, id: 'scan', name: '接口调研', description: '核对现有限流逻辑', status: 'completed', toolCalls: 3, type: 'Explore', text: '接口返回 429，保留 Retry-After。' },
		{ ...base, id: 'update', name: long ? 'updateSignInThrottleWhenRetryAfterIsMissing' : '调整限流逻辑', status: 'completed', toolCalls: 2, dependsOn: ['接口调研'], text: '已保留旧接口。' },
		{ ...base, id: 'test', name: '回归测试', description: '验证登录失败与重试', status: 'running', type: 'verification', dependsOn: ['调整限流逻辑'] },
		{ ...base, id: 'other', name: '跨会话任务', sessionId: 'elsewhere', status: 'completed' },
	];
	current.renderTasks = state => {
		const focused = document.activeElement?.dataset.focus;
		const focusable = new Map();
		const failed = state === 'failed';
		const complete = state === 'complete' || state === 'combined';
		const teamVerificationUnconfirmed = state === 'inspection' || state === 'indirect';
		const teamCommandNotRun = state === 'unsaved' ? 'test' : state === 'unavailable' ? 'command' : undefined;
		const status = failed || teamCommandNotRun || teamVerificationUnconfirmed ? 'error' : complete ? 'completed' : 'running';
		children[2] = { ...children[2], status, teamCommandNotRun, teamVerificationUnconfirmed, toolCalls: status === 'error' ? 1 : complete ? 3 : undefined,
			commands: teamVerificationUnconfirmed ? [{ kind: state === 'inspection' ? 'inspection' : 'command', exitCode: 0 }]
				: failed ? [{ kind: 'test', exitCode: 1 }] : complete ? [
				{ kind: 'inspection', exitCode: 0 }, { kind: 'command', exitCode: 0 }, { kind: 'test', exitCode: 0 },
			] : undefined,
			text: failed ? '测试失败。\n收到 <error> 标记。' : complete ? '验证完毕。'
				: state === 'inspection' ? '只查询了信息，未执行验证命令。'
				: state === 'indirect' ? '退出码只代表整条命令，请单独运行验证命令。'
				: teamCommandNotRun === 'test' ? '测试未运行 · 本轮有未保存的团队改动，请保存后再验证。'
				: teamCommandNotRun ? '命令未运行 · 沙箱不可用。' : undefined };
		body.replaceChildren();
		const row = body.appendChild(document.createElement('div'));
		row.className = 'studio-subtask studio-delegation';
		row.dataset.status = status;
		const direct = state === 'direct' || state === 'combined';
		renderDelegationDetails(row, { ...base, memberTask: 2, id: 'owner', name: '登录接口', status, teamCommandNotRun, teamVerificationUnconfirmed,
			...(direct && { status: 'completed', commands: [{ kind: 'test', exitCode: 0 }], text: '已运行登录测试。' }),
			children: state === 'direct' ? [] : children },
			'delegation:owner', state === 'paused', expanded, focusable);
		focusable.get(focused)?.focus();
	};
	current.renderTasks('running');
}

export function updateMemberTasks(state) { current.renderTasks(state); }

export function showTeamInputs() {
	const root = current.root.querySelector('.studio-inspector-body');
	root.replaceChildren();
	const base = { stage: 'response', status: 200, purpose: 'chat', messages: 3, images: 0, tools: 4, toolResults: 1 };
	const memberTools = { v: 1, definitions: ['a', 'b', 'c', 'd'].map(value => value.repeat(64)) };
	for (const entry of [
		{ sequence: 1 },
		{ sequence: 2, delegate: 1, memberTask: 1, memberTools, memberRules: { scope: 'global', state: 'included' }, pauseUpdate: { first: 1, last: 1, state: 'included' } },
		{ sequence: 3, delegate: 2, memberTask: 2, memberTools: { ...memberTools, commands: 'e'.repeat(64) },
			memberRules: { scope: 'project', state: 'included' }, sharedRules: 'unverified', pauseUpdate: { first: 1, last: 2, state: 'unverified' } },
		{ sequence: 4, delegate: 4, memberTask: 2, memberChild: 1, memberTools, stage: 'submitted', cancelled: true, memberRules: { scope: 'all', state: 'included' }, sharedRules: 'included', pauseUpdate: { first: 2, last: 2, state: 'included' } },
		{ sequence: 5, delegate: 3, memberTask: 1, memberChild: 1, purpose: 'summary' },
		{ sequence: 6, delegate: 5 },
		{ sequence: 7, pauseUpdate: { first: 1, last: 2, state: 'included' } },
	]) {
		const row = root.appendChild(document.createElement('details'));
		row.className = 'studio-input-attempt';
		const header = row.appendChild(document.createElement('summary'));
		renderInputAttemptHeading(header, { ...base, ...entry });
		const body = row.appendChild(document.createElement('div'));
		body.className = 'studio-request-detail';
		renderTaskInputChecks(body, { ...base, ...entry });
	}
}

export async function startApproval(options) {
	dispose();
	current = { root: document.getElementById('root'), store: new DisposableStore() };
	await mountApproval(current, options);
	await document.fonts.ready;
	await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	if (current.error) { throw new Error(current.error); }
}

export function approvalResult(action) {
	if (action === 'duplicate') { return current.duplicate(); }
	if (action === 'expire') { current.expire(); return; }
	if (action === 'cancel') { current.cancel(); }
	return current.result.then(allowed => ({ allowed, ...current.inspect() }));
}

export function dispose() {
	if (!current) { return; }
	const { root, store } = current;
	current.cancel?.();
	current = undefined;
	store.dispose();
	root.replaceChildren();
	root.className = '';
	root.removeAttribute('style');
}
