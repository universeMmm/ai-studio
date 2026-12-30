/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { hash } from '../../../base/common/hash.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { isAbsolute } from '../../../base/common/path.js';
import { env } from '../../../base/common/process.js';
import { extUriBiasedIgnorePathCase as paths } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import type { IBaseFileStatWithMetadata, IFileService } from '../../files/common/files.js';
import type { IWorkspaceFolder } from '../../workspace/common/workspace.js';
import { emptyGlobalScope, emptyGlobalVersion, personalRuleLimit, personalRuleScope, personalRuleVersion, type PersonalRuleBinding } from '../common/personalRuleInput.js';
import { projectConfigPath } from '../common/projectConfiguration.js';
import { sameProjectFile } from '../common/projectRules.js';
import { agentRuleName, type GlobalRuleName, globalRulePath, ruleFileMode } from '../common/ruleFiles.js';
import { getToolRule, toolPermissionsSetting } from '../common/toolPermissions.js';
import { loadProjectConfiguration } from './projectConfiguration.js';
import { inspectGlobalRulePresence, localRuleLocation as local } from './personalRulePresence.js';

interface PersonalRuleSource {
	readonly binding: PersonalRuleBinding;
	readonly folder: IWorkspaceFolder;
	readonly profile: string;
	readonly configuration: IConfigurationService;
	readonly files: IFileService;
	readonly current: () => boolean;
	readonly invalidate: () => void;
	readonly isDirty: (uri: URI) => boolean;
}

function unchanged(before: IBaseFileStatWithMetadata, after: IBaseFileStatWithMetadata): boolean {
	return before.etag === after.etag && before.ctime === after.ctime && before.size === after.size
		&& local(after.resource) && sameProjectFile(before.resource, after.resource);
}

/** Created on explicit request. Only the host selects the personal rule. Never
 * accept a home directory, file path, or fallback text from the project or chat. */
