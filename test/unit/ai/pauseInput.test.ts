/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';

const session = 'session';
const turn = 'turn';
const options = { maxTokens: 1000, maxContextTokens: 16000 };
const answer: AIMessage = { role: 'assistant', content: '先核对接口' };

async function setup(provider: 'openai' | 'anthropic') {
	const recorder = new InputRecorder(session, turn);
	const control = new AgentExecution(session, turn, () => { });
	const id = control.snapshot.id;
	const messages: AIMessage[] = [{ role: 'user', content: '测试' }, answer];
	recorder.source({ kind: 'instruction', treatment: 'included' }, messages[0]);
	const sent: number[][] = [];
	const listener = recorder.trackAttempts((attempt, revision) => {
		if (attempt.stage === 'submitted' && revision) { sent.push([attempt.sequence, revision]); }
	});
	let revision = 0;
	const update = async (text: string) => {
		assert.equal(control.pause(id), true);
		const parked = control.checkpoint(new AbortController().signal);
		assert.equal(control.resume(id, { text }), true);
		await parked;
		revision = control.appendSupplements(messages, revision, recorder);
	};
	await update('PRIVATE_先调研');
	const trace = (list = messages, purpose: 'chat' | 'summary' = 'chat') =>
		new ModelRequestTrace(provider, recorder.observe(purpose, { messages: list, tools: [], options, revision }));
	const body = (list = messages) => {
		const all = withSystemPrompt(list);
		return JSON.stringify(provider === 'openai' ? { messages: all } : {
			messages: all.slice(1), system: [{ type: 'text', text: all[0].content }],
		});
	};
	const read = () => {
		const raw = JSON.stringify(recorder.data);
		assert.doesNotMatch(raw, /PRIVATE_|先调研|先修改/);
		const record = readInputRecord(JSON.parse(raw), session, turn);
		assert.ok(record);
		return record;
	};
	return { body, trace, sent, read, messages, update, dispose: () => listener.dispose() };
}

suite('Pause updates in the main chat', () => {
	for (const provider of ['openai', 'anthropic'] as const) {
		test(provider + ' the journal must wait for the exact batch in a submitted chat attempt', async () => {
			const f = await setup(provider);
			try {
				await f.update('PRIVATE_只读');
				const summary = f.trace(undefined, 'summary');
				summary.submitted(f.body());
				summary.response(200);
				const request = f.trace();
				request.submitted(f.body().replace('先调研', '先修改'));
				request.response(400);
				assert.deepEqual(f.sent, []);
				request.retry();
				request.submitted(f.body());
				request.response(200);
				f.messages.push(answer);
				const later = f.trace();
				later.submitted(f.body());
				later.response(200);
				assert.deepEqual(f.sent, [[3, 2]]);
				const record = f.read();
				assert.equal(record.sources.filter(source => source.kind === 'supplement').length, 2);
				const expected = { first: 1, last: 2, state: 'included' };
				assert.deepEqual(record.attempts.map(item => item.pauseUpdate), [undefined, { ...expected, state: 'unverified' }, expected, undefined]);
				const [failed, passed] = record.attempts.slice(1, 3);
				assert.deepEqual(failed.scope?.sources.slice(1), ['unknown', 'unknown']);
				assert.deepEqual(passed.scope?.sources.slice(1), ['included', 'included']);
				for (const patch of [
					{ scope: {} }, { scope: failed.scope }, { pauseUpdate: { ...expected, first: 0 } }, { delegate: 1 },
					{ pauseUpdate: { ...expected, last: 3 } }, { pauseUpdate: { ...expected, text: 'PRIVATE_FAKE' } },
					{ pauseUpdate: { ...expected, state: 'unverified' } },
				]) {
					const attempts = record.attempts.map(item => item === passed ? { ...item, ...patch } : item);
					assert.equal(readInputRecord({ ...record, attempts }, session, turn), undefined);
				}
			} finally { f.dispose(); }
		});

		test(provider + ' neither a quoted supplement nor a following chat turn can backfill a lost submission', async () => {
			const f = await setup(provider);
			try {
				const copy = structuredClone(f.messages);
				const replaced = f.trace(copy);
				replaced.submitted(f.body(copy));
				replaced.response(200);
				const next = f.trace();
				next.submitted(f.body());
				next.response(200);
				assert.deepEqual(f.sent, []);
				await f.update('PRIVATE_再补充');
				f.trace().failed(true);
				assert.deepEqual(f.sent, []);
				assert.deepEqual(f.read().attempts.map(item => item.pauseUpdate), [{ first: 1, last: 1, state: 'unverified' }, undefined, undefined]);
			} finally { f.dispose(); }
		});
	}
});
