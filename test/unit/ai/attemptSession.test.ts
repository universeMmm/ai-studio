/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AttemptEvidence, AttemptSide } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import { AttemptSession, type AttemptInspection, type AttemptPlan, type AttemptProposal, type AttemptRun, type AttemptSessionHost } from '../../../src/vs/platform/ai/common/attemptSession.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function plan(): AttemptPlan {
	const source = {
		ok: true, kind: 'fingerprint', repository: digest('original'), commit: 'a'.repeat(40),
		index: digest('index'), fingerprint: digest('initial files'), sourceIdentity: digest('identities'), tracked: 2, staged: 0, changed: 0, ignored: 0,
	} as const;
	const binding = (side: AttemptSide) => ({
		start: { ...source, repository: digest('isolated-' + side), sourceIdentity: digest('files-' + side) },
		inputs: {
			complete: true, model: digest('model'), parameters: digest('parameters'), fixed: digest('question and context'),
			permissions: digest('same permissions'),
			selections: [{ path: 'src/page.mjs', startLine: 2, startColumn: 1, endLine: side === 'A' ? 2 : 3, endColumn: 7, delivered: digest('range-' + side) }],
		},
	});
	return { source, targetRevision: digest('original identity and versions'), command: digest('same check'), A: binding('A'), B: binding('B') };
}

function evidence(run: AttemptRun, bothPass: boolean): AttemptEvidence {
	const { source, start, inputs, command, side } = run;
	const original = {
		status: 'completed', complete: true, runId: 'initial-' + side, repository: start.repository, revision: start.fingerprint,
		command, environment: digest('environment'), definitions: digest('definitions'), exitCode: 1, passed: [], failed: ['case1', 'case2'],
	} as const;
	const patchRevision = digest('after-' + side);
	const passed = bothPass || side === 'B';
	return {
		source, start, inputs, status: 'completed', target: 'current', patchRevision, currentRevision: patchRevision,
		files: [{ path: 'src/page.mjs', before: digest('original file'), after: digest('modified-' + side), testDefinition: false }],
		original, verification: { ...original, revision: patchRevision, runId: 'check-' + side, exitCode: passed ? 0 : 1,
			passed: passed ? ['case1', 'case2'] : ['case1'], failed: passed ? [] : ['case2'] },
	};
}

function fixture(bothPass = false) {
	const spec = plan();
	const grants: Array<{ run: AttemptRun; signal: AbortSignal }> = [];
	const previews: AttemptProposal[] = [], writes: AttemptProposal[] = [];
	const location = (side: AttemptSide) => ({
		runId: '', baseline: spec[side].start, permissions: spec[side].inputs.permissions, currentRevision: digest('after-' + side),
	});
	const live: AttemptInspection = {
		source: spec.source, target: 'current', targetRevision: spec.targetRevision, A: location('A'), B: location('B'),
	};
	let held = false;
	const host: AttemptSessionHost = {
		tryAcquire() {
			if (held) { return undefined; }
			held = true;
			return () => { assert.ok(held); held = false; };
		},
		async authorize(run, signal) {
			grants.push({ run, signal });
			Object.assign(live[run.side], { runId: run.runId });
			return true;
		},
		async run(run) { return { runId: run.runId, evidence: evidence(run, bothPass) }; },
		async inspect(runs) {
			assert.equal(runs.A.runId, live.A.runId);
			assert.equal(runs.B.runId, live.B.runId);
			assert.equal(runs.A.sessionId, runs.B.sessionId);
			return live;
		},
		async confirmPreview(proposal) { previews.push(proposal); return true; },
		async apply(proposal) { writes.push(proposal); return 'applied'; },
	};
	const session = new AttemptSession(spec, host);
	const runPair = async () => {
		assert.equal(await session.run('A'), 'completed');
		assert.equal(await session.run('B'), 'completed');
	};
	return { spec, session, host, live, grants, previews, writes, runPair };
}

