/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { AgentRunJournal, readAgentRun } from '../../../src/vs/platform/ai/common/agentRunResult.js';
import type { AgentSession, ConversationTurn, Task } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { MAX_HISTORY_FILES, MemoryStore } from '../../../src/vs/platform/ai/common/memoryStore.js';
import { MockFileService, MockLogService } from './helpers/testMocks.js';

const workspace = URI.file(isWindows ? 'C:\\memory fixture' : '/memory fixture');
const history = URI.joinPath(workspace, '.ai-studio', 'history');
const name = (id: string) => URI.joinPath(history, 'session-' + id + '.jsonl');
const chat = 'local-chat://example';
const turn: ConversationTurn = {
	userMessage: 'question\nattachment', assistantMessage: 'reply', timestamp: 20,
	sourceUserMessage: 'question', requestId: 'request', reasoningContent: 'continuation',
};
const task: Task = {
	id: 'task_1', subject: 'Verify', description: 'Verify the output', status: 'pending', blocks: [], blockedBy: [],
	metadata: { commandNotRun: { message: 'No sandbox', fingerprint: 'fingerprint' } },
};

function full(id: string): AgentSession {
	const step = { stepNumber: 1, type: 'plan', content: 'Review it', timestamp: 15 } as const;
	const usage = { inputTokens: 100, outputTokens: 8 };
	const journal = new AgentRunJournal({ runId: id, chatSessionId: chat, requestId: turn.requestId });
	journal.step(step);
	journal.usage(usage);
	journal.finish('success', turn.assistantMessage, 0);
	return {
		sessionId: id, chatSessionId: chat, instruction: turn.userMessage, startedAt: 10, endedAt: 30, status: 'stopped',
		steps: [step], turns: [turn], taskSnapshot: [task], usage, runArchive: journal.archive(),
		meta: { maxSteps: 5, maxTokens: 256, modelId: 'test' },
	};
}

