/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Limiter, raceCancellationError } from '../../../../../base/common/async.js';
import type { CancellationToken } from '../../../../../base/common/cancellation.js';
import { CancellationError, ExpectedError, isCancellationError } from '../../../../../base/common/errors.js';
import { isWindows } from '../../../../../base/common/platform.js';
import { extUri, extUriIgnorePathCase } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { inProject, sameProjectFile } from '../../../../../platform/ai/common/projectRules.js';
import type { AgentSkill } from '../../../../../platform/ai/common/agentSkills.js';
import { projectSkillByteLimit } from '../../../../../platform/ai/common/projectSkillInput.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import type { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../../platform/workspace/common/workspaceTrust.js';
import { IPathService } from '../../../../services/path/common/pathService.js';
import { IWorkingCopyService } from '../../../../services/workingCopy/common/workingCopyService.js';
import { ICustomizationHarnessService } from '../../common/customizationHarnessService.js';
import { PromptsConfig } from '../../common/promptSyntax/config/config.js';
import { isSkillFilename } from '../../common/promptSyntax/config/promptFileLocations.js';
import { PromptFileParser } from '../../common/promptSyntax/promptFileParser.js';
import { PromptsType } from '../../common/promptSyntax/promptTypes.js';
import { type IChatPromptSlashCommand, IPromptsService, PromptsStorage } from '../../common/promptSyntax/service/promptsService.js';

export type StudioSkill = Omit<AgentSkill, 'selected'>;

const paths = isWindows ? extUriIgnorePathCase : extUri;
const maxBytes = projectSkillByteLimit;
const changed = '技能、来源或启用状态已变化，请重新选择。';
class SkillError extends ExpectedError { }

interface SkillOrigin {
	readonly base: URI;
	readonly source: string;
	readonly scope: StudioSkill['scope'];
}

/** A harness label alone is not a filesystem grant. In particular, local
 * discovery can include a parent repository or another workspace folder. */
function origin(command: IChatPromptSlashCommand, workspace: IWorkspaceContextService, root: URI | undefined | 'workspace', home: URI): SkillOrigin | undefined {
	const { uri, storage } = command;
	const owner = workspace.getWorkspaceFolder(uri);
	if (owner && root !== 'workspace' && !paths.isEqual(root, owner.uri)) { return undefined; }
	let scope: StudioSkill['scope'];
	let label: string;
	let base: URI;
	switch (storage) {
		case PromptsStorage.local:
			if (!owner) { return undefined; }
			scope = 'project';
			label = workspace.getWorkspace().folders.some(folder => folder.name === owner.name && folder.index !== owner.index)
				? owner.name + ' (' + (owner.index + 1) + ')' : owner.name;
			base = owner.uri;
			break;
		case PromptsStorage.user:
			if (owner) { return undefined; }
			scope = 'user';
			label = '用户';
			base = home;
			break;
		case PromptsStorage.plugin:
			if (!command.pluginUri) { return undefined; }
			scope = 'plugin';
			label = '插件 ' + paths.basename(command.pluginUri);
			base = command.pluginUri;
			break;
		case PromptsStorage.extension:
			if (!command.extension?.identifier.value) { return undefined; }
			scope = 'extension';
			label = '扩展 ' + command.extension.identifier.value;
			base = command.extension.extensionLocation;
			break;
		default: return undefined;
	}
	if (!inProject(uri, base, [])) { return undefined; }
	const relative = paths.relativePath(base, paths.dirname(uri));
	if (!relative || /[\\/\p{Cc}\p{Cf}\u2028\u2029]/u.test(label) || /[\u2028\u2029]/u.test(relative)) { return undefined; }
	return { base, scope, source: label + ' · ' + relative };
}

async function version(files: IFileService, uri: URI, base: URI, token: CancellationToken) {
	const [directory, stat, physical, file] = await raceCancellationError(Promise.all([
		files.stat(base), files.stat(uri), files.realpath(base), files.realpath(uri),
	]), token);
	const relative = paths.relativePath(base, uri);
	if (!directory.isDirectory || directory.isSymbolicLink || !stat.isFile || stat.isSymbolicLink || !relative || !physical
		|| !sameProjectFile(file, URI.joinPath(physical, relative))) { throw new SkillError(changed); }
	return { stamp: JSON.stringify([physical.toString(), stat.ctime, stat.mtime, stat.size, stat.etag]), size: stat.size };
}

/** The slash registry already discovers header metadata. Only the selected
 * entry may open its body here, and only after rechecking the original URI. */
