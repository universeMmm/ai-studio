/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { ExpectedError } from '../../../../base/common/errors.js';
import { Emitter } from '../../../../base/common/event.js';
import { StringSHA1 } from '../../../../base/common/hash.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { loadAgentInstructions } from '../../../../platform/ai/browser/aiContextService.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { resolveTurnProject } from '../../../../platform/ai/browser/projectConfiguration.js';
import { IProjectMemoryService } from '../../../../platform/ai/browser/projectMemoryService.js';
import { AgentExecution } from '../../../../platform/ai/common/agentExecution.js';
import { getUserAIConfiguration } from '../../../../platform/ai/common/aiSecurityConfiguration.js';
import type { ModelWindow, SubAgentResult } from '../../../../platform/ai/common/aiTypes.js';
import { BackgroundTaskRegistry, type BackgroundRoute, type BackgroundSeed, type BackgroundWorker } from '../../../../platform/ai/common/backgroundTaskRegistry.js';
import { IStudioBackgroundTasks, type BackgroundOwner, type BackgroundTask, type BackgroundTaskTools, type BackgroundTurn } from '../../../../platform/ai/common/backgroundTasks.js';
import { resolveProjectModel, type ProjectModelRoute } from '../../../../platform/ai/common/projectModel.js';
import { includesGlobalRules, type RuleScope } from '../../../../platform/ai/common/ruleFiles.js';
import { sessionRuleSnapshot } from '../../chat/common/chatService/studioSessionRules.js';
import { IStudioArtifacts } from '../../../../platform/ai/common/studioArtifacts.js';
import { ISubAgentManager } from '../../../../platform/ai/common/subAgentManager.js';
import { getToolRule, resolveConfiguredToolPolicy, toolPermissionsSetting } from '../../../../platform/ai/common/toolPermissions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IDiffStore } from '../../aiDiffApply/browser/diffStore.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatMultiDiffData, IChatService } from '../../chat/common/chatService/chatService.js';
import { ILanguageModelsConfigurationService } from '../../chat/common/languageModelsConfiguration.js';
import { studioTurnChanges } from './studioTurnChanges.js';

function fingerprint(value: unknown): string {
	const hash = new StringSHA1();
	hash.update(JSON.stringify(value));
	return hash.digest();
}

interface RunContext {
	readonly connection?: object;
	readonly modelWindow?: ModelWindow;
	readonly projectModel?: ProjectModelRoute;
	readonly instructions?: string;
	readonly ruleScope?: RuleScope;
}

function unavailable(): ExpectedError {
	return new ExpectedError('原会话、项目或后台任务已不可用。');
}

/** A workspace-scoped owner outlives a foreground turn and every individual chat view. */
export class StudioBackgroundTaskService extends Disposable implements IStudioBackgroundTasks {
	declare readonly _serviceBrand: undefined;
	private registry: BackgroundTaskRegistry;
	private readonly profileStore = this._register(new DisposableStore());
	private readonly restarting = new Set<string>();
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;

	constructor(
		@IStorageService private readonly storage: IStorageService,
		@IUserDataProfileService private readonly profiles: IUserDataProfileService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IChatService private readonly chat: IChatService,
		@IChatWidgetService private readonly widgets: IChatWidgetService,
		@IFileService private readonly files: IFileService,
		@ILogService private readonly log: ILogService,
		@IAIModelService private readonly models: IAIModelService,
		@ILanguageModelsConfigurationService private readonly groups: ILanguageModelsConfigurationService,
		@ISubAgentManager private readonly agents: ISubAgentManager,
		@IProjectMemoryService private readonly memories: IProjectMemoryService,
		@IDiffStore private readonly diffs: IDiffStore,
		@IStudioArtifacts private readonly artifacts: IStudioArtifacts,
	) {
		super();
		const openProfile = () => {
			const key = 'aiStudio.background.v1.' + profiles.currentProfile.id;
			const registry = this.profileStore.add(new BackgroundTaskRegistry(storage.getObject(key, StorageScope.WORKSPACE),
				state => storage.store(key, state, StorageScope.WORKSPACE, StorageTarget.MACHINE),
				() => this.log.error('[AI Studio] 后台任务记录保存失败。')));
			this.profileStore.add(registry.onDidChange(() => this.changed.fire()));
			return registry;
		};
		this.registry = openProfile();
		this._register(chat.onDidDisposeSession(e => {
			for (const resource of e.sessionResources) {
				if (chat.isLocalSessionDeleted?.(resource)) { this.forgetSession(resource.toString()); }
			}
		}));
		this._register(workspace.onDidChangeWorkspaceFolders(() => this.registry.stopAll()));
		this._register(trust.onDidChangeTrust(() => this.registry.stopAll()));
		this._register(profiles.onDidChangeCurrentProfile(() => {
			// The renderer may survive a profile switch. Invalidate callbacks before
			// opening the next profile, even if both profiles use the same model.
			this.profileStore.clear();
			this.registry = openProfile();
			this.changed.fire();
		}));
	}

