/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beginSuite, desktopChecks, evaluateReports, nativeChecks, newReport } from './ci-report.mjs';

// Synthetic inputs exercise the verifier in memory and never write acceptance artifacts.
const checks = names => Object.fromEntries(names.map(name => [name, true]));
const capabilities = {
	...newReport(), ready: true, missing: [],
	checks: checks(['bundledMxc', 'processContainer', 'bwrap', 'socat', 'display', 'seatbelt']),
};
const native = { ...newReport(), capabilityId: capabilities.evidenceId, pass: true, checks: checks(nativeChecks), cancellationMs: 5 };
const desktop = { ...newReport(), capabilityId: capabilities.evidenceId, nativeId: native.evidenceId, pass: true, checks: checks(desktopChecks), electron: '39.8.8' };

test('sandbox verifier requires both suites and all checks', () => {
	assert.equal(evaluateReports(capabilities, native, desktop).pass, true);
	for (const invalid of [undefined, { ...native, pass: false }, { ...native, checks: {} }, { ...native, cancellationMs: null }, { ...native, cancellationMs: 3000 }]) {
		assert.equal(evaluateReports(capabilities, invalid, desktop).pass, false);
	}
	for (const invalid of [undefined, { ...desktop, electron: undefined }, { ...desktop, checks: { ...desktop.checks, perCommandApproval: false } }]) {
		assert.equal(evaluateReports(capabilities, native, invalid).pass, false);
	}
});

test('unsupported host remains blocked even with two successful fixtures', () => {
	const result = evaluateReports({ ...capabilities, ready: false, missing: ['no sandbox'] }, native, desktop);
	assert.equal(result.status, 'blocked');
	assert.equal(result.pass, false);
	assert.deepEqual(result.reasons, ['no sandbox']);
	assert.equal(evaluateReports({ ...capabilities, checks: {} }, native, desktop).status, 'blocked');
});

test('malformed capability lists and desktop version values do not certify a host', () => {
	for (const missing of ['', { length: 0 }, null]) {
		assert.equal(evaluateReports({ ...capabilities, missing }, native, desktop).status, 'blocked');
	}
	for (const electron of [true, {}, [], '   ', 'unknown']) {
		const result = evaluateReports(capabilities, native, { ...desktop, electron });
		assert.equal(result.status, 'failed');
		assert.equal(result.checks.native, true);
		assert.equal(result.checks.desktop, false);
	}
});

test('an interrupted desktop suite names the unconfirmed checks and keeps earlier successes out of the failure list', () => {
	const completed = desktopChecks.slice(0, 3);
	const remaining = desktopChecks.slice(3);
	const result = evaluateReports(capabilities, native, { ...desktop, pass: false, checks: checks(completed), error: 'private fixture path' });
	assert.equal(result.status, 'failed');
	assert.equal(result.checks.desktop, false);
	const reason = result.reasons.join('\n');
	for (const name of remaining) { assert.ok(reason.includes(name), name); }
	for (const name of [...completed, 'private fixture path']) { assert.ok(!reason.includes(name), name); }
});

test('stale, cross-platform and cross-run reports cannot substitute for this job', () => {
	for (const change of [{ generatedAt: '2000-01-01' }, { arch: 'wrong-arch' }, { platform: 'other-os' }, { backend: 'other-backend' }, { commit: 'another-commit' }, { runId: 'other-run' }, { attempt: 'older' }]) {
		assert.equal(evaluateReports(capabilities, native, { ...desktop, ...change }).pass, false);
	}
});

test('the two producers pin the probe and native run when starting, including during a rerun', async () => {
	const reports = new Map([['capabilities.json', capabilities]]);
	const read = async name => reports.get(name);
	const first = { ...native, ...await beginSuite('native', read), pass: true, checks: checks(nativeChecks) };
	assert.equal(first.capabilityId, capabilities.evidenceId);
	reports.set('report.json', first);
	const ipc = { ...await beginSuite('desktop', read), electron: desktop.electron, pass: true, checks: checks(desktopChecks) };
	assert.equal(ipc.capabilityId, capabilities.evidenceId);
	assert.equal(ipc.nativeId, first.evidenceId);
	assert.equal(evaluateReports(capabilities, first, ipc).pass, true);
	const second = { ...first, ...await beginSuite('native', read), pass: true, checks: checks(nativeChecks) };
	reports.set('report.json', second);
	assert.notEqual(second.evidenceId, ipc.nativeId);
	assert.equal(evaluateReports(capabilities, second, ipc).pass, false);
	const repeated = { ...await beginSuite('desktop', read), electron: desktop.electron, pass: true, checks: checks(desktopChecks) };
	assert.equal(evaluateReports(capabilities, second, repeated).pass, true);
	assert.equal(evaluateReports(capabilities, second, { ...repeated, evidenceId: second.evidenceId }).pass, false);
});

