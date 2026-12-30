/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URI } from '../../../src/vs/base/common/uri.js';
import { parseWorkflow, workflowFingerprint } from '../../../src/vs/platform/ai/common/workflow.js';
import { newWorkflowCheckpoint, restoreWorkflowCheckpoint, runWorkflow, type WorkflowCheckpoint } from '../../../src/vs/platform/ai/common/workflowRun.js';
import { localDay, scheduleTimes, validFrequency, type ScheduleRequest, type ScheduleResponse, type ScheduleSource } from '../../../src/vs/platform/ai/common/workflowSchedule.js';
import { WorkflowScheduleStore } from '../../../src/vs/platform/ai/node/workflowScheduleStore.js';

const start = Date.UTC(2026, 11, 29, 12);
const minute = 60000;
const interval = { kind: 'interval', minutes: 5 } as const;
const daily = { kind: 'daily', hour: 9, minute: 15 } as const;
const definition = parseWorkflow(JSON.stringify({ name: '校对', version: 1, steps: [
	{ id: 'read', type: 'read', path: 'input.txt' },
	{ id: 'create', type: 'write', path: 'output.txt', content: 'PRIVATE_TOOL_ARGUMENT', needs: ['read'] },
] }));
const config: ScheduleSource = { name: definition.name, path: '.ai-studio/workflows/example.json', fingerprint: workflowFingerprint(JSON.stringify(definition)), frequency: interval };
type Result = Extract<ScheduleResponse, { ok: true }>;
const succeed = (result: ScheduleResponse): Result => { assert.ok(result.ok, JSON.stringify(result)); return result; };

suite('Recurring local workflow times', () => {
	test('fixed intervals coalesce online overlaps and downtime without iterating past triggers', () => {
		const plan = { cursor: start, frequency: interval };
		assert.deepEqual(scheduleTimes(plan, start - 20 * minute), { next: start + 5 * minute, due: undefined });
		assert.deepEqual(scheduleTimes(plan, start + 5 * minute), { next: start + 10 * minute, due: start + 5 * minute });
		assert.deepEqual(scheduleTimes(plan, start + 19 * minute), { next: start + 20 * minute, due: start + 15 * minute });
		assert.equal(scheduleTimes(plan, start + 1e7 * minute).due, start + 1e7 * minute);
	});

	test('a calendar day follows the device zone but a delivered local date is not replayed after travel', () => {
		const old = process.env.TZ;
		try {
			process.env.TZ = 'Asia/Shanghai';
			const cursor = Date.UTC(2026, 11, 28, 10);
			const now = Date.UTC(2026, 11, 29, 3);
			const first = scheduleTimes({ frequency: daily, cursor }, now);
			assert.equal(first.due, Date.UTC(2026, 11, 29, 1, 15));
			const day = localDay(first.due);
			assert.equal(day, 20261229);
			process.env.TZ = 'America/New_York';
			const second = scheduleTimes({ frequency: daily, cursor: first.due, day }, Date.UTC(2026, 11, 29, 16));
			assert.equal(second.due, undefined);
			assert.equal(second.next, Date.UTC(2026, 11, 30, 14, 15));
			assert.equal(scheduleTimes({ frequency: daily, cursor: first.due, day }, Date.UTC(2027, 0, 3, 13)).due, Date.UTC(2027, 0, 2, 14, 15));
		} finally { if (old === undefined) { delete process.env.TZ; } else { process.env.TZ = old; } }
	});

	test('a daylight saving gap shifts forward and the repeated hour only occurs once', () => {
		const old = process.env.TZ;
		try {
			process.env.TZ = 'America/New_York';
			const spring = { cursor: Date.UTC(2026, 2, 8, 6), frequency: { ...daily, hour: 2 } };
			assert.equal(scheduleTimes(spring, spring.cursor).next, Date.UTC(2026, 2, 8, 7, 15));
			const fall = { cursor: Date.UTC(2026, 10, 1, 4), frequency: { ...daily, hour: 1 } };
			const first = scheduleTimes(fall, Date.UTC(2026, 10, 1, 6, 30));
			assert.equal(first.due, Date.UTC(2026, 10, 1, 5, 15));
			assert.equal(scheduleTimes({ ...fall, cursor: first.due, day: localDay(first.due) }, Date.UTC(2026, 10, 1, 6, 30)).due, undefined);
			assert.equal(first.next, Date.UTC(2026, 10, 2, 6, 15));
		} finally { if (old === undefined) { delete process.env.TZ; } else { process.env.TZ = old; } }
	});

	test('invalid periods and wall-clock fields cannot create timers', () => {
		for (const minutes of [-1, 0, 1.5, 1441, NaN]) { assert.equal(validFrequency({ ...interval, minutes }), false); }
		for (const hour of [-1, 24, 29]) { assert.equal(validFrequency({ ...daily, hour }), false); }
		assert.equal(validFrequency({ ...daily, minute: 60 }), false);
	});
});

