/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { useFakeTimers } from 'sinon';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { generateUuid } from '../../../src/vs/base/common/uuid.js';
import type { SubAgentResult } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { BackgroundTaskRegistry, type BackgroundRoute, type BackgroundSeed, type BackgroundWorker } from '../../../src/vs/platform/ai/common/backgroundTaskRegistry.js';
import type { BackgroundDecision, BackgroundOwner } from '../../../src/vs/platform/ai/common/backgroundTasks.js';

const route: BackgroundRoute = {
	workspace: 'temporary', connection: 'connection-1', restricted: true, root: 'file:///project', isolated: false, disabled: ['web_fetch'],
};
const confirm: BackgroundDecision = {
	kind: 'question', question: {
		question: 'Confirm the selected file?', options: [], toolConfirmation: { name: 'read_file', detail: 'only-in-the-approval' },
	},
};
const command = {
	kind: 'command', command: 'echo private-command', cwd: '/project', scope: { kind: 'command', sandbox: 'required' },
} as const satisfies BackgroundDecision;
const result: SubAgentResult = { status: 'completed', name: 'source', text: 'confirmed result', toolCalls: 1 };

function seed(sessionId = 'session-a'): BackgroundSeed {
	return {
		id: generateUuid(), sessionId, requestId: 'same-turn', name: 'source', description: 'read source',
		type: 'Explore', model: 'local', provider: 'openai', prompt: 'original input',
	};
}