	private workspaceKey(): string {
		const { id, folders } = this.workspace.getWorkspace();
		return fingerprint([id, folders.map(f => [f.name, f.uri.toString()])]);
	}

	private source() {
		const type = this.models.currentProviderId;
		const endpoint = getUserAIConfiguration<string>(this.configuration, 'ai.apiBase', '');
		return { provider: type === 'extension' ? endpoint : type, connection: fingerprint([type, endpoint]) };
	}

	private parent(owner: Pick<BackgroundOwner, 'sessionId' | 'requestId'>) {
		const resource = URI.parse(owner.sessionId);
		if (this.chat.isLocalSessionDeleted?.(resource)) { return undefined; }
		const model = this.chat.getSession(resource);
		const request = model?.getRequests().find(request => request.id === owner.requestId);
		return request && !request.shouldBeRemovedOnSend && !request.shouldBeBlocked.get()
			&& !request.response?.shouldBeBlocked.get() ? model : undefined;
	}

	private active(owner: BackgroundOwner): boolean {
		return this.widgets.lastFocusedWidget?.viewModel?.sessionResource.toString() === owner.sessionId && !!this.parent(owner);
	}

	list(sessionId: string): readonly BackgroundTask[] {
		return this.registry.list(sessionId);
	}

	collect(owner: BackgroundOwner): boolean {
		return this.active(owner) && this.registry.collect(owner);
	}

	answer(owner: BackgroundOwner, approvalId: string, answer: string): boolean {
		return this.active(owner) && this.trust.isWorkspaceTrusted() && this.registry.answer(owner, approvalId, answer);
	}

	review(owner: BackgroundOwner, approvalId: string): Promise<boolean> {
		return this.registry.review(owner, approvalId, () => this.active(owner) && this.trust.isWorkspaceTrusted());
	}

	stop(owner: BackgroundOwner): boolean {
		return this.active(owner) && this.registry.stop(owner);
	}

	forgetSession(sessionId: string): void { this.registry.forgetSession(sessionId); }

	bind(turn: BackgroundTurn): BackgroundTaskTools | undefined {
		if (!turn.project.trusted || !this.trust.isWorkspaceTrusted() || !this.workspace.getWorkspace().folders.length) { return undefined; }
		const { sessionId, requestId, control, project } = turn;
		const registry = this.registry;
		const source = this.source();
		const workspace = this.workspaceKey();
		const model = turn.projectModel?.modelId ?? this.models.currentModelId;
		const check = (name: string) => {
			turn.signal.throwIfAborted();
			if (registry !== this.registry || !this.trust.isWorkspaceTrusted() || !this.parent(turn) || !control.permits(name) || control.interruptSignal.aborted
				|| turn.connection !== this.models.connection || workspace !== this.workspaceKey() || getToolRule(this.configuration, name) === 'deny') {
				throw unavailable();
			}
		};
		return {
			start: config => {
				check('Agent');
				if (!config.delegationId || !config.run_in_background || config.mode !== 'default' || config.cwd
					|| config.isolation !== undefined && config.isolation !== 'worktree') { throw unavailable(); }
				const route: BackgroundRoute = {
					workspace, connection: source.connection, restricted: !!project.restrictRoot, root: project.root?.toString(),
					target: project.target?.toString(), disabled: [...(project.config?.disabledTools ?? [])], isolated: config.isolation === 'worktree',
				};
				return this.launch({
					sessionId, requestId, id: config.delegationId, type: config.subagent_type, name: config.name || config.subagent_type,
					prompt: config.prompt || config.description, description: config.description, provider: source.provider, model,
				}, route, {
					modelWindow: turn.modelWindow, projectModel: turn.projectModel, connection: turn.connection,
					instructions: control.projectInstructions, ruleScope: control.ruleScope,
				});
			},
			query: async (id, action, timeoutMs = 10000) => {
				check('BackgroundTask');
				const task = this.list(sessionId).find(task => task.id === id);
				if (!task || !this.parent(task)) { throw unavailable(); }
				const entry = this.registry.find(task);
				if (!entry || entry.route.workspace !== workspace || entry.route.connection !== source.connection
					|| task.model !== model || entry.route.root !== project.root?.toString()) { throw unavailable(); }
				if (action === 'stop') { this.registry.stop(task); }
				const result = action === 'wait' ? await this.registry.wait(task, timeoutMs, turn.signal) : this.registry.find(task)?.task;
				check('BackgroundTask');
				if (!result || !this.parent(result)) { throw unavailable(); }
				// Worktree retention paths are for the owner in the desktop, never tool output.
				return result.cwd && entry.route.isolated && result.text
					? { ...result, text: result.text.replaceAll(result.cwd, '[独立工作树]') } : result;
			},
		};
	}

