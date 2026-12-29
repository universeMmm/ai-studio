/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { DelegationRun } from '../../../src/vs/platform/ai/common/delegation.js';
import { teamCatalog, type ModelTeam } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { TaskManager } from '../../../src/vs/platform/ai/common/taskManager.js';
import { type AgentToolCall, executeToolBatch, toolResult } from '../../../src/vs/platform/ai/common/toolRuntime.js';

const owner = { sessionId: 'session', requestId: 'request' };
const first = '成员 1';
const second = '成员 2';

function fixture() {
	const catalog = teamCatalog(['one', 'two'].map(name => ({
		vendor: 'ai-studio', name, settings: { [name]: { apiType: 'openai', endpoint: 'https://member.invalid/v1', modelId: name } },
	})));
	const tasks = new TaskManager();
	const members = [first, second].map((role, i) => ({ role, model: catalog.models[i].id }));
	const bind = (roles = members) => catalog.bind(roles, new AbortController().signal, () => true, 'project', true);
	const team = bind();
	const run = new DelegationRun(owner, tasks, () => { }, undefined, team, true);
	return { tasks, team, run, rebind: (index: number) => bind([members[index]]) };
}

function job(name: string, member: string, extra?: Record<string, unknown>): AgentToolCall {
	return { id: name, name: 'Agent', input: { name, member, description: name, prompt: 'check ' + name, subagent_type: 'Explore', ...extra } };
}

function dispatch(run: DelegationRun, team: ModelTeam, calls: AgentToolCall[], options: {
	wait?: Promise<void>; denied?: string; failed?: string; retryable?: boolean;
} = {}) {
	const started: string[] = [];
	const result = executeToolBatch(calls, async (call, blocked) => {
		if (blocked || options.denied === call.id) {
			const reason = blocked ?? 'approval denied';
			run.finish(call, 'denied', reason, blocked);
			return toolResult(call.id, reason, 'denied');
		}
		const row = run.identity(call.id)!;
		const member = team.find(m => m.label.role === call.input.member);
		assert.ok(member);
		await options.wait;
		const handoff = run.assign(call.id, member);
		run.start(call.id, row.id, row.name);
		started.push(row.name);
		const failed = options.failed === call.id;
		const text = failed ? 'failed' : 'done ' + row.name + handoff;
		run.result(call.id, { name: row.name, status: failed ? 'error' : 'completed', toolCalls: 0, text,
			...(failed && { error: text, teamRetryable: options.retryable ? true : undefined }) });
		const outcome = failed ? 'error' : 'success';
		run.finish(call, outcome, text);
		return toolResult(call.id, text, outcome);
	}, new AbortController().signal, undefined, run);
	return { started, result };
}