suite('MemoryStore validated session history', () => {
	let files: MockFileService;
	let log: MockLogService;
	let store: MemoryStore;
	const write = (id: string, value: unknown) => files.writeFile(name(id), VSBuffer.fromString(typeof value === 'string' ? value : JSON.stringify(value)));

	test('restores bounded version references only on successful tool results without reviving arbitrary paths', async () => {
		const saved = full('receipts');
		const ref = { id: '3e6dfe3c-52b3-4b6f-a5ef-b02548fbb016', key: '8832a384-0585-475e-8c36-d5e4305c75a7', version: 2, digest: 'a'.repeat(64) };
		const result = { type: 'tool_result', toolCallId: 'call', stepNumber: 1, content: 'ok', timestamp: 21, outcome: 'success' } as const;
		await write('receipts', { ...saved, steps: [
			{ ...result, artifacts: [{ ...ref, uri: 'file:///not-a-version' }, { ...ref, key: '../escape' }], artifactIssue: '部分未保存' },
			{ ...result, stepNumber: 2, artifacts: [ref], outcome: 'denied' },
			{ ...result, stepNumber: 3, artifacts: Array(5).fill(ref), artifactIssue: 'x'.repeat(300) },
		] });
		const restored = await store.loadSession('receipts');
		assert.deepEqual(restored?.steps[0], { ...result, artifacts: [ref], artifactIssue: '部分未保存' });
		assert.deepEqual(restored?.steps[1], { ...result, stepNumber: 2, outcome: 'denied' });
		assert.deepEqual(restored?.steps[2], { ...result, stepNumber: 3 });
	});

	test('pruning the oldest session preserves unrelated JSONL files', async () => {
		const other = URI.joinPath(history, 'custom.jsonl');
		await files.writeFile(other, VSBuffer.fromString('unrelated'));
		for (let i = 0; i <= MAX_HISTORY_FILES; i++) {
			await store.saveSessionFull(full('entry-' + String(i).padStart(2, '0')));
		}
		assert.equal((await files.readFile(other)).value.toString(), 'unrelated');
		assert.equal((await store.listSessions()).length, MAX_HISTORY_FILES);
		assert.equal(await files.exists(name('entry-00')), false);
	});

	setup(async () => {
		files = new MockFileService();
		log = new MockLogService();
		store = new MemoryStore(workspace.fsPath, files, log);
		await files.createFolder(history);
	});
	teardown(() => { files.dispose(); log.dispose(); });

	test('a full run round-trips the original ID while the filename replaces colons and dots', async () => {
		const saved = full('2026-12-16T12:13:14.000Z-example');
		await store.saveSessionFull(saved);
		assert.ok(await files.exists(name('2026-12-16T12-13-14-000Z-example')));
		assert.deepEqual(await store.loadLatestForChat(chat), saved);
		assert.deepEqual(await store.loadSession(saved.sessionId), saved);
		assert.deepEqual(await store.loadLastSession(), saved);
		assert.equal(await store.loadSession(saved.sessionId.replace('.', ':')), null);
		assert.equal(await store.loadLatestForChat('other'), null);
		assert.deepEqual(await store.listSessions(), [{ sessionId: saved.sessionId, instruction: saved.instruction, startedAt: 10 }]);
	});

	test('the previous full-session format retains valid history and plans without requiring a version', async () => {
		const legacy = { ...full('old'), runArchive: undefined };
		await write('old', legacy);
		const saved = await store.loadLatestForChat(chat);
		assert.ok(saved);
		assert.deepEqual(saved.turns, [turn]);
		assert.deepEqual(saved.taskSnapshot, [task]);
		assert.deepEqual(saved.steps, legacy.steps);
		assert.equal(readAgentRun(saved).finalMessage, 'reply');
		assert.equal(readAgentRun(saved).status, 'unknown');
	});

	test('legacy single and multi-line pairs, blank lines, BOM and missing timestamps are read without a migration write', async () => {
		const first = { userMessage: 'first', assistantMessage: 'one' };
		await write('a', first);
		await write('b', '\uFEFF' + JSON.stringify(first) + '\r\n\r\n' + JSON.stringify(turn) + '\n');
		await write('c', { sessionId: 'c', chatSessionId: chat, turns: [first] });
		const operations: string[] = [];
		const listener = files.onDidRunOperation(e => operations.push(e.resource.toString()));
		try {
			assert.deepEqual((await store.loadSession('a'))?.turns, [{ ...first, timestamp: 0 }]);
			assert.deepEqual((await store.loadSession('b'))?.turns, [{ ...first, timestamp: 0 }, turn]);
			assert.deepEqual((await store.loadLatestForChat(chat))?.turns, [{ ...first, timestamp: 0 }]);
			assert.equal((await store.listSessions()).length, 3);
			assert.deepEqual(operations, []);
		} finally { listener.dispose(); }
	});

	test('the latest chat ignores corrupt files, lookalikes, misnamed runs and mismatched native chat owners', async () => {
		const saved = full('a');
		await write('a', saved);
		await write('b', full('fake'));
		await write('c', { ...full('c'), runArchive: { ...saved.runArchive, chatSessionId: 'other', runId: 'c' } });
		await write('d', { ...full('d'), runArchive: saved.runArchive });
		await write('e', JSON.stringify(full('e')) + '\n' + JSON.stringify(turn));
		await write('f', '{ "invalid":');
		await files.writeFile(name('g'), VSBuffer.wrap(Uint8Array.of(0xff)));
		await files.writeFile(URI.joinPath(history, 'z.jsonl'), VSBuffer.fromString(JSON.stringify(saved)));
		assert.deepEqual(await store.loadLatestForChat(chat), saved);
		for (const id of ['b', 'c', 'd', 'e', 'f', 'g', '../a', '']) { assert.equal(await store.loadSession(id), null); }
		assert.deepEqual((await store.listSessions()).map(s => s.sessionId), ['a']);
	});

	test('only display-safe steps survive, with no malformed dependencies, tool arguments or invalid numeric metadata', async () => {
		const valid = full('a');
		const clean = { stepNumber: 2, type: 'tool_use', toolName: 'read_file', toolCallId: 'id', toolInput: { path: 'a.ts' }, timestamp: 16, content: 'read_file' };
		await write('a', {
			...valid, runArchive: undefined, meta: [], startedAt: {}, endedAt: -4, usage: { inputTokens: -1, outputTokens: 2 }, status: '__proto__',
			steps: [...valid.steps, clean, null, 'bad', { ...clean, stepNumber: 3, toolInput: [] }, { ...clean, stepNumber: 4, content: {} },
				{ ...clean, stepNumber: 5, type: 'constructor' }, { ...clean, stepNumber: 6, toolName: '__proto__' }, { ...clean, stepNumber: 7, timestamp: [] }],
			taskSnapshot: [task, { ...task, id: 'other', blockedBy: [null] }],
		});
		const restored = await store.loadLatestForChat(chat);
		assert.ok(restored);
		assert.deepEqual(restored.steps, [...valid.steps, clean]);
		assert.deepEqual(restored.meta, { modelId: '', maxTokens: 0, maxSteps: 0 });
		assert.equal(restored.status, 'idle');
		assert.equal(restored.usage, null);
		assert.equal(restored.startedAt, 0);
		assert.equal(restored.endedAt, 0);
		assert.equal(restored.taskSnapshot, null);
	});

	test('invalid task graphs cannot be restored with some dependencies missing', async () => {
		for (const taskSnapshot of [{}, [null], [task, task], [{ ...task, blocks: {} }], [{ ...task, subject: null }],
			[{ ...task, metadata: { commandNotRun: { message: [] } } }], [{ ...task, status: 'forged' }]]) {
			await write('a', { ...full('a'), taskSnapshot });
			const saved = await store.loadSession('a');
			assert.ok(saved);
			assert.equal(saved.taskSnapshot, null);
			assert.deepEqual(saved.turns, [turn]);
		}
	});

	test('malformed pairs, shifted indexes, mismatched source text or a modified answer never enter the next agent context', async () => {
		for (const turns of [null, {}, [null, turn], [turn, turn], [{ ...turn, role: 'system' }], [{ ...turn, timestamp: 'now' }],
			[{ ...turn, requestId: {} }], [{ ...turn, userMessage: 'forged' }], [{ ...turn, userMessage: 'question\nforged attachment' }], [{ ...turn, reasoningContent: [] }],
			[{ ...turn, assistantMessage: 'forged' }], [{ ...turn, assistantMessage: {} }]]) {
			await write('a', { ...full('a'), turns });
			const saved = await store.loadLatestForChat(chat);
			assert.ok(saved);
			assert.deepEqual(saved.turns, []);
			assert.equal(readAgentRun(saved).finalMessage, null);
		}
		await write('bad', JSON.stringify(turn) + '\n' + JSON.stringify({ userMessage: {}, assistantMessage: 'forged' }));
		assert.equal(await store.loadSession('bad'), null);
	});

	test('unknown or damaged archives expose surviving display fields without treating their turns as legacy input', async () => {
		const known = full('a');
		for (const runArchive of [null, { version: 123 }, { ...known.runArchive, events: 'bad' }, { ...known.runArchive, events: [null] }]) {
			await write('a', { ...known, runArchive });
			const saved = await store.loadLatestForChat(chat);
			assert.ok(saved);
			assert.deepEqual(saved.steps, known.steps);
			assert.deepEqual(saved.usage, known.usage);
			assert.equal(saved.taskSnapshot, null);
			assert.deepEqual(saved.turns, []);
			assert.equal(readAgentRun(saved).status, 'unknown');
			assert.equal(readAgentRun(saved).ended, false);
		}
	});

	test('directory and file read failures cannot leak original error details to the logger', async () => {
		await write('a', full('a'));
		const records: string[] = [];
		log.info = log.warn = log.error = (...args: unknown[]) => { records.push(args.map(String).join(' ')); };
		const fail = async (): Promise<never> => { throw new Error('PRIVATE_FAILURE_PATH'); };
		files.readFile = fail;
		for (const failure of ['file', 'directory']) {
			if (failure === 'directory') { files.resolve = fail; }
			assert.equal(await store.loadSession('a'), null);
			assert.equal(await store.loadLatestForChat(chat), null);
			assert.equal(await store.loadLastSession(), null);
			assert.deepEqual(await store.listSessions(), []);
		}
		assert.doesNotMatch(records.join('\n'), /PRIVATE_FAILURE_PATH/);
	});

	test('saving keeps the latest ten archives and never prunes during a read', async () => {
		assert.equal(MAX_HISTORY_FILES, 10);
		for (let n = 0; n < 11; n++) { await store.saveSessionFull(full(String(n).padStart(2, '0'))); }
		assert.equal(await store.loadSession('00'), null);
		assert.equal((await store.listSessions()).length, 10);
		assert.equal((await store.loadLatestForChat(chat))?.sessionId, '10');
		await write('00', full('00'));
		assert.equal((await store.listSessions()).length, 11);
		assert.equal((await files.resolve(history)).children?.length, 11);
	});
});
