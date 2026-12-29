/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { parseWorkflow, workflowFingerprint, type WorkflowStep } from '../../common/workflow.js';
import { newWorkflowCheckpoint, restoreWorkflowCheckpoint, runWorkflow, type WorkflowCheckpoint, type WorkflowHost } from '../../common/workflowRun.js';

const read: WorkflowStep = { id: 'read', type: 'read', path: 'demo.md' };
const check: WorkflowStep = { id: 'check', type: 'check', path: read.path, contains: 'new' };
const edit: WorkflowStep = { id: 'edit', type: 'edit', path: read.path, from: read.id, needs: [read.id], before: 'old', after: 'new' };
const write: WorkflowStep = { id: 'write', type: 'write', path: 'new.md', content: 'private-payload' };
const command: WorkflowStep = { id: 'command', type: 'command', command: 'demo --version' };
const skill: WorkflowStep = { id: 'skill', type: 'skill', skill: 'demo' };
const before = 'a'.repeat(64);
const after = 'b'.repeat(64);
const success = { outcome: 'success', digest: before } as const;

/** Simulated durable storage and host receipts. No tool requests leave the test. */
function fixture(...steps: WorkflowStep[]) {
	const source = JSON.stringify({ version: 1, name: 'test', steps });
	const definition = parseWorkflow(source);
	const fingerprint = workflowFingerprint(source);
	const initial = newWorkflowCheckpoint(definition, fingerprint);
	const saved: WorkflowCheckpoint[] = [];
	const calls: string[] = [];
	const host: WorkflowHost = {
		async save(checkpoint) { saved.push(checkpoint); },
		async reconcile() { return undefined; },
		async execute() { return success; },
	};
	const restore = (raw: unknown) => restoreWorkflowCheckpoint(raw, definition, fingerprint);
	const reload = (checkpoint: WorkflowCheckpoint) => {
		const state = restore(JSON.parse(JSON.stringify(checkpoint)));
		assert.ok(state);
		assert.strictEqual(state.runId, initial.runId);
		return state;
	};
	const run = (checkpoint = initial, signal = new AbortController().signal) => runWorkflow(definition, checkpoint, {
		...host,
		execute(...args) { calls.push(args[0].id); return host.execute(...args); },
	}, signal);
	return { host, initial, saved, calls, run, reload, restore };
}

