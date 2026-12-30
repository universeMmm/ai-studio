/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { DisposableStore } from '../../../base/common/lifecycle.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import type { IWorkspaceContextService } from '../../workspace/common/workspace.js';
import type { IWorkspaceTrustManagementService } from '../../workspace/common/workspaceTrust.js';
import { getToolRule, toolPermissionsSetting } from './toolPermissions.js';

/** Both attempts share the original policy and sandbox exclusions. The host
 * still asks for each send and each patch/check, even for an explicit allow. */
export function capturePagingRunPermissions(
	configuration: IConfigurationService,
	trust: Pick<IWorkspaceTrustManagementService, 'isWorkspaceTrusted' | 'onDidChangeTrust'>,
	workspace: Pick<IWorkspaceContextService, 'getWorkspace' | 'onDidChangeWorkspaceFolders'>,
	lifetime: DisposableStore,
	onRevoked: () => void,
) {
	if (!trust.isWorkspaceTrusted()) { return; }
	const ruleFor = (tool: string) => getToolRule(configuration, tool) ?? 'default';
	const rules = ['read_file', 'write_file', 'edit_file', 'run_command'].map(tool => ({ tool, rule: ruleFor(tool) }));
	if (rules.some(entry => entry.rule === 'deny')) { return; }
	const { id, folders } = workspace.getWorkspace();
	const routes = folders.map(folder => folder.uri);

	const revoked = new AbortController();
	const revoke = () => {
		if (revoked.signal.aborted) { return; }
		revoked.abort();
		onRevoked();
	};
	// Listen before asynchronous preparation. An observed change invalidates
	// the run even when the previous value is restored before the next check.
	lifetime.add(trust.onDidChangeTrust(revoke));
	lifetime.add(workspace.onDidChangeWorkspaceFolders(revoke));
	lifetime.add(configuration.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration(toolPermissionsSetting)) { revoke(); }
	}));
	const current = () => {
		if (revoked.signal.aborted) { return false; }
		const live = workspace.getWorkspace();
		if (!trust.isWorkspaceTrusted() || live.id !== id || live.folders.length !== routes.length
			|| routes.some((uri, index) => uri.toString() !== live.folders[index].uri.toString())
			|| rules.some(({ tool, rule }) => ruleFor(tool) !== rule)) {
			revoke();
		}
		return !revoked.signal.aborted;
	};
	return { rules, routes, current, revoke, signal: revoked.signal };
}
