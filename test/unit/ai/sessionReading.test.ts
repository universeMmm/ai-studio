/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { Emitter } from '../../../src/vs/base/common/event.js';
import type { AIMessage, AIMessageContent, AIRequestOptions } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { agentInputLimit, estimateAgentInputTokens } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace, observeSubmittedInstruction } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import type { SessionSelection, SessionSnapshot } from '../../../src/vs/platform/ai/common/sessionBatch.js';
import { readSessionMaterials, validReadReceipt, type SessionReadInput, type SessionReadReceipt } from '../../../src/vs/platform/ai/common/sessionReading.js';
import { withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';

type Reader = Parameters<typeof readSessionMaterials>[1];
const marker = 'PRIVATE_SESSION_';
const task = 'What did the previous review find?';
const source = (id: string, text: string): SessionSnapshot => ({
	source: marker + id, messages: [{ requestId: marker + 'request', role: 'assistant', text }],
});
const whole = (source: string): SessionSelection => ({ source, whole: true });
const eight = () => Array.from({ length: 8 }, (_, i) => source(String(i + 1), String.fromCharCode(65 + i).repeat(5000)));
const body = (messages: AIMessage[]) => (messages.at(-1)!.content as string).split('\n\n引用资料\n').at(-1)!;

function fixture(snapshots: SessionSnapshot[], roots = snapshots.map(item => whole(item.source))) {
	const controller = new AbortController();
	const removed = new Set<string>();
	const progress: SessionReadReceipt[] = [];
	const ready: { sources: string[]; summarized: boolean; unavailable: string[] }[] = [];
	const recorder = new InputRecorder('current', 'turn');
	const user: AIMessage = { role: 'user', content: task };
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.bindInstruction(user);
	const input: SessionReadInput = {
		snapshots, roots, isDeleted: id => removed.has(id),
		onProgress: receipt => {
			progress.push(structuredClone(receipt));
			recorder.data.sessionRead = receipt;
		},
		onReady: (sources, summarized, unavailable) => ready.push({ sources: [...sources], summarized, unavailable: [...unavailable].sort() }),
	};
	const reader: Reader = {
		task, signal: controller.signal, messages: [user],
		options: { model: 'fixture', maxContextTokens: 12_000, maxTokens: 2400, contextWindowSource: 'manual', temperature: 0, thinking: false, cacheSystemPrompt: false },
		tools: [{ name: 'read_file', description: marker + 'tool', input_schema: { type: 'object', properties: {}, required: [] } }],
		read: async () => assert.fail('A fitting reference should not trigger a separate provider request'),
	};
	const persisted = () => {
		const serialized = JSON.stringify(recorder.data);
		assert.ok(!serialized.includes(marker));
		const record = readInputRecord(JSON.parse(serialized), 'current', 'turn');
		assert.ok(record && record.sessionRead);
		assert.deepEqual(record.sessionRead, progress.at(-1));
		assert.ok(progress.every(validReadReceipt));
		return record;
	};
	return { controller, removed, progress, ready, recorder, input, reader, user, persisted };
}

function observeRead(recorder: InputRecorder, messages: AIMessage[], options: AIRequestOptions) {
	const request = { messages, tools: [], options, sessionReading: true };
	const trace = new ModelRequestTrace('openai', recorder.observe('summary', request));
	trace.submitted(JSON.stringify({ messages: withSystemPrompt(messages) }));
	trace.response(200);
}

suite('Session reading and input receipts', () => {
	test('one direct request covers only authorized nested text, once and only after a successful finish', async () => {
		const child = source('child', 'parent\r\nnote');
		const root: SessionSnapshot = {
			source: marker + 'root',
			messages: [
				{ requestId: marker + 'first', role: 'user', text: 'outside' },
				{ requestId: marker + 'first', role: 'assistant', text: 'xxVISIBLEzz', references: [
					{ start: 3, end: 6, selection: whole(child.source) }, { start: 5, end: 7, selection: whole(child.source) },
					{ start: 9, end: 11, selection: whole(marker + 'unselected') },
				] },
			],
		};
		const f = fixture([root, child], [
			{ source: root.source, requestId: marker + 'first', role: 'assistant', start: 2, end: 9 },
			whole(marker + 'missing'), whole(marker + 'deleted'),
		]);
		f.removed.add(marker + 'deleted');
		const result = await readSessionMaterials(f.input, f.reader);
		assert.match(result.material, /VISIBLE/);
		assert.equal(result.material.split('parent\nnote').length, 2);
		assert.doesNotMatch(result.material, /PRIVATE_SESSION_|outside|xx|zz/);
		assert.equal(f.user.content, task + result.material);
		assert.deepEqual(f.ready, [{ sources: [root.source, child.source], summarized: false, unavailable: [marker + 'deleted', marker + 'missing'] }]);
		assert.deepEqual(f.progress.at(-1), { status: 'running', completed: 0, total: 1, missing: 1, deleted: 1, ranges: [] });
		result.finish(true);
		result.finish(false);
		assert.deepEqual(f.persisted().sessionRead, { status: 'completed', completed: 1, total: 1, deleted: 1, missing: 1, ranges: [[1, 2, 2, 9], [2, 1, 0, 11]] });
	});

	test('a direct failure, cancellation or revocation cannot be promoted to a completed read by a late callback', async () => {
		for (const outcome of ['failed', 'cancelled', 'deleted']) {
			const original = source('one', 'material');
			const f = fixture([original]);
			const result = await readSessionMaterials(f.input, f.reader);
			if (outcome === 'cancelled') { f.controller.abort(); }
			if (outcome === 'deleted') { f.removed.add(original.source); }
			result.finish(outcome !== 'failed');
			result.finish(true);
			const receipt = f.persisted().sessionRead!;
			assert.equal(receipt.completed, 0);
			assert.deepEqual(receipt.ranges, []);
			if (outcome === 'deleted') { assert.equal(receipt.deleted, 1); }
			else { assert.equal(receipt.status, outcome); }
		}
	});

	test('permanent deletion is distinguished from an invalid selection before dispatch', async () => {
		const f = fixture([], [whole(marker + 'removed')]);
		f.removed.add(marker + 'removed');
		await assert.rejects(readSessionMaterials(f.input, f.reader), { kind: 'deleted', message: /来源已删除/ });
		assert.equal(f.user.content, task);
		assert.equal(f.persisted().sessionRead?.deleted, 1);
	});

	test('missing and deleted sources alone cannot dispatch an answer or claim successful coverage', async () => {
		const f = fixture([], [whole(marker + 'missing'), whole(marker + 'deleted')]);
		f.removed.add(marker + 'deleted');
		await assert.rejects(readSessionMaterials(f.input, f.reader), { kind: 'invalidSelection' });
		assert.equal(f.user.content, task);
		assert.deepEqual(f.ready, [{ sources: [], summarized: false, unavailable: [marker + 'deleted', marker + 'missing'] }]);
		const record = f.persisted();
		assert.equal(record.attempts.length, 0);
		assert.deepEqual(record.sessionRead, { status: 'completed', completed: 0, total: 0, deleted: 1, missing: 1, ranges: [] });
	});

	test('image attachments retain their order and a single instruction identity for submission and compaction', async () => {
		const f = fixture([source('image', 'quoted fact')]);
		f.reader.options = { ...f.reader.options, maxContextTokens: 20_000 };
		const image: AIMessageContent = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: marker + 'image' } };
		const blocks: AIMessageContent[] = [{ type: 'text', text: task }, image];
		f.user.content = blocks;
		f.recorder.source({ kind: 'image', treatment: 'included' });
		f.recorder.bindImages(f.user);
		f.recorder.source({ kind: 'excerpt', treatment: 'included' }, f.user);
		const result = await readSessionMaterials(f.input, f.reader);
		assert.equal(f.reader.messages.at(-1), f.user);
		assert.deepEqual(f.user.content, [{ type: 'text', text: task + result.material }, image]);
		assert.equal(blocks[0].text, task);
		assert.equal(f.user.content[1], image);
		assert.ok(estimateAgentInputTokens(withSystemPrompt(f.reader.messages), f.reader.tools) <= agentInputLimit(f.reader.options, 'chat'));
		const notify = f.recorder.observe('chat', f.reader);
		let attempt = 0;
		observeSubmittedInstruction(notify, task + result.material, n => { attempt = n; });
		const trace = new ModelRequestTrace('anthropic', notify);
		trace.submitted(JSON.stringify({ messages: withSystemPrompt(f.reader.messages), tools: f.reader.tools }));
		trace.response(200);
		assert.equal(attempt, 1);
		result.finish(true);
		const record = f.persisted();
		assert.deepEqual(record.attempts[0].scope?.sources, ['included', 'included', 'included']);
		assert.equal(record.attempts[0].images, 1);
		assert.deepEqual(record.sessionRead?.ranges, [[1, 1, 0, 11]]);
	});

	test('an image can require one independent reading request without sending the image, tool schemas or unrelated history', async () => {
		const original = 'A'.repeat(18_000);
		const f = fixture([source('image', original)]);
		f.reader.options = { ...f.reader.options, maxContextTokens: 16_000, maxTokens: 2000 };
		f.reader.messages.unshift({ role: 'assistant', content: marker + 'history' });
		const image: AIMessageContent = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: marker + 'image' } };
		f.user.content = [{ type: 'text', text: task }, image];
		const readings: AIMessage[][] = [];
		f.reader.read = async (messages, options) => {
			readings.push(messages);
			observeRead(f.recorder, messages, options);
			return 'short summary';
		};
		const result = await readSessionMaterials(f.input, f.reader);
		assert.equal(readings.length, 1);
		assert.ok(body(readings[0]).endsWith(original));
		assert.ok(!JSON.stringify(readings).includes(marker));
		assert.ok(!result.material.includes(original) && result.material.includes('short summary'));
		assert.deepEqual(f.user.content, [{ type: 'text', text: task + result.material }, image]);
		assert.ok(estimateAgentInputTokens(withSystemPrompt(f.reader.messages), f.reader.tools) <= agentInputLimit(f.reader.options, 'chat'));
		assert.ok(f.ready[0].summarized);
		const record = f.persisted();
		assert.equal(record.attempts[0].budget?.outputTokens, 768);
		assert.deepEqual(record.sessionRead?.ranges, [[1, 1, 0, original.length]]);
	});

	test('an oversized message is delivered in complete intervals within the independent reader and final budgets', async () => {
		const original = '甲😀\nabc '.repeat(4300) + 'last';
		const f = fixture([source('long', original)]);
		f.reader.options = { ...f.reader.options, maxTokens: 512 };
		const requests: { content: string; size: number; limit: number }[] = [];
		f.reader.read = async (messages, options) => {
			observeRead(f.recorder, messages, options);
			requests.push({ content: body(messages), size: estimateAgentInputTokens(withSystemPrompt(messages), []), limit: agentInputLimit(options, 'summary') });
			return marker + 'note-' + requests.length;
		};
		const result = await readSessionMaterials(f.input, f.reader);
		assert.ok(requests.length > 1);
		let covered = 0;
		for (const request of requests) {
			assert.ok(request.size <= request.limit && !request.content.includes(marker));
			const match = /· \[(\d+),(\d+)\)】\n([\s\S]+)$/.exec(request.content);
			assert.ok(match);
			const end = Number(match[2]);
			assert.equal(Number(match[1]), covered);
			assert.equal(match[3], original.slice(covered, end));
			assert.ok(match[3].isWellFormed());
			covered = end;
		}
		assert.equal(covered, original.length);
		assert.equal(f.ready[0].summarized, true);
		assert.ok(estimateAgentInputTokens(withSystemPrompt(f.reader.messages), f.reader.tools) <= agentInputLimit(f.reader.options, 'chat'));
		result.finish(true);
		const record = f.persisted();
		assert.deepEqual(record.sessionRead, {
			status: 'completed', completed: requests.length, total: requests.length, missing: 0, deleted: 0, ranges: [[1, 1, 0, original.length]],
		});
		assert.equal(record.attempts.length, requests.length);
		assert.ok(record.attempts.every(a => a.sessionReading && a.purpose === 'summary' && a.budget?.outputTokens === 512));
	});

	test('3 of 8 completed batches survive cancellation, read failure and empty replies without incorporating late notes', async () => {
		for (const outcome of ['cancelled', 'error', 'empty']) {
			const f = fixture(eight());
			const late = new DeferredPromise<string>();
			let calls = 0;
			f.reader.read = async () => {
				if (++calls <= 3) { return marker + calls; }
				if (outcome === 'error') { throw new Error(marker + 'not for display'); }
				if (outcome === 'empty') { return '  '; }
				f.controller.abort();
				return late.p;
			};
			await assert.rejects(readSessionMaterials(f.input, f.reader), outcome === 'cancelled' ? { name: 'AbortError' } : { kind: 'read' });
			await late.complete(marker + 'late');
			assert.equal(calls, 4);
			assert.equal(f.ready.length, 0);
			assert.equal(f.user.content, task);
			assert.deepEqual(f.persisted().sessionRead, {
				status: outcome === 'cancelled' ? 'cancelled' : 'failed', completed: 3, total: 8, missing: 0, deleted: 0,
				ranges: [[1, 1, 0, 5000], [2, 1, 0, 5000], [3, 1, 0, 5000]],
			});
		}
	});

	test('deletion drops finished notes and aborts the active read of that source while an independent source continues', async () => {
		const first = source('first', 'A'.repeat(110_000));
		const second = source('second', 'other material');
		const f = fixture([first, second]);
		const deleted = new Emitter<string>();
		const late = new DeferredPromise<string>();
		let calls = 0;
		let revoked: AbortSignal | undefined;
		try {
			f.reader.read = async (messages, _options, signal) => {
				if (body(messages).includes('other material')) { return 'surviving notes'; }
				if (++calls === 1) { return 'revoked notes'; }
				revoked = signal;
				f.removed.add(first.source);
				deleted.fire(first.source);
				return late.p;
			};
			const result = await readSessionMaterials({ ...f.input, onDidDelete: deleted.event }, f.reader);
			await late.complete('revoked late response');
			assert.equal(revoked?.aborted, true);
			assert.equal(calls, 2);
			assert.match(result.material, /surviving notes/);
			assert.doesNotMatch(result.material, /revoked/);
			assert.deepEqual(f.ready, [{ sources: [second.source], summarized: true, unavailable: [first.source] }]);
			assert.deepEqual(f.persisted().sessionRead, { status: 'completed', completed: 1, total: 1, missing: 0, deleted: 1, ranges: [[2, 1, 0, 14]] });
		} finally { deleted.dispose(); }
	});

	test('notes too large for the final request are reduced under the reader budget, never clipped or counted as more source reads', async () => {
		for (const shrink of [true, false]) {
			const f = fixture(eight());
			const reductions: string[] = [];
			const sizes: number[] = [];
			let batches = 0;
			f.reader.read = async (messages, options) => {
				const text = body(messages);
				sizes.push(estimateAgentInputTokens(withSystemPrompt(messages), []) - agentInputLimit(options, 'summary'));
				if (text.includes('【资料')) { return 'note-' + ++batches + ' ' + 'n'.repeat(3500); }
				reductions.push(text);
				return shrink ? 'combined notes' : text;
			};
			if (shrink) {
				const result = await readSessionMaterials(f.input, f.reader);
				assert.match(result.material, /combined notes/);
				assert.ok(estimateAgentInputTokens(withSystemPrompt(f.reader.messages), f.reader.tools) <= agentInputLimit(f.reader.options, 'chat'));
			} else {
				await assert.rejects(readSessionMaterials(f.input, f.reader), { kind: 'budget' });
				assert.equal(f.user.content, task);
			}
			assert.equal(batches, 8);
			assert.ok(sizes.every(delta => delta <= 0));
			const combined = reductions.join('\n');
			for (let i = 1; i <= 8; i++) { assert.ok(combined.includes('note-' + i)); }
			assert.equal(f.persisted().sessionRead?.completed, 8);
		}
	});

	test('a deletion or cancellation during note reduction blocks further requests and prevents insertion of the combined reply', async () => {
		for (const abort of [false, true]) {
			const sources = eight();
			const f = fixture(sources);
			let reductions = 0;
			f.reader.read = async messages => {
				if (body(messages).includes('【资料')) { return 'n'.repeat(3500); }
				reductions++;
				if (abort) { f.controller.abort(); }
				else { f.removed.add(sources[0].source); }
				return marker + 'revoked notes';
			};
			await assert.rejects(readSessionMaterials(f.input, f.reader), abort ? { name: 'AbortError' } : { kind: 'invalidPlan' });
			assert.equal(reductions, 1);
			assert.equal(f.user.content, task);
			assert.ok(f.ready[0].summarized);
			assert.equal(f.persisted().sessionRead?.completed, 8);
		}
	});

	test('receipt parsing rejects forged identifiers, impossible coverage, overlaps, excessive totals and non-reading attempts', () => {
		const recorder = new InputRecorder('current', 'turn');
		const valid: SessionReadReceipt = { status: 'completed', completed: 1, total: 1, missing: 0, deleted: 0, ranges: [[1, 1, 0, 3], [2, 1, 1, 4]] };
		const read = (sessionRead: unknown) => readInputRecord({ ...recorder.data, sessionRead }, 'current', 'turn');
		assert.ok(read(undefined) && read(valid));
		for (const change of [
			{ source: marker }, { status: 'ok' }, { total: 129 }, { total: 2 }, { deleted: -1 }, { completed: -1 }, { missing: 2049 },
			{ ranges: [[1, 1, 0, 3, marker]] }, { ranges: [[0, 1, 0, 3]] }, { ranges: [[65, 1, 0, 3]] }, { ranges: [[1, 4097, 0, 3]] },
			{ ranges: [[1, 1, 2, 2]] }, { ranges: [[1, 1, 0, 2 ** 21 + 1]] }, { ranges: [] }, { completed: 0, total: 0 },
			{ ranges: [[2, 1, 0, 3], [1, 1, 0, 3]] }, { ranges: [[1, 1, 0, 2], [1, 1, 1, 3]] },
			{ ranges: [[1, 1, 0, 2 ** 21], [2, 2, 0, 1]] },
		]) {
			assert.equal(read({ ...valid, ...change }), undefined, JSON.stringify(change));
		}
		const trace = new ModelRequestTrace('openai', recorder.observe('chat'));
		trace.submitted('{"messages":[]}');
		trace.response(200);
		assert.ok(read(valid));
		recorder.data.attempts[0].sessionReading = true;
		assert.equal(read(valid), undefined);
	});
});
