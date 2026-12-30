/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { env } from '../../../src/vs/base/common/process.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { AgentRunOptions } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { MemoryStore } from '../../../src/vs/platform/ai/common/memoryStore.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import type { ToolDecision } from '../../../src/vs/platform/ai/common/toolPolicy.js';
import { UserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import type { IConfigurationChangeEvent } from '../../../src/vs/platform/configuration/common/configuration.js';
import { StudioEditorContext } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/studioEditorContext.js';
import { createAgentDeps, createTestAgent, MockAIModelService, MockConfigurationService, MockFileService } from './helpers/testMocks.js';

suite('Personal memory permissions for an agent turn', () => {
	const recall = { type: 'tool_use', toolName: 'LocalMemoryRecall', toolInput: { query: 'legacy' } };
	const done = { type: 'text', text: 'Done.' };
	const entry = { name: 'legacy', type: 'project', description: 'PRIVATE SUMMARY', content: 'PRIVATE BODY' } as const;
	let config: MockConfigurationService;
	let model: MockAIModelService;
	let files: MockFileService;
	let trust: Emitter<boolean>;
	let store: UserMemoryStore;
	let archive: MemoryStore;
	let agent: ReturnType<typeof createTestAgent>;
	let sent: { content: string; recall: boolean }[];
	let reads: number;
	const rule = (decision: ToolDecision) => config.setValue(toolPermissionsSetting, { LocalMemoryRecall: decision });

	setup(async () => {
		files = new MockFileService();
		model = new MockAIModelService();
		config = new MockConfigurationService();
		trust = new Emitter<boolean>();
		const deps = createAgentDeps({ fileService: files, configurationService: config, aiModelService: model });
		store = new UserMemoryStore(files, deps.logService);
		archive = new MemoryStore('/tmp/test-workspace', files, deps.logService);
		await store.write(entry);
		reads = 0;
		const list = store.list.bind(store);
		store.list = () => { reads++; return list(); };
		const contextService = new AIContextService(new StudioEditorContext(upcastPartial({})), files, deps.logService, deps.workspaceContextService, store);
		agent = createTestAgent({ ...deps, contextService });
		sent = [];
		const send = model.streamChat.bind(model);
		model.streamChat = (messages, tools, options, callbacks) => {
			sent.push({ content: JSON.stringify(messages), recall: tools.some(tool => tool.name === 'LocalMemoryRecall') });
			callbacks.onReasoning?.('MODEL REASONING');
			return send(messages, tools, options, callbacks);
		};
		model.setScript([done]);
	});

	teardown(() => {
		agent.dispose();
		files.dispose();
		trust.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
	});

	suite('Personal rule permissions', () => {
		const project = { root: URI.file('/tmp/test-workspace'), trusted: true };
		const file = URI.joinPath(URI.file((env.HOME || env.USERPROFILE)!), '.ai-studio/AGENT.md');
		const filePolicy = (decision: ToolDecision) => config.setValue(toolPermissionsSetting, { read_file: decision, LocalMemoryRecall: 'deny' });
		let ruleReads: number;

		setup(async () => {
			// Isolate the file grant from the independent memory-summary permission.
			filePolicy('allow');
			await files.writeFile(file, VSBuffer.fromString('PRIVATE RULE'));
			ruleReads = 0;
			const read = files.readFile.bind(files);
			files.readFile = (...args) => {
				if (args[0].path === file.path) { ruleReads++; }
				return read(...args);
			};
		});

		test('allow submits the home rule without retaining it or private reasoning in the project', async () => {
			await agent.run('hello', { project });
			assert.equal(agent.lastResult?.status, 'success');
			assert.equal(ruleReads, 1);
			assert.equal(reads, 0);
			assert.equal(sent.length, 1);
			assert.match(sent[0].content, /PRIVATE RULE/);
			assert.doesNotMatch(sent[0].content, /PRIVATE SUMMARY|PRIVATE BODY/);
			assert.equal(agent.memory.turns.at(-1)?.reasoningContent, undefined);
			const session = await archive.loadLastSession();
			assert.ok(session);
			assert.doesNotMatch(JSON.stringify(session), /PRIVATE RULE|MODEL REASONING/);
			assert.equal(config.onDidChangeConfigurationEmitter.hasListeners(), false);
		});

		for (const reason of ['deny', 'confirm', 'project disabled', 'untrusted project', 'untrusted workspace', 'denied without a project']) {
			test(reason + ' skips the personal rule without blocking conversation', async () => {
				const turn: AgentRunOptions = { project };
				if (reason === 'deny' || reason === 'confirm') { filePolicy(reason); }
				if (reason === 'denied without a project') { filePolicy('deny'); delete turn.project; }
				if (reason === 'project disabled') { turn.project = { ...project, config: { version: 1, disabledTools: ['read_file'] } }; }
				if (reason === 'untrusted project') { turn.project = { ...project, trusted: false }; }
				if (reason === 'untrusted workspace') { turn.userMemoryTrust = { isWorkspaceTrusted: () => false, onDidChangeTrust: trust.event }; }
				await agent.run('hello', turn);
				assert.equal(agent.lastResult?.status, 'success');
				assert.equal(ruleReads, 0);
				assert.equal(sent.length, 1);
				assert.doesNotMatch(sent[0].content, /PRIVATE RULE/);
				assert.equal(trust.hasListeners(), false);
				assert.equal(config.onDidChangeConfigurationEmitter.hasListeners(), false);
			});
		}

		for (const reason of ['silent policy change', 'trust lost and restored', 'deny then allow']) {
			test(reason + ' after inclusion stops the turn before dispatch', async () => {
				let started = 0;
				await agent.run('hello', {
					project, userMemoryTrust: { isWorkspaceTrusted: () => true, onDidChangeTrust: trust.event },
					onBeginAnswer: () => {
						started++;
						if (reason === 'silent policy change') { filePolicy('confirm'); }
						if (reason === 'trust lost and restored') { trust.fire(false); trust.fire(true); }
						if (reason === 'deny then allow') {
							filePolicy('deny');
							config.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === toolPermissionsSetting }));
							filePolicy('allow');
						}
					},
				});
				assert.equal(started, 1);
				assert.equal(ruleReads, 1);
				assert.equal(reads, 0);
				assert.equal(sent.length, 0);
				assert.equal(agent.lastResult?.status, 'cancelled');
				assert.ok(agent.steps.some(step => step.type === 'error' && step.content.includes('全局规则')));
				assert.equal(trust.hasListeners(), false);
				assert.equal(config.onDidChangeConfigurationEmitter.hasListeners(), false);
			});
		}

		test('memory access cannot authorize a follow-up request after the personal rule grant is withdrawn', async () => {
			config.setValue(toolPermissionsSetting, { read_file: 'allow', LocalMemoryRecall: 'allow' });
			model.setScript([recall, done]);
			await agent.run('hello', { project, onBeginAnswer: () => {
				if (sent.length) { config.setValue(toolPermissionsSetting, { read_file: 'deny', LocalMemoryRecall: 'allow' }); }
			} });
			assert.equal(sent.length, 1);
			assert.match(sent[0].content, /PRIVATE RULE/);
			assert.match(sent[0].content, /PRIVATE SUMMARY/);
			assert.doesNotMatch(sent[0].content, /PRIVATE BODY/);
			assert.equal(agent.lastResult?.status, 'cancelled');
			assert.ok(agent.steps.some(step => step.type === 'error' && step.content.includes('全局规则')));
			assert.equal(config.onDidChangeConfigurationEmitter.hasListeners(), false);
		});
	});

	for (const turn of [{}, { project: { trusted: true }, readOnly: true }]) {
		test('includes only the summary and keeps hidden reasoning out of history ' + (turn.project ? 'in read-only mode' : 'without a project'), async () => {
			await agent.run('hello', turn);
			assert.equal(agent.lastResult?.status, 'success');
			assert.equal(reads, 1);
			assert.equal(sent[0].recall, true);
			assert.match(sent[0].content, /PRIVATE SUMMARY/);
			assert.doesNotMatch(sent[0].content, /PRIVATE BODY/);
			assert.equal(agent.memory.turns.at(-1)?.reasoningContent, undefined);
			assert.equal(config.onDidChangeConfigurationEmitter.hasListeners(), false);
		});
	}

	for (const reason of ['denied', 'project disabled', 'untrusted project', 'untrusted workspace']) {
		test(reason + ' skips the store and rejects a forged recall call', async () => {
			const turn: AgentRunOptions = {};
			if (reason === 'denied') { rule('deny'); }
			if (reason === 'project disabled') { turn.project = { trusted: true, config: { version: 1, disabledTools: ['LocalMemoryRecall'] } }; }
			if (reason === 'untrusted project') { turn.project = { trusted: false }; }
			if (reason === 'untrusted workspace') { turn.userMemoryTrust = { isWorkspaceTrusted: () => false, onDidChangeTrust: trust.event }; }
			model.setScript([recall, done]);
			await agent.run('hello', turn);
			assert.equal(reads, 0);
			assert.equal(sent.length, 2);
			assert.ok(sent.every(request => !request.recall && !request.content.includes('PRIVATE')));
			assert.equal(agent.steps.find(step => step.type === 'tool_result')?.outcome, 'denied');
			assert.equal(trust.hasListeners(), false);
		});
	}

	test('confirm leaves recall available, requires a fresh approval per call and never injects the summary', async () => {
		rule('confirm');
		model.setScript([recall, recall, done]);
		const questions: (string | undefined)[] = [];
		agent.onDidAskQuestion(question => {
			questions.push(question.toolConfirmation?.name);
			agent.answerQuestion(questions.length === 1 ? 'allow-once' : '', question.requestId);
		});
		await agent.run('hello');
		assert.equal(reads, 0);
		assert.equal(sent[0].recall, true);
		assert.doesNotMatch(sent[0].content, /PRIVATE/);
		assert.match(sent[1].content, /PRIVATE BODY/);
		assert.deepEqual(questions, ['LocalMemoryRecall', 'LocalMemoryRecall']);
		assert.deepEqual(agent.steps.filter(step => step.type === 'tool_result').map(step => step.outcome), ['success', 'denied']);
		assert.doesNotMatch(JSON.stringify(agent.steps), /legacy|PRIVATE/);
		assert.equal(agent.memory.turns.at(-1)?.reasoningContent, undefined);
		assert.equal(agent.lastResult?.status, 'partial');
	});

	test('an approved long result reaches the model without copying the query or content into the project', async () => {
		await store.write({ ...entry, content: 'PRIVATE BODY '.repeat(210) + 'PRIVATE END' });
		rule('confirm');
		model.setScript([recall, done]);
		let detail: string | undefined;
		agent.onDidAskQuestion(question => {
			detail = question.toolConfirmation?.detail;
			agent.answerQuestion('allow-once', question.requestId);
		});
		await agent.run('hello');
		assert.match(detail ?? '', /legacy/);
		assert.match(sent[1].content, /PRIVATE END/);
		assert.equal(agent.lastResult?.status, 'success');
		assert.equal(await files.exists(URI.file('/tmp/test-workspace/.ai-studio/tool-outputs')), false);
		const session = await archive.loadLastSession();
		assert.ok(session);
		assert.equal(session.steps.find(step => step.type === 'tool_result')?.outcome, 'success');
		assert.doesNotMatch(JSON.stringify(session), /legacy|PRIVATE|MODEL REASONING/);
	});

	test('withdrawn permission while reading an approved file discards the body without cancelling the conversation', async () => {
		rule('confirm');
		model.setScript([recall, done]);
		agent.onDidAskQuestion(question => agent.answerQuestion('allow-once', question.requestId));
		const read = files.readFile.bind(files);
		let revoked = false;
		files.readFile = async (...args) => {
			const result = await read(...args);
			if (args[0].path.endsWith('/legacy.md')) { revoked = true; rule('deny'); }
			return result;
		};
		await agent.run('hello');
		assert.equal(revoked, true);
		assert.equal(sent.length, 2);
		assert.doesNotMatch(sent[1].content, /PRIVATE/);
		assert.equal(agent.steps.find(step => step.type === 'tool_result')?.outcome, 'denied');
		assert.equal(agent.memory.turns.at(-1)?.assistantMessage, 'Done.');
	});

	test('losing trust during the automatic read discards the result and lets the conversation continue', async () => {
		const list = store.list.bind(store);
		let trusted = true;
		store.list = async () => {
			const entries = await list();
			trusted = false;
			trust.fire(false);
			return entries;
		};
		await agent.run('hello', { userMemoryTrust: { isWorkspaceTrusted: () => trusted, onDidChangeTrust: trust.event } });
		assert.equal(reads, 1);
		assert.equal(agent.lastResult?.status, 'success');
		assert.equal(sent[0].recall, false);
		assert.doesNotMatch(sent[0].content, /PRIVATE/);
		assert.equal(trust.hasListeners(), false);
	});

	test('checks the policy again before sending, even without a configuration event', async () => {
		await agent.run('hello', { onBeginAnswer: () => rule('confirm') });
		assert.equal(reads, 1);
		assert.equal(agent.lastResult?.status, 'cancelled');
		assert.equal(sent.length, 0);
		assert.ok(agent.steps.some(step => step.type === 'error' && step.content.includes('用户记忆权限')));
	});

	test('trust revocation invalidates an injected summary for the entire turn', async () => {
		await agent.run('hello', {
			userMemoryTrust: { isWorkspaceTrusted: () => true, onDidChangeTrust: trust.event },
			onBeginAnswer: () => { trust.fire(false); trust.fire(true); },
		});
		assert.equal(agent.lastResult?.status, 'cancelled');
		assert.equal(sent.length, 0);
		assert.equal(trust.hasListeners(), false);
	});

	test('revocation after an approved recall prevents forwarding the body', async () => {
		rule('confirm');
		model.setScript([recall, done]);
		agent.onDidAskQuestion(question => agent.answerQuestion('allow-once', question.requestId));
		await agent.run('hello', { onBeginAnswer: () => {
			if (sent.length) {
				rule('deny');
				config.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === toolPermissionsSetting }));
				rule('confirm');
			}
		} });
		assert.equal(sent.length, 1);
		assert.doesNotMatch(sent[0].content, /PRIVATE/);
		assert.equal(agent.lastResult?.status, 'cancelled');
		assert.equal(config.onDidChangeConfigurationEmitter.hasListeners(), false);
	});

	test('withdrawal during an active request cancels the provider and releases permission listeners', async () => {
		const request = new AbortController();
		model.streamChat = () => {
			queueMicrotask(() => {
				rule('deny');
				config.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === toolPermissionsSetting }));
			});
			return request;
		};
		await agent.run('hello');
		assert.equal(request.signal.aborted, true);
		assert.equal(agent.lastResult?.status, 'cancelled');
		assert.equal(config.onDidChangeConfigurationEmitter.hasListeners(), false);
	});

	test('empty memory never blocks normal conversation after a permission change', async () => {
		await store.delete(entry.name);
		await agent.run('hello', { onBeginAnswer: () => rule('deny') });
		assert.equal(reads, 1);
		assert.equal(sent.length, 1);
		assert.doesNotMatch(sent[0].content, /PRIVATE/);
		assert.equal(agent.lastResult?.status, 'success');
	});
});
