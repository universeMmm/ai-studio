/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/studioModelTeam.css';
import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import type { TeamChoice, TeamMember } from '../../../../platform/ai/common/modelTeam.js';
import type { ICommandService } from '../../../../platform/commands/common/commands.js';
import type { createStudioModelTeam } from '../../aiChat/browser/studioModelTeam.js';

interface TeamSection {
	readonly section: HTMLElement;
	readonly description: HTMLElement;
	readonly actions: HTMLElement;
}

const defaultRoles = [
	localize('studio.team.backend', '后端'), localize('studio.team.frontend', '前端'),
	localize('studio.team.test', '测试'), localize('studio.team.docs', '文档'),
];

/** Edit the workspace roster in place. No model is selected implicitly. */
export class StudioModelTeam extends Disposable {
	private readonly controls = this._register(new DisposableStore());
	private readonly toggle: HTMLButtonElement;
	private readonly panel: HTMLElement;
	private readonly status: HTMLElement;
	private readonly list: HTMLElement;
	private readonly add: HTMLButtonElement;
	private readonly save: HTMLButtonElement;
	private readonly manage: HTMLButtonElement;
	private readonly disclosure: HTMLElement;
	private rows: { role: HTMLInputElement; model: HTMLSelectElement }[] = [];
	private members: readonly TeamMember[] = [];
	private models: readonly TeamChoice[] = [];
	private saving = false;

	constructor(
		private readonly host: TeamSection,
		private readonly team: ReturnType<typeof createStudioModelTeam>,
		commands: ICommandService,
	) {
		super();
		this.panel = dom.append(host.section, dom.$('.studio-team-panel', { id: generateUuid() }));
		this.toggle = dom.append(host.actions, dom.$<HTMLButtonElement>('button.studio-settings-action.studio-team-toggle', { type: 'button', 'aria-controls': this.panel.id }));
		this.list = dom.append(this.panel, dom.$('.studio-team-list'));
		this.disclosure = dom.append(this.panel, dom.$('p.studio-team-disclosure', { id: generateUuid() }));
		const actions = dom.append(this.panel, dom.$('.studio-team-actions'));
		this.add = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-team-add', { type: 'button' }, renderIcon(Codicon.add), localize('studio.team.add', '添加成员')));
		this.manage = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-team-manage', { type: 'button' }, localize('studio.team.manage', '管理模型')));
		this.save = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-settings-action.studio-team-save', { type: 'button', 'aria-describedby': this.disclosure.id }));
		this.status = dom.append(host.section, dom.$('.studio-team-status', { role: 'status' }));
		this._register(dom.addDisposableListener(this.toggle, 'click', () => {
			if (this.panel.hidden) { this.edit(); this.focus(); } else { this.reset(); }
		}));
		this._register(dom.addDisposableListener(this.panel, 'keydown', event => {
			if (event.isComposing || event.key !== 'Escape') { return; }
			dom.EventHelper.stop(event, true);
			this.reset();
			this.toggle.focus();
		}));
		this._register(dom.addDisposableListener(this.add, 'click', () => {
			if (this.rows.length >= 8) { return; }
			this.render([...this.draft(), { role: '', model: '' }]);
			this.rows.at(-1)?.role.focus();
		}));
		this._register(dom.addDisposableListener(this.manage, 'click', () => {
			void commands.executeCommand('chat.modelConfiguration.open').catch(() => {
				this.status.textContent = localize('studio.team.manageError', '无法打开模型设置，请稍后重试。');
			});
		}));
		this._register(dom.addDisposableListener(this.save, 'click', () => this.commit()));
		this._register(team.onDidChange(() => this.refresh()));
		this.reset();
	}

	reset(): void {
		this.controls.clear();
		this.rows = [];
		dom.clearNode(this.list);
		this.disclosure.textContent = this.status.textContent = '';
		this.panel.hidden = true;
		this.toggle.setAttribute('aria-expanded', 'false');
		const { available, members, models } = this.team.read();
		this.members = members;
		this.models = models;
		this.toggle.disabled = !available;
		this.toggle.textContent = members.length ? localize('studio.team.edit', '编辑预设') : localize('studio.team.configure', '添加预设');
		this.host.description.textContent = !available ? localize('studio.team.unavailable', '请打开受信任的工作区，并确认策略允许选择模型。')
			: members.some(member => !models.some(model => model.id === member.model)) ? localize('studio.team.missing', '部分模型已移除或连接已变化，请重新选择。')
			: members.length ? localize('studio.team.configured', '已保存 {0} 个职责。直接点名模型可跳过预设。', members.length)
			: localize('studio.team.about', '聊天中可直接点名分工，例如“让 Claude 做后端，GPT 做测试”。常用分工可保存为预设。');
	}

	private refresh(): void {
		// Workspace storage can emit a change synchronously during our own save.
		if (this.saving) { return; }
		if (this.panel.hidden) { this.reset(); return; }
		const { available, members, models } = this.team.read();
		if (!available || !equals(members, this.members)) {
			const restoreFocus = dom.isAncestorOfActiveElement(this.panel);
			this.reset();
			if (available) { this.status.textContent = localize('studio.team.changed', '预设已在其他位置更新，请重新编辑。'); }
			if (restoreFocus) { this.focus(); }
			return;
		}
		// Preserve the draft and the focused input when the list of saved models changes.
		if (equals(this.models, models)) { return; }
		this.models = models;
		for (const row of this.rows) { this.fillModels(row.model, row.model.value); }
		this.update();
	}

