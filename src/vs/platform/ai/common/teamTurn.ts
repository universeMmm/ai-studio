/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { type ModelTeam, type TeamChoice, type TeamMember, isWorkspaceRoster, sessionTeamSource, teamAssignment, teamRequest, validateTeam } from './modelTeam.js';
import { canSubmitTeamDraft, parseTeamAssignment, parseTeamCoordination, parseTeamModeAssignment, splitTeamRules, validateTeamRules } from './teamAssignment.js';

export type ChooseTeamModels = (choices: readonly TeamChoice[], name?: string) => Promise<readonly TeamChoice[] | undefined>;

export interface TeamTurn {
	/** Omitted only for the legacy workspace preset. */
	readonly members?: readonly TeamMember[];
	/** Explicit orders use the same validated pipeline as [role] tasks. */
	readonly pipeline?: string;
	/** Shared task after removing the explicitly named roster. */
	readonly coordination?: string;
}

function nextRole(roles: Set<string>, index: number, prompt?: string): string {
	// A prerequisite or a filename can mention a different role. Only use
	// the work that follows it for the label. Deliver the original prompt.
	const work = prompt?.replace(/`[^`]+`/gu, ' ')
		.replace(/^(?:根据|基于|参考|参照|按照|依据|结合|对照)[^，,。]*?(?:[，,]|(?=更新|编写|撰写|补充|修改|修复|写|做))/u, '')
		.replace(/^(?:为|给)[^，,。]+?(?=编写|撰写|补充|写|做)/u, '');
	const role = work?.match(/后端|前端|测试|文档|设计|审查|评审|部署|运维|验证|架构|调研/u)?.[0] ?? (prompt ? '任务 ' : '成员 ') + (index + 1);
	let name = role;
	for (let i = 2; roles.has(name); i++) { name = role + ' ' + i; }
	roles.add(name);
	return name;
}

// Role inference uses the actual assignment, before any collective request
// for research or tests. Repeat the same projection at the execution boundary.
function pipelineEntry(role: string, order: { prompt: string; direction?: string }): string {
	return '[' + role + '] ' + order.prompt + (order.direction ? '。' + order.direction : '');
}

/** A generic team request can also contain action verbs. Only a pipeline
 * matching every named deployment and task in the draft can run directly. */
export function matchesTeamPipeline(text: string, team: ModelTeam, pipeline: string, currentName?: string): boolean {
	if (!team.length || team.some(member => !teamAssignment(member))) { return false; }
	const models = team.map(({ label }) => ({ name: label.model, modelId: label.modelId }));
	try {
		const orders = sessionTeamSource(team) ? parseTeamModeAssignment(text, models, currentName, model => team[models.indexOf(model)].label.role)
			: parseTeamAssignment(text, models, currentName);
		return orders?.length === team.length && orders.every((order, i) => order.choices.includes(models[i]))
			&& pipeline === orders.map((order, i) => pipelineEntry(team[i].label.role, order)).join('\n');
	} catch { return false; }
}

/** Recheck the exact shared task, order and live grants before dispatch. */
export function matchesTeamCoordination(text: string, team: ModelTeam, coordination: string): boolean {
	if (team.length < 2 || team.length > 8) { return false; }
	const selected = new Set<string>();
	for (const [index, member] of team.entries()) {
		const assignment = teamAssignment(member);
		if (!assignment || assignment.role !== '成员 ' + (index + 1) || selected.has(assignment.model)) { return false; }
		selected.add(assignment.model);
	}
	const models = team.map(({ label }) => ({ name: label.model, modelId: label.modelId }));
	try {
		const parsed = parseTeamCoordination(text, models);
		if (!parsed && isWorkspaceRoster(team)) {
			const task = splitTeamRules(text).task;
			return !!coordination && !coordination.startsWith('[') && teamRequest(task) === coordination && !parseTeamAssignment(task, models);
		}
		return !!parsed && parsed.coordination === coordination && parsed.orders.length === team.length
			&& parsed.orders.every((order, i) => order.choices.includes(models[i]));
	} catch { return false; }
}

/** Resolve against the local catalog, before reading any project inputs.
 * Never treat an unmentioned provider as a fallback for a missing one. */
export async function planTeamTurn(
	text: string, models: readonly TeamChoice[], hasPreset: () => boolean, choose: ChooseTeamModels,
	workspace?: { readonly all: readonly TeamChoice[]; readonly selected?: readonly string[]; readonly currentName?: string; readonly modeRoles?: readonly TeamMember[] },
): Promise<TeamTurn | undefined> {
	if (workspace?.modeRoles && !canSubmitTeamDraft(text)) { return; }
	const draft = splitTeamRules(text);
	text = draft.task;
	const prefixed = teamRequest(text);
	const task = prefixed ?? text.trim();
	// Recognize excluded names too. Never send a partial order or silently
	// reinterpret an excluded alias as an ordinary request to another model.
	const known = workspace?.all ?? models;
	const mode = workspace?.modeRoles;
	const shared = parseTeamCoordination(text, known);
	const plannedRoles = new Map(mode?.map(({ model, role }) => [model, role]));
	const parsed = shared?.orders ?? (mode ? parseTeamModeAssignment(text, known, workspace?.currentName, choice => plannedRoles.get(choice.id))
		: parseTeamAssignment(text, known, workspace?.currentName));
	if (draft.rules !== undefined && (parsed || prefixed !== undefined || mode)) { validateTeamRules(draft.rules, known); }
	const orders = parsed?.map(order => {
		const choices = order.choices.filter(choice => models.includes(choice));
		if (order.choices.length && !choices.length) { throw new ExpectedError('“' + order.name + '”未加入工作区模型，请在项目设置中核对。'); }
		return { ...order, choices };
	});
	const roles = new Set<string>();
	const cancelled = '已取消本轮分配，没有发送给模型。';
	if (orders?.length) {
		if (orders.length > 8) { throw new ExpectedError('一轮最多分配 8 项任务。'); }
		const missing = orders.find(order => !order.choices.length);
		if (missing?.name === '你') { throw new ExpectedError('无法确认当前对话模型的连接，请核对模型后重新发送。'); }
		if (missing) {
			throw new ExpectedError('找不到模型“' + missing.name + '”。请使用已保存的配置名或模型 ID，或在模型菜单选择“分配模型任务”。');
		}
		const members: TeamMember[] = [];
		const lines: string[] = [];
		for (const order of orders) {
			const { name, prompt, choices } = order;
			const picked = choices.length === 1 ? choices : await choose(choices, name);
			if (picked?.length !== 1 || !choices.includes(picked[0])) { throw new ExpectedError(cancelled); }
			const choice = picked[0];
			if (shared && members.some(member => member.model === choice.id)) {
				throw new ExpectedError('共同任务不能重复选择同一个模型连接，请选择不同的配置。');
			}
			const assignedRole = !shared && plannedRoles.get(choice.id) === name;
			if (assignedRole && roles.has(name)) { throw new ExpectedError('同一职责请合并为一项任务。'); }
			const role = assignedRole ? name : nextRole(roles, members.length, shared ? undefined : prompt);
			roles.add(role);
			members.push({ role, model: choice.id });
			if (!shared) { lines.push(pipelineEntry(role, order)); }
		}
		if (shared) { return { members: validateTeam(members, models), coordination: shared.coordination }; }
		return { members: validateTeam(members, models), pipeline: lines.join('\n') };
	}
	if (!mode && prefixed === undefined) { return undefined; }
	if (!task) { throw new ExpectedError('请写下要分配的任务。'); }
	if (mode) {
		// The full session roster is available to the planner. Only a real
		// Agent call can start a member or send it any part of this request.
		if (models.length < 2 || workspace?.selected && workspace.selected.length !== models.length) {
			throw new ExpectedError('请核对当前工作区的协作模型。');
		}
		if (task.startsWith('[') || /^[\/@]/u.test(task)) { throw new ExpectedError('请用模型名称分配任务，或直接描述本次目标。'); }
		const planned = validateTeam(mode, models, true);
		const byModel = new Map(planned.map(({ model, role }) => [model, role]));
		if (byModel.size !== planned.length) { throw new ExpectedError('本次会话的分工存在重复模型。'); }
		const taken = new Set(planned.map(member => member.role));
		return { members: models.map(({ id }, index) => ({ model: id, role: byModel.get(id) ?? nextRole(taken, index) })) };
	}
	if (hasPreset()) { return {}; }
	if (task.startsWith('[')) { throw new ExpectedError('请直接写“[@模型配置名] 任务”，每行一项。'); }
	if (workspace?.selected) {
		if (workspace.selected.length !== models.length || !models.length) {
			throw new ExpectedError('工作区模型为空或连接已变化，请在项目设置中重新选择。');
		}
		if (models.length >= 2 && models.length <= 8) {
			return { members: models.map((item, index) => ({ role: nextRole(roles, index), model: item.id })), coordination: task };
		}
	}
	if (!models.length) { throw new ExpectedError('请先在“管理模型”中添加 OpenAI 或 Anthropic 兼容模型。'); }
	// The catalog can include connections from other projects in this profile.
	// A generic coordination request must not silently share with all of them.
	const selected = await choose(models);
	if (!selected?.length || selected.some(choice => !models.includes(choice))) { throw new ExpectedError(cancelled); }
	const members = selected.map((item, index) => ({ role: nextRole(roles, index), model: item.id }));
	return { members: validateTeam(members, models) };
}
