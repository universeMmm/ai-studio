/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DeferredPromise } from '../../../../base/common/async.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IndexStore, type IndexedChunk, type IndexSearchScope } from '../../common/indexStore.js';
import { INDEX_WORKER_MAX_COUNT, INDEX_WORKER_MAX_QUERY_BYTES, type IIndexWorker, scoreIndexBatch } from '../../common/indexWorkerProtocol.js';
import { IndexWorkerScan } from '../../common/indexWorkerScan.js';

const path = '/workspace/example.ts';
const rows = 1024;
const topK = 32;
const budget = 4 * 1024 * 1024;

function vector(...values: number[]): Float32Array {
	// Both inputs are views. Transferring the backing store would also detach the guards.
	const buffer = new Float32Array(258);
	buffer[0] = 123;
	buffer[257] = -123;
	const view = buffer.subarray(1, 257);
	view.set(values);
	return view;
}

async function fixture(count = rows) {
	const query = vector(0.25, -0.3, 0.1);
	const entries: IndexedChunk[] = Array.from({ length: count }, (_, i) => {
		let embedding = vector();
		if (i === count - 1) { embedding.set(query); } // Best hit is in the final batch.
		else if (i === 3) { embedding = query.slice(0, 2); } // Different embedding model.
		else if (i % 128 === 0) { embedding.set([0.2, -0.4, 0.6]); } // Ties across batches.
		else if (i % 128 === 1) { embedding.set([-0.25, 0.3, -0.1]); }
		else if (i % 128 === 2) { embedding[3] = 1; }
		return {
			chunk: { id: String(i), filePath: path, startLine: i + 1, endLine: i + 1, content: 'line ' + i, kind: 'function', name: 'example' },
			embedding,
		};
	});
	const store = new IndexStore();
	await store.replaceFile(path, entries);
	const expected = await store.searchSemantic(query, topK);
	return { store, entries, query, expected };
}

/** Simulate the RPC boundary, including actual ownership transfers in both directions. */
function attach(store: IndexStore, intercept?: (reply: Float64Array) => void | Promise<void>, timeoutMs?: number, maxBytes = budget) {
	const stats = { created: 0, disposed: 0, inFlight: 0, peak: 0, detached: 0, returned: 0, sent: 0 };
	const proxy: IIndexWorker = {
		async $score(generation, batch, query, vectors, count) {
			stats.peak = Math.max(stats.peak, ++stats.inFlight);
			stats.sent += query.byteLength + vectors.byteLength;
			try {
				const input = structuredClone({ query, vectors }, { transfer: [query, vectors] });
				if (!query.byteLength && !vectors.byteLength) { stats.detached++; }
				const result = scoreIndexBatch(generation, batch, input.query, input.vectors, count);
				await intercept?.(new Float64Array(result));
				const reply = structuredClone(result, { transfer: [result] });
				if (!result.byteLength) { stats.returned++; }
				return reply;
			} finally { stats.inFlight--; }
		}
	};
	const worker = new IndexWorkerScan(() => {
		stats.created++;
		return { proxy, dispose: () => { stats.disposed++; } };
	}, maxBytes, timeoutMs);
	store.setSemanticWorker(worker);
	return { worker, stats };
}

function pauseFirstReply() {
	const started = new DeferredPromise<void>();
	const release = new DeferredPromise<void>();
	const intercept = async (reply: Float64Array) => {
		if (reply[0] === 1 && reply[1] === 1) {
			await started.complete();
			await release.p;
		}
	};
	return { started, release, intercept };
}

