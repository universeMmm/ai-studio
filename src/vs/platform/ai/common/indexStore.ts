/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Workspace vector index
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../base/common/async.js';
import { abortable, yieldIndexTask } from './indexCancellation.js';
import { emptyWorkerMetrics, type IndexWorkerScan } from './indexWorkerScan.js';
import type { ChunkedCode, CodeSnippet } from './aiTypes.js';

export interface IndexedChunk {
	chunk: ChunkedCode;
	embedding: Float32Array;
}

export interface IndexFileMetadata {
	mtime: number;
	size: number;
	hash: string;
	embeddingKey: string;
	language?: string;
	dimensions?: number;
	chunkVersion?: string;
	syntaxFallback?: boolean;
	/** Complete file text for keyword search; absent in legacy or oversized records. */
	text?: string;
}

/** Reuse a scope only while its model identity and file selection remain unchanged. */
export interface IndexSearchScope {
	readonly embeddingKey: string;
	readonly accepts: (file: string) => boolean;
}

export function isIndexFileMetadata(value: unknown): value is IndexFileMetadata {
	if (!value || typeof value !== 'object') { return false; }
	const stamp = value as IndexFileMetadata;
	return Number.isFinite(stamp.mtime) && Number.isFinite(stamp.size) && typeof stamp.hash === 'string' && typeof stamp.embeddingKey === 'string'
		&& (stamp.language === undefined || typeof stamp.language === 'string' && stamp.language.trim().length > 0)
		&& (stamp.chunkVersion === undefined || typeof stamp.chunkVersion === 'string' && stamp.chunkVersion.length > 0)
		&& (stamp.syntaxFallback === undefined || typeof stamp.syntaxFallback === 'boolean')
		&& (stamp.dimensions === undefined || Number.isSafeInteger(stamp.dimensions) && stamp.dimensions > 0)
		&& (stamp.text === undefined || typeof stamp.text === 'string');
}

export interface IndexFileRecord {
	filePath: string;
	entries: IndexedChunk[];
	metadata?: IndexFileMetadata;
}

export class IndexMemoryLimitError extends Error {
	constructor() { super('Index memory limit reached'); }
}

export interface IIndexStorage {
	scanFiles?(signal?: AbortSignal): AsyncIterable<IndexFileRecord>;
	getFiles?(): Promise<Map<string, IndexedChunk[]>>;
	getMetadata?(): Promise<Map<string, IndexFileMetadata>>;
	replaceFile(filePath: string, entries: IndexedChunk[], metadata?: IndexFileMetadata): Promise<void>;
	close(): void | Promise<void>;
}

export interface NearestNeighbors {
	initIndex(capacity: number): void;
	addPoint(vector: number[], label: number): void;
	searchKnn(vector: number[], count: number): { neighbors: number[]; distances: number[] };
}

export type HnswConstructor = new (space: 'cosine', dimensions: number) => NearestNeighbors;
type Hit = { chunk: CodeSnippet; score: number };

export class IndexStore {
	private readonly files = new Map<string, IndexedChunk[]>();
	private readonly metadata = new Map<string, IndexFileMetadata>();
	private totalChunks = 0;
	private totalBytes = 0;
	private memoryLimited = false;
	private readonly footprints = new Map<string, number>();
	private norms = new WeakMap<Float32Array, number>();
	private readonly writes = new Sequencer();
	private closed = false;
	private closing?: Promise<void>;
	private revision = 0;
	private semanticWorker?: IndexWorkerScan;
	private vectorMs = 0;
	private textFiles = 0;
	private neighbors?: { index: NearestNeighbors; entries: IndexedChunk[]; dimension: number; scope?: IndexSearchScope };

	constructor(private readonly storage?: IIndexStorage, private Hnsw?: HnswConstructor, private readonly maxBytes = Number.POSITIVE_INFINITY) { }

