/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collect, environment, memory } from './metrics.mjs';
import { percentile, recordFor, vectorFor } from './vectors.mjs';

const { values } = parseArgs({ options: {
	count: { type: 'string' }, dimensions: { type: 'string' }, smoke: { type: 'boolean', default: false },
} });
const count = Number(values.count), dimensions = Number(values.dimensions), smoke = values.smoke;
assert.ok([384, 4096].includes(dimensions) && (smoke
	? Number.isInteger(count) && count >= 256 && count <= 1000
	: count === 100000 || count === 1000000 && dimensions === 384),
'Use --count=100000 --dimensions=384|4096, --count=1000000 --dimensions=384, or --smoke with 256–1000 rows.');
const MiB = 1024 ** 2;
const vectorBytes = count * dimensions * 4;
const directory = '.build/ai-index-scale';
const output = path.join(directory, 'native-' + count + '-' + dimensions + '.json');
const compiled = '.build/test-ai/src/vs/platform/ai/';
const filename = fileURLToPath(import.meta.url);
const limits = {
	indexBytes: 4096 * MiB, oldSpaceMiB: 3072, reserveDiskBytes: 1024 * MiB,
	// Keep the 100k baseline and allow additional paths, maps and metadata above that scale.
	rssGrowthBytes: Math.ceil(vectorBytes * 1.6 + 256 * MiB + Math.max(count - 100000, 0) * 2048),
	releasedExternalBytes: 32 * MiB, queryP95Ms: 2000, queryCancelMs: 150, reloadCancelMs: 200, timeoutMs: 20 * 60000,
};
const availableDisk = async root => {
	const info = await fs.statfs(root);
	return info.bavail * info.bsize;
};
const elapsed = start => performance.now() - start;
const summarize = samplesMs => ({ samplesMs, p50Ms: percentile(samplesMs, .5), p95Ms: percentile(samplesMs, .95) });

// The parent owns cleanup and the last checkpoint even if the native process exits unexpectedly.
async function supervise() {
	const runId = randomUUID();
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-index-scale-'));
	const report = {
		schema: 1, kind: 'native-scale', generatedAt: new Date().toISOString(), runId, count, dimensions, smoke, vectorBytes,
		suiteId: process.env.INDEX_SCALE_SUITE_ID ?? null,
		scope: 'Synthetic dense vectors. Batched SQL fixture, production SQLite reload, mutation and index search. No desktop, source-file enumeration, worker or model.',
		seed: 'vectors.mjs xorshift32, initial state = (rowId + 1) >>> 0', limits, implementation: {}, checks: {}, pass: false,
	};
	const save = async () => {
		const temporary = output + '.' + runId;
		await fs.writeFile(temporary, JSON.stringify(report, null, 2) + '\n');
		await fs.rename(temporary, output);
	};
	try {
		await fs.mkdir(directory, { recursive: true });
		await save();
		report.commit = process.env.GITHUB_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
		for (const name of ['common/indexStore', 'common/indexCancellation', 'node/indexStore']) {
			for (const file of ['src/vs/platform/ai/' + name + '.ts', compiled + name + '.js']) {
				report.implementation[file] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
			}
		}
		for (const name of ['vectors.mjs', 'metrics.mjs', 'scaleNative.mjs']) {
			report.implementation[name] = createHash('sha256').update(await fs.readFile(new URL(name, import.meta.url))).digest('hex');
		}
		const { developmentElectronPath } = await import('../desktop.mjs');
		const electron = await developmentElectronPath();
		const start = performance.now();
		const child = spawn(electron, ['--expose-gc', '--max-old-space-size=' + limits.oldSpaceMiB, filename, ...process.argv.slice(2)], {
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', INDEX_STRESS_RUN_ID: runId, INDEX_SCALE_TEMP: root },
			stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
		});
		const timer = setTimeout(() => { report.timedOut = true; child.kill('SIGKILL'); }, limits.timeoutMs);
		try {
			report.exit = await new Promise((resolve, reject) => {
				child.on('message', checkpoint => {
					if (checkpoint.environment?.stressRunId === runId) { Object.assign(report, checkpoint); }
				});
				child.once('error', reject);
				child.once('close', (code, signal) => resolve({ code, signal }));
			});
		} finally { clearTimeout(timer); }
		report.durationMs = elapsed(start);
		report.checks.completed = !report.timedOut && report.exit.code === 0 && report.stage === 'closed';
	} catch (error) {
		report.failure = error.message;
	} finally {
		try {
			await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			report.checks.cleaned = await fs.stat(root).then(() => false, error => error.code === 'ENOENT');
			report.freeDiskAfterCleanup = await availableDisk(os.tmpdir());
		} catch { report.checks.cleaned = false; }
		report.pass = !!report.checks.completed && !report.failure && Object.values(report.checks).every(Boolean);
		await save();
		console.log(output, report.pass ? 'PASS' : 'FAIL', report.checks, report.failure ?? '');
		if (!report.pass) { process.exitCode = 1; }
	}
}

