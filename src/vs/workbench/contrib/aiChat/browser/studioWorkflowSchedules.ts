/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import { ExpectedError } from '../../../../base/common/errors.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { getAIStudioIpcRenderer } from '../../../../platform/ai/common/desktopIpc.js';
import type { WorkflowDefinition } from '../../../../platform/ai/common/workflow.js';
import type { WorkflowCheckpoint } from '../../../../platform/ai/common/workflowRun.js';
import { scheduleTimes, type ScheduledOutcome, type ScheduleRequest, type ScheduleResponse, type ScheduleView, type WorkflowFrequency, type WorkflowSchedule } from '../../../../platform/ai/common/workflowSchedule.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, type IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService, type IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IPowerService } from '../../../services/power/common/powerService.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';

export interface ScheduleTarget {
	readonly folder: IWorkspaceFolder;
	readonly path: string;
	readonly fingerprint: string;
	readonly definition: WorkflowDefinition;
}

export interface ScheduledRun {
	readonly plan: WorkflowSchedule;
	readonly folder: IWorkspaceFolder;
	readonly manual: boolean;
	save(checkpoint: WorkflowCheckpoint): Promise<void>;
}

interface ScheduleHost {
	busy(): boolean;
	select(): Promise<ScheduleTarget | undefined>;
	reload(target: ScheduleTarget): Promise<ScheduleTarget>;
	describe(target: ScheduleTarget): string[];
	run(run: ScheduledRun): Promise<Exclude<ScheduledOutcome, 'abandoned'> | undefined>;
	cancel(runId: string): void;
}

interface Project {
	readonly folder: IWorkspaceFolder;
	readonly profile: string;
}

interface Item extends Project {
	readonly plan: ScheduleView;
}

const revisionKey = 'aiStudio.workflowSchedules.changed';
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const formatted = (at: number) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const message = {
	scope: '原项目或配置已切换，请在原窗口重新打开定时任务。',
	storage: '无法验证或保存本机定时任务记录，已停止投递。请检查应用数据目录。',
	busy: '这次运行已有记录，请先查看进度或核对结果。',
	changed: '任务状态已更新，请重新打开定时任务。',
	limit: '这个项目已有 32 项定时任务，请先移除不再使用的计划。',
	invalid: '定时任务记录不完整，无法继续。',
	unavailable: '定时任务需要桌面版的受信任本地项目。',
};
const outcomes: Record<ScheduledOutcome, string> = {
	completed: '已完成', failed: '失败', cancelled: '已取消', changed: '定义变化或不可用，已暂停', abandoned: '已放弃，已暂停',
};

class ScheduleError extends ExpectedError {
	constructor(readonly reason: keyof typeof message) { super(message[reason]); }
}

function frequencyLabel(frequency: WorkflowFrequency): string {
	return frequency.kind === 'daily' ? '每天 ' + [frequency.hour, frequency.minute].map(n => String(n).padStart(2, '0')).join(':')
		: '每 ' + frequency.minutes + ' 分钟';
}

function status(plan: ScheduleView): string {
	if (plan.occupied) { return '正在运行'; }
	if (plan.active) {
		return plan.active.checkpoint?.status === 'paused' ? '等待审批' : '待核对';
	}
	if (!plan.enabled) { return '已暂停'; }
	return plan.due !== undefined ? '等待投递' : '下次 ' + formatted(plan.next);
}

function details(plan: ScheduleView): string {
	const { active, last } = plan;
	const labels = [status(plan)];
	if (active) {
		labels.push('计划 ' + formatted(active.due) + '，已于 ' + formatted(active.delivered) + ' 投递');
		if (plan.enabled && plan.due !== undefined) { labels.push('已合并至 ' + formatted(plan.due)); }
		if (plan.enabled) { labels.push('下次 ' + formatted(plan.next)); }
		else { labels.push('后续已暂停'); }
	}
	if (last) { labels.push('上次 ' + formatted(last.finished) + ' ' + outcomes[last.outcome]); }
	return labels.join(' · ');
}

/** The timer is just a wake-up hint. The main process selects the occurrence,
 * saves the receipt and excludes other windows. No renderer timer or storage
 * notification can authorize an effect or manufacture a run ID. */
