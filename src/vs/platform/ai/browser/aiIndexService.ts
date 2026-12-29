/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore } from '../../../base/common/lifecycle.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { RunOnceScheduler, Sequencer } from '../../../base/common/async.js';
import { URI } from '../../../base/common/uri.js';
import { createDecorator, refineServiceDecorator } from '../../instantiation/common/instantiation.js';
import { IEnvironmentService } from '../../environment/common/environment.js';
import { IFileService, type FileChangesEvent } from '../../files/common/files.js';
import { ILogService } from '../../log/common/log.js';
import { IWorkspaceContextService } from '../../workspace/common/workspace.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { IWebWorkerService } from '../../webWorker/browser/webWorkerService.js';
import { IAIModelService } from './aiModelService.js';
import type { CodeSnippet, IndexStats } from '../common/aiTypes.js';
import { basename, isAbsolute, relative, resolve } from '../../../base/common/path.js';
import { match as globMatch } from '../../../base/common/glob.js';
import { Schemas } from '../../../base/common/network.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { runIndexRipgrep } from './indexRipgrep.js';
import { IndexSiblings } from './indexSiblings.js';
import { IndexBuilder } from './indexBuilder.js';
import type { IndexPartition } from './indexPartitions.js';
import { readIndexEmbeddingRoutes } from '../common/indexEmbedding.js';
import { getIndexOptions, useIndexSyntax } from './indexOptions.js';
import { sourceKey, UriIndexSource } from './indexUriSource.js';

export const IAIIndexService = createDecorator<IAIIndexService>('aiIndexService');
export interface IAIIndexService {
	readonly _serviceBrand: undefined;
	readonly isReady: boolean;
	readonly onDidBecomeReady: Event<void>;
	readonly onDidChangeStats: Event<void>;
	readonly stats: IndexStats;
	search(query: string, topK: number, signal?: AbortSignal, selectedRoot?: string | URI, scope?: 'local'): Promise<CodeSnippet[]>;
	reindex(root?: URI): Promise<void>;
	cancel(): void;
	indexFile(filePath: string): Promise<void>;
	removeFile(filePath: string): Promise<void>;
}
interface WorkspaceIndex { builder: IndexBuilder; initialized?: Promise<void> }

// The workbench environment refines the platform service with its window's
// connection identity. A non-workbench environment has no native remote host.
interface IIndexEnvironmentService extends IEnvironmentService { readonly remoteAuthority?: string }
const IIndexEnvironmentService = refineServiceDecorator<IEnvironmentService, IIndexEnvironmentService>(IEnvironmentService);

export class AIIndexService extends Disposable implements IAIIndexService {
	declare readonly _serviceBrand: undefined;
	private readonly indexes = new Map<string, WorkspaceIndex>();
	private readonly sources = new Map<string, UriIndexSource>();
	private readonly watchers = this._register(new DisposableStore());
	private readonly queue = new Sequencer();
	private readonly pending = new Map<string, 'update' | 'delete'>();
	private rescan = false;
	private changesRunning = false;
	private readonly debounce = this._register(new RunOnceScheduler(() => this.flushChanges(), 300));
	private readonly _onDidBecomeReady = this._register(new Emitter<void>());
	readonly onDidBecomeReady = this._onDidBecomeReady.event;
	private readonly _onDidChangeStats = this._register(new Emitter<void>());
	readonly onDidChangeStats = this._onDidChangeStats.event;
	private ready = false;
	private enabled = false;
	private paused = false;
	private disposed = false;
	private state: IndexStats['state'] = 'idle';
	private lastIndexedAt = 0;
	private generation = 0;
	private snapshotVersion = 0;
	private cancellation = 0;
	private searchController = new AbortController();

