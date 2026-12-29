/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, type IFileService, toFileOperationResult } from '../../files/common/files.js';

export const agentRuleName = 'AGENT.md';
export const directoryRuleNames = [agentRuleName, 'AGENTS.md'] as const;

/** Fixed discovery order at the root. AISTUDIO.md supplements either mode. */
export function additionalRootRuleNames(legacy: boolean) {
	return legacy ? ['AISTUDIO.md', 'CLAUDE.md', 'AGENTS.md'] as const : ['AISTUDIO.md'] as const;
}
export type GlobalRuleName = typeof agentRuleName | 'CLAUDE.md';

// Retain the original three values in saved request receipts.
export const ruleScopes = ['global', 'project', 'both', 'session', 'globalSession', 'projectSession', 'all'] as const;
export type RuleScope = typeof ruleScopes[number];

export function includesGlobalRules(scope: RuleScope | undefined): boolean {
	return scope === 'global' || scope === 'both' || scope === 'globalSession' || scope === 'all';
}

export function includesProjectRules(scope: RuleScope): boolean {
	return scope === 'project' || scope === 'both' || scope === 'projectSession' || scope === 'all';
}

export function includesSessionRules(scope: RuleScope): boolean {
	return scope === 'session' || scope === 'globalSession' || scope === 'projectSession' || scope === 'all';
}

export function globalRulePath(name: GlobalRuleName): string {
	return '.ai-studio/' + name;
}

/** Only confirmed absence permits the previous names. An empty file disables
 * the old defaults. A directory, link or denied lookup must not restore them. */
export async function ruleFileMode(files: Pick<IFileService, 'stat'>, directory: URI): Promise<'agent' | 'legacy' | undefined> {
	try {
		const stat = await files.stat(URI.joinPath(directory, agentRuleName));
		return stat.isFile && !stat.isSymbolicLink ? 'agent' : undefined;
	} catch (error) {
		return toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND ? 'legacy' : undefined;
	}
}
