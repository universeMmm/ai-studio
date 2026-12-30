/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '../../../../../base/common/uri.js';
import { teamCatalog, teamRequest } from '../../../../../platform/ai/common/modelTeam.js';
import { ruleIntent } from '../../../../../platform/ai/common/ruleRequest.js';
import { isTeamAssignment, parseTeamAssignment, parseTeamCoordination } from '../../../../../platform/ai/common/teamAssignment.js';
import { ChatAgentLocation } from '../constants.js';
import { LocalChatSessionUri } from '../model/chatUri.js';
import type { IChatAgentData } from '../participants/chatAgents.js';
import type { IChatSendRequestOptions } from './chatService.js';

/** The gesture listener deliberately accepts a superset. Keep ordinary
 * requests such as “用 React 实现登录” on their original chat route. */
export function isStudioTeamDraft(text: string, groups: () => Parameters<typeof teamCatalog>[0]): boolean {
	if (ruleIntent(text) || teamRequest(text) !== undefined) { return true; }
	if (!isTeamAssignment(text)) { return false; }
	if (text.trimStart().startsWith('[@')) { return true; }
	try {
		const { models } = teamCatalog(groups());
		return !!(parseTeamCoordination(text, models) || parseTeamAssignment(text, models));
	} catch {
		// Only the local agent should diagnose a malformed assignment.
		return true;
	}
}

/** Pin the route before creating a contributed session, parsing commands,
 * removing history or asking a participant detector to inspect the draft.
 * The core agent must still redeem the one-time submission for this text. */
export function studioTeamRoute(resource: URI, location: ChatAgentLocation, agent: IChatAgentData | undefined, options: IChatSendRequestOptions) {
	if (!LocalChatSessionUri.isLocalSession(resource) || location !== ChatAgentLocation.Chat
		|| agent?.id !== 'ai-studio.chat' || !agent.isCore || !options.studioTeamSubmission
		|| options.queue || options.attempt || options.agentId || options.slashCommand || options.isSystemInitiated
		|| options.studioSlash || options.studioRetry || options.studioDelegationRetry || options.studioReplayProvider
		|| (options.agentIdSilent && options.agentIdSilent !== agent.id)) { return; }
	return { agent, options: { ...options, agentIdSilent: agent.id, noCommandDetection: true } };
}