	constructor(
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IAIModelService private readonly modelService: IAIModelService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IIndexEnvironmentService private readonly environmentService: IIndexEnvironmentService,
		@IWebWorkerService private readonly workers: IWebWorkerService,
	) {
		super();
		this._register(this.workspaceContextService.onDidChangeWorkspaceFolders(() => this.syncFolders()));
		this._register(this.configurationService.onDidChangeConfiguration(event => {
			const encoding = ['ai.index.embeddingRoutes', 'ai.index.syntaxChunks'];
			if (encoding.some(key => event.affectsConfiguration(key))
				&& (!event.affectedKeys || [...event.affectedKeys].every(key => encoding.some(prefix => key === prefix || key.startsWith(prefix + '.'))))) {
				this.updateEncoding();
				return;
			}
			const refreshRules = ['ai.index', 'files.exclude', 'search.exclude'].some(key => event.affectsConfiguration(key));
			if (refreshRules || ['ai.apiType', 'ai.apiBase', 'ai.modelId'].some(key => event.affectsConfiguration(key))) { this.syncFolders(refreshRules); }
		}));
		this._register(this.fileService.onDidFilesChange(event => this.filesChanged(event)));
		this.syncFolders();
	}

	get isReady(): boolean { return this.ready && !Array.from(this.sources.values()).some(source => !source.stats.lastIndexedAt && source.stats.state === 'indexing'); }
	get stats(): IndexStats {
		let totalFiles = 0, totalChunks = 0, processed = 0, total = 0;
		let limited = false;
		let memoryBytes = 0, memoryLimitBytes = 0;
		let memoryLimited = false;
		const unavailable = new Set<string>();
		for (const { builder } of this.indexes.values()) {
			const stats = builder.getStore()?.stats;
			totalFiles += stats?.totalFiles ?? 0;
			totalChunks += stats?.totalChunks ?? 0;
			processed += builder.progress.processed;
			total += builder.progress.total;
			limited ||= builder.progress.limited;
			memoryBytes += builder.getStore()?.memory.bytes ?? 0;
			memoryLimitBytes += builder.options.maxMemoryMB * 1024 * 1024;
			memoryLimited ||= builder.progress.memoryLimited;
			for (const language of builder.unavailableLanguages) { unavailable.add(language); }
		}
		const sources = Array.from(this.sources.values(), source => source.stats);
		let state = this.state, lastIndexedAt = this.indexes.size ? this.lastIndexedAt : 0;
		for (const source of sources) {
			totalFiles += source.totalFiles;
			memoryBytes += source.memoryBytes;
			memoryLimitBytes += source.memoryLimitBytes;
			memoryLimited ||= source.memoryLimited;
			limited ||= source.limited;
			lastIndexedAt = Math.max(lastIndexedAt, source.lastIndexedAt);
			if (source.state === 'indexing') { state = 'indexing'; }
		}
		return { totalFiles, totalChunks, lastIndexedAt, isReady: this.isReady, enabled: this.enabled, state, processed, total, limited, memoryBytes, memoryLimitBytes, memoryLimited, sources,
			...(unavailable.size && { unavailableLanguages: [...unavailable].sort() }) };
	}

	private updateEncoding(): void {
		if (!this.enabled || !this.indexes.size) { return; }
		// A routing edit changes neither watcher ownership nor the set of roots.
		// Keep in-memory stores intact even when no persistent backend is present.
		this.generation++;
		this.searchController.abort();
		this.searchController = new AbortController();
		const routes = readIndexEmbeddingRoutes(this.configurationService);
		const syntaxChunks = useIndexSyntax(this.configurationService);
		for (const { builder } of this.indexes.values()) { builder.updateEncoding(routes, syntaxChunks); }
		if (this.paused) { return; }
		this.ready = false;
		this.debounce.cancel();
		this.pending.clear();
		this.rescan = false;
		void this.run(index => index.builder.fullIndex(), true);
	}