	async initialize(signal?: AbortSignal, progress?: () => void, accept?: (record: IndexFileRecord) => boolean): Promise<void> {
		let visited = 0;
		const load = async ({ filePath, entries, metadata }: IndexFileRecord) => {
			signal?.throwIfAborted();
			if (this.closed) { return; }
			const accepted = !accept || accept({ filePath, entries, metadata });
			const bytes = accepted ? this.estimateBytes(filePath, entries, metadata) : 0;
			if (!accepted) {
				await this.storage?.replaceFile(filePath, []);
			} else if (this.totalBytes + bytes > this.maxBytes) {
				this.memoryLimited = true;
				// A lowered budget also trims persisted vectors, so restart cannot bypass it.
				await this.storage?.replaceFile(filePath, []);
			} else { this.adopt(filePath, entries, metadata, bytes); }
			if (++visited % 128 === 0) { progress?.(); await yieldIndexTask(signal); }
		};
		if (this.storage?.scanFiles) {
			for await (const record of this.storage.scanFiles(signal)) { await load(record); }
		} else {
			const files = await abortable(this.storage?.getFiles?.() ?? Promise.resolve(new Map<string, IndexedChunk[]>()), signal);
			const metadata = await abortable(this.storage?.getMetadata?.() ?? Promise.resolve(new Map<string, IndexFileMetadata>()), signal);
			for (const [filePath, entries] of files) { await load({ filePath, entries, metadata: metadata.get(filePath) }); }
			for (const [filePath, stamp] of metadata) { if (!files.has(filePath)) { await load({ filePath, entries: [], metadata: stamp }); } }
		}
	}

	get filePaths(): IterableIterator<string> { return this.paths(); }
	private *paths(): IterableIterator<string> {
		yield* this.metadata.keys();
		for (const file of this.files.keys()) { if (!this.metadata.has(file)) { yield file; } }
	}
	get memory(): { bytes: number; limit: number; limited: boolean } { return { bytes: this.totalBytes, limit: this.maxBytes, limited: this.memoryLimited }; }

	getMetadata(path: string): IndexFileMetadata | undefined { return this.metadata.get(path); }
	getChunks(path: string): IndexedChunk[] { return this.files.get(path) ?? []; }

	add(id: string, chunk: Omit<ChunkedCode, 'id'>, embedding: Float32Array): Promise<void> {
		return this.writes.queue(() => {
			const entries = (this.files.get(chunk.filePath) ?? []).filter(entry => entry.chunk.id !== id);
			entries.push({ chunk: { ...chunk, id }, embedding });
			return this.commitFile(chunk.filePath, entries);
		});
	}

	removeFile(filePath: string): Promise<void> { return this.replaceFile(filePath, []); }

	replaceFile(filePath: string, entries: IndexedChunk[], metadata?: IndexFileMetadata): Promise<void> {
		return this.writes.queue(() => this.commitFile(filePath, entries, metadata));
	}

	private async commitFile(filePath: string, entries: IndexedChunk[], metadata?: IndexFileMetadata): Promise<void> {
		if (this.closed || (!metadata && !entries.length && !this.files.has(filePath) && !this.metadata.has(filePath))) { return; }
		const bytes = this.estimateBytes(filePath, entries, metadata);
		if (this.totalBytes - (this.footprints.get(filePath) ?? 0) + bytes > this.maxBytes) {
			this.memoryLimited = true;
			throw new IndexMemoryLimitError();
		}
		await this.storage?.replaceFile(filePath, entries, metadata);
		this.adopt(filePath, entries, metadata, bytes);
	}

	private estimateBytes(path: string, entries: IndexedChunk[], metadata?: IndexFileMetadata): number {
		if (!entries.length && !metadata) { return 0; }
		// Conservative retained-payload accounting, not a claim about total process RSS.
		let bytes = 256 + path.length * 2 + (metadata ? 128 + (metadata.hash.length + metadata.embeddingKey.length + (metadata.text?.length ?? 0)) * 2 : 0);
		if (metadata?.language !== undefined) { bytes += metadata.language.length * 2; }
		if (metadata?.dimensions !== undefined) { bytes += 8; }
		if (metadata?.chunkVersion !== undefined) { bytes += metadata.chunkVersion.length * 2 + 8; }
		for (const { chunk, embedding } of entries) { bytes += embedding.byteLength + 256 + 2 * (chunk.id.length + chunk.content.length + chunk.name.length); }
		return bytes;
	}