export class StudioWorkflowSchedules extends Disposable {
	private readonly timer = this._register(new RunOnceScheduler(() => void this.tick(), 1000));
	private running?: string;
	private starting = false;
	private polling = false;
	private editing = false;
	private disposed = false;
	private revision = 0;
	private warned = false;

	constructor(
		private readonly host: ScheduleHost,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IUserDataProfileService private readonly profiles: IUserDataProfileService,
		@IStorageService private readonly storage: IStorageService,
		@IQuickInputService private readonly picks: IQuickInputService,
		@IDialogService private readonly dialogs: IDialogService,
		@INotificationService private readonly notifications: INotificationService,
		@IPowerService power: IPowerService,
	) {
		super();
		const reset = () => { this.revision++; this.wake(); };
		this._register(workspace.onDidChangeWorkspaceFolders(reset));
		this._register(trust.onDidChangeTrust(reset));
		this._register(profiles.onDidChangeCurrentProfile(reset));
		this._register(power.onDidResume(() => this.wake()));
		this._register(storage.onDidChangeValue(StorageScope.APPLICATION, revisionKey, this._store)(() => this.wake()));
		this.wake();
	}

	override dispose(): void {
		this.disposed = true;
		this.revision++;
		super.dispose();
	}

	private wake(delay = 250): void {
		if (!this.disposed && getAIStudioIpcRenderer()) { this.timer.schedule(delay); }
	}

	private current(project: Project): boolean {
		return !this.disposed && project.profile === this.profiles.currentProfile.id && this.trust.isWorkspaceTrusted()
			&& this.workspace.getWorkspace().folders.some(f => f.uri.toString() === project.folder.uri.toString() && f.uri.scheme === 'file' && !f.uri.authority);
	}

	private async request(project: Project, request: ScheduleRequest): Promise<Extract<ScheduleResponse, { ok: true }>> {
		const ipc = getAIStudioIpcRenderer();
		if (!ipc) { throw new ExpectedError(message.unavailable); }
		if (request.kind !== 'release' && !this.current(project)) { throw new ExpectedError(message.scope); }
		const response = await ipc.invoke<ScheduleResponse>('vscode:ai-studio:workflowSchedule', project.folder.uri.toString(), project.profile, request);
		if (!response?.ok) { throw new ScheduleError(response?.reason ?? 'storage'); }
		if (['create', 'enable', 'remove', 'abandon'].includes(request.kind)) {
			this.storage.store(revisionKey, generateUuid(), StorageScope.APPLICATION, StorageTarget.MACHINE);
			this.wake();
		}
		return response;
	}

	private async items(): Promise<{ items: Item[]; unavailable: number; damaged: boolean }> {
		const profile = this.profiles.currentProfile.id;
		const folders = this.workspace.getWorkspace().folders.filter(folder => folder.uri.scheme === 'file' && !folder.uri.authority);
		const results = await Promise.allSettled(folders.map(async folder => {
			const { schedules } = await this.request({ folder, profile }, { kind: 'list' });
			return schedules.map(plan => ({ folder, profile, plan }));
		}));
		const items: Item[] = [];
		let unavailable = 0;
		let damaged = false;
		for (const result of results) {
			if (result.status === 'fulfilled') { items.push(...result.value); }
			else {
				unavailable++;
				damaged ||= result.reason instanceof ScheduleError && result.reason.reason === 'storage';
			}
		}
		return { items, unavailable, damaged };
	}

	private async tick(): Promise<void> {
		if (this.disposed || !this.trust.isWorkspaceTrusted()) { return; }
		if (this.polling || this.editing || this.starting || this.running || this.host.busy()) { this.wake(2000); return; }
		this.polling = true;
		const revision = this.revision;
		try {
			const { items, unavailable, damaged } = await this.items();
			if (revision !== this.revision || this.disposed) { return; }
			if (damaged && !this.warned) { this.notifications.warn('部分项目的定时任务记录无法读取，已跳过这些项目。'); }
			const enabled = items.filter(item => item.plan.enabled && !item.plan.active);
			const pending = enabled.filter(item => item.plan.due !== undefined).sort((a, b) => a.plan.due! - b.plan.due!);
			if (pending.length) {
				if (!this.editing && !this.host.busy()) { await this.run(pending[0], false); }
				this.wake();
			} else if (unavailable || items.some(item => item.plan.enabled)) {
				// Re-evaluate after sleep, a clock adjustment or a time-zone change.
				this.wake(Math.max(250, Math.min(30000, ...enabled.map(item => item.plan.next - Date.now()))));
			}
			this.warned = damaged;
		} catch (error) {
			if (error instanceof ScheduleError && (error.reason === 'busy' || error.reason === 'changed')) {
				// Another window claimed, paused or removed this occurrence.
				this.wake();
				return;
			}
			if (!this.warned && revision === this.revision && this.trust.isWorkspaceTrusted()) {
				this.warned = true;
				this.notifications.warn(error instanceof ExpectedError ? error.message : message.storage);
			}
			this.wake(30000);
		} finally { this.polling = false; }
	}

