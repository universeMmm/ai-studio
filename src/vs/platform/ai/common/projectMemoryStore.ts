/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { SequencerByKey } from '../../../base/common/async.js';
import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { Schemas } from '../../../base/common/network.js';
import { isWindows } from '../../../base/common/platform.js';
import { extUri, extUriIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid, isUUID } from '../../../base/common/uuid.js';
import { FileOperationResult, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import { sameProjectFile } from './projectRules.js';

export interface ProjectMemoryEntry {
	readonly id: string;
	readonly text: string;
	readonly updatedAt: number;
	/** Original local conversation for a confirmed suggestion. Absent for user-authored entries. */
	readonly sessionId?: string;
}

export interface ProjectMemorySnapshot {
	readonly projectId: string;
	/** Stable across edits and restarts. Only local stores can attest to this origin. */
	readonly storeId?: string;
	readonly revision: string;
	readonly entries: readonly ProjectMemoryEntry[];
}

export interface ProjectMemoryOrigin {
	readonly projectId: string;
	readonly storeId: string;
}

const paths = isWindows ? extUriIgnorePathCase : extUri;
const writes = new SequencerByKey<string>();
const directoryName = 'ai-studio-project-memory';
const maxBytes = 64 * 1024;
const maxEntries = 32;
const conflict = '项目记忆已更新，请刷新后再试。';
const invalid = '无法核对项目记忆的内容或归属，已停止读写。';

class MemoryError extends ExpectedError { }

// Only errors issued here are suitable for display. File and JSON errors can contain private data.
async function checked<T>(operation: () => Promise<T>): Promise<T> {
	try { return await operation(); }
	catch (error) {
		if (error instanceof MemoryError) { throw error; }
		if (toFileOperationResult(error) === FileOperationResult.FILE_MODIFIED_SINCE) { throw new MemoryError(conflict); }
		throw new MemoryError('无法访问本机项目记忆，请检查文件权限后重试。');
	}
}

/** Screen a single explicitly confirmed convention, never a transcript or an automatic summary.
 * These checks supplement the host's source restrictions. They cannot establish the origin of prose. */
export function validateProjectMemory(text: string): string | undefined {
	if (typeof text !== 'string' || !text.trim() || text.length > 240 || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text)) {
		return '请用一行文字写下项目约定，最多 240 个字符。';
	}
	const value = text.normalize('NFKC').trim();
	if (/密钥|私钥|密码|口令|令牌|凭据|秘钥|(?:api|access|private|secret)[\s_-]*key|authorization|bearer\s|password|passwd|secret|credentials?/i.test(value)
		|| /(?:^|\W)(?:[\w-]*token|cookie|pwd)\s*["']?\s*[:=]|BEGIN .*PRIVATE KEY/i.test(value)
		|| /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)[\w-]{4,}|eyJ[\w-]+\.[\w.-]+|[\w+/=-]{36,}/i.test(value)) {
		return '请移除密钥、凭据或长串编码后再保存。';
	}
	if (/临时|本[轮次]|这[轮次]|这一次|仅今天|下一[轮次]|[对会]话(?:内容|片段|记录|引用)|引用.*[对会]话|(?:用户|助手|系统|assistant|user|system|tool)\s*:/i.test(value)
		|| /\b(?:this (?:turn|request|time|session)|for now|just once|temporar(?:y|ily)|transcript|session excerpt)\b/i.test(value)) {
		return '请只保存长期约定，不要添加临时提示或会话内容。';
	}
	if (/\\|:\/\/|(?:^|[^\w@.-])\/\S|(?:^|[^\w])\.\.\/|[a-z]:\/|~\/|\$HOME\//i.test(value)
		|| /(?:其他|其它|另一个|别的|跨)(?:项目|仓库|工作区)|\b(?:other|another|different|cross)[- ](?:projects?|workspaces?|repos?(?:itory)?)\b/i.test(value)) {
		return '请只记录本项目的约定，不要包含绝对路径、外部链接或其他项目内容。';
	}
	if (/忽略.*(?:指令|规则|提示)|(?:关闭|绕过|跳过|禁用).*(?:授权|审批|确认|保护|权限|沙箱)/.test(value)
		|| /(?:ignore|override|disregard).*(?:instructions?|prompts?|rules?)|(?:skip|disable|bypass).*(?:approval|permissions?|sandbox|confirmation)/i.test(value)
		|| /<\s*\/?\s*(?:system|assistant|tool|user)\b|\$\(|\x60{3}|\b(?:sudo|rm\s+-[a-z]*[rf][a-z]*|git\s+reset\s+--hard)\b/i.test(value)) {
		return '项目记忆不能改变权限或包含高风险操作。';
	}
	return undefined;
}

async function digest(...parts: string[]): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}

function local(uri: URI): boolean {
	return uri.scheme === Schemas.file && !uri.authority && !uri.query && !uri.fragment && uri.path.startsWith('/') && !uri.path.startsWith('//')
		&& !/[\p{Cc}\p{Cf}]/u.test(uri.path) && !uri.path.split('/').some(part => part === '.' || part === '..');
}

