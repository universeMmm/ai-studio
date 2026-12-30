/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { DelegationRecord } from './delegation.js';
import { type ModelTeam, type TeamLabel, sessionTeamSource, teamAssignment, teamRequest } from './modelTeam.js';
import { canSubmitTeamDraft, parseTeamCoordination, parseTeamModeAssignment } from './teamAssignment.js';
import { matchesTeamCoordination, matchesTeamPipeline } from './teamTurn.js';

/** The submitted draft, the per-turn grants and the execution mode must agree.
 * A prefixed list must not downgrade to a preset if the shared task is lost. */
export function matchesTeamRequest(source: string, team: ModelTeam, pipeline?: string, coordination?: string, currentName?: string): boolean {
	const mode = sessionTeamSource(team);
	if (mode !== undefined && (!canSubmitTeamDraft(mode) || mode !== source.trim() || team.some(member => !teamAssignment(member)))) { return false; }
	if (coordination !== undefined) {
		return pipeline === undefined && matchesTeamCoordination(source, team, coordination);
	}
	if (pipeline !== undefined) { return matchesTeamPipeline(source, team, pipeline, currentName); }
	const models = team.map(({ label }) => ({ name: label.model, modelId: label.modelId }));
	if (mode) {
		try {
			return models.length >= 2 && !parseTeamCoordination(source, models) && !parseTeamModeAssignment(source, models, currentName);
		} catch { return false; }
	}
	if (!teamRequest(source)) { return false; }
	return !parseTeamCoordination(source, models);
}

export const dynamicTeamInstruction = 'Team mode is active. The user may give only a goal, without a plan, rules or named assignees. '
	+ 'Infer the deliverables, dependencies and acceptance checks. Respect user-assigned responsibilities when provided. '
	+ 'Choose suitable roles for this goal, assign concrete tasks yourself with Agent, and use only the members needed. '
	+ 'Do not ask the user to choose roles. Run independent research together. Sequence edits, checks and documentation with dependsOn. '
	+ 'Inspect actual reports and revise later assignments as necessary. Avoid repeating completed work. '
	+ 'Never claim a task was performed unless a member reported it. Summarize verified results, failures and remaining work.';

/** The model sees numbered roles in the user's original order, never the
 * saved connection records. This instruction carries no user-provided task. */
export const coordinationInstruction = 'The user selected the participants for one shared task. Assign one concrete, non-overlapping task to EVERY role. Roles follow the named order or, for a workspace request, the host roster (first model = 成员 1, second = 成员 2, etc.). '
	+ 'Use Agent with a unique name and a self-contained prompt for each. Use dependsOn with the exact task names for handoffs. Include the names of peers for directed messages. '
	+ 'Do not retry a participant, substitute another model, or perform their work yourself. Once all participants have reported, summarize only the verified results.';

/** A role in an argument or a blocked row is not evidence of participation. */
function taskIssue(label: TeamLabel | undefined, row: DelegationRecord | undefined): string | undefined {
	if (label && row?.status === 'completed' && row.member?.role === label.role && row.member.model === label.model
		&& row.member.modelId === label.modelId && row.member.apiType === label.apiType && row.toolCalls !== undefined && row.text?.trim()) { return; }
	const reason = !row ? '未分配任务'
		: row.blockedByRole ? '「' + row.blockedByRole + '」尚未完成，本项未启动'
		: row.status === 'blocked' ? '任务受阻，未启动'
		: row.status === 'denied' ? '未获允许'
		: row.status === 'aborted' ? '已停止'
		: row.teamToolFailure ?? '没有返回有效结果';
	return reason.replace(/。$/u, '');
}

/** Prefer a concrete failure over an inconclusive or unstarted check.
 * Only summarize a single issue as "not run" or "unconfirmed". */
export function memberTaskFailure(member: TeamLabel, tasks: readonly DelegationRecord[]) {
	const issues = tasks.flatMap((row, index) => {
		const reason = taskIssue(member, row);
		return reason ? [{ row, index, reason }] : [];
	});
	if (!issues.length) { return; }
	const { row, index, reason } = issues.find(({ row }) =>
		row.status !== 'blocked' && !row.teamVerificationUnconfirmed && !row.teamCommandNotRun)
		?? issues.find(({ row }) => row.status !== 'blocked') ?? issues[0];
	const singleIssue = row.status === 'error' && issues.every(issue => issue.row === row || issue.row.status === 'blocked');
	return {
		teamToolFailure: '子代理 ' + (index + 1) + ' · ' + reason + '。',
		...(singleIssue && row.teamCommandNotRun && { teamCommandNotRun: row.teamCommandNotRun }),
		...(singleIssue && row.teamVerificationUnconfirmed && { teamVerificationUnconfirmed: true as const }),
	};
}

/** In dynamic mode count jobs, not candidates. A tester can legitimately
 * receive a second assignment and an unused connection is not a failure. */
export function dynamicTeamIssues(team: ModelTeam, records: readonly DelegationRecord[], sessionId: string, requestId: string) {
	const current = records.filter(row => row.sessionId === sessionId && row.requestId === requestId);
	const issues: string[] = [];
	for (const [index, row] of current.entries()) {
		const label = team.find(member => member.label.role === row.plannedMember?.role)?.label;
		const reason = taskIssue(label, row);
		// Only show host-issued labels. Never copy model-controlled task names,
		// error bodies or provider aliases into the final response.
		if (reason) { issues.push('- 第 ' + (index + 1) + ' 项' + (label ? '（' + label.role + '）' : '') + ' ' + reason); }
	}
	if (!issues.length) { return; }
	const completed = current.length - issues.length;
	return {
		completed,
		report: () => '本轮共分派 ' + current.length + ' 项任务，' + completed + ' 项返回了结果。以下任务未完成。\n\n' + issues.join('\n'),
	};
}

export function teamParticipation(team: ModelTeam, records: readonly DelegationRecord[], sessionId: string, requestId: string) {
	const current = records.filter(row => row.sessionId === sessionId && row.requestId === requestId);
	const remaining = team.filter(member => !current.some(row => row.plannedMember?.role === member.label.role));
	const problems = new Map<string, string>();
	for (const { label } of team) {
		const row = current.find(item => item.plannedMember?.role === label.role);
		const reason = taskIssue(label, row);
		if (reason) { problems.set(label.role, reason); }
	}
	const completed = team.length - problems.size;
	return {
		remaining, completed, incomplete: problems.size > 0, canRemind: remaining.length > 0 && problems.size === remaining.length,
		report(source: string): string {
			// Only echo identifiers the user typed. A model ID can point at a
			// private local alias that must not enter the conversation history.
			const models = team.map(({ label }) => ({ name: label.model, modelId: label.modelId }));
			const parsed = parseTeamCoordination(source, models);
			const rows = team.map(({ label }, index) => {
				const id = parsed?.orders[index].name;
				const name = id && /^[\p{L}\p{N} ._+/-]{1,64}$/u.test(id) ? label.role + '（' + id + '）' : label.role;
				return '- ' + name + ' ' + (problems.get(label.role) ?? '已返回结果');
			});
			return '本轮协作未完成，' + team.length + ' 个模型中有 ' + completed + ' 个返回了结果。\n\n' + rows.join('\n');
		},
	};
}
