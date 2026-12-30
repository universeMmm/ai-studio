/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { agentContextLimits, agentInputLimit, estimateAgentInputTokens } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { prepareSessionBatches, runSessionBatches, SessionBatchError, type SessionBatchProgress, type SessionRange, type SessionSelection, type SessionSnapshot } from '../../../src/vs/platform/ai/common/sessionBatch.js';

const whole = (source: string) => ({ source, whole: true } as const);
const selected = (source: string, start: number, end: number, requestId = 'request', role: SessionRange['role'] = 'user'): SessionRange => ({ source, requestId, role, start, end });
const message = (text: string, requestId = 'request', role: SessionRange['role'] = 'user') => ({ requestId, role, text });
const source = (id: string, text: string): SessionSnapshot => ({ source: id, messages: [message(text)] });
const anchor = (start: number, end: number, selection: SessionSelection) => ({ start, end, selection });
const all = { fits: () => true };
const content = (text: string) => text.slice(text.indexOf('\n') + 1);
const capacity = (size: number) => ({ fits: (text: string) => content(text).length <= size });
const signal = new AbortController().signal;
const fixtureText = 'HEAD000100020003000400050006TAIL';
const eight = () => prepareSessionBatches([selected('first', 2, 34)], [source('first', 'XX' + fixtureText + 'YY')], capacity(4));