	private canUseGlobalRule(disabled: readonly string[]): boolean {
		return this.trust.isWorkspaceTrusted() && !disabled.includes('read_file')
			&& resolveConfiguredToolPolicy(this.configuration, 'read_file') === 'allow';
	}

	private launch(seed: BackgroundSeed, route: BackgroundRoute, ctx: RunContext): BackgroundTask {
		const max = getUserAIConfiguration<number>(this.configuration, 'ai.agent.maxSubAgents', 3);
		if (this.registry.running >= Math.max(1, Math.min(16, Number.isInteger(max) ? max : 3))) {
			throw new ExpectedError('已达到后台任务数量上限，请等待现有任务结束。');
		}
		if (!this.parent(seed) || !this.trust.isWorkspaceTrusted() || route.workspace !== this.workspaceKey() || route.disabled.includes('Agent')
			|| getToolRule(this.configuration, 'Agent') === 'deny' || includesGlobalRules(ctx.ruleScope) && !this.canUseGlobalRule(route.disabled)) { throw unavailable(); }
		if (ctx.connection !== this.models.connection || route.connection !== this.source().connection
			|| seed.model !== (ctx.projectModel?.modelId ?? this.models.currentModelId) || this.models.connectionState !== 'configured') {
			throw new ExpectedError('请先连接原模型和提供方，核对后再发起。');
		}
		return this.registry.start(seed, route, worker => this.run(seed, route, ctx, worker));
	}

	private async run(seed: BackgroundSeed, route: BackgroundRoute, ctx: RunContext, worker: BackgroundWorker): Promise<SubAgentResult> {
		const owner = this.parent(seed);
		if (!owner || worker.signal.aborted || includesGlobalRules(ctx.ruleScope) && !this.canUseGlobalRule(route.disabled)) { throw unavailable(); }
		const control = new AgentExecution(seed.sessionId, seed.requestId, () => {});
		control.restrictTools(route.disabled);
		if (route.restricted && route.root) { control.restrictProject(URI.parse(route.root)); }
		if (ctx.instructions) { control.setProjectInstructions(ctx.instructions, ctx.ruleScope); }
		const stop = () => control.stop();
		const subscriptions = new DisposableStore();
		const registry = this.registry;
		worker.signal.addEventListener('abort', stop, { once: true });
		try {
			const session = this.chat.acquireExistingSession(owner.sessionResource, 'AI Studio background task');
			if (!session) { throw unavailable(); }
			subscriptions.add(session);
			subscriptions.add(owner.onDidChange(e => {
				if (e.kind === 'removeRequest' && e.requestId === seed.requestId) { this.registry.stop(seed); }
			}));
			subscriptions.add(this.configuration.onDidChangeConfiguration(e => {
				if (e.affectsConfiguration(toolPermissionsSetting) && (getToolRule(this.configuration, 'Agent') === 'deny'
					|| includesGlobalRules(ctx.ruleScope) && !this.canUseGlobalRule(route.disabled))) { this.registry.stop(seed); }
			}));
			subscriptions.add(this.models.onDidChangeConnectionState(() => {
				if (ctx.connection !== this.models.connection) { this.registry.stop(seed); }
			}));
			const [result] = await this.agents.execute([{
				delegationId: seed.id, name: seed.name, description: seed.description, prompt: seed.prompt,
				mode: 'default', run_in_background: true, subagent_type: seed.type, isolation: route.isolated ? 'worktree' : undefined,
			}], {
				sessionId: seed.sessionId, requestId: seed.requestId, signal: worker.signal, control,
				artifacts: this.artifacts.beginTurn(seed.sessionId, seed.requestId),
				projectModel: ctx.projectModel, modelWindow: ctx.modelWindow, connection: ctx.connection,
				background: {
					progress: worker.progress,
					onReview: async (path, show, signal) => await worker.approve({ kind: 'review', path }, signal, show) === 'allow-once',
				},
				onDelegateStarted: (_id, _name, cwd) => { if (cwd) { worker.started(cwd); } },
				onCommittedEdit: hunk => {
					worker.committed(hunk.id);
					if (registry !== this.registry || !registry.find(seed) || this.parent(seed) !== owner) { return; }
					const response = owner.getRequests().find(request => request.id === seed.requestId)?.response;
					response?.updateContent(new ChatMultiDiffData({
						collapsed: false, multiDiffData: studioTurnChanges(this.diffs, seed.sessionId, seed.requestId),
					}));
				},
				approve: async (command, cwd, signal, scope) => !!scope && await worker.approve({ kind: 'command', command, cwd, scope }, signal) === 'allow-once',
				approveDelete: async (_id, target, signal) => await worker.approve({ kind: 'delete', target }, signal) === 'allow-once',
				confirmTool: question => worker.approve({ kind: 'question', question }),
			});
			return result;
		} finally {
			worker.signal.removeEventListener('abort', stop);
			subscriptions.dispose();
		}
	}

