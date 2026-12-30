/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstat, mkdir, realpath, rmdir } from 'fs/promises';
import { dirname, isAbsolute, join } from '../../../base/common/path.js';
import { extUriBiasedIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { isUUID } from '../../../base/common/uuid.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import type { runAICommand } from './commandRunner.js';

export interface LocalFileScope {
	readonly sender: Pick<NodeJS.EventEmitter, 'once' | 'removeListener'>;
	readonly workspace: string;
	readonly roots: readonly URI[];
	isCurrent(): boolean;
}

interface WorktreeGrant {
	readonly sender: LocalFileScope['sender'];
	readonly workspace: string;
	readonly source: string;
	readonly sourceId: string;
	readonly targetId: string;
	readonly signal: AbortSignal;
	revoke(): void;
}

async function directoryId(path: string): Promise<string | undefined> {
	try {
		const stat = await lstat(path, { bigint: true });
		if (stat.isDirectory() && await realpath(path) === path) { return stat.dev + ':' + stat.ino; }
	} catch { /* Missing or inaccessible directories are not authorized. */ }
	return undefined;
}

async function sourceId(roots: readonly URI[], source: string): Promise<string | undefined> {
	for (const uri of roots) {
		if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment || isSensitiveFile(uri.fsPath)) { continue; }
		if (await realpath(uri.fsPath).catch(() => undefined) === source) { return directoryId(source); }
	}
	return undefined;
}

/** A sibling of a nested checkout may still sit inside another active root.
 * Check both the selected paths and any aliases of their parent directories. */
export async function overlapsWorkspace(roots: readonly URI[], target: string): Promise<boolean> {
	const candidate = URI.file(target);
	const overlaps = (root: URI) => extUriBiasedIgnorePathCase.isEqualOrParent(candidate, root) || extUriBiasedIgnorePathCase.isEqualOrParent(root, candidate);
	for (const uri of roots) {
		if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment) { continue; }
		if (overlaps(uri) || overlaps(URI.file(await realpath(uri.fsPath).catch(() => uri.fsPath)))) { return true; }
	}
	return false;
}

/** Only directories created here can temporarily extend a window's native file roots. */
export class WorktreeGrants {
	private readonly grants = new Map<string, WorktreeGrant>();

	constructor(private readonly run: typeof runAICommand, private readonly lifetimeMs = 30 * 60_000) { }

	async create(scope: LocalFileScope, source: string, id: string, signal: AbortSignal): Promise<string> {
		const denied = new Error('无法核对工作树的来源或目标目录。');
		if (typeof id !== 'string' || !isUUID(id) || typeof source !== 'string' || !isAbsolute(source)
			|| dirname(source) === source || isSensitiveFile(source) || !scope.isCurrent()) { throw denied; }
		const origin = await sourceId(scope.roots, source);
		const path = source + '_wt_' + id;
		if (!origin || this.grants.has(path) || !scope.isCurrent()) { throw denied; }
		if (await overlapsWorkspace(scope.roots, path)) { throw new Error('工作树与已打开的项目重叠，请单独打开所选仓库。'); }
		signal.throwIfAborted();
		// A workspace may be only a subdirectory of a larger repository.
		// Copying the ancestor checkout would silently expand the file boundary.
		const git = (args: string[]) => this.run({ command: 'git', args, cwd: source, shell: false, timeout: 30000, maxBuffer: 1024 * 1024 }, signal);
		const top = await git(['rev-parse', '--show-toplevel']);
		if (top.exitCode !== 0 || top.stdoutTruncated || top.stdout.replace(/\r?\n$/, '') !== source
			|| await directoryId(source) !== origin || !scope.isCurrent()) { throw denied; }
		signal.throwIfAborted();
		// Git accepts an existing empty directory. Reserve it exclusively before
		// invoking Git so a pre-existing directory or link can never be adopted.
		await mkdir(path, { mode: 0o700 });
		const target = await directoryId(path);
		if (!target) { throw denied; }
		try {
			if (!scope.isCurrent()) { throw denied; }
			signal.throwIfAborted();
			const result = await git(['worktree', 'add', '--detach', path, 'HEAD']);
			if (result.exitCode !== 0) { throw new Error(result.stderr || 'Git worktree creation failed.'); }
			if (!(await lstat(join(path, '.git'))).isFile() || await directoryId(path) !== target
				|| await sourceId(scope.roots, source) !== origin || !scope.isCurrent()) { throw denied; }
			signal.throwIfAborted();
		} catch (error) {
			// Never recursively delete a partial checkout or changes made by a user.
			if (await directoryId(path) === target) { await rmdir(path).catch(() => {}); }
			throw error;
		}

		const { sender, workspace } = scope;
		const controller = new AbortController();
		const revoke = () => {
			clearTimeout(timer);
			sender.removeListener('destroyed', revoke);
			this.grants.delete(path);
			controller.abort();
		};
		const timer = setTimeout(revoke, this.lifetimeMs);
		sender.once('destroyed', revoke);
		this.grants.set(path, { sender, workspace, source, sourceId: origin, targetId: target, signal: controller.signal, revoke });
		return path;
	}

	async lookup(scope: LocalFileScope, path: string): Promise<{ root: URI; signal: AbortSignal } | undefined> {
		const grant = this.grants.get(path);
		if (!grant || grant.sender !== scope.sender) { return undefined; }
		if (scope.workspace !== grant.workspace || !scope.isCurrent()
			|| await sourceId(scope.roots, grant.source) !== grant.sourceId || await directoryId(path) !== grant.targetId || !scope.isCurrent()) {
			if (!grant.signal.aborted) { grant.revoke(); }
			return undefined;
		}
		return grant.signal.aborted ? undefined : { root: URI.file(path), signal: grant.signal };
	}

	release(sender: LocalFileScope['sender'], path: string): boolean {
		const grant = this.grants.get(path);
		if (!grant || sender !== grant.sender) { return false; }
		grant.revoke();
		return true;
	}
}
