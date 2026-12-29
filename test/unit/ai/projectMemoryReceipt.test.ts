/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, type InputSource, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { appendProjectMemory } from '../../../src/vs/platform/ai/common/projectMemoryContext.js';
import { reviewInputCoverage, submittedProjectMemory } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';

const root = URI.file('/PRIVATE_PROJECT');
const text = 'PRIVATE_QUESTION_甲';
const version = 'a'.repeat(64);
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
	fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };
const snapshot = {
	projectId: '1'.repeat(64), storeId: '2'.repeat(64), revision: '3'.repeat(64),
	entries: Array.from({ length: 32 }, (_, i) => ({
		id: '59092dae-06c9-4c08-9e30-' + String(i).padStart(12, '0'), updatedAt: 100 - i,
		text: 'PRIVATE_RULE_甲 ' + i + ' ' + '项目约定'.repeat(40),
	})),
};

async function prepare(memory = snapshot, question = version) {
	const recorder = new InputRecorder('session', 'turn');
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.expectGitInputs(text, [], undefined, question ? { text, version: question } : undefined);
	const messages: AIMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: text }];
	recorder.bindInstruction(messages[1]);
	assert.ok(appendProjectMemory(memory, root, messages, [], options, recorder));
	await recorder.prepareGitContext(messages[0]);
	const observe = (provider: 'openai' | 'anthropic' = 'openai') =>
		new ModelRequestTrace(provider, recorder.observe('chat', { messages, tools: [], options }));
	const wire = JSON.stringify({ messages });
	const reload = () => {
		const stored = JSON.stringify(recorder.data);
		assert.doesNotMatch(stored, /PRIVATE|项目约定|Project Memory|59092dae-06c9|file:\/\//);
		const saved = readInputRecord(JSON.parse(stored), 'session', 'turn');
		assert.ok(saved);
		return saved;
	};
	const send = () => {
		const trace = observe();
		trace.submitted(wire);
		trace.response(200);
		return reload();
	};
	return { recorder, messages, observe, wire, reload, send };
}