	private roots(): string[] { return this.workspaceContextService.getWorkspace().folders.filter(folder => folder.uri.scheme === Schemas.file).map(folder => folder.uri.fsPath); }
	private syncFolders(refreshRules = false): void {
		this.searchController.abort(); this.searchController = new AbortController();
		this.generation++;
		this.watchers.clear();
		this.debounce.cancel();
		this.pending.clear(); this.rescan = false;
		for (const { builder } of this.indexes.values()) { builder.dispose(); }
		this.indexes.clear();
		this.ready = false;
		this.paused = false;
		this.enabled = this.configurationService.getValue<boolean>('ai.index.enabled') !== false;
		this.state = this.enabled ? 'idle' : 'disabled';
		const roots = this.workspaceContextService.getWorkspace().folders.map(folder => folder.uri).filter(uri => uri.scheme !== Schemas.file);
		for (const [key, source] of this.sources) {
			if (!this.enabled || refreshRules || !roots.some(root => sourceKey(root) === key)) {
				source.dispose();
				this.sources.delete(key);
			}
		}
		if (this.enabled) {
			for (const root of roots) {
				const key = sourceKey(root);
				if (!this.sources.has(key)) {
					this.sources.set(key, new UriIndexSource(root, getIndexOptions(this.configurationService, root), this.fileService, () => this._onDidChangeStats.fire(), this.environmentService.remoteAuthority));
				}
			}
			for (const root of this.roots()) {
				const options = getIndexOptions(this.configurationService, root);
				const builder = new IndexBuilder(root, options, () => this._onDidChangeStats.fire(), this.fileService, this.logService, this.modelService);
				this.indexes.set(root, { builder });
				this.watchers.add(this.fileService.watch(URI.file(root), { recursive: true, excludes: ['**/.ai-studio/**', '**/node_modules/**'] }));
			}
			void this.reindex();
		}
		this._onDidChangeStats.fire();
	}

	private filesChanged(event: FileChangesEvent): void {
		if (!this.enabled || this.paused || this.disposed) { return; }
		for (const source of this.sources.values()) { source.filesChanged(event); }
		const added = new Set(event.rawAdded.map(uri => uri.toString()));
		for (const uri of [...event.rawAdded, ...event.rawUpdated]) {
			if (uri.scheme !== Schemas.file) { continue; }
			const index = this.indexFor(uri.fsPath);
			if (!index) { continue; }
			if (['.gitignore', '.ignore', '.rgignore'].includes(basename(uri.fsPath)) || uri.path.endsWith('/.git/info/exclude')) { this.rescan = true; }
			// A sibling need not be an index candidate. Preserve it through the
			// debounce so renames can be reconciled in one directory update.
			const relevant = index.builder.options.siblingExclude ? !index.builder.excludes(uri.fsPath) : index.builder.accepts(uri.fsPath);
			if (relevant) { this.pending.set(uri.fsPath, 'update'); }
			else if (added.has(uri.toString()) && !index.builder.excludes(uri.fsPath)) { this.rescan = true; }
		}
		for (const uri of event.rawDeleted) {
			if (uri.scheme !== Schemas.file || !this.indexFor(uri.fsPath)) { continue; }
			if (['.gitignore', '.ignore', '.rgignore'].includes(basename(uri.fsPath)) || uri.path.endsWith('/.git/info/exclude')) { this.rescan = true; }
			if (!this.indexFor(uri.fsPath)!.builder.excludes(uri.fsPath)) { this.pending.set(uri.fsPath, 'delete'); }
		}
		if (this.pending.size > 2000) { this.pending.clear(); this.rescan = true; }
		if (this.pending.size || this.rescan) { this.snapshotVersion++; this.debounce.schedule(); }
	}

	private flushChanges(): void {
		if (!this.enabled || this.paused || this.disposed || this.changesRunning) { return; }
		this.changesRunning = true;
		const changes = new Map(this.pending);
		const rescan = this.rescan;
		this.pending.clear(); this.rescan = false;
		void this.run(async ({ builder }) => {
			if (rescan) { await builder.fullIndex(); return; }
			const updates: string[] = [];
			const deleted: string[] = [];
			for (const [path, type] of changes) {
				if (!builder.contains(path)) { continue; }
				if (type === 'delete') { deleted.push(path); } else { updates.push(path); }
			}
			if (updates.length || deleted.length) { await builder.updateFiles(updates, deleted); }
		}).finally(() => {
			this.changesRunning = false;
			if (!this.disposed && (this.pending.size || this.rescan)) { this.debounce.schedule(); }
		});
	}