// Keep this database separate: production initialization trims persisted rows beyond the new budget.
async function budgetProbe(root, open) {
	const size = 8, bytes = 3 * (dimensions * 4 + 1024);
	const put = async (store, i) => {
		const row = recordFor(i, dimensions);
		await store.replaceFile(row.file, row.entries, row.metadata);
	};
	const use = async (budget, action) => {
		const store = await open(root, budget);
		try { await store.initialize(); return await action(store); }
		finally { await store.close(); }
	};
	const first = await use(bytes, async store => {
		await assert.rejects(async () => {
			for (let i = 0; i < size; i++) { await put(store, i); }
		}, /Index memory limit reached/);
		assert.ok(store.memory.limited && store.memory.bytes <= bytes);
		return store.stats.totalFiles;
	});
	assert.ok(first > 0 && first < size);
	const refill = () => use(limits.indexBytes, async store => {
		assert.equal(store.stats.totalFiles, first);
		for (let i = first; i < size; i++) { await put(store, i); }
		assert.equal(store.stats.totalFiles, size);
	});
	await refill();
	const trimmed = await use(bytes, async store => {
		assert.ok(store.memory.limited && store.memory.bytes <= bytes);
		return store.stats.totalFiles;
	});
	assert.equal(trimmed, first);
	await refill();
	const restored = await use(limits.indexBytes, async store => store.stats.totalFiles);
	assert.equal(restored, size);
	return { budgetBytes: bytes, attempted: size, accepted: first, trimmed, restored };
}

async function seed(root, open, progress) {
	// Let the production implementation create its schema. Only bulk fixture writes bypass the store.
	await (await open(root, limits.indexBytes)).close();
	const { default: sqlite3 } = await import('@vscode/sqlite3');
	const file = path.join(root, '.ai-studio', 'index.db');
	const db = await new Promise((resolve, reject) => {
		const connection = new sqlite3.Database(file, error => error ? reject(error) : resolve(connection));
	});
	const run = (sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, error => error ? reject(error) : resolve()));
	const get = sql => new Promise((resolve, reject) => db.get(sql, (error, row) => error ? reject(error) : resolve(row)));
	let written = 0;
	try {
		const stages = [10000, 100000, 250000, 500000, 750000].filter(n => n < count);
		for (const target of [...stages, count]) {
			const start = performance.now();
			const remaining = await availableDisk(root);
			assert.ok(remaining > limits.reserveDiskBytes + (target - written) * (dimensions * 4 + 4096), 'Insufficient disk for next committed stage');
			await run('BEGIN');
			try {
				while (written < target) {
					const length = Math.min(64, target - written), chunks = [], files = [];
					for (let i = 0; i < length; i++) {
						const row = recordFor(written + i, dimensions), { chunk, embedding } = row.entries[0];
						chunks.push(chunk.id, row.file, chunk.startLine, chunk.endLine, chunk.content, chunk.kind, chunk.name, Buffer.from(embedding.buffer));
						files.push(row.file, JSON.stringify(row.metadata));
					}
					await run('INSERT INTO chunks (id,file_path,start_line,end_line,content,kind,name,embedding) VALUES ' + Array(length).fill('(?,?,?,?,?,?,?,?)').join(','), chunks);
					await run('INSERT INTO index_files (file_path,metadata) VALUES ' + Array(length).fill('(?,?)').join(','), files);
					written += length;
				}
				await run('COMMIT');
			} catch (error) { await run('ROLLBACK').catch(() => {}); throw error; }
			const totals = await get('SELECT (SELECT COUNT(*) FROM chunks) AS vectors, (SELECT COUNT(*) FROM index_files) AS files');
			assert.equal(totals.files, target);
			assert.equal(totals.vectors, target);
			progress({ ...totals, durationMs: elapsed(start), databaseBytes: (await fs.stat(file)).size, freeDiskBytes: await availableDisk(root), memory: memory() });
		}
	} finally { await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve())); }
}

