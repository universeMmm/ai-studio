/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — User Memory Store
 *  Reads/writes persistent user memories from ~/.ai-studio/memory/*.md.
 *  Each .md file uses YAML frontmatter (name, description, type) + Markdown body.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import type { CancellationToken } from '../../../base/common/cancellation.js';
import { DisposableStore, type IDisposable } from '../../../base/common/lifecycle.js';
import { isAbsolute } from '../../../base/common/path.js';
import { env } from '../../../base/common/process.js';
import { extUriBiasedIgnorePathCase as paths } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { createDecorator } from '../../../platform/instantiation/common/instantiation.js';
import type { MemoryEntry } from './aiTypes.js';
import { parseMemoryFile, serializeMemoryFile } from './memoryTypes.js';
import { sameProjectFile } from './projectRules.js';
import { userMemoryReviewLimits } from './userMemoryInput.js';

export type MemorySummary = Pick<MemoryEntry, 'name' | 'description' | 'type'>;

export const IUserMemoryStore = createDecorator<IUserMemoryStore>('userMemoryStore');

export interface IUserMemoryStore {
	readonly _serviceBrand: undefined;
	list(): Promise<MemoryEntry[]>;
	readSummaries(token: CancellationToken, permitted: () => boolean): Promise<readonly MemorySummary[] | undefined>;
	watchSummaries(onChange: () => void): IDisposable;
	get(name: string): Promise<MemoryEntry | null>;
	write(entry: MemoryEntry): Promise<void>;
	delete(name: string): Promise<void>;
}

export class UserMemoryStore implements IUserMemoryStore {
	declare readonly _serviceBrand: undefined;

	private readonly _homeDir: string;

	constructor(
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
	) {
		this._homeDir = env.HOME || env.USERPROFILE || '.';
	}

	private get _memoryDir(): string {
		return this._homeDir + '/.ai-studio/memory';
	}

	private async isSummaryDirectory(directory: URI, allowed: () => boolean): Promise<boolean> {
		if (!isAbsolute(this._homeDir) || directory.authority || !allowed()) { return false; }
		for (const uri of [paths.dirname(directory), directory]) {
			const stat = await this.fileService.stat(uri);
			if (!allowed() || !stat.isDirectory || stat.isSymbolicLink) { return false; }
		}
		const real = await this.fileService.realpath(directory);
		return allowed() && sameProjectFile(real, directory);
	}

	/** Unlike the best-effort recall list, a review cannot quietly omit an
	 * unreadable entry. Only the live host directory supplies file names. */
	async readSummaries(token: CancellationToken, permitted: () => boolean): Promise<readonly MemorySummary[] | undefined> {
		const directory = URI.file(this._memoryDir);
		const allowed = () => !token.isCancellationRequested && permitted();
		try {
			if (!await this.isSummaryDirectory(directory, allowed) || !allowed()) { return; }
			// Resolve without metadata first: the file service may silently drop
			// children whose metadata could not be obtained.
			const root = await this.fileService.resolve(directory);
			if (!allowed() || root.isSymbolicLink || !root.isDirectory) { return; }
			const files = root.children?.filter(child => child.name.endsWith('.md'));
			if (!files?.length || files.length > userMemoryReviewLimits.entries) { return; }
			const seen = new Set<string>();
			const summaries: MemorySummary[] = [];
			const versions: string[] = [];
			let remaining = userMemoryReviewLimits.totalBytes;
			const decoder = new TextDecoder('utf-8', { fatal: true });
			for (const child of files) {
				if (!child.isFile || child.isSymbolicLink || /[\\/:\p{Cc}]/u.test(child.name) || seen.has(child.name)) { return; }
				seen.add(child.name);
				const uri = URI.joinPath(directory, child.name);
				if (!sameProjectFile(child.resource, uri) || !allowed()) { return; }
				const stat = await this.fileService.stat(uri);
				const limit = Math.min(remaining, userMemoryReviewLimits.fileBytes);
				if (!allowed() || !stat.isFile || stat.isSymbolicLink || !stat.etag || !Number.isSafeInteger(stat.size)
					|| stat.size <= 0 || stat.size > limit || !sameProjectFile(await this.fileService.realpath(uri), uri) || !allowed()) { return; }
				const { value } = await this.fileService.readFile(uri, { limits: { size: limit }, atomic: true }, token);
				if (!allowed() || value.byteLength !== stat.size || !sameProjectFile(await this.fileService.realpath(uri), uri) || !allowed()) { return; }
				const text = decoder.decode(value.buffer);
				const end = text.indexOf('\n---');
				if (end < 0 || !/^---[ \t]*\r?(?:\n|$)/.test(text.slice(end + 1))) { return; }
				const entry = parseMemoryFile(text, child.name);
				if (!entry?.name || /[\p{Cc}]/u.test(entry.name + entry.description)) { return; }
				const { name, description, type } = entry;
				summaries.push({ name, description, type });
				versions.push(stat.etag);
				remaining -= value.byteLength;
			}
			if (!await this.isSummaryDirectory(directory, allowed) || !allowed()) { return; }
			const after = await this.fileService.resolve(directory);
			const current = after.children?.filter(child => child.name.endsWith('.md'));
			if (!allowed() || after.isSymbolicLink || !after.isDirectory || current?.length !== files.length) { return; }
			for (const [i, child] of current.entries()) {
				if (!child.isFile || child.isSymbolicLink || child.name !== files[i].name || !allowed()) { return; }
				const stat = await this.fileService.stat(files[i].resource);
				if (!allowed() || !stat.isFile || stat.isSymbolicLink || stat.etag !== versions[i]) { return; }
			}
			return summaries;
		} catch { return undefined; }
	}

	watchSummaries(onChange: () => void): IDisposable {
		const lifetime = new DisposableStore();
		const directory = URI.file(this._memoryDir);
		const affects = (uri: URI) => paths.isEqualOrParent(uri, directory) || paths.isEqualOrParent(directory, uri);
		lifetime.add(this.fileService.onDidRunOperation(event => {
			if (affects(event.resource) || (event.target && affects(event.target.resource))) { onChange(); }
		}));
		lifetime.add(this.fileService.onDidFilesChange(event => { if (event.affects(directory)) { onChange(); } }));
		// Do not register an OS watcher on a redirected directory. The live
		// result is never retained if the dialog closes during inspection.
		void this.isSummaryDirectory(directory, () => !lifetime.isDisposed).then(valid => {
			if (valid && !lifetime.isDisposed) { lifetime.add(this.fileService.watch(directory)); }
		}).catch(() => { /* A missing or unreadable directory also prevents a successful review. */ });
		return lifetime;
	}

	async list(): Promise<MemoryEntry[]> {
		try {
			const dirUri = URI.file(this._memoryDir);
			const stat = await this.fileService.resolve(dirUri);
			if (!stat.children?.length) { return []; }

			const entries: MemoryEntry[] = [];
			for (const child of stat.children) {
				if (!child.name.endsWith('.md')) { continue; }
				try {
					const raw = (await this.fileService.readFile(URI.file(this._memoryDir + '/' + child.name))).value.toString();
					const entry = parseMemoryFile(raw, child.name);
					if (entry) { entries.push(entry); }
				} catch (e) {
					this.logService.warn(`[UserMemoryStore] Failed to read ${child.name}:`, e);
				}
			}
			return entries;
		} catch {
			return [];
		}
	}

	async get(name: string): Promise<MemoryEntry | null> {
		try {
			const safeName = name.replace(/\.md$/i, '') + '.md';
			const raw = (await this.fileService.readFile(URI.file(this._memoryDir + '/' + safeName))).value.toString();
			return parseMemoryFile(raw, safeName);
		} catch {
			return null;
		}
	}

	async write(entry: MemoryEntry): Promise<void> {
		const safeName = entry.name.replace(/\.md$/i, '') + '.md';
		const content = serializeMemoryFile(entry);
		try { await this.fileService.createFolder(URI.file(this._memoryDir)); } catch { /* exists */ }
		await this.fileService.writeFile(URI.file(this._memoryDir + '/' + safeName), VSBuffer.fromString(content));
		this.logService.info(`[UserMemoryStore] Wrote memory: ${safeName}`);
	}

	async delete(name: string): Promise<void> {
		const safeName = name.replace(/\.md$/i, '') + '.md';
		try {
			await this.fileService.del(URI.file(this._memoryDir + '/' + safeName));
			this.logService.info(`[UserMemoryStore] Deleted memory: ${safeName}`);
		} catch (e) {
			this.logService.warn(`[UserMemoryStore] Failed to delete ${safeName}:`, e);
		}
	}
}
