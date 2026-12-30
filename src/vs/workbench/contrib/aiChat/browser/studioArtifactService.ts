/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { ExpectedError } from '../../../../base/common/errors.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { basename, dirname, isEqual, isEqualOrParent } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { artifactByteLimit, artifactCountLimit, artifactDigest, artifactFormat, artifactLocation, artifactStorageLimit, localArtifactPath, readArtifact, sameArtifact, validArtifactBytes } from '../../../../platform/ai/common/artifactVersions.js';
import { IStudioArtifacts, type StudioArtifact, type StudioArtifactReceipt, type StudioArtifactTurn } from '../../../../platform/ai/common/studioArtifacts.js';
import { physicalFile, normalizeFileRealpath } from '../../../../platform/ai/common/physicalFile.js';
import { IEnvironmentService } from '../../../../platform/environment/common/environment.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';

interface Archive {
	readonly address: URI;
	readonly key: string;
	readonly items: StudioArtifact[];
	readonly highest: Map<string, number>;
}

type Delivery = Pick<StudioArtifact, 'toolCallId' | 'name' | 'source' | 'relativePath' | 'root' | 'hunkId'>;

export class StudioArtifactService extends Disposable implements IStudioArtifacts {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private readonly writes = new Sequencer();
	private readonly removed = new Set<string>();
	private archive: Archive;
	private revision = 0;

	constructor(
		@IFileService private readonly files: IFileService,
		@IEnvironmentService private readonly environment: IEnvironmentService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IStorageService private readonly storage: IStorageService,
		@IUserDataProfileService private readonly profiles: IUserDataProfileService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IChatService private readonly chat: IChatService,
	) {
		super();
		this.archive = this.load();
		const invalidate = () => { this.revision++; this.changed.fire(); };
		this._register(trust.onDidChangeTrust(invalidate));
		this._register(workspace.onDidChangeWorkspaceFolders(invalidate));
		this._register(profiles.onDidChangeCurrentProfile(() => {
			this.removed.clear();
			this.archive = this.load();
			invalidate();
		}));
		this._register(chat.onDidDisposeSession(e => {
			for (const resource of e.sessionResources) {
				if (chat.isLocalSessionDeleted?.(resource)) { this.forget(this.archive, resource.toString()); }
			}
		}));
	}

	private forget(archive: Archive, session: string): void {
		if (this.removed.has(session)) { return; }
		this.removed.add(session);
		if (this.archive === archive) { this.changed.fire(); }
		void this.writes.queue(async () => {
			for (const item of archive.items.filter(item => item.sessionId === session)) {
				try { await this.erase(archive, item); }
				catch { /* Keep access revoked. Retry inaccessible files when this profile next loads. */ }
			}
		});
	}

	private load(): Archive {
		const profile = this.profiles.currentProfile.id;
		const key = 'aiStudio.artifacts.v1.' + profile;
		const address = URI.joinPath(this.environment.workspaceStorageHome, this.workspace.getWorkspace().id, 'ai-studio-artifacts', profile);
		const items: StudioArtifact[] = [];
		const highest = new Map<string, number>();
		const saved = this.storage.getObject(key, StorageScope.WORKSPACE);
		let total = 0;
		if (Array.isArray(saved)) {
			for (const raw of saved.slice(0, artifactCountLimit)) {
				const item = readArtifact(raw);
				if (!item || total + item.bytes > artifactStorageLimit || items.some(existing => existing.key === item.key
					|| sameArtifact(item, existing) !== (item.id === existing.id)
					|| item.id === existing.id && item.version <= existing.version)) { continue; }
				total += item.bytes;
				items.push(Object.freeze(item));
				const last = Number.isSafeInteger(raw.highest) && raw.highest < Number.MAX_SAFE_INTEGER ? raw.highest : 0;
				highest.set(item.id, Math.max(highest.get(item.id) ?? 0, item.version, last));
			}
		}
		const archive = { key, address, items, highest };
		// A profile can be inactive, or this delayed service not yet instantiated,
		// when a user permanently clears a conversation.
		for (const session of new Set(items.map(item => item.sessionId))) {
			let resource: URI;
			try { resource = URI.parse(session, true); } catch { continue; }
			if (this.chat.isLocalSessionDeleted?.(resource)) { this.forget(archive, session); }
		}
		return archive;
	}