	/** Serialize roots as well as event batches: at most one background embedding request is active. */
	private run(action: (index: WorkspaceIndex) => Promise<void>, resume = false, notifyReady = true): Promise<void> {
		const generation = this.generation;
		const cancellation = this.cancellation;
		return this.queue.queue(async () => {
			if (generation !== this.generation || cancellation !== this.cancellation || this.disposed || !this.enabled || this.paused && !resume) { return; }
			if (resume) { this.paused = false; for (const { builder } of this.indexes.values()) { builder.resume(); } }
			this.snapshotVersion++;
			this.state = 'indexing'; this._onDidChangeStats.fire();
			let failed = false;
			for (const index of this.indexes.values()) {
				try {
					await (index.initialized ??= index.builder.initialize(this.workers).catch(error => { index.initialized = undefined; throw error; }));
					if (generation !== this.generation || this.paused) { return; }
					await action(index);
				} catch (error) {
					if (generation !== this.generation || this.paused || this.disposed) { return; }
					failed = true;
					this.logService.warn('[AIIndexService] Index update failed; keyword search remains available', error);
				}
			}
			if (generation !== this.generation || this.paused || this.disposed) { return; }
			this.state = failed ? 'error' : 'idle';
			this.ready = true;
			if (!failed) { this.lastIndexedAt = Date.now(); }
			this._onDidChangeStats.fire();
			if (notifyReady && this.isReady) { this._onDidBecomeReady.fire(); }
		});
	}

	private currentSnapshot(version: number): boolean {
		return version === this.snapshotVersion && this.enabled && !this.paused && this.state === 'idle' && !this.pending.size && !this.rescan && !this.changesRunning;
	}

	async search(query: string, topK: number, cancellation?: AbortSignal, selectedRoot?: string | URI, scope?: 'local'): Promise<CodeSnippet[]> {
		const signal = cancellation ? AbortSignal.any([cancellation, this.searchController.signal]) : this.searchController.signal;
		signal.throwIfAborted();
		if (!query.trim() || topK <= 0) { return []; }
		const selected = URI.isUri(selectedRoot) ? selectedRoot : undefined;
		const localRoot = typeof selectedRoot === 'string' ? selectedRoot : selected?.scheme === Schemas.file ? selected.fsPath : undefined;
		const local = selected && selected.scheme !== Schemas.file ? [] : this.searchLocal(query, topK, signal, localRoot);
		if (scope === 'local' || localRoot !== undefined || !this.sources.size) { return local; }
		const sources = selected ? [this.sources.get(sourceKey(selected))] : [...this.sources.values()];
		const hits = await Promise.all([local, ...sources.map(source => source?.search(query, topK, signal) ?? [])]);
		signal.throwIfAborted();
		return hits.flat().sort((a, b) => b.score - a.score).slice(0, topK);
	}