	private adopt(filePath: string, entries: IndexedChunk[], metadata: IndexFileMetadata | undefined, bytes: number): void {
		this.revision++;
		this.totalChunks += entries.length - (this.files.get(filePath)?.length ?? 0);
		this.totalBytes += bytes - (this.footprints.get(filePath) ?? 0);
		if (bytes) { this.footprints.set(filePath, bytes); } else { this.footprints.delete(filePath); }
		this.textFiles += Number(typeof metadata?.text === 'string') - Number(typeof this.metadata.get(filePath)?.text === 'string');
		if (metadata) { this.metadata.set(filePath, metadata); } else { this.metadata.delete(filePath); }
		if (entries.length) {
			this.files.set(filePath, entries);
			for (const { embedding } of entries) {
				if (!this.norms.has(embedding)) {
					let norm = 0; for (let i = 0; i < embedding.length; i++) { norm += embedding[i] * embedding[i]; }
					this.norms.set(embedding, Math.sqrt(norm));
				}
			}
		} else { this.files.delete(filePath); }
		this.neighbors = undefined;
	}

	/** Undefined means the snapshot is incomplete/changed and the caller must search disk. */
	async searchKeywords(words: string[], topK: number, signal?: AbortSignal, expectedFiles = this.footprints.size): Promise<CodeSnippet[] | undefined> {
		signal?.throwIfAborted();
		if (this.closed || !this.footprints.size || this.textFiles !== this.footprints.size || this.textFiles !== expectedFiles) { return undefined; }
		if (topK <= 0 || !words.length) { return []; }
		const revision = this.revision, matches: CodeSnippet[] = [];
		let visited = 0, deadline = performance.now() + 8;
		for (const [filePath, metadata] of this.metadata) {
			if (++visited % 8 === 0 && performance.now() >= deadline) { await yieldIndexTask(signal); deadline = performance.now() + 8; }
			if (this.closed || revision !== this.revision) { return undefined; }
			const text = metadata.text!;
			if (words.some(word => text.includes(word))) {
				const lines = text.split('\n');
				for (let line = 0; line < lines.length; line++) {
					if (line % 128 === 0 && performance.now() >= deadline) {
						await yieldIndexTask(signal); deadline = performance.now() + 8;
						if (this.closed || revision !== this.revision) { return undefined; }
					}
					if (words.some(word => lines[line].includes(word))) {
						matches.push({ filePath, startLine: line + 1, endLine: line + 1, content: lines[line].replace(/\r$/, ''), score: 0.4 });
						if (matches.length >= topK) { break; }
					}
				}
			}
			if (matches.length >= topK) { break; }
		}
		signal?.throwIfAborted();
		return matches;
	}

	setSemanticWorker(worker: IndexWorkerScan): void {
		this.semanticWorker?.dispose();
		if (this.closed) { worker.dispose(); return; }
		this.semanticWorker = worker;
	}

	diagnostics() {
		return { vectorMs: this.vectorMs, ...(this.semanticWorker?.diagnostics() ?? emptyWorkerMetrics()) };
	}

	async searchSemantic(query: Float32Array, topK: number, signal?: AbortSignal, scope?: IndexSearchScope): Promise<Hit[]> {
		signal?.throwIfAborted();
		if (topK <= 0 || query.length === 0) { return []; }
		const start = performance.now();
		try { return await this.rank(query, topK, signal, scope); }
		finally { this.vectorMs += performance.now() - start; }
	}

	private *scopedFiles(scope: IndexSearchScope, dimensions: number): IterableIterator<IndexedChunk[]> {
		// Preserve a cancellation checkpoint per file even for a very sparse partition.
		const skipped: IndexedChunk[] = [];
		for (const [file, entries] of this.files) {
			const stamp = this.metadata.get(file);
			const compatible = stamp && stamp.embeddingKey === scope.embeddingKey && (stamp.dimensions === undefined || stamp.dimensions === dimensions);
			yield compatible && scope.accepts(file) ? entries : skipped;
		}
	}