suite('Main process scheduled workflow deliveries on temporary storage', () => {
	let root: string, base: string, directory: string, now: number, current: boolean;
	let first: EventEmitter, second: EventEmitter, store: WorkflowScheduleStore;
	const open = () => new WorkflowScheduleStore(directory, () => now);
	const request = (operation: ScheduleRequest, sender = first, profile = 'first', workspace = 'one', path = root) =>
		store.request({ sender, workspace, roots: [URI.file(path)], isCurrent: () => current }, URI.file(path).toString(), profile, operation);
	const create = async () => succeed(await request({ kind: 'create', source: config })).schedules.at(-1)!;
	const claim = async (id: string, sender = first) => {
		const plan = succeed(await request({ kind: 'claim', id }, sender)).claimed;
		assert.ok(plan?.active);
		return plan.active;
	};

	setup(async () => {
		base = await realpath(await mkdtemp(join(tmpdir(), 'studio-schedules-')));
		root = join(base, 'local'); directory = join(base, 'state');
		await mkdir(root);
		now = start; current = true;
		first = new EventEmitter(); second = new EventEmitter(); store = open();
	});
	teardown(async () => {
		first.emit('destroyed'); second.emit('destroyed');
		await rm(base, { recursive: true, force: true });
	});

	test('two windows, including a multi-root workspace, share a single durable ID for the latest missed occurrence', async () => {
		const { id } = await create();
		now += 17 * minute;
		const replies = await Promise.all([request({ kind: 'claim', id }), request({ kind: 'claim', id }, second, 'first', 'multi')]);
		assert.equal(replies.filter(r => r.ok).length, 1);
		assert.deepEqual(replies.find(r => !r.ok), { ok: false, reason: 'busy' });
		const active = succeed(replies.find(r => r.ok)!).claimed!.active!;
		assert.equal(active.due, start + 15 * minute);
		const owner = replies[0].ok ? first : second;
		const other = owner === first ? second : first;
		assert.deepEqual(await request({ kind: 'release', id, runId: active.runId }, other), { ok: false, reason: 'scope' });
		assert.deepEqual(await request({ kind: 'resume', id, runId: active.runId }, other), { ok: false, reason: 'busy' });
		owner.emit('destroyed');
		assert.equal(succeed(await request({ kind: 'list' }, other)).schedules[0].occupied, false);
		store = open();
		assert.deepEqual(await request({ kind: 'claim', id }, other), { ok: false, reason: 'busy' });
		const recovered = succeed(await request({ kind: 'resume', id, runId: active.runId }, other)).claimed!.active!;
		assert.deepEqual(recovered, active);
		assert.deepEqual(await request({ kind: 'remove', id }, other), { ok: false, reason: 'busy' });
	});

	test('while running only the latest overlap survives, including a cancelled run and a second restart', async () => {
		const { id } = await create();
		now += 5 * minute;
		const active = await claim(id);
		const checkpoint: WorkflowCheckpoint = { ...newWorkflowCheckpoint(definition, config.fingerprint), runId: active.runId };
		const controller = new AbortController();
		const save = async (state: WorkflowCheckpoint) => { succeed(await request({ kind: 'save', id, checkpoint: state })); };
		await runWorkflow(definition, checkpoint, {
			save, reconcile: async () => undefined,
			async execute() {
				now += 16 * minute;
				assert.deepEqual(await request({ kind: 'claim', id }, second), { ok: false, reason: 'busy' });
				assert.equal(succeed(await request({ kind: 'list' })).schedules[0].due, start + 20 * minute);
				controller.abort();
				return { outcome: 'cancelled' };
			},
		}, controller.signal);
		assert.equal(checkpoint.status, 'cancelled');
		succeed(await request({ kind: 'release', id, runId: active.runId, outcome: 'cancelled' }));
		store = open();
		const latest = await claim(id, second);
		assert.equal(latest.due, start + 20 * minute);
		assert.notEqual(latest.runId, active.runId);
		const result = succeed(await request({ kind: 'list' })).schedules[0];
		assert.equal(result.last?.outcome, 'cancelled');
		assert.equal(result.last?.runId, active.runId);
		assert.equal(result.due, undefined);
		assert.equal(result.next, start + 25 * minute);
	});

	test('waiting for approval survives reload, never serializes a body and resumes the original tool exactly once', async () => {
		const { id } = await create();
		now += 5 * minute;
		const { runId } = await claim(id);
		const state = { ...newWorkflowCheckpoint(definition, config.fingerprint), runId };
		const steps: string[] = [];
		await runWorkflow(definition, state, {
			save: async checkpoint => { succeed(await request({ kind: 'save', id, checkpoint })); },
			reconcile: async () => undefined,
			async execute(step) {
				if (step.type !== 'read') { return { outcome: 'waiting' }; }
				steps.push(step.id); return { outcome: 'success', digest: 'a'.repeat(64) };
			},
		}, new AbortController().signal);
		assert.equal(state.status, 'paused');
		assert.equal(state.steps[1].attempts, 0);
		succeed(await request({ kind: 'release', id, runId }));
		const files = await readdir(directory);
		assert.equal(files.length, 1);
		const raw = await readFile(join(directory, files[0]), 'utf8');
		assert.doesNotMatch(raw, /PRIVATE_TOOL_ARGUMENT|input\.txt|output\.txt|file:\/\/|workspace/);
		store = open();
		const previous = succeed(await request({ kind: 'resume', id, runId }, second)).claimed!.active!;
		const checkpoint = restoreWorkflowCheckpoint(previous.checkpoint, definition, config.fingerprint);
		assert.ok(checkpoint && checkpoint.runId === runId);
		await runWorkflow(definition, checkpoint, {
			save: async checkpoint => { succeed(await request({ kind: 'save', id, checkpoint }, second)); },
			reconcile: async () => undefined,
			async execute(step, _input, _signal, intent) {
				assert.equal(step.type, 'write');
				await intent('b'.repeat(64)); steps.push(step.id);
				return { outcome: 'success', digest: 'b'.repeat(64) };
			},
		}, new AbortController().signal);
		assert.deepEqual(steps, ['read', 'create']);
		assert.equal(checkpoint.status, 'completed');
		const done = succeed(await request({ kind: 'release', id, runId, outcome: 'completed' }, second)).schedules[0];
		assert.equal(done.last?.outcome, 'completed');
		assert.equal(done.active, undefined);
		assert.deepEqual(await request({ kind: 'resume', id, runId }), { ok: false, reason: 'changed' });
		assert.deepEqual(await request({ kind: 'claim', id }), { ok: false, reason: 'changed' });
	});

	test('pausing discards missed triggers, re-enabling starts a new interval, deleting leaves the project untouched', async () => {
		const { id } = await create();
		now += 3 * minute;
		succeed(await request({ kind: 'enable', enabled: false, id }));
		now += 90 * minute;
		assert.deepEqual(await request({ kind: 'claim', id }), { ok: false, reason: 'busy' });
		const result = succeed(await request({ kind: 'enable', enabled: true, id })).schedules[0];
		assert.equal(result.next, now + 5 * minute);
		assert.equal(result.due, undefined);
		succeed(await request({ kind: 'remove', id }));
		store = open();
		assert.deepEqual(succeed(await request({ kind: 'list' })).schedules, []);
		assert.deepEqual(await readdir(root), []);
	});

	test('a changed definition pauses subsequent triggers and abandoned receipts are never silently retried', async () => {
		const { id } = await create();
		now += 5 * minute;
		const { runId } = await claim(id);
		const changed = succeed(await request({ kind: 'release', id, runId, outcome: 'changed' })).schedules[0];
		assert.equal(changed.enabled, false);
		assert.equal(changed.last?.outcome, 'changed');
		const other = await create();
		now += 5 * minute;
		const active = await claim(other.id);
		assert.deepEqual(await request({ kind: 'abandon', id: other.id, runId: active.runId }), { ok: false, reason: 'busy' });
		first.emit('render-process-gone');
		const abandoned = succeed(await request({ kind: 'abandon', id: other.id, runId: active.runId }, second)).schedules[1];
		assert.equal(abandoned.last?.outcome, 'abandoned');
		assert.equal(abandoned.enabled, false);
	});

	test('a changed definition cannot discard a checkpoint or an unconfirmed write', async () => {
		const { id } = await create();
		now += 5 * minute;
		const { runId } = await claim(id);
		const checkpoint = { ...newWorkflowCheckpoint(definition, config.fingerprint), runId };
		Object.assign(checkpoint.steps[0], { status: 'completed', attempts: 1, output: { kind: 'file', fingerprint: 'c'.repeat(64) } });
		Object.assign(checkpoint.steps[1], { status: 'running', attempts: 1, intent: { after: 'd'.repeat(64) } });
		succeed(await request({ kind: 'save', id, checkpoint }));
		const stopped = succeed(await request({ kind: 'release', id, runId, outcome: 'changed' })).schedules[0];
		assert.equal(stopped.enabled, false);
		assert.equal(stopped.occupied, false);
		assert.equal(stopped.last, undefined);
		assert.equal(stopped.active?.runId, runId);
		store = open();
		const original = succeed(await request({ kind: 'resume', id, runId }, second)).claimed!;
		assert.equal(restoreWorkflowCheckpoint(original.active?.checkpoint, definition, config.fingerprint)?.status, 'review');
		succeed(await request({ kind: 'release', id, runId }, second));
		assert.deepEqual(await request({ kind: 'remove', id }), { ok: false, reason: 'busy' });
		succeed(await request({ kind: 'abandon', id, runId }));
	});

	test('a subframe load keeps the lease and a main frame navigation terminates it', async () => {
		const { id } = await create();
		now += 5 * minute;
		const { runId } = await claim(id);
		first.emit('did-start-loading');
		assert.deepEqual(await request({ kind: 'resume', id, runId }, second), { ok: false, reason: 'busy' });
		first.emit('did-navigate');
		succeed(await request({ kind: 'resume', id, runId }, second));
		assert.equal(first.listenerCount('destroyed'), 0);
		assert.equal(first.listenerCount('render-process-gone'), 0);
	});

	test('a storage failure at acknowledgement releases only the matching owner and preserves recovery', async () => {
		const { id } = await create();
		now += 5 * minute;
		const { runId } = await claim(id);
		const file = join(directory, (await readdir(directory))[0]);
		const saved = await readFile(file);
		const op = { kind: 'release', id, runId } as const;
		await writeFile(file, '{');
		assert.deepEqual(await request(op, second), { ok: false, reason: 'storage' });
		await writeFile(file, saved);
		assert.equal(succeed(await request({ kind: 'list' })).schedules[0].occupied, true);
		await writeFile(file, '{');
		assert.deepEqual(await request(op), { ok: false, reason: 'storage' });
		await writeFile(file, saved);
		assert.equal(succeed(await request({ kind: 'list' })).schedules[0].occupied, false);
		succeed(await request({ kind: 'resume', id, runId }, second));
	});

	test('profile, project identity and live window scope isolate plans, including a replaced directory', async () => {
		await create();
		assert.deepEqual(succeed(await request({ kind: 'list' }, second, 'another')).schedules, []);
		assert.deepEqual(await store.request({ sender: first, workspace: 'x', roots: [URI.file(root)], isCurrent: () => true },
			URI.file(base).toString(), 'first', { kind: 'list' }), { ok: false, reason: 'scope' });
		current = false;
		assert.deepEqual(await request({ kind: 'list' }), { ok: false, reason: 'scope' });
		current = true;
		await rename(root, join(base, 'old'));
		await mkdir(root);
		assert.deepEqual(succeed(await request({ kind: 'list' })).schedules, []);
	});

	test('rejects malformed schedules, foreign IDs, checkpoint payloads and damaged files without overwriting them', async () => {
		for (const path of ['../bad.workflow.json', '.env.workflow.json', '.ai-studio/workflows/../bad.json', 'notes.json', 'C:\\bad.workflow.json']) {
			assert.deepEqual(await request({ kind: 'create', source: { ...config, path } }), { ok: false, reason: 'invalid' });
		}
		const { id } = await create();
		now += 5 * minute;
		const { runId } = await claim(id);
		const state = newWorkflowCheckpoint(definition, config.fingerprint);
		assert.deepEqual(await request({ kind: 'save', id, checkpoint: state }), { ok: false, reason: 'invalid' });
		const forged = { ...state, runId, plaintext: 'PRIVATE' };
		assert.deepEqual(await request({ kind: 'save', id, checkpoint: forged }), { ok: false, reason: 'invalid' });
		assert.deepEqual(await request({ kind: 'release', id, runId, outcome: 'completed' }), { ok: false, reason: 'changed' });
		const file = join(directory, (await readdir(directory))[0]);
		await writeFile(file, '{');
		assert.deepEqual(await request({ kind: 'create', source: config }), { ok: false, reason: 'storage' });
		assert.equal(await readFile(file, 'utf8'), '{');
	});
});
