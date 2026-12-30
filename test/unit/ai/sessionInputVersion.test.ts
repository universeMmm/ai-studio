/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { sessionBatchLimits, type SessionMessage, type SessionSelection, type SessionSnapshot } from '../../../src/vs/platform/ai/common/sessionBatch.js';
import { isSessionInputVersion, sessionInputVersion, sessionSourceKey } from '../../../src/vs/platform/ai/common/sessionInputVersion.js';
import { readSessionMaterials, type SessionReadReceipt } from '../../../src/vs/platform/ai/common/sessionReading.js';

const owner = 'session:/private-owner';
const request = 'private-send';
const uri = 'session:/private-root';
const childUri = 'session:/private-child';
const message = (text: string): SessionMessage => ({ requestId: 'private-turn', role: 'user', text });
const all = (source: string): SessionSelection => ({ source, whole: true });
const excerpt = (start: number, end: number): SessionSelection => ({ source: 'root', requestId: 'private-turn', role: 'user', start, end });
const complete = (...ranges: SessionReadReceipt['ranges']): SessionReadReceipt => ({ status: 'completed', completed: 1, total: 1, missing: 0, deleted: 0, ranges });
const single = (text: string, ...roots: SessionSelection[]) => ({
	roots: roots.length ? roots : [all('root')],
	snapshots: [{ source: 'root', messages: [message(text)] }],
	resources: new Map([['root', uri]]),
});
const capture = (inputs: Parameters<typeof sessionInputVersion>[2], receipt: SessionReadReceipt) => sessionInputVersion(owner, request, inputs, receipt);