suite('Single-use, serial attempt session with an injected host', () => {
	test('rejects unrelated origins, reused locations or variation beyond one delivered selection before dispatch', () => {
		const { spec, host } = fixture();
		const { A, B, source } = spec;
		const { sourceIdentity, ...legacy } = source;
		assert.ok(sourceIdentity);
		assert.throws(() => new AttemptSession({ ...spec, source: legacy }, host), /Invalid attempt/);
		assert.throws(() => new AttemptSession({ ...spec, source: { ...source, untracked: 1 } }, host), /Invalid attempt/);
		assert.throws(() => new AttemptSession({ ...spec, source: { ...source, ignored: 1 } }, host), /Invalid attempt/);
		for (const invalid of [
			{ ...B, start: source }, { ...B, start: A.start }, { ...B, start: { ...B.start, index: digest('other') } },
			{ ...B, start: { ...B.start, ignored: 1 } }, { ...B, start: { ...B.start, untracked: 1 } },
			{ ...B, inputs: A.inputs }, { ...B, inputs: { ...B.inputs, complete: false } },
			...(['model', 'parameters', 'permissions', 'fixed'] as const).map(key => ({ ...B, inputs: { ...B.inputs, [key]: digest('other') } })),
		]) { assert.throws(() => new AttemptSession({ ...spec, B: invalid }, host), /Invalid attempt/); }
	});

	test('validates both paths and exact ranges before acquiring a task slot or requesting authorization', () => {
		const { spec, host, grants } = fixture();
		const { A, B } = spec;
		let acquisitions = 0;
		host.tryAcquire = () => { acquisitions++; return undefined; };
		for (const change of [
			...['../outside.ts', '/absolute.ts', 'C:/outside.ts', 'dir\\file.ts', '.env', '.git/config', '.ai-studio/history',
				'src/\u202epage.mjs', 'src/\ud800.mjs', 'dir/CON', 'SRC/Page.mjs', 'src/page.mjs/nested.ts'].map(path => ({ path })),
			{ startLine: 0 }, { startColumn: -1 }, { endLine: 1 }, { endColumn: 1.5 }, { endColumn: Number.MAX_SAFE_INTEGER + 1 },
			{ endColumn: Number.MAX_SAFE_INTEGER },
			{ endLine: 2, endColumn: 1 }, { startColumn: 8, endLine: 2, endColumn: 7 }, { delivered: 'bad' },
		]) {
			for (const side of ['A', 'B'] as const) {
				const binding = spec[side];
				const inputs = { ...binding.inputs, selections: [{ ...binding.inputs.selections[0], ...change }] };
				assert.throws(() => new AttemptSession({ ...spec, [side]: { ...binding, inputs } }, host), /Invalid attempt/);
			}
		}
		const unicode = (path: string) => ({
			...A, inputs: { ...A.inputs, selections: [{ ...A.inputs.selections[0], path }] },
		});
		const alternate = { ...B, inputs: { ...B.inputs, selections: [{ ...B.inputs.selections[0], path: 'src/cafe\u0301.mjs' }] } };
		assert.throws(() => new AttemptSession({ ...spec, A: unicode('src/café.mjs'), B: alternate }, host), /Invalid attempt/);
		assert.equal(acquisitions, 0);
		assert.deepEqual(grants, []);
	});

	test('one range cannot have two delivery digests or reuse the digest of another range across positions', async () => {
		const { spec, host, grants } = fixture();
		const { A, B } = spec;
		const a = A.inputs.selections[0], b = B.inputs.selections[0];
		const pair = (second: typeof a) => ({
			...spec,
			A: { ...A, inputs: { ...A.inputs, selections: [a, b] } },
			B: { ...B, inputs: { ...B.inputs, selections: [a, second] } },
		});
		assert.throws(() => new AttemptSession(pair({ ...a, delivered: digest('drift') }), host), /Invalid attempt/);
		assert.throws(() => new AttemptSession(pair({ ...a, endColumn: 8 }), host), /Invalid attempt/);
		assert.deepEqual(grants, []);
		// Repeating an identical selection is valid when exactly one position changes.
		const session = new AttemptSession(pair(a), host);
		assert.equal(await session.run('A'), 'completed');
		assert.equal(await session.run('B'), 'completed');
		assert.equal((await session.compare())?.winner, 'B');
	});

	test('leases the shared main slot, drains cancellation and authorizes B with a separate identity', async () => {
		const { spec, session, host, grants } = fixture();
		const other = new AttemptSession(spec, host);
		const entered = Promise.withResolvers<void>(), drained = Promise.withResolvers<void>();
		const run = host.run;
		host.run = async (context, signal) => {
			if (context.side === 'A') { entered.resolve(); await drained.promise; }
			return run(context, signal);
		};
		assert.equal(await session.run('B'), 'blocked');
		const first = session.run('A');
		await entered.promise;
		const id = session.active!.runId;
		assert.equal(session.cancel('old-run'), false);
		assert.equal(session.cancel(id), true);
		assert.equal(session.cancel(id), false);
		assert.ok(grants[0].signal.aborted);
		assert.equal(await session.run('A'), 'busy');
		assert.equal(await session.run('B'), 'blocked');
		assert.equal(await other.run('A'), 'busy');
		drained.resolve();
		assert.equal(await first, 'cancelled');
		assert.equal(session.evidence('A'), undefined);
		const second = session.run('B');
		assert.notEqual(session.active!.runId, id);
		assert.equal(session.cancel(id), false);
		assert.equal(await second, 'completed');
		assert.notEqual(grants[0].signal, grants[1].signal);
		assert.ok(grants[1].signal.aborted, 'approval lifetime must end when B settles');
		assert.equal(await session.run('B'), 'blocked');
		assert.equal(await session.compare(), undefined);
		assert.equal(session.select('B'), false);
	});

	test('cancellation or revoked permission during authorization prevents dispatch', async () => {
		for (const mode of ['cancel', 'invalidate', 'denied', 'dispose']) {
			const { session, host } = fixture();
			let calls = 0;
			host.run = async () => { calls++; throw new Error('unexpected dispatch'); };
			host.authorize = async run => {
				if (mode === 'cancel') { session.cancel(run.runId); }
				if (mode === 'invalidate') { session.invalidate(); }
				if (mode === 'dispose') { session.dispose(); }
				return mode !== 'denied';
			};
			assert.equal(await session.run('A'), mode === 'denied' ? 'blocked' : 'cancelled');
			assert.equal(calls, 0);
		}
	});

	test('binds returned evidence and ignores unexpected fields that could replace the assigned run identity', async () => {
		const { spec, host, grants } = fixture();
		const A = { ...spec.A, side: 'B', runId: 'forged', targetRevision: digest('foreign') };
		const session = new AttemptSession({ ...spec, A }, host);
		const old = spec.targetRevision;
		Object.assign(spec, { targetRevision: digest('changed outside') });
		assert.equal(await session.run('A'), 'completed');
		assert.notEqual(grants[0].run.runId, 'forged');
		assert.equal(grants[0].run.side, 'A');
		assert.equal(grants[0].run.targetRevision, old);
		for (const key of ['runId', 'source', 'start', 'inputs', 'command']) {
			const instance = fixture();
			instance.host.run = async run => {
				const value = evidence(run, false);
				const patch = key === 'command' ? { original: { ...value.original, command: digest('foreign') } }
					: key === 'runId' ? {} : { [key]: {} };
				return { runId: key === 'runId' ? 'unrelated' : run.runId, evidence: { ...value, ...patch } };
			};
			assert.equal(await instance.session.run('A'), 'blocked');
			assert.equal(instance.session.evidence('A'), undefined);
		}
	});

	test('requires explicit selection and confirmed preview, then retains independent read-only evidence', async () => {
		const { session, host, previews, writes, runPair } = fixture();
		await runPair();
		assert.equal((await session.compare())?.winner, 'B');
		assert.equal(await session.preview(), undefined);
		assert.equal(session.select('A'), true);
		assert.equal(await session.preview(), undefined);
		assert.equal(previews.length, 0);
		assert.equal(session.select('B'), true);
		const confirm = host.confirmPreview;
		host.confirmPreview = async () => false;
		assert.equal(await session.preview(), undefined);
		host.confirmPreview = confirm;
		const first = await session.preview(), current = await session.preview();
		assert.ok(first && current);
		assert.equal(await session.adopt(first.id), 'blocked');
		assert.equal(await session.adopt(current.id), 'applied');
		assert.deepEqual(session.adoption, { side: 'B', status: 'applied' });
		assert.deepEqual(writes, [previews[1]]);
		assert.equal(writes[0].run.side, 'B');
		assert.equal(await session.adopt(current.id), 'blocked');
		assert.equal(session.select('A'), false);
		assert.equal(await session.preview(), undefined);
		const a = session.evidence('A')!;
		Object.assign(a.files[0], { after: 'mutated copy' });
		assert.equal(session.evidence('A')!.files[0].after, digest('modified-A'));
	});

	test('selection changes revoke a pending dialog and prevent cross-session reuse', async () => {
		const { session, runPair, host } = fixture(true);
		await runPair();
		session.select('A');
		const owned = await session.preview();
		assert.ok(owned);
		const other = fixture(true);
		await other.runPair();
		other.session.select('A');
		assert.ok(await other.session.preview());
		assert.equal(await other.session.adopt(owned.id), 'blocked');
		session.select('B');
		assert.equal(await session.adopt(owned.id), 'blocked');
		const dialog = Promise.withResolvers<AbortSignal>();
		const decision = Promise.withResolvers<boolean>();
		host.confirmPreview = async (_proposal, signal) => { dialog.resolve(signal); return decision.promise; };
		const pending = session.preview();
		const signal = await dialog.promise;
		session.select(undefined);
		assert.equal(signal.aborted, true);
		decision.resolve(true);
		assert.equal(await pending, undefined);
	});

	test('checks the target, both grants and file versions again before consuming a preview', async () => {
		const { spec, session, host, live, writes, runPair } = fixture();
		await runPair();
		session.select('B');
		for (const change of [
			{ target: 'dirty' as const }, { target: 'revoked' as const }, { targetRevision: digest('same bytes, different identity') },
			{ source: { ...live.source, repository: digest('different source') } },
			{ A: { ...live.A, currentRevision: digest('edited A') } }, { B: { ...live.B, currentRevision: digest('edited B') } },
			{ source: { ...spec.source, ignored: 1 } }, { source: { ...spec.source, untracked: 1 } },
			{ A: { ...live.A, baseline: { ...spec.A.start, ignored: 1 } } }, { B: { ...live.B, baseline: { ...spec.B.start, untracked: 1 } } },
			{ A: { ...live.A, baseline: { ok: false, reason: 'dirty' } as const } },
			{ B: { ...live.B, baseline: { ...spec.B.start, repository: digest('other checkout') } } }, { B: { ...live.B, permissions: digest('other grant') } },
			{ A: { ...live.A, runId: 'previous-run' } },
		]) {
			host.inspect = async () => live;
			const ticket = await session.preview();
			assert.ok(ticket);
			host.inspect = async () => ({ ...live, ...change });
			assert.equal(await session.adopt(ticket.id), 'conflict');
			assert.equal(await session.preview(), undefined);
			host.inspect = async () => live;
			assert.equal(await session.adopt(ticket.id), 'blocked');
		}
		assert.deepEqual(writes, []);
	});

	test('a refreshable edit routes exclusively to a second review, never the historical write', async () => {
		const { spec, session, host, live, writes, runPair } = fixture();
		await runPair();
		session.select('B');
		const ticket = await session.preview();
		assert.ok(ticket);
		const changed = { ...live, onlyTargetEdited: true as const, target: 'changed' as const,
			source: { ...spec.source, changed: 1, fingerprint: digest('updated') }, targetRevision: digest('updated') };
		host.inspect = async () => changed;
		assert.equal((await session.compare())?.preview.B, false);
		const reviews: string[] = [];
		host.reviewAndApply = async proposal => { reviews.push(proposal.id); return 'conflict'; };
		for (const invalid of [
			{ source: { ...changed.source, index: digest('other') } }, { source: { ...changed.source, sourceIdentity: digest('other') } },
			{ source: { ...changed.source, untracked: 1 } }, { target: 'revoked' as const }, { onlyTargetEdited: undefined },
			{ B: { ...changed.B, permissions: digest('other') } }, { A: { ...changed.A, currentRevision: digest('edited') } },
		]) {
			host.inspect = async () => ({ ...changed, ...invalid });
			assert.equal(await session.preview(), undefined);
		}
		for (const target of ['dirty', 'changed'] as const) {
			host.inspect = async () => ({ ...changed, target });
			const result = await session.compare();
			assert.equal(result?.requiresReview, target);
			const preview = await session.preview();
			assert.ok(preview);
			assert.equal(await session.adopt(preview.id), 'conflict');
			assert.equal(reviews.at(-1), preview.id);
			assert.equal(await session.adopt(preview.id), 'blocked');
		}
		assert.deepEqual(writes, []);
	});

	test('a changed HEAD or index invalidates the check on the first comparison even with unchanged patch bytes', async () => {
		for (const change of [{ commit: 'b'.repeat(40) }, { index: digest('restaged') }]) {
			const { session, live, runPair, previews } = fixture();
			await runPair();
			Object.assign(live.B.baseline, change);
			const result = await session.compare();
			assert.ok(result);
			assert.ok(result.blocks.some(issue => issue.side === 'B' && issue.reason === 'editedAfterCheck'));
			assert.equal(result.winner, undefined);
			assert.deepEqual(result.checks.B.fixed, []);
			session.select('B');
			assert.equal(await session.preview(), undefined);
			assert.deepEqual(previews, []);
		}
	});

	test('retains both post-edit directory observations without trusting mutable host references', async () => {
		for (const side of ['A', 'B'] as const) {
			const { session, live, runPair, writes } = fixture();
			await runPair();
			// Applying either patch legitimately changes the saved content and file identity.
			Object.assign(live[side].baseline, { fingerprint: digest('patched'), sourceIdentity: digest('replacement'), changed: 1 });
			assert.equal((await session.compare())?.winner, 'B');
			session.select('B');
			const ticket = await session.preview();
			assert.ok(ticket);
			Object.assign(live[side].baseline, { sourceIdentity: digest('silent replacement') });
			assert.equal(await session.adopt(ticket.id), 'conflict');
			assert.equal(await session.preview(), undefined);
			assert.deepEqual(writes, []);
		}
	});

	test('rechecks both grants after confirmation before issuing a single-use preview', async () => {
		const { host, live, session, runPair, writes } = fixture();
		await runPair();
		session.select('B');
		host.confirmPreview = async () => {
			Object.assign(live.A, { permissions: digest('revoked during confirmation') });
			return true;
		};
		assert.equal(await session.preview(), undefined);
		assert.deepEqual(writes, []);
	});

	test('rechecks selection after awaiting the host and serializes overlapping commit requests', async () => {
		const { session, spec, host, live, runPair, writes } = fixture(true);
		await runPair();
		session.select('A');
		const first = await session.preview();
		assert.ok(first);
		const scan = Promise.withResolvers<AttemptInspection>();
		host.inspect = () => scan.promise;
		const pending = session.adopt(first.id);
		session.select('B');
		scan.resolve(live);
		assert.equal(await pending, 'conflict');
		assert.equal(writes.length, 0);
		const next = await session.preview();
		assert.ok(next);
		const writing = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
		host.apply = async proposal => { writes.push(proposal); writing.resolve(); await done.promise; return 'applied'; };
		const commit = session.adopt(next.id);
		await writing.promise;
		assert.equal(await session.adopt(next.id), 'blocked');
		assert.equal(await session.preview(), undefined);
		assert.equal(session.select('A'), false);
		assert.equal(await new AttemptSession(spec, host).run('A'), 'busy');
		done.resolve();
		assert.equal(await commit, 'applied');
		assert.equal(writes.length, 1);
	});

	test('undo binds the applied proposal, leases the slot, and never reopens adoption', async () => {
		const { host, session, writes, runPair } = fixture();
		const restores: AttemptProposal[] = [];
		const done = Promise.withResolvers<'undone'>();
		host.undo = async proposal => {
			restores.push(proposal);
			return restores.length === 1 ? 'conflict' : done.promise;
		};
		assert.equal(await session.undo(), 'blocked');
		await runPair();
		assert.ok(session.select('B'));
		const ticket = await session.preview();
		assert.ok(ticket);
		assert.equal(await session.adopt(ticket.id), 'applied');
		const release = host.tryAcquire();
		assert.ok(release);
		assert.equal(await session.undo(), 'busy');
		release();
		assert.equal(await session.undo(), 'conflict');
		assert.equal(session.adoption?.status, 'applied');
		const operation = session.undo();
		assert.equal(await session.undo(), 'busy');
		assert.equal(host.tryAcquire(), undefined);
		done.resolve('undone');
		assert.equal(await operation, 'undone');
		assert.deepEqual(restores, [writes[0], writes[0]]);
		assert.deepEqual(session.adoption, { side: 'B', status: 'undone' });
		assert.equal(await session.undo(), 'blocked');
		assert.equal(session.select('A'), false);
		assert.equal(await session.adopt(ticket.id), 'blocked');
		assert.ok(session.evidence('A'));
	});

	test('a lost undo result is terminal even when the host throws', async () => {
		const { host, session, runPair } = fixture();
		await runPair();
		assert.ok(session.select('B'));
		const ticket = await session.preview();
		assert.ok(ticket);
		assert.equal(await session.adopt(ticket.id), 'applied');
		assert.equal(await session.undo(), 'blocked');
		host.undo = async () => { throw new Error('write interrupted'); };
		assert.equal(await session.undo(), 'incomplete');
		assert.equal(await session.undo(), 'blocked');
		assert.deepEqual(session.adoption, { side: 'B', status: 'incomplete' });
	});

	test('requires a fresh preview after an unapplied conflict and seals uncertain outcomes', async () => {
		for (const mode of ['incomplete', 'throw']) {
			const { session, host, runPair } = fixture();
			await runPair();
			session.select('B');
			const first = await session.preview();
			assert.ok(first);
			host.apply = async () => 'conflict';
			assert.equal(await session.adopt(first.id), 'conflict');
			assert.equal(await session.adopt(first.id), 'blocked');
			const second = await session.preview();
			assert.ok(second);
			host.apply = async () => { if (mode === 'throw') { throw new Error('unknown outcome'); } return 'incomplete'; };
			assert.equal(await session.adopt(second.id), 'incomplete');
			assert.equal(session.adoption?.status, 'incomplete');
			assert.equal(await session.preview(), undefined);
			assert.equal(await session.adopt(second.id), 'blocked');
			assert.ok(session.evidence('A'));
		}
	});
});