suite('Project memory in submitted requests', () => {
	test('both transports bind only the sent entries, even without any tracked file inputs', async () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			const { observe, wire, messages, reload } = await prepare();
			const trace = observe(provider);
			trace.submitted(provider === 'openai' ? wire : JSON.stringify({
				system: [{ type: 'text', text: messages[0].content }], messages: messages.slice(1),
			}));
			assert.equal(submittedProjectMemory(reload()), undefined);
			trace.response(200);
			const saved = reload();
			const receipt = submittedProjectMemory(saved);
			assert.ok(receipt);
			assert.deepEqual(receipt, { v: 1, attempt: saved.question?.attempt, source: 1, version: receipt.version });
			assert.match(receipt.version, /^[a-f0-9]{64}$/);
			const [, included, omitted] = saved.sources;
			assert.equal(included.projectId, snapshot.projectId);
			assert.equal(included.storeId, snapshot.storeId);
			assert.equal(included.bytes, Buffer.byteLength(String(messages[0].content).slice(SYSTEM_PROMPT.length)));
			assert.equal(included.count! + omitted.count!, snapshot.entries.length);
			for (const [index, entry] of snapshot.entries.entries()) {
				assert.equal(wire.includes(entry.text), index < included.count!);
			}
			assert.deepEqual(reviewInputCoverage(saved, baseline, []).automatic, { included: 0, partial: 0, omitted: 1, unknown: 0 });
		}
	});

	test('versions bind the question, project, store, entry identities and ordered text but ignore an unsent edit', async () => {
		const digest = async (memory = snapshot, question = version) => {
			const receipt = submittedProjectMemory((await prepare(memory, question)).send());
			assert.ok(receipt);
			return receipt.version;
		};
		const original = await digest();
		const edited = structuredClone(snapshot);
		edited.revision = '4'.repeat(64);
		edited.entries.at(-1)!.text += '。';
		assert.equal(await digest(edited), original);
		assert.notEqual(await digest(snapshot, '5'.repeat(64)), original);
		assert.notEqual(await digest({ ...snapshot, projectId: '6'.repeat(64) }), original);
		assert.notEqual(await digest({ ...snapshot, storeId: '7'.repeat(64) }), original);
		edited.entries[0].id = '59092dae-06c9-4c08-9e30-999999999999';
		assert.notEqual(await digest(edited), original);
		edited.entries[0].id = snapshot.entries[0].id;
		edited.entries[0].text += '。';
		assert.notEqual(await digest(edited), original);
		const [first, second, ...rest] = snapshot.entries;
		assert.notEqual(await digest({ ...snapshot, entries: [second, first, ...rest] }), original);
	});

	test('an equal-size substitution, detached prompt or missing question cannot certify memory on this or a later call', async () => {
		for (const change of ['system', 'question', 'detached', 'missing']) {
			const { messages, observe, wire, reload, send } = await prepare(snapshot, change === 'missing' ? '' : version);
			if (change === 'detached') { messages[0] = { ...messages[0] }; }
			const payload = change === 'system' ? wire.replace('PRIVATE_RULE_甲', 'PRIVATE_RULE_乙')
				: change === 'question' ? wire.replace(text, 'PRIVATE_QUESTION_乙') : wire;
			assert.equal(Buffer.byteLength(payload), Buffer.byteLength(wire));
			const trace = observe();
			trace.submitted(payload);
			trace.response(200);
			assert.equal(reload().projectMemory, undefined, change);
			assert.equal(send().projectMemory, undefined, change);
		}
	});

	test('a compatibility retry cannot reuse an earlier system match', async () => {
		for (const same of [true, false]) {
			const { observe, wire, reload } = await prepare();
			const trace = observe();
			trace.submitted(wire);
			trace.response(422);
			assert.equal(submittedProjectMemory(reload()), undefined);
			trace.retry();
			trace.submitted(same ? wire : wire.replace('PRIVATE_RULE_甲', 'PRIVATE_RULE_乙'));
			trace.response(200);
			const saved = reload();
			assert.equal(saved.question?.attempt, 2);
			assert.equal(saved.projectMemory?.attempt, same ? 2 : undefined);
			assert.equal(reviewInputCoverage(saved, baseline, []).automatic.included, same ? 0 : 1);
		}
	});

	test('older records remain readable while detached, polluted and out-of-scope proofs are rejected', async () => {
		const saved = (await prepare()).send();
		const proof = saved.projectMemory;
		assert.ok(proof);
		const read = (record: unknown) => readInputRecord(record, 'session', 'turn');
		const legacy = structuredClone(saved);
		delete legacy.projectMemory;
		delete legacy.sources[1].bytes;
		delete legacy.sources[1].storeId;
		assert.ok(read(legacy));
		assert.equal(reviewInputCoverage(legacy, baseline, []).automatic.included, 1);
		for (const projectMemory of [null, { ...proof, text }, { ...proof, v: 2 }, { ...proof, source: 0 }, { ...proof, source: 2 },
			{ ...proof, attempt: 2 }, { ...proof, version: 'PRIVATE' }, Object.create(proof)]) {
			assert.equal(read({ ...saved, projectMemory }), undefined);
		}
		assert.equal(read({ ...saved, question: undefined }), undefined);
		for (const change of [{ projectId: undefined }, { storeId: undefined }, { storeId: 'PRIVATE' }, { text },
			{ count: 0 }, { count: 33 }, { bytes: 0 }, { bytes: saved.attempts[0].textBytes + 1 }]) {
			const sources: InputSource[] = saved.sources.map((item, i) => i === proof.source ? { ...item, ...change } : item);
			assert.equal(read({ ...saved, sources }), undefined);
		}
		saved.attempts[0].scope!.sources[proof.source] = 'summary';
		assert.equal(read(saved), undefined);
	});

	test('cancellation and eviction of the original attempt invalidate review', async () => {
		const cancelled = await prepare();
		cancelled.send();
		cancelled.recorder.cancel();
		assert.equal(submittedProjectMemory(cancelled.reload()), undefined);
		const { recorder, send, reload } = await prepare();
		send();
		for (let i = 0; i < 128; i++) {
			new ModelRequestTrace('openai', recorder.observe('chat')).failed(false);
		}
		const saved = reload();
		assert.equal(saved.limited, true);
		assert.equal(saved.projectMemory, undefined);
	});
});
