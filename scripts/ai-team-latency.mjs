/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import '../test/unit/ai/bootstrap.mjs';
import { exerciseTeamProject } from '../.build/test-ai/test/unit/ai/teamProjectFixture.js';
import { analyzeLatency, teamLatencyFixture } from '../test/integration/ai-workbench/latency.mjs';
import { latencyMarkdown } from '../test/integration/ai-workbench/latencyReport.mjs';
import { createLatencyRun, latencyRevision } from '../test/integration/ai-workbench/latencyRun.mjs';

// Same-build stability check. Cross-build comparisons use the standalone
// analyzer with two sets of raw observations from the same machine.
const { values } = parseArgs({ options: { probe: { type: 'boolean' } } });
const count = 30;
const probeMs = values.probe ? 80 : 0;
const seed = createLatencyRun({ fixture: teamLatencyFixture, model: 'openai-anthropic-script', corpus: 'login-research-input-v3' });
assert.ok(seed.revision.commit && seed.revision.build && seed.revision.dirty !== null, 'Missing test build or Git revision');
if (process.env.GITHUB_SHA) { assert.equal(seed.revision.commit, process.env.GITHUB_SHA); }
if (probeMs) { seed.service = 'synthetic'; }
const output = new URL('../.build/ai-team-latency/' + randomUUID() + '/', import.meta.url);
await mkdir(output, { recursive: true });
console.log('Team research observations in ' + fileURLToPath(output));

const reports = { reference: [], candidate: [] };
async function capture(label) {
	const delay = label === 'candidate' ? probeMs : 0;
	const metrics = await exerciseTeamProject('nested dynamic research', delay);
	assert.ok(metrics && Object.values(metrics).every(v => Number.isFinite(v) && v >= 0));
	const sample = { scenario: 'warm', turn: 'two-members-four-workers', metrics };
	const latency = { ...seed, runId: randomUUID(), samples: [sample] };
	const report = { latency, ...(probeMs && { injectedReportDelayMs: delay }) };
	const n = reports[label].push(report);
	await writeFile(new URL(label + '-' + n + '.json', output), JSON.stringify(report) + '\n', { flag: 'wx' });
}

for (let i = 0; i < 3; i++) { await exerciseTeamProject('nested dynamic research'); }
if (probeMs) {
	// Alternate which member of each pair runs first. Otherwise only one
	// group repeatedly runs after a long idle interval.
	for (let i = 0; i < count; i++) {
		await capture(i % 2 ? 'candidate' : 'reference');
		await capture(i % 2 ? 'reference' : 'candidate');
	}
} else {
	for (const label of ['reference', 'candidate']) {
		for (let i = 0; i < count; i++) { await capture(label); }
	}
}
assert.deepEqual(latencyRevision(teamLatencyFixture), seed.revision, 'Build or revision changed mid-sample');
const result = analyzeLatency(reports.candidate, reports.reference);
const markdown = [
	'### Team research · two local providers, four workers',
	'',
	...(probeMs ? ['**Synthetic probe** · held all four replies for ' + probeMs + ' ms after arrival.', ''] : []),
	'Three warm-ups, then ' + (probeMs ? 'counterbalanced pairs' : 'two consecutive batches') + ' in one Node process. Each turn uses a fresh temporary project.',
	'Measured from agent start to completion with request recording enabled, excluding project setup. The five stages are consecutive wall-clock intervals.',
	'The separate index report covers search and reload. This sample does not measure desktop rendering.',
	'',
	latencyMarkdown(result),
].join('\n');
await writeFile(new URL('summary.json', output), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
await writeFile(new URL('summary.md', output), markdown + '\n', { flag: 'wx' });
console.log(markdown);
if (!probeMs && process.env.GITHUB_STEP_SUMMARY) { await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + '\n'); }
const [group] = result.groups;
assert.equal(group.review.evaluated, 6);
if (probeMs) {
	const stages = group.measurements.filter(row => row.metric !== 'totalMs');
	assert.equal(stages.sort((a, b) => b.deltaP50 - a.deltaP50)[0].metric, 'collectReportsMs');
	for (const name of ['collectReportsMs', 'totalMs']) {
		assert.equal(group.measurements.find(row => row.metric === name)?.review.status, 'median', 'Probe was not detected in ' + name);
	}
}
