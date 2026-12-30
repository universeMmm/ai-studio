/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { launchDesktop } from '../desktop.mjs';
import { percentile } from './vectors.mjs';
import { environment } from './metrics.mjs';
import { connect } from './compareDriver.mjs';
import { measureMemory } from './compareMemory.mjs';

const count = 12000, dimensions = 1536, queryCount = 24;
const out = '.build/ai-index-compare', run = randomUUID();
const relative = id => path.join('group-' + Math.floor(id / 1000), 'file-' + String(id).padStart(6, '0') + '.ts');
const source = id => 'export function value' + id + '() {\n  return ' + id + ';\n}';
const write = (name, value) => fs.writeFile(path.join(out, name + '.json'), JSON.stringify(value, null, 2));
const summarize = values => ({ samples: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95), maxMs: Math.max(...values) });

async function prepare(workspace, profile, worker) {
	const hash = createHash('sha256');
	for (let start = 0; start < count; start += 1000) {
		await fs.mkdir(path.dirname(path.join(workspace, relative(start))), { recursive: true });
		for (let batch = start; batch < start + 1000; batch += 50) {
			await Promise.all(Array.from({ length: 50 }, (_, i) => {
				const file = relative(batch + i), content = source(batch + i);
				hash.update(file).update('\0').update(content).update('\0');
				return fs.writeFile(path.join(workspace, file), content);
			}));
		}
	}
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.index.enabled': false, 'ai.index.worker': worker, 'ai.index.maxFiles': count, 'ai.index.maxMemoryMB': 256,
		'ai.index.batchSize': 128, 'ai.index.requestInterval': 0, 'ai.index.include': ['**/*.ts'],
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'workbench.enableExperiments': false, 'workbench.reduceMotion': 'on',
	}));
	return hash.digest('hex');
}