async function cancellation(store, reload) {
	const controller = new AbortController();
	const query = reload ? undefined : vectorFor(count - 7, dimensions);
	let requested, timer;
	const abort = () => { requested = performance.now(); controller.abort(); };
	const start = performance.now();
	// Tiny smoke queries may finish in one event-loop turn. They only check pre-cancel handling.
	if (!reload) { if (smoke) { abort(); } else { timer = setTimeout(abort, 10); } }
	try {
		await assert.rejects(reload ? store.initialize(controller.signal, abort) : store.searchSemantic(query, 10, controller.signal), { name: 'AbortError' });
	} finally { clearTimeout(timer); }
	const end = performance.now();
	assert.ok(requested !== undefined);
	return { totalMs: end - start, afterAbortMs: end - requested, loaded: store.stats.totalFiles, preCancelled: !reload && smoke };
}

async function measure(root) {
	const report = {
		environment: { ...environment(), cpu: os.cpus()[0]?.model, freeMemoryBytes: os.freemem(), freeDiskBytes: await availableDisk(root) },
		phases: { commits: [], reloads: [] }, memory: { before: memory(), peakRss: 0 }, checks: {},
	};
	const { phases, checks } = report;
	const sample = () => { report.memory.peakRss = Math.max(report.memory.peakRss, process.memoryUsage.rss()); };
	const checkpoint = stage => {
		report.stage = stage;
		sample();
		report.memory.peakRss = Math.max(report.memory.peakRss, process.resourceUsage().maxRSS * 1024);
		process.send(report);
		console.log('Native scale:', stage, Math.round(report.memory.peakRss / MiB), 'MiB peak');
	};
	const timer = setInterval(sample, 10);
	let store;
	try {
		checkpoint('preflight');
		assert.ok(globalThis.gc && process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1');
		assert.ok(os.totalmem() > 2 * limits.rssGrowthBytes, 'Insufficient RAM for the configured peak budget');
		const { createNodeIndexStore: open } = await import(new URL('../../../../' + compiled + 'node/indexStore.js', import.meta.url));
		phases.budget = await budgetProbe(path.join(root, 'budget'), open);
		checks.budgetAndRecovery = true;
		checkpoint('seeding');
		await seed(root, open, commit => {
			phases.commits.push(commit);
			checkpoint('committed-' + commit.vectors);
		});
		checks.persisted = phases.commits.at(-1).vectors === count;
		await collect();
		store = await open(root, limits.indexBytes);
		phases.reloadCancel = await cancellation(store, true);
		checks.reloadCancellation = phases.reloadCancel.loaded >= 128 && phases.reloadCancel.loaded < count && phases.reloadCancel.afterAbortMs < limits.reloadCancelMs;
		await store.close(); await collect();
		checkpoint('reload-cancelled');

		const cold = [], warm = [];
		const marker = recordFor(count - 1, dimensions), updatedSeed = count + 11;
		marker.metadata.hash = 'production-write';
		marker.entries[0].chunk.content += '\n// production-write';
		marker.entries[0].embedding = vectorFor(updatedSeed, dimensions);
		for (let round = 0; round < 3; round++) {
			checkpoint('opening-' + (round + 1));
			const start = performance.now();
			store = await open(root, limits.indexBytes);
			await store.initialize(undefined, () => {
				const loaded = store.stats.totalFiles;
				if (loaded % 128000 === 0) { checkpoint('loaded-' + loaded); }
			});
			const reload = { durationMs: elapsed(start), stats: store.stats, budget: store.memory, memory: memory(), queries: [] };
			phases.reloads.push(reload);
			assert.equal(reload.stats.totalFiles, count);
			assert.equal(reload.stats.totalChunks, count);
			assert.ok(!store.memory.limited && store.memory.bytes <= limits.indexBytes);
			if (round > 0) {
				assert.equal(store.getMetadata(marker.file)?.hash, marker.metadata.hash);
				assert.equal(store.getChunks(marker.file)[0].chunk.content, marker.entries[0].chunk.content);
				assert.deepEqual(store.getChunks(marker.file)[0].embedding, marker.entries[0].embedding);
				checks.mutationRecovered = true;
			}
			for (let j = 0; j < 4; j++) {
				const updated = round > 0 && j === 3;
				const id = updated ? count - 1 : j === 0 ? [count - 7, Math.floor(count / 2), 0][round] : ((round * 3 + j) * 7919) % (count - 1);
				const seed = updated ? updatedSeed : id;
				const query = vectorFor(seed, dimensions);
				const started = performance.now();
				const hits = await store.searchSemantic(query, 10);
				const durationMs = elapsed(started);
				assert.equal(hits[0]?.chunk.filePath, recordFor(id, dimensions).file);
				reload.queries.push({ id, seed, durationMs, top1Score: hits[0].score });
				(j ? warm : cold).push(durationMs);
			}
			if (round === 0) {
				phases.queryCancel = await cancellation(store, false);
				checks[smoke ? 'preCancelledSmoke' : 'queryCancellation'] = phases.queryCancel.totalMs < limits.queryCancelMs;
				await store.replaceFile(marker.file, marker.entries, marker.metadata);
			}
			await store.close(); await collect();
			reload.closed = memory();
			assert.equal(store.memory.bytes, 0);
			checkpoint('closed-' + (round + 1));
		}
		phases.query = {
			method: 'First search after each full store reopen vs three subsequent searches. OS page cache retained. Nearest-rank percentiles.',
			cold: summarize(cold), warm: summarize(warm),
		};
		checks.exactSelfMatch = cold.length === 3 && warm.length === 9;
		checks.queryLatency = Math.max(phases.query.cold.p95Ms, phases.query.warm.p95Ms) < limits.queryP95Ms;
		checks.released = phases.reloads.every(r => r.closed.external < report.memory.before.external + limits.releasedExternalBytes);
		report.memory.peakRss = Math.max(report.memory.peakRss, process.resourceUsage().maxRSS * 1024);
		checks.peak = report.memory.peakRss < report.memory.before.rss + limits.rssGrowthBytes;
		checkpoint('closed');
	} catch (error) {
		report.failure = error.message.replaceAll(root, '<fixture>');
		checkpoint('failed-after-' + report.stage);
		process.exitCode = 1;
	} finally {
		clearInterval(timer);
		await store?.close();
	}
}

if (process.versions.electron) {
	assert.ok(process.env.ELECTRON_RUN_AS_NODE === '1' && process.connected && process.env.INDEX_SCALE_TEMP);
	await measure(process.env.INDEX_SCALE_TEMP);
} else {
	await supervise();
}