suite('One assignment per named team member', () => {
	test('the first claim is synchronous across a parallel batch and survives successful completion', async () => {
		const { team, run } = fixture();
		const waiting = new DeferredPromise<void>();
		const batch = dispatch(run, team, [job('first', first), job('duplicate', first), job('other', second)], { wait: waiting.p });
		assert.deepEqual(run.records.map(row => row.status), ['pending', 'blocked', 'pending']);
		await waiting.complete();
		await batch.result;
		assert.deepEqual(batch.started, ['first', 'other']);
		await dispatch(run, team, [job('again', first)]).result;
		assert.deepEqual(run.records.map(row => row.status), ['completed', 'blocked', 'completed', 'blocked']);
		assert.equal(run.records[0].text, 'done first');
		for (const index of [1, 3]) {
			const row = run.records[index];
			assert.match(row.text ?? '', /重复派发/);
			assert.equal(row.member, undefined);
			assert.equal(row.toolCalls, undefined);
			assert.equal(row.retryable, false);
		}
	});

	test('a denial, a non-retryable failure and a missing dependency cannot be bypassed by renaming', async () => {
		for (const mode of ['denied', 'failed', 'blocked']) {
			const { team, run } = fixture();
			await dispatch(run, team, [job('original', first, mode === 'blocked' ? { dependsOn: ['missing'] } : {})],
				{ denied: mode === 'denied' ? 'original' : undefined, failed: mode === 'failed' ? 'original' : undefined }).result;
			const next = dispatch(run, team, [job('renamed', first)]);
			await next.result;
			assert.deepEqual(next.started, []);
			assert.deepEqual(run.records.map(row => row.status), [mode === 'failed' ? 'error' : mode, 'blocked']);
			assert.match(run.records[1].text ?? '', /重复派发/);
			assert.ok(run.records.every(row => !row.retryable));
		}
	});

	test('an empty task never starts a member or falls back to its description', async () => {
		for (const prompt of ['', ' \t\r\n', '\u200B', undefined, 3]) {
			const { team, run } = fixture();
			const batch = dispatch(run, team, [job('empty', first, { prompt }), job('replacement', first)]);
			await batch.result;
			assert.deepEqual(batch.started, []);
			assert.match(run.records[0].text ?? '', /不能为空/);
			assert.ok(run.records.every(row => row.status === 'blocked' && !row.retryable));
		}
	});

	test('a different live participant cannot consume a reservation for the first role', async () => {
		const { team, run } = fixture();
		await run.dispatch(job('check', first), async (call, blocked) => {
			assert.equal(blocked, undefined);
			assert.throws(() => run.assign(call.id, team[1]), /核对/);
			assert.equal(run.assign(call.id, team[0]), '');
			run.finish(call, 'denied', 'declined');
			return toolResult(call.id, 'declined', 'denied');
		}, new AbortController().signal);
		assert.equal(run.records[0].member?.role, first);
	});

	test('only the original failed job and its real dependant can be resumed by the user', async () => {
		const { team, run, tasks, rebind } = fixture();
		const dependsOn = ['original'];
		await dispatch(run, team, [job('original', first)], { failed: 'original', retryable: true }).result;
		await dispatch(run, team, [job('waiting', second, { dependsOn }), job('copy-a', first, { dependsOn }), job('copy-b', second, { dependsOn })]).result;
		assert.deepEqual(run.records.map(row => row.retryable), [true, false, false, false]);
		assert.deepEqual(run.records.map(row => row.blockedByRole), [undefined, first, undefined, undefined]);
		const target = (index: number) => ({ id: run.records[index].id, sourceRequestId: owner.requestId });
		assert.equal(run.retry(owner.sessionId, target(0), rebind(1)), undefined);
		const fresh = rebind(0);
		const retry = run.retry(owner.sessionId, target(0), fresh);
		assert.ok(retry);
		assert.equal(retry.input.prompt, 'check original');
		const resumed = new DelegationRun({ ...owner, requestId: 'retry', retryOf: target(0).id }, tasks, () => { }, run, fresh, true);
		await dispatch(resumed, fresh, [retry]).result;
		assert.deepEqual(resumed.records.map(row => row.retryable), [false, true, false, false, false]);
		for (const index of [0, 2, 3]) { assert.equal(resumed.retryContext(owner.sessionId, target(index)), undefined); }
		const other = rebind(1);
		const continuation = resumed.retry(owner.sessionId, target(1), other);
		assert.ok(continuation);
		assert.equal(continuation.input.name, 'waiting');
		const final = new DelegationRun({ ...owner, requestId: 'continue', retryOf: target(1).id }, tasks, () => { }, resumed, other, true);
		await dispatch(final, other, [continuation]).result;
		assert.match(final.records.at(-1)?.text ?? '', /done original/);
		assert.ok(final.records.every(row => !row.retryable));
	});

	test('the default scheduler continues to accept multiple tasks for one preset role', async () => {
		const { tasks, team } = fixture();
		const run = new DelegationRun(owner, tasks, () => { }, undefined, team);
		const batch = dispatch(run, team, [job('first', first), job('follow-up', first)]);
		await batch.result;
		assert.deepEqual(batch.started, ['first', 'follow-up']);
		assert.ok(run.records.every(row => row.status === 'completed'));
	});
});