export function startPersonalRuleReview(source: PersonalRuleSource) {
	const { files, configuration, binding, folder, profile } = source;
	const lifetime = new DisposableStore();
	const root = folder.uri;
	const config = URI.joinPath(root, projectConfigPath);
	const homePath = env.HOME || env.USERPROFILE;
	const home = homePath && isAbsolute(homePath) ? URI.file(homePath) : undefined;
	const preferred = home && URI.joinPath(home, globalRulePath(agentRuleName));
	let legacy: URI | undefined;
	const provider = files.getProvider('file');
	let watched: { project: URI; target: URI; preferred: URI } | undefined;
	const inputs = () => [config, preferred, legacy, watched?.target, watched?.preferred];
	const current = () => {
		try {
			return !lifetime.isDisposed && !!provider && files.getProvider('file') === provider && source.current()
				&& folder.uri.toString() === root.toString() && folder.uri.fsPath === root.fsPath
				&& !!preferred && (env.HOME || env.USERPROFILE) === homePath && getToolRule(configuration, 'read_file') !== 'deny'
				&& !inputs().some(file => file && source.isDirty(file));
		} catch { return false; }
	};
	const invalidate = () => {
		if (lifetime.isDisposed) { return; }
		lifetime.dispose();
		source.invalidate();
	};
	lifetime.add(configuration.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration(toolPermissionsSetting)) { invalidate(); }
	}));
	lifetime.add(files.onDidChangeFileSystemProviderRegistrations(event => {
		if (event.scheme === 'file') { invalidate(); }
	}));
	const affects = (uri: URI) => inputs().some(file => file && paths.isEqualOrParent(file, uri));
	lifetime.add(files.onDidRunOperation(event => {
		if (affects(event.resource) || event.target && affects(event.target.resource)) { invalidate(); }
	}));
	lifetime.add(files.onDidFilesChange(event => {
		if (inputs().some(file => file && event.affects(file))) { invalidate(); }
	}));

	const compare = async (token: CancellationToken): Promise<'same' | 'different' | 'unavailable'> => {
		const allowed = () => !token.isCancellationRequested && current();
		const guard = async <T>(read: () => Promise<T>): Promise<T> => {
			if (!allowed()) { throw new CancellationError(); }
			const result = await read();
			if (!allowed()) { throw new CancellationError(); }
			return result;
		};
		try {
			if (!allowed() || !local(root) || !local(home) || !preferred || !profile || paths.isEqualOrParent(preferred, root)
				|| hash(root.toString()) !== binding.root) { return 'unavailable'; }
			const matchesScope = async (name: GlobalRuleName) => binding.scope === await guard(() =>
				personalRuleScope(binding.repository, binding.question, profile, root, home, name));
			const metadata = binding.source === null;
			const primary = !metadata && await matchesScope(agentRuleName);
			if (metadata) {
				if (binding.bytes !== 0) { return 'unavailable'; }
				const scope = await guard(() => emptyGlobalScope(binding.repository, binding.question, profile, root, home));
				if (binding.scope !== scope) { return 'unavailable'; }
			} else if (!primary && !await matchesScope('CLAUDE.md')) {
				return 'unavailable';
			}
			const relative = globalRulePath(primary ? agentRuleName : 'CLAUDE.md');
			const logical = URI.joinPath(home, relative);
			if (!primary) { legacy = logical; }
			if (!allowed() || paths.isEqualOrParent(logical, root)) { return 'unavailable'; }
			// A workspace can be opened through a link. Test both namespaces
			// before looking up any personal file or reading project settings.
			const real = (uri: URI) => guard(() => files.realpath(uri));
			const project = await real(root);
			const base = await real(home);
			if (!local(base) || !local(project)) { return 'unavailable'; }
			const target = URI.joinPath(base, relative);
			const preferredTarget = URI.joinPath(base, globalRulePath(agentRuleName));
			if ([project, root].some(folder => paths.isEqualOrParent(target, folder) || paths.isEqualOrParent(logical, folder))
				|| source.isDirty(target) || source.isDirty(preferredTarget)) { return 'unavailable'; }
			if (watched && (!sameProjectFile(target, watched.target) || !sameProjectFile(project, watched.project))) { return 'unavailable'; }
			const permitted = async () => {
				const loaded = await guard(() => loadProjectConfiguration({
					stat: uri => guard(() => files.stat(uri)),
					realpath: real,
					readFile: (...args) => guard(() => files.readFile(...args)),
				}, folder, token));
				return !loaded?.config.disabledTools.includes('read_file');
			};
			const matches = async (uri: URI, expected: URI) => {
				const resolved = await real(uri);
				return local(resolved) && sameProjectFile(resolved, expected);
			};
			const inspectChild = async (path: string, file: boolean) => {
				const uri = URI.joinPath(base, path);
				const stat = await guard(() => files.stat(uri));
				if (stat.isSymbolicLink !== false || stat.isFile !== file || stat.isDirectory !== !file
					|| !local(stat.resource) || !sameProjectFile(stat.resource, uri)
					|| !await matches(URI.joinPath(home, path), uri)) { return; }
				return stat;
			};
			const inspect = async () => {
				if (!await inspectChild('.ai-studio', false)) { return; }
				// A newly created AGENT.md supersedes even a byte-identical legacy file.
				if (!primary && await guard(() => ruleFileMode(files, URI.joinPath(base, '.ai-studio'))) !== 'legacy') { return; }
				const stat = await inspectChild(relative, true);
				if (!stat || typeof stat.etag !== 'string' || !stat.etag || !Number.isFinite(stat.ctime)
					|| !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > personalRuleLimit
					|| !await matches(root, project) || !await matches(home, base)) { return; }
				return stat;
			};
			if (!await permitted()) { return 'unavailable'; }
			const watch = () => {
				if (watched) { return; }
				watched = { project, target, preferred: preferredTarget };
				lifetime.add(files.watch(target));
				if (!primary) { lifetime.add(files.watch(preferredTarget)); }
			};
			if (metadata) {
				// The old prompt contained no global rule. Never read a newly
				// created file, even after the user asks to compare this source.
				const check = () => guard(() => inspectGlobalRulePresence(files, root, home, allowed, { project, base }));
				const state = await check();
				if (!state || !allowed()) { return 'unavailable'; }
				watch();
				if (!await permitted() || state !== await check() || !allowed()) { return 'unavailable'; }
				if (state === 'present') { return 'different'; }
				return await guard(() => emptyGlobalVersion(binding.scope, state)) === binding.version ? 'same' : 'different';
			}
			const before = await inspect();
			if (!before || !allowed() || source.isDirty(target)) { return 'unavailable'; }
			watch();
			const read = before.size ? await guard(() => files.readFile(target, { limits: { size: before.size }, atomic: true }, token)) : undefined;
			if (read && (!unchanged(before, read) || before.size !== read.value.byteLength)) { return 'unavailable'; }
			const version = read && await guard(() => personalRuleVersion(binding.scope, read.value));
			if (!await permitted()) { return 'unavailable'; }
			const after = await inspect();
			if (!after || !unchanged(before, after) || !allowed()) { return 'unavailable'; }
			if (!before.size) { return 'different'; }
			if (!read || !version) { return 'unavailable'; }
			if (version !== binding.version) { return 'different'; }
			return new TextEncoder().encode(read.value.toString().trim()).length === binding.bytes ? 'same' : 'unavailable';
		} catch { return 'unavailable'; }
	};
	return { current, compare, dispose: () => lifetime.dispose() };
}