	private save(archive: Archive): void {
		if (archive.items.length) {
			this.storage.store(archive.key, archive.items.map(item => ({ ...item, highest: archive.highest.get(item.id) })), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		} else {
			this.storage.remove(archive.key, StorageScope.WORKSPACE);
		}
		if (archive === this.archive) { this.changed.fire(); }
	}

	list(sessionId: string, requestId?: string): readonly StudioArtifact[] {
		if (!this.trust.isWorkspaceTrusted() || this.removed.has(sessionId)) { return []; }
		return this.archive.items.filter(item => item.sessionId === sessionId && (requestId === undefined || item.requestId === requestId));
	}

	private available(item: StudioArtifact): boolean {
		return this.trust.isWorkspaceTrusted() && !this.removed.has(item.sessionId) && this.archive.items.includes(item);
	}

	/** Only generated UUIDs are used as filenames. The workspace and profile directories
	 * must still resolve under the host's storage home before reading or deleting bytes. */
	private async location(archive: Archive, key: string, create = false): Promise<URI> {
		const home = this.environment.workspaceStorageHome;
		if (home.scheme !== 'file' || !isEqualOrParent(archive.address, home)) { throw new ExpectedError('本机产物目录不可用。'); }
		if (create) { await this.files.createFolder(archive.address); }
		const [base, folder] = await Promise.all([physicalFile(this.files, home), physicalFile(this.files, archive.address)]);
		if (!base || !folder || !isEqual(URI.joinPath(base, archive.address.path.slice(home.path.length + 1)), folder)) {
			throw new ExpectedError('产物目录已变更，请检查本机存储。');
		}
		const path = URI.joinPath(folder, key + '.bin');
		if (!create && !isEqual(await physicalFile(this.files, path), path)) { throw new ExpectedError('未找到此版本，请检查本机存储或打开当前文件。'); }
		return path;
	}

	beginTurn(sessionId: string, requestId: string): StudioArtifactTurn {
		const archive = this.archive;
		const revision = this.revision;
		const current = () => revision === this.revision && this.trust.isWorkspaceTrusted() && !this.removed.has(sessionId);
		const publish = async (delivery: Delivery, data: VSBuffer, mime?: string): Promise<StudioArtifactReceipt> => {
			const format = artifactFormat(delivery.name);
			if (!format || (delivery.source === 'image') !== (format.kind === 'image') || mime && format.mime !== mime) { return {}; }
			const limit = artifactByteLimit(format.kind);
			if (data.byteLength > limit) { return { artifactIssue: '产物超过 ' + limit / (1024 * 1024) + ' MB，未保留此版本。' }; }
			const bytes = data.clone();
			if (!validArtifactBytes(format.kind, format.mime, bytes)) { return { artifactIssue: '内容格式或图片尺寸不受支持，未保留此版本。' }; }
			return this.writes.queue(async () => {
				if (!current()) { return { artifactIssue: '任务所属环境已变更，未保留此版本。' }; }
				if (archive.items.length >= artifactCountLimit || archive.items.reduce((sum, item) => sum + item.bytes, bytes.byteLength) > artifactStorageLimit) {
					return { artifactIssue: '本机产物存储已满。请清除不再需要的版本后重试。' };
				}
				const id = archive.items.find(item => sameArtifact({ sessionId, ...delivery }, item))?.id ?? generateUuid();
				const key = generateUuid();
				const version = (archive.highest.get(id) ?? 0) + 1;
				const digest = await artifactDigest(bytes);
				const item = readArtifact({ id, key, version, digest, sessionId, requestId, ...delivery, ...format, createdAt: Date.now(), bytes: bytes.byteLength });
				if (!item || !current()) { return { artifactIssue: '产物来源无法核对，未保留此版本。' }; }
				const path = await this.location(archive, key, true);
				await this.files.createFile(path, bytes, { overwrite: false });
				if (!current()) {
					await this.files.del(path);
					return { artifactIssue: '任务所属环境已变更，未保留此版本。' };
				}
				archive.items.push(Object.freeze(item));
				archive.highest.set(id, version);
				try { this.save(archive); }
				catch (error) {
					archive.items.pop();
					await this.files.del(path);
					throw error;
				}
				return { artifacts: [{ id, key, version, digest }] };
			});
		};
		return {
			file: (toolCallId, hunk, source, data) => {
				if (!hunk.workspaceRoot || !hunk.relativePath || hunk.editorModel || hunk.external || hunk.notebook || hunk.kind === 'delete') { return Promise.resolve({}); }
				const root = URI.file(hunk.workspaceRoot).toString();
				const location = artifactLocation(root, hunk.relativePath);
				if (!location || !isEqual(location, normalizeFileRealpath(URI.file(hunk.filePath))) || this.workspace.getWorkspaceFolder(location)?.uri.toString() !== root) { return Promise.resolve({}); }
				return publish({ toolCallId, name: basename(location), root, relativePath: hunk.relativePath, hunkId: hunk.id, source }, data);
			},
			image: (toolCallId, name, mime, data) => publish({ toolCallId, name, source: 'image' }, data, mime),
		};
	}

	async read(item: StudioArtifact): Promise<VSBuffer> {
		if (!this.available(item)) { throw new ExpectedError('此版本已清除或当前工作区不受信任。'); }
		let bytes: VSBuffer;
		try {
			const path = await this.location(this.archive, item.key);
			bytes = (await this.files.readFile(path, { limits: { size: artifactByteLimit(item.kind) } })).value;
		} catch { throw new ExpectedError('此版本文件缺失或无法读取，请切换版本或打开当前文件。'); }
		if (bytes.byteLength !== item.bytes || await artifactDigest(bytes) !== item.digest || !validArtifactBytes(item.kind, item.mime, bytes) || !this.available(item)) {
			throw new ExpectedError('此版本内容校验失败，请切换版本或打开当前文件。');
		}
		return bytes;
	}

	async source(item: StudioArtifact): Promise<URI | undefined> {
		if (!this.available(item) || !item.root || !item.relativePath) { return undefined; }
		const original = artifactLocation(item.root, item.relativePath);
		if (!original || this.workspace.getWorkspaceFolder(original)?.uri.toString() !== item.root) { return undefined; }
		try {
			const [path, root] = await Promise.all([physicalFile(this.files, original), physicalFile(this.files, URI.parse(item.root))]);
			if (path && root && localArtifactPath(path) && isEqual(path, URI.joinPath(root, item.relativePath))
				&& (await this.files.stat(path)).isFile && this.available(item) && this.workspace.getWorkspaceFolder(original)?.uri.toString() === item.root) { return original; }
		} catch { /* The workspace file may have moved. Its version is independent. */ }
		return undefined;
	}

	async sourceMatches(item: StudioArtifact): Promise<boolean> {
		try {
			const path = await this.source(item);
			if (!path) { return false; }
			const { value } = await this.files.readFile(path, { limits: { size: artifactByteLimit(item.kind) } });
			return value.byteLength === item.bytes && await artifactDigest(value) === item.digest && this.available(item);
		} catch { return false; }
	}

	async exportVersion(item: StudioArtifact, target: URI): Promise<void> {
		if (!localArtifactPath(target) || artifactFormat(basename(target))?.mime !== item.mime) {
			throw new ExpectedError('请选择同格式的本机文件，避开敏感目录或可执行文件。');
		}
		const bytes = await this.read(item);
		const parent = await physicalFile(this.files, dirname(target));
		if (!parent || !localArtifactPath(parent) || !this.available(item)) { throw new ExpectedError('无法确认导出目录，请重新选择。'); }
		const path = URI.joinPath(parent, basename(target));
		try { await this.files.createFile(path, bytes, { overwrite: false }); }
		catch { throw new ExpectedError('无法另存。请选择可写目录中的新文件名，已有文件不会被覆盖。'); }
	}

	private async erase(archive: Archive, item: StudioArtifact): Promise<void> {
		try {
			const path = await this.location(archive, item.key);
			await this.files.del(path, { recursive: false });
		} catch (error) {
			if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND && await this.files.exists(URI.joinPath(archive.address, item.key + '.bin'))) {
				throw new ExpectedError('清除失败，请检查本机产物目录后重试。');
			}
		}
		archive.items.splice(archive.items.indexOf(item), 1);
		if (!archive.items.some(other => other.id === item.id)) { archive.highest.delete(item.id); }
		this.save(archive);
	}

	remove(item: StudioArtifact): Promise<void> {
		return this.writes.queue(async () => {
			if (this.available(item)) { await this.erase(this.archive, item); }
		});
	}
}

registerSingleton(IStudioArtifacts, StudioArtifactService, InstantiationType.Delayed);
