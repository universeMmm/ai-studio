/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { hash } from '../../../src/vs/base/common/hash.js';
import { isGitContextReceipt, isGitInputReceipt, maxGitInputs } from '../../../src/vs/platform/ai/common/gitInput.js';
import { readInputRecord, type InputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { reviewGitContext, reviewGitInputs, reviewInputCoverage, reviewStart, submittedGitContext, submittedGitInputs } from '../../../src/vs/platform/ai/common/startReview.js';
import type { TurnBaseline } from '../../../src/vs/platform/ai/common/turnBaseline.js';

const baseline = {
	ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'b'.repeat(40),
	index: 'c'.repeat(64), fingerprint: 'd'.repeat(64), tracked: 4, staged: 1, changed: 2, ignored: 1,
} as const;
const scope = {
	sources: ['included', 'included'], history: { original: 0, summary: 0, omitted: 0 },
	toolResults: { original: 0, summary: 0, omitted: 0 },
} satisfies NonNullable<InputRecord['attempts'][number]['scope']>;
const attempt = {
	sequence: 1, purpose: 'chat', provider: 'openai', stage: 'response', status: 200,
	messages: 2, textBytes: 256, images: 0, toolResults: 0, tools: 0, scope,
} satisfies InputRecord['attempts'][number];
const record: InputRecord = {
	v: 1, session: hash('session'), request: hash('request'), limited: false, baseline,
	sources: [
		{ kind: 'instruction', treatment: 'included' },
		{ kind: 'selection', treatment: 'included', variable: 0, identity: 5, resource: 6, root: 7, line: 1, endLine: 1, disk: 8, bytes: 9 },
	],
	attempts: [attempt],
};
const unknown = { repository: 'unknown', commit: 'unknown', index: 'unknown', saved: 'unknown', identity: 'unknown' };
const same = { repository: 'same', commit: 'same', index: 'same', saved: 'same', identity: 'unknown' };
const blocked = { inputs: 'unbound', recoverable: false, canCreate: false };

suite('Recorded turn input coverage', () => {
	const file = 'e'.repeat(64);
	const version = 'f'.repeat(64);
	const match = { file, version, binding: '0'.repeat(64) };
	const gitInputs = {
		v: 1, attempt: 1, versions: [{ variable: 0, query: { file, range: [1, 2, 1, 11] }, version }],
	} as const;
	const empty = { included: 0, partial: 0, omitted: 0, unknown: 0 };

	function reload(changes: Partial<InputRecord>) {
		const input = readInputRecord(JSON.parse(JSON.stringify({ ...record, ...changes })), 'session', 'request');
		assert.ok(input);
		return input;
	}

	const rule = { ...match, file: '1'.repeat(64) };
	const editor = { ...match, file: '2'.repeat(64) };
	const retrieval = { ...match, file: '3'.repeat(64) };
	const gitContext = {
		v: 1, attempt: 1, versions: [
			{ source: 2, query: { file: rule.file, range: [1, 1, 2, 5] }, version },
			{ source: 3, query: { file: editor.file, range: [4, 3, 4, 203] }, version },
			{ source: 4, query: { file: retrieval.file, range: [5, 1, 5, 8] }, version },
		],
	} as const;
	const mixedSources: InputRecord['sources'] = [
		...record.sources,
		{ kind: 'rules', treatment: 'included', root: 7, resource: 12, document: 0, identity: 21, line: 1, endLine: 2, disk: 22, bytes: 9 },
		{ kind: 'editor', treatment: 'truncated', root: 7, resource: 13, document: 1, identity: 23, line: 4, endLine: 4, model: 24, version: 3, bytes: 200 },
		{ kind: 'retrieval', treatment: 'included', root: 7, resource: 14, document: 2, identity: 25, line: 5, endLine: 5, snippet: 26, bytes: 7 },
		{ kind: 'rules', treatment: 'included' },
		{ kind: 'memory', treatment: 'summary', count: 1 },
	];
	const mixedAttempt = { ...attempt, scope: { ...scope, sources: mixedSources.map(source => source.treatment) } };
	const mixed = { sources: mixedSources, gitInputs, gitContext, attempts: [mixedAttempt] };

	test('requires distinct system source indices, exact ranges and one shared lookup budget', () => {
		assert.ok(isGitContextReceipt(gitContext, maxGitInputs - gitContext.versions.length));
		for (const count of [-1, NaN, 0.5, maxGitInputs - 2, maxGitInputs]) { assert.ok(!isGitContextReceipt(gitContext, count)); }
		assert.ok(!isGitContextReceipt(gitInputs));
		assert.ok(!isGitInputReceipt(gitContext));
		const [first] = gitContext.versions;
		for (const invalid of [undefined, null, {}, { ...gitContext, attempt: 0 }, { ...gitContext, attempt: 1.5 }, { ...gitContext, v: 2 },
			{ ...gitContext, versions: [] }, { ...gitContext, versions: [first, first] }, { ...gitContext, body: 'private' },
			{ ...gitContext, versions: Array.from({ length: maxGitInputs + 1 }, (_, source) => ({ ...first, source })) }]) {
			assert.ok(!isGitContextReceipt(invalid));
		}
		for (const change of [{ source: -1 }, { source: Number.MAX_SAFE_INTEGER + 1 }, { source: '2' }, { variable: 2 }, { binding: version },
			{ version: 'bad' }, { query: { file } }, { query: { ...first.query, prefixBytes: 9 } }, { query: { ...first.query, range: [1, 1, 1, 1] } },
			{ query: { ...first.query, text: 'private' } }, { query: { ...first.query, file: 'relative.ts' } }]) {
			assert.ok(!isGitContextReceipt({ ...gitContext, versions: [{ ...first, ...change }] }));
		}
	});

	test('keeps system ranges separate from attachment ordinals and counts only remaining automatic sources after restart', () => {
		const input = reload(mixed);
		const original = JSON.stringify(input);
		assert.deepEqual(submittedGitInputs(input), gitInputs.versions);
		assert.deepEqual(submittedGitContext(input), gitContext.versions);
		const observations = [match, rule, { ...editor, version: '7'.repeat(64) }, null];
		assert.deepEqual(reviewGitContext(input, baseline, observations), [
			{ source: 2, kind: 'rules', state: 'same', line: 1, endLine: 2, truncated: false },
			{ source: 3, kind: 'editor', state: 'different', line: 4, endLine: 4, truncated: true },
			{ source: 4, kind: 'retrieval', state: 'unavailable', line: 5, endLine: 5, truncated: false },
		]);
		assert.deepEqual(reviewInputCoverage(input, baseline, observations), {
			items: [{ ordinal: 1, kind: 'selection', state: 'same', line: 1, endLine: 1 }],
			automatic: { ...empty, included: 1, partial: 1 },
			unverified: [{ kind: 'rules', state: 'unverified', count: 1 }, { kind: 'memory', state: 'summary', count: 1 }],
		});
		const complete = [match, rule, editor, retrieval];
		assert.deepEqual(reviewGitContext(input, baseline, complete).map(row => row.state), ['same', 'same', 'same']);
		assert.deepEqual(reviewStart(input, baseline), { ...same, ...blocked, inputs: 'incomplete' });
		assert.equal(JSON.stringify(input), original);
		const onlyContext = reload({ ...mixed, gitInputs: undefined });
		assert.deepEqual(reviewGitContext(onlyContext, baseline, complete.slice(1)).map(row => row.state), ['same', 'same', 'same']);
		assert.equal(reviewInputCoverage(onlyContext, baseline, complete.slice(1)).items[0].state, 'unverified');
	});

	test('does not shift system matches after a missing result or attribute versions to a different workspace', () => {
		const input = reload(mixed);
		const complete = [match, rule, editor, retrieval];
		for (const [current, observations] of [
			[baseline, complete.slice(1)], [baseline, [...complete, null]], [baseline, [rule, match, retrieval, editor]],
			[{ ...baseline, repository: '5'.repeat(64) }, complete], [{ ok: false, reason: 'permission' }, complete],
		] as const) {
			assert.equal(reviewGitInputs(input, current, observations)[0].state, 'unknown');
			assert.deepEqual(reviewGitContext(input, current, observations).map(row => row.state), ['unknown', 'unknown', 'unknown']);
			assert.deepEqual(reviewInputCoverage(input, current, observations).automatic, { ...empty, included: 1, partial: 1 });
		}
	});

	test('matching every automatic source does not certify the complete request or make a historical checkout recoverable', () => {
		const input = reload({
			sources: [record.sources[0], mixedSources[2]],
			gitContext: { ...gitContext, versions: [{ ...gitContext.versions[0], source: 1 }] },
		});
		assert.deepEqual(reviewInputCoverage(input, baseline, [rule]), { items: [], automatic: empty, unverified: [] });
		assert.deepEqual(reviewGitContext(input, baseline, [rule]), [
			{ source: 1, kind: 'rules', state: 'same', line: 1, endLine: 2, truncated: false },
		]);
		assert.deepEqual(reviewStart(input, baseline), { ...same, ...blocked });
	});

	test('neither a failed system submission nor a later unrelated success can verify automatic context', () => {
		for (const failed of [{ ...mixedAttempt, status: 403 }, { ...mixedAttempt, cancelled: true },
			{ ...mixedAttempt, stage: 'transportFailed', status: undefined }] as const) {
			const input = reload({ ...mixed, attempts: [failed, { ...mixedAttempt, sequence: 2 }] });
			assert.deepEqual(submittedGitContext(input), []);
			assert.deepEqual(reviewGitContext(input, baseline, [match, rule, editor, retrieval]), []);
			assert.deepEqual(reviewInputCoverage(input, baseline, []).automatic, { ...empty, included: 3, partial: 2 });
		}
		for (const change of [{ limited: true }, { cancelled: true }]) {
			const input = reload({ ...mixed, ...change });
			assert.deepEqual(submittedGitContext(input), []);
			assert.deepEqual(reviewInputCoverage(input, baseline, []).automatic, { ...empty, unknown: 5 });
		}
	});

	test('rejects orphaned system references, crossed attachment ordinals and missing evidence in imported records', () => {
		const invalid = (changes: Partial<InputRecord>) => assert.equal(readInputRecord({ ...record, ...mixed, ...changes }, 'session', 'request'), undefined);
		const [first] = gitContext.versions;
		for (const source of [0, 1, 5, 6, 7]) { invalid({ gitContext: { ...gitContext, versions: [{ ...first, source }] } }); }
		invalid({ gitContext: { ...gitContext, attempt: 2 } });
		invalid({ gitContext: { ...gitContext, attempt: 2 }, attempts: [mixedAttempt, { ...mixedAttempt, sequence: 2 }] });
		invalid({ attempts: [{ ...mixedAttempt, scope: { ...scope, sources: mixedAttempt.scope.sources.map((t, i) => i === 2 ? 'summary' : t) } }] });
		invalid({ attempts: [{ ...mixedAttempt, textBytes: 224 }] }); // 9 + 9 + 200 + 7
		for (const change of [{ root: undefined }, { resource: undefined }, { document: undefined }, { document: 1 },
			{ identity: undefined }, { bytes: 0 }, { endLine: 3 }, { disk: undefined }]) {
			invalid({ sources: mixedSources.map((source, i) => i === 2 ? { ...source, ...change } : source) });
		}
		invalid({ sources: mixedSources.map((source, i) => i === 3 ? { ...source, model: undefined } : source) });
		invalid({ sources: mixedSources.map((source, i) => i === 4 ? { ...source, snippet: undefined } : source) });
	});

	const prefix = {
		...record, sources: [record.sources[0], { ...record.sources[1], treatment: 'truncated' }],
		attempts: [{ ...attempt, scope: { ...scope, sources: ['included', 'truncated'] } }],
		gitInputs: { ...gitInputs, versions: [{ variable: 0, query: { ...gitInputs.versions[0].query, prefixBytes: 9 }, version }] },
	} satisfies InputRecord;

	test('keeps submitted file and selection prefixes distinct from complete versions and unverified fragments after reload', () => {
		const sources: InputRecord['sources'] = [
			...prefix.sources,
			{ kind: 'file', variable: 1, treatment: 'truncated', root: 7, resource: 8, bytes: 24 },
			{ kind: 'file', variable: 2, treatment: 'included', root: 7, resource: 9, bytes: 24 },
			{ kind: 'file', variable: 3, treatment: 'truncated', root: 7, resource: 10, bytes: 24 },
		];
		const versions = [
			...prefix.gitInputs.versions,
			{ variable: 1, query: { file, prefixBytes: 24 }, version },
			{ variable: 2, query: { file }, version },
		];
		const input = reload({ sources, gitInputs: { ...gitInputs, versions }, attempts: [{
			...attempt, scope: { ...scope, sources: sources.map(source => source.treatment) },
		}] });
		assert.deepEqual(submittedGitInputs(input), versions);
		const expected = [
			{ ordinal: 1, kind: 'selection', state: 'same', line: 1, endLine: 1, prefixBytes: 9 },
			{ ordinal: 2, kind: 'file', state: 'same', prefixBytes: 24 },
			{ ordinal: 3, kind: 'file', state: 'same' },
			{ ordinal: 4, kind: 'file', state: 'partial', bytes: 24 },
		];
		assert.deepEqual(reviewInputCoverage(input, baseline, [match, match, match]).items, expected);
		assert.deepEqual(reviewInputCoverage(input, baseline, [{ ...match, version: '1'.repeat(64) }, null, match]).items,
			[{ ...expected[0], state: 'different' }, { ...expected[1], state: 'unavailable' }, ...expected.slice(2)]);
		assert.deepEqual(reviewInputCoverage(input, undefined, []).items[0], { ...expected[0], state: 'unknown' });
		assert.deepEqual(reviewStart(input, baseline), { ...same, ...blocked, inputs: 'incomplete' });
	});

	test('rejects a prefix receipt without its exact source, byte count and submitted scope', () => {
		const invalid = (changes: Partial<InputRecord>) => assert.equal(readInputRecord({ ...prefix, ...changes }, 'session', 'request'), undefined);
		const source = prefix.sources[1];
		const submitted = prefix.attempts[0];
		invalid({ gitInputs }); // A full-file receipt cannot bind a truncated attachment.
		invalid({ sources: record.sources, attempts: record.attempts });
		invalid({ attempts: [{ ...submitted, textBytes: 8 }] });
		for (const treatment of ['summary', 'unknown', 'omitted'] as const) {
			invalid({ attempts: [{ ...submitted, scope: { ...scope, sources: ['included', treatment] } }] });
		}
		for (const change of [{ bytes: 10 }, { bytes: undefined }, { root: undefined }, { resource: undefined },
			{ line: 2, endLine: 2 }, { kind: 'paste' }, { kind: 'image' }] satisfies Partial<InputRecord['sources'][number]>[]) {
			invalid({ sources: [record.sources[0], { ...source, ...change }] });
		}
	});

	test('a later success never upgrades a failed prefix receipt, and cancelled attempts expose no version or byte count', () => {
		const original = prefix.attempts[0];
		for (const lost of [{ ...original, status: 503 }, { ...original, cancelled: true }, { ...original, stage: 'submitted', status: undefined }] as const) {
			const input = reload({ ...prefix, attempts: [lost] });
			assert.deepEqual(submittedGitInputs(input), []);
			assert.deepEqual(reviewInputCoverage(input, baseline, [match]).items, [{ ordinal: 1, kind: 'selection', state: 'missing' }]);
			const retry = reload({ ...prefix, attempts: [lost, { ...original, sequence: 2 }] });
			assert.deepEqual(submittedGitInputs(retry), []);
			assert.deepEqual(reviewInputCoverage(retry, baseline, [match]).items, [{ ordinal: 1, kind: 'selection', state: 'partial', bytes: 9 }]);
		}
	});

	test('shows every explicit source in order but only compares a submitted version and never discloses source metadata', () => {
		const sources: InputRecord['sources'] = [
			...record.sources,
			{ kind: 'file', variable: 1, treatment: 'included', root: 81, identity: 82, disk: 83, bytes: 12 },
			{ kind: 'directory', variable: 2, treatment: 'path', resource: 84 },
			{ kind: 'paste', variable: 3, treatment: 'truncated', bytes: 24 },
			{ kind: 'image', variable: 4, treatment: 'omitted' },
			{ kind: 'file', variable: 6, treatment: 'truncated', identity: 87, bytes: 16, pdf: {
				range: { start: 4, end: 5 }, total: 17, pages: [{ page: 4, state: 'text' }, { page: 5, state: 'scan' }],
			} },
			// Deferred session references preserve their original attachment order.
			{ kind: 'excerpt', variable: 5, treatment: 'summary' },
		];
		const input = reload({ sources, gitInputs, attempts: [{ ...attempt, scope: { ...scope, sources: sources.map(source => source.treatment) } }] });
		const original = JSON.stringify(input);
		assert.deepEqual(reviewInputCoverage(input, baseline, [match]), {
			items: [
				{ ordinal: 1, kind: 'selection', state: 'same', line: 1, endLine: 1 },
				{ ordinal: 2, kind: 'file', state: 'unverified' },
				{ ordinal: 3, kind: 'directory', state: 'path' },
				{ ordinal: 4, kind: 'paste', state: 'partial', bytes: 24 },
				{ ordinal: 5, kind: 'image', state: 'omitted' },
				{ ordinal: 6, kind: 'excerpt', state: 'summary' },
				{ ordinal: 7, kind: 'pdf', state: 'partial', bytes: 16 },
			], automatic: empty, unverified: [],
		});
		assert.equal(reviewInputCoverage(input, baseline, [{ ...match, version: '1'.repeat(64) }]).items[0].state, 'different');
		assert.equal(reviewInputCoverage(input, baseline, [null]).items[0].state, 'unavailable');
		assert.equal(reviewInputCoverage(input, { ok: false, reason: 'permission' }, []).items[0].state, 'unknown');
		assert.equal(reviewInputCoverage(input, baseline, []).items[0].state, 'unknown');
		assert.equal(JSON.stringify(input), original);
	});

	test('only counts other context by source, including a mixed history, a path and a summary', () => {
		const sources: InputRecord['sources'] = [
			record.sources[0], { kind: 'history', treatment: 'included', count: 3 }, { kind: 'rules', treatment: 'included' },
			{ kind: 'editor', treatment: 'path' }, { kind: 'memory', treatment: 'summary', count: 15 },
			{ kind: 'projectMemory', projectId: file, treatment: 'included' }, { kind: 'retrieval', treatment: 'included' },
		];
		const input = reload({ sources, attempts: [{ ...attempt, scope: {
			...scope, history: { original: 1, summary: 1, omitted: 1 },
			sources: ['included', 'mixed', 'included', 'path', 'summary', 'omitted', 'unknown'],
		} }] });
		assert.deepEqual(reviewInputCoverage(input, baseline, []), {
			items: [], automatic: { included: 1, partial: 3, omitted: 1, unknown: 1 },
			unverified: [
				{ kind: 'history', state: 'partial', count: 1 }, { kind: 'rules', state: 'unverified', count: 1 },
				{ kind: 'editor', state: 'path', count: 1 }, { kind: 'memory', state: 'summary', count: 1 },
				{ kind: 'projectMemory', state: 'omitted', count: 1 }, { kind: 'retrieval', state: 'missing', count: 1 },
			],
		});
		assert.deepEqual(reviewInputCoverage(undefined, undefined, []), { items: [], automatic: empty, unverified: [] });
	});

	test('groups remaining sources once by category and evidence without retaining identity or request data', () => {
		const sources: InputRecord['sources'] = [
			record.sources[0], { kind: 'retrieval', treatment: 'included', snippet: 1234567 },
			{ kind: 'rules', treatment: 'included' }, { kind: 'retrieval', treatment: 'included', snippet: 7654321 },
			{ kind: 'retrieval', treatment: 'included' }, { kind: 'supplement', treatment: 'included' },
		];
		const attempts: InputRecord['attempts'] = [
			{ ...attempt, scope: { ...scope, sources: ['included', 'included', 'omitted', 'summary', 'omitted', 'unknown'] } },
			{ ...attempt, sequence: 2, scope: { ...scope, sources: ['included', 'summary', 'omitted', 'included', 'summary', 'omitted'] } },
			{ ...attempt, sequence: 3, status: 429, scope: { ...scope, sources: sources.map(source => source.treatment) } },
		];
		const input = reload({ sources, attempts });
		const report = reviewInputCoverage(input, baseline, []);
		assert.deepEqual(report.unverified, [
			{ kind: 'retrieval', state: 'unverified', count: 2 }, { kind: 'rules', state: 'omitted', count: 1 },
			{ kind: 'retrieval', state: 'summary', count: 1 }, { kind: 'supplement', state: 'missing', count: 1 },
		]);
		assert.deepEqual(report.automatic, { included: 2, partial: 1, omitted: 1, unknown: 1 });
		for (const change of [{ limited: true }, { cancelled: true }, { attempts: [attempts[2]] }]) {
			assert.deepEqual(reviewInputCoverage(reload({ sources, attempts, ...change }), baseline, []).unverified, [
				{ kind: 'retrieval', state: 'missing', count: 3 }, { kind: 'rules', state: 'missing', count: 1 },
				{ kind: 'supplement', state: 'missing', count: 1 },
			]);
		}
	});

	test('uses the strongest supported inclusion and requires all successful main requests to attest omission', () => {
		const summary = { ...attempt, scope: { ...scope, sources: ['included', 'summary'] } } satisfies InputRecord['attempts'][number];
		const omitted = { ...attempt, scope: { ...scope, sources: ['included', 'omitted'] } } satisfies InputRecord['attempts'][number];
		const unknown = { ...attempt, scope: undefined };
		const state = (...attempts: InputRecord['attempts']) => reviewInputCoverage(reload({
			attempts: attempts.map((entry, i) => ({ ...entry, sequence: i + 1 })),
		}), baseline, [match]).items[0].state;
		assert.equal(state(attempt, summary, omitted), 'unverified');
		assert.equal(state(omitted, unknown, summary), 'summary');
		assert.equal(state(summary, unknown, omitted), 'summary');
		assert.equal(state(omitted, unknown), 'missing');
		assert.equal(state(unknown, omitted), 'missing');
		assert.equal(state({ ...attempt, status: 403 }, { ...attempt, purpose: 'summary' }, omitted), 'omitted');
		assert.equal(state({ ...attempt, status: 499 }, { ...attempt, status: 299 }), 'unverified');
		// A later successful call does not repair the failed original receipt.
		const retry = reload({ gitInputs, attempts: [{ ...attempt, status: 429 }, { ...attempt, sequence: 2 }] });
		assert.deepEqual(reviewInputCoverage(retry, baseline, [match]).items, [{ ordinal: 1, kind: 'selection', state: 'unverified' }]);
	});

	test('distinguishes summary-only coverage from a partial original in either request order', () => {
		const sources: InputRecord['sources'] = [record.sources[0], { kind: 'file', variable: 0, treatment: 'truncated' }];
		const state = (...treatments: ('summary' | 'truncated')[]) => reviewInputCoverage(reload({
			sources, attempts: treatments.map((treatment, i) => ({
				...attempt, sequence: i + 1, scope: { ...scope, sources: [treatment === 'summary' ? 'summary' : 'included', treatment] },
			})),
		}), baseline, []).items[0].state;
		assert.equal(state('summary'), 'summary');
		assert.equal(state('summary', 'truncated'), 'partial');
		assert.equal(state('truncated', 'summary'), 'partial');
	});

	test('never infers original fragment sizes from summaries or inconsistent byte counts', () => {
		const sources: InputRecord['sources'] = [record.sources[0], { kind: 'file', variable: 0, treatment: 'truncated', bytes: 32 }];
		for (const treatment of ['summary', 'truncated', 'omitted'] as const) {
			const input = reload({ sources, attempts: [{
				...attempt, textBytes: treatment === 'truncated' ? 12 : 128, scope: { ...scope, sources: ['included', treatment] },
			}] });
			assert.equal(reviewInputCoverage(input, baseline, []).items[0].bytes, undefined);
		}
	});

	test('never treats missing, incomplete, cancelled, delegated or failed evidence as a confirmed inclusion or omission', () => {
		const cases: Partial<InputRecord>[] = [
			{ attempts: [] }, { gitInputs, limited: true }, { gitInputs, cancelled: true },
			{ gitInputs, attempts: [{ ...attempt, cancelled: true }] },
			{ gitInputs, attempts: [{ ...attempt, stage: 'submitted', status: undefined }] },
			{ gitInputs, attempts: [{ ...attempt, status: 300 }] },
			{ gitInputs, attempts: [{ ...attempt, stage: 'transportFailed', status: undefined }] },
			{ attempts: [{ ...attempt, scope: undefined }] },
			{ attempts: [{ ...attempt, purpose: 'summary' }] },
			{ attempts: [{ ...attempt, delegate: 1, scope: { ...scope, sources: ['unknown', 'unknown'] } }] },
			{ attempts: [{ ...attempt, scope: { ...scope, sources: ['included', 'unknown'] } }] },
			{ attempts: [{ ...attempt, scope: { ...scope, sources: ['omitted', 'included'] } }] },
			{ sources: [record.sources[1]], attempts: [{ ...attempt, scope: { ...scope, sources: ['included'] } }] },
		];
		for (const changes of cases) {
			assert.deepEqual(reviewInputCoverage(reload(changes), baseline, [match]).items, [{ ordinal: 1, kind: 'selection', state: 'missing' }]);
		}
		const sources: InputRecord['sources'] = [record.sources[0], { kind: 'image', treatment: 'included', variable: 0 }];
		assert.equal(reviewInputCoverage(reload({ sources }), baseline, []).items[0].state, 'missing');
		assert.equal(reviewInputCoverage(reload({ sources, attempts: [{ ...attempt, images: 1 }] }), baseline, []).items[0].state, 'unverified');
	});

	test('an ambiguous or missing ordinal cannot displace another row or borrow its version', () => {
		const sources: InputRecord['sources'] = [
			record.sources[0], { kind: 'file', treatment: 'included', variable: 2 }, { kind: 'paste', treatment: 'included' },
			...record.sources.slice(1), { kind: 'image', treatment: 'omitted', variable: 2 },
		];
		const input = reload({ sources, gitInputs, attempts: [{ ...attempt, scope: { ...scope, sources: sources.map(source => source.treatment) } }] });
		const { items } = reviewInputCoverage(input, baseline, [match]);
		assert.equal(new Set(items.map(item => item.ordinal)).size, 4);
		assert.deepEqual(items.map(item => item.state), ['same', 'missing', 'missing', 'missing']);
		assert.equal(items[0].ordinal, 1);
	});
});

suite('Read-only turn start review', () => {
	test('matching recorded evidence after restart neither recovers data nor authorizes creation', () => {
		const persisted = readInputRecord(JSON.parse(JSON.stringify(record)), 'session', 'request');
		assert.ok(persisted);
		const before = JSON.stringify(persisted);
		assert.deepEqual(reviewStart(persisted, baseline), { ...same, ...blocked });
		assert.equal(JSON.stringify(persisted), before);
		// Ignored entries are not part of the tracked delta or bound to a source.
		assert.deepEqual(reviewStart(persisted, { ...baseline, ignored: 2 }), { ...same, ...blocked });
	});

	test('an identical commit and tree in another project give no comparable fields', () => {
		assert.deepEqual(reviewStart(record, { ...baseline, repository: 'e'.repeat(64) }), {
			...unknown, ...blocked, repository: 'different',
		});
		assert.deepEqual(reviewStart(record, { ok: false, reason: 'repositoryMismatch' }), {
			...unknown, ...blocked, repository: 'different', currentIssue: 'repositoryMismatch',
		});
	});

	test('tracked file identity is local and independent of portable fingerprints, older records remain unknown', () => {
		const current = { ...baseline, sourceIdentity: 'f'.repeat(64) };
		const persisted = readInputRecord(JSON.parse(JSON.stringify({ ...record, baseline: current })), 'session', 'request');
		assert.ok(persisted);
		assert.deepEqual(reviewStart(persisted, current), { ...same, ...blocked, identity: 'same' });
		assert.deepEqual(reviewStart(persisted, { ...current, sourceIdentity: '0'.repeat(64) }), { ...same, ...blocked, identity: 'different' });
		assert.deepEqual(reviewStart(persisted, { ...current, fingerprint: '1'.repeat(64) }), { ...same, ...blocked, identity: 'same', saved: 'different' });
		assert.deepEqual(reviewStart(persisted, baseline), { ...same, ...blocked });
		assert.deepEqual(reviewStart(record, current), { ...same, ...blocked });
		assert.ok(readInputRecord({ ...record, baseline: { ...current, untracked: 2 } }, 'session', 'request'));
		for (const untracked of [undefined, '2', 0, 1.5, -1, 2049]) {
			assert.equal(readInputRecord({ ...record, baseline: { ...current, untracked } }, 'session', 'request'), undefined);
		}
		for (const invalid of [{ sourceIdentity: undefined }, { sourceIdentity: 'path' }, { sourceIdentity: 'A'.repeat(64) },
			{ sourceIdentity: 0 }, { sourceIdentity: 'f'.repeat(64), contents: 'hidden' }, { contents: 'hidden' }]) {
			assert.equal(readInputRecord({ ...record, baseline: { ...baseline, ...invalid } }, 'session', 'request'), undefined);
		}
	});

	test('moving HEAD changes the basis of the saved delta, but the raw index is still comparable', () => {
		const moved = { ...baseline, commit: 'e'.repeat(40), staged: 0 };
		assert.deepEqual(reviewStart(record, moved), { ...same, ...blocked, commit: 'different', saved: 'unknown' });
		assert.deepEqual(reviewStart(record, { ...moved, index: 'f'.repeat(64), fingerprint: 'e'.repeat(64) }), {
			...same, ...blocked, commit: 'different', index: 'different', saved: 'unknown',
		});
	});

	test('reports independent index and saved changes even when counts match', () => {
		assert.deepEqual(reviewStart(record, { ...baseline, index: 'e'.repeat(64) }), { ...same, ...blocked, index: 'different' });
		assert.deepEqual(reviewStart(record, { ...baseline, fingerprint: 'f'.repeat(64) }), { ...same, ...blocked, saved: 'different' });
		assert.deepEqual(reviewStart(record, { ...baseline, staged: 0, changed: 1 }), { ...same, ...blocked, index: 'unknown', saved: 'unknown' });
		assert.equal(reviewStart(record, { ...baseline, tracked: 3 }).index, 'unknown');
	});

	test('distinguishes missing history, old records without a baseline and malformed evidence', () => {
		const mismatch = readInputRecord(record, 'session', 'other-request');
		assert.deepEqual(reviewStart(mismatch, baseline), { ...unknown, ...blocked, inputs: 'missing', recordedIssue: 'missing' });
		const old = readInputRecord({ ...record, baseline: undefined }, 'session', 'request');
		assert.deepEqual(reviewStart(old, undefined), { ...unknown, ...blocked, recordedIssue: 'missing', currentIssue: 'missing' });
		const invalid = { ...baseline, fingerprint: 'invalid digest' };
		assert.deepEqual(reviewStart({ ...record, baseline: invalid }, { ...baseline, tracked: -1 }), {
			...unknown, ...blocked, recordedIssue: 'invalid', currentIssue: 'invalid',
		});
	});

	test('keeps original and current failures separate and never returns partial matches', () => {
		for (const reason of ['scope', 'untrusted', 'dirty', 'unsafe', 'untracked', 'multiRoot', 'changed', 'cancelled', 'permission'] as const) {
			const failure: TurnBaseline = { ok: false, reason };
			assert.deepEqual(reviewStart(record, failure), { ...unknown, ...blocked, currentIssue: reason });
			assert.deepEqual(reviewStart({ ...record, baseline: failure }, baseline), { ...unknown, ...blocked, recordedIssue: reason });
		}
		assert.deepEqual(reviewStart({ ...record, baseline: { ok: false, reason: 'dirty' } }, { ok: false, reason: 'untrusted' }), {
			...unknown, ...blocked, recordedIssue: 'dirty', currentIssue: 'untrusted',
		});
	});

	test('distinguishes incomplete attempts from complete but unbound input attribution', () => {
		const records: Partial<InputRecord>[] = [
			{ limited: true }, { cancelled: true }, { attempts: [] },
			{ attempts: [{ ...attempt, stage: 'submitted', status: undefined }] },
			{ attempts: [{ ...attempt, status: 403 }] },
			{ attempts: [{ ...attempt, scope: undefined }] },
			{ attempts: [{ ...attempt, scope: { ...scope, sources: ['included', 'unknown'] } }] },
			{ attempts: [{ ...attempt, scope: { ...scope, sources: ['included', 'summary'] } }] },
			{ attempts: [attempt, { ...attempt, sequence: 2, delegate: 1, scope: { ...scope, sources: ['unknown', 'unknown'] } }] },
			{
				sources: [record.sources[0], { ...record.sources[1], treatment: 'truncated' }],
				attempts: [{ ...attempt, scope: { ...scope, sources: ['included', 'truncated'] } }],
			},
		];
		for (const changes of records) {
			const input = readInputRecord({ ...record, ...changes }, 'session', 'request');
			assert.ok(input);
			assert.deepEqual(reviewStart(input, baseline), { ...same, ...blocked, inputs: 'incomplete' });
		}
	});
});
