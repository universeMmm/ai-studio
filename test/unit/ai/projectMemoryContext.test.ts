/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import type { AIMessage, AIRequestOptions } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { agentInputLimit, estimateAgentInputTokens } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { appendProjectMemory, memoryRequest, validMemoryProposal } from '../../../src/vs/platform/ai/common/projectMemoryContext.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { UserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { createAgentDeps, createTestAgent, MockAIModelService, MockFileService } from './helpers/testMocks.js';

const root = URI.file('/tmp/test-workspace');
const projectId = 'a'.repeat(64);
const snapshot = {
	projectId, revision: 'b'.repeat(64),
	entries: Array.from({ length: 32 }, (_, i) => ({ id: 'local-' + i, text: '构建编号 ' + i + ' 使用 ' + '项目约定'.repeat(40) + '。', updatedAt: 100 - i })),
};
const options: AIRequestOptions = {
	model: 'test', maxContextTokens: 32000, maxTokens: 2000, temperature: 0, thinking: false, cacheSystemPrompt: true,
};
const conversation = (): AIMessage[] => [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: '本轮提问和显式选择的材料' }];

suite('Project conventions in agent requests', () => {
	test('only an explicit request can propose one verbatim convention', () => {
		const text = '构建脚本使用 pnpm build。';
		for (const input of ['请记住项目约定：', '帮我记住', '保存为项目记忆：', 'Please remember: ']) {
			assert.equal(memoryRequest(input + text), text);
		}
		for (const input of ['如何记住项目约定？', '请记住临时约定', '记住这个项目\n' + text, '记住密码abc', '记住另一个项目的脚本', '请记住']) {
			assert.equal(memoryRequest(input), undefined);
		}
		assert.ok(validMemoryProposal(text, text));
		assert.ok(validMemoryProposal(text, text.slice(0, -1)));
		for (const other of ['pnpm build', '改用 npm install', text + ' 以下为回答', null, 1, { text }]) {
			assert.equal(validMemoryProposal(text, other), false);
		}
	});

	test('budgets full entries newest first, reports omissions, keeps the text and URI out of persisted receipts', () => {
		const recorder = new InputRecorder('s', 'r');
		const messages = conversation();
		appendProjectMemory(snapshot, root, messages, [], options, recorder);
		const [included, omitted] = recorder.data.sources;
		assert.equal(included.treatment, 'included');
		assert.equal(omitted.treatment, 'omitted');
		assert.equal(included.projectId, projectId);
		assert.equal(included.count! + omitted.count!, snapshot.entries.length);
		assert.equal(messages[1].content, conversation()[1].content);
		assert.ok(estimateAgentInputTokens(messages, []) <= agentInputLimit(options, 'chat'));
		for (const [i, entry] of snapshot.entries.entries()) {
			assert.equal(String(messages[0].content).includes(entry.text), i < included.count!);
		}
		const encoded = JSON.stringify(recorder.data);
		assert.doesNotMatch(encoded, /构建编号|test-workspace|local-0|bbbbbbbb/);
		const restored = JSON.parse(encoded);
		assert.ok(readInputRecord(restored, 's', 'r'));
		restored.sources[0].projectId = root.toString();
		assert.equal(readInputRecord(restored, 's', 'r'), undefined);
	});

	test('leaves an already full prompt intact, reports no entry after removal', () => {
		const messages = conversation();
		const recorder = new InputRecorder('s', 'r');
		appendProjectMemory({ ...snapshot, entries: [] }, root, messages, [], options, recorder);
		assert.equal(recorder.data.sources.length, 0);
		appendProjectMemory(snapshot, root, messages, [], { ...options, maxContextTokens: options.maxTokens + 128 + estimateAgentInputTokens(messages, []) }, recorder);
		assert.deepEqual(messages, conversation());
		assert.deepEqual(recorder.data.sources.map(s => [s.treatment, s.count]), [['omitted', 32]]);
	});

	test('a forced proposal cannot reach the host during restricted requests or with an unexpected root parameter', async () => {
		const aiModelService = new MockAIModelService();
		const agent = createTestAgent({ aiModelService });
		let proposals = 0;
		const project = { trusted: true, root };
		const projectMemory = { read: async () => undefined, propose: async () => { proposals++; return true; } };
		const text = '使用 pnpm build 构建';
		try {
			for (const change of [{ project: { trusted: false, root } }, { project: { trusted: true } }, { systemInitiated: true }, { readOnly: true }, { sessionExcerpt: '参考内容' }, {}]) {
				const toolInput = Object.keys(change).length ? { text } : { text, root: 'different' };
				aiModelService.setScript([{ type: 'tool_use', toolName: 'ProposeProjectMemory', toolInput }, { type: 'text', text: 'ok' }]);
				await agent.run('记住' + text, { project, projectMemory, history: [], ...change });
				assert.equal(proposals, 0);
				assert.ok(agent.steps.some(step => step.type === 'tool_result'));
			}
		} finally { agent.dispose(); }
	});

	test('LocalMemoryRecall still searches the old personal markdown files including legacy project labels', async () => {
		const files = new MockFileService();
		const deps = createAgentDeps({ fileService: files });
		const personal = new UserMemoryStore(files, deps.logService);
		const tools = new ToolExecutor(files, deps.logService, deps.diffStore, deps.indexService, deps.markerService,
			deps.workspaceContextService, deps.configurationService, undefined, undefined, undefined, personal);
		try {
			await personal.write({ name: 'legacy', type: 'project', description: 'Shared style', content: 'Prefer short answers' });
			const result = await tools.execute('LocalMemoryRecall', { query: 'STYLE' });
			assert.match(result, /legacy \(project\)/);
			assert.match(result, /Prefer short answers/);
			assert.doesNotMatch(result, /构建编号|Project Memory/);
			assert.equal((await tools.executeCall('ProposeProjectMemory', { text: '使用 pnpm' })).outcome, 'denied');
		} finally { files.dispose(); }
	});
});
