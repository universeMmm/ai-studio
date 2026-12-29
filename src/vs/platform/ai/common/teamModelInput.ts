/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import { agentContextLimits } from './contextCompaction.js';
import type { InputAttempt, InputRecord } from './inputRecord.js';
import { currentTeamBinding, teamAssignment, type TeamChoice, type TeamParticipant } from './modelTeam.js';
import { modelEndpoint } from './modelTransport.js';
import { projectConfigDigest } from './projectTemplateInput.js';
import { includesGlobalRules, includesProjectRules, includesSessionRules } from './ruleFiles.js';

/** One comparison, scoped to a local profile and the original turn. Never
 * store a connection ID, endpoint, model name, role or an executable route. */
export interface MemberConnectionCheck {
	readonly provider: 'openai' | 'anthropic';
	readonly url: string;
	readonly model: string;
	readonly version: string;
	readonly current: () => boolean;
}

interface Scope {
	readonly repository: string;
	readonly session: number;
	readonly request: number;
}

function version(scope: Scope, profile: string, id: string, provider: string): Promise<string> {
	const bytes = VSBuffer.fromString(JSON.stringify(['studio-member-connection-v1', scope.repository, scope.session, scope.request, profile, id, provider]));
	return projectConfigDigest(bytes).finally(() => bytes.buffer.fill(0));
}

export async function prepareMemberConnection(scope: Scope, profile: string, member: TeamParticipant): Promise<MemberConnectionCheck | undefined> {
	try {
		const live = currentTeamBinding(member.route);
		const id = teamAssignment(member)?.model;
		if (!live || !id || !profile || !profile.isWellFormed() || !/^[a-f0-9]{64}$/.test(scope.repository)) { return; }
		const { apiType, modelId, endpoint } = live;
		if (/[?#\\\p{Cc}\p{Cf}]/u.test(endpoint) || !endpoint.isWellFormed() || endpoint !== endpoint.trim()) { return; }
		const url = modelEndpoint(endpoint || (apiType === 'openai' ? 'https://api.openai.com/v1' : 'https://api.anthropic.com'));
		const base = url.pathname.replace(/\/+$/, '');
		url.pathname = base + (apiType === 'openai' ? '/chat/completions' : base.endsWith('/v1') ? '/messages' : '/v1/messages');
		const digest = await version(scope, profile, id, apiType);
		if (currentTeamBinding(member.route) !== live) { return; }
		return { provider: apiType, url: url.href, model: modelId, version: digest, current: () => teamAssignment(member)?.model === id };
	} catch { return; }
}

export type TeamConnectionState = 'same' | 'absent' | 'windowChanged' | 'unknown';

export function confirmedMemberTools(item: InputAttempt) {
	return item.memberTask !== undefined && item.purpose === 'chat' && item.stage === 'response' && !item.cancelled
		&& item.status !== undefined && item.status >= 200 && item.status < 300 ? item.memberTools : undefined;
}

export function teamInputOverview(record: InputRecord | undefined) {
	const tasks = new Set<number>();
	const children = new Set<string>();
	const requests: Pick<InputAttempt, 'memberConnection' | 'provider' | 'budget' | 'tools' | 'memberTools'>[] = [];
	let included = 0, unverified = 0;
	const rules: { global: number; project: number; session?: number; unverified: number } = { global: 0, project: 0, unverified: 0 };
	for (const item of record?.attempts ?? []) {
		if (item.memberTask === undefined || item.purpose !== 'chat' || item.stage === 'beforeSendFailed') { continue; }
		tasks.add(item.memberTask);
		if (item.memberChild !== undefined) { children.add(item.memberTask + '/' + item.memberChild); }
		if (item.sharedRules === 'included') { included++; }
		if (item.sharedRules === 'unverified') { unverified++; }
		if (item.memberRules?.state === 'included') {
			if (includesGlobalRules(item.memberRules.scope)) { rules.global++; }
			if (includesProjectRules(item.memberRules.scope)) { rules.project++; }
			if (includesSessionRules(item.memberRules.scope)) { rules.session = (rules.session ?? 0) + 1; }
		}
		if (item.memberRules?.state === 'unverified' || item.sharedRules === 'unverified') { rules.unverified++; }
		const tools = confirmedMemberTools(item);
		requests.push({
			memberConnection: item.memberConnection, provider: item.provider, budget: item.budget && { ...item.budget }, tools: item.tools,
			...(tools && { memberTools: { ...tools, definitions: [...tools.definitions] } }),
		});
	}
	if (!requests.length || !record) { return; }
	const scope = record.baseline?.ok && !record.limited && !record.cancelled && record.retryOf === undefined
		? { repository: record.baseline.repository, session: record.session, request: record.request } : undefined;
	return { scope, tasks: tasks.size, children: children.size, included, unverified, rules, requests, limited: record.limited };
}

export type TeamInputOverview = NonNullable<ReturnType<typeof teamInputOverview>>;

/** Check the workspace's current allowlist, never bind or probe a member from history.
 * A repeated assignment is a distinct task, not necessarily another provider. */
export async function reviewTeamConnections(info: TeamInputOverview, profile: string, choices: readonly TeamChoice[]): Promise<TeamConnectionState> {
	const { scope, requests } = info;
	if (!scope || !profile || !profile.isWellFormed() || !requests.length || requests.some(item => !item.memberConnection || !item.budget)) { return 'unknown'; }
	try {
		const known = new Map(await Promise.all(choices.map(async item => [await version(scope, profile, item.id, item.apiType), item] as const)));
		let changed = false;
		for (const item of requests) {
			const match = known.get(item.memberConnection!);
			if (!match || match.apiType !== item.provider) { return 'absent'; }
			const limits = agentContextLimits(match.contextWindowTokens, 8000);
			if (limits.maxContextTokens !== item.budget?.contextTokens || limits.maxTokens !== item.budget.outputTokens
				|| item.budget.windowSource !== (match.contextWindowTokens ? 'model' : 'fallback')) { changed = true; }
		}
		return changed ? 'windowChanged' : 'same';
	} catch { return 'unknown'; }
}
