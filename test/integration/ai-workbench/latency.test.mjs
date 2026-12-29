/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeLatency, measureTool, teamLatencyFixture } from './latency.mjs';
import { latencyMarkdown } from './latencyReport.mjs';
import { sampleDesktopMemory } from './latencyRun.mjs';

const uuid = n => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');

// A deterministic clock and fixed sequence, never a captured desktop baseline.
function fixture(n, { delay = 0, wait = 50, version = 'a', approval = 'automated' } = {}) {
	const startedAt = 25 + wait;
	const endedAt = startedAt + 14 + delay;
	const tool = measureTool({
		name: 'read_file', id: 'read-1', queuedAt: 15, requestedAt: 20, decidedAt: 20 + wait, approval, startedAt, endedAt,
	});
	return {
		schema: 1, runId: uuid(n), series: uuid(900), fixture: 'test-v1', corpus: 'controlled-v1', service: 'synthetic', model: 'test-model',
		revision: { commit: version.repeat(40), dirty: false, build: version.repeat(64) },
		environment: { platform: 'darwin', arch: 'arm64', release: '27', cpu: 'Test CPU', cpus: 8, memoryBytes: 2 ** 33, node: 'v22', electronTarget: '39' },
		samples: [
			{ scenario: 'cold', turn: 'project', metrics: { readyMs: n, rendererWorkingSetBytes: 32 * 1024 ** 2 } },
			{ scenario: 'warm', turn: 'question', tools: [tool], metrics: {
				firstFeedbackMs: 8, firstChunkMs: 10, firstTextMs: 12, replyMs: endedAt + 16, totalMs: endedAt + 18,
			} },
			{ scenario: 'warm', turn: 'skip', tools: [{ id: 'command', name: 'run_command', approval: 'automated', approvalMs: 30 }] },
			{ scenario: 'warm', turn: 'pause', metrics: { pauseMs: 45, pauseHoldMs: 40, resumeMs: 60, reviewReadyMs: 75 } },
			{ scenario: 'warm', turn: 'stop', metrics: { stopMs: 5, totalMs: 10 } },
			{ scenario: 'long', turn: 'stop', metrics: { stopMs: 14, totalMs: 136 } },
		],
	};
}

function row(group, metric, turn, scenario) {
	const matches = group.measurements.filter(item => item.metric === metric && (!turn || item.turn === turn) && (!scenario || item.scenario === scenario));
	assert.equal(matches.length, 1, metric);
	return matches[0];
}

test('nearest-rank P50/P95 and independent scenarios are invariant to input order', () => {
	const reports = Array.from({ length: 20 }, (_, i) => fixture(i + 1));
	const original = structuredClone(reports);
	const result = analyzeLatency(reports);
	assert.deepEqual(reports, original);
	assert.deepEqual(analyzeLatency(reports.toReversed().map(latency => ({ latency }))), result);
	assert.equal(result.groups.length, 1);
	const [group] = result.groups;
	assert.deepEqual(row(group, 'readyMs'), { scenario: 'cold', turn: 'project', metric: 'readyMs', n: 20, p50: 10, p95: 19 });
	assert.equal(row(group, 'stopMs', 'stop', 'warm').p95, 5);
	assert.equal(row(group, 'stopMs', 'stop', 'long').p95, 14);
	assert.equal(row(group, 'rendererWorkingSetBytes').p50, 32 * 1024 ** 2);
	assert.equal(row(group, 'approvalMs', 'skip').p50, 30);
	assert.equal(group.measurements.some(item => item.turn === 'skip' && item.metric === 'runMs'), false);
});

test('injected tool delay moves execution and end-to-end totals without shifting queue, approval or cancellation', () => {
	const original = fixture(1);
	const delayed = fixture(2, { delay: 250, version: 'b' });
	const [group] = analyzeLatency([delayed], [original]).groups;
	assert.equal(group.baseline.revision.commit, original.revision.commit);
	assert.equal(group.revision.commit, delayed.revision.commit);
	for (const metric of ['runMs', 'replyMs', 'totalMs']) {
		const item = row(group, metric, 'question');
		assert.equal(item.deltaP95, 250);
		assert.equal(item.deltaP50, 250);
	}
	for (const metric of ['queueMs', 'approvalMs', 'firstTextMs', 'firstFeedbackMs']) {
		assert.equal(row(group, metric, 'question').deltaP95, 0);
	}
	assert.equal(row(group, 'stopMs', 'stop', 'long').deltaP50, 0);
	assert.equal(row(group, 'runMs').baseline.n, 1);
});

test('approval wait is excluded from both queue and execution, with separate human and scripted calls', () => {
	const [group] = analyzeLatency([fixture(2, { wait: 130 })], [fixture(1)]).groups;
	assert.equal(row(group, 'approvalMs', 'question').deltaP95, 80);
	assert.equal(row(group, 'queueMs').p95, 10);
	assert.equal(row(group, 'queueMs').deltaP95, 0);
	assert.equal(row(group, 'runMs').deltaP50, 0);
	const [mixed] = analyzeLatency([fixture(1), fixture(2, { approval: 'human', wait: 700 })]).groups;
	const approvals = mixed.measurements.filter(item => item.metric === 'approvalMs' && item.turn === 'question');
	assert.deepEqual(approvals.map(item => [item.tool.approval, item.n, item.p95]), [['automated', 1, 50], ['human', 1, 700]]);
});