	private async run(item: Item, manual: boolean): Promise<void> {
		if (this.starting || this.running || this.host.busy()) { throw new ExpectedError('请先等待当前工作流结束。'); }
		const { plan: { id, active } } = item;
		const revision = this.revision;
		this.starting = true;
		let claimed: WorkflowSchedule | undefined;
		try {
			claimed = (await this.request(item, manual && active ? { kind: 'resume', id, runId: active.runId } : { kind: 'claim', id })).claimed;
		} finally { this.starting = false; }
		if (!claimed?.active) { throw new ExpectedError(message.changed); }
		const { runId } = claimed.active;
		this.running = runId;
		let outcome: Exclude<ScheduledOutcome, 'abandoned'> | undefined;
		try {
			if (!this.current(item) || this.revision !== revision) { return; }
			outcome = await this.host.run({
				folder: item.folder, plan: claimed, manual,
				save: async checkpoint => {
					if (revision !== this.revision) { throw new ExpectedError(message.scope); }
					await this.request(item, { kind: 'save', id, checkpoint });
				},
			});
		} finally {
			try { await this.request(item, { kind: 'release', id, runId, outcome }); }
			finally { this.running = undefined; }
		}
		if (!this.current(item)) { return; }
		if (outcome === 'changed') {
			const help = claimed.active.checkpoint ? '已保留运行记录。请还原原定义后继续，或核对结果后放弃本次记录。' : '请核对后重新创建。';
			this.notifications.warn('“' + claimed.name + '”的定义已变化或不可用，计划已暂停。' + help);
		}
		else if (!outcome) { this.notifications.info('“' + claimed.name + '”需要确认，请在“定时任务”中继续。'); }
	}

	private async frequency(): Promise<WorkflowFrequency | undefined> {
		const type = await this.picks.pick([
			{ label: '每天', description: '跟随电脑的本地时间', daily: true },
			{ label: '按分钟重复', description: '从创建或重新启用时开始计时', daily: false },
		], { title: '选择重复方式', placeHolder: zone() });
		if (!type) { return; }
		if (!type.daily) {
			const minutes = await this.picks.input({ title: '每隔多少分钟运行', value: '60', prompt: '输入 1 至 1440 的整数',
				validateInput: async value => /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 1440 ? undefined : '请输入 1 至 1440 的整数' });
			return minutes ? { kind: 'interval', minutes: Number(minutes) } : undefined;
		}
		const time = await this.picks.input({ title: '每天运行时间', value: '09:00', prompt: '按 24 小时制填写 · ' + zone(),
			validateInput: async value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? undefined : '请输入时分，例如 09:00' });
		if (!time) { return; }
		const [hour, minute] = time.split(':').map(Number);
		return { kind: 'daily', hour, minute };
	}

	private async create(): Promise<void> {
		const revision = this.revision;
		const profile = this.profiles.currentProfile.id;
		const target = await this.host.select();
		if (!target || revision !== this.revision) { return; }
		const frequency = await this.frequency();
		if (!frequency || revision !== this.revision) { return; }
		const { folder, path, definition, fingerprint } = target;
		const next = scheduleTimes({ frequency, cursor: Date.now() }, Date.now()).next;
		const answer = await this.dialogs.confirm({
			message: '定时运行“' + definition.name + '”？', primaryButton: '创建计划',
			detail: [folder.name + ' / ' + path, frequencyLabel(frequency) + ' · ' + zone() + ' · 下次 ' + formatted(next),
				'', ...this.host.describe(target), '', '仅在这个受信任的本地项目打开时执行。错过或重叠时，只补最近一次。',
				'编辑、命令、技能和其他需要审批的步骤会等待确认。更改工作流后须重新创建计划。'].join('\n'),
		});
		if (!answer.confirmed || revision !== this.revision) { return; }
		if ((await this.host.reload(target)).fingerprint !== fingerprint || revision !== this.revision) { throw new ExpectedError(message.changed); }
		const result = await this.request({ folder, profile }, { kind: 'create', source: { path, fingerprint, name: definition.name, frequency } });
		this.notifications.info('已创建“' + definition.name + '”，下次运行 ' + formatted(result.schedules.at(-1)!.next) + ' · ' + zone());
	}

