/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { environment, memory } from './metrics.mjs';
import { percentile } from './vectors.mjs';

const { values } = parseArgs({ options: { count: { type: 'string', default: '100000' } } });
const count = Number(values.count);
assert.ok(Number.isSafeInteger(count) && count >= 2 && count <= 1_000_000, 'Use --count=100000 or --count=1000000, smaller counts for smoke tests');
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const output = path.join(repo, '.build/ai-index-scale'), result = path.join(output, 'files-' + count + '.json');
const run = promisify(execFile);
const mib = 1024 * 1024, group = 1000, seed = 0x51a1;
const report = {
	kind: 'files-only', count, seed, created: 0, vectorCount: 0, dimensions: 0, pass: false,
	suiteId: process.env.INDEX_SCALE_SUITE_ID ?? null, generatedAt: new Date().toISOString(),
	environment: { ...environment(), release: os.release(), cpu: os.cpus()[0]?.model, before: memory() },
	scope: {
		enumeration: 'Node listIndexFiles and bundled rg. IndexBuilder runs through candidate selection with a test adapter at processFiles. No desktop or embeddings.',
		query: '24 deterministic path lookups. Cold starts rg for the containing directory. Warm uses the resident IndexSiblings tree. OS caches are not flushed.',
		watcher: 'Production ParcelWatcher recursively watches the populated root. Single-file operations, not a burst workload.',
		budget: 'Real IndexStore with deterministic metadata only, no vectors or persistent database. Reload is a fresh filesystem listing.',
		memory: 'Node process max RSS including native watcher. Excludes short-lived rg children.',
	},
	stages: [], phases: {}, checks: {},
};
const save = () => fs.writeFile(result, JSON.stringify(report, null, 2));
const ms = start => performance.now() - start;
const stats = samplesMs => ({ samplesMs, p50Ms: percentile(samplesMs, .5), p95Ms: percentile(samplesMs, .95) });
const source = id => 'export const value' + id + ' = ' + id + ';\n';
let root, tree, watcher, builder, stage = 'setup';
const directory = id => path.join(tree, 'g' + String(Math.floor(id / group)).padStart(4, '0'));
const file = id => path.join(directory(id), 'f' + String(id).padStart(6, '0') + '.ts');
const phase = name => { stage = name; console.log('Index files / ' + name); };
async function disk() {
	const { bavail, bsize, ffree } = await fs.statfs(root);
	return { freeBytes: bavail * bsize, blockSize: bsize, freeInodes: ffree };
}

async function generate(target) {
	const before = await disk(), start = performance.now();
	const part = { target, before };
	report.stages.push(part);
	// Leave headroom for reporting and cleanup. Record the highest completed
	// stage even when the next one cannot fit on this host.
	const more = target - report.created;
	part.estimatedMinimumBytes = more * before.blockSize;
	if (before.freeBytes < part.estimatedMinimumBytes + 128 * mib || before.freeInodes > 0 && before.freeInodes < more + Math.ceil(more / group)) {
		throw Object.assign(new Error('Insufficient fixture space'), { code: 'ENOSPC' });
	}
	while (report.created < target) {
		const first = report.created;
		if (first % group === 0) { await fs.mkdir(directory(first), { recursive: true }); }
		const batch = Math.min(64, target - first, group - first % group);
		const results = await Promise.allSettled(Array.from({ length: batch }, async (_, i) => {
			await fs.writeFile(file(first + i), source(first + i), { flag: 'wx' });
			report.created++;
		}));
		const failure = results.find(item => item.status === 'rejected');
		if (failure) { throw failure.reason; }
	}
	part.generateMs = ms(start);
	part.after = await disk();
	return part;
}