	private async rank(query: Float32Array, topK: number, signal?: AbortSignal, scope?: IndexSearchScope): Promise<Hit[]> {
		const revision = this.revision;
		const current = () => !this.closed && this.revision === revision;
		// A failed acceleration attempt needs a fresh iterator over the same partition.
		const files = () => scope ? this.scopedFiles(scope, query.length) : this.files.values();
		// Building a large native graph here doubles vector memory and blocks cancellation.
		// Keep this optional accelerator for small indexes; large exact scans stay cooperative.
		if (this.Hnsw && this.totalChunks <= 2048 && this.totalBytes <= 8 * 1024 * 1024) {
			try {
				if (this.neighbors?.dimension !== query.length || this.neighbors.scope !== scope) {
					const entries = Array.from(files()).flat().filter(entry => entry.embedding.length === query.length);
					signal?.throwIfAborted();
					if (!entries.length) { return []; }
					const index = new this.Hnsw('cosine', query.length);
					index.initIndex(entries.length);
					for (let i = 0; i < entries.length; i++) {
						if (i % 16 === 0) { await yieldIndexTask(signal); }
						if (!current()) { return []; }
						index.addPoint(Array.from(entries[i].embedding), i);
					}
					this.neighbors = { dimension: query.length, entries, index, scope };
				}
				const { entries, index } = this.neighbors;
				const result = index.searchKnn(Array.from(query), Math.min(topK, entries.length));
				return result.neighbors.map((label, i) => this.hit(entries[label], 1 / (1 + result.distances[i])));
			} catch {
				signal?.throwIfAborted();
				this.Hnsw = undefined;
				this.neighbors = undefined;
			}
		}
		if (this.semanticWorker && this.totalChunks * query.byteLength >= 1024 * 1024) {
			const ranked = await this.semanticWorker.search(files(), query, topK, current, signal);
			signal?.throwIfAborted();
			if (!current()) { return []; }
			if (ranked) { return ranked.map(({ entry, score }) => this.hit(entry, score)); }
		}
		const results: Hit[] = [];
		const queryNorm = Math.sqrt(query.reduce((sum, value) => sum + value * value, 0));
		if (!queryNorm) { return []; }
		let visited = 0;
		let deadline = performance.now() + 8;
		for (const chunks of files()) {
			if (!chunks.length && ++visited % 32 === 0 && performance.now() >= deadline) {
				await yieldIndexTask(signal);
				if (!current()) { return []; }
				deadline = performance.now() + 8;
			}
			for (const entry of chunks) {
				if (++visited % 32 === 0 && performance.now() >= deadline) { await yieldIndexTask(signal); deadline = performance.now() + 8; }
				if (!current()) { return []; }
				const vector = entry.embedding;
				if (vector.length !== query.length) { continue; }
				let dot = 0;
				const norm = this.norms.get(vector) ?? 0;
				for (let i = 0; i < query.length; i++) {
					dot += query[i] * vector[i];
				}
				if (norm) {
					const cosine = Math.max(-1, Math.min(1, dot / (queryNorm * norm)));
					const score = 1 / (2 - cosine);
					if (results.length < topK || score > results[results.length - 1].score) {
						results.push(this.hit(entry, score));
						results.sort((a, b) => b.score - a.score);
						if (results.length > topK) { results.pop(); }
					}
				}
			}
		}
		signal?.throwIfAborted();
		return results.sort((a, b) => b.score - a.score).slice(0, topK);
	}

	private hit({ chunk }: IndexedChunk, score: number): Hit {
		const { filePath, startLine, endLine, content } = chunk;
		return { chunk: { filePath, startLine, endLine, content, score }, score };
	}

	async getStats(): Promise<{ totalFiles: number; totalChunks: number }> { return this.stats; }

	get stats(): { totalFiles: number; totalChunks: number } {
		return { totalFiles: this.files.size, totalChunks: this.totalChunks };
	}

	close(): Promise<void> {
		if (this.closing) { return this.closing; }
		this.closed = true;
		this.semanticWorker?.dispose();
		this.closing = this.writes.queue(async () => {
			this.files.clear();
			this.metadata.clear();
			this.totalChunks = 0;
			this.totalBytes = 0;
			this.textFiles = 0;
			this.footprints.clear();
			this.norms = new WeakMap();
			this.neighbors = undefined;
			await this.storage?.close();
		});
		// Disposable callers may not await shutdown. Awaiting callers still receive
		// the rejection and can report a native database close failure.
		void this.closing.catch(() => { });
		return this.closing;
	}

}
