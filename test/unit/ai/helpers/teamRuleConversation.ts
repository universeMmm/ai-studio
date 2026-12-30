/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { DisposableStore } from '../../../../src/vs/base/common/lifecycle.js';
import { hasKey } from '../../../../src/vs/base/common/types.js';
import type { IAIAgentService } from '../../../../src/vs/platform/ai/browser/aiAgentService.js';
import { InputRecorder, readInputRecord } from '../../../../src/vs/platform/ai/common/inputRecord.js';
import type { ModelTeam } from '../../../../src/vs/platform/ai/common/modelTeam.js';
import type { TurnProject } from '../../../../src/vs/platform/ai/common/projectConfiguration.js';
import { completeRuleScope, ruleIntent } from '../../../../src/vs/platform/ai/common/ruleRequest.js';
import { InMemoryStorageService } from '../../../../src/vs/platform/storage/common/storage.js';
import type { IWorkspace } from '../../../../src/vs/platform/workspace/common/workspace.js';
import { sessionRuleSnapshot } from '../../../../src/vs/workbench/contrib/chat/common/chatService/studioSessionRules.js';
import { LocalChatSessionUri } from '../../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';
import { type createTeamLoopback, loopbackUserPrompts } from './teamLoopback.js';
import type { prepareTeamRules } from './teamRules.js';

export function teamRuleSessions(workspace: IWorkspace, store: DisposableStore) {
	const storage = store.add(new InMemoryStorageService());
	const profile = 'team-profile';
	const original = LocalChatSessionUri.forSession('rules-origin');
	const sibling = LocalChatSessionUri.forSession('rules-sibling');
	const snapshot = (resource = original) => sessionRuleSnapshot(storage, workspace, profile, resource)!;
	return { original, sibling, profile, snapshot };
}

/** Consecutive foreground turns share one live agent. Only the user-facing
 * confirmation and the two local vendor responses are scripted. */
export async function runTeamRuleConversation(agent: IAIAgentService, project: TurnProject, workspace: IWorkspace,
	loop: Awaited<ReturnType<typeof createTeamLoopback>>, model: string, instruction: string, commonRule: string,
	prepareResearch: () => ModelTeam, verify: Awaited<ReturnType<typeof prepareTeamRules>>['verify'], store: DisposableStore) {
	const { original, sibling, snapshot } = teamRuleSessions(workspace, store);
	const first = 'PRIVATE_SESSION_STYLE_甲';
	const second = 'PRIVATE_SESSION_STYLE_乙';
	const declined = 'PRIVATE_SESSION_STYLE_拒绝';
	const provider = model === 'api' ? 'openai' : 'anthropic';
	let turn = 0;
	const change = async (message: string, input: { before?: string; after?: string }, approve: boolean, prior?: string) => {
		const before = loop.requests.length;
		const request = prior ? completeRuleScope(prior, message) : ruleIntent(message);
		assert.ok(request && hasKey(request, { action: true }));
		assert.equal(request.scope, 'session');
		const requestId = 'step-' + ++turn;
		const sessionId = original.toString();
		const inputRecorder = new InputRecorder(sessionId, requestId);
		const previous = snapshot();
		let reviews = 0;
		loop.enqueue(model, { tool: 'ProposeRuleChange', input });
		await agent.run(message, {
			requestId, sessionId, project, sourceUserMessage: message, inputRecorder, history: [],
			ruleChange: {
				request, clarifiedDraft: prior, current: previous.current, open: async () => previous,
				confirm: async review => {
					reviews++;
					assert.equal(agent.status, 'waiting_for_approval');
					assert.equal(review.location, previous.location);
					assert.equal(review.before, input.before);
					assert.equal(review.after, input.after);
					return approve;
				}
			}
		});
		assert.equal(reviews, 1, JSON.stringify(agent.steps));
		assert.equal(agent.lastResult?.status, 'success', JSON.stringify(agent.steps));
		assert.equal(loop.requests.length, before + 1);
		const sent = loop.requests[before];
		assert.equal(sent.provider, provider);
		assert.equal(sent.model, model);
		assert.deepEqual(loopbackUserPrompts(sent), [request.body]);
		assert.ok(Array.isArray(sent.body.tools));
		assert.deepEqual(sent.body.tools.map(entry => entry.function?.name ?? entry.name), ['ProposeRuleChange']);
		assert.doesNotMatch(JSON.stringify(sent.body), /PRIVATE_GLOBAL_STYLE|PRIVATE_PROJECT_STYLE|共同规则|PRIVATE_DRAFT|REPORT_/);
		assert.doesNotMatch(JSON.stringify(inputRecorder.data), /PRIVATE_|共同规则/);
		assert.equal(snapshot(sibling).value, '');
	};
	const research = async (expected: string, resource = original) => {
		const current = snapshot(resource);
		assert.equal(current.value, expected ? '- ' + expected + '\n' : '');
		const before = loop.requests.length;
		const sessionId = resource.toString();
		const requestId = 'step-' + ++turn;
		const inputRecorder = new InputRecorder(sessionId, requestId);
		inputRecorder.source({ kind: 'instruction', treatment: 'included' });
		await agent.run(instruction, { requestId, sessionId, project, sourceUserMessage: instruction, inputRecorder,
			history: [], sessionRules: current.value, team: prepareResearch() });
		assert.equal(agent.lastResult?.status, 'success', JSON.stringify(agent.steps));
		assert.deepEqual(agent.delegations.map(row => row.children?.map(child => child.status)),
			[['completed', 'completed'], ['completed', 'completed']]);
		const sent = loop.requests.slice(before);
		assert.equal(sent[0].model, model);
		assert.equal(sent.at(-1)?.model, model);
		const data = JSON.stringify(inputRecorder.data);
		assert.doesNotMatch(data, /PRIVATE_|共同规则|REPORT_/);
		const record = readInputRecord(JSON.parse(data), sessionId, requestId);
		assert.ok(record);
		verify(record, sent, current.value);
		for (const request of sent.slice(1, -1)) {
			assert.equal(loopbackUserPrompts(request).join('\n').split(commonRule).length - 1, 1);
		}
		for (const marker of [first, second, declined]) {
			assert.equal(JSON.stringify(sent).includes(marker), marker === expected);
		}
	};
	await change('当前会话', { after: first }, true, '增加规则：' + first);
	await research(first);
	await research('', sibling);
	await change('修改会话规则：把' + first + '改为' + declined, { before: first, after: declined }, false);
	await research(first);
	await change('修改会话规则：把' + first + '改为' + second, { before: first, after: second }, true);
	await research(second);
	await change('删除会话规则：' + second, { before: second }, true);
	await research('');
	assert.equal(loop.requests.length, 54);
}