async function watchFiles(ParcelWatcher, types, snapshot, signal, ids) {
	const start = performance.now();
	watcher = new ParcelWatcher();
	const data = report.phases.watch = { errors: 0, editEvents: { UPDATED: 0, ADDED: 0 } };
	watcher.onDidError(event => {
		data.errors++;
		data.lastError = event.error.replaceAll(root, '<fixture>');
	});
	await watcher.watch([{ path: root, recursive: true, excludes: [] }]);
	const instances = [...watcher.watchers];
	assert.equal(instances.length, 1);
	await instances[0].ready;
	assert.ok(!instances[0].failed, data.lastError);
	data.readyMs = ms(start);
	async function change(id, type, action) {
		const target = file(id), start = performance.now();
		const observed = [];
		let timer, listener;
		const seen = new Promise((resolve, reject) => {
			timer = setTimeout(() => reject(new Error('Missing ' + types[type] + ' for ' + id + ', observed ' + observed.join(','))), 10000);
			listener = watcher.onDidChangeFile(events => {
				for (const e of events) {
					if (observed.length < 10) { observed.push(types[e.type] + ' ' + path.relative(root, e.resource.fsPath)); }
				}
				// FSEvents can report the first edit to a pre-existing file as
				// ADDED. AIIndexService reindexes both kinds. Preserve the split.
				const event = events.find(e => e.resource.fsPath === target && (e.type === type
					|| type === types.UPDATED && process.platform === 'darwin' && e.type === types.ADDED));
				if (event) { resolve({ duration: ms(start), actual: event.type }); }
			});
		});
		try {
			const [{ duration, actual }] = await Promise.all([seen, action(target)]);
			if (type === types.UPDATED) { data.editEvents[types[actual]]++; }
			await nextTick(); // Never unsubscribe inside the native callback.
			return duration;
		} finally { clearTimeout(timer); listener.dispose(); }
	}
	const updates = [];
	for (const id of ids.filter((_, index) => index % 2 === 0)) {
		const before = await fs.stat(file(id));
		for (let i = 0; i < 2; i++) { updates.push(await change(id, types.UPDATED, target => fs.appendFile(target, '// edit\n'))); }
		assert.equal((await fs.stat(file(id))).size, before.size + 16);
	}
	data.updates = stats(updates);
	assert.ok(data.editEvents.UPDATED > 0);
	const refresh = () => snapshot.refresh(new Set([directory(0)]), [], signal);
	data.deleteMs = await change(0, types.DELETED, target => fs.unlink(target));
	assert.ok(await refresh() && !snapshot.has(file(0)));
	data.createMs = await change(0, types.ADDED, target => fs.writeFile(target, source(0), { flag: 'wx' }));
	assert.ok(await refresh() && snapshot.has(file(0)));
	await watcher.stop();
	assert.equal([...watcher.watchers].length, 0);
	watcher.dispose(); watcher = undefined;
	assert.equal(data.errors, 0);
	report.checks.watcherAndRefresh = true;
}