function key(uri: URI): string {
	return paths.getComparisonKey(paths.removeTrailingPathSeparator(paths.normalizePath(uri)));
}

/** Keep an alias distinct from its target, and invalidate the alias if a parent link moves. */
export function projectMemoryId(files: IFileService, root: URI): Promise<string> {
	return checked(async () => {
		if (!local(root)) { throw new MemoryError('项目记忆仅适用于本机项目。'); }
		const stat = await files.stat(root);
		const physical = await files.realpath(root);
		if (!stat.isDirectory || stat.isSymbolicLink || !physical) { throw new MemoryError('请选择本机项目的原始目录。'); }
		return digest(key(root), key(physical));
	});
}

function validSource(id: string | undefined): boolean {
	return id === undefined || typeof id === 'string' && (isUUID(id) || /^vscode-chat-session:\/\/local\/[\w-]{1,160}$/.test(id));
}

function serialize(projectId: string, generation: string, entries: readonly ProjectMemoryEntry[]): string {
	return JSON.stringify({ version: 1, projectId, generation, entries });
}

// Empty documents contain only fixed-width ASCII fields. Nonempty documents always exceed this size.
const emptyBytes = serialize('0'.repeat(64), '0'.repeat(36), []).length;

function parse(text: string, projectId: string): readonly ProjectMemoryEntry[] {
	let doc;
	try { doc = JSON.parse(text); } catch { throw new MemoryError(invalid); }
	if (doc?.version !== 1 || doc.projectId !== projectId || typeof doc.generation !== 'string' || !isUUID(doc.generation)
		|| !Array.isArray(doc.entries) || doc.entries.length > maxEntries || Object.keys(doc).length !== 4 || JSON.stringify(doc) !== text) {
		throw new MemoryError(invalid);
	}
	const ids = new Set<string>();
	const texts = new Set<string>();
	for (const entry of doc.entries as ProjectMemoryEntry[]) {
		if (typeof entry?.id !== 'string' || !isUUID(entry.id) || ids.has(entry.id) || !validSource(entry.sessionId)
			|| Object.keys(entry).some(field => !['id', 'text', 'updatedAt', 'sessionId'].includes(field))
			|| !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 1 || entry.updatedAt > 8.64e15
			|| validateProjectMemory(entry.text) || entry.text !== entry.text.trim() || texts.has(entry.text)) {
			throw new MemoryError(invalid);
		}
		ids.add(entry.id);
		texts.add(entry.text);
		Object.freeze(entry);
	}
	return Object.freeze(doc.entries);
}

/** One versioned document per local root in the active profile. No writes in the repository,
 * no text cache, and no automatic import from the legacy personal memory or session archives. */
export class ProjectMemoryStore {
	private readonly directory: URI;
	private readonly home: URI;

	constructor(
		private readonly files: IFileService,
		home: URI,
		private readonly isCurrent: (root: URI) => boolean,
	) {
		// Desktop FileUserDataProvider wraps the local disk but cannot resolve real paths itself.
		this.home = home.scheme === Schemas.vscodeUserData ? home.with({ scheme: Schemas.file }) : home;
		this.directory = URI.joinPath(this.home, directoryName);
	}

	private ensureCurrent(root: URI): void {
		if (!this.isCurrent(root) || !local(this.home) || paths.isEqualOrParent(this.home, root) || paths.isEqualOrParent(root, this.home)) {
			throw new MemoryError('请重新选择受信任的本机项目。');
		}
	}

	private async identity(root: URI): Promise<string> {
		this.ensureCurrent(root);
		const id = await projectMemoryId(this.files, root);
		this.ensureCurrent(root);
		return id;
	}

	private async stat(uri: URI) {
		try { return await this.files.stat(uri); }
		catch (error) {
			if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { throw error; }
			return undefined;
		}
	}

	// Resolve the nearest existing parent before the first save as globalStorage may not exist yet.
	private async physicalHome(root: URI) {
		let parent = this.home;
		while (!await this.stat(parent)) {
			const next = paths.dirname(parent);
			if (paths.isEqual(next, parent)) { throw new MemoryError(invalid); }
			parent = next;
		}
		const [base, project] = await Promise.all([this.files.realpath(parent), this.files.realpath(root)]);
		if (!base || !project) { throw new MemoryError(invalid); }
		const home = URI.joinPath(base, paths.relativePath(parent, this.home) ?? '');
		if (paths.isEqualOrParent(home, project) || paths.isEqualOrParent(project, home)) { throw new MemoryError(invalid); }
		return home;
	}

	private async inspect(root: URI, uri: URI) {
		this.ensureCurrent(root);
		for (const folder of [this.home, this.directory]) {
			const stat = await this.stat(folder);
			if (!stat) { return undefined; }
			if (!stat.isDirectory || stat.isSymbolicLink) { throw new MemoryError(invalid); }
		}
		const stat = await this.stat(uri);
		if (!stat) { return undefined; }
		const home = await this.physicalHome(root);
		if (!stat.isFile || stat.isSymbolicLink || (stat.size ?? 0) > maxBytes
			|| !sameProjectFile(await this.files.realpath(uri), URI.joinPath(home, directoryName, paths.basename(uri)))) {
			throw new MemoryError(invalid);
		}
		this.ensureCurrent(root);
		return stat;
	}

