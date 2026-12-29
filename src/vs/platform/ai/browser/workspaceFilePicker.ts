/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../base/common/async.js';
import { isWindows } from '../../../base/common/platform.js';
import { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import { FileOperationResult, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import type { AskUserQuestionInput } from '../common/aiTypes.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { matchWorkspaceTargets, resolveWorkspaceChoice, workspaceFileRequest, type WorkspaceTarget } from '../common/workspaceTargets.js';
import { fileAlreadyExistsMessage, StudioFileDenied } from './studioFileEdits.js';

/** One picker per user turn, shared by local delegates. Parallel reads must
 * not overwrite the pending question or ask twice for the same target. */
export class WorkspaceFilePicker {
	private readonly queue = new Sequencer();
	private readonly choices = new Map<string, string | undefined>();

	constructor(
		private readonly files: IFileService,
		private readonly folders: readonly { name: string; root: string }[],
		private readonly ask: ((input: AskUserQuestionInput) => Promise<string>) | undefined,
		private readonly instruction: string | undefined,
	) { }

	async pick(path: string, allowCreate: boolean, verify: (path: string) => Promise<string>, signal?: AbortSignal, interactive = true, onMissing?: (path: string) => void): Promise<WorkspaceTarget> {
		return this.queue.queue(() => this.select(path, allowCreate, verify, interactive, signal, onMissing));
	}

	private async select(path: string, allowCreate: boolean, verify: (path: string) => Promise<string>, interactive: boolean, signal?: AbortSignal, onMissing?: (path: string) => void): Promise<WorkspaceTarget> {
		const check = () => {
			if (signal?.aborted) { throw new StudioFileDenied('选择已失效，未处理文件。'); }
		};
		let unavailable: WorkspaceTarget | undefined;
		const options = {
			allowCreate, userPath: this.instruction,
			unavailable: (target: WorkspaceTarget) => { unavailable = target; },
			exists: async (absolute: string) => {
				check();
				if (isSensitiveFile(absolute)) { throw new StudioFileDenied('无法选择受保护的文件。'); }
				const verified = URI.file(await verify(absolute));
				try {
					const stat = await this.files.stat(verified);
					if (!stat.isFile || stat.isSymbolicLink) { throw new StudioFileDenied('该路径不是可核对的普通文件。'); }
					return true;
				} catch (err) {
					if (toFileOperationResult(err) === FileOperationResult.FILE_NOT_FOUND) { return false; }
					throw err;
				}
			},
			findByName: (root: string, name: string) => this.findByName(root, name, check),
		};
		const collect = () => matchWorkspaceTargets(path, this.folders, options);
		const candidates = await collect();
		check();
		if (!candidates.length) {
			if (unavailable?.exists) { throw new StudioFileDenied(fileAlreadyExistsMessage); }
			if (unavailable) { onMissing?.(unavailable.path); }
			throw new StudioFileDenied('工作区内未找到目标文件，请核对路径。');
		}
		const key = (value: string) => isWindows ? value.toLowerCase() : value;
		const identifiers = [...new Set(candidates.map(c => key(c.relativePath)))];
		const basename = identifiers[0].split('/').pop()!;
		const query = 'name:' + basename;
		const simpleName = (isWindows ? path.replace(/\\/g, '/') : path).replace(/^\.\//, '');
		const broad = key(simpleName) === basename || key(workspaceFileRequest(this.instruction ?? '') ?? '') === basename || identifiers.length > 1;
		const remember = (target: WorkspaceTarget | undefined) => {
			const selected = target && key(target.path);
			if (target) { this.choices.set(key(target.relativePath), selected); }
			else { for (const id of identifiers) { this.choices.set(id, undefined); } }
			// Keep the query even if the selected file disappears or a later
			// call guesses a different subdirectory for the same bare filename.
			if (broad) { this.choices.set(query, selected); }
		};
		const known = () => {
			const chosen = new Set([query, ...identifiers].filter(id => this.choices.has(id)).map(id => this.choices.get(id)));
			if (!chosen.size) { return undefined; }
			const match = candidates.find(c => chosen.has(key(c.path)));
			if (!match || chosen.size !== 1) { throw new StudioFileDenied('本轮已取消选择或原目标已变化，请重新指定路径。'); }
			return match;
		};
		if (candidates.length === 1) {
			const result = known() ?? candidates[0];
			remember(result);
			return result;
		}
		const cached = known();
		if (cached) { remember(cached); return cached; }
		if (!interactive || !this.ask) { throw new StudioFileDenied('多个项目包含同名目标，请明确指定项目和文件。'); }
		const answer = await this.ask({
			header: localize('studio.chooseFile.header', '选择目标文件'),
			question: localize('studio.chooseFile.question', '请选择本轮要操作的项目和路径'),
			workspaceTarget: true,
			options: candidates.map(c => ({ label: c.label, description: c.path })),
		});
		check();
		const choice = resolveWorkspaceChoice(candidates, answer);
		if (!choice) {
			remember(undefined);
			throw new StudioFileDenied('用户未选择目标，未处理文件。');
		}
		const latest = (await collect()).find(c => c.path === choice.path && c.exists === choice.exists);
		check();
		if (!latest) { throw new StudioFileDenied('所选目标已变化，未处理文件。'); }
		remember(latest);
		return latest;
	}

	/** Refuse an incomplete answer rather than silently choosing the first hit. */
	private async findByName(root: string, name: string, check: () => void): Promise<string[]> {
		const excluded = new Set(['.git', '.ai-studio', 'node_modules', '.build', 'dist', 'out']);
		const pending = [URI.file(root)];
		const found: string[] = [];
		let remaining = 100_000;
		while (pending.length) {
			check();
			if (--remaining < 0) { throw new StudioFileDenied('搜索范围过大，请指定项目和相对路径。'); }
			const children = (await this.files.resolve(pending.pop()!)).children;
			if (!children) { throw new StudioFileDenied('无法完整核对项目文件，请指定相对路径。'); }
			remaining -= children.length;
			if (remaining < 0) { throw new StudioFileDenied('搜索范围过大，请指定项目和相对路径。'); }
			for (const child of children) {
				if (child.isSymbolicLink || isSensitiveFile(child.resource.fsPath)) { continue; }
				if (child.isDirectory) {
					if (!excluded.has(child.name)) { pending.push(child.resource); }
				} else if (child.isFile && (isWindows ? child.name.toLowerCase() === name.toLowerCase() : child.name === name)) {
					if (found.length >= 100) { throw new StudioFileDenied('同名文件过多，请指定项目和相对路径。'); }
					found.push(child.resource.fsPath);
				}
			}
		}
		return found;
	}
}
