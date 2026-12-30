/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { hash } from '../../../base/common/hash.js';
import { isWindows } from '../../../base/common/platform.js';
import { extUri, extUriIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import type { IWorkspaceContextService, IWorkspaceFolder } from '../../workspace/common/workspace.js';
import { parseProjectConfiguration, projectConfigBytes, projectConfigPath, type TurnProject } from '../common/projectConfiguration.js';
import { sameProjectFile } from '../common/projectRules.js';
import { projectConfigDigest } from '../common/projectTemplateInput.js';
import { directoryRuleNames } from '../common/ruleFiles.js';
import { matchWorkspaceTargets, workspaceFileRequest } from '../common/workspaceTargets.js';

const paths = isWindows ? extUriIgnorePathCase : extUri;

async function stat(files: Pick<IFileService, 'stat'>, uri: URI) {
	try { return await files.stat(uri); }
	catch (error) {
		if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { throw error; }
		return undefined;
	}
}

export class ProjectConfigurationError extends ExpectedError {
	constructor(folder: IWorkspaceFolder, reason: string, readonly resource?: URI) {
		super(folder.name + '/' + projectConfigPath + '　' + reason);
	}
}

/** Parse only a verified local file inside the chosen root. Resolve afresh for every request. */
export async function loadProjectConfiguration(files: Pick<IFileService, 'stat' | 'realpath' | 'readFile'>, folder: IWorkspaceFolder, token: CancellationToken) {
	if (token.isCancellationRequested) { return undefined; }
	const uri = URI.joinPath(folder.uri, projectConfigPath);
	try {
		const directory = await stat(files, extUri.dirname(uri));
		if (!directory) { return undefined; }
		if (directory.isSymbolicLink || !directory.isDirectory) { throw new ProjectConfigurationError(folder, '配置目录需要是项目内的普通目录。'); }
		const before = await stat(files, uri);
		if (!before) { return undefined; }
		const root = await files.realpath(folder.uri);
		const canonical = root && URI.joinPath(root, projectConfigPath);
		const real = await files.realpath(uri);
		if (!canonical || !real || !before.isFile || before.isSymbolicLink || !sameProjectFile(real, canonical)) {
			throw new ProjectConfigurationError(folder, '无法核对配置文件的位置。请使用项目内的普通文件。');
		}
		if (before.size !== undefined && before.size > projectConfigBytes) { throw new ProjectConfigurationError(folder, '配置文件不能超过 64 KiB。', uri); }
		const { value } = await files.readFile(uri, { limits: { size: projectConfigBytes } }, token);
		const after = await stat(files, uri);
		if (!after?.isFile || after.isSymbolicLink || before.etag !== after.etag || value.byteLength > projectConfigBytes
			|| !sameProjectFile(await files.realpath(uri), canonical)) {
			throw new ProjectConfigurationError(folder, '读取期间配置文件已变化，请重试。');
		}
		let text: string;
		try { text = new TextDecoder('utf-8', { fatal: true }).decode(value.buffer); }
		catch { throw new ProjectConfigurationError(folder, '请用 UTF-8 保存配置。', uri); }
		try {
			const config = parseProjectConfiguration(text);
			const configDigest = await projectConfigDigest(value).catch(() => undefined);
			return { config, configUri: uri, configDisk: after.etag ? hash([real.toString(), after.etag]) : undefined, configDigest };
		} catch (error) {
			if (error instanceof ExpectedError) { throw new ProjectConfigurationError(folder, error.message, uri); }
			throw error;
		}
	} catch (error) {
		if (token.isCancellationRequested) { return undefined; }
		if (error instanceof ProjectConfigurationError) { throw error; }
		throw new ProjectConfigurationError(folder, '无法读取项目配置。请检查文件权限后重试。');
	}
}

async function hasProjectSettings(files: IFileService, root: URI, target?: URI): Promise<boolean> {
	// The presence of an invalid configuration must also trigger selection.
	try {
		const directory = await stat(files, URI.joinPath(root, '.ai-studio'));
		if (directory && (directory.isSymbolicLink || !directory.isDirectory || await stat(files, URI.joinPath(root, projectConfigPath))
			|| await stat(files, URI.joinPath(root, '.ai-studio', 'rules')))) { return true; }
		for (const name of [...directoryRuleNames, 'AISTUDIO.md', 'CLAUDE.md']) {
			if (await stat(files, URI.joinPath(root, name))) { return true; }
		}
		const relative = target && paths.relativePath(root, target);
		if (relative) {
			let uri = root;
			for (const segment of relative.split('/').slice(0, -1)) {
				uri = URI.joinPath(uri, segment);
				const child = await stat(files, uri);
				if (!child?.isDirectory || child.isSymbolicLink) { break; }
				for (const name of directoryRuleNames) {
					if (await stat(files, URI.joinPath(uri, name))) { return true; }
				}
			}
		}
		return false;
	} catch { return true; }
}

interface ProjectRequest {
	readonly files: IFileService;
	readonly workspace: IWorkspaceContextService;
	readonly trusted: boolean;
	readonly instruction: string;
	readonly attachments: readonly URI[];
	readonly requireSingleRoot?: boolean;
	readonly hasProjectMemory?: (root: URI) => Promise<boolean>;
	readonly token: CancellationToken;
	readonly choose: (folders: readonly IWorkspaceFolder[], targets: ReadonlyMap<IWorkspaceFolder, URI>) => Promise<IWorkspaceFolder | undefined>;
}

/** Only explicit user inputs and host workspace identities can choose a project.
 * Never inspect the expanded prompt, model arguments, history or retrieved text. */
export async function resolveTurnProject({ files, workspace, instruction, attachments, trusted, token, choose, requireSingleRoot = false, hasProjectMemory }: ProjectRequest): Promise<TurnProject | undefined> {
	if (token.isCancellationRequested) { return undefined; }
	const workspaceFolders = workspace.getWorkspace().folders;
	const folders = workspaceFolders.filter(folder => folder.uri.scheme === 'file' && !folder.uri.authority);
	if (!trusted || !folders.length) { return { trusted, root: folders.length === 1 ? folders[0].uri : undefined }; }
	const targets = new Map<IWorkspaceFolder, URI>();
	const path = workspaceFileRequest(instruction);
	if (path) {
		try {
			const candidates = await matchWorkspaceTargets(path, folders.map(({ uri, name }) => ({ root: uri.fsPath, name })), {
				userPath: instruction, allowCreate: true,
				exists: async candidate => (await stat(files, URI.file(candidate)))?.isFile === true,
			});
			for (const candidate of candidates) {
				const uri = URI.file(candidate.path);
				const folder = workspace.getWorkspaceFolder(uri);
				if (folder && folder.uri.fsPath === candidate.root) { targets.set(folder, uri); }
			}
		} catch { /* Uncertain targets are never a reason to select the first project. */ }
	}
	const attached = new Map<IWorkspaceFolder, URI[]>();
	for (const uri of attachments) {
		const folder = workspace.getWorkspaceFolder(uri);
		if (!folder || !folders.includes(folder)) { continue; }
		const group = attached.get(folder) ?? [];
		group.push(uri);
		attached.set(folder, group);
	}
	const focus = (folder: IWorkspaceFolder) => targets.get(folder) ?? (attached.get(folder)?.length === 1 ? attached.get(folder)![0] : undefined);
	// Tools see all workspace roots unless restricted, even when only one
	// local folder qualifies for project selection.
	const restrictRoot = requireSingleRoot && workspaceFolders.length > 1 || folders.length > 1 && (await Promise.all(folders.map(async folder =>
		await hasProjectSettings(files, folder.uri, focus(folder)) || await hasProjectMemory?.(folder.uri)))).some(Boolean);
	let selected = folders.length === 1 ? folders[0] : targets.size === 1 ? [...targets.keys()][0] : attached.size === 1 ? [...attached.keys()][0] : undefined;
	if (!selected && restrictRoot) {
		if (token.isCancellationRequested) { return undefined; }
		const choices = targets.size > 1 ? folders.filter(folder => targets.has(folder)) : folders;
		selected = await choose(choices, targets);
		if (!selected) { return undefined; }
		if (!choices.includes(selected)) { throw new ExpectedError('项目选择已失效。'); }
	}
	if (token.isCancellationRequested) { return undefined; }
	if (!selected) { return { trusted }; }
	const root = selected.uri;
	const current = () => folders.includes(selected) && paths.isEqual(workspace.getWorkspaceFolder(root)?.uri, root)
		&& paths.isEqual(workspace.getWorkspaceFolder(URI.joinPath(root, projectConfigPath))?.uri, root);
	if (!current()) { throw new ProjectConfigurationError(selected, '工作区范围已变化，请重新选择项目。'); }
	const loaded = await loadProjectConfiguration(files, selected, token);
	if (token.isCancellationRequested) { return undefined; }
	if (!current()) {
		throw new ProjectConfigurationError(selected, '工作区范围已变化，请重新选择项目。');
	}
	return { root, target: focus(selected), trusted, restrictRoot: restrictRoot || !!loaded && folders.length > 1, ...loaded };
}
