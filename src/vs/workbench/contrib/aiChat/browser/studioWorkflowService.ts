/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { ExpectedError } from '../../../../base/common/errors.js';
import { Emitter, type Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { extUri } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { projectConfigPath } from '../../../../platform/ai/common/projectConfiguration.js';
import { sameProjectFile } from '../../../../platform/ai/common/projectRules.js';
import { validWorkflowPath as allowed, type ScheduledOutcome } from '../../../../platform/ai/common/workflowSchedule.js';
import { parseWorkflow, workflowFingerprint, workflowSourceLimit, type WorkflowDefinition, type WorkflowStep } from '../../../../platform/ai/common/workflow.js';
import { newWorkflowCheckpoint, restoreWorkflowCheckpoint, runWorkflow, type WorkflowCheckpoint, type WorkflowStatus, type WorkflowStepProgress } from '../../../../platform/ai/common/workflowRun.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator, IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, type IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService, type IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { type ScheduledRun, StudioWorkflowSchedules } from './studioWorkflowSchedules.js';
import { createStepTools } from './studioWorkflowTools.js';

export interface StudioWorkflowView {
	readonly name: string;
	readonly project: string;
	readonly status: WorkflowStatus;
	readonly scheduledRunId?: string;
	readonly steps: readonly {
		readonly id: string;
		readonly label: string;
		readonly type: WorkflowStep['type'];
		readonly status: WorkflowStepProgress['status'];
		readonly attempts: number;
		readonly detail?: string;
	}[];
}

export const IStudioWorkflows = createDecorator<IStudioWorkflows>('studioWorkflows');
export interface IStudioWorkflows {
	readonly _serviceBrand: undefined;
	readonly current: StudioWorkflowView | undefined;
	readonly onDidChange: Event<void>;
	open(resume: boolean): Promise<void>;
	startSchedules(): void;
	openSchedules(): Promise<void>;
	discard(): Promise<void>;
	cancel(): void;
}

const directory = '.ai-studio/workflows';
interface Source {
	readonly folder: IWorkspaceFolder;
	readonly path: string;
}
interface Loaded extends Source {
	readonly fingerprint: string;
	readonly definition: WorkflowDefinition;
}
interface Stored {
	readonly root: string;
	readonly path: string;
	readonly checkpoint: WorkflowCheckpoint;
}

function describe(step: WorkflowStep): string {
	switch (step.type) {
		case 'command': return '运行命令';
		case 'skill': return '加载技能 ' + step.skill;
		case 'edit': return '编辑 ' + step.path;
		case 'write': return '新建 ' + step.path;
		case 'read': return '读取 ' + step.path;
		case 'check': return '检查 ' + step.path;
	}
}

function detail(step: WorkflowStep, state: WorkflowStepProgress): string | undefined {
	if (state.reason === 'changed' && state.status === 'completed') { return '文件和已确认的结果不一致 · ' + describe(step); }
	if (state.status === 'review') {
		return step.type === 'command' ? '命令缺少退出记录。请手动核对，无法自动重试。' : '需核对磁盘内容 · ' + describe(step);
	}
	switch (state.reason) {
		case 'denied': return '未获允许，请检查权限和文件版本';
		case 'notRun': return '命令未启动，请检查沙箱和项目权限';
		case 'error': return step.type === 'check' ? '未通过检查 · ' + step.path : '未完成 · ' + describe(step);
	}
	return step.title ? describe(step) : undefined;
}

function view(source: Loaded, run: WorkflowCheckpoint): StudioWorkflowView {
	return {
		name: source.definition.name, project: source.folder.name, status: run.status,
		steps: source.definition.steps.map((step, index) => {
			const p = run.steps[index];
			return { id: step.id, label: step.title ?? describe(step), type: step.type, status: p.status, attempts: p.attempts, detail: detail(step, p) };
		}),
	};
}

function stepLabels(source: Loaded): string[] {
	return source.definition.steps.map((step, index) => (index + 1) + '. ' + describe(step) + (step.when === 'failure' ? '（失败时）' : ''));
}

class StudioWorkflowService extends Disposable implements IStudioWorkflows {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private snapshot: StudioWorkflowView | undefined;
	get current(): StudioWorkflowView | undefined { return this.snapshot; }

	private active?: AbortController;
	private schedules?: StudioWorkflowSchedules;
	private revision = 0;

	constructor(
		@IFileService private readonly files: IFileService,
		@IStorageService private readonly storage: IStorageService,
		@IUserDataProfileService private readonly profiles: IUserDataProfileService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IWorkingCopyService private readonly copies: IWorkingCopyService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@ICommandService private readonly commands: ICommandService,
		@IEditorService private readonly editors: IEditorService,
		@IQuickInputService private readonly picks: IQuickInputService,
		@IDialogService private readonly dialogs: IDialogService,
		@INotificationService private readonly notifications: INotificationService,
	) {
		super();
		const reset = () => {
			this.cancel();
			this.snapshot = undefined;
			this.changed.fire();
			void this.restore();
		};
		this._register(profiles.onDidChangeCurrentProfile(reset));
		this._register(trust.onDidChangeTrust(reset));
		this._register(workspace.onDidChangeWorkspaceFolders(reset));
		void this.restore();
	}

	override dispose(): void {
		this.cancel();
		this.revision++;
		super.dispose();
	}

	private key(): string { return 'aiStudio.workflow.v1.' + this.profiles.currentProfile.id; }

	private stored(): Stored | undefined {
		const value = this.storage.getObject<Stored>(this.key(), StorageScope.WORKSPACE);
		if (value && typeof value.root === 'string' && typeof value.path === 'string' && value.checkpoint && allowed(value.path)) { return value; }
		return undefined;
	}

	private roots(): readonly IWorkspaceFolder[] {
		return this.workspace.getWorkspace().folders.filter(f => f.uri.scheme === 'file' && !f.uri.authority);
	}

	private fromRecord(record: Stored): Source {
		const folder = this.roots().find(f => f.uri.toString() === record.root);
		if (!folder) { throw new ExpectedError('请先打开原工作流所在的本地项目。'); }
		return { folder, path: record.path };
	}

	/** Reading a definition never starts a run. Every resume reloads the saved
	 * project file and compares it with the exact source used by this run. */
	private async load(source: Source): Promise<Loaded> {
		const { folder, path } = source;
		const uri = URI.joinPath(folder.uri, path);
		const available = () => this.trust.isWorkspaceTrusted() && allowed(path)
			&& sameProjectFile(this.workspace.getWorkspaceFolder(uri)?.uri, folder.uri) && !this.copies.isDirty(uri);
		if (!available()) { throw new ExpectedError('请在受信任的本地项目中保存工作流文件后再运行。'); }
		const root = await this.files.realpath(folder.uri);
		const canonical = root && URI.joinPath(root, path);
		const before = await this.files.stat(uri);
		if (!canonical || before.isSymbolicLink || !before.isFile || before.size > workflowSourceLimit || !sameProjectFile(await this.files.realpath(uri), canonical)) {
			throw new ExpectedError('请使用项目内不超过 256 KiB 的普通工作流文件。');
		}
		const { value } = await this.files.readFile(uri, { limits: { size: workflowSourceLimit } }, CancellationToken.None);
		const after = await this.files.stat(uri);
		if (!available() || after.isSymbolicLink || !after.isFile || after.etag !== before.etag || value.byteLength > workflowSourceLimit
			|| !sameProjectFile(await this.files.realpath(uri), canonical)) { throw new ExpectedError('工作流文件已变化，请重试。'); }
		const text = new TextDecoder('utf-8', { fatal: true }).decode(value.buffer);
		return { ...source, fingerprint: workflowFingerprint(text), definition: parseWorkflow(text) };
	}

	private async restore(): Promise<void> {
		const revision = ++this.revision;
		const record = this.stored();
		if (!record || !this.trust.isWorkspaceTrusted()) { return; }
		try {
			const source = await this.load(this.fromRecord(record));
			const cp = restoreWorkflowCheckpoint(record.checkpoint, source.definition, source.fingerprint);
			if (revision === this.revision && cp) {
				this.snapshot = view(source, cp);
				this.changed.fire();
			}
		} catch { /* An explicit resume explains missing or changed files. */ }
	}

	private async select(): Promise<Source | undefined> {
		const items: (IQuickPickItem & { source: Source; create?: boolean })[] = [];
		const active = this.editors.activeEditor?.resource;
		for (const folder of this.roots()) {
			const add = (path: string) => {
				if (!allowed(path) || items.some(i => i.source.folder === folder && i.source.path === path)) { return; }
				items.push({ label: path.split('/').pop()!, description: folder.name, detail: path, source: { folder, path } });
			};
			if (active && this.workspace.getWorkspaceFolder(active) === folder) {
				const path = extUri.relativePath(folder.uri, active);
				if (path) { add(path); }
			}
			const uri = URI.joinPath(folder.uri, directory);
			const real = await this.files.realpath(folder.uri);
			if (real && await this.files.exists(uri) && sameProjectFile(await this.files.realpath(uri), URI.joinPath(real, directory))) {
				const list = await this.files.resolve(uri);
				for (const entry of list.children ?? []) {
					if (entry.isFile && !entry.isSymbolicLink) { add(directory + '/' + entry.name); }
				}
			}
		}
		for (const folder of this.roots()) {
			items.push({ label: '新建工作流…', description: folder.name, detail: '在编辑器中打开可修改的 JSON 示例，保存后从这里运行。', source: { folder, path: 'example.workflow.json' }, create: true });
		}
		const selected = await this.picks.pick(items, { title: '选择项目工作流', placeHolder: '选择项目内的工作流或新建示例', matchOnDescription: true });
		if (!selected || !this.trust.isWorkspaceTrusted()) { return; }
		if (!selected.create) { return selected.source; }
		const example: WorkflowDefinition = {
			name: '检查项目说明', version: 1, steps: [
				{ id: 'read', type: 'read', path: 'README.md' },
				{ id: 'check', type: 'check', path: 'README.md', contains: '#', needs: ['read'] },
			],
		};
		const uri = URI.joinPath(selected.source.folder.uri, selected.source.path);
		const resource = await this.files.exists(uri) ? undefined : uri;
		await this.editors.openEditor({ resource, forceUntitled: true, contents: JSON.stringify(example, null, 2) + '\n', languageId: 'json', options: { pinned: true } });
		return undefined;
	}

	startSchedules(): void {
		this.schedules ??= this._register(this.instantiation.createInstance(StudioWorkflowSchedules, {
			busy: () => !!this.active,
			select: async () => {
				const selected = await this.select();
				return selected && this.load(selected);
			},
			reload: target => this.load(target),
			describe: stepLabels,
			run: request => this.runScheduled(request),
			cancel: id => { if (this.snapshot?.scheduledRunId === id) { this.cancel(); } },
		}));
	}

	async openSchedules(): Promise<void> {
		this.startSchedules();
		await this.schedules!.open();
	}

	private async runScheduled({ plan, folder, manual, save }: ScheduledRun): Promise<Exclude<ScheduledOutcome, 'abandoned'> | undefined> {
		if (this.active || !plan.active || !this.trust.isWorkspaceTrusted()) { return; }
		const controller = this.active = new AbortController();
		const { signal } = controller;
		const revision = ++this.revision;
		const { runId, checkpoint: saved } = plan.active;
		try {
			// A plan is a reference to a reviewed definition, not a cached copy.
			// Never run new file contents under a previous scheduling decision.
			const selected = { folder, path: plan.path };
			const source = await this.load(selected).catch(() => undefined);
			if (signal.aborted) { return; }
			if (!source || source.fingerprint !== plan.fingerprint || source.definition.name !== plan.name) { return 'changed'; }
			const { definition, fingerprint } = source;
			const checkpoint = saved ? restoreWorkflowCheckpoint(saved, definition, fingerprint)
				: { ...newWorkflowCheckpoint(definition, fingerprint), runId };
			if (!checkpoint || checkpoint.runId !== runId) { throw new ExpectedError('定时任务记录不完整，无法继续。'); }
			if (checkpoint.status === 'completed' || checkpoint.status === 'failed' || checkpoint.status === 'cancelled') {
				// The previous renderer persisted the result, then exited before
				// acknowledging delivery. Close it without repeating any step.
				await save(checkpoint);
				return checkpoint.status;
			}
			if (manual) {
				if (checkpoint.steps.some((step, i) => step.status === 'review' && definition.steps[i].type === 'command')) {
					throw new ExpectedError('命令缺少退出记录，请先核对结果。无法自动重复执行。');
				}
				const result = await this.dialogs.confirm({
					message: '继续定时任务“' + definition.name + '”？', primaryButton: '继续',
					detail: [folder.name + ' / ' + source.path, ...stepLabels(source), '', '将跳过已完成的步骤。编辑、新建和命令仍需逐次确认。'].join('\n'),
				});
				if (!result.confirmed || signal.aborted) { return; }
				if ((await this.load(selected)).fingerprint !== fingerprint) { return 'changed'; }
			}
			if (signal.aborted) { return; }
			const config = URI.joinPath(folder.uri, projectConfigPath);
			const uri = URI.joinPath(folder.uri, source.path);
			const listener = this.files.onDidFilesChange(event => {
				if (event.contains(config) || event.contains(uri)) { controller.abort(); }
			});
			try {
				const tools = this.instantiation.invokeFunction(createStepTools, folder, runId, signal, !manual);
				if (manual) { await this.commands.executeCommand('aiStudio.openInspector', 'activity'); }
				await runWorkflow(definition, checkpoint, { ...tools, save: async state => {
					await save(state);
					if (revision === this.revision) {
						this.snapshot = { ...view(source, state), scheduledRunId: runId };
						this.changed.fire();
					}
				} }, signal);
				const status: WorkflowStatus = checkpoint.status;
				return status === 'paused' || status === 'review' || status === 'running' ? undefined : status;
			} finally { listener.dispose(); }
		} catch (error) {
			if (revision === this.revision && this.snapshot?.scheduledRunId === runId && this.snapshot.status === 'running') {
				this.snapshot = { ...this.snapshot, status: 'review' };
				this.changed.fire();
			}
			throw error;
		} finally { this.active = undefined; }
	}

	cancel(): void { this.active?.abort(); }

	async discard(): Promise<void> {
		const stored = this.stored();
		if (this.active || !stored || !this.trust.isWorkspaceTrusted()) { return; }
		const key = this.key();
		const confirmed = await this.dialogs.confirm({
			type: 'warning', message: '放弃上次工作流记录？',
			detail: '请先手动核对命令和文件结果。放弃后无法继续上次运行，已执行的操作不会撤销。再次运行会从头开始，可能重复已有操作。',
			primaryButton: '放弃记录',
		});
		if (!confirmed.confirmed || this.active || key !== this.key() || this.stored()?.checkpoint.runId !== stored.checkpoint.runId) { return; }
		this.revision++;
		this.storage.remove(key, StorageScope.WORKSPACE);
		this.snapshot = undefined;
		this.changed.fire();
		await this.storage.flush();
	}

	async open(resume: boolean): Promise<void> {
		if (this.active) {
			await this.commands.executeCommand('aiStudio.openInspector', 'activity');
			return;
		}
		const controller = this.active = new AbortController();
		const { signal } = controller;
		const key = this.key();
		const revision = ++this.revision;
		try {
			if (!this.trust.isWorkspaceTrusted() || !this.roots().length) { throw new ExpectedError('请先打开受信任的本地项目。'); }
			const record = this.stored();
			if (resume && !record) { throw new ExpectedError('当前项目没有可以继续的工作流。'); }
			const selected = resume && record ? this.fromRecord(record) : await this.select();
			if (!selected || signal.aborted) { return; }
			const source = await this.load(selected);
			const { folder, path, definition, fingerprint } = source;
			const previous = record && record.root === folder.uri.toString() && record.path === path
				? restoreWorkflowCheckpoint(record.checkpoint, definition, fingerprint) : undefined;
			const canContinue = previous && previous.status !== 'completed' && previous.status !== 'failed';
			if (resume && !canContinue) { throw new ExpectedError('工作流已结束、定义已变化或记录不完整，无法继续。'); }
			const checkpoint = canContinue ? previous : newWorkflowCheckpoint(definition, fingerprint);
			const replace = !canContinue && record && !['completed', 'failed'].includes(record.checkpoint.status);
			const steps = stepLabels(source);
			if (checkpoint.steps.some((p, i) => p.status === 'review' && definition.steps[i].type === 'command')) {
				this.notifications.warn('命令缺少退出记录，无法自动继续。请手动核对结果，再从命令面板选择“放弃上次工作流记录…”。');
				return;
			}
			const message = (canContinue ? '继续' : '运行') + '项目工作流“' + definition.name + '”？';
			const summary = [folder.name + ' / ' + path, '', ...steps, '', '编辑、新建和命令会逐次请求确认。'];
			if (canContinue) { summary.push('已完成的步骤将跳过。'); }
			if (replace) { summary.push('此操作会替换上次未完成的记录。请先核对已有改动，新运行会从头开始。'); }
			signal.throwIfAborted();
			if (!(await this.dialogs.confirm({ message, detail: summary.join('\n'), type: replace ? 'warning' : 'question', primaryButton: canContinue ? '继续' : '运行' })).confirmed) { return; }
			signal.throwIfAborted();
			if ((await this.load(selected)).fingerprint !== fingerprint || this.stored()?.checkpoint.runId !== record?.checkpoint.runId) {
				throw new ExpectedError('工作流或项目记录已变化，请重新选择。');
			}
			signal.throwIfAborted();
			const config = URI.joinPath(folder.uri, projectConfigPath);
			const uri = URI.joinPath(folder.uri, path);
			const listener = this.files.onDidFilesChange(event => {
				if (event.contains(config) || event.contains(uri)) { controller.abort(); }
			});
			try {
				const tools = this.instantiation.invokeFunction(createStepTools, folder, checkpoint.runId, signal);
				this.snapshot = view(source, { ...checkpoint, status: 'running' });
				this.changed.fire();
				await this.commands.executeCommand('aiStudio.openInspector', 'activity');
				signal.throwIfAborted();
				const root = folder.uri.toString();
				let owner = record?.checkpoint.runId;
				await runWorkflow(definition, checkpoint, {
					...tools,
					save: async state => {
						if (this.stored()?.checkpoint.runId !== owner || key !== this.key()) { throw new ExpectedError('工作流记录已切换，已停止本次运行。'); }
						this.storage.store(key, { root, path, checkpoint: state } satisfies Stored, StorageScope.WORKSPACE, StorageTarget.MACHINE);
						owner = state.runId;
						const publish = () => {
							if (revision === this.revision) {
								this.snapshot = view(source, state);
								this.changed.fire();
							}
						};
						if (state.status === 'running') { publish(); }
						await this.storage.flush();
						// Only expose resume and new-run controls once the previous owner has finished saving.
						if (state.status !== 'running') { publish(); }
					},
				}, signal);
				if (checkpoint.status === 'review') {
					this.notifications.warn('文件或命令的结果无法确认。请手动核对，工作流不会重复执行。');
				}
			} finally { listener.dispose(); }
		} catch (error) {
			if (!signal.aborted) { this.notifications.error(error instanceof ExpectedError ? error.message : '无法读取工作流或保存进度。请检查项目文件和本机存储。'); }
			if (revision === this.revision && this.snapshot?.status === 'running') {
				this.snapshot = undefined;
				this.changed.fire();
				await this.restore();
			}
		} finally {
			this.active = undefined;
		}
	}
}

registerSingleton(IStudioWorkflows, StudioWorkflowService, InstantiationType.Delayed);

class StudioScheduleStartup {
	constructor(@IStudioWorkflows workflows: IStudioWorkflows) { workflows.startSchedules(); }
}
registerWorkbenchContribution2('workbench.contrib.aiStudio.schedules', StudioScheduleStartup, WorkbenchPhase.AfterRestored);

for (const [action, title] of [
	['schedules', localize2('studio.workflow.schedules', '定时任务…')],
	['open', localize2('studio.workflow.open', '项目工作流…')],
	['resume', localize2('studio.workflow.resume', '继续项目工作流')],
	['cancel', localize2('studio.workflow.cancel', '取消运行项目工作流')],
	['discard', localize2('studio.workflow.discard', '放弃上次工作流记录…')],
] as const) {
	registerAction2(class extends Action2 {
		constructor() { super({ id: 'aiStudio.workflow.' + action, title, f1: true }); }
		override run(accessor: ServicesAccessor): Promise<void> | void {
			const service = accessor.get(IStudioWorkflows);
			if (action === 'schedules') { return service.openSchedules(); }
			return action === 'cancel' ? service.cancel() : action === 'discard' ? service.discard() : service.open(action === 'resume');
		}
	});
}