suite('Explicit session batches', () => {
	test('expands only fully anchored nested ranges, deduplicates overlaps and cycles, and preserves gaps', () => {
		const a = selected('A', 2, 7);
		const b = selected('B', 4, 10);
		const graph: SessionSnapshot[] = [
			{ source: 'B', messages: [
				{ ...message('omitMIDDLEoutside'), references: [
					anchor(4, 10, a), anchor(5, 8, a), anchor(10, 17, whole('D')),
				] }, message('other role', 'request', 'assistant'),
			] },
			{ source: 'A', messages: [{ ...message('xxfirst___tailzz'), references: [anchor(2, 7, b)] }] },
			source('D', 'never read'),
		];
		const plan = prepareSessionBatches([b, b, selected('A', 4, 6), selected('A', 10, 14)], graph, all);
		assert.deepEqual(plan.ranges, [b, a, selected('A', 10, 14)]);
		assert.equal(plan.batches.length, 1);
		assert.match(plan.batches[0].text, /MIDDLE[\s\S]*first[\s\S]*tail/);
		assert.doesNotMatch(plan.batches[0].text, /omit|outside|xx|___|zz|other role|never read/);
		const split = prepareSessionBatches([selected('B', 4, 6), selected('B', 6, 10)], graph, all);
		assert.deepEqual(split.ranges, [b], 'merging partial ranges must not widen nested permissions');
		const entire = prepareSessionBatches([whole('B')], graph, all);
		assert.match(entire.batches[0].text, /omitMIDDLEoutside[\s\S]*other role[\s\S]*first[\s\S]*never read/);
		assert.doesNotMatch(entire.batches[0].text, /tailzz/);
	});

	test('cycles cannot promote a fragment to a wider range or whole session, including during deletion replay', async () => {
		const middle = selected('B', 0, 4);
		const graph: SessionSnapshot[] = [
			{ source: 'B', messages: [{ ...message('KEEPDROP'), references: [
				anchor(0, 4, whole('B')), anchor(0, 4, whole('A')), anchor(4, 8, whole('D')),
			] }] },
			{ source: 'A', messages: [{ ...message('linked'), references: [
				anchor(0, 6, selected('B', 0, 8)), anchor(0, 6, whole('B')),
			] }] },
			{ source: 'C', messages: [{ ...message('other'), references: [anchor(0, 5, whole('A'))] }] },
			source('D', 'secret'),
		];
		const allowed = [middle, selected('A', 0, 6)];
		assert.deepEqual(prepareSessionBatches([middle], graph, all).ranges, allowed);
		const events = new Emitter<string>();
		try {
			for (const roots of [[middle, whole('C')], [whole('C'), middle]]) {
				const plan = prepareSessionBatches(roots, graph, all);
				assert.match(plan.batches[0].text, /KEEPDROP[\s\S]*linked[\s\S]*other[\s\S]*secret/);
				const sent: string[] = [];
				const result = await runSessionBatches(plan, {
					signal, onDidDelete: events.event,
					read: async batch => {
						sent.push(batch.text);
						if (sent.length === 1) { events.fire('C'); return 'stale notes'; }
						return 'fresh notes';
					},
				});
				assert.equal(sent.length, 2);
				assert.match(sent[1], /KEEP[\s\S]*linked/);
				assert.doesNotMatch(sent[1], /DROP|other|secret/);
				assert.deepEqual(result.covered, allowed);
				assert.deepEqual(result.summaries, ['fresh notes']);
				assert.deepEqual(result.deleted, ['C']);
			}
		} finally { events.dispose(); }
	});

	test('freezes this use of a whole reference but sees appended messages on the next use', async () => {
		const messages = [message('original')];
		const input = [{ source: 'local', messages }];
		const plan = prepareSessionBatches([whole('local')], input, all);
		messages[0].text = 'edited';
		messages.push(message('appended', 'later'));
		const seen: string[] = [];
		const current = await runSessionBatches(plan, { signal, read: async batch => { seen.push(content(batch.text)); return 'notes'; } });
		assert.deepEqual(seen, ['original']);
		assert.ok(Object.isFrozen(plan.batches[0].ranges[0]) && Object.isFrozen(current.covered));
		assert.match(prepareSessionBatches([whole('local')], input, all).batches[0].text, /edited[\s\S]*appended/);
		await assert.rejects(runSessionBatches(plan, { signal, read: async () => 'replayed' }), { kind: 'invalidPlan' });
		await assert.rejects(runSessionBatches(JSON.parse(JSON.stringify(plan)), { signal, read: async () => 'forged' }), { kind: 'invalidPlan' });
	});

	test('splits LF-normalized UTF-16 offsets within a real request budget without losing whitespace or surrogate pairs', async () => {
		const raw = 'prefix' + '甲😀\r\n  abc\n'.repeat(1300) + 'suffix';
		const text = raw.replaceAll('\r\n', '\n');
		const root = selected('secret-session', 6, text.length - 6, 'secret-request', 'assistant');
		const options = agentContextLimits(4096, 1024);
		const fits = (value: string) => estimateAgentInputTokens([
			{ role: 'system', content: 'Only read the quoted data.' }, { role: 'user', content: 'Check the selection.\n' + value },
		], []) <= agentInputLimit(options, 'summary');
		const plan = prepareSessionBatches([root], [{ source: root.source, messages: [message(raw, root.requestId, root.role)] }], { fits });
		assert.ok(plan.batches.length > 1);
		const received: string[] = [];
		const result = await runSessionBatches(plan, { signal, read: async batch => {
			assert.ok(fits(batch.text));
			assert.equal(batch.index, received.length + 1);
			assert.equal(batch.ranges.length, 1);
			const [{ start, end }] = batch.ranges;
			assert.ok(batch.text.isWellFormed());
			assert.doesNotMatch(batch.text, /prefix|suffix|secret-request|secret-session/);
			assert.equal(content(batch.text), text.slice(start, end));
			received.push(content(batch.text));
			return 'private notes';
		} });
		assert.equal(result.status, 'completed');
		assert.equal(received.join(''), text.slice(root.start, root.end));
		assert.deepEqual(result.covered, [root]);
		assert.equal(result.summaries.length, received.length);
		assert.doesNotMatch(JSON.stringify([plan, result]), /甲|private notes|prefix|suffix/);
	});

	test('matches the union of all eight successful batches to the selected original bytes', async () => {
		const plan = eight();
		const sent: string[] = [];
		const result = await runSessionBatches(plan, { signal, read: async batch => {
			sent.push(content(batch.text));
			return 'summary ' + batch.index;
		} });
		assert.equal(result.status, 'completed');
		assert.equal(result.total, 8);
		assert.equal(result.completed, 8);
		assert.equal(result.dispatched, 8);
		assert.equal(sent.join(''), fixtureText);
		assert.deepEqual(result.covered, [selected('first', 2, 34)]);
	});

	test('the direct answer budget applies only to the combined selection, never to individual reading calls', () => {
		for (const direct of [true, false]) {
			const checked: string[] = [];
			const plan = prepareSessionBatches([whole('A')], [source('A', 'HEADTAIL')], {
				fitsDirect: text => { checked.push(content(text)); return direct; },
				fits: text => { assert.equal(direct, false); return content(text).length <= 4; },
			});
			assert.deepEqual(checked, ['HEADTAIL']);
			assert.deepEqual(plan.batches.map(batch => content(batch.text)), direct ? ['HEADTAIL'] : ['HEAD', 'TAIL']);
		}
	});

	test('cancelling during batch four freezes 3/8, aborts the active reader and ignores duplicate late outcomes', async () => {
		const cancellation = new AbortController();
		const progress: SessionBatchProgress[] = [];
		let finish!: (result: string) => void;
		let active: AbortSignal | undefined;
		const result = await runSessionBatches(eight(), {
			signal: cancellation.signal,
			read: async (batch, signal) => {
				if (batch.index < 4) { return 'private summary'; }
				active = signal;
				return new Promise<string>(resolve => { finish = resolve; });
			},
			onProgress: event => {
				progress.push(event);
				if (event.status === 'running' && event.dispatched === 4) { cancellation.abort(); }
			},
		});
		assert.equal(result.status, 'cancelled');
		assert.equal(active?.aborted, true);
		assert.equal(result.total, 8);
		assert.equal(result.completed, 3);
		assert.equal(result.dispatched, 4);
		assert.deepEqual(result.covered, [selected('first', 2, 14)]);
		assert.deepEqual(result.summaries, []);
		const final = JSON.stringify(progress);
		assert.doesNotMatch(final, /HEAD|private summary|requestId/);
		finish('late');
		finish('duplicate');
		await Promise.resolve();
		assert.equal(JSON.stringify(progress), final);
		assert.deepEqual(progress.filter(event => event.status !== 'running').map(event => event.status), ['cancelled']);
	});

	test('empty and rejected replies never count as read, even if a request was dispatched', async () => {
		for (const empty of [true, false]) {
			const result = await runSessionBatches(eight(), { signal, read: async batch => {
				if (batch.index < 3) { return 'notes'; }
				if (empty) { return '   '; }
				throw new Error('private provider text');
			} });
			assert.equal(result.status, 'failed');
			assert.equal(result.failure, 'read');
			assert.equal(result.dispatched, 3);
			assert.equal(result.completed, 2);
			assert.deepEqual(result.covered, [selected('first', 2, 10)]);
			assert.deepEqual(result.summaries, []);
			assert.doesNotMatch(JSON.stringify(result), /private provider text|notes/);
		}
	});

	test('revokes an in-flight mixed batch, rebuilds the surviving selection and never credits the late reply', async () => {
		const events = new Emitter<string>();
		let finish!: (result: string) => void;
		try {
			const plan = prepareSessionBatches([whole('A'), whole('B')], [source('A', 'gone'), source('B', 'live')], all);
			const sent: string[] = [];
			let first: AbortSignal | undefined;
			const result = await runSessionBatches(plan, {
				signal, onDidDelete: events.event,
				read: async (batch, token) => {
					sent.push(batch.text);
					if (sent.length > 1) { return 'clean'; }
					first = token;
					queueMicrotask(() => events.fire('A'));
					return new Promise<string>(resolve => { finish = resolve; });
				},
			});
			finish('late gone');
			await Promise.resolve();
			assert.ok(first?.aborted);
			assert.equal(sent.length, 2);
			assert.match(sent[0], /gone[\s\S]*live/);
			assert.doesNotMatch(sent[1], /gone/);
			assert.deepEqual(result.deleted, ['A']);
			assert.deepEqual(result.covered, [selected('B', 0, 4)]);
			assert.deepEqual(result.summaries, ['clean']);
			assert.equal(result.completed, 1);
			assert.equal(result.status, 'completed');
			assert.ok(!events.hasListeners());
		} finally { events.dispose(); }
	});

	test('deleting a parent drops dependent summaries but retains independently authorized subranges and unrelated siblings', async () => {
		const snapshots: SessionSnapshot[] = [
			source('child', 'dropKEEP'),
			{ source: 'parent', messages: [{ ...message('parent'), references: [anchor(0, 6, whole('child'))] }] },
			source('sibling', 'sibling'),
		];
		const plan = prepareSessionBatches([whole('parent'), selected('child', 4, 8), whole('sibling')], snapshots, capacity(8));
		const events = new Emitter<string>();
		const sent: string[] = [];
		try {
			const result = await runSessionBatches(plan, {
				signal, onDidDelete: events.event,
				read: async batch => {
					const raw = content(batch.text);
					sent.push(raw);
					if (raw === 'parent') { events.fire('parent'); }
					return 'notes-' + raw;
				},
			});
			assert.deepEqual(sent, ['dropKEEP', 'parent', 'KEEP', 'sibling']);
			assert.deepEqual(result.summaries, ['notes-KEEP', 'notes-sibling']);
			assert.deepEqual(result.covered, [selected('child', 4, 8), selected('sibling', 0, 7)]);
			assert.deepEqual(result.deleted, ['parent']);
		} finally { events.dispose(); }
	});

	test('missing and deleted sources are distinguished; cancellation before dispatch always wins', async () => {
		const plan = prepareSessionBatches([whole('A'), whole('B'), whole('C')], [source('A', 'secret'), source('B', 'ok')],
			{ ...all, isDeleted: source => source === 'A' });
		assert.deepEqual(plan.deleted, ['A']);
		assert.deepEqual(plan.missing, ['C']);
		assert.doesNotMatch(plan.batches[0].text, /secret/);
		const result = await runSessionBatches(plan, { signal: AbortSignal.abort(), read: async () => assert.fail() });
		assert.equal(result.status, 'cancelled');
		assert.equal(result.dispatched, 0);
		assert.deepEqual(result.covered, []);
	});

	test('refuses unsafe offsets, ambiguous identities, invalid anchors and impossible budgets without truncating', () => {
		const snapshots = [source('A', 'a😀b')];
		for (const root of [selected('A', 2, 4), selected('A', 0, 2), selected('A', 0, 5), selected('A', -1, 1),
			selected('A', 1, 1), selected('A', 0, 1.1), selected('A', 0, 1, 'other'), whole('file:///private/source')]) {
			assert.throws(() => prepareSessionBatches([root], snapshots, all), { kind: 'invalidSelection' });
		}
		assert.throws(() => prepareSessionBatches([whole('A')], [...snapshots, ...snapshots], all), { kind: 'invalidSnapshot' });
		assert.throws(() => prepareSessionBatches([whole('A')], [{ source: 'A', messages: [
			{ ...message('ok'), references: [anchor(0, 3, whole('B'))] },
		] }], all), { kind: 'invalidSnapshot' });
		assert.throws(() => prepareSessionBatches([whole('A')], snapshots, capacity(1)), { kind: 'budget' });
		assert.throws(() => prepareSessionBatches([whole('A')], snapshots, { ...all, signal: AbortSignal.abort() }), { name: 'AbortError' });
	});

	test('bounds recursion, source count, batch count and snapshot allocations', () => {
		const chain = Array.from({ length: 18 }, (_, i) => ({
			source: String(i), messages: [{ ...message('x'), references: [anchor(0, 1, whole(String(i + 1)))] }],
		}));
		assert.throws(() => prepareSessionBatches([whole('0')], chain, all), { kind: 'depth' });
		assert.throws(() => prepareSessionBatches([], Array.from({ length: 65 }, (_, i) => source(String(i), 'x')), all), { kind: 'size' });
		assert.throws(() => prepareSessionBatches([whole('A')], [source('A', 'x'.repeat(129))], capacity(1)), { kind: 'batchLimit' });
		assert.throws(() => prepareSessionBatches([whole('A')], [source('A', 'x'.repeat(3 * 1024 * 1024))], all),
			(error: unknown) => error instanceof SessionBatchError && error.kind === 'size' && !error.message.includes('xxx'));
	});
});
