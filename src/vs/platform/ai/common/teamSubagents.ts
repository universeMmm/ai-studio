/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../nls.js';
import { getAgentTools } from './agentTools.js';
import type { AITool, SubAgentType } from './aiTypes.js';

/** Display-only fields from the live roster. Never pass a model route or
 * provider-supplied task ID to an approval card. */
export interface TeamRequester {
	readonly model: string;
	readonly role: string;
	/** Session teams number assigned tasks independently of role or model. */
	readonly memberTask?: number;
	/** Only private children have a local ordinal. */
	readonly ordinal?: number;
}

export function teamRequesterLabel({ memberTask, ordinal }: TeamRequester): string {
	if (ordinal !== undefined) {
		return memberTask !== undefined
			? localize('studio.requester.memberChild', '成员任务 {0} · 子代理 {1}', memberTask, ordinal)
			: localize('studio.requester.child', '子代理 {0}', ordinal);
	}
	return memberTask !== undefined
		? localize('studio.requester.member', '成员任务 {0}', memberTask)
		: localize('studio.requester.team', '团队成员');
}

export const teamResearchInstruction = 'Each assigned member can use Agent for one level of private work on its own model when permitted. '
	+ 'If the user requests private research, include it in the relevant member prompts. Keep independent research parallel and submit changes and tests in order. '
	+ 'Do not substitute extra team members or claim private tasks have run without evidence.';

export const memberTaskInstruction = 'You can optionally use Agent for one level of private tasks on your own model. '
	+ 'Group independent Explore and Plan calls for parallel research. Sequence changes and tests with dependsOn and wait for approval and results. '
	+ 'Give each a self-contained prompt. The host attaches shared rules. Inspect the reports and summarize the evidence and any failures yourself.';

/** A member may contact another running member by task name. This reduced
 * contract differs from the coordinator's general SendMessage definition. */
export function memberMessageTool(): AITool {
	const send = getAgentTools().find(tool => tool.name === 'SendMessage')!;
	return { ...send, description: 'Send plain text to one other running task of this request by its exact task name. No broadcast or protocol messages.' };
}

/** Independent of the coordinator's tool. A member cannot supply a route,
 * a different workspace, a background lifetime or a permission override. */
export function memberAgentTool(parent: SubAgentType): AITool {
	const types: SubAgentType[] = ['Explore', 'Plan'];
	if (parent === 'general-purpose' || parent === 'verification') { types.push('verification'); }
	if (parent === 'general-purpose') { types.push('general-purpose'); }
	return {
		name: 'Agent',
		description: 'Delegate a private task on your current model. Explore and Plan are read-only. When offered, use verification to run test commands (a successful command is required) and general-purpose for changes. No further delegation.',
		input_schema: {
			type: 'object',
			properties: {
				name: { type: 'string', description: 'Unique task name within this member.' },
				subagent_type: { type: 'string', enum: types },
				description: { type: 'string', description: 'Brief description of the work.' },
				prompt: { type: 'string', description: 'Task and relevant context for this private agent.' },
				dependsOn: { type: 'array', items: { type: 'string' }, description: 'Earlier private tasks whose successful reports are needed.' },
			},
			required: ['name', 'subagent_type', 'description', 'prompt'],
		},
	};
}

/** Run after ordinary schema validation, before an approval can be shown. */
export function validMemberTask(input: Record<string, unknown>, tool: AITool): boolean {
	const meaningful = (value: unknown) => typeof value === 'string' && /[^\s\p{Cc}\p{Cf}]/u.test(value);
	return Object.keys(input).every(key => Object.hasOwn(tool.input_schema.properties, key))
		&& meaningful(input.name) && meaningful(input.description) && meaningful(input.prompt)
		&& (input.dependsOn === undefined || Array.isArray(input.dependsOn) && input.dependsOn.every(meaningful));
}