	private async searchLocal(query: string, topK: number, signal: AbortSignal, selectedRoot?: string): Promise<CodeSnippet[]> {
		const workspace = this.roots();
		const multiRoot = workspace.length > 1 || this.sources.size > 0;
		const roots = selectedRoot === undefined ? workspace : workspace.filter(root => root === selectedRoot);
		if (!roots.length) { return []; }
		const indexes = [...this.indexes].filter(([root]) => roots.includes(root)).map(([, index]) => index);
		const matches = new Map<string, CodeSnippet>();
		// A watcher event can hide an unchanged file while a query embedding is
		// in flight. Do not rank stale vectors against a newer sibling listing.
		const version = this.snapshotVersion;
		const canRank = ({ builder }: WorkspaceIndex) => builder.isReady() && (!builder.options.siblingExclude || this.currentSnapshot(version));
		const semantic = this.enabled && !this.paused ? this.searchPartitions(indexes, canRank, query, topK, signal) : [];
		const keyword = () => Promise.all(roots.map(root => this.keywordSearch(root, query, topK, signal)));
		const [vectors, lines] = await Promise.all([semantic, keyword()]);
		signal.throwIfAborted();
		// The keyword half may already have finished before a slow provider
		// returns. Retry once against current files, without another API call.
		const stale = version !== this.snapshotVersion && indexes.some(({ builder }) => builder.options.siblingExclude);
		const snippets = stale ? (await keyword()).flat() : [...vectors, ...lines.flat()];
		signal.throwIfAborted();
		for (const snippet of snippets) {
			const key = snippet.filePath + ':' + snippet.startLine;
			const existing = matches.get(key);
			if (existing) { existing.score += snippet.score; } else { matches.set(key, snippet); }
		}
		const results = [...matches.values()].sort((a, b) => b.score - a.score).slice(0, topK);
		return multiRoot ? results : results.map(item => ({ ...item, filePath: relative(roots[0], item.filePath) }));
	}

	private async searchPartitions(indexes: WorkspaceIndex[], canRank: (index: WorkspaceIndex) => boolean, query: string, topK: number, signal: AbortSignal): Promise<CodeSnippet[]> {
		type Target = { index: WorkspaceIndex; partition: IndexPartition };
		const groups = new Map<string, Target[]>();
		for (const index of indexes) {
			if (!canRank(index) || !index.builder.getStore()?.stats.totalChunks) { continue; }
			for (const partition of index.builder.searchPartitions) {
				const id = JSON.stringify([partition.embeddingKey, partition.dimensions]);
				let targets = groups.get(id);
				if (!targets) { groups.set(id, targets = []); }
				targets.push({ index, partition });
			}
		}

		// A provider receives one query per compatible space across all local
		// roots. Never use another provider's vector when a request fails.
		const requests = await Promise.all([...groups.values()].map(async targets => {
			const { index, partition } = targets[0];
			try { return { targets, embedding: await index.builder.embed(query, signal, partition) }; }
			catch {
				signal.throwIfAborted();
				for (const target of targets.slice(1)) { target.index.builder.unavailable(target.partition); }
				return undefined;
			}
		}));
		const result: CodeSnippet[] = [];
		// Each store's worker has one active scan. Separate spaces share it
		// sequentially and merge by rank, never by cross-model cosine scores.
		for (const request of requests) {
			if (!request) { continue; }
			const hits: CodeSnippet[] = [];
			for (const { index, partition } of request.targets) {
				if (!canRank(index) || partition.unavailable || !index.builder.searchPartitions.includes(partition)) { continue; }
				const matches = await index.builder.getStore()!.searchSemantic(request.embedding, topK, signal, partition);
				for (const { chunk, score } of matches) { hits.push({ ...chunk, score }); }
			}
			hits.sort((a, b) => b.score - a.score);
			for (const [rank, hit] of hits.slice(0, topK).entries()) {
				result.push({ ...hit, score: 0.6 * (groups.size > 1 ? 1 / (1 + rank) : hit.score) });
			}
		}
		return result;
	}

