/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const INDEX_WORKER_MAX_COUNT = 1024;
export const INDEX_WORKER_MAX_VECTOR_BYTES = 4 * 1024 * 1024;
export const INDEX_WORKER_MAX_QUERY_BYTES = 64 * 1024;

/** Pass buffers as top-level RPC arguments so the client can transfer its scratch copies. */
export interface IIndexWorker {
	$score(generation: number, batch: number, query: ArrayBuffer, vectors: ArrayBuffer, count: number): Promise<ArrayBuffer>;
}

/**
 * One stateless batch of row-major Float32 vectors. The Float64 reply starts
 * with generation, batch and elapsed milliseconds. Scores retain input order;
 * zero means skip the row (a valid cosine score is always positive).
 */
export function scoreIndexBatch(generation: number, batch: number, query: ArrayBuffer, vectors: ArrayBuffer, count: number): ArrayBuffer {
	const start = performance.now();
	if (!Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(batch) || batch < 0
		|| !Number.isSafeInteger(count) || count < 1 || count > INDEX_WORKER_MAX_COUNT
		|| !(query instanceof ArrayBuffer) || !query.byteLength || query.byteLength > INDEX_WORKER_MAX_QUERY_BYTES || query.byteLength % Float32Array.BYTES_PER_ELEMENT
		|| !(vectors instanceof ArrayBuffer) || vectors.byteLength > INDEX_WORKER_MAX_VECTOR_BYTES || vectors.byteLength !== count * query.byteLength) {
		throw new RangeError('Invalid index scoring batch');
	}

	const needle = new Float32Array(query);
	const rows = new Float32Array(vectors);
	const result = new Float64Array(3 + count);
	result[0] = generation;
	result[1] = batch;
	const queryNorm = Math.sqrt(needle.reduce((sum, value) => sum + value * value, 0));
	if (queryNorm && Number.isFinite(queryNorm)) {
		for (let row = 0, offset = 0; row < count; row++, offset += needle.length) {
			// Match IndexStore's accumulation order and double-precision norms.
			let dot = 0, squaredNorm = 0;
			for (let i = 0; i < needle.length; i++) {
				const value = rows[offset + i];
				dot += needle[i] * value;
				squaredNorm += value * value;
			}
			if (!squaredNorm || !Number.isFinite(squaredNorm)) { continue; }
			const cosine = Math.max(-1, Math.min(1, dot / (queryNorm * Math.sqrt(squaredNorm))));
			result[row + 3] = 1 / (2 - cosine);
		}
	}
	result[2] = performance.now() - start;
	return result.buffer;
}
