/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { StringSHA1 } from '../../../base/common/hash.js';
import { generateUuid } from '../../../base/common/uuid.js';
import type { AgentToolCall } from './toolRuntime.js';
import type { AITool } from './aiTypes.js';
import { getAICredentialTarget } from './aiSecurityConfiguration.js';
import { modelEndpoint } from './modelTransport.js';
import { isModelContextWindow } from './projectModel.js';

export interface TeamMember {
	readonly role: string;
	/** A local reference to one saved deployment, including the full endpoint. */
	readonly model: string;
}

interface Target {
	readonly modelId: string;
	readonly apiType: 'openai' | 'anthropic';
	readonly endpoint: string;
}

export interface TeamChoice extends Omit<Target, 'endpoint'> {
	readonly id: string;
	readonly name: string;
	readonly origin: string;
	readonly contextWindowTokens?: number;
}

export interface TeamLabel extends Omit<Target, 'endpoint'> {
	readonly role: string;
	readonly model: string;
}

export interface TeamModelRoute {
	readonly modelId: string;
}

export interface TeamParticipant {
	readonly label: TeamLabel;
	readonly route: TeamModelRoute;
	readonly contextWindowTokens?: number;
}

export type ModelTeam = readonly TeamParticipant[];

interface SavedGroup {
	readonly vendor: string;
	readonly name: string;
	readonly settings?: Record<string, Record<string, unknown>>;
}

// Only the local host can resolve a route. A tool argument, a saved transcript
// and a deserialized copy of a real route cannot select a provider.
const bindings = new WeakMap<TeamModelRoute, { target: Target & { signal: AbortSignal }; current: () => boolean }>();
const identities = new WeakMap<TeamParticipant, { identity: string; assignment?: TeamMember }>();
const workspaceRosters = new WeakSet<ModelTeam>();
const sessionTeams = new WeakMap<ModelTeam, string>();

export function sessionTeamSource(team: ModelTeam): string | undefined {
	return sessionTeams.get(team);
}

/** A generic request may coordinate only a complete, explicitly chosen
 * workspace list. An array reconstructed from individual routes is not it. */
export function isWorkspaceRoster(team: ModelTeam): boolean {
	return workspaceRosters.has(team);
}

export function issueTeamRoute(model: Target, signal: AbortSignal, current: () => boolean): TeamModelRoute {
	const { modelId, apiType, endpoint } = model;
	const route = Object.freeze({ modelId });
	bindings.set(route, { target: Object.freeze({ modelId, apiType, endpoint, signal }), current });
	return route;
}

export function currentTeamBinding(route: TeamModelRoute): (Target & { readonly signal: AbortSignal }) | undefined {
	const binding = bindings.get(route);
	return binding && !binding.target.signal.aborted && binding.current() ? binding.target : undefined;
}

/** A retry may compare a new grant to the original. Only a live participant
 * issued by the catalog can supply this identity, even with a genuine route. */
function liveMember(participant: TeamParticipant) {
	const identity = identities.get(participant);
	if (!identity) { return; }
	try {
		return currentTeamBinding(participant.route) ? identity : undefined;
	} catch { return; }
}

export function teamMemberIdentity(participant: TeamParticipant): string | undefined {
	return liveMember(participant)?.identity;
}

/** Only an explicit, per-turn assignment may be retried independently of
 * the saved team. This reference contains no provider connection details. */
export function teamAssignment(participant: TeamParticipant): TeamMember | undefined {
	return liveMember(participant)?.assignment;
}

function displayable(value: unknown): value is string {
	return typeof value === 'string' && !!value.trim() && value.length <= 256
		&& !/[\p{Cc}\p{Cf}]|:\/\/|(?:^|[^\p{L}\p{N}])(?:sk[-_]|AIza|ghp_|github_pat_|Bearer\s)|[?&](?:key|token|api_key)=/iu.test(value);
}

/** A rename, model substitution, changed path/query or duplicate configuration
 * requires choosing the model again. Keep connection details out of storage. */