	private async keywordSearch(root: string, query: string, topK: number, signal: AbortSignal): Promise<CodeSnippet[]> {
		const words = query.split(/\s+/).filter(word => word.length > 1);
		if (!words.length) { return []; }
		try {
			const builder = this.indexes.get(root)?.builder;
			const version = this.snapshotVersion;
			const canUseSnapshot = () => this.currentSnapshot(version) && builder?.isReady() && !builder.unavailableLanguages.length && !builder.progress.limited && !builder.progress.memoryLimited;
			if (builder && canUseSnapshot()) {
				const cached = await builder.getStore()?.searchKeywords(words, topK, signal, builder.candidateCount);
				// A watcher event or concurrent update invalidates the snapshot. Limited,
				// oversized and legacy indexes keep the live full-tree ripgrep fallback.
				if (cached !== undefined && canUseSnapshot()) { return cached; }
			}
			const options = builder?.options ?? getIndexOptions(this.configurationService, root);
			const args = ['--with-filename', '--line-number', '--fixed-strings', '--hidden', '--max-count=' + topK];
			for (const pattern of options.exclude) { args.push('--glob', '!' + pattern); }
			for (const word of words) { args.push('-e', word); }
			args.push('--', '.');
			const output = await runIndexRipgrep(args, root, signal);
			// The sibling need not contain the query or match ai.index.include.
			const snapshot = this.currentSnapshot(version) && builder?.isReady() ? builder.siblingSnapshot : undefined;
			const siblings = output && options.siblingExclude ? snapshot ?? await IndexSiblings.read(root, options.exclude, options.siblingExclude, signal) : undefined;
			const matches: CodeSnippet[] = [];
			// Match the cached line text: discard the record terminator only,
			// preserving indentation and trailing whitespace for source ranges.
			for (const line of output.split(/\r?\n/)) {
				const match = /^(.+?):(\d+):(.*)$/.exec(line);
				if (match && options.include.some(pattern => globMatch(pattern, match[1].replace(/\\/g, '/').replace(/^\.\//, ''))) && !isSensitiveFile(match[1])) {
					const filePath = resolve(root, match[1]);
					if (siblings && (!siblings.has(filePath) || siblings.excludes(filePath))) { continue; }
					const lineNumber = Number(match[2]);
					matches.push({ filePath, startLine: lineNumber, endLine: lineNumber, content: match[3], score: 0.4 });
					if (matches.length === topK) { break; }
				}
			}
			return matches;
		} catch (error) {
			signal.throwIfAborted();
			this.logService.warn('[AIIndexService] Cannot search ' + root, error);
			return [];
		}
	}

	/** Rescan incrementally, or resume a cancelled/failed scan from committed fingerprints. */
	async reindex(root?: URI): Promise<void> {
		if (root && root.scheme !== Schemas.file && !this.paused) {
			await this.sources.get(sourceKey(root))?.refresh();
			return;
		}
		this.debounce.cancel(); this.pending.clear(); this.rescan = false;
		const generation = this.generation;
		const sources = Array.from(this.sources.values(), source => source.refresh());
		await Promise.all([this.run(index => index.builder.fullIndex(), true, !sources.length), ...sources]);
		if (sources.length && generation === this.generation && this.isReady) { this._onDidBecomeReady.fire(); }
	}
	cancel(): void {
		if (!this.enabled || this.disposed) { return; }
		this.cancellation++;
		this.searchController.abort(); this.searchController = new AbortController();
		this.paused = true; this.state = 'cancelled'; this.ready = false;
		this.debounce.cancel(); this.pending.clear(); this.rescan = false;
		for (const { builder } of this.indexes.values()) { builder.cancel(); }
		for (const source of this.sources.values()) { source.cancel(); }
		this._onDidChangeStats.fire();
	}
	private indexFor(path: string): WorkspaceIndex | undefined {
		if (!isAbsolute(path)) { return this.indexes.get(this.roots()[0]); }
		return [...this.indexes.values()].filter(({ builder }) => builder.contains(path)).sort((a, b) => b.builder.workspaceRoot.length - a.builder.workspaceRoot.length)[0];
	}
	indexFile(path: string): Promise<void> {
		const target = this.indexFor(path);
		return this.run(async index => { if (index === target) { await index.builder.indexFile(path); } });
	}
	removeFile(path: string): Promise<void> {
		const target = this.indexFor(path);
		return this.run(async index => { if (index === target) { await index.builder.removeFile(path); } });
	}
	override dispose(): void {
		this.searchController.abort();
		this.disposed = true; this.generation++;
		for (const { builder } of this.indexes.values()) { builder.dispose(); }
		this.indexes.clear();
		for (const source of this.sources.values()) { source.dispose(); }
		this.sources.clear();
		super.dispose();
	}
}
