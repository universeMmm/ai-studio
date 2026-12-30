/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore, type IDisposable } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { getAIStudioIpcRenderer } from '../../../../platform/ai/common/desktopIpc.js';
import { isGitInputMatches, type GitInputCapture, type GitInputMatch, type GitInputQuery } from '../../../../platform/ai/common/gitInput.js';
import { getToolRule, toolPermissionsSetting } from '../../../../platform/ai/common/toolPermissions.js';
import { isTurnBaseline, type TurnBaseline } from '../../../../platform/ai/common/turnBaseline.js';
import { isTurnContents, type TurnContents, type VerifiedStart } from '../../../../platform/ai/common/turnContents.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';

export interface TurnObservation {
	readonly baseline?: TurnBaseline;
	readonly contents?: TurnContents;
	readonly matches: readonly (GitInputMatch | null)[];
}

function unavailable(reason: Extract<TurnBaseline, { ok: false }>['reason']): TurnObservation {
	return { baseline: { ok: false, reason }, matches: [] };
}

/** Only changes to the effective local read rule invalidate this observation. */
export function watchTurnReadAccess(configuration: IConfigurationService, invalidate: () => void): IDisposable {
	let previous = getToolRule(configuration, 'read_file');
	return configuration.onDidChangeConfiguration(event => {
		if (!event.affectsConfiguration(toolPermissionsSetting)) { return; }
		const current = getToolRule(configuration, 'read_file');
		if (current === previous) { return; }
		previous = current;
		invalidate();
	});
}

/** One bounded read. Never resolve a historical path or use saved permissions. */
export async function captureTurnBaseline(accessor: ServicesAccessor, token: CancellationToken, queries: readonly GitInputQuery[] = [], expected?: string | VerifiedStart): Promise<TurnObservation> {
	if (token.isCancellationRequested) { return unavailable('cancelled'); }
	const workspace = accessor.get(IWorkspaceContextService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const configuration = accessor.get(IConfigurationService);
	const workingCopies = accessor.get(IWorkingCopyService);
	const { folders, id: workspaceId } = workspace.getWorkspace();
	if (!folders.length) { return { matches: [] }; }
	if (folders.length !== 1) { return unavailable('multiRoot'); }
	const ipc = getAIStudioIpcRenderer();
	if (!ipc || folders[0].uri.scheme !== 'file') { return unavailable('unsupported'); }
	if (!trust.isWorkspaceTrusted()) { return unavailable('untrusted'); }
	if (getToolRule(configuration, 'read_file') === 'deny') { return unavailable('permission'); }
	const dirty = () => workingCopies.dirtyWorkingCopies.some(copy => workspace.isInsideWorkspace(copy.resource));
	if (dirty()) { return unavailable('dirty'); }
	const id = generateUuid();
	const listeners = new DisposableStore();
	let invalidated = false;
	const invalidate = () => {
		if (invalidated) { return; }
		invalidated = true;
		void ipc.invoke('vscode:ai-studio:cancelExec', id).catch(() => {});
	};
	listeners.add(token.onCancellationRequested(invalidate));
	listeners.add(workspace.onDidChangeWorkspaceFolders(invalidate));
	listeners.add(trust.onDidChangeTrust(invalidate));
	listeners.add(watchTurnReadAccess(configuration, invalidate));
	listeners.add(workingCopies.onDidChangeDirty(copy => { if (workspace.isInsideWorkspace(copy.resource)) { invalidate(); } }));
	try {
		const root = folders[0].uri.toString();
		const inspect = typeof expected === 'object' ? expected : undefined;
		const result = await ipc.invoke<GitInputCapture & { contents?: TurnContents }>('vscode:ai-studio:gitBaseline', id, workspaceId,
			root, queries, typeof expected === 'string' ? expected : inspect?.repository, inspect).catch(() => undefined);
		const current = workspace.getWorkspace();
		if (token.isCancellationRequested) { return unavailable('cancelled'); }
		if (!trust.isWorkspaceTrusted()) { return unavailable('untrusted'); }
		if (getToolRule(configuration, 'read_file') === 'deny') { return unavailable('permission'); }
		if (invalidated || dirty() || current.id !== workspaceId
			|| current.folders.length !== 1 || current.folders[0].uri.toString() !== root) { return unavailable('changed'); }
		if (!result || !isTurnBaseline(result.baseline)) { return unavailable('git'); }
		if (!result.baseline.ok) { return unavailable(result.baseline.reason); }
		if (!isGitInputMatches(result.matches, queries)) { return unavailable('git'); }
		if (inspect && (!equals(result.baseline, inspect) || !isTurnContents(result.contents, inspect))) { return unavailable('changed'); }
		return result;
	} catch { return unavailable('git'); }
	finally { listeners.dispose(); }
}
