/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../base/common/objects.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import { getUserAIConfiguration } from './aiSecurityConfiguration.js';
import type { AttemptSide } from './attemptComparison.js';
import { currentTeamBinding, teamCatalog, type TeamChoice, type TeamModelRoute } from './modelTeam.js';

type Groups = Parameters<typeof teamCatalog>[0];
type Target = { readonly choice: TeamChoice; readonly route: TeamModelRoute };
const comparisonRoutes = new WeakSet<TeamModelRoute>();
const used = new WeakSet<TeamModelRoute>();

/** A selection in this dialog grants only two individual text requests.
 * It never changes the default, creates a team or stores a new endpoint. */
export type AttemptModelPair = Readonly<Record<AttemptSide, Target>> & {
	readonly signal: AbortSignal;
	current(): boolean;
};

/** Disallow team requests through a comparison route, comparison requests
 * through a general team grant, and any reuse of an approved side. */
export function acceptAttemptRoute(route: TeamModelRoute, comparison: boolean): boolean {
	if (!comparisonRoutes.has(route)) { return !comparison; }
	if (!comparison || used.has(route)) { return false; }
	used.add(route);
	return true;
}

export function attemptChoices(configuration: IConfigurationService, groups: Groups) {
	const { all } = teamCatalog(groups);
	if (['ai.modelId', 'ai.modelName', 'ai.apiBase', 'ai.apiType'].some(key => configuration.inspect(key).policyValue !== undefined)) { return; }
	const name = getUserAIConfiguration(configuration, 'ai.modelName', '');
	const model = getUserAIConfiguration(configuration, 'ai.modelId', '');
	const provider = getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai');
	const endpoint = getUserAIConfiguration(configuration, 'ai.apiBase', '');
	const primary = all.find(candidate => candidate.name === name && candidate.modelId === model && candidate.apiType === provider);
	if (!primary || groups.find(group => group.vendor === 'ai-studio' && group.name === name)?.settings?.[name]?.endpoint !== endpoint) { return; }
	const alternatives = all.filter(choice => choice.modelId !== primary.modelId || choice.apiType !== primary.apiType);
	return alternatives.length ? { primary, alternatives } : undefined;
}

export function bindAttemptModels(configuration: IConfigurationService, groups: () => Groups,
	primary: TeamChoice, alternate: TeamChoice, signal: AbortSignal): AttemptModelPair | undefined {
	const valid = () => {
		if (signal.aborted) { return false; }
		const choices = attemptChoices(configuration, groups());
		return !!choices && equals(choices.primary, primary) && choices.alternatives.some(choice => equals(choice, alternate));
	};
	if (!valid()) { return; }
	const [a, b] = teamCatalog(groups()).bind([{ role: 'A', model: primary.id }, { role: 'B', model: alternate.id }], signal, valid);
	const current = () => !!currentTeamBinding(a.route) && !!currentTeamBinding(b.route);
	if (!current()) { return; }
	comparisonRoutes.add(a.route);
	comparisonRoutes.add(b.route);
	return Object.freeze({
		A: Object.freeze({ choice: Object.freeze({ ...primary }), route: a.route }),
		B: Object.freeze({ choice: Object.freeze({ ...alternate }), route: b.route }),
		signal, current,
	});
}

export interface AttemptModelResult {
	readonly modelId: string;
	readonly name: string;
	readonly apiType: 'openai' | 'anthropic';
	readonly contextWindowTokens?: number;
	readonly elapsedMs: number;
	readonly state: 'completed' | 'failed' | 'cancelled';
	readonly submitted: boolean;
	readonly selectedBytes: number;
	readonly usage?: { inputTokens: number; outputTokens: number; charge?: { amount: number; currency: string } };
}
