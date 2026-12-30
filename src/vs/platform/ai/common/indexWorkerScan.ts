/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IDisposable } from '../../../base/common/lifecycle.js';
import { abortable, yieldIndexTask } from './indexCancellation.js';
import type { IndexedChunk } from './indexStore.js';
import { INDEX_WORKER_MAX_COUNT, INDEX_WORKER_MAX_QUERY_BYTES, INDEX_WORKER_MAX_VECTOR_BYTES, type IIndexWorker } from './indexWorkerProtocol.js';

interface Client extends IDisposable {
	readonly proxy: IIndexWorker;
}

interface ScoredChunk {
	readonly entry: IndexedChunk;
	readonly score: number;
}

interface Batch {
	readonly number: number;
	readonly entries: IndexedChunk[];
	readonly result: Promise<ArrayBuffer>;
}

export function emptyWorkerMetrics() {
	return { generation: 0, batches: 0, workerMs: 0, transferMs: 0, bytesSent: 0, peakInFlight: 0, fallbacks: 0, restarts: 0 };
}

/**
 * The store remains the sole owner of committed vectors. Two bounded transfer
 * buffers overlap packing and scoring. A short reply contains only scores, in
 * input order, so equal scores have exactly the same priority as in the store.
 */
export class IndexWorkerScan implements IDisposable {
	private readonly metrics = emptyWorkerMetrics();
	private client?: Client;
	private active?: AbortController;
	private closed = false;
	private started = false;

	constructor(
		private readonly create: () => Client,
		private readonly maxBytes: number,
		private readonly timeoutMs = 3000,
	) { }

	diagnostics() { return { ...this.metrics }; }

	private terminate(): void {
		this.client?.dispose();
		this.client = undefined;
	}

	dispose(): void {
		this.closed = true;
		this.active?.abort();
		this.terminate();
	}

	/** undefined requests a complete foreground scan. Never merge a partial ranking. */
	async search(files: Iterable<IndexedChunk[]>, query: Float32Array, topK: number, current: () => boolean, signal?: AbortSignal): Promise<ScoredChunk[] | undefined> {
		if (this.closed) { return []; }
		// A concurrent search must not create an unbounded queue of transferred buffers.
		if (this.active || !query.byteLength || query.byteLength > INDEX_WORKER_MAX_QUERY_BYTES) { return undefined; }
		const budget = Math.min(INDEX_WORKER_MAX_VECTOR_BYTES, Math.floor(this.maxBytes / 16));
		const capacity = Math.min(INDEX_WORKER_MAX_COUNT, Math.floor(budget / query.byteLength));
		if (capacity < 1) { return undefined; }
		const controller = this.active = new AbortController();
		const cancellation = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
		const generation = ++this.metrics.generation;
		const pending: Batch[] = [];
		const best: ScoredChunk[] = [];
		let number = 0;
		const drain = async () => {
			const batch = pending.shift()!;
			const timer = setTimeout(() => controller.abort(), this.timeoutMs);
			let buffer: ArrayBuffer;
			try { buffer = await abortable(batch.result, cancellation); }
			finally { clearTimeout(timer); }
			const scores = new Float64Array(buffer);
			if (scores.length !== batch.entries.length + 3 || scores[0] !== generation || scores[1] !== batch.number
				|| !Number.isFinite(scores[2]) || scores[2] < 0) { throw new Error('Invalid index batch'); }
			this.metrics.workerMs += scores[2];
			for (let i = 0; i < batch.entries.length; i++) {
				const score = scores[i + 3];
				if (!Number.isFinite(score) || score < 0 || score > 1) { throw new Error('Invalid index score'); }
				if (score && (best.length < topK || score > best[best.length - 1].score)) {
					best.push({ entry: batch.entries[i], score });
					best.sort((a, b) => b.score - a.score);
					if (best.length > topK) { best.pop(); }
				}
			}
		};
		try {
			cancellation.throwIfAborted();
			if (!this.client) {
				this.client = this.create();
				if (this.started) { this.metrics.restarts++; }
				this.started = true;
			}
			const client = this.client;
			const send = (entries: IndexedChunk[]) => {
				const start = performance.now();
				const packed = new Float32Array(entries.length * query.length);
				for (let i = 0; i < entries.length; i++) { packed.set(entries[i].embedding, i * query.length); }
				const result = client.proxy.$score(generation, ++number, query.slice().buffer, packed.buffer, entries.length);
				// A later batch can reject before the oldest is consumed.
				void result.catch(() => { });
				pending.push({ number, entries, result });
				this.metrics.batches++;
				this.metrics.bytesSent += entries.length * query.byteLength + query.byteLength;
				this.metrics.peakInFlight = Math.max(this.metrics.peakInFlight, pending.length);
				this.metrics.transferMs += performance.now() - start;
			};
			let entries: IndexedChunk[] = [];
			let deadline = performance.now() + 6;
			for (const chunks of files) {
				for (const entry of chunks) {
					if (entry.embedding.length === query.length) { entries.push(entry); }
					if (entries.length === capacity) {
						send(entries);
						entries = [];
						if (pending.length === 2) { await drain(); }
						if (!current()) { return []; }
					}
				}
				if (performance.now() >= deadline) {
					await yieldIndexTask(cancellation);
					if (!current()) { return []; }
					deadline = performance.now() + 6;
				}
			}
			if (entries.length) { send(entries); }
			while (pending.length) { await drain(); }
			cancellation.throwIfAborted();
			return current() ? best : [];
		} catch {
			this.terminate();
			signal?.throwIfAborted();
			if (this.closed || !current()) { return []; }
			this.metrics.fallbacks++;
			return undefined;
		} finally {
			if (pending.length) { this.terminate(); }
			this.active = undefined;
		}
	}
}