	private async manage(item: Item): Promise<void> {
		const { plan } = item;
		const { active, id, enabled, last } = plan;
		const choices: (IQuickPickItem & { action: string })[] = [];
		if (active && this.running === active.runId) { choices.push({ label: '取消本次运行', action: 'cancel' }); }
		if (active && !plan.occupied) {
			choices.push({ label: '核对并继续本次运行…', action: 'resume', detail: '已完成的步骤不会重复。需要审批的操作仍要逐项确认。' });
			choices.push({ label: '放弃本次记录并暂停…', action: 'abandon', detail: '不会撤销已有改动。' });
		}
		choices.push({ label: enabled ? '暂停后续触发' : '重新启用', action: 'enable',
			detail: enabled ? '当前运行和记录保留。' : '不补跑暂停期间的任务。' });
		if (!active) { choices.push({ label: '删除计划…', action: 'remove', detail: '不会删除工作流文件或撤销已有改动。' }); }
		const recent = active ?? last;
		if (recent) {
			choices.push({ label: '运行标识', description: recent.runId, detail: '计划 ' + formatted(recent.due) + ' · 投递 ' + formatted(recent.delivered) + ' · ' + recent.timeZone, action: 'info' });
		}
		const selected = await this.picks.pick(choices, { title: plan.name + ' · ' + frequencyLabel(plan.frequency), placeHolder: details(plan) });
		if (!selected || !this.current(item)) { return; }
		switch (selected.action) {
			case 'cancel': if (active) { this.host.cancel(active.runId); } break;
			case 'enable':
				await this.request(item, { kind: 'enable', id, enabled: !enabled });
				this.notifications.info(enabled ? '后续触发已暂停。' : '定时任务已重新启用。');
				break;
			case 'resume': await this.run(item, true); break;
			case 'abandon':
			case 'remove': {
				const discard = selected.action === 'abandon';
				const answer = await this.dialogs.confirm({ type: 'warning', message: (discard ? '放弃本次记录并暂停“' : '删除定时计划“') + plan.name + '”？',
					detail: item.folder.name + ' / ' + plan.path + '\n不会删除工作流文件或撤销已有改动。', primaryButton: discard ? '放弃并暂停' : '删除计划' });
				if (answer.confirmed) { await this.request(item, discard && active ? { kind: 'abandon', id, runId: active.runId } : { kind: 'remove', id }); }
				break;
			}
		}
	}

	async open(): Promise<void> {
		if (this.editing) { return; }
		this.editing = true;
		try {
			if (!this.trust.isWorkspaceTrusted() || !this.workspace.getWorkspace().folders.some(f => f.uri.scheme === 'file' && !f.uri.authority)) {
				throw new ExpectedError(message.unavailable);
			}
			const revision = this.revision;
			const { items, unavailable, damaged } = await this.items();
			if (revision !== this.revision) { return; }
			if (unavailable) {
				this.notifications.warn(damaged ? '部分项目的定时任务记录无法读取，已跳过这些项目。' : '部分项目暂时无法访问，已跳过这些项目。');
			}
			const choices: (IQuickPickItem & { item?: Item })[] = items.map(item => ({
				item, label: item.plan.name, description: item.folder.name + ' · ' + frequencyLabel(item.plan.frequency),
				detail: details(item.plan) + ' · ' + item.plan.path,
			}));
			choices.push({ label: '新建定时任务…', description: '选择已保存的项目工作流' });
			const choice = await this.picks.pick(choices, { title: '定时任务 · ' + zone(), placeHolder: '查看最近结果或管理计划', matchOnDescription: true, matchOnDetail: true });
			if (!choice || revision !== this.revision) { return; }
			if (choice.item) { await this.manage(choice.item); }
			else { await this.create(); }
		} catch (error) {
			this.notifications.error(error instanceof ExpectedError ? error.message : message.storage);
		} finally {
			this.editing = false;
			this.wake();
		}
	}
}