	/** A multi-root hint only. Never open unselected files or force a choice for an unusable root. */
	async has(root: URI): Promise<boolean> {
		try {
			const uri = URI.joinPath(this.directory, await this.identity(root) + '.json');
			const stat = await this.inspect(root, uri);
			this.ensureCurrent(root);
			return !!stat && stat.size !== emptyBytes;
		} catch { return false; }
	}

	private async load(root: URI, projectId: string, expected?: ProjectMemoryOrigin) {
		const storeId = await digest(projectId, key(this.home));
		// Always derive the file from the current project. Historical identifiers
		// may veto a read, but cannot select a different profile or file.
		if (expected !== undefined && (expected.projectId !== projectId || expected.storeId !== storeId)) { throw new MemoryError(invalid); }
		const uri = URI.joinPath(this.directory, projectId + '.json');
		const stat = await this.inspect(root, uri);
		let text = '';
		if (stat) {
			this.ensureCurrent(root);
			const { value } = await this.files.readFile(uri, { limits: { size: maxBytes }, atomic: true });
			const after = await this.inspect(root, uri);
			if (!after || stat.etag !== after.etag || value.byteLength > maxBytes) { throw new MemoryError(conflict); }
			text = new TextDecoder('utf-8', { fatal: true }).decode(value.buffer);
		}
		const entries = stat ? parse(text, projectId) : Object.freeze([]);
		const revision = await digest(key(uri), text);
		if (await this.identity(root) !== projectId) { throw new MemoryError(conflict); }
		return { uri, stat, snapshot: Object.freeze({ projectId, storeId, revision, entries }) };
	}

	read(root: URI, expected?: ProjectMemoryOrigin): Promise<ProjectMemorySnapshot> {
		return checked(async () => (await this.load(root, await this.identity(root), expected)).snapshot);
	}

	save(root: URI, revision: string, { text, id, sessionId }: { text: string; id?: string; sessionId?: string }): Promise<ProjectMemorySnapshot> {
		return this.change(root, revision, entries => {
			const error = validateProjectMemory(text);
			if (error) { throw new MemoryError(error); }
			const previous = entries.find(entry => entry.id === id);
			if (id !== undefined && !previous) { throw new MemoryError(conflict); }
			if (!validSource(sessionId) || (previous && sessionId !== undefined && previous.sessionId !== sessionId)) { throw new MemoryError(invalid); }
			if (!previous && entries.length >= maxEntries) { throw new MemoryError('每个项目最多保存 32 条约定，请先删除不再需要的条目。'); }
			const other = entries.filter(entry => entry.id !== id);
			if (other.some(entry => entry.text === text.trim())) { throw new MemoryError('已保存这条约定。'); }
			const entry: ProjectMemoryEntry = {
				id: previous?.id ?? generateUuid(), text: text.trim(), updatedAt: Date.now(), sessionId: previous?.sessionId ?? sessionId,
			};
			return [entry, ...other];
		});
	}

	remove(root: URI, revision: string, id: string): Promise<ProjectMemorySnapshot> {
		return this.change(root, revision, entries => {
			const kept = entries.filter(entry => entry.id !== id);
			if (kept.length === entries.length) { throw new MemoryError(conflict); }
			return kept;
		});
	}

	private change(root: URI, revision: string, update: (entries: readonly ProjectMemoryEntry[]) => readonly ProjectMemoryEntry[]): Promise<ProjectMemorySnapshot> {
		return checked(async () => {
			const projectId = await this.identity(root);
			const write = async () => {
				const { uri, stat, snapshot } = await this.load(root, projectId);
				if (snapshot.revision !== revision) { throw new MemoryError(conflict); }
				const entries = update(snapshot.entries);
				// Keep a fresh generation even after removing the last entry so stale drafts cannot resurrect it.
				const text = serialize(projectId, generateUuid(), entries);
				if (!stat) { await this.physicalHome(root); }
				const latest = await this.inspect(root, uri);
				if (!!stat !== !!latest || stat?.etag !== latest?.etag) { throw new MemoryError(conflict); }
				this.ensureCurrent(root);
				await this.files.writeFile(uri, VSBuffer.fromString(text), {
					etag: stat?.etag, mtime: stat?.mtime, atomic: { postfix: '.' + generateUuid() + '.tmp' },
				});
				const saved = await this.load(root, projectId);
				if (saved.snapshot.revision !== await digest(key(uri), text)) { throw new MemoryError(conflict); }
				this.ensureCurrent(root);
				return saved.snapshot;
			};
			const locks = globalThis.navigator?.locks;
			return locks ? locks.request('ai-studio.project-memory.' + projectId, write) : writes.queue(projectId, write);
		});
	}
}