export async function discoverStudioSkills(accessor: ServicesAccessor, session: URI, root: URI | undefined | 'workspace', token: CancellationToken,
	projectReview?: { readonly selected: ReadonlySet<string>; current(): boolean }): Promise<readonly StudioSkill[]> {
	const workspace = accessor.get(IWorkspaceContextService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const configuration = accessor.get(IConfigurationService);
	const prompts = accessor.get(IPromptsService);
	const harness = accessor.get(ICustomizationHarnessService);
	const files = accessor.get(IFileService);
	const copies = accessor.get(IWorkingCopyService);
	const home = accessor.get(IPathService).userHome({ preferLocal: true });
	const initialWorkspace = workspace.getWorkspace().id;
	const enabled = () => (!projectReview || projectReview.current()) && trust.isWorkspaceTrusted() && workspace.getWorkspace().id === initialWorkspace
		&& configuration.getValue(PromptsConfig.USE_AGENT_SKILLS) === true
		&& (!root || root === 'workspace' || paths.isEqual(workspace.getWorkspaceFolder(root)?.uri, root));
	if (token.isCancellationRequested) { throw new CancellationError(); }
	if (!enabled()) { return []; }
	const list = (cancel: CancellationToken) => raceCancellationError(harness.getSlashCommands(session, cancel), cancel);
	const candidates = await list(token);
	const disabled = prompts.getDisabledPromptFiles(PromptsType.skill);
	const seen = new Set<string>();
	const folders = () => PromptsConfig.promptSourceFolders(configuration, PromptsType.skill);
	const locations = folders();
	const inspect = async (command: IChatPromptSlashCommand): Promise<StudioSkill | undefined> => {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		const { uri, name, description = '', userInvocable: manual, disableModelInvocation } = command;
		if (projectReview && (!manual || command.storage !== PromptsStorage.local || !projectReview.selected.has(uri.toString()))) { return undefined; }
		if (!enabled()) { return undefined; }
		if (command.type !== PromptsType.skill || !isSkillFilename(paths.basename(uri)) || disabled.has(uri) || copies.isDirty(uri)
			|| !name || name.length > 128 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) { return undefined; }
		const automatic = !disableModelInvocation && !!description.trim();
		if (!manual && (!automatic || root === 'workspace')) { return undefined; }
		const selected = origin(command, workspace, root, home);
		if (!selected || seen.has(paths.getComparisonKey(uri))) { return undefined; }
		const { source, scope, base } = selected;
		const allowed = (roots: typeof locations) => scope === 'extension' || scope === 'plugin' || roots.some(folder =>
			folder.storage === command.storage && paths.isEqual(paths.dirname(paths.dirname(uri)),
				URI.joinPath(base, folder.storage === PromptsStorage.user ? folder.path.slice(2) : folder.path)));
		if (!allowed(locations)) { return undefined; }
		seen.add(paths.getComparisonKey(uri));
		let initial;
		try { initial = await version(files, uri, selected.base, token); }
		catch (error) {
			if (isCancellationError(error)) { throw error; }
			return undefined;
		}
		const current = () => enabled() && allowed(folders()) && !copies.isDirty(uri) && !prompts.getDisabledPromptFiles(PromptsType.skill).has(uri);
		if (!current()) { return undefined; }
		const verify = async (cancel: CancellationToken) => {
			if (cancel.isCancellationRequested) { throw new CancellationError(); }
			if (!current()) { throw new SkillError(changed); }
			const registration = (await list(cancel)).find(item => item.type === PromptsType.skill && paths.isEqual(item.uri, uri));
			if (!current()) { throw new SkillError(changed); }
			const location = registration && origin(registration, workspace, root, home);
			if (!registration || !location || location.source !== source || location.scope !== scope || !paths.isEqual(location.base, base)
				|| registration.name !== name || (registration.description ?? '') !== description || registration.userInvocable !== manual
				|| !!registration.disableModelInvocation !== !!disableModelInvocation
				|| (await version(files, uri, base, cancel)).stamp !== initial.stamp || !current()) { throw new SkillError(changed); }
		};
		return {
			uri, name, description, scope, source, manual, automatic,
			async load(cancel, observeProjectFile) {
				try {
					await verify(cancel);
					if (cancel.isCancellationRequested) { throw new CancellationError(); }
					if (!current()) { throw new SkillError(changed); }
					if (initial.size > maxBytes) { throw new SkillError('技能文件超过 64 KiB，未加载。'); }
					const data = await raceCancellationError(files.readFile(uri, { limits: { size: maxBytes } }, cancel), cancel);
					if (data.value.byteLength !== initial.size || data.value.byteLength > maxBytes) { throw new SkillError(changed); }
					const text = new TextDecoder('utf-8', { fatal: true }).decode(data.value.buffer);
					const { header, body } = new PromptFileParser().parse(uri, text);
					if (!body || !text.slice(body.offset).trim() || header?.errors.length || text.includes('\0')) {
						throw new SkillError('技能文件缺少正文或格式不正确，未加载。');
					}
					if ((header?.userInvocable ?? true) !== manual || !!header?.disableModelInvocation !== !!disableModelInvocation
						|| (header?.description !== undefined && header.description !== description)) { throw new SkillError(changed); }
					await verify(cancel);
					if (cancel.isCancellationRequested) { throw new CancellationError(); }
					if (scope === 'project') { observeProjectFile?.(base, data.value); }
					return text;
				} catch (error) {
					if (isCancellationError(error)) { throw new CancellationError(); }
					if (error instanceof SkillError) { throw error; }
					throw new SkillError('无法完整读取技能，请检查文件后重试。');
				}
			}
		};
	};
	// Bound filesystem concurrency without serializing an entire user's catalog.
	const limiter = new Limiter<StudioSkill | undefined>(8);
	try {
		const skills = await Promise.all(candidates.map(command => limiter.queue(() => inspect(command))));
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (!enabled()) { return []; }
		const revoked = prompts.getDisabledPromptFiles(PromptsType.skill);
		return skills.filter((item): item is StudioSkill => !!item && !revoked.has(item.uri) && !copies.isDirty(item.uri));
	} finally { limiter.dispose(); }
}