suite('Index worker vector scans', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('the wire format preserves row positions and rejects malformed or oversized requests', () => {
		const query = new Float32Array([1, 0]).buffer;
		const vectors = new Float32Array([0, 0, 1, 0, 0, 1, -1, 0]).buffer;
		const scores = new Float64Array(scoreIndexBatch(7, 3, query, vectors, 4));
		assert.deepStrictEqual(Array.from(scores.slice(0, 2)), [7, 3]);
		assert.ok(Number.isFinite(scores[2]) && scores[2] >= 0);
		assert.deepStrictEqual(Array.from(scores.slice(3)), [0, 1, 0.5, 1 / 3]);
		assert.throws(() => scoreIndexBatch(-1, 1, query, vectors, 4), RangeError);
		assert.throws(() => scoreIndexBatch(1, 1.5, query, vectors, 4), RangeError);
		assert.throws(() => scoreIndexBatch(1, 1, query, vectors, 3), RangeError);
		const oversized = new ArrayBuffer(INDEX_WORKER_MAX_QUERY_BYTES + 4);
		assert.throws(() => scoreIndexBatch(1, 1, oversized, oversized, 1), RangeError);
		const count = INDEX_WORKER_MAX_COUNT + 1;
		assert.throws(() => scoreIndexBatch(1, 1, query, new ArrayBuffer(query.byteLength * count), count), RangeError);
	});

	test('small scans and a budget below one vector stay on the foreground path', async () => {
		const { store, entries, query, expected } = await fixture(rows - 1);
		try {
			const first = attach(store);
			assert.deepStrictEqual(await store.searchSemantic(query, topK), expected);
			assert.strictEqual(first.stats.created, 0);
			await store.replaceFile(path, [...entries, { ...entries[0], embedding: vector() }]);
			const second = attach(store, undefined, undefined, query.byteLength);
			assert.deepStrictEqual(await store.searchSemantic(query, topK), expected);
			assert.strictEqual(second.stats.created, 0);
		} finally { await store.close(); }
	});

	for (const mode of ['success', 'failure', 'abort']) {
		test('only matching model and language rows are transferred, including during concurrent search and ' + mode, async () => {
			const { store, entries, query, expected } = await fixture();
			const stamp = { mtime: 1, size: 42, hash: 'fixture', embeddingKey: 'A', dimensions: query.length };
			const scope: IndexSearchScope = { embeddingKey: 'A', accepts: file => file.endsWith('.ts') };
			const pause = pauseFirstReply();
			const controller = new AbortController();
			try {
				await store.replaceFile(path, entries, stamp);
				for (const [file, metadata] of [
					['other.ts', { ...stamp, embeddingKey: 'B' }], ['blocked.py', stamp],
					['wrong.ts', { ...stamp, dimensions: query.length + 1 }], ['unmarked.ts', undefined],
				] as const) {
					const chunk = { ...entries[0].chunk, filePath: file, content: file };
					await store.replaceFile(file, [{ chunk, embedding: query.slice() }], metadata);
				}
				const { stats, worker } = attach(store, async reply => {
					await pause.intercept(reply);
					if (mode === 'failure' && reply[0] === 1 && reply[1] === 2) { throw new Error('lost worker'); }
				});
				const first = store.searchSemantic(query, topK, controller.signal, scope);
				await pause.started.p;
				const other = await store.searchSemantic(query, topK, undefined, { ...scope, embeddingKey: 'B' });
				assert.deepStrictEqual(other.map(hit => hit.chunk.filePath), ['other.ts']);
				assert.strictEqual(worker.diagnostics().generation, 1);
				if (mode === 'abort') {
					controller.abort();
					await assert.rejects(first, { name: 'AbortError' });
				} else {
					await pause.release.complete();
					assert.deepStrictEqual(await first, expected);
				}
				assert.strictEqual(worker.diagnostics().fallbacks, mode === 'failure' ? 1 : 0);
				const before = stats.sent;
				assert.deepStrictEqual(await store.searchSemantic(query, topK, undefined, scope), expected);
				// Four queries and 1023 compatible entries, no foreign or mismatched vectors.
				assert.strictEqual(stats.sent - before, (4 + rows - 1) * query.byteLength);
			} finally { await pause.release.complete(); await store.close(); }
		});
	}

	test('out-of-order transfers give exact scores and stable ties without detaching committed views', async () => {
		const { store, entries, query, expected } = await fixture();
		const originals = entries.map(entry => entry.embedding.slice());
		const pause = pauseFirstReply();
		const { worker, stats } = attach(store, pause.intercept);
		try {
			assert.strictEqual(rows * query.byteLength, 1024 * 1024);
			assert.strictEqual(expected.length, 25);
			assert.strictEqual(expected[0].chunk.startLine, rows);
			const pending = store.searchSemantic(query, topK);
			await pause.started.p;
			// Concurrent queries must not add a second queue of transfer buffers.
			assert.deepStrictEqual(await store.searchSemantic(query, 5), expected.slice(0, 5));
			assert.strictEqual(stats.returned, 1);
			await pause.release.complete();
			assert.deepStrictEqual(await pending, expected);
			const metrics = worker.diagnostics();
			assert.strictEqual(metrics.generation, 1);
			assert.strictEqual(metrics.fallbacks, 0);
			assert.strictEqual(metrics.batches, 4);
			assert.strictEqual(metrics.peakInFlight, 2);
			assert.strictEqual(stats.peak, 2);
			assert.strictEqual(stats.detached, metrics.batches);
			assert.strictEqual(stats.returned, metrics.batches);
			assert.strictEqual(metrics.bytesSent, (rows - 1 + metrics.batches) * query.byteLength);
			assert.strictEqual(stats.sent, metrics.bytesSent);
			assert.ok(metrics.transferMs >= 0 && metrics.workerMs >= 0);
			assert.deepStrictEqual(query, vector(0.25, -0.3, 0.1));
			assert.deepStrictEqual(store.getChunks(path).map(entry => entry.embedding), originals);
			assert.deepStrictEqual(await store.searchSemantic(query, 5), expected.slice(0, 5));
			assert.strictEqual(worker.diagnostics().fallbacks, 0);
		} finally { await pause.release.complete(); await store.close(); }
		assert.strictEqual(stats.created, 1);
		assert.strictEqual(stats.disposed, 1);
	});

	for (const fault of ['exit', 'wrong generation', 'wrong batch', 'invalid score', 'timeout']) {
		test(fault + ' discards partial scores, recomputes the entire ranking and restarts on demand', async () => {
			const { store, query, expected } = await fixture();
			const release = new DeferredPromise<void>();
			const { worker, stats } = attach(store, async reply => {
				if (reply[0] !== 1) { return; }
				if (reply[1] === 1) { reply[3] = 1; } // Poison an already accepted result.
				if (reply[1] !== 2) { return; }
				switch (fault) {
					case 'exit': throw new Error('worker exited');
					case 'wrong generation': reply[0]++; break;
					case 'wrong batch': reply[1]--; break;
					case 'invalid score': reply[3] = NaN; break;
					case 'timeout': await release.p; break;
				}
			}, fault === 'timeout' ? 10 : undefined);
			try {
				assert.deepStrictEqual(await store.searchSemantic(query, topK), expected);
				assert.strictEqual(worker.diagnostics().fallbacks, 1);
				assert.strictEqual(stats.disposed, 1);
				assert.strictEqual(stats.created, 1);
				assert.deepStrictEqual(await store.searchSemantic(query, topK), expected);
				assert.strictEqual(worker.diagnostics().generation, 2);
				assert.strictEqual(worker.diagnostics().restarts, 1);
				assert.strictEqual(worker.diagnostics().fallbacks, 1);
				assert.strictEqual(stats.created, 2);
			} finally { await release.complete(); await store.close(); }
		});
	}

	test('abort propagates the original reason without waiting for a reply or falling back', async () => {
		const { store, query, expected } = await fixture();
		const pause = pauseFirstReply();
		const { worker, stats } = attach(store, pause.intercept);
		try {
			const controller = new AbortController();
			const pending = store.searchSemantic(query, topK, controller.signal);
			await pause.started.p;
			const reason = new Error('search cancelled');
			controller.abort(reason);
			await assert.rejects(pending, error => error === reason);
			assert.strictEqual(stats.disposed, 1);
			assert.deepStrictEqual(await store.searchSemantic(query, topK), expected);
			assert.strictEqual(worker.diagnostics().fallbacks, 0);
			assert.strictEqual(worker.diagnostics().restarts, 1);
		} finally { await pause.release.complete(); await store.close(); }
	});

	test('a committed replacement invalidates in-flight scores and the next scan sees only new rows', async () => {
		const { store, entries, query } = await fixture();
		const pause = pauseFirstReply();
		const { worker } = attach(store, pause.intercept);
		try {
			const pending = store.searchSemantic(query, topK);
			await pause.started.p;
			const replacement = entries.map(({ chunk, embedding }) => ({ chunk: { ...chunk, content: 'new' }, embedding }));
			await store.replaceFile(path, replacement);
			await pause.release.complete();
			assert.deepStrictEqual(await pending, []);
			const results = await store.searchSemantic(query, topK);
			assert.strictEqual(results.length, 25);
			assert.ok(results.every(result => result.chunk.content === 'new'));
			assert.strictEqual(worker.diagnostics().generation, 2);
			assert.strictEqual(worker.diagnostics().fallbacks, 0);
		} finally { await pause.release.complete(); await store.close(); }
	});

	test('close discards pending results and prevents a new worker from starting', async () => {
		const { store, query } = await fixture();
		const pause = pauseFirstReply();
		const { worker, stats } = attach(store, pause.intercept);
		try {
			const pending = store.searchSemantic(query, topK);
			await pause.started.p;
			await store.close();
			assert.deepStrictEqual(await pending, []);
			await pause.release.complete();
			assert.deepStrictEqual(await store.searchSemantic(query, topK), []);
			assert.strictEqual(stats.created, 1);
			assert.strictEqual(stats.disposed, 1);
			assert.strictEqual(worker.diagnostics().fallbacks, 0);
		} finally { await pause.release.complete(); await store.close(); }
	});
});