function series({ start = 1, n = 30, version = 'a', delay = () => 0, approval, wait, service = 'synthetic' } = {}) {
	return Array.from({ length: n }, (_, index) => {
		const sample = fixture(index + start, { version, delay: delay(index), approval, wait });
		sample.service = service;
		sample.samples[0].metrics.readyMs = 20;
		return sample;
	});
}

test('advisory limits use only the matched reference distribution, separate stages and preserve flags under reordering', () => {
	const before = series({ delay: index => index % 3 * 5 });
	const after = series({ start: 101, version: 'b', delay: () => 250 });
	const result = analyzeLatency(after, before);
	assert.deepEqual(result, analyzeLatency(after.toReversed(), before.toReversed()));
	const [group] = result.groups;
	assert.equal(group.review.flagged, 3);
	assert.deepEqual(row(group, 'runMs').review, { status: 'median', limitMs: 30, above: 30 });
	assert.equal(row(group, 'approvalMs', 'question').review.status, 'within');
	assert.equal(row(group, 'queueMs').review.status, 'within');
	assert.equal(row(group, 'stopMs', 'stop', 'long').review.status, 'within');
	assert.equal(row(group, 'rendererWorkingSetBytes').review.status, 'observation');
	assert.match(latencyMarkdown(result), /3 flagged/);
	assert.match(latencyMarkdown(result), /median · 30\/30 above/);
});

test('one outlier, a small population, incomplete captures and lost stages do not generate false passes or regressions', () => {
	const before = series();
	const review = n => analyzeLatency(series({ start: 101, delay: index => index < n ? 200 : 0 }), before).groups[0];
	assert.equal(review(1).review.flagged, 0);
	assert.equal(review(2).review.flagged, 0);
	assert.equal(row(review(3), 'runMs').review.status, 'tail');
	const after = series({ start: 101, n: 19, delay: () => 250 });
	const result = analyzeLatency(after, before);
	assert.equal(row(result.groups[0], 'runMs').review.status, 'insufficient');
	assert.equal(result.groups[0].review.evaluated, 0);
	assert.match(latencyMarkdown(result), /at least 20/);
	const partial = series({ start: 101 });
	delete partial[0].samples[1].metrics.firstFeedbackMs;
	for (const run of partial) { delete run.samples[1].metrics.firstChunkMs; }
	const [group] = analyzeLatency(partial, before).groups;
	assert.equal(row(group, 'firstFeedbackMs').review.status, 'partial');
	assert.deepEqual(group.review.missing, [{ scenario: 'warm', turn: 'question', metric: 'firstChunkMs' }]);
	assert.match(latencyMarkdown({ groups: [group] }), /Missing measurements.*firstChunkMs/);
});

test('approval timing, user holds and live response times never set product gates', () => {
	const human = analyzeLatency(series({ start: 101, approval: 'human', wait: 500 }), series({ approval: 'human' })).groups[0];
	assert.equal(human.review.flagged, 0);
	for (const metric of ['approvalMs', 'replyMs', 'totalMs', 'runMs']) {
		assert.equal(row(human, metric, 'question').review.status, 'observation');
	}
	assert.equal(row(human, 'pauseHoldMs').review.status, 'observation');
	const live = analyzeLatency(series({ start: 101, service: 'live', delay: () => 500 }), series({ service: 'live' }));
	assert.equal(live.groups[0].review.evaluated, 0);
	assert.match(latencyMarkdown(live), /Live observations only/);
});

test('the team fixture requires five consecutive phases that sum to total time', () => {
	const report = fixture(1);
	report.fixture = teamLatencyFixture;
	const metrics = { planRequestMs: 1, assignMembersMs: 2, dispatchResearchMs: 3, collectReportsMs: 4, summarizeMs: 5, totalMs: 15 };
	report.samples = [{ scenario: 'warm', turn: 'two-members-four-workers', metrics }];
	assert.equal(analyzeLatency([report]).groups[0].measurements.length, 6);
	for (const change of [{ collectReportsMs: 1 }, { planRequestMs: undefined }, { totalMs: 16 }, { summarizeMs: -5 }]) {
		assert.throws(() => analyzeLatency([{ ...report, samples: [{ ...report.samples[0], metrics: { ...metrics, ...change } }] }]), /team stages/);
	}
	assert.throws(() => analyzeLatency([{ ...report, fixture: 'workbench-v1' }]));
});

test('invalid tool chronology is never converted to a zero-duration run', () => {
	const call = { name: 'read_file', id: 'one', queuedAt: 5, startedAt: 8, endedAt: 8 };
	assert.equal(measureTool(call).runMs, 0);
	for (const invalid of [{ queuedAt: 10 }, { startedAt: undefined }, { endedAt: 4 },
		{ approval: 'human' }, { requestedAt: 7, decidedAt: 9, approval: 'automated' }, { requestedAt: 7, decidedAt: 6, approval: 'human' }]) {
		assert.throws(() => measureTool({ ...call, ...invalid }), /timestamps/);
	}
});