async function rejectLongList(limit, rgDiskPath) {
	const actual = count >= 100000;
	const test = report.phases.truncation = { actualLimit: actual, limitBytes: limit };
	let moved;
	if (actual) {
		// Grow every relative path with one directory rename. This exercises the
		// actual maxBuffer without generating any extra files or duplicating paths.
		const segments = Math.ceil(limit / count / 140);
		const parent = path.join(root, ...Array(segments).fill('x'.repeat(140)));
		await fs.mkdir(parent, { recursive: true });
		moved = path.join(parent, 'tree');
		await fs.rename(tree, moved);
		test.minimumListingBytes = segments * 140 * count;
	} else {
		// Smoke tests use the real rg with a reduced buffer and exercise the
		// renderer's truncated-output flag. Never claim a 64 MiB run for this.
		assert.equal(globalThis.vscode, undefined);
		const binary = await rgDiskPath();
		test.smokeBufferBytes = Math.min(1024, count * 8);
		globalThis.vscode = { ipcRenderer: { async invoke(channel, request) {
			assert.equal(channel, 'vscode:ai-studio:exec');
			assert.equal(request.maxBuffer, limit);
			await assert.rejects(run(binary, request.args, { cwd: root, maxBuffer: test.smokeBufferBytes }), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
			return { stdout: '', stderr: '', stdoutTruncated: true, exitCode: 0 };
		} } };
	}
	const start = performance.now();
	try {
		await assert.rejects(builder.fullIndex(), error => actual
			? error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.message.includes('stdout')
			: error.message === 'ripgrep output limit exceeded');
		test.durationMs = ms(start);
	} finally {
		if (actual) { await fs.rename(moved, tree); }
		else { delete globalThis.vscode; }
	}
}

async function capacity({ IndexBuilder, IndexStore, IndexMemoryLimitError, getIndexOptions, INDEX_FILE_LIST_LIMIT, rgDiskPath }) {
	// Use the production settings clamp, root filtering, cooperative sorting and
	// pruning. Stop at the handoff to file content processing and embeddings.
	const optionsFor = maxFiles => getIndexOptions({
		getValue: key => ({ 'ai.index.maxFiles': maxFiles, 'ai.index.include': ['**/*.ts'], 'ai.index.maxMemoryMB': 16 })[key],
		inspect: () => ({}),
	}, root);
	const options = optionsFor(1000000);
	const limit = count >= 100000 ? options.maxMemoryMB * mib : 4096;
	const store = new IndexStore(undefined, undefined, limit);
	builder = new IndexBuilder(root, options, () => {});
	builder.store = store;
	builder.initialized = true;
	let selected;
	builder.processFiles = async files => { selected = files; };
	const metadata = id => ({ hash: String(id), mtime: 1, size: Buffer.byteLength(source(id)), text: source(id), embeddingKey: 'metadata-only' });
	const stale = path.join(root, 'stale.ts');
	await store.replaceFile(stale, [], metadata(-1));
	await store.replaceFile(file(0), [], metadata(0));
	const preserved = () => assert.ok(store.getMetadata(stale) && store.getMetadata(file(0)) && !selected);
	phase('truncation');
	await rejectLongList(INDEX_FILE_LIST_LIMIT, rgDiskPath);
	preserved();
	report.checks.truncatedListPreservesPrevious = true;

	phase('cancel');
	const start = performance.now();
	const scan = builder.fullIndex();
	let abortAt;
	const timer = setTimeout(() => { abortAt = performance.now(); builder.cancel(); }, 1);
	try { await assert.rejects(scan, { name: 'AbortError' }); }
	finally { clearTimeout(timer); }
	report.phases.cancel = { totalMs: ms(start), afterAbortMs: ms(abortAt) };
	assert.ok(Number.isFinite(report.phases.cancel.afterAbortMs));
	preserved();
	report.checks.cancelledListPreservesPrevious = true;

	phase('resume');
	builder.resume();
	const resumed = performance.now();
	await builder.fullIndex();
	const data = report.phases.selection = {
		durationMs: ms(resumed), cap: options.maxFiles, candidates: builder.candidateCount, limited: builder.progress.limited,
	};
	assert.equal(data.cap, 100000);
	assert.equal(data.candidates, Math.min(count, data.cap));
	assert.equal(data.limited, count > data.cap);
	assert.ok(!store.getMetadata(stale) && store.getMetadata(file(0)));
	assert.equal(selected[0], file(0));
	assert.equal(selected.at(-1), file(data.candidates - 1));
	report.checks.boundedSelectionAndPruning = true;
	let inserted = 1;
	for (; inserted < selected.length; inserted++) {
		try { await store.replaceFile(selected[inserted], [], metadata(inserted)); }
		catch (error) { if (!(error instanceof IndexMemoryLimitError)) { throw error; } break; }
	}
	if (!store.memory.limited) {
		await assert.rejects(store.replaceFile(file(0), [], { ...metadata(0), text: 'x'.repeat(limit) }), IndexMemoryLimitError);
		assert.equal(store.getMetadata(file(0)).text, source(0));
	}
	report.phases.metadataBudget = { ...store.memory, inserted };
	assert.ok(store.memory.limited && store.memory.bytes <= limit);
	await store.close();
	assert.equal(store.memory.bytes, 0);
	report.checks.metadataLimitAndClose = true;
}

await fs.mkdir(output, { recursive: true });
try {
	const modules = [
		'platform/ai/browser/indexSiblings', 'platform/ai/browser/indexRipgrep', 'platform/ai/browser/indexBuilder', 'platform/ai/browser/indexOptions',
		'platform/ai/common/indexLimits', 'platform/ai/common/indexStore', 'platform/files/node/watcher/parcel/parcelWatcher',
		'platform/files/common/files', 'base/node/ripgrep',
	].map(name => new URL('../../../../out/vs/' + name + '.js', import.meta.url));
	const lib = Object.assign({}, ...await Promise.all(modules.map(url => import(url.href))));
	const hash = createHash('sha256');
	for (const url of [...modules, import.meta.url]) { hash.update(await fs.readFile(new URL(url))); }
	report.environment.codeHash = hash.digest('hex');
	report.environment.commit ??= (await run('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-index-scale-')));
	tree = path.join(root, 'tree');
	const signal = new AbortController().signal;
	const steps = [1000, 10000, 100000, 250000, 500000, 750000].filter(n => n < count);
	for (const target of [...steps, count]) {
		phase('create-' + target);
		const part = await generate(target);
		const seen = new Uint8Array(target);
		let visited = 0;
		const begin = performance.now();
		await lib.listIndexFiles(root, [], signal, item => {
			const id = Number(path.basename(item).slice(1, 7));
			assert.ok(id < target && !seen[id] && item === file(id));
			seen[id] = 1;
			visited++;
		});
		part.enumerationMs = ms(begin);
		part.visited = visited;
		part.listingBytes = target * (Buffer.byteLength('./' + path.relative(root, file(0))) + 1);
		part.memory = memory();
		assert.equal(visited, target);
		report.reached = target;
		await save();
	}
	report.checks.uniqueFiles = true;
	phase('catalog');
	const start = performance.now();
	let snapshot = await lib.IndexSiblings.read(root, [], () => false, signal);
	report.phases.catalog = { durationMs: ms(start), memory: memory() };
	const ids = Array.from({ length: 24 }, (_, index) => (seed + Math.floor(count * index / 24)) % count);
	const cold = [], warm = [];
	for (const id of ids) {
		const target = file(id);
		let hit = false;
		let since = performance.now();
		await lib.listIndexFiles(root, [], signal, item => { if (item === target) { hit = true; } }, new Set([directory(id)]));
		cold.push(ms(since));
		assert.ok(hit);
		since = performance.now();
		const cached = snapshot.has(target);
		warm.push(ms(since));
		assert.ok(cached);
	}
	report.phases.lookup = { cold: stats(cold), warm: stats(warm) };
	report.checks.lookups = true;
	phase('watch');
	await watchFiles(lib.ParcelWatcher, lib.FileChangeType, snapshot, signal, ids);
	snapshot = undefined;
	globalThis.gc?.();
	await capacity(lib);
} catch (error) {
	report.failure = { stage, code: error.code ?? error.name, message: error.message.replaceAll(root ?? '\0', '<fixture>') };
} finally {
	phase('cleanup');
	const start = performance.now();
	try {
		if (watcher) { await watcher.stop(); watcher.dispose(); }
		builder?.dispose();
		await builder?.getStore()?.close();
	} catch (error) { report.closeFailure = error.code ?? error.name; }
	if (root) {
		try {
			report.beforeCleanup = await disk();
			// Bound rm's recursive fan-out even on the million-file tier.
			for (const name of await fs.readdir(tree).catch(() => [])) {
				await fs.rm(path.join(tree, name), { recursive: true, force: true, maxRetries: 3 });
			}
			await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
			await assert.rejects(fs.stat(root), { code: 'ENOENT' });
			report.checks.cleanup = true;
		} catch (error) { report.cleanupFailure = error.code ?? error.name; }
	}
	report.phases.cleanup = { durationMs: ms(start) };
	report.memory = memory();
	report.pass = !report.failure && !report.closeFailure && !report.cleanupFailure && report.checks.cleanup === true;
	if (!report.pass) { process.exitCode = 1; }
	await save();
	console.log(JSON.stringify({ count, reached: report.reached, checks: report.checks, failure: report.failure, pass: report.pass }, null, 2));
}
