/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioWorkspaceModels.css';
import * as dom from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import type { TeamChoice } from '../../../../platform/ai/common/modelTeam.js';
import type { ICommandService } from '../../../../platform/commands/common/commands.js';
import type { createStudioModelTeam } from '../../aiChat/browser/studioModelTeam.js';

interface WorkspaceModelsSection {
	readonly section: HTMLElement;
	readonly description: HTMLElement;
	readonly actions: HTMLElement;
}

/** An inherited catalog includes new connections. An explicit selection stays
 * fixed even when it contains every current model, or no models at all. */
export class StudioWorkspaceModels extends Disposable {
	private readonly controls = this._register(new DisposableStore());
	private readonly toggle: HTMLButtonElement;
	private readonly panel: HTMLElement;
	private readonly inherit: HTMLInputElement;
	private readonly list: HTMLElement;
	private readonly hint: HTMLElement;
	private readonly status: HTMLElement;
	private readonly save: HTMLButtonElement;
	private readonly count: HTMLElement;
	private readonly choices = new Map<string, HTMLInputElement>();
	private models: readonly TeamChoice[] = [];
	private saved: readonly string[] | undefined;
	private saving = false;

	constructor(
		private readonly host: WorkspaceModelsSection,
		private readonly team: ReturnType<typeof createStudioModelTeam>,
		commands: ICommandService,
	) {
		super();
		this.panel = dom.append(host.section, dom.$('.studio-workspace-models-panel', { id: generateUuid() }));
		this.toggle = dom.append(host.actions, dom.$<HTMLButtonElement>('button.studio-settings-action.studio-workspace-models-toggle', {
			type: 'button', 'aria-controls': this.panel.id,
		}));
		const header = dom.append(this.panel, dom.$('.studio-workspace-models-header'));
		const label = dom.append(header, dom.$('label'));
		this.inherit = dom.append(label, dom.$<HTMLInputElement>('input.studio-workspace-models-inherit', { type: 'checkbox' }));
		dom.append(label, dom.$('span', undefined, localize('studio.workspaceModels.inherit', '沿用全部个人连接')));
		this.count = dom.append(header, dom.$('span.studio-workspace-models-count', { 'aria-live': 'polite' }));
		this.list = dom.append(this.panel, dom.$('.studio-workspace-models-list', {
			role: 'group', 'aria-label': localize('studio.workspaceModels.group', '可参与分工的模型'),
		}));
		this.hint = dom.append(this.panel, dom.$('p.studio-workspace-models-hint', { id: generateUuid() }));
		const actions = dom.append(this.panel, dom.$('.studio-workspace-models-actions'));
		const manage = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-workspace-models-manage', { type: 'button' }, localize('studio.workspaceModels.manage', '管理模型')));
		this.save = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-settings-action.studio-workspace-models-save', {
			type: 'button', 'aria-describedby': this.hint.id,
		}, localize('studio.workspaceModels.save', '保存')));
		this.status = dom.append(host.section, dom.$('.studio-workspace-models-status', { role: 'status' }));
		this._register(dom.addDisposableListener(this.toggle, 'click', () => {
			if (this.panel.hidden) { this.edit(); } else { this.reset(); }
			this.focus();
		}));
		this._register(dom.addDisposableListener(host.section, 'keydown', event => {
			if (this.panel.hidden || event.isComposing || event.key !== 'Escape') { return; }
			dom.EventHelper.stop(event, true);
			this.reset();
			this.focus();
		}));
		this._register(dom.addDisposableListener(this.inherit, 'change', () => {
			if (this.inherit.checked) {
				for (const choice of this.choices.values()) { choice.checked = true; }
			}
			this.update();
		}));
		this._register(dom.addDisposableListener(manage, 'click', () => {
			void commands.executeCommand('chat.modelConfiguration.open').catch(() => {
				this.status.textContent = localize('studio.workspaceModels.manageError', '无法打开模型设置，请稍后重试。');
			});
		}));
		this._register(dom.addDisposableListener(this.save, 'click', () => this.commit()));
		this._register(team.onDidChange(() => this.refresh()));
		this.reset();
	}

	reset(): void {
		this.controls.clear();
		this.choices.clear();
		dom.clearNode(this.list);
		this.status.textContent = this.count.textContent = this.hint.textContent = '';
		this.panel.hidden = true;
		this.toggle.classList.remove('studio-workspace-models-cancel');
		this.toggle.setAttribute('aria-expanded', 'false');
		this.toggle.textContent = localize('studio.workspaceModels.choose', '选择模型');
		const { available, models, selected } = this.team.workspaceModels();
		this.models = models;
		this.saved = selected;
		this.toggle.disabled = !available;
		const missing = this.missing();
		this.host.description.textContent = !available ? localize('studio.workspaceModels.unavailable', '请打开受信任的工作区，并确认策略允许选择模型。')
			: !selected ? localize('studio.workspaceModels.all', '沿用全部个人连接，发送时按需选择。')
			: !selected.length ? localize('studio.workspaceModels.off', '本工作区已停用多模型协作。')
			: missing ? localize('studio.workspaceModels.stale', '已选 {0} 个模型，其中 {1} 个已失效，请重新选择。', selected.length, missing)
			: localize('studio.workspaceModels.summary', '已指定 {0} 个协作模型。', selected.length);
		if (available) { this.host.description.textContent += localize('studio.workspaceModels.scope', '仅影响协作成员，当前对话的模型不变。'); }
	}

	edit(): void {
		if (!this.panel.hidden || this.toggle.disabled) { return; }
		this.toggle.setAttribute('aria-expanded', 'true');
		this.toggle.textContent = localize('studio.workspaceModels.cancel', '取消');
		this.toggle.classList.add('studio-workspace-models-cancel');
		this.panel.hidden = false;
		this.host.description.textContent = localize('studio.workspaceModels.about', '只选择本工作区可参与分工的模型，当前对话的模型不变。');
		this.render(this.saved);
	}

	focus(): void {
		if (!this.panel.hidden && dom.isAncestorOfActiveElement(this.panel)) { return; }
		const control = this.toggle.disabled ? this.host.section : this.panel.hidden ? this.toggle : this.inherit;
		control.focus({ preventScroll: true });
	}

	private missing(): number {
		const ids = new Set(this.models.map(model => model.id));
		return this.saved?.filter(id => !ids.has(id)).length ?? 0;
	}

	private draft(): string[] | undefined {
		if (this.inherit.checked) { return undefined; }
		return Array.from(this.choices).filter(([, input]) => input.checked).map(([id]) => id);
	}

	private render(selected: readonly string[] | undefined): void {
		this.controls.clear();
		this.choices.clear();
		dom.clearNode(this.list);
		this.inherit.checked = selected === undefined;
		if (!this.models.length) {
			dom.append(this.list, dom.$('.studio-workspace-models-empty', undefined, localize('studio.workspaceModels.empty', '请在“管理模型”中添加 OpenAI 或 Anthropic 兼容的连接。')));
		}
		for (const { id, name, modelId, origin } of this.models) {
			const row = dom.append(this.list, dom.$('label.studio-workspace-models-row'));
			const input = dom.append(row, dom.$<HTMLInputElement>('input.studio-workspace-models-choice', { type: 'checkbox' }));
			input.checked = !selected || selected.includes(id);
			this.choices.set(id, input);
			const copy = dom.append(row, dom.$('span.studio-workspace-models-copy'));
			dom.append(copy, dom.$('bdi', { title: name }, name));
			if (name !== modelId) { dom.append(copy, dom.$('bdi', { title: modelId }, modelId)); }
			dom.append(row, dom.$('bdi.studio-workspace-models-origin', { title: origin }, origin));
			this.controls.add(dom.addDisposableListener(input, 'change', () => {
				this.inherit.checked = false;
				this.update();
			}));
		}
		this.update();
	}

	private update(): void {
		const draft = this.draft();
		const missing = this.missing();
		this.count.textContent = draft
			? localize('studio.workspaceModels.count', '已选 {0} / {1}', draft.length, this.models.length)
			: localize('studio.workspaceModels.total', '{0} 个可用', this.models.length);
		const saved = this.saved;
		this.save.disabled = draft === undefined ? saved === undefined : !!saved && saved.length === draft.length && draft.every(id => saved.includes(id));
		this.hint.textContent = !draft
			? localize('studio.workspaceModels.automatic', '新增的连接也可参与协作。发送时不会自动选中全部模型。')
			: !draft.length ? localize('studio.workspaceModels.disable', '保存空清单后，本工作区将停用多模型协作。')
			: localize('studio.workspaceModels.coordination', '指定 2 至 8 个模型后，发送“团队：任务”即可由当前对话中的模型分工。已有预设时按预设执行。任务和项目上下文可能发送给对应服务。');
		this.status.textContent = missing ? localize('studio.workspaceModels.missing', '{0} 个连接已失效，保存后将从清单中移除。', missing) : '';
	}

	private refresh(): void {
		if (this.saving) { return; }
		if (this.panel.hidden) { this.reset(); return; }
		const { available, models, selected } = this.team.workspaceModels();
		if (!available || !equals(selected, this.saved)) {
			const focused = dom.isAncestorOfActiveElement(this.panel);
			this.reset();
			if (available) { this.status.textContent = localize('studio.workspaceModels.changed', '工作区模型已在其他位置更新，请重新选择。'); }
			if (focused) { this.focus(); }
		} else if (!equals(models, this.models)) {
			const focusedId = Array.from(this.choices).find(([, input]) => dom.isActiveElement(input))?.[0];
			this.models = models;
			this.render(this.draft());
			if (focusedId) { (this.choices.get(focusedId) ?? this.inherit).focus(); }
		}
	}

	private commit(): void {
		if (this.panel.hidden || this.save.disabled) { return; }
		this.saving = true;
		try {
			this.team.saveWorkspaceModels(this.draft());
		} catch (error) {
			this.status.textContent = error instanceof Error ? error.message : localize('studio.workspaceModels.failed', '无法保存工作区模型，请重新选择。');
			this.status.scrollIntoView({ block: 'nearest' });
			return;
		} finally { this.saving = false; }
		this.reset();
		this.status.textContent = localize('studio.workspaceModels.saved', '工作区模型已保存。');
		this.focus();
	}
}