	async restart(owner: BackgroundOwner): Promise<BackgroundTask> {
		const entry = this.registry.find(owner);
		if (!entry || !['interrupted', 'cancelled', 'failed'].includes(entry.task.status) || !this.active(owner)
			|| this.restarting.has(owner.id) || !this.trust.isWorkspaceTrusted() || entry.route.workspace !== this.workspaceKey()) { throw unavailable(); }
		const { route, task } = entry;
		this.restarting.add(task.id);
		try {
			const connection = this.models.connection;
			const folders = this.workspace.getWorkspace().folders;
			const original = route.target ?? route.root;
			const project = await resolveTurnProject({
				files: this.files, workspace: this.workspace, token: CancellationToken.None, trusted: true,
				attachments: original ? [URI.parse(original)] : [], instruction: '',
				hasProjectMemory: root => this.memories.has(root).catch(() => true),
				choose: async () => undefined,
			});
			if (!project || project.root?.toString() !== route.root || (route.target && project.target?.toString() !== route.target)) {
				throw new ExpectedError('原项目范围已变化，请从主会话重新选择项目。');
			}
			const disabled = [...new Set([...route.disabled, ...(project.config?.disabledTools ?? [])])];
			const { instructions, ruleScope } = await loadAgentInstructions(this.files, this.log, folders.map(f => f.uri), {
				...project, promptTemplate: project.config?.promptTemplate,
			}, undefined, undefined, {
				allowed: () => this.active(task) && route.workspace === this.workspaceKey() && this.canUseGlobalRule(disabled),
			}, sessionRuleSnapshot(this.storage, this.workspace.getWorkspace(), this.profiles.currentProfile.id, URI.parse(task.sessionId))?.value);
			const selection = resolveProjectModel(this.configuration, this.groups.getLanguageModelsProviderGroups(), project.config?.preferredModelId);
			if (!this.active(task) || this.registry.find(task) !== entry || !this.trust.isWorkspaceTrusted()) { throw unavailable(); }
			return this.launch({
				sessionId: task.sessionId, requestId: task.requestId, id: generateUuid(), retryOf: task.id,
				name: task.name, type: task.type, prompt: task.prompt, description: task.description, provider: task.provider, model: task.model,
			}, { ...route, restricted: route.restricted || !!project.restrictRoot, disabled },
			{ connection, instructions, ruleScope, modelWindow: selection.modelWindow, projectModel: selection.projectModel });
		} finally { this.restarting.delete(task.id); }
	}
}

registerSingleton(IStudioBackgroundTasks, StudioBackgroundTaskService, InstantiationType.Delayed);