suite('Workflow scheduling and recovery', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('a confirmed write survives cancellation before a dependent command and never runs twice', async () => {
		const f = fixture({ ...command, needs: [write.id] }, write);
		const controller = new AbortController();
		f.host.execute = async (step, input, signal, intent) => {
			if (step.type === 'write') {
				await intent(after);
				controller.abort();
				return { outcome: 'success', digest: after };
			}
			await intent();
			return success;
		};
		await f.run(f.initial, controller.signal);
		assert.strictEqual(f.initial.status, 'cancelled');
		assert.deepStrictEqual(f.calls, ['write']);
		assert.deepStrictEqual(f.initial.steps[1].output, { kind: 'file', fingerprint: after });
		assert.strictEqual(f.initial.steps[0].attempts, 0);
		const resumed = f.reload(f.saved.at(-1)!);
		await f.run(resumed);
		assert.strictEqual(resumed.status, 'review');
		assert.deepStrictEqual(f.calls, ['write']);
		assert.strictEqual(f.reload(resumed).status, 'review');
		f.host.reconcile = async (step, expected) => step.id === write.id ? expected : undefined;
		await f.run(resumed);
		assert.strictEqual(resumed.status, 'completed');
		assert.deepStrictEqual(resumed.steps[0].output, { kind: 'summary', fingerprint: before });
		await f.run(f.reload(resumed));
		assert.deepStrictEqual(f.calls, ['write', 'command']);
		assert.strictEqual(f.saved[0].steps[1].status, 'pending');
		assert.ok(!/private-payload|demo --version|new\.md/.test(JSON.stringify(f.saved)));
	});

	test('rechecks only the last confirmed write in actual dependency order before resuming', async () => {
		const f = fixture({ ...edit, needs: [read.id] }, { ...read, needs: [write.id] }, { ...write, path: read.path }, command);
		const controller = new AbortController();
		f.host.execute = async (step, input, signal, intent) => {
			if (step.type === 'write') { await intent(before); }
			if (step.type === 'edit') { await intent(after, input); controller.abort(); return { outcome: 'success', digest: after }; }
			if (step.type === 'command') { await intent(); }
			return success;
		};
		await f.run(f.initial, controller.signal);
		const resumed = f.reload(f.initial);
		const verified: string[] = [];
		f.host.reconcile = async step => { verified.push(step.id); return after; };
		await f.run(resumed);
		assert.strictEqual(resumed.status, 'completed');
		assert.deepStrictEqual(verified, ['edit']);
		assert.deepStrictEqual(f.calls, ['write', 'read', 'edit', 'command']);
	});

	test('a crash after mutation and before completion requires independent evidence before continuing', async () => {
		const f = fixture(read, edit, { ...check, needs: [edit.id] });
		let observedInput: string | undefined;
		f.host.execute = async (step, input, signal, intent) => {
			if (step.type !== 'edit') { return success; }
			observedInput = input;
			await intent(after, input);
			return { outcome: 'success', digest: after };
		};
		f.host.save = async checkpoint => {
			if (checkpoint.steps[1].status === 'completed') { throw new Error('storage offline'); }
			f.saved.push(checkpoint);
		};
		await assert.rejects(f.run(), /storage offline/);
		assert.strictEqual(observedInput, before);
		const durable = f.saved.at(-1)!;
		assert.strictEqual(durable.steps[1].status, 'running');
		assert.deepStrictEqual(durable.steps[1].intent, { before, after });
		const changed = structuredClone(durable);
		changed.steps[1].intent!.before = after;
		assert.strictEqual(f.restore(changed), undefined);
		const resumed = f.reload(durable);
		assert.strictEqual(resumed.status, 'review');
		f.host.save = async checkpoint => { f.saved.push(checkpoint); };
		for (const evidence of [undefined, 'invalid', before]) {
			f.host.reconcile = async () => evidence;
			await f.run(resumed);
			assert.strictEqual(resumed.status, 'review');
			assert.strictEqual(resumed.steps[1].reason, 'changed');
			assert.deepStrictEqual(f.calls, ['read', 'edit']);
		}
		f.host.reconcile = async (step, expected) => step.id === edit.id ? expected : undefined;
		await f.run(resumed);
		assert.strictEqual(resumed.status, 'completed');
		assert.strictEqual(resumed.steps[1].intent, undefined);
		assert.strictEqual(resumed.steps[1].reason, undefined);
		assert.deepStrictEqual(f.calls, ['read', 'edit', 'check']);
	});

	test('a pre-dispatch interruption returns to pending, while cancelled runs start no further steps', async () => {
		const f = fixture(read, skill);
		const controller = new AbortController();
		f.host.execute = async () => { controller.abort(); throw new Error('cancelled'); };
		await f.run(f.initial, controller.signal);
		assert.strictEqual(f.initial.status, 'cancelled');
		assert.deepStrictEqual(f.initial.steps.map(p => p.status), ['pending', 'pending']);
		const interrupted = f.saved.find(p => p.steps[0].status === 'running')!;
		const resumed = f.reload(interrupted);
		assert.strictEqual(resumed.status, 'paused');
		await f.run(resumed, controller.signal);
		assert.deepStrictEqual(f.calls, ['read']);
		f.host.execute = async () => success;
		await f.run(resumed);
		assert.deepStrictEqual(f.calls, ['read', 'read', 'skill']);
		assert.strictEqual(resumed.status, 'completed');
	});

	test('errors consume bounded retries and branches wait for all dependencies, including independent steps', async () => {
		const f = fixture(
			{ ...skill, when: 'failure', needs: [read.id, check.id], retries: 1 },
			{ ...command, needs: [read.id] },
			{ ...read, retries: 2 }, check,
			{ ...write, when: 'failure', needs: [command.id] },
		);
		let transient = true;
		f.host.execute = async step => {
			if (step.type === 'read') { throw new Error('private-payload'); }
			if (step.type === 'skill' && transient) { transient = false; return { outcome: 'error' }; }
			return success;
		};
		await f.run();
		assert.deepStrictEqual(f.calls, ['read', 'read', 'read', 'check', 'skill', 'skill']);
		assert.deepStrictEqual(f.initial.steps.map(p => p.status), ['completed', 'skipped', 'failed', 'completed', 'skipped']);
		assert.deepStrictEqual(f.initial.steps.map(p => p.attempts), [2, 0, 3, 1, 0]);
		assert.strictEqual(f.reload(f.initial).status, 'failed');
		assert.ok(!JSON.stringify(f.saved).includes('private-payload'));
	});

	test('denial is terminal even with retries and a blocked command preserves the not-run reason', async () => {
		const f = fixture({ ...skill, retries: 2 }, command, { ...check, needs: [skill.id], when: 'failure' });
		f.host.execute = async step => step.type === 'skill' ? { outcome: 'denied' }
			: step.type === 'command' ? { outcome: 'error', code: 'studio.commandNotRun' } : success;
		await f.run();
		assert.deepStrictEqual(f.calls, ['skill', 'command', 'check']);
		assert.deepStrictEqual(f.reload(f.initial).steps.map(p => p.reason), ['denied', 'notRun', undefined]);
	});

	test('a failure branch edit still requires a successful direct read', async () => {
		for (const readSucceeded of [true, false]) {
			const f = fixture(read, check, { ...edit, needs: [read.id, check.id], when: 'failure' });
			f.host.execute = async (step, input, signal, intent) => {
				if (step.type === 'edit') { await intent(after, input); return { outcome: 'success', digest: after }; }
				return step.type === 'read' && readSucceeded ? success : { outcome: 'error' };
			};
			await f.run();
			assert.strictEqual(f.reload(f.initial).steps[2].status, readSucceeded ? 'completed' : 'skipped');
			assert.deepStrictEqual(f.calls, readSucceeded ? ['read', 'check', 'edit'] : ['read', 'check']);
		}
	});

	test('lost, mismatched and exceptional receipts after intent all stop for review', async () => {
		for (const result of ['missing', 'mismatch', 'throw', 'unknown']) {
			const f = fixture(write, skill);
			f.host.execute = async (step, input, signal, intent) => {
				await intent(after);
				if (result === 'throw') { throw new Error('no response'); }
				if (result === 'unknown') { return { outcome: 'unknown' }; }
				return { outcome: 'success', digest: result === 'missing' ? undefined : before };
			};
			await f.run();
			assert.strictEqual(f.initial.status, 'review');
			const resumed = f.reload(f.initial);
			await f.run(resumed);
			assert.deepStrictEqual(f.calls, ['write']);
			assert.strictEqual(resumed.steps[0].intent?.after, after);
			assert.strictEqual(resumed.steps[1].attempts, 0);
		}
	});

	test('an interrupted command without an exit receipt stays under review across retries and cancellation', async () => {
		const f = fixture(command, { ...check, needs: [command.id], when: 'failure' });
		f.host.execute = async (step, input, signal, intent) => {
			await intent();
			return { outcome: 'unknown' };
		};
		await f.run();
		const resumed = f.reload(f.saved.find(p => p.steps[0].status === 'running' && p.steps[0].intent)!);
		await f.run(resumed);
		assert.strictEqual(resumed.status, 'review');
		const controller = new AbortController();
		f.host.reconcile = async () => { controller.abort(); return before; };
		await f.run(resumed, controller.signal);
		assert.strictEqual(resumed.status, 'review');
		assert.deepStrictEqual(f.calls, ['command']);
		assert.strictEqual(resumed.steps[1].status, 'pending');
	});

	test('invalid and missing intents cannot produce successful effects', async () => {
		const f = fixture(read, edit, write, command);
		f.host.execute = async (step, input, signal, intent) => {
			if (step.type === 'edit') { await intent(after, after); }
			if (step.type === 'write') { await intent('invalid'); }
			return success;
		};
		await f.run();
		assert.deepStrictEqual(f.initial.steps.map(p => p.status), ['completed', 'failed', 'failed', 'failed']);
		assert.strictEqual(f.initial.status, 'failed');
	});

	test('a storage error before dispatch prevents the host call', async () => {
		const f = fixture(write);
		f.host.save = async checkpoint => {
			if (checkpoint.steps[0].status === 'running') { throw new Error('cannot save'); }
		};
		await assert.rejects(f.run(), /cannot save/);
		assert.deepStrictEqual(f.calls, []);
	});

	test('restoration rejects changed definitions, malformed proofs and impossible dependency states', () => {
		const f = fixture(read, { ...check, needs: [read.id] });
		const initial = f.initial;
		const [first, second] = initial.steps;
		const active = { status: 'running', attempts: 1 };
		const completed = { status: 'completed', attempts: 1, output: { kind: 'file', fingerprint: before } };
		for (const invalid of [
			null, { ...initial, version: 2 }, { ...initial, fingerprint: workflowFingerprint('different') },
			{ ...initial, runId: 'invalid' }, { ...initial, status: 'other' },
		]) {
			assert.strictEqual(f.restore(invalid), undefined);
		}
		for (const steps of [
			[], [second, first], [{ ...first, attempts: -1 }, second], [{ ...first, ...active }, { ...second, ...active }],
			[{ ...first, ...active, intent: { after } }, second], [{ ...first, status: 'review', attempts: 1 }, second],
			[first, { ...second, ...completed }], [{ ...first, ...completed, status: 'pending' }, second],
			[{ ...first, ...completed, output: { kind: 'summary', fingerprint: before } }, second],
			[{ ...first, ...completed, output: { kind: 'file', fingerprint: 'invalid' } }, second],
			[{ ...first, ...completed }, { ...second, status: 'skipped' }],
		]) {
			assert.strictEqual(f.restore({ ...initial, steps }), undefined);
		}
	});
});