test('different hardware, service, model, series, corpus and fixture cannot be treated as a common baseline', () => {
	const baseline = fixture(1);
	for (const change of [
		{ service: 'live' }, { service: 'loopback' }, { model: 'other' }, { series: uuid(901) }, { fixture: 'test-v2' }, { corpus: 'small' },
		...Object.entries({ platform: 'linux', arch: 'x64', release: '28', cpus: 12, cpu: 'Other CPU', memoryBytes: 2 ** 34, node: 'v24', electronTarget: '41' })
			.map(([key, value]) => ({ environment: { ...baseline.environment, [key]: value } })),
	]) {
		const candidate = { ...fixture(2), ...change };
		assert.equal(analyzeLatency([baseline, candidate]).groups.length, 2);
		assert.throws(() => analyzeLatency([candidate], [baseline]), /does not match/);
	}
});

test('versioned groups do not mix revisions, duplicate captures or ambiguous references', () => {
	const baseline = fixture(1);
	const changed = fixture(2, { version: 'b' });
	const local = fixture(3);
	local.revision.dirty = true;
	const rebuilt = fixture(4);
	rebuilt.revision.build = 'f'.repeat(64);
	assert.equal(analyzeLatency([baseline, changed, local, rebuilt]).groups.length, 4);
	assert.throws(() => analyzeLatency([baseline, { latency: baseline }]), /Duplicate/);
	assert.throws(() => analyzeLatency([baseline], [baseline]), /Duplicate/);
	assert.throws(() => analyzeLatency([changed], [baseline, local]), /multiple revisions/);
	changed.revision.build = null;
	assert.throws(() => analyzeLatency([changed], [baseline]), /unversioned/);
	assert.equal(analyzeLatency([changed]).groups[0].revision.build, null);
});

test('reject malformed reports, private fields and stale unversioned timings without echoing inputs', () => {
	assert.throws(() => analyzeLatency([]));
	assert.throws(() => analyzeLatency([{ timings: { firstTextMs: 50 } }]), /Legacy timings/);
	assert.throws(() => analyzeLatency([{ latency: fixture(1), pass: false }]), /failed/);
	for (const corrupt of [
		run => run.schema++, run => run.samples = [], run => run.environment.path = '/private/customer',
		run => run.samples.push(run.samples[0]), run => run.samples[0].metrics.readyMs = -1, run => run.samples[0].metrics.readyMs = NaN,
		run => run.samples[0].metrics.readyMs = null, run => run.samples[0].metrics.readyMs = '1', run => run.samples[1].metrics.totalMs = 1,
		run => run.samples[1].tools.push(run.samples[1].tools[0]), run => run.samples[1].tools[0].name = '/private/customer',
		run => run.samples[1].tools[0].approval = undefined, run => run.samples[1].metrics.untrusted = 10,
	]) {
		const input = fixture(9);
		corrupt(input);
		assert.throws(() => analyzeLatency([input]), error => !error.message.includes('/private/customer'));
	}
});

test('working sets use explicit KiB conversion and preserve missing peaks', async () => {
	const app = { evaluate: fn => fn({ app: { getAppMetrics: () => [
		{ type: 'Browser', memory: { workingSetSize: 3 } },
		{ type: 'Tab', memory: { workingSetSize: 7, peakWorkingSetSize: 8 } },
		{ type: 'Tab', memory: { workingSetSize: 5, peakWorkingSetSize: 9 } },
		{ type: 'Utility', memory: { workingSetSize: 999 } },
	] } }) };
	assert.deepEqual(await sampleDesktopMemory(app), { browserWorkingSetBytes: 3072, rendererWorkingSetBytes: 7168, rendererPeakWorkingSetBytes: 9216 });
});

test('local CLI reads raw files, prints explicit synthetic status and refuses current-build claims for fixtures', async t => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-latency-test-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'desktop.json');
	const prior = path.join(dir, 'prior.json');
	await writeFile(file, JSON.stringify({ latency: fixture(2, { version: 'b', delay: 120 }), privateContext: 'do-not-print' }));
	await writeFile(prior, JSON.stringify(fixture(1)));
	const command = fileURLToPath(new URL('../../../scripts/ai-latency.mjs', import.meta.url));
	const invoke = (...args) => spawnSync(process.execPath, [command, ...args], { cwd: dir, encoding: 'utf8' });
	const result = invoke('--baseline', prior, file);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(row(JSON.parse(result.stdout).groups[0], 'runMs').deltaP95, 120);
	const md = invoke('--markdown', '--baseline', prior, file);
	assert.equal(md.status, 0, md.stderr);
	assert.match(md.stdout, /synthetic.*test-model/);
	assert.match(md.stdout, /32\.000/);
	assert.match(md.stdout, /120\.000/);
	assert.doesNotMatch(md.stdout + result.stdout, /do-not-print/);
	assert.equal(invoke('--check-current', file).status, 1);
	assert.equal(invoke(file, file).status, 1);
	assert.equal(invoke().status, 1);
});