	edit(): void {
		if (!this.panel.hidden || this.toggle.disabled) { return; }
		this.panel.hidden = false;
		this.toggle.setAttribute('aria-expanded', 'true');
		this.toggle.textContent = localize('studio.team.cancel', '取消');
		this.host.description.textContent = localize('studio.team.usage', '用“团队：”调用预设，仅在本轮生效。逐行写“[角色] 任务”可指定交接顺序。');
		this.render(this.members.length ? this.members : defaultRoles.map(role => ({ role, model: '' })));
	}

	focus(): void {
		if (dom.isAncestorOfActiveElement(this.panel)) { return; }
		const target = this.toggle.disabled ? this.host.section : this.rows[0]?.role ?? this.toggle;
		target.focus({ preventScroll: true });
	}

	private draft(): TeamMember[] {
		return this.rows.map(({ role, model }) => ({ role: role.value, model: model.value }));
	}

	private render(draft: readonly TeamMember[]): void {
		this.controls.clear();
		dom.clearNode(this.list);
		if (draft.length) {
			dom.append(this.list, dom.$('.studio-team-head', { 'aria-hidden': 'true' },
				dom.$('span', undefined, localize('studio.team.role', '职责')), dom.$('span', undefined, localize('studio.team.model', '模型'))));
		}
		this.rows = draft.map((member, index) => {
			const row = dom.append(this.list, dom.$('.studio-team-row'));
			const role = dom.append(row, dom.$<HTMLInputElement>('input.studio-team-role', {
				type: 'text', maxlength: 24, autocomplete: 'off', placeholder: localize('studio.team.roleHint', '职责名称'),
				'aria-label': localize('studio.team.roleLabel', '成员 {0} 的职责', index + 1),
			}));
			role.value = member.role;
			const field = dom.append(row, dom.$('.studio-team-picker'));
			const model = dom.append(field, dom.$<HTMLSelectElement>('select.studio-team-model', {
				'aria-label': localize('studio.team.modelLabel', '成员 {0} 的模型', index + 1),
			}));
			dom.append(field, renderIcon(Codicon.chevronDown));
			this.fillModels(model, member.model);
			const label = localize('studio.team.remove', '移除成员 {0}', index + 1);
			const remove = dom.append(row, dom.$<HTMLButtonElement>('button.studio-team-remove', { type: 'button', 'aria-label': label, title: label }, renderIcon(Codicon.close)));
			this.controls.add(dom.addDisposableListener(role, 'input', () => this.update()));
			this.controls.add(dom.addDisposableListener(model, 'change', () => this.update()));
			this.controls.add(dom.addDisposableListener(remove, 'click', () => {
				this.render(this.draft().filter((_, i) => i !== index));
				(this.rows[index]?.role ?? this.rows.at(-1)?.role ?? this.add).focus();
			}));
			return { role, model };
		});
		this.update();
	}

	private fillModels(select: HTMLSelectElement, id: string): void {
		dom.reset(select, dom.$('option', { value: '' }, localize('studio.team.choose', '选择模型')));
		if (id && !this.models.some(choice => choice.id === id)) {
			dom.append(select, dom.$('option', { value: id, disabled: true }, localize('studio.team.unbound', '模型不可用，请重新选择')));
		}
		for (const choice of this.models) {
			const name = choice.name === choice.modelId ? choice.name : choice.name + ' · ' + choice.modelId;
			dom.append(select, dom.$('option', { value: choice.id, title: choice.origin }, name));
		}
		select.value = id;
		select.disabled = !id && !this.models.length;
	}

	private update(): void {
		const selected = this.draft().filter(member => member.model);
		const origins = new Set<string>();
		let missing = false;
		for (const { model } of this.rows) {
			const choice = this.models.find(item => item.id === model.value);
			const label = model.selectedOptions[0]?.text ?? '';
			model.title = choice ? label + ' · ' + choice.origin : label;
			if (choice) { model.setAttribute('aria-description', choice.origin); }
			else { model.removeAttribute('aria-description'); }
			model.setAttribute('aria-invalid', String(!!model.value && !choice));
			if (choice) { origins.add(choice.origin); }
			else if (model.value) { missing = true; }
		}
		this.add.disabled = this.rows.length >= 8;
		this.add.title = this.add.disabled ? localize('studio.team.limit', '团队最多可添加 8 名成员。') : '';
		this.save.disabled = missing || equals(selected, this.members);
		this.save.textContent = this.members.length && !selected.length ? localize('studio.team.clear', '清除预设') : localize('studio.team.save', '保存预设');
		this.status.textContent = missing ? localize('studio.team.reselect', '请重新选择不可用的模型，或移除相应成员。') : '';
		this.disclosure.textContent = origins.size
			? localize('studio.team.recipients', '除当前对话中的模型外，任务、项目上下文和交接结果还可能发送至 {0}。', [...origins].join('、'))
			: this.members.length && !selected.length ? localize('studio.team.clearing', '保存后将清除当前工作区的预设。')
			: !this.models.length ? localize('studio.team.noModels', '请先在“管理模型”中添加可用的 OpenAI 或 Anthropic 兼容模型。')
			: localize('studio.team.sharing', '团队任务、项目上下文和交接结果可能发送给所选模型的服务商。');
	}

	private commit(): void {
		if (this.save.disabled || this.panel.hidden) { return; }
		const members = this.draft().filter(member => member.model);
		this.saving = true;
		try {
			this.team.save(members);
		} catch (error) {
			this.status.textContent = error instanceof Error ? error.message : localize('studio.team.failure', '无法保存预设，请检查配置。');
			this.status.scrollIntoView({ block: 'nearest' });
			return;
		} finally {
			this.saving = false;
		}
		this.reset();
		this.status.textContent = members.length ? localize('studio.team.saved', '预设已保存。') : localize('studio.team.cleared', '预设已清除。');
		this.toggle.focus();
	}
}
