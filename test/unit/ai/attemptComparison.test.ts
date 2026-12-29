/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compareAttempts, type AttemptBlockReason, type AttemptCheck, type AttemptEvidence, type AttemptSide } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import { maxBaselineEntries } from '../../../src/vs/platform/ai/common/gitBaseline.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const source = {
	ok: true, kind: 'fingerprint', repository: digest('source'), commit: 'a'.repeat(40), index: digest('staged'),
	fingerprint: digest('saved'), sourceIdentity: digest('identities'), tracked: 6, staged: 1, changed: 2, ignored: 0,
} as const;
const selection = (line: number) => ({
	path: 'src/parser.ts', startLine: line, startColumn: 1, endLine: line, endColumn: 8, delivered: digest('selection-' + line),
});

function attempt(side: AttemptSide) {
	const start = { ...source, repository: digest('checkout-' + side), sourceIdentity: digest('files-' + side), ignored: 0 };
	const patchRevision = digest('patch-' + side);
	const original: Extract<AttemptCheck, { status: 'completed' }> = {
		status: 'completed', complete: true, runId: 'initial-' + side, repository: start.repository,
		revision: start.fingerprint, command: digest('command'), environment: digest('environment'), definitions: digest('suite'),
		exitCode: 1, failed: ['first', 'second'], passed: ['existing'],
	};
	const verification = {
		...original, runId: 'verify-' + side, revision: patchRevision, exitCode: side === 'A' ? 1 : 0,
		failed: side === 'A' ? ['second'] : [], passed: side === 'A' ? ['existing', 'first'] : ['existing', 'first', 'second'],
	};
	return {
		status: 'completed', source, start, target: 'current', original, verification, patchRevision, currentRevision: patchRevision,
		inputs: {
			model: digest('provider-model-version'), parameters: digest('params'), permissions: digest('capabilities'),
			fixed: digest('other inputs'), selections: [selection(3), selection(side === 'A' ? 7 : 18)], complete: true,
		},
		files: [{ path: 'src/parser.ts', before: digest('original'), after: digest('replacement-' + side), testDefinition: false }],
	} satisfies AttemptEvidence;
}

const a = attempt('A'), b = attempt('B');
function blocked(reason: AttemptBlockReason, second: AttemptEvidence, first: AttemptEvidence = a) {
	const result = compareAttempts(first, second);
	assert.equal(result.comparable, false);
	assert.ok(result.blocks.some(issue => issue.reason === reason), JSON.stringify(result.blocks));
	assert.equal(result.winner, undefined);
	assert.deepEqual(result.preview, { A: false, B: false });
	return result;
}