suite('Background task lifecycle', () => {
	let disposables: DisposableStore;
	let registry: BackgroundTaskRegistry;
	let snapshots: string[];

	function open(saved?: unknown): BackgroundTaskRegistry {
		return disposables.add(new BackgroundTaskRegistry(saved, state => snapshots.push(JSON.stringify(state))));
	}

	function restart(): void {
		registry.dispose();
		registry = open(JSON.parse(snapshots.at(-1)!));
	}

	async function launch(sessionId?: string) {
		const start = Promise.withResolvers<BackgroundWorker>();
		const finish = Promise.withResolvers<SubAgentResult>();
		const owner = registry.start(seed(sessionId), route, worker => {
			start.resolve(worker);
			return finish.promise;
		});
		const worker = await start.promise;
		return { worker, owner, resolve: finish.resolve, reject: finish.reject };
	}

	function wait(owner: BackgroundOwner) {
		return registry.wait(owner, 5000, new AbortController().signal);
	}

	function read(owner: BackgroundOwner) {
		const task = registry.find(owner)?.task;
		assert.ok(task);
		return task;
	}

	setup(() => {
		disposables = new DisposableStore();
		snapshots = [];
		registry = open();
	});
	teardown(() => disposables.dispose());

	test('a storage failure prevents new execution without stranding approvals or waiters of an existing worker', async () => {
		let fail = true;
		let errors = 0;
		registry = disposables.add(new BackgroundTaskRegistry(undefined, () => {
			if (fail) { throw new Error('storage unavailable'); }
		}, () => errors++));
		const rejected = seed();
		let started = false;
		assert.throws(() => registry.start(rejected, route, async () => { started = true; return result; }), /尚未启动/);
		assert.equal(registry.running, 0);
		assert.equal(registry.find(rejected), undefined);
		fail = false;
		const live = await launch();
		const pending = live.worker.approve(confirm);
		const completion = wait(live.owner);
		fail = true;
		assert.ok(registry.stop(live.owner));
		assert.equal(await pending, '');
		live.resolve(result);
		assert.equal((await completion)?.status, 'cancelled');
		assert.equal(started, false);
		assert.equal(errors, 3);
		assert.equal(registry.running, 0);
	});

	test('publishes and saves an ID before invoking the worker and allows an immediate stop', async () => {
		let calls = 0;
		const run = async () => { calls++; return result; };
		const task = registry.start(seed(), route, run);
		assert.equal(calls, 0);
		assert.equal(registry.running, 1);
		assert.equal(task.status, 'running');
		assert.deepEqual(read(task), task);
		assert.equal(JSON.parse(snapshots[0]).entries[0].task.id, task.id);
		assert.throws(() => registry.start({ ...seed(), id: task.id }, route, run));
		assert.equal(registry.stop(task), true);
		assert.equal(registry.stop(task), false);
		assert.equal((await wait(task))?.status, 'cancelled');
		assert.equal(calls, 0);
		assert.equal(registry.running, 0);
	});

	test('closing and reopening a view keeps its worker, whereas a cold host interrupts all live statuses without replay', async () => {
		const running = await launch();
		const waiting = await launch();
		const stopping = await launch('session-b');
		running.worker.started('/project');
		stopping.worker.committed('saved-change');
		const approval = waiting.worker.approve(command);
		const pendingId = read(waiting.owner).approvals[0].id;
		assert.equal(registry.stop(stopping.owner), true);
		assert.deepEqual(registry.list('session-a').map(t => t.status), ['running', 'waiting']);
		assert.equal(read(stopping.owner).status, 'stopping');
		const view = registry.onDidChange(() => { });
		view.dispose();
		assert.equal(read(waiting.owner).approvals[0].id, pendingId);
		assert.equal(registry.running, 3);
		assert.ok(snapshots.every(snapshot => !snapshot.includes(pendingId) && !snapshot.includes(command.command)));
		restart();
		assert.equal(await approval, '');
		assert.ok(running.worker.signal.aborted && waiting.worker.signal.aborted);
		assert.equal(registry.running, 0);
		for (const { owner, resolve } of [running, waiting, stopping]) {
			const interrupted = read(owner);
			assert.equal(interrupted.status, 'interrupted');
			assert.deepEqual(interrupted.approvals, []);
			assert.ok(interrupted.finishedAt && interrupted.text);
			assert.equal(interrupted.prompt, owner.prompt);
			assert.deepEqual(registry.find(owner)?.route, route);
			resolve(result);
		}
		assert.equal(read(stopping.owner).edits, 1);
		assert.equal(read(running.owner).cwd, '/project');
		assert.equal(registry.answer(waiting.owner, pendingId, 'allow-once'), false);
		assert.equal(registry.collect(waiting.owner), false);
		await new Promise(resolve => setImmediate(resolve));
		const saved = snapshots.at(-1);
		const count = snapshots.length;
		restart();
		assert.equal(snapshots.length, count, 'a second restart must not rewrite existing terminal states');
		assert.equal(snapshots.at(-1), saved);
		assert.equal(read(waiting.owner).status, 'interrupted');
	});

	test('a completion can be collected only once, including after restarts', async () => {
		const { owner, worker, resolve } = await launch();
		assert.equal(registry.collect(owner), false);
		resolve(result);
		const done = await wait(owner);
		assert.equal(done?.status, 'completed');
		assert.equal(done?.text, result.text);
		assert.equal(registry.running, 0);
		assert.ok(worker.signal.aborted);
		restart();
		assert.deepEqual(read(owner), done);
		assert.equal(registry.collect({ ...owner, requestId: 'sibling' }), false);
		assert.equal(registry.collect(owner), true);
		assert.equal(registry.collect(owner), false);
		restart();
		assert.deepEqual(read(owner), { ...done, collected: true });
		assert.equal(registry.collect(owner), false);
		assert.equal(registry.stop(owner), false);
	});

	test('failed and cancelled children retain their real terminal states, independently of successful siblings', async () => {
		const failed = await launch();
		const stopped = await launch();
		const crashed = await launch();
		failed.resolve({ ...result, status: 'error', error: 'read failed' });
		stopped.resolve({ ...result, status: 'aborted' });
		crashed.reject(new Error('unhandled-worker-detail'));
		const owners = [failed.owner, stopped.owner, crashed.owner];
		const saved = await Promise.all(owners.map(wait));
		assert.deepEqual(saved.map(t => t?.status), ['failed', 'cancelled', 'failed']);
		assert.equal(saved[0]?.text, 'read failed');
		assert.ok(!snapshots.at(-1)?.includes('unhandled-worker-detail'));
		assert.equal(registry.running, 0);
		restart();
		assert.deepEqual(owners.map(read), saved);
		assert.ok(owners.every(owner => !registry.collect(owner)));
	});

	test('two sessions with the same task name and request ID never share pending approvals', async () => {
		const a = await launch('one');
		const b = await launch('two');
		const first = a.worker.approve(confirm);
		const second = b.worker.approve(confirm);
		const idA = read(a.owner).approvals[0].id;
		const idB = read(b.owner).approvals[0].id;
		assert.notEqual(idA, idB);
		assert.equal(registry.answer(b.owner, idA, 'allow-once'), false);
		for (const owner of [{ ...a.owner, sessionId: 'two' }, { ...a.owner, requestId: 'other' }]) {
			assert.equal(registry.answer(owner, idA, 'allow-once'), false);
			assert.equal(registry.stop(owner), false);
			assert.equal(await wait(owner), undefined);
		}
		assert.equal(registry.answer(a.owner, idA, 'allow-always'), false);
		assert.equal(registry.answer(a.owner, idA, 'allow-once'), true);
		assert.equal(registry.answer(a.owner, idA, 'allow-once'), false);
		assert.equal(await first, 'allow-once');
		assert.equal(read(a.owner).status, 'running');
		assert.equal(read(b.owner).status, 'waiting');
		assert.equal(registry.stop(b.owner), true);
		assert.equal(await second, '');
		assert.equal(registry.answer(b.owner, idB, 'allow-once'), false);
		a.resolve(result);
		b.resolve(result);
		assert.equal((await wait(a.owner))?.status, 'completed');
		assert.equal((await wait(b.owner))?.status, 'cancelled');
		assert.ok(snapshots.every(snapshot => !snapshot.includes('only-in-the-approval') && !snapshot.includes(idA) && !snapshot.includes(idB)));
	});

	test('revoking one pending decision leaves the other live and rejects both stale and invented choices', async () => {
		const { worker, owner, resolve } = await launch();
		const control = new AbortController();
		const first = worker.approve(confirm, control.signal);
		const choose = worker.approve({
			kind: 'question', question: { question: 'Pick one', workspaceTarget: true, options: [{ label: 'Project', description: '/project' }] },
		});
		const [old, current] = read(owner).approvals;
		control.abort();
		assert.equal(await first, '');
		assert.equal(getEventListeners(control.signal, 'abort').length, 0);
		assert.equal(read(owner).status, 'waiting');
		assert.deepEqual(read(owner).approvals.map(a => a.id), [current.id]);
		assert.equal(registry.answer(owner, old.id, 'allow-once'), false);
		assert.equal(registry.answer(owner, current.id, '/other'), false);
		assert.equal(registry.answer(owner, current.id, '/project'), true);
		assert.equal(await choose, '/project');
		assert.equal(read(owner).status, 'running');
		assert.equal(await worker.approve(command, control.signal), '');
		resolve(result);
		await wait(owner);
		assert.equal(getEventListeners(worker.signal, 'abort').length, 0);
	});

	test('a review belongs to one live owner, cannot be auto-approved and expires on a session switch', async () => {
		const { worker, owner, resolve } = await launch();
		const dialog = Promise.withResolvers<boolean>();
		let shown = 0;
		let active = true;
		const answer = worker.approve({ kind: 'review', path: '/project/change.ts' }, undefined, () => {
			shown++;
			return dialog.promise;
		});
		const { id } = read(owner).approvals[0];
		assert.equal(registry.answer(owner, id, 'allow-once'), false);
		assert.equal(await registry.review(owner, id, () => false), false);
		const reviewing = registry.review(owner, id, () => active);
		assert.equal(await registry.review(owner, id, () => true), false);
		assert.equal(shown, 1);
		active = false;
		dialog.resolve(true);
		await reviewing;
		assert.equal(await answer, '');
		assert.deepEqual(read(owner).approvals, []);
		assert.equal(await registry.review(owner, id, () => true), false);
		resolve(result);
		await wait(owner);
	});

	test('a worker waiting on a late approval cannot complete after Stop', async () => {
		const { worker, owner, resolve } = await launch();
		const dialog = Promise.withResolvers<boolean>();
		const answer = worker.approve({ kind: 'review', path: '/project/change.ts' }, undefined, () => dialog.promise);
		const { id } = read(owner).approvals[0];
		const reviewing = registry.review(owner, id, () => true);
		assert.ok(registry.stop(owner));
		assert.equal(await answer, '');
		resolve(result);
		const ended = await wait(owner);
		dialog.resolve(true);
		await reviewing;
		assert.equal(ended?.status, 'cancelled');
		assert.equal(read(owner), ended);
	});

	test('a write committed during cancellation stays visible and repeated callbacks never double count it', async () => {
		const { worker, owner, resolve } = await launch();
		const terminal: string[] = [];
		disposables.add(registry.onDidChange(() => {
			const task = read(owner);
			if (task.finishedAt) { terminal.push(task.status); }
		}));
		worker.progress(4);
		worker.progress(2);
		worker.committed('before');
		const first = wait(owner);
		assert.ok(registry.stop(owner));
		assert.ok(worker.signal.aborted);
		assert.equal(read(owner).status, 'stopping');
		assert.equal(registry.running, 1, 'the worker has not yet returned from cleanup');
		worker.committed('during');
		worker.committed('during');
		worker.committed('before');
		worker.progress(5);
		const second = wait(owner);
		resolve(result);
		const [a, b] = await Promise.all([first, second]);
		assert.ok(a && a === b);
		assert.equal(a.status, 'cancelled');
		assert.equal(a.edits, 2);
		assert.equal(a.toolCalls, 5);
		assert.ok(a.text && a.text.includes('2') && !a.text.includes(result.text));
		assert.equal(registry.running, 0);
		const count = snapshots.length;
		worker.committed('late');
		worker.progress(99);
		worker.started('/late');
		assert.equal(await worker.approve(command), '');
		assert.equal(registry.stop(owner), false);
		assert.equal(read(owner), a);
		assert.deepEqual(terminal, ['cancelled']);
		assert.equal(snapshots.length, count);
		restart();
		assert.deepEqual(read(owner), a);
	});

	test('timeouts and aborted waiters release only their own listeners and timers', async () => {
		const { worker, owner, resolve } = await launch();
		const caller = new AbortController();
		const abort = new AbortController();
		const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			assert.equal((await registry.wait(owner, 0, caller.signal))?.status, 'running');
			const expired = registry.wait(owner, 100, caller.signal);
			const aborted = registry.wait(owner, 10000, abort.signal);
			const waiting = registry.wait(owner, 5000, caller.signal);
			abort.abort();
			await assert.rejects(aborted, { name: 'AbortError' });
			assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
			await clock.tickAsync(100);
			assert.equal((await expired)?.status, 'running');
			assert.equal(getEventListeners(caller.signal, 'abort').length, 1);
			assert.equal(worker.signal.aborted, false);
			assert.equal(registry.running, 1);
			resolve(result);
			assert.equal((await waiting)?.status, 'completed');
			assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
			assert.equal(clock.countTimers(), 0);
		} finally {
			clock.restore();
		}
	});

	test('forgetting a session cancels its approvals and removes live and settled rows without touching siblings', async () => {
		const done = await launch('removed');
		done.resolve(result);
		await wait(done.owner);
		const a = await launch('removed');
		const b = await launch('retained');
		const pending = a.worker.approve(confirm);
		const answer = b.worker.approve(confirm);
		const oldId = read(a.owner).approvals[0].id;
		const watched = wait(a.owner);
		registry.forgetSession('removed');
		assert.equal(await pending, '');
		assert.equal(await watched, undefined);
		assert.ok(a.worker.signal.aborted && !b.worker.signal.aborted);
		assert.equal(registry.answer(a.owner, oldId, 'allow-once'), false);
		assert.equal(registry.running, 1);
		assert.deepEqual(registry.list('removed'), []);
		assert.equal(registry.answer(b.owner, read(b.owner).approvals[0].id, 'allow-once'), true);
		assert.equal(await answer, 'allow-once');
		a.resolve(result);
		b.resolve(result);
		await wait(b.owner);
		assert.ok(!snapshots.at(-1)?.includes(a.owner.id));
		assert.ok(!snapshots.at(-1)?.includes(done.owner.id));
		restart();
		assert.deepEqual(registry.list('removed'), []);
		assert.equal(read(b.owner).status, 'completed');
	});

	test('a restored snapshot cannot reattach approvals or create a second task with a duplicate ID', async () => {
		const { owner, resolve } = await launch();
		resolve(result);
		const done = await wait(owner);
		const stale = { ...command, id: generateUuid() };
		const entry = { task: { ...done, approvals: [stale] }, route };
		const invalid = { ...entry, task: { ...entry.task, id: generateUuid(), edits: -1 } };
		const duplicate = { ...entry, task: { ...entry.task, sessionId: 'duplicate', text: 'unrelated' } };
		registry = open({ version: 1, entries: [null, invalid, entry, duplicate] });
		assert.deepEqual(registry.list(owner.sessionId), [done]);
		assert.equal(registry.answer(owner, stale.id, 'allow-once'), false);
		assert.deepEqual(registry.list('duplicate'), []);
		assert.equal(registry.running, 0);
		assert.deepEqual(open({ version: 2, entries: [entry] }).list(owner.sessionId), []);
	});
});
