/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import type { AIMessage, AIRequestOptions, AITool } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { agentContextLimits, agentInputLimit, compactAgentContext, estimateAgentInputTokens, isModelContextWindow, resolveAgentContextLimits, type ContextCompactionStats } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import type { IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import { SYSTEM_PROMPT, withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { createAgentDeps, createTestAgent, MockConfigurationService } from './helpers/testMocks.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';

const options: AIRequestOptions = { model: 'test', maxTokens: 1000, maxContextTokens: 8000, temperature: 0, thinking: false, cacheSystemPrompt: false };
const instruction = 'Keep all original files and finish the requested analysis.';
function history(rounds = 5): AIMessage[] {
	const messages: AIMessage[] = [{ role: 'system', content: 'Never discard these project rules.' }, { role: 'user', content: instruction }];
	for (let i = 0; i < rounds; i++) {
		messages.push({ role: 'assistant', content: [{ type: 'tool_use', name: 'read_file', id: 'call-' + i, input: { path: i + '.txt' } }] });
		messages.push({ role: 'tool', content: [{ type: 'tool_result', tool_use_id: 'call-' + i, content: 'log line\n'.repeat(700) }] });
	}
	return messages;
}

suite('Agent context window source', () => {
	const endpoint = 'https://fixture.invalid/team/v1?deployment=alpha';
	const capability = { apiType: 'openai', endpoint, modelId: 'draft', contextWindowTokens: 48_000 };
	const fallback = { maxContextTokens: 128_000, maxTokens: 16_000, contextWindowSource: 'fallback' };
	const config = (setting: IConfigurationValue<unknown> = {}) => ({
		inspect<T>(key: string): IConfigurationValue<T> {
			const values: Record<string, IConfigurationValue<unknown>> = {
				'ai.modelContextTokens': { value: 128_000, defaultValue: 128_000, ...setting },
				'ai.apiType': { userValue: 'openai' }, 'ai.apiBase': { userValue: endpoint }, 'ai.modelId': { userValue: 'draft' },
			};
			return values[key] as IConfigurationValue<T>;
		},
	});

	test('registered defaults and workspace settings never become explicit limits or provider capabilities', () => {
		const settings = config({ value: 1_000_000, workspaceValue: 1_000_000, workspaceFolderValue: 512_000 });
		assert.deepStrictEqual(resolveAgentContextLimits(settings, undefined), fallback);
		assert.deepStrictEqual(resolveAgentContextLimits(settings, undefined, capability),
			{ maxContextTokens: 48_000, maxTokens: 12_000, contextWindowSource: 'model' });
		const repository = { inspect<T>(key: string): IConfigurationValue<T> {
			const value = settings.inspect<T>(key);
			return { ...value, userValue: undefined, workspaceValue: value.userValue };
		} };
		assert.deepStrictEqual(resolveAgentContextLimits(repository, undefined, capability), fallback);
	});

	test('manual overrides, including an explicit default, take precedence for both output reservations', () => {
		for (const [setting, expected] of [
			[{ userValue: 128_000 }, 128_000], [{ applicationValue: 96_000 }, 96_000],
			[{ userValue: 16_000, policyValue: 8192 }, 8192], [{ userValue: 16_000.9 }, 16_000],
		] as const) {
			for (const output of [16_000, 8000]) {
				const limits = resolveAgentContextLimits(config(setting), output, capability);
				assert.deepStrictEqual(limits, { ...agentContextLimits(expected, output), contextWindowSource: 'manual' });
				assert.equal(agentInputLimit(limits, 'summary'), expected - limits.maxTokens - 512);
				assert.equal(agentInputLimit(limits, 'chat'), expected - limits.maxTokens - 128);
			}
		}
		const main = resolveAgentContextLimits(config(), 16_000, capability);
		const delegate = resolveAgentContextLimits(config(), 8000, capability);
		assert.deepStrictEqual(main, { maxContextTokens: 48_000, maxTokens: 12_000, contextWindowSource: 'model' });
		assert.deepStrictEqual(delegate, { ...main, maxTokens: 8000 });
	});

	test('cross-protocol, model, route and query changes invalidate a previously saved declaration', () => {
		for (const changes of [
			{ apiType: 'anthropic' }, { modelId: 'Draft' }, { modelId: 'other' }, { endpoint: endpoint.replace('https:', 'http:') },
			{ endpoint: endpoint.replace('team', 'team2') }, { endpoint: endpoint.replace('alpha', 'beta') },
			{ endpoint: 'https://another.invalid/team/v1?deployment=alpha' }, { endpoint: '' },
		]) {
			assert.deepStrictEqual(resolveAgentContextLimits(config(), undefined, { ...capability, ...changes }), fallback);
		}
		for (const candidate of [null, 32_000, [], {}, Object.create(capability), { ...capability, contextWindowTokens: undefined, maxTokens: 32_000 }]) {
			assert.deepStrictEqual(resolveAgentContextLimits(config(), undefined, candidate), fallback);
		}
	});

	test('invalid declarations do not change the existing 128000 fallback or disclose model metadata', () => {
		for (const count of [null, undefined, '128000', true, NaN, Infinity, 4095, 4096.1, 2_000_001]) {
			assert.equal(isModelContextWindow(count), false);
			assert.deepStrictEqual(resolveAgentContextLimits(config(), undefined, { ...capability, contextWindowTokens: count }), fallback);
		}
		for (const count of [4096, 2_000_000]) {
			const limits = resolveAgentContextLimits(config({ userValue: -1 }), undefined, { ...capability, contextWindowTokens: count, apiKey: 'synthetic' });
			assert.deepStrictEqual(limits, { ...agentContextLimits(count, undefined), contextWindowSource: 'model' });
		}
	});

	for (const source of ['manual', 'model', 'fallback'] as const) {
		test('records the ' + source + ' window for a full parent, child and parent continuation', async () => {
			const settings = new MockConfigurationService();
			const deps = createAgentDeps({ configurationService: settings });
			const modelId = deps.aiModelService.currentModelId;
			settings.setValue('ai.apiType', 'openai');
			settings.setValue('ai.apiBase', endpoint);
			settings.setValue('ai.modelId', modelId);
			settings.setValue('ai.chat.maxTokens', 16_000);
			if (source === 'manual') { settings.setValue('ai.modelContextTokens', 24_000); }
			const modelWindow = { apiType: 'openai' as const, modelId, endpoint: source === 'fallback' ? endpoint + '-changed' : endpoint, contextWindowTokens: 48_000 };
			const recorder = new InputRecorder('session', 'turn');
			recorder.source({ kind: 'instruction', treatment: 'included' });
			deps.contextService.buildContext = async input => {
				const user: AIMessage = { role: 'user', content: input.instruction };
				input.inputRecorder?.bindInstruction(user);
				return [user];
			};
			const dispatched: unknown[][] = [];
			deps.aiModelService.streamChat = (messages, tools, request, callbacks) => {
				const order = dispatched.push([request.contextWindowSource, request.maxContextTokens, request.maxTokens]);
				const trace = new ModelRequestTrace('openai', request.onRequestTrace!);
				trace.submitted(JSON.stringify({ messages: withSystemPrompt(messages), tools }));
				trace.response(200);
				queueMicrotask(() => {
					if (order === 1) {
						callbacks.onToolUse('Agent', { description: 'check', prompt: 'inspect the draft' }, 'child');
						callbacks.onDone('tool_use');
					} else {
						callbacks.onToken(order === 2 ? 'child answer' : 'final answer');
						callbacks.onDone('end_turn');
					}
				});
				return new AbortController();
			};
			const agent = createTestAgent(deps);
			try {
				await agent.run('parent task', { sessionId: 'session', requestId: 'turn', modelWindow, inputRecorder: recorder });
				const tokens = source === 'manual' ? 24_000 : source === 'model' ? 48_000 : 128_000;
				const expected = [16_000, 8000, 16_000].map(output => [source, tokens, Math.min(output, tokens / 4)]);
				assert.deepStrictEqual(dispatched, expected);
				const serialized = JSON.stringify(recorder.data);
				assert.ok(!serialized.includes(endpoint));
				const record = readInputRecord(JSON.parse(serialized), 'session', 'turn');
				assert.ok(record);
				assert.deepStrictEqual(record.attempts.map(a => a.delegate), [undefined, 1, undefined]);
				assert.deepStrictEqual(record.attempts.map(({ budget }) => [budget?.windowSource, budget?.contextTokens, budget?.outputTokens]), expected);
				// Legacy budgets have no source. Reading those must not invent one.
				for (const attempt of record.attempts) { delete attempt.budget!.windowSource; }
				const legacy = readInputRecord(record, 'session', 'turn');
				assert.ok(legacy && legacy.attempts.every(a => a.budget && a.budget.windowSource === undefined));
				Object.assign(record.attempts[1].budget!, { windowSource: 'untrusted' });
				assert.strictEqual(readInputRecord(record, 'session', 'turn'), undefined);
			} finally {
				agent.dispose();
				settings.onDidChangeConfigurationEmitter.dispose();
			}
		});
	}
});

suite('Agent context compaction', () => {
	test('small windows budget the implicit system prompt once and keep a valid result above the early trigger', async () => {
		for (const prompt of ['Custom instruction', SYSTEM_PROMPT]) {
			const messages = history(3);
			messages[0] = { role: 'system', content: prompt };
			let passes = 0;
			const output = await compactAgentContext({
				messages, tools: [], options, instruction, signal: new AbortController().signal, includeDefaultPrompt: true,
				summarize: async (request, maxTokens) => {
					const estimate = estimateAgentInputTokens(withSystemPrompt(request), []);
					assert.ok(estimate <= agentInputLimit({ ...options, maxTokens }, 'summary'));
					passes++;
					return 'summary';
				},
			});
			assert.equal(passes, 2);
			assert.equal(output[0], messages[0]);
			assert.ok(estimateAgentInputTokens(withSystemPrompt(output), []) <= agentInputLimit(options, 'chat'));
		}
	});

	test('reports one numeric observation after all accepted passes without double-counting intermediate summaries', async () => {
		for (const rounds of [5, 11]) {
			const messages = history(rounds);
			messages.splice(1, 0, { role: 'system', content: 'PRIVATE_RULE' });
			// An older verbatim task is protected separately from the current structured user message.
			messages.splice(3, 0, { role: 'user', content: [{ type: 'text', text: instruction }] });
			messages[4].reasoningContent = 'PRIVATE_REASONING';
			const observations: ContextCompactionStats[] = [];
			let passes = 0;
			const result = await compactAgentContext({
				messages, tools: [], options, instruction, signal: new AbortController().signal,
				summarize: async () => {
					assert.strictEqual(observations.length, 0);
					passes++;
					return 'PRIVATE_SUMMARY';
				},
				onCompacted: stats => observations.push(stats),
			});
			assert.strictEqual(passes, rounds === 5 ? 2 : 4);
			assert.deepStrictEqual(observations, [{
				compressedMessages: rounds === 5 ? 8 : 16, retainedHistoryMessages: 1,
				retainedToolMessages: rounds === 5 ? 2 : 6, retainedCurrentUser: 1, retainedSystemMessages: 2, summaryPasses: passes,
			}]);
			assert.ok(Object.values(observations[0]).every(Number.isSafeInteger));
			assert.strictEqual(observations[0].compressedMessages, messages.filter(message => !result.includes(message)).length);
			assert.ok(result.includes(messages[3]));
		}
	});

	test('does not claim absent instructions or user messages were retained', async () => {
		const messages = history().slice(2);
		const observations: ContextCompactionStats[] = [];
		await compactAgentContext({
			messages, tools: [], options, instruction, signal: new AbortController().signal,
			summarize: async () => 'summary', onCompacted: stats => observations.push(stats),
		});
		assert.deepStrictEqual(observations, [{
			compressedMessages: 8, retainedHistoryMessages: 0, retainedToolMessages: 2,
			retainedCurrentUser: 0, retainedSystemMessages: 0, summaryPasses: 2,
		}]);
	});

	test('no observations for unchanged history, even above the trigger when no history can be removed', async () => {
		for (const length of [5, 6000]) {
			const messages: AIMessage[] = [{ role: 'system', content: 'rule '.repeat(length) }, { role: 'user', content: instruction }];
			let reports = 0;
			const result = await compactAgentContext({
				messages, tools: [], options, instruction, signal: new AbortController().signal,
				summarize: async () => assert.fail('no removable history'), onCompacted: () => { reports++; },
			});
			assert.deepStrictEqual(result, messages);
			assert.strictEqual(reports, 0);
		}
	});

	test('later cancellation, invalid summaries and the final budget limit discard every provisional observation', async () => {
		for (const reason of ['cancel', 'fail', 'empty', 'expanding', 'budget']) {
			const messages = history(reason === 'budget' ? 12 : 5);
			const snapshot = JSON.stringify(messages);
			const controller = new AbortController();
			let reports = 0;
			let passes = 0;
			await assert.rejects(compactAgentContext({
				messages, tools: [], options, instruction, signal: controller.signal,
				summarize: async () => {
					if (++passes === 1 || reason === 'budget') { return 'summary'; }
					if (reason === 'fail') { throw new Error('failed on a later pass'); }
					if (reason === 'cancel') { controller.abort(); }
					return reason === 'expanding' ? 'large '.repeat(20000) : '';
				},
				onCompacted: () => { reports++; },
			}));
			assert.strictEqual(passes, reason === 'budget' ? 4 : 2);
			assert.strictEqual(reports, 0);
			assert.strictEqual(JSON.stringify(messages), snapshot);
		}
	});

	test('an observer exception cannot discard accepted messages or trigger extra summarization', async () => {
		const messages = history();
		let passes = 0;
		const result = await compactAgentContext({
			messages, tools: [], options, instruction, signal: new AbortController().signal,
			summarize: async () => { passes++; return 'summary'; },
			onCompacted: () => { throw new Error('observer disposed'); },
		});
		assert.strictEqual(passes, 2);
		assert.ok(result.length < messages.length && result.includes(messages[1]));
	});

	test('counts tool input, output and tool schemas in the actual request budget', () => {
		const baseline = estimateAgentInputTokens([], []);
		const messages: AIMessage[] = [
			{ role: 'assistant', content: [{ type: 'tool_use', id: 'a', input: { value: 'a'.repeat(10000) } }] },
			{ role: 'tool', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'b'.repeat(10000) }] },
		];
		const tool: AITool = { name: 'example', description: 'c'.repeat(10000), input_schema: { type: 'object', properties: {}, required: [] } };
		assert.ok(estimateAgentInputTokens(messages, []) > baseline + 4000);
		assert.ok(estimateAgentInputTokens(messages, [tool]) > estimateAgentInputTokens(messages, []) + 1900);
	});

	test('shrinks long tool history while preserving rules, task and complete recent tool batch', async () => {
		const messages = history();
		messages[2].reasoningContent = 'PRIVATE_PROTOCOL_REASONING';
		const original = JSON.stringify(messages);
		const summaries: AIMessage[][] = [];
		const next = await compactAgentContext({
			messages, tools: [], options, instruction, signal: new AbortController().signal,
			summarize: async request => { summaries.push(JSON.parse(JSON.stringify(request))); return 'Read several logs. Preserve files; remaining analysis is pending.'; },
		});
		assert.ok(summaries.length > 0);
		assert.ok(estimateAgentInputTokens(next, []) < estimateAgentInputTokens(messages, []));
		assert.ok(estimateAgentInputTokens(next, []) <= options.maxContextTokens - options.maxTokens - 128);
		assert.deepStrictEqual(next[0], messages[0]);
		assert.deepStrictEqual(next[1], messages[1]);
		assert.deepStrictEqual(next.slice(-2), messages.slice(-2));
		for (const request of summaries) {
			assert.ok(!JSON.stringify(request).includes('PRIVATE_PROTOCOL_REASONING'), 'hidden protocol reasoning must not become summary text');
			assert.ok(estimateAgentInputTokens(request, []) < options.maxContextTokens - 1024);
			const summarized = JSON.parse(request[1].content as string) as AIMessage[];
			const blocks = summarized.flatMap(message => Array.isArray(message.content) ? message.content : []);
			assert.deepStrictEqual(blocks.filter(block => block.type === 'tool_use').map(block => block.id), blocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id));
		}
		assert.strictEqual(JSON.stringify(messages), original, 'source messages must stay available for recovery');
	});

	test('summary failure and cancellation leave the source history unchanged', async () => {
		for (const cancel of [false, true]) {
			const messages = history();
			const original = JSON.stringify(messages);
			const controller = new AbortController();
			await assert.rejects(compactAgentContext({
				messages, tools: [], options, instruction, signal: controller.signal,
				summarize: async () => { if (cancel) { controller.abort(); return 'summary'; } throw new Error('summary failed'); },
			}));
			assert.strictEqual(JSON.stringify(messages), original);
		}
	});

	test('rejects empty or expanding summaries without changing history', async () => {
		for (const summary of ['', 'long summary '.repeat(20000)]) {
			const messages = history();
			const original = JSON.stringify(messages);
			await assert.rejects(compactAgentContext({ messages, tools: [], options, instruction, signal: new AbortController().signal, summarize: async () => summary }));
			assert.strictEqual(JSON.stringify(messages), original);
		}
	});

	test('does not split a pending tool batch or erase oversized fixed instructions', async () => {
		const pending = history();
		pending.pop();
		await assert.rejects(compactAgentContext({ messages: pending, tools: [], options, instruction, signal: new AbortController().signal, summarize: async () => 'summary' }), /工具调用尚未完成/);
		const fixed: AIMessage[] = [{ role: 'system', content: 'rules '.repeat(15000) }, { role: 'user', content: instruction }];
		await assert.rejects(compactAgentContext({ messages: fixed, tools: [], options, instruction, signal: new AbortController().signal, summarize: async () => { throw new Error('must not run'); } }), /没有可安全压缩/);
	});

	test('uses the configured model window and reserves response space for smaller models', async () => {
		assert.deepStrictEqual(agentContextLimits(8000, 16000), { maxContextTokens: 8000, maxTokens: 2000 });
		assert.deepStrictEqual(agentContextLimits(128000, 16000), { maxContextTokens: 128000, maxTokens: 16000 });
		let calls = 0;
		await compactAgentContext({ messages: history(), tools: [], options: { ...options, maxContextTokens: 128000 }, instruction, signal: new AbortController().signal, summarize: async () => { calls++; return 'summary'; } });
		assert.strictEqual(calls, 0);
		await compactAgentContext({ messages: history(), tools: [], options, instruction, signal: new AbortController().signal, summarize: async () => { calls++; return 'summary'; } });
		assert.ok(calls > 0);
	});

	test('main agent sends the compacted messages to the next actual model request', async () => {
		const deps = createAgentDeps();
		const config = new MockConfigurationService();
		config.setValue('ai.modelContextTokens', 16000);
		config.setValue('ai.chat.maxTokens', 1000);
		deps.configurationService = config as unknown as typeof deps.configurationService;
		const messages = history();
		deps.contextService.buildContext = async () => messages;
		const requests: { messages: AIMessage[]; tools: AITool[]; options: AIRequestOptions }[] = [];
		deps.aiModelService.streamChat = (active, tools, requestOptions, callbacks) => {
			requests.push({ messages: JSON.parse(JSON.stringify(active)), tools, options: requestOptions });
			queueMicrotask(() => { callbacks.onToken(tools.length ? 'Done' : 'SUMMARY: Earlier files were examined. Continue the requested analysis.'); callbacks.onDone('end_turn'); });
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		const deltas: string[] = [];
		try {
			await agent.run(instruction, { onTextDelta: text => deltas.push(text) });
			assert.strictEqual(agent.status, 'stopped');
			assert.ok(requests.some(request => !request.tools.length), 'a summary should be requested');
			assert.deepStrictEqual(deltas, ['Done'], 'summary text must not be published as a chat response');
			const actual = requests.find(request => request.tools.length)!;
			assert.ok(actual);
			assert.ok(JSON.stringify(actual.messages).includes('SUMMARY:'));
			assert.ok(estimateAgentInputTokens(actual.messages, actual.tools) < estimateAgentInputTokens(messages, actual.tools));
			assert.strictEqual(actual.options.maxContextTokens, 16000);
		} finally { agent.dispose(); }
	});

	for (const child of [false, true]) {
		test(`${child ? 'child' : 'main'} agent compacts growing tool messages during the same task`, async () => {
			const deps = createAgentDeps();
			const config = new MockConfigurationService();
			config.setValue('ai.modelContextTokens', 16000);
			config.setValue('ai.chat.maxTokens', 1000);
			deps.configurationService = config as unknown as typeof deps.configurationService;
			deps.contextService.buildContext = async () => [{ role: 'system', content: 'Keep the project rules.' }, { role: 'user', content: instruction }];
			deps.fileService.readFile = async () => ({ value: VSBuffer.fromString('log line\n'.repeat(700)) } as Awaited<ReturnType<typeof deps.fileService.readFile>>);
			let turns = 0;
			let summaries = 0;
			const normalRequests: AIMessage[][] = [];
			deps.aiModelService.streamChat = (active, tools, requestOptions, callbacks) => {
				assert.strictEqual(requestOptions.maxContextTokens, 16000);
				assert.strictEqual(requestOptions.contextWindowSource, 'manual');
				assert.ok(estimateAgentInputTokens(active, tools) <= requestOptions.maxContextTokens - requestOptions.maxTokens);
				if (tools.length) { normalRequests.push(JSON.parse(JSON.stringify(active))); }
				queueMicrotask(() => {
					if (!tools.length) { summaries++; callbacks.onToken('SUMMARY: Earlier logs examined. Continue analysis.'); callbacks.onDone('end_turn'); }
					else if (++turns <= 5) {
						callbacks.onToolUse('read_file', { path: 'log.txt', note: 'prior context '.repeat(500) }, 'read-' + turns);
						callbacks.onDone('tool_use');
					} else { callbacks.onToken('Done'); callbacks.onDone('end_turn'); }
				});
				return new AbortController();
			};
			if (child) {
				const manager = new SubAgentManager(deps.aiModelService, deps.logService, deps.fileService, deps.workspaceContextService, deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService);
				const results = await manager.execute([{ subagent_type: 'Explore', description: 'analyze', prompt: instruction, run_in_background: false, mode: 'default' }]);
				assert.strictEqual(results[0].status, 'completed', results[0].error);
			} else {
				const agent = createTestAgent(deps);
				try { await agent.run(instruction); assert.strictEqual(agent.status, 'stopped'); }
				finally { agent.dispose(); }
			}
			assert.strictEqual(normalRequests.length, 6);
			assert.ok(summaries > 0, 'tool output growth must trigger compaction even without old conversation memory');
			assert.ok(normalRequests.some(request => JSON.stringify(request).includes('SUMMARY:')));
		});
	}
});
