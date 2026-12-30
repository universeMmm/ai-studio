/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import { TurnSkills, type AgentSkill } from '../../../src/vs/platform/ai/common/agentSkills.js';
import { getAgentTools } from '../../../src/vs/platform/ai/common/agentTools.js';
import type { AIMessage, AIRequestOptions } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { createTestAgent, MockAIModelService, MockConfigurationService } from './helpers/testMocks.js';

const root = URI.file('/tmp/test-workspace');
const definition = getAgentTools().find(tool => tool.name === 'Skill')!;
const options: AIRequestOptions = { model: 'mock', temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000, maxTokens: 2000 };
const body = 'private-marker ' + 'workflow text '.repeat(300) + 'final-marker';
function fixture(values: Partial<AgentSkill> = {}): AgentSkill {
	return { uri: URI.joinPath(root, '.agents/skills/spec/SKILL.md'), name: 'spec', automatic: true, manual: true,
		scope: 'project', source: 'demo · .agents/skills/spec', description: 'Prepare specifications', load: async () => body, ...values };
}
const args = () => ({ messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: 'check' }] as AIMessage[],
	tools: [definition], options, recorder: new InputRecorder('s', 'r') });
const signal = () => new AbortController().signal;

suite('Skill invocation lifecycle', () => {
	test('names are not handles and ids cannot be reused in another turn', () => {
		const one = fixture();
		const two = fixture({ uri: URI.joinPath(root, '.github/skills/spec/SKILL.md'), source: 'demo · .github/skills/spec' });
		const catalog = new TurnSkills([one, two, one]);
		const tool = catalog.definition(definition, options)!;
		const ids = tool.input_schema.properties.id.enum!;
		assert.equal(ids.length, 2);
		assert.notEqual(ids[0], ids[1]);
		assert.ok(!tool.description.includes(root.fsPath));
		for (const id of ['spec', one.uri.toString(), '__proto__', null]) { assert.equal(catalog.invocation(id, 'automatic', 'a', args()), undefined); }
		const replacement = new TurnSkills([two]);
		replacement.definition(definition, options);
		assert.equal(replacement.invocation(ids[0], 'automatic', 'a', args()), undefined);
		assert.equal(catalog.invocation(ids[0], 'manual', 'a', args()), undefined);
	});

	test('one full injection for an explicit attachment and automatic selection, without persisting the prompt', async () => {
		let reads = 0;
		const catalog = new TurnSkills([fixture({ selected: true, load: async () => { reads++; return body; } })]);
		const tool = catalog.definition(definition, options)!;
		const input = args();
		for (const mode of ['manual', 'automatic'] as const) {
			const call = catalog.invocation(tool.input_schema.properties.id.enum![0], mode, 'a', input)!;
			const result = await call.run(signal(), signal(), () => true);
			assert.ok(!result.includes('private-marker'));
		}
		assert.equal(reads, 1);
		assert.equal(String(input.messages[0].content).split(body).length, 2);
		const encoded = JSON.stringify(input.recorder.data);
		assert.doesNotMatch(encoded, /private-marker|final-marker|test-workspace|SKILL.md/);
		const receipt = JSON.parse(encoded);
		assert.equal(readInputRecord(receipt, 's', 'r')?.sources[0].skill?.mode, 'manual');
		receipt.sources[0].skill.source = '/private/user/path';
		assert.equal(readInputRecord(receipt, 's', 'r'), undefined);
	});

	test('manual-only skills never appear in the tool. Revocation and interruption discard late loads', async () => {
		for (const reason of ['permission', 'interrupt', 'stop']) {
			let allowed = true;
			const stop = new AbortController();
			const interrupt = new AbortController();
			const catalog = new TurnSkills([fixture({ selected: true, automatic: false, load: async token => {
				if (reason === 'permission') { allowed = false; }
				else { (reason === 'stop' ? stop : interrupt).abort(); assert.ok(token.isCancellationRequested); }
				return body;
			} })]);
			assert.equal(catalog.definition(definition, options), undefined);
			const input = args();
			const call = catalog.invocation(catalog.manual[0], 'manual', 'a', input)!;
			await assert.rejects(call.run(stop.signal, interrupt.signal, () => allowed));
			assert.equal(input.messages[0].content, SYSTEM_PROMPT);
			assert.equal(input.recorder.data.sources[0].treatment, 'omitted');
			assert.equal(catalog.hasLoaded, false);
		}
	});

	test('manual selection respects local tool permissions before reading or sending', async () => {
		for (const rule of ['deny', 'confirm']) {
			const config = new MockConfigurationService();
			await config.updateValue('ai.toolPermissions', { Skill: rule });
			const aiModelService = new MockAIModelService();
			let reads = 0;
			let requests = 0;
			const agent = createTestAgent({ configurationService: config, aiModelService });
			const stream = aiModelService.streamChat.bind(aiModelService);
			aiModelService.streamChat = (...args) => { requests++; return stream(...args); };
			let decisions = 0;
			const handle = agent.onDidAskQuestion(question => {
				decisions++;
				assert.ok(question.toolConfirmation?.detail.includes('demo · .agents/skills/spec'));
				agent.answerQuestion('', question.requestId);
			});
			try {
				await agent.run('read', { history: [], project: { root, trusted: true }, skills: [fixture({ selected: true,
					load: async () => { reads++; return body; } })] });
				assert.equal(decisions, rule === 'confirm' ? 1 : 0);
				assert.equal(reads, 0);
				assert.equal(requests, 0);
				assert.ok(agent.steps.some(step => step.toolName === 'Skill' && step.outcome === 'denied'));
			} finally { handle.dispose(); agent.dispose(); }
		}
	});
});
