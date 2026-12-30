/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IConfigurationService, IConfigurationValue } from '../../configuration/common/configuration.js';
import { classifyTool, registeredToolNames, resolveToolPolicy, type ToolDecision, type ToolPolicyContext } from './toolPolicy.js';

export const toolPermissionsSetting = 'ai.toolPermissions';
export const externalToolPermissionPattern = /^(?:mcp|extension):\S(?:.*\S)?$/;

/** The host's registry identity, independent of the name exposed to the model. */
export interface ExternalToolIdentity {
	readonly type: 'mcp' | 'extension';
	readonly id: string;
}

/** Legacy adapters without a registry ID cannot match a local rule by alias. */
export function toolPermissionKey(name: string, external?: ExternalToolIdentity | true): string | undefined {
	if (external === undefined) {
		return classifyTool(name).scope === 'unknown' ? undefined : name;
	}
	if (!external || external === true || (external.type !== 'mcp' && external.type !== 'extension') || typeof external.id !== 'string') {
		return undefined;
	}
	const key = external.type + ':' + external.id;
	return externalToolPermissionPattern.test(key) ? key : undefined;
}

function readRule(settings: unknown, key: string): ToolDecision | undefined {
	if (settings === undefined) { return undefined; }
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) { return 'deny'; }
	if (!Object.hasOwn(settings, key)) { return undefined; }
	const rule = (settings as Record<string, unknown>)[key];
	return rule === 'allow' || rule === 'confirm' ? rule : 'deny';
}

/** Re-read before dispatch and after an approval. Never use merged user, workspace or extension defaults. */
export function getToolRule(configuration: IConfigurationService, name: string, external?: ExternalToolIdentity | true): ToolDecision | undefined {
	const key = toolPermissionKey(name, external);
	if (!key) { return external === true ? undefined : 'deny'; }
	return effectiveRule(configuration.inspect<unknown>(toolPermissionsSetting), key);
}

/** One consistent read for a historical comparison. Dispatch must always
 * use getToolRule with the live configuration. */
export function builtInToolRules(configuration: IConfigurationService) {
	const settings = configuration.inspect<unknown>(toolPermissionsSetting);
	return Object.fromEntries([...registeredToolNames].sort().map(name => [name, effectiveRule(settings, name) ?? 'default'] as const));
}

function effectiveRule(settings: IConfigurationValue<unknown>, key: string): ToolDecision | undefined {
	const local = readRule(settings.userLocalValue, key);
	const policy = readRule(settings.policyValue, key);
	if (local === 'deny' || policy === 'deny') { return 'deny'; }
	// Adding cell-aware tools must not relax existing file permissions.
	if (key === 'NotebookRead' || key === 'NotebookEdit') {
		const inherited = effectiveRule(settings, key === 'NotebookRead' ? 'read_file' : 'edit_file');
		if (inherited === 'deny' || key === 'NotebookEdit' && effectiveRule(settings, 'NotebookRead') === 'deny') { return 'deny'; }
		if (inherited === 'confirm') { return 'confirm'; }
	}
	if (local === 'confirm' || policy === 'confirm') { return 'confirm'; }
	return local ?? policy;
}

type ConfiguredToolPolicyContext = Omit<ToolPolicyContext, 'rule' | 'external'> & { readonly external?: ExternalToolIdentity | true };

/** External tools always require the host approval path, even with an explicit allow rule. */
export function resolveConfiguredToolPolicy(configuration: IConfigurationService, name: string, context: ConfiguredToolPolicyContext = {}): ToolDecision {
	return resolveToolPolicy(name, {
		...context, external: context.external !== undefined,
		rule: getToolRule(configuration, name, context.external),
	});
}