export function teamCatalog(groups: readonly SavedGroup[], selected?: readonly string[]) {
	const studio = groups.filter(group => group.vendor === 'ai-studio');
	const targets = new Map<string, Target>();
	const all: TeamChoice[] = [];
	for (const group of studio) {
		const { name, settings } = group;
		if (!displayable(name) || studio.filter(g => g.name === name).length !== 1 || !settings || !Object.hasOwn(settings, name)) { continue; }
		const row = settings[name];
		if (!row || !['apiType', 'endpoint', 'modelId'].every(k => Object.hasOwn(row, k))) { continue; }
		const { apiType, endpoint, modelId, contextWindowTokens } = row;
		if ((apiType !== 'openai' && apiType !== 'anthropic') || typeof endpoint !== 'string' || !displayable(modelId) || modelId !== modelId.trim()) { continue; }
		let origin: string;
		try {
			if (endpoint) { modelEndpoint(endpoint); }
			origin = getAICredentialTarget(apiType, endpoint).origin;
		} catch { continue; }
		const fingerprint = new StringSHA1();
		fingerprint.update(JSON.stringify([name, apiType, endpoint, modelId]));
		const id = fingerprint.digest();
		targets.set(id, { apiType, endpoint, modelId });
		all.push(Object.freeze({ id, name, apiType, modelId, origin,
			...(isModelContextWindow(contextWindowTokens) && { contextWindowTokens }) }));
	}
	// Filter after resolving duplicate names. A removed deployment must
	// never make another connection with the same name eligible.
	const allowed = selected && new Set(selected);
	const models = allowed ? all.filter(item => allowed.has(item.id)) : all;
	return {
		all: [...all],
		models: [...models],
		bind(members: readonly TeamMember[], signal: AbortSignal, current: () => boolean, scope = '', adHoc = false, sessionDraft?: string): ModelTeam {
			const team = Object.freeze(validateTeam(members, models, !!sessionDraft).map(({ role, model }) => {
				const { apiType, name, modelId, contextWindowTokens } = models.find(choice => choice.id === model)!;
				const target = targets.get(model)!;
				const label = Object.freeze({ role, model: name, modelId, apiType });
				const participant = Object.freeze({ label, route: issueTeamRoute(target, signal, current), contextWindowTokens });
				const identity = new StringSHA1();
				identity.update(JSON.stringify(['studio-team-member-v1', scope, adHoc, role, name, apiType, target.endpoint, modelId, contextWindowTokens ?? null]));
				identities.set(participant, { identity: identity.digest(), assignment: adHoc ? Object.freeze({ role, model }) : undefined });
				return participant;
			}));
			if (adHoc && selected && selected.length === models.length && members.length === models.length
				&& members.every((member, i) => member.model === models[i].id)) { workspaceRosters.add(team); }
			if (adHoc && sessionDraft) { sessionTeams.set(team, sessionDraft.trim()); }
			return team;
		},
	};
}

export function readTeam(value: unknown, session = false): TeamMember[] {
	if (!Array.isArray(value) || !session && value.length > 8) { return []; }
	const members: TeamMember[] = [];
	for (const item of value) {
		if (!item || typeof item.role !== 'string' || typeof item.model !== 'string' || !/^[0-9a-f]{40}$/.test(item.model)) { return []; }
		members.push({ role: item.role, model: item.model });
	}
	return members;
}

export function validateTeam(members: readonly TeamMember[], models: readonly TeamChoice[], session = false): TeamMember[] {
	if (readTeam(members, session).length !== members.length || session && members.length > Math.max(8, models.length)) {
		throw new ExpectedError(session ? '请核对本轮协作模型。' : '请为最多 8 个角色选择有效模型。');
	}
	const names = new Set(['parent']);
	return members.map(({ role, model }) => {
		role = role.trim();
		if (!/^[\p{L}\p{N} _-]{1,24}$/u.test(role) || names.has(role.toLowerCase())) {
			throw new ExpectedError('职责名须唯一，限 1 至 24 个字母、汉字、数字、空格、下划线或短横线，不能使用 parent。');
		}
		names.add(role.toLowerCase());
		if (!models.some(item => item.id === model)) { throw new ExpectedError('“' + role + '”绑定的模型已移除或连接已变化，请重新选择。'); }
		return { role, model };
	});
}

/** Only the coordinator sees this per-turn roster. Model names, endpoints
 * and credentials are deliberately absent from the provider tool schema. */
export function teamAgentTool(tool: AITool, team: ModelTeam): AITool {
	const roles = team.map(item => item.label.role);
	const properties = { ...tool.input_schema.properties };
	delete properties.run_in_background;
	properties.member = { type: 'string', enum: roles, description: 'Workspace role responsible for this task. The host selects its saved model.' };
	return {
		name: tool.name, input_schema: { ...tool.input_schema, properties, required: [...new Set([...tool.input_schema.required, 'member'])] },
		description: 'Coordinate this request using the configured team: ' + JSON.stringify(roles)
			+ '. Delegate requested responsibilities to their matching members. Give each task a unique name. Use general-purpose for edits, verification for running tests, Explore or Plan for read-only work. Independent reads can run together. '
			+ 'Use dependsOn to pass completed reports to a later task. A failed prerequisite blocks that task. Do not delegate to the background. Share only relevant context. Summarize actual outcomes and failures by role.',
	};
}

export function teamRequest(text: string): string | undefined {
	const prefix = /^\s*团队[：:]/u.exec(text);
	return prefix ? text.slice(prefix[0].length).trim() : undefined;
}

/** An explicit list is a user-ordered pipeline. Validate every assignment
 * before the first one starts. Otherwise let the coordinator plan the work. */
export function teamAssignments(team: ModelTeam, task: string): AgentToolCall[] | undefined {
	if (!task.startsWith('[')) { return undefined; }
	const earlier: string[] = [];
	return task.split(/\r?\n/).filter(line => line.trim()).map(line => {
		const match = /^\s*\[([^\]]+)\]\s*(.+?)\s*$/u.exec(line);
		const name = match?.[1].trim();
		const prompt = match?.[2].trim();
		if (!name || !prompt || !team.some(m => m.label.role === name) || earlier.includes(name)) {
			throw new ExpectedError('请按“[角色] 任务”每行填写一项，使用已配置的角色，每个角色只出现一次。');
		}
		const input = { member: name, name, description: name + ' · ' + prompt.slice(0, 48), prompt,
			subagent_type: 'general-purpose', dependsOn: [...earlier] };
		earlier.push(name);
		return { id: generateUuid(), name: 'Agent', input };
	});
}