test('a new native run cannot certify an earlier desktop run on the same machine', () => {
	const previous = '2000-01-01T00:00:00.000Z';
	const current = '2000-01-02T00:00:00.000Z';
	const report = evaluateReports({ ...capabilities, generatedAt: previous },
		{ ...native, generatedAt: current }, { ...desktop, generatedAt: previous });
	assert.equal(report.checks.native, true);
	assert.equal(report.checks.desktop, false);
	assert.equal(report.pass, false);
});

test('identical timestamps never merge different probe or native runs', () => {
	const generatedAt = '2000-01-01T00:00:00.000Z';
	const probe = { ...capabilities, generatedAt };
	const run = { ...native, generatedAt };
	const ipc = { ...desktop, generatedAt };
	assert.equal(evaluateReports(probe, run, ipc).pass, true);
	const replacement = newReport().evidenceId;
	assert.equal(evaluateReports({ ...probe, evidenceId: replacement }, run, ipc).pass, false);
	assert.equal(evaluateReports(probe, { ...run, evidenceId: replacement }, ipc).pass, false);
	assert.equal(evaluateReports(probe, { ...run, capabilityId: replacement }, ipc).pass, false);
	assert.equal(evaluateReports(probe, run, { ...ipc, capabilityId: replacement }).pass, false);
	assert.equal(evaluateReports(probe, run, { ...ipc, nativeId: replacement }).pass, false);
});

test('missing or malformed links do not promote old results or enter acceptance summaries', () => {
	for (const id of [undefined, null, 1, '', 'private fixture path', 'a'.repeat(36)]) {
		const result = evaluateReports({ ...capabilities, evidenceId: id }, { ...native, capabilityId: id }, { ...desktop, capabilityId: id });
		assert.equal(result.pass, false);
		assert.doesNotMatch(JSON.stringify(result), /private fixture path/);
		assert.equal(evaluateReports(capabilities, { ...native, evidenceId: id }, { ...desktop, nativeId: id }).pass, false);
		assert.equal(evaluateReports(capabilities, native, { ...desktop, evidenceId: id }).pass, false);
	}
});

test('desktop checks remain visible even if the native suite fails independently', () => {
	for (const failed of [undefined, { ...native, pass: false }]) {
		const report = evaluateReports(capabilities, failed, desktop);
		assert.equal(report.pass, false);
		assert.equal(report.checks.desktop, true);
	}
});

test('rechecking historical reports preserves the original evidence times separately from verification', () => {
	const dates = { capabilities: '2000-01-01T00:00:00.000Z', native: '2000-01-01T01:00:00.000Z', desktop: '2000-01-01T02:00:00.000Z' };
	const report = evaluateReports({ ...capabilities, generatedAt: dates.capabilities },
		{ ...native, generatedAt: dates.native }, { ...desktop, generatedAt: dates.desktop });
	assert.equal(report.pass, true);
	assert.deepEqual(report.evidenceGeneratedAt, dates);
	assert.ok(Date.parse(report.generatedAt) > Date.parse(dates.desktop));
});

test('future reports cannot supply capability or test evidence', () => {
	const generatedAt = '9999-01-01T00:00:00.000Z';
	const blocked = evaluateReports({ ...capabilities, generatedAt }, { ...native, generatedAt }, { ...desktop, generatedAt });
	assert.equal(blocked.status, 'blocked');
	assert.equal(blocked.pass, false);
	assert.equal(blocked.evidenceGeneratedAt.capabilities, generatedAt);
	for (const key of ['native', 'desktop']) {
		const result = evaluateReports(capabilities, key === 'native' ? { ...native, generatedAt } : native,
			key === 'desktop' ? { ...desktop, generatedAt } : desktop);
		assert.equal(result.status, 'failed');
		assert.equal(result.pass, false);
		assert.equal(result.checks[key], false);
		assert.equal(result.evidenceGeneratedAt[key], generatedAt);
		assert.match(result.reasons[0], /after verification/);
	}
});

test('missing or malformed timestamps are reported as unavailable', () => {
	const result = evaluateReports(capabilities, undefined, { ...desktop, generatedAt: 'invalid' });
	assert.equal(result.pass, false);
	assert.deepEqual(result.evidenceGeneratedAt, { capabilities: capabilities.generatedAt, native: null, desktop: null });
});

test('an impossible calendar date cannot be normalized into a successful set of reports', () => {
	const generatedAt = '2000-02-31T00:00:00.000Z';
	const result = evaluateReports({ ...capabilities, generatedAt }, { ...native, generatedAt }, { ...desktop, generatedAt });
	assert.equal(result.status, 'blocked');
	assert.deepEqual(result.evidenceGeneratedAt, { capabilities: null, native: null, desktop: null });
});
