/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetch as transportFetch } from 'undici';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import type { AIMessage, AIRequestTraceEvent, AITool } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { estimateAgentInputTokens } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { inputDocumentIdentity, inputModelIdentity, InputRecorder, readInputRecord, snippetFingerprint, type InputDocument, type InputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { SYSTEM_PROMPT, withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { UserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import type { IFileService } from '../../../src/vs/platform/files/common/files.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { createAgentDeps, createTestAgent, MockFileService } from './helpers/testMocks.js';

const privateValue = 'UNRECORDED_SYNTHETIC_';
const session = privateValue + 'SESSION';
const request = privateValue + 'REQUEST';
const selection = {
	kind: 'selection', treatment: 'included', variable: 0, identity: -123, root: -43, model: 42,
	line: 2, endLine: 3, version: 7, bytes: 21,
} as const;

function event(stage: AIRequestTraceEvent['stage'], attempt = 1, status?: number): AIRequestTraceEvent {
	return {
		stage, attempt, status, provider: 'openai', toolCount: 2,
		messages: [{ role: 'user', textParts: 1, textBytes: 35, imageParts: 1, imageBytes: 128, toolCalls: 0, toolResults: 0 }],
	};
}

function persisted(record: InputRecord): InputRecord {
	return JSON.parse(JSON.stringify(record));
}

function sessionHistory(treatment: 'included' | 'summary' = 'included') {
	const coverage = { original: 0, summary: 0, omitted: 0 };
	return {
		v: 1, session: hash(session), request: hash(request), limited: false,
		baseline: { ok: true, kind: 'fingerprint', repository: '1'.repeat(64), commit: '2'.repeat(40), index: '3'.repeat(64),
			fingerprint: '4'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0 },
		question: { v: 1, attempt: 1, version: '5'.repeat(64) },
		sources: [{ kind: 'instruction', treatment: 'included' }, { kind: 'excerpt', treatment, variable: 0, identity: 42 }],
		attempts: [{
			sequence: 1, purpose: 'chat', provider: 'openai', stage: 'response', status: 200, messages: 2,
			textBytes: 135, images: 0, toolResults: 0, tools: 0, scope: { sources: ['included', treatment], history: coverage, toolResults: coverage },
		}],
		// A single attachment can include a nested source, and one source can cover several messages.
		sessionRead: { status: 'completed', completed: 1, total: 1, missing: 0, deleted: 0, ranges: [[1, 1, 0, 8], [1, 2, 0, 4], [2, 1, 0, 6]] },
		sessionVersion: { v: 1, version: 'a'.repeat(64), sources: ['b'.repeat(64), 'c'.repeat(64)] },
	} satisfies InputRecord;
}

suite('Per-request input history', () => {
	test('extension receipts follow the original tool result without recording parameters or output', () => {
		const recorder = new InputRecorder(session, request);
		const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
		const result: AIMessage = { role: 'tool', content: [{ type: 'tool_result', tool_use_id: privateValue, content: privateValue }] };
		const provider = { name: 'search', extensionId: 'fixture.catalog', capabilities: ['read', 'network'] as const, isError: false };
		const options = { maxTokens: 2000, maxContextTokens: 32_000 };
		const trace = (messages: AIMessage[]) => {
			const count = messages.length - 1;
			recorder.observe('chat', { messages, options, tools: [] })({
				...event('response', 1, 200), toolCount: 0,
				messages: [{ role: 'system', textParts: 1, textBytes: Buffer.byteLength(SYSTEM_PROMPT), imageParts: 0, imageBytes: 0, toolCalls: 0, toolResults: 0 },
					...count ? [{ role: 'tool' as const, textParts: 1, textBytes: Buffer.byteLength(privateValue), imageParts: 0, imageBytes: 0, toolCalls: 0, toolResults: 1 }] : []],
			});
		};
		trace([system]);
		recorder.source({ kind: 'extensionTool', treatment: 'included', provider }, result);
		recorder.trackToolResults([result]);
		trace([system, result]);
		trace([system]);
		const saved = persisted(recorder.data);
		assert.ok(!JSON.stringify(saved).includes(privateValue));
		const history = readInputRecord(saved, session, request);
		assert.ok(history);
		assert.deepEqual(history.sources[0].provider, provider);
		assert.deepEqual(history.attempts.map(item => item.scope?.sources), [['omitted'], ['included'], ['omitted']]);
		for (const forged of [undefined, { ...provider, output: privateValue }, { ...provider, capabilities: ['other'] },
			{ ...provider, extensionId: '../path' }, { ...provider, name: 'bad name' }, { ...provider, isError: 1 }]) {
			assert.equal(readInputRecord({ ...saved, sources: [{ ...saved.sources[0], provider: forged }] }, session, request), undefined);
		}
	});

	test('indexed sources use the matching workspace and range without leaking paths or text to the record', async () => {
		const deps = createAgentDeps();
		const references: InputDocument[][] = [];
		const recorder = new InputRecorder(session, request, docs => references.push(docs));
		const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
		const uri = URI.joinPath(root, privateValue + 'filename.ts');
		const sample = { filePath: privateValue + 'filename.ts', startLine: 12, endLine: 13, content: privateValue + 'CODE\r\nabc', score: 1 };
		Object.defineProperty(deps.indexService, 'isReady', { value: true });
		deps.indexService.search = async () => [sample, { ...sample, filePath: '.env', content: 'BLOCKED' },
			{ ...sample, filePath: '../outside.ts', content: 'EXTERNAL' }];
		let prompt = '';
		deps.aiModelService.streamChat = (messages, _tools, options, callbacks) => {
			prompt = String(messages[0].content);
			options.onRequestTrace?.(event('submitted'));
			options.onRequestTrace?.(event('response', 1, 200));
			callbacks.onToken('done');
			callbacks.onDone('end_turn');
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			await agent.run('question', { inputRecorder: recorder });
			assert.ok(prompt.includes(sample.content));
			assert.doesNotMatch(prompt, /BLOCKED|EXTERNAL/);
			const saved = persisted(recorder.data);
			assert.equal(references.length, 1);
			assert.equal(references[0].length, 1);
			assert.equal(references[0][0].uri.toString(), uri.toString());
			assert.equal(JSON.stringify(saved).includes(privateValue), false);
			const source = readInputRecord(saved, session, request)!.sources[0];
			assert.equal(source.identity, inputDocumentIdentity(uri, new Range(12, 1, 13, 4)));
			assert.equal(source.snippet, snippetFingerprint(uri, sample.content.replace('\r\n', '\n')));
			assert.notEqual(source.snippet, snippetFingerprint(uri, sample.content + 'edited'));
			assert.equal(source.document, 0);
			assert.equal(source.root, hash(root.toString()));
		} finally { agent.dispose(); }
	});

	test('only identifiers, ranges and aggregate counts survive persistence', () => {
		const recorder = new InputRecorder(session, request);
		const source = { ...selection, path: privateValue + 'PATH', title: privateValue + 'TITLE', content: privateValue + 'BODY' };
		recorder.source(source);
		const observe = recorder.observe('chat');
		const extra = { ...event('submitted'), headers: privateValue + 'KEY', messages: [
			{ ...event('submitted').messages[0], text: privateValue + 'MESSAGE', reasoningContent: privateValue + 'HIDDEN', input: privateValue + 'ARGS' },
		] };
		observe(extra);
		observe(event('response', 1, 200));
		const history = persisted(recorder.data);
		assert.deepEqual(history, {
			v: 1, session: hash(session), request: hash(request), limited: false, sources: [selection],
			attempts: [{ sequence: 1, purpose: 'chat', provider: 'openai', stage: 'response', status: 200, messages: 1, textBytes: 35, images: 1, toolResults: 0, tools: 2 }],
		});
		assert.equal(JSON.stringify(history).includes(privateValue), false);
		assert.deepEqual(readInputRecord(history, session, request), history);
	});

	test('separate chat and summary calls, compatibility retries and cancellation retain attempt order', () => {
		const recorder = new InputRecorder(session, request);
		const summary = recorder.observe('summary');
		const chat = recorder.observe('chat');
		summary(event('submitted'));
		chat(event('submitted'));
		chat(event('response', 1, 422));
		summary(event('response', 1, 200));
		chat(event('submitted', 2));
		chat({ ...event('transportFailed', 2), cancelled: true });
		recorder.observe('chat')({ ...event('beforeSendFailed'), messages: [], toolCount: 0 });
		const history = readInputRecord(persisted(recorder.data), session, request);
		assert.ok(history);
		assert.deepEqual(history.attempts.map(a => [a.sequence, a.purpose, a.stage, a.status, a.cancelled]), [
			[1, 'summary', 'response', 200, undefined], [2, 'chat', 'response', 422, undefined],
			[3, 'chat', 'transportFailed', undefined, true], [4, 'chat', 'beforeSendFailed', undefined, undefined],
		]);
		assert.equal(history.attempts[3].textBytes, 0);
	});

	test('retains the first 256 sources and latest 128 attempts, indicating only actual overflow', () => {
		const recorder = new InputRecorder(session, request);
		const oldest = recorder.observe('chat');
		oldest(event('submitted'));
		for (let i = 1; i < 128; i++) { recorder.observe('chat')(event('response', 1, 200)); }
		for (let i = 0; i < 256; i++) { recorder.source({ ...selection, variable: i }); }
		assert.equal(recorder.data.limited, false);
		recorder.source({ ...selection, variable: 256 });
		assert.equal(recorder.data.limited, true);
		const another = new InputRecorder(session, request);
		for (let i = 0; i < 129; i++) { another.observe('chat')(event('response', 1, 200)); }
		assert.equal(another.data.limited, true);
		recorder.observe('summary')(event('response', 1, 503));
		oldest(event('response', 1, 401));
		const history = readInputRecord(persisted(recorder.data), session, request);
		assert.ok(history);
		assert.deepEqual(history.sources.map(s => s.variable), Array.from({ length: 256 }, (_, i) => i));
		assert.deepEqual(history.attempts.map(a => a.sequence), Array.from({ length: 128 }, (_, i) => i + 2));
		assert.equal(history.attempts.at(-1)?.status, 503);
		assert.equal(history.attempts.some(a => a.status === 401), false);
	});

	test('cancellation preserves confirmed response headers and ignores late callbacks', () => {
		const recorder = new InputRecorder(session, request);
		recorder.observe('chat')(event('response', 1, 200));
		const send = recorder.observe('chat');
		send(event('submitted'));
		recorder.cancel();
		send(event('response', 1, 200));
		recorder.observe('chat')(event('submitted'));
		const saved = persisted(recorder.data);
		assert.equal(saved.cancelled, true);
		assert.deepEqual(saved.attempts.map(a => [a.stage, a.cancelled, a.status]), [
			['response', undefined, 200], ['submitted', true, undefined]
		]);
		assert.ok(readInputRecord(saved, session, request));
		assert.equal(readInputRecord({ ...saved, cancelled: 1 }, session, request), undefined);
	});

	test('only the succeeding chat request and its compatibility retry inherit accepted compaction counts', () => {
		const recorder = new InputRecorder(session, request);
		const summary = { compressedMessages: 8, retainedHistoryMessages: 2, retainedToolMessages: 2, retainedCurrentUser: 1, retainedSystemMessages: 1, summaryPasses: 1 } as const;
		const stats = { ...summary, prompt: privateValue };
		recorder.observe('summary')(event('response', 1, 200));
		recorder.compacted(stats);
		const send = recorder.observe('chat');
		send(event('response', 1, 422));
		send(event('response', 2, 200));
		recorder.observe('chat')(event('submitted'));
		const saved = persisted(recorder.data);
		assert.deepEqual(readInputRecord(saved, session, request)?.attempts.map(a => a.compaction), [undefined, summary, summary, undefined]);
		assert.ok(!JSON.stringify(saved).includes(privateValue));
		saved.attempts[1].compaction = { ...summary, compressedMessages: -1 };
		assert.equal(readInputRecord(saved, session, request), undefined);
	});

	test('source treatments follow the assembled message even with identical text and compatibility retries', () => {
		const recorder = new InputRecorder(session, request);
		const instruction: AIMessage = { role: 'user', content: privateValue };
		const other: AIMessage = { role: 'user', content: privateValue };
		const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.source({ kind: 'file', treatment: 'path' });
		recorder.source({ kind: 'paste', treatment: 'omitted' });
		recorder.bindInstruction(instruction);
		recorder.source({ kind: 'editor', treatment: 'truncated' }, system);
		recorder.source({ kind: 'memory', treatment: 'summary' }, system);
		recorder.source({ kind: 'retrieval', treatment: 'included' });
		recorder.bindHistory([other]);
		const options = { maxTokens: 2000, maxContextTokens: 32_000 };
		const messages = [system, instruction];
		const observe = recorder.observe('chat', { messages, tools: [], options });
		const response: AIRequestTraceEvent = {
			...event('response', 1, 422), toolCount: 0,
			messages: messages.map(({ role, content }) => ({
				role, textBytes: Buffer.byteLength(String(content)), textParts: 1, imageParts: 0, imageBytes: 0, toolCalls: 0, toolResults: 0
			})),
		};
		observe(response);
		observe({ ...response, attempt: 2, status: 200 });
		observe({ ...response, attempt: 3, messages: response.messages.slice(1) });
		recorder.observe('chat', { messages, tools: [], options })(event('beforeSendFailed'));
		const history = readInputRecord(persisted(recorder.data), session, request);
		assert.ok(history);
		const [first, retry, mismatch, failed] = history.attempts;
		assert.deepEqual(first.scope?.sources, ['included', 'path', 'omitted', 'truncated', 'summary', 'unknown', 'omitted']);
		assert.deepEqual(first.scope?.history, { original: 0, summary: 0, omitted: 1 });
		assert.deepEqual(first.budget, {
			contextTokens: 32_000, outputTokens: 2000, inputLimitTokens: 29_872, estimatedInputTokens: estimateAgentInputTokens(messages, []),
		});
		assert.deepEqual(retry.scope, first.scope);
		assert.deepEqual(retry.budget, first.budget);
		assert.equal(mismatch.scope, undefined);
		assert.equal(failed.scope, undefined);
		assert.equal(JSON.stringify(history).includes(privateValue), false);
	});

	for (const protocol of ['openai', 'anthropic'] as const) {
		test(protocol + ' records selected messages, prior summaries and tool blocks per serialized request', async () => {
			const files = new MockFileService();
			files.setFile('/tmp/test-workspace/AISTUDIO.md', privateValue + 'RULE');
			const deps = createAgentDeps({ fileService: files });
			await deps.configurationService.updateValue('ai.modelContextTokens', 16_000);
			await deps.configurationService.updateValue('ai.chat.maxTokens', 1000);
			const context = new AIContextService({ _serviceBrand: undefined, readActiveEditor: () => undefined }, files, deps.logService,
				deps.workspaceContextService, new UserMemoryStore(files, deps.logService));
			const recorder = new InputRecorder(session, request);
			recorder.source({ kind: 'instruction', treatment: 'included' });
			deps.contextService.buildContext = async input => {
				const messages = await context.buildContext(input);
				for (let round = 0; round < 3; round++) {
					const ids = ['left-', 'right-'].map(prefix => prefix + round);
					messages.push(
						{ role: 'assistant', reasoningContent: privateValue + 'HIDDEN', content: ids.map(id => ({ type: 'tool_use', id, name: 'read_file', input: { path: id } })) },
						{ role: 'tool', content: ids.map(id => ({ type: 'tool_result', tool_use_id: id, content: privateValue + id + 'x'.repeat(4500) })) },
					);
				}
				return messages;
			};
			const endpoint = 'http://127.0.0.1:8912/v1';
			const provider = protocol === 'openai'
				? new CustomProvider(endpoint, { provider: protocol, endpoint }, 'fixture', deps.logService)
				: new AnthropicProvider({ provider: protocol, endpoint }, 'fixture', endpoint, deps.logService);
			const estimates: number[] = [];
			deps.aiModelService.streamChat = (messages, tools, options, callbacks) => {
				estimates.push(estimateAgentInputTokens(withSystemPrompt(messages), tools));
				return provider.streamChat(messages, tools, options, callbacks);
			};
			const wire: string[] = [];
			const fetch = globalThis.fetch;
			globalThis.fetch = async (_url, init) => {
				wire.push(String(init?.body));
				// Continue the first chat after the two summary requests. No new
				// compaction is needed to retain the previously summarized scope.
				if (wire.length === 3) {
					const events = protocol === 'anthropic' ? [
						{ type: 'content_block_start', content_block: { type: 'tool_use', id: 'next', name: 'TaskList', input: {} } },
						{ type: 'content_block_stop' }, { type: 'message_stop' },
					] : [{ choices: [{ delta: { tool_calls: [{ id: 'next', function: { name: 'TaskList', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }];
					return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
				}
				return new Response(protocol === 'anthropic'
					? 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"SUMMARY"}}\n\ndata: {"type":"message_stop"}\n\n'
					: 'data: {"choices":[{"delta":{"content":"SUMMARY"},"finish_reason":"stop"}]}\n\n');
			};
			const agent = createTestAgent(deps);
			try {
				const history = Array.from({ length: 3 }, (_, index) => ({
					userMessage: privateValue + 'user-' + index + 'x'.repeat(12_000),
					assistantMessage: privateValue + 'answer-' + index + 'x'.repeat(12_000),
				}));
				await agent.run(privateValue + 'TASK', { history, inputRecorder: recorder });
				const saved = readInputRecord(persisted(recorder.data), session, request);
				assert.ok(saved);
				assert.deepEqual(saved.attempts.map(a => a.purpose), ['summary', 'summary', 'chat', 'chat']);
				assert.deepEqual(saved.sources.map(s => s.kind), ['instruction', 'rules', 'history']);
				assert.deepEqual(saved.attempts.map(a => a.scope?.sources), [
					['omitted', 'omitted', 'mixed'], ['omitted', 'omitted', 'mixed'],
					['included', 'included', 'summary'], ['included', 'included', 'summary'],
				]);
				assert.deepEqual(saved.attempts.map(a => a.scope?.history), [
					{ original: 4, summary: 0, omitted: 2 },
					{ original: 2, summary: 4, omitted: 0 },
					{ original: 0, summary: 6, omitted: 0 },
					{ original: 0, summary: 6, omitted: 0 },
				]);
				assert.deepEqual(saved.attempts.map(a => a.scope?.toolResults), [
					{ original: 0, summary: 0, omitted: 6 },
					{ original: 4, summary: 0, omitted: 2 },
					{ original: 2, summary: 4, omitted: 0 },
					{ original: 3, summary: 4, omitted: 0 },
				]);
				assert.deepEqual(saved.attempts.map(a => a.toolResults), [0, 0, 2, 3]);
				assert.deepEqual(saved.attempts.map(a => a.budget?.estimatedInputTokens), estimates);
				assert.deepEqual(saved.attempts.map(a => [a.budget?.inputLimitTokens, a.budget?.outputTokens]), [[14_464, 1024], [14_464, 1024], [14_872, 1000], [14_872, 1000]]);
				assert.equal(saved.attempts[2].compaction?.summaryPasses, 2);
				assert.equal(saved.attempts[3].compaction, undefined);
				assert.ok(wire[0].includes(privateValue + 'user-0') && !wire[0].includes(privateValue + 'user-2'));
				assert.ok(wire[1].includes(privateValue + 'user-2') && wire[1].includes(privateValue + 'right-1'));
				assert.ok(wire[2].includes(privateValue + 'right-2') && !wire[2].includes(privateValue + 'right-1'));
				assert.ok(wire[3].includes('"next"'));
				assert.ok(wire.slice(0, 2).every(body => !body.includes(privateValue + 'RULE') && !body.includes(privateValue + 'TASK')));
				assert.ok(wire.every(body => !body.includes(privateValue + 'HIDDEN')));
				assert.equal(JSON.stringify(saved).includes(privateValue), false);
			} finally {
				globalThis.fetch = fetch;
				agent.dispose();
				provider.dispose();
				context.dispose();
				files.dispose();
			}
		});
	}

	test('missing, unsupported or mismatched history is never attached to the current request', () => {
		const recorder = new InputRecorder(session, request);
		recorder.source(selection);
		recorder.observe('chat')(event('response', 1, 200));
		const saved = persisted(recorder.data);
		assert.equal(readInputRecord(saved, session + '_other', request), undefined);
		assert.equal(readInputRecord(saved, session, request + '_other'), undefined);
		for (const value of [null, undefined, {}, [], { ...saved, v: 2 }, { ...saved, limited: 'yes' },
			{ ...saved, sources: {} }, { ...saved, attempts: {} }, { ...saved, sources: Array(257).fill(selection) },
			{ ...saved, attempts: Array(129).fill(saved.attempts[0]) }]) {
			assert.equal(readInputRecord(value, session, request), undefined);
		}
	});

	test('session versions survive direct and summarized submissions while legacy reads remain unversioned', () => {
		for (const treatment of ['included', 'summary'] as const) {
			const original = sessionHistory(treatment);
			const saved = persisted(original);
			assert.deepEqual(readInputRecord(saved, session, request), original);
			delete saved.sessionVersion;
			delete saved.question;
			assert.deepEqual(readInputRecord(persisted(saved), session, request), saved);
		}
	});

	test('session versions only accept distinct digests covering every source ordinal in a complete read', () => {
		const saved = sessionHistory();
		const { sessionVersion, sessionRead } = saved;
		const [first, second] = sessionVersion.sources;
		for (const change of [
			{ v: 2 }, { version: first.slice(1) }, { version: first.toUpperCase() }, { version: 'z'.repeat(64) },
			{ text: privateValue }, { sources: null }, { sources: [] }, { sources: [first] }, { sources: [first, first] },
			{ sources: [first, second.toUpperCase()] }, { sources: [first, second, 'd'.repeat(64)] },
		]) {
			assert.equal(readInputRecord({ ...saved, sessionVersion: { ...sessionVersion, ...change } }, session, request), undefined, JSON.stringify(change));
		}
		for (const change of [
			{ missing: 1 }, { deleted: 1 }, { status: 'failed' }, { status: 'cancelled' }, { status: 'running' },
			{ completed: 0, total: 0, ranges: [] }, { ranges: [[2, 1, 0, 6]] }, { ranges: [[1, 1, 0, 8], [3, 1, 0, 6]] },
		]) {
			assert.equal(readInputRecord({ ...saved, sessionRead: { ...sessionRead, ...change } }, session, request), undefined, JSON.stringify(change));
		}
	});

	test('session versions require the question and an explicit excerpt in the same successful main request', () => {
		const saved = sessionHistory();
		const [attempt] = saved.attempts;
		const [instruction, excerpt] = saved.sources;
		const retry = [{ ...attempt, status: 422 }, { ...attempt, sequence: 2 }];
		const scoped = (...treatments: string[]) => [{ ...attempt, scope: { ...attempt.scope, sources: ['included', ...treatments] } }];
		assert.ok(readInputRecord({ ...saved, attempts: retry, question: { ...saved.question, attempt: 2 } }, session, request));
		for (const change of [
			{ sessionRead: undefined }, { question: undefined }, { cancelled: true }, { limited: true },
			{ attempts: [{ ...attempt, cancelled: true }] }, { attempts: [{ ...attempt, stage: 'submitted', status: undefined }] },
			{ attempts: retry }, { attempts: scoped('omitted') }, { attempts: scoped('summary') },
			{ sources: [instruction, { ...excerpt, kind: 'file' }] }, { sources: [instruction, { ...excerpt, variable: undefined }] },
			{ sources: [instruction, excerpt, excerpt], attempts: scoped('included', 'included') },
			{ sources: [instruction, { ...excerpt, treatment: 'omitted' }], attempts: scoped('omitted') },
			{ sources: [instruction, { ...excerpt, treatment: 'truncated' }], attempts: scoped('truncated') },
		]) {
			assert.equal(readInputRecord({ ...saved, ...change }, session, request), undefined, JSON.stringify(change));
		}
	});

	test('rejects malformed source ranges, impossible HTTP stages and corrupted history counters', () => {
		const recorder = new InputRecorder(session, request);
		recorder.source(selection);
		recorder.observe('chat')(event('response', 1, 200));
		const saved = persisted(recorder.data);
		for (const change of [{ kind: 'unknown' }, { treatment: 'unknown' }, { line: 0 }, { endLine: 1 }, { bytes: -1 },
			{ count: Number.MAX_SAFE_INTEGER + 1 }, { variable: 1.5 }, { identity: 'other' }, { root: {} }, { version: -1 }, { disk: 42 }]) {
			assert.equal(readInputRecord({ ...saved, sources: [{ ...selection, ...change }] }, session, request), undefined, JSON.stringify(change));
		}
		for (const change of [{ sequence: 0 }, { purpose: 'unknown' }, { provider: 'unknown' }, { stage: 'unknown' },
			{ status: 99 }, { status: 600 }, { status: undefined }, { stage: 'submitted' }, { stage: 'transportFailed' },
			{ cancelled: 'false' }, { messages: -1 }, { textBytes: 1.5 }, { images: null }, { toolResults: '0' }, { tools: -1 }]) {
			const attempts = [{ ...saved.attempts[0], ...change }];
			assert.equal(readInputRecord({ ...saved, attempts }, session, request), undefined, JSON.stringify(change));
		}
		assert.equal(readInputRecord({ ...saved, attempts: saved.attempts.concat(saved.attempts) }, session, request), undefined);
	});

	test('rejects damaged scope indexes, inconsistent counts and impossible or unsafe budgets', () => {
		const recorder = new InputRecorder(session, request);
		recorder.source(selection);
		recorder.source({ kind: 'history', treatment: 'included', count: 2 });
		recorder.observe('chat')(event('response', 1, 200));
		const record = persisted(recorder.data);
		const scope = {
			sources: ['included', 'mixed'], history: { original: 1, summary: 1, omitted: 0 }, toolResults: { original: 0, summary: 0, omitted: 0 }
		};
		const budget = { contextTokens: 32_000, outputTokens: 2000, inputLimitTokens: 29_872, estimatedInputTokens: 6000 };
		const read = (change: object = {}) => readInputRecord({ ...record, attempts: [{ ...record.attempts[0], scope, budget, ...change }] }, session, request);
		assert.ok(read());
		for (const change of [
			{ sources: [] }, { sources: ['included'] }, { sources: ['included', 'mixed', 'path'] }, { sources: null },
			{ sources: ['path', 'mixed'] }, { sources: ['mixed', 'included'] }, { sources: ['included', privateValue] },
			{ history: null }, { history: { ...scope.history, omitted: 1 } }, { history: { ...scope.history, original: 0.5 } },
			{ toolResults: { ...scope.toolResults, original: 1 } }, { toolResults: { ...scope.toolResults, summary: -1 } },
			{ toolResults: { original: 0, summary: Number.MAX_SAFE_INTEGER, omitted: 1 } }, { payload: privateValue },
		]) { assert.equal(read({ scope: { ...scope, ...change } }), undefined, JSON.stringify(change)); }
		assert.equal(read({ stage: 'beforeSendFailed', status: undefined }), undefined);
		assert.equal(read({ scope: null }), undefined);
		assert.equal(read({ budget: null }), undefined);
		for (const change of [
			{ estimatedInputTokens: 0 }, { estimatedInputTokens: -1 }, { estimatedInputTokens: 29_873 },
			{ estimatedInputTokens: NaN }, { estimatedInputTokens: Infinity }, { estimatedInputTokens: 1.5 },
			{ outputTokens: 0 }, { outputTokens: Number.MAX_SAFE_INTEGER + 1 }, { inputLimitTokens: 32_000 },
			{ contextTokens: 0 }, { contextTokens: Number.MAX_SAFE_INTEGER + 1 }, { prompt: privateValue },
		]) { assert.equal(read({ budget: { ...budget, ...change } }), undefined, JSON.stringify(change)); }
	});

	test('same-named files in two roots keep independent live document versions after edits and reload', async () => {
		const recorder = new InputRecorder(session, request);
		const roots = ['a', 'b'].map(name => URI.file('/' + privateValue + name));
		const models = roots.map(root => createTextModel('ignored\r\n旧', null, {}, URI.joinPath(root, 'note.ts')));
		const files = { realpath: async (uri: URI) => uri, readFile: async () => assert.fail('must use the live selection') } as unknown as IFileService;
		try {
			models[0].setValue('ignored\r\n中文\r\n未保存');
			models[1].setValue('ignored\r\n😀\r\nOK');
			const attachment = await resolveStudioAttachments(models.map(model => ({
				id: model.uri.toString(), kind: 'file' as const, name: 'note.ts',
				value: { uri: model.uri, range: new Range(2, 1, 3, 3) },
			})), files, CancellationToken.None, { getModel: uri => models.find(model => model.uri.toString() === uri.toString()) ?? null }, undefined,
			(source, uri) => recorder.source({ ...source, root: hash(URI.joinPath(uri!, '..').toString()) }));
			assert.ok(attachment.text.includes('中文\r\n未保') && attachment.text.includes('😀\r\nOK'));
			const versions = models.map(model => model.getVersionId());
			models[0].setValue('new cursor and version');
			const history = readInputRecord(persisted(recorder.data), session, request);
			assert.ok(history);
			assert.deepEqual(history.sources.map(source => source.root), roots.map(root => hash(root.toString())));
			assert.deepEqual(history.sources.map(source => source.version), versions);
			assert.deepEqual(history.sources.map(source => source.model), models.map(model => inputModelIdentity(model.id)));
			assert.deepEqual(history.sources.map(source => source.bytes), [Buffer.byteLength('中文\r\n未保'), Buffer.byteLength('😀\r\nOK')]);
			assert.equal(JSON.stringify(history).includes(privateValue), false);
		} finally { models.forEach(model => model.dispose()); }
	});

	test('real loopback HTTP observes only line 3001 and both protocols record the subsequent tool result', async () => {
		const marker = 'export const PAGE_SIZE = 50;';
		const neighbor = '123456789';
		const buffer = VSBuffer.fromString((neighbor + '\n').repeat(3000) + marker + '\n');
		assert.equal(buffer.byteLength, 30_029);
		const files = { realpath: async (uri: URI) => uri, readFile: async () => ({ value: buffer, etag: privateValue + 'DISK' }) } as unknown as IFileService;
		const received: { path: string; auth: boolean; payload: string }[] = [];
		const server = createServer(async (req, res) => {
			let payload = '';
			req.setEncoding('utf8');
			for await (const piece of req) { payload += piece; }
			received.push({ path: req.url!, auth: !!(req.headers.authorization || req.headers['x-api-key']), payload });
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.end(req.url === '/v1/messages'
				? 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n'
				: 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n');
		});
		await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
		const address = server.address();
		assert.ok(address && typeof address === 'object');
		const endpoint = 'http://127.0.0.1:' + address.port + '/v1';
		const original = globalThis.fetch;
		const log = new NullLogService();
		const providers = [
			new CustomProvider(endpoint, { provider: 'openai', endpoint }, 'deepseek-v4-pro', log),
			new AnthropicProvider({ provider: 'anthropic', endpoint }, 'fixture', endpoint, log),
		];
		globalThis.fetch = ((url, init) => {
			assert.equal(new URL(String(url)).origin, new URL(endpoint).origin);
			return transportFetch(String(url), init as Parameters<typeof transportFetch>[1]);
		}) as typeof fetch;
		try {
			for (const provider of providers) {
				const recorder = new InputRecorder(session, request);
				const attachment = await resolveStudioAttachments([{
					kind: 'file', id: privateValue + 'FILE', name: 'same.ts',
					value: { uri: URI.file('/' + privateValue + 'PROJECT/same.ts'), range: new Range(3001, 1, 3001, marker.length + 1) },
				}], files, CancellationToken.None, undefined, undefined, source => recorder.source(source));
				assert.deepEqual(attachment.warnings, []);
				const input = '请核对默认值。' + attachment.text;
				const messages: AIMessage[] = [{ role: 'user', content: input }];
				recorder.bindInstruction(messages[0]);
				const tool: AITool = { name: privateValue + 'TOOL', description: privateValue + 'DESCRIPTION', input_schema: { type: 'object', properties: {}, required: [] } };
				const call = privateValue + 'CALL';
				const output = privateValue + 'RESULT';
				const options = { model: 'fixture', temperature: 0, maxTokens: 32, maxContextTokens: 32_000, thinking: false, cacheSystemPrompt: false };
				const send = () => {
					recorder.trackToolResults(messages);
					const onRequestTrace = recorder.observe('chat', { messages, tools: [tool], options });
					return collectAgentTurn(provider, messages, [tool], { ...options, onRequestTrace }, new AbortController().signal);
				};
				await send();
				messages.push(
					{ role: 'assistant', reasoningContent: privateValue + 'REASONING', content: [{ type: 'tool_use', id: call, name: tool.name, input: { private: privateValue + 'ARG' } }] },
					{ role: 'tool', content: [{ type: 'tool_result', tool_use_id: call, content: output }] },
				);
				await send();
				const [first, next] = received.splice(0);
				for (const request of [first, next]) {
					assert.equal(request.auth, false);
					assert.equal(request.path, provider.id === 'openai' ? '/v1/chat/completions' : '/v1/messages');
					const wire = JSON.parse(request.payload);
					const selected = wire.messages.find((message: AIMessage) => message.role === 'user').content;
					assert.equal(selected, input);
					assert.ok(selected.includes(marker) && !selected.includes(neighbor));
				}
				assert.equal(first.payload.includes(output), false);
				assert.equal(next.payload.includes(output), true);
				const history = readInputRecord(persisted(recorder.data), session, request);
				assert.ok(history);
				const source = history.sources[0];
				assert.deepEqual([source.kind, source.treatment, source.line, source.endLine, source.bytes], ['selection', 'included', 3001, 3001, 28]);
				assert.equal(typeof source.disk, 'number');
				assert.ok(!JSON.stringify(history).includes(privateValue));
				const base = { purpose: 'chat', provider: provider.id, stage: 'response', status: 200, images: 0, tools: 1 };
				assert.deepEqual(history.attempts.map(({ scope: _scope, budget: _budget, ...attempt }) => attempt), [
					{ ...base, sequence: 1, messages: 2, textBytes: Buffer.byteLength(SYSTEM_PROMPT + input), toolResults: 0 },
					{ ...base, sequence: 2, messages: 4, textBytes: Buffer.byteLength(SYSTEM_PROMPT + input + output), toolResults: 1 },
				]);
				assert.deepEqual(history.attempts.map(attempt => attempt.scope?.sources), [['included'], ['included']]);
				assert.deepEqual(history.attempts.map(attempt => attempt.scope?.toolResults), [
					{ original: 0, summary: 0, omitted: 0 }, { original: 1, summary: 0, omitted: 0 }
				]);
				assert.deepEqual(history.attempts.map(attempt => attempt.budget?.estimatedInputTokens), [
					estimateAgentInputTokens(withSystemPrompt(messages.slice(0, 1)), [tool]), estimateAgentInputTokens(withSystemPrompt(messages), [tool])
				]);
				assert.equal(JSON.stringify(history).includes(privateValue), false);
				assert.equal(JSON.stringify(history).includes(marker), false);
			}
		} finally {
			globalThis.fetch = original;
			providers.forEach(provider => provider.dispose());
			log.dispose();
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		}
	});
});