suite('Read-only same-model attempt comparison', () => {
	test('links the sole selected range difference to two verified runs and recommends only the clean attempt', () => {
		const before = JSON.stringify([a, b]);
		const result = compareAttempts(a, b);
		assert.equal(result.comparable, true);
		assert.deepEqual(result.blocks, []);
		assert.equal(result.winner, 'B');
		assert.deepEqual(result.preview, { A: false, B: true });
		assert.equal(compareAttempts(b, a).winner, 'A');
		assert.equal(result.inputs.length, 1);
		assert.deepEqual([result.inputs[0].index, result.inputs[0].A?.startLine, result.inputs[0].B?.startLine], [1, 7, 18]);
		assert.deepEqual(result.files, [{ path: 'src/parser.ts', A: 'modified', B: 'modified', sameResult: false }]);
		assert.deepEqual(result.checks.A.originalFailures, ['first', 'second']);
		assert.deepEqual(result.checks.A.remaining, ['second']);
		assert.deepEqual(result.checks.A.fixed, ['first']);
		assert.deepEqual(result.checks.B.remaining, []);
		assert.deepEqual(result.checks.B.fixed, ['first', 'second']);
		assert.deepEqual(result.checks.B.verification, { status: 'completed', runId: 'verify-B', exitCode: 0 });
		assert.equal(JSON.stringify([a, b]), before);
	});

	test('compares final file actions by relative path and carries no source bodies, hashes or command text', () => {
		const shared = { ...b.files[0], path: 'lib/parser.ts', after: null };
		const added = { ...a.files[0], path: 'new.ts', before: null };
		const rich = {
			...a, files: [shared, added, { ...a.files[0], content: 'sensitive body' }],
			inputs: { ...a.inputs, selections: [selection(3), { ...selection(7), absolutePath: '/private/location' }] },
			verification: { ...a.verification, output: 'raw command text' },
		};
		const result = compareAttempts(rich, { ...b, files: [b.files[0], shared] });
		assert.deepEqual(result.files, [
			{ path: 'lib/parser.ts', A: 'deleted', B: 'deleted', sameResult: true },
			{ path: 'new.ts', A: 'added', B: undefined, sameResult: false },
			{ path: 'src/parser.ts', A: 'modified', B: 'modified', sameResult: false },
		]);
		assert.doesNotMatch(JSON.stringify(result), /private|sensitive body|raw command text|[0-9a-f]{64}/);
	});

	test('retains ties and new failures without ranking partial repairs or awarding by failure count', () => {
		const tied = compareAttempts({ ...a, verification: { ...a.verification, failed: [], passed: b.verification.passed, exitCode: 0 } }, b);
		assert.equal(tied.winner, undefined);
		assert.deepEqual(tied.preview, { A: true, B: true });
		const partial = { ...b.verification, failed: ['existing'], passed: ['second', 'first'], exitCode: 1 };
		const result = compareAttempts(a, { ...b, verification: partial });
		assert.deepEqual(result.checks.B.newFailures, ['existing']);
		assert.deepEqual(result.checks.B.fixed, ['first', 'second']);
		assert.equal(result.comparable, true);
		assert.equal(result.winner, undefined);
		assert.deepEqual(result.preview, { A: false, B: false });
	});

	test('supports a shared original run but refuses contradictory results for the same patch', () => {
		const original = { ...a.original, repository: source.repository };
		assert.equal(compareAttempts({ ...a, original }, { ...b, original }).winner, 'B');
		blocked('wrongRun', { ...b, original: { ...original, exitCode: 2 } }, { ...a, original });
		const result = blocked('inconsistentResults', { ...b, files: a.files });
		assert.equal(result.files[0].sameResult, true);
	});

	test('a green original provides no failed cases to fix even when one rerun is green', () => {
		const green = (attempt: typeof a) => ({
			...attempt, original: { ...attempt.original, exitCode: 0, failed: [], passed: ['first', 'second', 'existing'] },
		});
		const result = blocked('incompleteCheck', green(b), green(a));
		assert.deepEqual(result.checks.B.fixed, []);
		assert.deepEqual(result.checks.A.newFailures, ['second']);
	});

	test('distinct code cannot share a patch revision or reuse the unchanged original revision', () => {
		const withRevision = (revision: string) => ({
			...b, patchRevision: revision, currentRevision: revision, verification: { ...b.verification, revision },
		});
		blocked('invalidPatch', withRevision(a.patchRevision));
		const stale = blocked('wrongRun', withRevision(b.original.revision));
		assert.deepEqual(stale.checks.B.fixed, []);
		assert.deepEqual(stale.checks.B.unverified, b.original.failed);
	});

	test('does not treat a missing run, denied sandbox or cancelled task as a repair', () => {
		for (const reason of ['sandbox', 'denied', 'cancelled', 'unavailable', 'other'] as const) {
			const verification = { status: 'notRun', reason } as const;
			const result = blocked('notRun', { ...b, verification });
			assert.deepEqual(result.checks.B.verification, verification);
			assert.deepEqual(result.checks.B.unverified, ['first', 'second']);
			assert.deepEqual(result.checks.B.fixed, []);
			blocked('notRun', { ...b, original: verification });
		}
		blocked('unfinished', { ...b, status: 'cancelled' });
		blocked('unfinished', b, { ...a, status: 'incomplete' });
	});

	test('rejects differing origins, isolated initial states, index revisions and shared directories', () => {
		blocked('baselineUnavailable', { ...b, source: { ok: false, reason: 'dirty' } });
		blocked('baselineUnavailable', { ...b, start: { ok: false, reason: 'untracked' } });
		const { sourceIdentity, ...legacy } = source;
		assert.ok(sourceIdentity);
		blocked('baselineUnavailable', { ...b, source: legacy });
		blocked('baselineUnavailable', { ...b, source: { ...source, untracked: 1 } });
		blocked('baselineUnavailable', { ...b, start: { ...b.start, untracked: 1 } });
		blocked('differentStart', { ...b, source: { ...source, sourceIdentity: digest('replacement') } });
		blocked('sharedDirectory', { ...b, start: source });
		blocked('sharedDirectory', { ...b, start: a.start });
		blocked('differentStart', { ...b, source: { ...source, repository: digest('different') } });
		for (const change of [{ commit: 'b'.repeat(40) }, { index: digest('restaged') }, { fingerprint: digest('edited') }, { tracked: 5 }]) {
			blocked('differentStart', { ...b, start: { ...b.start, ...change } });
		}
		blocked('differentStart', { ...b, files: [{ ...b.files[0], before: digest('different file') }] });
	});

	test('equal ignored counts cannot attest that omitted dependencies were irrelevant to the same checks', () => {
		const excluded = { ...source, ignored: 1 };
		// The old input receipt and check environment both appear complete.
		// Neither records excluded dependencies or the contents of an ignored directory.
		const result = blocked('baselineUnavailable', { ...b, source: excluded }, { ...a, source: excluded });
		assert.deepEqual(result.checks.B.fixed, []);
		assert.deepEqual(result.checks.B.unverified, ['first', 'second']);
		blocked('baselineUnavailable', { ...b, start: { ...b.start, ignored: 1 } });
		blocked('baselineUnavailable',
			{ ...b, source: excluded, start: { ...b.start, ignored: 1 } },
			{ ...a, source: excluded, start: { ...a.start, ignored: 1 } });
	});

	test('rejects matching counts that exceed a verifiable Git observation on every copy', () => {
		for (const key of ['tracked', 'staged', 'changed']) {
			const inflate = (entry: typeof a) => ({
				...entry, source: { ...source, [key]: maxBaselineEntries + 1 }, start: { ...entry.start, [key]: maxBaselineEntries + 1 },
			});
			blocked('baselineUnavailable', inflate(b), inflate(a));
		}
	});

	test('requires exactly one changed selection with the same model, parameters, permissions and other inputs', () => {
		const inputs = b.inputs;
		blocked('differentModel', { ...b, inputs: { ...inputs, model: digest('other model') } });
		blocked('differentParameters', { ...b, inputs: { ...inputs, parameters: digest('other params') } });
		blocked('differentPermissions', { ...b, inputs: { ...inputs, permissions: digest('other tools') } });
		blocked('differentInputs', { ...b, inputs: { ...inputs, fixed: digest('changed history') } });
		blocked('selectionCount', { ...b, inputs: a.inputs });
		blocked('selectionCount', { ...b, inputs: { ...inputs, selections: [selection(4), selection(17)] } });
		for (const selections of [[selection(3)], [selection(3), selection(0)], [selection(3), { ...selection(7), delivered: digest('drift') }],
			[selection(3), { ...selection(18), delivered: selection(7).delivered }]]) {
			blocked('unverifiedInputs', { ...b, inputs: { ...inputs, selections } });
		}
		blocked('unverifiedInputs', { ...b, inputs: { ...inputs, complete: false } });
	});

	test('checks delivered bytes and source aliases across selection positions and changed files', () => {
		const replace = (item: ReturnType<typeof selection>) => ({
			...b, inputs: { ...b.inputs, selections: [selection(3), item] },
		});
		blocked('unverifiedInputs', replace({ ...selection(3), delivered: selection(18).delivered }));
		blocked('unverifiedInputs', replace({ ...selection(18), delivered: selection(3).delivered }));
		blocked('invalidPath', replace({ ...selection(18), path: 'SRC/Parser.ts' }));
		blocked('unverifiedInputs', replace({ ...selection(18), endColumn: Number.MAX_SAFE_INTEGER }));
		assert.equal(compareAttempts(a, replace(selection(3))).winner, 'B');
		const newlyAdded = (attempt: typeof a) => ({ ...attempt, files: [{ ...attempt.files[0], before: null }] });
		blocked('invalidPatch', newlyAdded(b), newlyAdded(a));
	});

	test('rejects simultaneous file and child paths but permits a file becoming a directory', () => {
		const file = b.files[0];
		const child = { ...file, path: file.path + '/child.ts', before: null };
		blocked('invalidPatch', { ...b, files: [file, child] });
		blocked('invalidPatch', { ...b, files: [{ ...child, before: file.before, after: null }] });
		blocked('invalidPatch', { ...b, files: [{ ...child, path: 'SRC/Parser.ts/child.ts' }] });
		const replacement = { ...b, files: [{ ...file, after: null }, child] };
		assert.equal(compareAttempts(a, replacement).winner, 'B');
	});

	test('distinguishes modified checks, new environments, mismatched failures and stale verification', () => {
		blocked('testsChanged', { ...b, files: [{ ...b.files[0], testDefinition: true }] });
		blocked('differentCommand', { ...b, verification: { ...b.verification, command: digest('other check') } });
		blocked('differentEnvironment', { ...b, verification: { ...b.verification, environment: digest('other runtime') } });
		const other = digest('other suite');
		blocked('testsChanged', { ...b, original: { ...b.original, definitions: other }, verification: { ...b.verification, definitions: other } });
		blocked('differentFailures', { ...b, original: { ...b.original, failed: ['second'], passed: ['existing', 'first'] } });
		blocked('editedAfterCheck', { ...b, currentRevision: digest('later edit') });
		blocked('editedAfterCheck', { ...b, patchRevision: digest('different proposal') });
		for (const target of ['dirty', 'changed', 'revoked', 'unknown'] as const) { blocked('targetUnavailable', { ...b, target }); }
	});

	test('rejects cross-wired runs and does not infer pass from missing cases or contradictory exits', () => {
		for (const runId of [a.verification.runId, b.original.runId, a.original.runId]) {
			blocked('wrongRun', { ...b, verification: { ...b.verification, runId } });
		}
		blocked('wrongRun', { ...b, verification: { ...b.verification, repository: a.start.repository } });
		blocked('wrongRun', { ...b, original: { ...b.original, revision: digest('wrong baseline') } });
		for (const change of [{ complete: false }, { exitCode: 1 }, { exitCode: -1 }, { failed: ['second'] }, { passed: ['first', 'first', 'second'] }]) {
			blocked('incompleteCheck', { ...b, verification: { ...b.verification, ...change } });
		}
		const incomplete = blocked('testsChanged', { ...b, verification: { ...b.verification, passed: ['first', 'existing'] } });
		assert.deepEqual(incomplete.checks.B.fixed, []);
		assert.deepEqual(incomplete.checks.B.unverified, ['first', 'second']);
	});

	test('hides unsafe paths and fails closed on path aliases, missing versions and duplicate records', () => {
		for (const path of ['../file', '/outside/file', 'C:/root/file', 'file\\other', 'a//b', 'a/./b', 'a/.git/config', '.ai-studio/history', '.env', 'a/\u202eb', 'a/\ud800.ts', 'a/CON.ts', 'LPT1/b', 'a/'.padEnd(258, 'x')]) {
			const result = blocked('invalidPath', { ...b, files: [{ ...b.files[0], path }] });
			assert.ok(!result.files.some(file => file.path === path));
		}
		blocked('invalidPath', { ...b, files: [...b.files, b.files[0]] });
		blocked('invalidPath', { ...b, files: [{ ...b.files[0], path: 'SRC/Parser.ts' }] });
		blocked('invalidPatch', { ...b, files: [] });
		blocked('invalidPatch', { ...b, files: [{ ...b.files[0], after: '' }] });
		blocked('invalidPatch', { ...b, files: [{ ...b.files[0], before: null, after: null }] });
	});
});
