/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../base/common/async.js';
import { CancellationTokenSource } from '../../../base/common/cancellation.js';
import { match } from '../../../base/common/glob.js';
import { Disposable, MutableDisposable, type IDisposable } from '../../../base/common/lifecycle.js';
import { Schemas } from '../../../base/common/network.js';
import { extUri, extUriIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { FileSystemProviderCapabilities as Capability, FileType, type FileChangesEvent, type IFileService, type IFileSystemProvider } from '../../files/common/files.js';
import type { CodeSnippet, IndexSourceStats } from '../common/aiTypes.js';
import { abortable, yieldIndexTask } from '../common/indexCancellation.js';
import { IndexMemoryLimitError, IndexStore, type IndexFileMetadata } from '../common/indexStore.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import type { IndexOptions } from './indexOptions.js';

const MAX_BYTES = 100 * 1024;
const MAX_DEPTH = 64;
const MAX_ENTRIES = 200_000;
const READ_CAPABILITIES = Capability.FileReadWrite | Capability.FileOpenReadWriteClose | Capability.FileReadStream;

/** Never use fsPath (or a normalized local drive letter) as a provider identity. */
export function sourceKey(root: URI): string {
	return JSON.stringify([root.scheme, root.authority, root.path, root.query, root.fragment]);
}

/**
 * Provider documents stay in memory. Only local keyword matching is allowed:
 * this class has no model, process, persistence or write access.
 */
export class UriIndexSource extends Disposable {
	private snapshot?: IndexStore;
	private state: IndexSourceStats['state'] = 'indexing';
	private readOnly = false;
	private caseSensitive = true;
	private receivedChanges = false;
	private lastIndexedAt = 0;
	private limited = false;
	private memoryLimited = false;
	private count = 0;
	private active?: AbortController;
	// Bound a stalled operation, not the duration of a healthy high-latency scan.
	private readonly inactivity = this._register(new RunOnceScheduler(() => this.active?.abort(), 60_000));
	private readonly watch = this._register(new MutableDisposable<IDisposable>());
	private readonly dirty = new Set<string>();
	private rescan = false;
	private readonly debounce = this._register(new RunOnceScheduler(() => {
		const changed = this.rescan ? undefined : new Set(this.dirty);
		void this.refresh(changed);
	}, 300));

	constructor(readonly root: URI, private readonly options: IndexOptions, private readonly files: IFileService, private readonly changed: () => void, remoteAuthority: string | undefined) {
		super();
		// The native remote channel routes by connection and strips authority
		// from incoming URIs. Reject a foreign root before activating the provider.
		if (root.scheme === Schemas.vscodeRemote && (!remoteAuthority || root.authority !== remoteAuthority)) {
			this.state = 'differentHost';
			return;
		}
		this._register(files.onDidChangeFileSystemProviderRegistrations(event => {
			if (event.scheme !== root.scheme) { return; }
			this.watch.clear();
			this.receivedChanges = false;
			if (this.state === 'cancelled') { return; }
			if (event.added) { this.scheduleFull(); }
			else {
				this.stop();
				this.state = 'offline';
				this.changed();
			}
		}));
		this._register(files.onDidChangeFileSystemProviderCapabilities(event => {
			if (event.scheme === root.scheme && this.state !== 'cancelled') { this.scheduleFull(); }
		}));
	}

	get stats(): IndexSourceStats {
		return {
			root: this.root, state: this.state, readOnly: this.readOnly, receivedChanges: this.receivedChanges,
			totalFiles: this.count, lastIndexedAt: this.lastIndexedAt, limited: this.limited, memoryLimited: this.memoryLimited,
			memoryBytes: this.snapshot?.memory.bytes ?? 0, memoryLimitBytes: this.options.maxMemoryMB * 1024 * 1024,
		};
	}

	private scheduleFull(): void {
		this.rescan = true;
		this.debounce.schedule();
	}

	filesChanged(event: FileChangesEvent): void {
		if (this.state === 'cancelled' || this.state === 'differentHost') { return; }
		const identity = this.caseSensitive ? extUri : extUriIgnorePathCase;
		const belongs = (uri: URI) => uri.scheme === this.root.scheme && uri.authority === this.root.authority && identity.isEqualOrParent(uri, this.root);
		if (event.rawAdded.some(belongs) || event.rawDeleted.some(belongs)) {
			this.receivedChanges = true;
			this.scheduleFull(); // topology, including when clauses, may have changed
		} else {
			for (const uri of event.rawUpdated) {
				if (!belongs(uri)) { continue; }
				this.receivedChanges = true;
				const path = identity.relativePath(this.root, uri);
				if (!path || !this.snapshot?.getMetadata(path) || this.state !== 'ready' || this.dirty.size >= 2000) { this.scheduleFull(); break; }
				this.dirty.add(path);
				this.debounce.schedule();
			}
		}
	}

	private excluded(path: string): boolean {
		return isSensitiveFile(path) || this.options.exclude.some(pattern => match(pattern, path) || match(pattern, path + '/__index_child__'));
	}

	private async enumerate(provider: IFileSystemProvider, signal: AbortSignal): Promise<{ paths: string[]; limited: boolean }> {
		const paths: string[] = [];
		const queue = [{ directory: this.root, prefix: '', depth: 0 }];
		let visited = 0, limited = false;
		for (let i = 0; i < queue.length; i++) {
			const { directory, prefix, depth } = queue[i];
			// IFileService.resolve may convert a failed readdir into [] for tree views.
			// Here an empty directory must mean a confirmed deletion.
			this.inactivity.schedule();
			const entries = await abortable(provider.readdir(directory), signal);
			if (visited + entries.length > MAX_ENTRIES) { limited = true; break; }
			const children = new Map<string, FileType>();
			for (const [name, type] of entries) {
				if (++visited % 256 === 0) { await yieldIndexTask(signal); }
				if (!name || name === '.' || name === '..' || /[\/\\\x00-\x1f]/.test(name) || type & FileType.SymbolicLink || this.excluded(prefix + name)) { continue; }
				if (prefix.length + name.length > 4096) { limited = true; continue; }
				if (type === FileType.Unknown) {
					this.inactivity.schedule();
					const info = await abortable(provider.stat(URI.joinPath(directory, name)), signal);
					if (!(info.type & FileType.SymbolicLink)) { children.set(name, info.type); }
				} else { children.set(name, type); }
			}
			let processed = 0;
			for (const [name, type] of children) {
				if (++processed % 256 === 0) { await yieldIndexTask(signal); }
				const path = prefix + name;
				if (this.options.siblingExclude?.(path, name, sibling => children.has(sibling))) { continue; }
				if (type & FileType.Directory) {
					if (depth === MAX_DEPTH) { limited = true; continue; }
					queue.push({ directory: URI.joinPath(directory, name), prefix: path + '/', depth: depth + 1 });
				} else if (type & FileType.File && this.options.include.some(pattern => match(pattern, path))) {
					if (paths.length >= this.options.maxFiles) { return { paths, limited: true }; }
					paths.push(path);
				}
			}
		}
		return { paths, limited };
	}

	private async read(path: string, source: CancellationTokenSource, signal: AbortSignal): Promise<IndexFileMetadata | undefined> {
		const resource = URI.joinPath(this.root, path);
		this.inactivity.schedule();
		const info = await abortable(this.files.stat(resource), signal);
		if (!info.isFile || info.isSymbolicLink || info.size > MAX_BYTES) { return; }
		const data = await abortable(this.files.readFile(resource, { limits: { size: MAX_BYTES } }, source.token), signal);
		if (data.value.byteLength > MAX_BYTES) { return; }
		const text = data.value.toString();
		if (!text || text.includes('\0')) { return; }
		return { text, mtime: data.mtime, size: data.size, hash: '', embeddingKey: '' };
	}

	/** Stage a complete replacement so cancellation and disconnect never erase committed hits. */
	async refresh(changed?: Set<string>): Promise<void> {
		if (this._store.isDisposed || this.state === 'differentHost') { return; }
		this.stop();
		const controller = this.active = new AbortController();
		const signal = controller.signal;
		this.inactivity.schedule();
		const source = new CancellationTokenSource();
		const cancel = () => source.cancel();
		signal.addEventListener('abort', cancel, { once: true });
		const staged = new IndexStore(undefined, undefined, this.options.maxMemoryMB * 1024 * 1024);
		this.state = 'indexing';
		this.changed();
		try {
			if (this.root.query || this.root.fragment || /:[^@]*@/.test(this.root.authority) || isSensitiveFile(this.root.path)
				|| !await abortable(this.files.canHandleResource(this.root), signal)) {
				this.state = this.snapshot ? 'offline' : 'unsupported';
				return;
			}
			const provider = this.files.getProvider(this.root.scheme);
			if (!provider || !(provider.capabilities & READ_CAPABILITIES)) { this.state = 'unsupported'; return; }
			this.readOnly = !!(provider.capabilities & Capability.Readonly);
			this.caseSensitive = !!(provider.capabilities & Capability.PathCaseSensitive);
			// The provider interface has no reliable-watch capability. Observe
			// changes when available and always keep manual refresh accessible.
			if (!this.watch.value) {
				try { this.watch.value = this.files.watch(this.root, { recursive: true, excludes: ['**/.git/**', '**/node_modules/**'] }); }
				catch { /* manual refresh only */ }
			}
			const incremental = changed && this.snapshot && !this.limited && !this.memoryLimited;
			const { paths, limited } = incremental
				? { paths: [...this.snapshot!.filePaths], limited: false }
				: await this.enumerate(provider, signal);
			let count = 0, memoryLimited = false;
			for (const path of paths) {
				signal.throwIfAborted();
				const metadata = incremental && !changed.has(path) ? this.snapshot!.getMetadata(path) : await this.read(path, source, signal);
				if (!metadata) { continue; }
				try { await staged.replaceFile(path, [], metadata); }
				catch (error) {
					if (!(error instanceof IndexMemoryLimitError)) { throw error; }
					memoryLimited = true; break;
				}
				if (++count % 64 === 0) { await yieldIndexTask(signal); }
			}
			signal.throwIfAborted();
			void this.snapshot?.close();
			this.snapshot = staged;
			this.count = count;
			this.limited = limited;
			this.memoryLimited = memoryLimited;
			this.lastIndexedAt = Date.now();
			this.state = 'ready';
		} catch {
			// Never put raw provider errors, URIs or document text in diagnostics.
			if (this.active === controller) { this.state = 'offline'; }
		} finally {
			signal.removeEventListener('abort', cancel);
			source.dispose();
			if (this.snapshot !== staged) { void staged.close(); }
			if (this.active === controller) { this.inactivity.cancel(); this.active = undefined; this.changed(); }
		}
	}

	async search(query: string, topK: number, signal: AbortSignal): Promise<CodeSnippet[]> {
		const words = query.trim().split(/\s+/).filter(Boolean);
		const results = await this.snapshot?.searchKeywords(words, topK, signal);
		return (results ?? []).map(hit => ({ ...hit, resource: URI.joinPath(this.root, hit.filePath) }));
	}

	private stop(): void {
		this.active?.abort();
		this.active = undefined;
		this.inactivity.cancel();
		this.debounce.cancel();
		this.dirty.clear();
		this.rescan = false;
	}

	cancel(): void {
		if (this.state !== 'differentHost') { this.stop(); this.state = 'cancelled'; }
	}

	override dispose(): void {
		this.stop();
		void this.snapshot?.close();
		super.dispose();
	}
}