async function measure(worker) {
	const name = worker ? 'worker' : 'foreground';
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'index-compare-'));
	const workspace = path.join(root, 'workspace'), profile = path.join(root, 'profile');
	const arm = { run, worker, count, dimensions, input: [], live: [], idle: [], errors: [], pass: false };
	let app, driver, memory;
	const phase = stage => { arm.stage = stage; memory?.mark(stage); console.log(name + ' / ' + stage); };
	try {
		phase('fixture');
		arm.corpus = await prepare(workspace, profile, worker);
		phase('launch');
		app = await launchDesktop(workspace, profile, path.join(root, 'extensions'), ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server']);
		arm.electron = await app.evaluate(() => process.versions.electron);
		const page = await app.firstWindow();
		page.setDefaultTimeout(60000);
		page.on('pageerror', error => arm.errors.push(error.message));
		page.on('console', msg => { if (msg.text().includes('[AIIndexService]')) { arm.errors.push(msg.text()); } });
		await page.route(/^https?:/, route => route.abort());
		const input = page.locator('.studio-thread:visible .interactive-input-part .monaco-editor[role=code]:visible').last();
		await input.waitFor();
		const win = await app.browserWindow(page);
		await win.evaluate(w => { w.setContentSize(1250, 800); w.show(); w.focus(); });
		await page.bringToFront();
		driver = await page.evaluateHandle(connect, dimensions);
		const snapshot = () => driver.evaluate(d => d.snapshot());
		const search = id => driver.evaluate((d, id) => d.search(id), id);
		const enable = value => driver.evaluate((d, value) => d.enable(value), value);
		async function ready() {
			await page.waitForFunction(d => d.stats().isReady || d.stats().state === 'error', driver, { polling: 50, timeout: 300000 });
			const result = await snapshot();
			assert.equal(result.stats.state, 'idle');
			assert.equal(result.stats.totalFiles, count);
			assert.equal(result.stats.totalChunks, count);
			assert.equal(result.stats.memoryLimited, false);
			assert.equal(result.worker, worker);
			return result;
		}
		assert.equal((await snapshot()).stats.state, 'disabled');
		await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
		memory = await measureMemory(app, win);
		arm.memory = memory.result;
		let typed = '';
		async function type(text) {
			for (const char of text) {
				const start = performance.now();
				await page.keyboard.press(char);
				const sample = await driver.evaluate(d => d.input());
				arm.input.push({ ...sample, wallMs: performance.now() - start });
				typed += char;
				assert.equal(sample.value, char);
				assert.equal(sample.state, 'indexing');
				assert.ok(sample.trusted && Number.isFinite(sample.modelMs));
				assert.equal(sample.text, typed);
				assert.ok(sample.visible.includes(typed), 'Composer did not render ' + typed);
			}
		}
		phase('build');
		const start = performance.now();
		await enable(true);
		for (let i = 0; i < 4; i++) {
			await page.waitForFunction(([d, min]) => d.stats().totalFiles >= min || d.stats().state === 'error', [driver, 1500 + i * 2000], { polling: 50, timeout: 240000 });
			const [result] = await Promise.all([search(2000 + i * 2000), type('abcdefghijklmnopqrstuvwx'.slice(i * 6, i * 6 + 6))]);
			arm.live.push(result);
			assert.equal(result.state, 'indexing');
			assert.ok(result.hits.length);
		}
		arm.build = await ready();
		arm.build.elapsedMs = performance.now() - start;
		assert.equal(arm.build.diagnostics.files, count);
		assert.ok(arm.build.diagnostics.enumerationMs > 0 && arm.build.diagnostics.chunkMs > 0);
		phase('query');
		for (let id = count - queryCount; id < count; id++) {
			const result = await search(id);
			arm.idle.push(result);
			assert.equal(result.state, 'idle');
			assert.equal(result.hits.length, 10);
			assert.equal(result.hits[0].filePath, relative(id));
			assert.ok(result.vectorMs > 0);
			assert.equal(result.fallbacks, 0);
			assert.equal(result.batches > 0, worker);
		}
		arm.query = await snapshot();
		if (worker) {
			assert.ok(arm.query.diagnostics.peakInFlight <= 2);
			assert.ok(arm.query.diagnostics.workerMs > 0 && arm.query.diagnostics.bytesSent >= count * dimensions * 4 * queryCount);
		}
		arm.summary = {
			buildMs: arm.build.elapsedMs, input: summarize(arm.input.map(sample => sample.frameMs)),
			model: summarize(arm.input.map(sample => sample.modelMs)), wall: summarize(arm.input.map(sample => sample.wallMs)),
			query: summarize(arm.idle.map(result => result.elapsedMs)), vector: summarize(arm.idle.map(result => result.vectorMs)),
			transfer: summarize(arm.idle.map(result => result.transferMs)), worker: summarize(arm.idle.map(result => result.workerMs)),
		};
		const last = arm.idle.at(-1);
		if (worker) {
			phase('exit');
			arm.exit = await driver.evaluate((d, id) => d.exitWorker(id), last.id);
			assert.ok(arm.exit.exited && arm.exit.result.batches > 0);
			assert.equal(arm.exit.result.fallbacks, 1);
			assert.deepEqual(arm.exit.result.hits, last.hits);
			assert.equal(arm.exit.restart.restarts, 1);
			assert.equal(arm.exit.restart.fallbacks, 0);
			assert.deepEqual(arm.exit.restart.hits, last.hits);
		}
		phase('cancel');
		arm.cancelQuery = await driver.evaluate(d => d.cancelQuery());
		assert.ok(arm.cancelQuery.rejected && Number.isFinite(arm.cancelQuery.afterAbortMs));
		if (worker) { assert.ok(arm.cancelQuery.batches > 0); }
		await enable(false);
		arm.closed = await snapshot();
		assert.equal(arm.closed.stats.state, 'disabled');
		assert.equal(arm.closed.stats.memoryBytes, 0);
		const revised = source(last.id).replace('return ', 'return /* RECOVERY_MARKER */ ');
		await fs.writeFile(path.join(workspace, relative(last.id)), revised);
		await enable(true);
		await page.waitForFunction(d => d.held(), driver, { polling: 20, timeout: 180000 });
		arm.cancelBuild = await driver.evaluate(d => d.cancelBuild());
		assert.equal(arm.cancelBuild.stats.state, 'cancelled');
		assert.ok(arm.cancelBuild.aborted);
		assert.equal(arm.cancelBuild.before, source(last.id));
		assert.equal(arm.cancelBuild.after, source(last.id));
		phase('resume');
		await driver.evaluate(d => d.restart());
		arm.resumed = await ready();
		assert.equal(await driver.evaluate(d => d.targetText()), revised);
		arm.recovered = await search(last.id);
		assert.ok(arm.recovered.hits[0].content.includes('RECOVERY_MARKER'));
		await enable(false);
		await enable(true);
		arm.reloaded = await ready();
		assert.equal(arm.reloaded.diagnostics.files, arm.resumed.diagnostics.files);
		assert.deepEqual((await search(last.id)).hits, arm.recovered.hits);
		await enable(false);
		assert.equal((await snapshot()).stats.totalFiles, 0);
		assert.ok(arm.memory.electron.all?.peakBytes > 0 && arm.memory.tree.all?.peakBytes > 0, 'Missing process memory samples');
		arm.pass = true;
	} catch (error) {
		arm.failure = error.stack;
		arm.last = await driver?.evaluate(d => d.snapshot()).catch(() => undefined);
		console.error(error);
	} finally {
		await memory?.stop();
		await app?.close().catch(error => { arm.pass = false; arm.errors.push(error.message); });
		await write(name, arm);
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
	return arm;
}

const report = {
	run, count, dimensions, queryCount, environment: environment(), pass: false,
	method: {
		input: 'Trusted keyboard event timestamp to second animation frame, verified against composer model and visible text. Wall includes Playwright.',
		query: '24 completed-index hybrid lookups including first idle query. Four separate live queries use partial snapshots and do not enter ranking parity.',
		stages: 'vectorMs includes IPC and waiting. transferMs covers packing and submission. workerMs covers worker computation. Keyword lookup overlaps.',
		memory: 'Sampled working sets. OS process tree includes external descendants. Electron totals are independent. Shared pages may repeat and short-lived peaks may be missed.',
		provider: 'Deterministic local dense embeddings. Cancellation uses a deliberately late provider reply.',
	},
};
await fs.mkdir(out, { recursive: true });
await write('report', report);
try {
	const foreground = await measure(false);
	const worker = await measure(true);
	for (const [name, arm] of Object.entries({ foreground, worker })) {
		report[name] = { pass: arm.pass, stage: arm.stage, ...arm.summary, peakTreeBytes: arm.memory?.tree.all?.peakBytes, peakElectronBytes: arm.memory?.electron.all?.peakBytes };
	}
	assert.ok(foreground.pass && worker.pass, 'Check per-arm evidence');
	assert.equal(worker.corpus, foreground.corpus);
	assert.deepEqual(worker.idle.map(q => q.hits), foreground.idle.map(q => q.hits));
	assert.deepEqual(worker.recovered.hits, foreground.recovered.hits);
	report.equalRankings = true;
	report.pass = true;
} catch (error) {
	report.failure = error.stack;
	process.exitCode = 1;
} finally {
	await write('report', report);
	console.log(JSON.stringify(report, null, 2));
}
