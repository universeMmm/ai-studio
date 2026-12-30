/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import type { SubAgentType } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { DelegationRun } from '../../../src/vs/platform/ai/common/delegation.js';
import { TaskManager } from '../../../src/vs/platform/ai/common/taskManager.js';
import { executeToolBatch, toolResult, type AgentToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';

const owner = { sessionId: 'chat', requestId: 'turn', cwd: '/project' };

function agent(name: string, type: SubAgentType = 'Explore', input: Record<string, unknown> = {}): AgentToolCall {
	return { id: name, name: 'Agent', input: { name, description: name, prompt: name, subagent_type: type, ...input } };
}

interface Options {
	readonly tasks?: TaskManager;
	readonly run?: DelegationRun;
	readonly failed?: readonly string[];
	readonly signal?: AbortSignal;
	readonly work?: (call: AgentToolCall) => Promise<void>;
}

// Use the real scheduler and task graph. Only the work between start and
// result is simulated, so writer and worktree calls never touch the disk.
function schedule(calls: AgentToolCall[], options: Options = {}) {
	const run = options.run ?? new DelegationRun(owner, options.tasks ?? new TaskManager(), () => { });
	const signal = options.signal ?? new AbortController().signal;
	const live = new Set<string>();
	const overlap: string[][] = [];
	const finished: string[] = [];
	const result = executeToolBatch(calls, async (call, blocked) => {
		if (blocked) {
			run.finish(call, 'denied', blocked);
			return toolResult(call.id, blocked, 'denied');
		}
		const record = run.identity(call.id);
		assert.ok(record);
		run.start(call.id, record.id, record.name, owner.cwd);
		live.add(call.id);
		overlap.push([...live]);
		try {
			await options.work?.(call);
			signal.throwIfAborted();
			const failure = options.failed?.includes(call.id);
			const text = (failure ? 'failed ' : 'done ') + call.id;
			run.result(call.id, {
				name: record.name, status: failure ? 'error' : 'completed', text, error: failure ? text : undefined, toolCalls: 1,
			});
			const outcome = failure ? 'error' : 'success';
			run.finish(call, outcome, text);
			return toolResult(call.id, text, outcome);
		} finally {
			live.delete(call.id);
			finished.push(call.id);
		}
	}, signal, undefined, run);
	return { run, overlap, finished, result };
}

suite('Parent delegation scheduling', () => {
	test('worktree receipts bind to the live foreground call, delegate and assigned directory exactly once', async () => {
		const run = new DelegationRun(owner, new TaskManager(), () => { });
		const call = agent('isolated', 'Explore', { isolation: 'worktree' });
		const receipt = { status: 'kept', path: '/independent', reason: 'changed' } as const;
		const original = 'unchanged output · /independent';
		await run.dispatch(call, async () => {
			const row = run.identity(call.id)!;
			assert.equal(row.cwd, undefined);
			run.start(call.id, row.id, row.name);
			assert.equal(row.cwd, undefined);
			run.start(call.id, row.id, row.name, receipt.path);
			run.worktree('wrong-call', row.id, receipt);
			run.worktree(call.id, 'wrong-agent', receipt);
			run.worktree(call.id, row.id, { ...receipt, path: '/other' });
			assert.equal(row.worktree, undefined);
			run.worktree(call.id, row.id, receipt, original);
			run.worktree(call.id, row.id, { status: 'removed', path: receipt.path });
			run.result(call.id, { name: row.name, status: 'completed', text: original + '\nchanged · /independent', toolCalls: 1 });
			run.finish(call, 'success', 'tool output');
			return toolResult(call.id, 'tool output', 'success');
		}, new AbortController().signal);
		const row = run.records[0];
		run.worktree(call.id, row.id, { status: 'unknown', path: receipt.path });
		assert.deepEqual(row.worktree, receipt);
		assert.equal(row.text, original);
		assert.equal(row.toolCalls, 1);
	});

	test('ordinary output, rejected isolation and detached background jobs cannot supply a worktree receipt', async () => {
		const run = new DelegationRun(owner, new TaskManager(), () => { });
		const fake = { status: 'kept', path: '/fake' } as const;
		const text = '检测到文件改动或新增文件，已保留工作树 · /fake';
		const calls = [
			agent('ordinary', 'Explore', { worktree: fake }),
			agent('declined', 'Explore', { isolation: 'worktree' }),
			agent('detached', 'Explore', { isolation: 'worktree', run_in_background: true }),
		];
		for (const call of calls) {
			await run.dispatch(call, async () => {
				const row = run.identity(call.id)!;
				if (call.id === 'detached') { run.detach(call.id, row.id); }
				if (call.id === 'ordinary') { run.start(call.id, row.id, row.name); }
				run.worktree(call.id, row.id, fake, 'forged');
				run.finish(call, 'denied', text);
				return toolResult(call.id, text, 'denied');
			}, new AbortController().signal);
		}
		assert.equal(run.records.length, 2);
		assert.equal(run.records[0].cwd, owner.cwd);
		assert.equal(run.records[1].cwd, undefined);
		assert.ok(run.records.every(record => !record.worktree && record.text === text));
	});

	test('at most four independent Explore and Plan calls overlap and results retain provider order', async () => {
		const calls = Array.from({ length: 6 }, (_, i) => agent(String(i), i % 2 ? 'Plan' : 'Explore'));
		const gates = calls.map(() => new DeferredPromise<void>());
		const { run, overlap, finished, result } = schedule(calls, { work: call => gates[Number(call.id)].p });
		assert.deepEqual(overlap, [['0'], ['0', '1'], ['0', '1', '2'], ['0', '1', '2', '3']]);
		for (const i of [3, 2, 1]) { await gates[i].complete(); }
		assert.deepEqual(finished, ['3', '2', '1']);
		assert.equal(overlap.length, 4);
		for (const i of [0, 4, 5]) { await gates[i].complete(); }
		assert.deepEqual((await result).map(block => block.tool_use_id), calls.map(call => call.id));
		assert.deepEqual(overlap.slice(4), [['4'], ['4', '5']]);
		assert.equal(new Set(run.records.map(record => record.id)).size, calls.length);
		assert.ok(run.records.every(row => row.status === 'completed' && row.sessionId === owner.sessionId && row.requestId === owner.requestId));
	});

	test('named prerequisites and task dependencies wait for earlier reads and release a dependent writer', async () => {
		const tasks = new TaskManager();
		const first = tasks.create('source', 'read the source');
		const next = tasks.create('plan', 'derive a plan', undefined, undefined, [first.id]);
		const last = tasks.create('write', 'apply the plan');
		tasks.update(next.id, { addBlocks: [last.id] });
		const calls = [
			agent('source', 'Explore', { taskId: first.id }), agent('other', 'Plan'),
			agent('plan', 'Plan', { taskId: next.id }), agent('summary', 'Explore', { dependsOn: ['plan'] }),
			agent('write', 'general-purpose', { taskId: last.id, dependsOn: ['other', 'summary'] }),
		];
		const { result, overlap, run } = schedule(calls, { tasks });
		assert.equal(first.status, 'in_progress');
		assert.equal(next.status, 'pending');
		assert.equal(last.status, 'pending');
		assert.ok((await result).every(block => !block.is_error));
		assert.deepEqual(overlap, [['source'], ['source', 'other'], ['plan'], ['summary'], ['write']]);
		assert.deepEqual(tasks.tasks.map(t => [t.owner, t.status]), [['source', 'completed'], ['plan', 'completed'], ['write', 'completed']]);
		assert.deepEqual(run.records.at(-1)?.dependsOn, ['other', 'summary']);
	});

	test('retrying an unnamed sibling retains its assigned task owner', async () => {
		const tasks = new TaskManager();
		const task = tasks.create('second', 'inspect second file');
		const { result, run } = schedule([
			agent('first', 'Explore', { name: undefined }),
			agent('second', 'Explore', { name: undefined, taskId: task.id }),
		], { tasks, failed: ['second'] });
		await result;
		assert.equal(task.owner, 'Explore-2');
		assert.equal(task.status, 'pending');
		const retry = run.retry(owner.sessionId, { sourceRequestId: owner.requestId, id: run.records[1].id });
		assert.ok(retry);
		assert.equal(retry.input.name, task.owner);
		await schedule([retry], { tasks }).result;
		assert.equal(task.owner, 'Explore-2');
		assert.equal(task.status, 'completed');
	});

	test('a failed read blocks only its dependants and retry reuses only that read', async () => {
		const tasks = new TaskManager();
		const first = tasks.create('research', 'read the code');
		const waiting = tasks.create('write', 'update the file', undefined, undefined, [first.id]);
		const calls = [
			agent('ok'), agent('bad', 'Plan', { taskId: first.id }), agent('another'),
			agent('named', 'Plan', { dependsOn: ['bad'] }), agent('write', 'general-purpose', { taskId: waiting.id }),
			agent('unrelated', 'Explore', { dependsOn: ['ok'] }),
		];
		const { result, run, finished } = schedule(calls, { tasks, failed: ['bad'] });
		assert.deepEqual((await result).map(block => block.is_error), [false, true, false, true, true, false]);
		assert.deepEqual(finished, ['ok', 'bad', 'another', 'unrelated']);
		assert.deepEqual(run.records.map(record => record.status), ['completed', 'error', 'completed', 'blocked', 'blocked', 'completed']);
		assert.deepEqual(run.records.slice(0, 3).map(record => record.text), ['done ok', 'failed bad', 'done another']);
		assert.equal(first.status, 'pending');
		assert.equal(waiting.status, 'pending');
		const target = { sourceRequestId: owner.requestId, id: run.records[1].id };
		assert.equal(run.retry('other', target), undefined);
		assert.equal(run.retry(owner.sessionId, { ...target, sourceRequestId: 'other' }), undefined);
		assert.equal(run.retry(owner.sessionId, { ...target, id: run.records[0].id }), undefined);
		const retry = run.retry(owner.sessionId, target);
		assert.ok(retry);
		assert.notEqual(retry.id, calls[1].id);
		assert.deepEqual(retry.input, calls[1].input);
		const repeated = new DelegationRun({ ...owner, requestId: 'retry', retryOf: target.id }, tasks, () => { }, run);
		const attempt = schedule([retry], { run: repeated });
		assert.equal((await attempt.result)[0].is_error, false);
		assert.deepEqual(attempt.finished, [retry.id]);
		assert.equal(repeated.records.at(-1)?.retryOf, target.id);
		assert.equal(repeated.retry(owner.sessionId, target), undefined);
		assert.equal(first.status, 'completed');
		assert.equal(waiting.status, 'pending');
	});

	test('a targeted retry includes only the notes appended to that inbox', async () => {
		const run = new DelegationRun(owner, new TaskManager(), () => { });
		const attempt = schedule([agent('a'), agent('b')], {
			run, failed: ['a', 'b'],
			work: async call => {
				const target = run.identity(call.id)!;
				run.delivered(target.id, 'note for ' + call.id);
			},
		});
		await attempt.result;
		const again = run.retry(owner.sessionId, { sourceRequestId: owner.requestId, id: run.records[0].id });
		assert.equal(again?.input.prompt, 'a\n\nnote for a');
		assert.equal(JSON.stringify(run.records).includes('note for'), false);
	});

	test('a delegation cannot take a task already owned by a different worker', async () => {
		const tasks = new TaskManager();
		const task = tasks.create('review', 'review changes');
		tasks.update(task.id, { owner: 'existing', status: 'in_progress' });
		const { result, run, finished } = schedule([agent('new', 'Explore', { taskId: task.id })], { tasks });
		await result;
		assert.deepEqual(finished, []);
		assert.equal(run.records[0].status, 'blocked');
		assert.equal(task.owner, 'existing');
		assert.equal(task.status, 'in_progress');
	});

	test('same-path writers, verification and worktree research are exclusive and never replayed', async () => {
		const write = { prompt: 'edit src/parser.ts' };
		const calls = [
			agent('before'), agent('writer1', 'general-purpose', write), agent('writer2', 'general-purpose', write),
			agent('check', 'verification'), agent('isolated', 'Plan', { isolation: 'worktree' }), agent('after'),
		];
		const { result, overlap, run } = schedule(calls, { failed: ['writer1', 'writer2', 'check', 'isolated'] });
		await result;
		assert.deepEqual(overlap, calls.map(call => [call.id]));
		assert.ok(run.records.every(record => !record.retryable));
	});

	test('a task cannot be reserved twice, launched after completion or used to bypass an unresolved command', async () => {
		const tasks = new TaskManager();
		const task = tasks.create('unique', 'one owner');
		const stopped = tasks.create('check', 'must retry the original command', undefined, undefined, undefined,
			{ commandNotRun: { message: 'unverified', fingerprint: 'command' } });
		const calls = [
			agent('first', 'Explore', { taskId: task.id }), agent('duplicate', 'Plan', { taskId: task.id }),
			agent('command', 'Explore', { taskId: stopped.id }), agent('missing', 'Explore', { taskId: 'missing' }),
			agent('done', 'general-purpose', { taskId: task.id }), agent('unknown', 'Plan', { dependsOn: ['unknown-name'] }),
		];
		const { result, finished, run } = schedule(calls, { tasks });
		await result;
		assert.deepEqual(finished, ['first']);
		assert.equal(task.owner, 'first');
		assert.equal(stopped.status, 'pending');
		assert.ok(run.records.slice(1).every(record => record.status === 'blocked'));
	});

	test('a parent message waits for its confirmed recipient and is counted only on that child', async () => {
		const run = new DelegationRun(owner, new TaskManager(), () => { });
		const approve = new DeferredPromise<void>();
		const delivered = new DeferredPromise<void>();
		const sequence: string[] = [];
		const calls = [
			agent('one'), agent('two', 'Plan'),
			{ id: 'message', name: 'SendMessage', input: { to: 'one', message: 'inspect the branch' } },
		];
		const result = executeToolBatch(calls, async call => {
			if (call.name === 'SendMessage') {
				sequence.push('message');
				run.delivered(run.records[0].id, 'inspect the branch');
				await delivered.complete();
			} else {
				const record = run.identity(call.id);
				assert.ok(record);
				if (call.id === 'one') {
					run.start(call.id, 'stale-id', record.name);
					assert.equal(record.status, 'pending');
					await approve.p;
				}
				run.start(call.id, record.id, record.name);
				sequence.push(call.id);
				await delivered.p;
				run.finish(call, 'success', 'done');
			}
			return toolResult(call.id, 'done', 'success');
		}, new AbortController().signal, undefined, run);
		await Promise.resolve();
		assert.deepEqual(sequence, ['two']);
		await approve.complete();
		assert.deepEqual((await result).map(block => block.tool_use_id), ['one', 'two', 'message']);
		assert.deepEqual(sequence, ['two', 'one', 'message']);
		assert.deepEqual(run.records.map(row => row.messages), [1, 0]);
	});

	test('cancelling both active readers returns the task to pending and never starts a queued write', async () => {
		const tasks = new TaskManager();
		const task = tasks.create('source', 'read the file');
		const stop = new AbortController();
		const gate = new DeferredPromise<void>();
		const { result, run, finished } = schedule([
			agent('read', 'Explore', { taskId: task.id }), agent('plan', 'Plan'), agent('write', 'general-purpose'),
		], { tasks, signal: stop.signal, work: () => gate.p });
		assert.equal(run.records.length, 2);
		stop.abort();
		await gate.complete();
		await assert.rejects(result, { name: 'AbortError' });
		assert.deepEqual(finished, ['read', 'plan']);
		assert.deepEqual(run.records.map(record => record.status), ['aborted', 'aborted']);
		assert.equal(run.identity('read'), undefined);
		assert.equal(run.identity('plan'), undefined);
		assert.equal(task.status, 'pending');
	});

	test('stopping at the next parent checkpoint leaves completed results intact and skips the writer', async () => {
		const run = new DelegationRun(owner, new TaskManager(), () => { });
		const stop = new AbortController();
		let groups = 0;
		const result = executeToolBatch([agent('read'), agent('plan', 'Plan'), agent('write', 'general-purpose')], async call => {
			const record = run.identity(call.id);
			assert.ok(record);
			run.start(call.id, record.id, record.name);
			run.finish(call, 'success', call.id);
			return toolResult(call.id, call.id, 'success');
		}, stop.signal, async () => {
			if (++groups === 2) { stop.abort(); }
		}, run);
		await assert.rejects(result, { name: 'AbortError' });
		assert.deepEqual(run.records.map(record => [record.name, record.status]), [['read', 'completed'], ['plan', 'completed']]);
	});
});
