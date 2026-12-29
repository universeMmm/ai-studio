/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AgentRunOptions } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { RuleChange, RuleReview } from '../../../src/vs/platform/ai/browser/ruleChange.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { createTestAgent, MockAIModelService, MockConfigurationService, MockFileService } from './helpers/testMocks.js';

suite('Isolated rule turn in the actual agent loop', () => {
	const project = { root: URI.file('/tmp/test-workspace'), trusted: true };
	const source = '增加项目规则：用 pnpm';
	const suggestion = { type: 'tool_use', toolName: 'ProposeRuleChange', toolInput: { after: '用 pnpm' } };
	let agent: ReturnType<typeof createTestAgent>, config: MockConfigurationService, model: MockAIModelService, files: MockFileService;
	let change: RuleChange, turn: AgentRunOptions;
	let opened: number;
	let reviews: RuleReview[], commits: string[], requests: { tools: string[]; content: string }[];
	setup(() => {
		model = new MockAIModelService();
		config = new MockConfigurationService();
		files = new MockFileService();
		agent = createTestAgent({ aiModelService: model, configurationService: config, fileService: files });
		reviews = [];
		commits = [];
		requests = [];
		opened = 0;
		change = {
			request: { action: 'add', scope: 'project', body: '用 pnpm' }, current: () => true,
			open: async () => {
				opened++;
				return { value: 'PRIVATE_OLD_RULE\n', location: 'AGENT.md', save: async (text, check) => { check(); commits.push(text); } };
			},
			confirm: async review => { reviews.push(review); return true; }
		};
		turn = { sessionId: 'chat', requestId: 'one', project, sourceUserMessage: source, ruleChange: change,
			history: [{ userMessage: 'PRIVATE_OLD_QUESTION', assistantMessage: 'PRIVATE_MODEL_SUGGESTION' }] };
		const stream = model.streamChat.bind(model);
		model.streamChat = (messages, tools, options, callbacks) => {
			requests.push({ tools: tools.map(tool => tool.name), content: JSON.stringify(messages) });
			return stream(messages, tools, options, callbacks);
		};
		model.setScript([suggestion]);
	});
	teardown(() => {
		agent.dispose();
		files.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
	});
	test('declines credential-like drafts before the first model request', async () => {
		for (const body of ['密码：example', 'token=example', 'sk-123456789', 'text\u202eabc']) {
			const text = '增加项目规则：' + body;
			await agent.run(text, { ...turn, sourceUserMessage: text, ruleChange: { ...change, request: { ...change.request, body } } });
			assert.equal(agent.lastResult?.status, 'failed');
		}
		assert.deepEqual(requests, []);
		assert.deepEqual(reviews, []);
		assert.deepEqual(commits, []);
	});
	test('one explicitly authorized suggestion, no past text, no delegation or follow-up request', async () => {
		await agent.run(source, turn);
		assert.equal(agent.lastResult?.status, 'success', JSON.stringify(agent.steps));
		assert.equal(opened, 1);
		assert.equal(requests.length, 1);
		assert.deepEqual(requests[0].tools, ['ProposeRuleChange']);
		assert.match(requests[0].content, /用 pnpm/);
		assert.doesNotMatch(requests[0].content, /PRIVATE_/);
		assert.equal(reviews.length, 1);
		assert.equal(reviews[0].after, '用 pnpm');
		assert.deepEqual(commits, ['PRIVATE_OLD_RULE\n- 用 pnpm\n']);
		assert.match(agent.steps.at(-1)!.content, /已增加一条项目规则/);
		assert.doesNotMatch(JSON.stringify(agent.lastResult), /PRIVATE_/);
	});
	test('a scope answer cannot substitute a different operation or text', async () => {
		const answer = { ...turn, sourceUserMessage: '项目', ruleChange: { ...change, clarifiedDraft: '增加规则：用 pnpm' } };
		await assert.rejects(agent.run('项目', { ...answer, ruleChange: { ...change, clarifiedDraft: '删除规则：用 pnpm' } }));
		await assert.rejects(agent.run('项目', { ...answer, ruleChange: { ...change, clarifiedDraft: '增加规则：用 npm' } }));
		await agent.run('项目', answer);
		assert.equal(agent.lastResult?.status, 'success');
		assert.deepEqual(commits, ['PRIVATE_OLD_RULE\n- 用 pnpm\n']);
		assert.equal(requests.length, 1);
	});

	test('a model cannot invoke proposal outside the foreground path', async () => {
		model.setScript([suggestion, { type: 'text', text: '结束' }]);
		await agent.run('讨论如何增加规则', { ...turn, sourceUserMessage: '讨论如何增加规则', ruleChange: undefined });
		assert.ok(requests.length);
		assert.ok(requests.every(item => !item.tools.includes('ProposeRuleChange')));
		assert.equal(opened, 0);
	});
	test('does not trust a text-only success or ordinary file call', async () => {
		for (const script of [{ type: 'text', text: '已经保存全部规则！' }, { type: 'tool_use', toolName: 'write_file', toolInput: { path: 'AGENT.md', content: 'X' } }]) {
			model.setScript([script]);
			await agent.run(source, turn);
			assert.equal(agent.lastResult?.status, 'failed');
			assert.doesNotMatch(JSON.stringify(agent.steps), /已经保存全部规则/);
		}
		assert.deepEqual(reviews, []);
		assert.deepEqual(commits, []);
	});
	test('invalid origin, old text, scope switching and read-only operations never open a file', async () => {
		for (const patch of [
			{ systemInitiated: true }, { readOnly: true }, { sourceUserMessage: '讨论规则' }, { project: { ...project, trusted: false } },
			{ project: { trusted: true } }, { sessionId: undefined }, { requestId: undefined }, { sessionExcerpt: 'X' },
			{ ruleChange: { ...change, request: { ...change.request, scope: 'session' as const } } },
		]) { await assert.rejects(agent.run(source, { ...turn, ...patch })); }
		assert.equal(opened, 0);
		assert.deepEqual(requests, []);
	});
	test('denied reads, edits and writes cannot be overridden by an explicit request', async () => {
		for (const name of ['read_file', 'edit_file', 'write_file']) {
			config.setValue(toolPermissionsSetting, { [name]: 'deny' });
			await agent.run(source, turn);
			assert.equal(agent.lastResult?.status, 'failed');
		}
		assert.equal(opened, 0);
		assert.deepEqual(requests, []);
	});
	test('a declined review or a revoked policy immediately before commit never saves', async () => {
		turn.ruleChange = { ...change, confirm: async () => false };
		await agent.run(source, turn);
		assert.match(agent.steps.at(-1)!.content, /已取消/);
		model.setScript([suggestion]);
		turn.ruleChange = { ...change, confirm: async () => { config.setValue(toolPermissionsSetting, { edit_file: 'deny' }); return true; } };
		await agent.run(source, turn);
		assert.equal(agent.lastResult?.status, 'failed');
		assert.deepEqual(commits, []);
	});
	test('session and cancellation guards are rechecked after a live confirmation', async () => {
		let valid = true;
		turn.ruleChange = { ...change, current: () => valid, confirm: async () => { valid = false; return true; } };
		await agent.run(source, turn);
		assert.equal(agent.lastResult?.status, 'failed');
		model.setScript([suggestion]);
		turn.ruleChange = { ...change, confirm: async () => { agent.stop(); return true; } };
		await agent.run(source, turn);
		assert.equal(agent.lastResult?.status, 'cancelled');
		assert.deepEqual(commits, []);
	});
});