suite('Frozen session input versions', () => {
	test('keys are scoped to the owner and request and follow snapshot order, independent of map insertion order', async () => {
		const resources = new Map([['child', childUri], ['root', uri]]);
		const inputs = (start: number, child = 'note') => ({
			roots: [all('root')],
			resources,
			snapshots: [
				{ source: 'root', messages: [{ ...message('private-body'), references: [{ start, end: start + 2, selection: all('child') }] }] },
				{ source: 'child', messages: [message(child)] },
			],
		});
		const receipt = complete([1, 1, 0, 12], [2, 1, 0, 4]);
		const result = await capture(inputs(1), receipt);
		assert.ok(result && isSessionInputVersion(JSON.parse(JSON.stringify(result)), receipt));
		assert.doesNotMatch(JSON.stringify(result), /private|session:|note/);
		assert.deepEqual(result.sources, [await sessionSourceKey(owner, request, uri), await sessionSourceKey(owner, request, childUri)]);
		assert.notEqual((await capture(inputs(2), receipt))?.version, result.version);
		assert.notEqual((await capture(inputs(1, 'edit'), receipt))?.version, result.version);
		for (const [session, turn] of [['another', request], [owner, 'another']]) {
			const changed = await sessionInputVersion(session, turn, inputs(1), receipt);
			assert.ok(changed && changed.version !== result.version && changed.sources.every(key => !result.sources.includes(key)));
		}
		resources.set('child', 'session:/different');
		const moved = await capture(inputs(1), receipt);
		assert.ok(moved && moved.version !== result.version && moved.sources[0] === result.sources[0] && moved.sources[1] !== result.sources[1]);
		resources.set('child', uri);
		assert.equal(await capture(inputs(1), receipt), undefined);
	});

	test('only covered LF-normalized UTF-16 slices contribute, including disjoint ranges in a later message', async () => {
		const inputs = (text: string) => {
			const data = single(text, excerpt(1, 4), excerpt(6, 7));
			data.snapshots[0].messages.unshift({ ...message('other'), role: 'assistant' });
			Object.defineProperty(data.snapshots[0].messages[1], 'text', { enumerable: false });
			return data;
		};
		const receipt = complete([1, 2, 1, 4], [1, 2, 6, 7]);
		const a = await capture(inputs('x😀\r\nyyZsuffix'), receipt);
		assert.ok(a);
		assert.deepEqual(await capture(inputs('z😀\nzzZ'), receipt), a);
		assert.notEqual((await capture(inputs('z😀\nzzQ'), receipt))?.version, a.version);
		assert.equal(await capture(inputs('z😀\nzzZ'), complete([1, 2, 1, 7])), undefined);
		assert.equal(await capture(inputs('z😀\nzzZ'), complete([1, 2, 1, 2], [1, 2, 2, 4], [1, 2, 6, 7])), undefined);
	});

	test('whole-session and excerpt roots remain distinct even when they currently read identical text', async () => {
		const whole = single('same');
		const fragment = single('same', excerpt(0, 4));
		const receipt = complete([1, 1, 0, 4]);
		const a = await capture(whole, receipt);
		const b = await capture(fragment, receipt);
		assert.ok(a && b && a.version !== b.version);
		for (const replacement of [{ ...message('same'), role: 'assistant' as const }, { ...message('same'), requestId: 'other' }]) {
			const snapshots = [{ source: 'root', messages: [replacement] }];
			const changed = await capture({ ...whole, snapshots }, receipt);
			assert.ok(changed && changed.version !== a.version);
		}
		for (const data of [whole, fragment]) {
			data.snapshots[0].messages.push({ ...message('new'), role: 'assistant' });
		}
		assert.equal(await capture(whole, receipt), undefined);
		assert.deepEqual(await capture(fragment, receipt), b);
	});

	test('real multi-batch coverage and adjacent parts reproduce the same deduplicated input', async () => {
		const text = '甲😀\nabc '.repeat(4300) + 'last';
		const inputs = single(text, excerpt(0, text.length - 2), excerpt(3, text.length));
		const progress: SessionReadReceipt[] = [];
		const result = await readSessionMaterials({
			...inputs, onProgress: receipt => progress.push(receipt), onReady: () => { },
		}, {
			signal: new AbortController().signal, messages: [{ role: 'user', content: 'task' }], tools: [], task: 'task',
			options: { model: 'fixture', maxContextTokens: 12_000, maxTokens: 2400, contextWindowSource: 'manual', temperature: 0, thinking: false, cacheSystemPrompt: false },
			read: async () => 'summary',
		});
		result.finish(true);
		const receipt = progress.at(-1)!;
		assert.ok(receipt.completed > 1);
		assert.deepEqual(receipt.ranges, [[1, 1, 0, text.length]]);
		const version = await capture(inputs, receipt);
		assert.ok(version);
		assert.deepEqual(await capture(inputs, { ...receipt, ranges: [[1, 1, 0, 3], [1, 1, 3, text.length]] }), version);
	});

	test('incomplete reads, altered coverage and invalid source graphs fail closed', async () => {
		const inputs = single('word');
		const receipt = complete([1, 1, 0, 4]);
		const version = await capture(inputs, receipt);
		assert.ok(version);
		for (const invalid of [
			{ ...receipt, missing: 1 }, { ...receipt, deleted: 1 }, { ...receipt, total: 2 },
			{ ...receipt, status: 'failed' as const }, { ...receipt, status: 'running' as const },
			complete([1, 1, 0, 4], [1, 1, 0, 4]), complete([2, 1, 0, 4]), complete(),
		]) {
			assert.equal(await capture(inputs, invalid), undefined);
			assert.equal(isSessionInputVersion(version, invalid), false);
		}
		for (const invalid of [complete([1, 1, 1, 4]), complete([1, 1, 0, 3]), complete([1, 1, 0, 5]), complete([1, 2, 0, 4]), complete([1, 1, 0, 1], [1, 1, 2, 4])]) {
			assert.equal(await capture(inputs, invalid), undefined);
		}
		const duplicate: SessionSnapshot = { source: 'root', messages: [message('word'), message('word')] };
		for (const invalid of [
			{ ...inputs, snapshots: [duplicate] }, { ...inputs, resources: new Map<string, string>() },
			single('word', all('root'), all('missing')), single('word', excerpt(0, 5)),
			single('x'.repeat(sessionBatchLimits.maxText + 1), excerpt(0, 4)),
		]) {
			assert.equal(await capture(invalid, receipt), undefined);
		}
	});

	test('persisted data accepts only exact digest fields, one distinct key per source', () => {
		const hash = 'a'.repeat(64);
		const value = { v: 1, version: hash, sources: ['b'.repeat(64)] };
		const receipt = complete([1, 1, 0, 1]);
		assert.ok(isSessionInputVersion(value, receipt));
		for (const invalid of [
			null, [], { ...value, v: 2 }, { ...value, uri }, { ...value, version: 42 }, { ...value, version: hash.toUpperCase() },
			{ ...value, sources: [] }, { ...value, sources: [uri] }, { ...value, sources: [hash, hash] },
			{ ...value, sources: Object.assign([hash], { uri }) }, { ...value, sources: new Array(1) },
		]) {
			assert.equal(isSessionInputVersion(invalid, receipt), false);
		}
		assert.equal(isSessionInputVersion({ ...value, sources: [hash, hash] }, complete([1, 1, 0, 1], [2, 1, 0, 1])), false);
	});
});
