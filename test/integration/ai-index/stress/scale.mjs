/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { environment } from './metrics.mjs';

// Keep this opt-in experiment independent of the normal four-case release gate.
// Never combine a million dense 4096-dimensional vectors with a live workspace.
const directory = '.build/ai-index-scale';
const runId = randomUUID();
const report = { schema: 1, runId, environment: environment(), combined: false, cases: [], pass: false };
const save = () => fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n');
await fs.mkdir(directory, { recursive: true });
await save();

async function run(count, dimensions = 0) {
	const file = dimensions ? 'native-' + count + '-' + dimensions : 'files-' + count;
	const script = fileURLToPath(new URL(dimensions ? 'scaleNative.mjs' : 'scaleFiles.mjs', import.meta.url));
	const item = { file: file + '.json', count, dimensions, pass: false };
	report.cases.push(item);
	console.log('Scale test / ' + file);
	const started = Date.now();
	const args = ['--expose-gc', script, '--count=' + count];
	if (dimensions) { args.push('--dimensions=' + dimensions); }
	const child = spawn(process.execPath, args, { stdio: 'inherit', env: { ...process.env, INDEX_SCALE_SUITE_ID: runId } });
	try {
		item.exit = await new Promise((resolve, reject) => {
			child.once('error', reject);
			child.once('close', (code, signal) => resolve({ code, signal }));
		});
		item.durationMs = Date.now() - started;
		const result = JSON.parse(await fs.readFile(path.join(directory, item.file), 'utf8'));
		assert.equal(result.suiteId, runId, 'Missing report for current run');
		assert.equal(result.environment.platform, process.platform);
		assert.equal(result.environment.arch, process.arch);
		assert.equal(result.count, count);
		assert.equal(result.dimensions, dimensions);
		assert.ok(!result.smoke && result.pass && item.exit.code === 0 && Object.values(result.checks).every(Boolean));
		const phases = result.phases;
		const queries = dimensions ? phases.query : phases.lookup;
		if (dimensions) {
			assert.ok(result.checks.cleaned && result.checks.queryCancellation && result.checks.mutationRecovered);
			assert.ok(!phases.queryCancel.preCancelled && phases.reloads.every(r => r.stats.totalChunks === count));
		} else {
			assert.ok(result.checks.cleanup && result.checks.watcherAndRefresh && phases.truncation.actualLimit);
			assert.equal(result.reached, count);
			assert.equal(phases.selection.candidates, Math.min(100000, count));
			assert.ok(phases.cancel.afterAbortMs < 300, 'Listing cancellation exceeded 300 ms');
		}
		item.peakRss = dimensions ? result.memory.peakRss : result.memory.maxRSS;
		item.cancelMs = (dimensions ? phases.queryCancel : phases.cancel).afterAbortMs;
		for (const phase of ['cold', 'warm']) {
			const { p50Ms, p95Ms, samplesMs } = queries[phase];
			assert.ok(Number.isFinite(p95Ms) && p95Ms >= p50Ms && p50Ms >= 0 && samplesMs.length >= 3);
			item[phase] = { p50Ms, p95Ms, samples: samplesMs.length };
		}
		item.pass = true;
	} catch (error) {
		item.failure = error.message;
		console.error(file, error.message);
	}
	await save();
	return item.pass;
}

// Don't increase the scale on a path whose smaller control failed.
if (await run(100000, 384)) {
	await run(100000, 4096);
	await run(1000000, 384);
}
if (await run(100000)) { await run(1000000); }
report.pass = report.cases.length === 5 && report.cases.every(entry => entry.pass);
await save();
if (!report.pass) { process.exitCode = 1; }
