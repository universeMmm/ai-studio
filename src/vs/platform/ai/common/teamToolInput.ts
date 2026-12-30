/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import { getBuiltInTools, withoutCommandOutputFile } from './aiTools.js';
import type { AITool } from './aiTypes.js';
import { projectConfigDigest } from './projectTemplateInput.js';
import type { TeamInputOverview } from './teamModelInput.js';
import { memberAgentTool, memberMessageTool } from './teamSubagents.js';
import { builtInPolicy, type BuiltInPolicy, type ToolPolicyState } from './toolPolicyInput.js';

/** Only shipped definitions actually offered on the wire. The local rule
 * is part of each digest. An old receipt never authorizes an operation. */
export interface MemberToolReceipt {
	readonly v: 1;
	readonly definitions: readonly string[];
	readonly commands?: string;
}

type Scope = NonNullable<TeamInputOverview['scope']>;
const maxTools = 32;
const version = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const definition = ({ name, description, input_schema }: AITool) => JSON.stringify([name, description, input_schema]);

export function validMemberTools(receipt: MemberToolReceipt, count: number): boolean {
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.v !== 1
		|| !Object.hasOwn(receipt, 'v') || !Object.hasOwn(receipt, 'definitions')
		|| Object.keys(receipt).length !== (Object.hasOwn(receipt, 'commands') ? 3 : 2)
		|| Object.hasOwn(receipt, 'commands') && !version(receipt.commands)
		|| !Array.isArray(receipt.definitions) || count < 1 || count > maxTools || receipt.definitions.length !== count
		|| Object.keys(receipt.definitions).length !== count) { return false; }
	const unique = new Set(receipt.definitions);
	return unique.size === count && Array.from(unique).every(version);
}

async function catalog(scope: Scope, profile: string, policy: BuiltInPolicy) {
	if (!version(scope.repository) || !profile || !profile.isWellFormed()) { return; }
	const digest = async (kind: string, value: unknown) => {
		const bytes = VSBuffer.fromString(JSON.stringify([kind, scope.repository, scope.session, scope.request, profile, value]));
		try { return await projectConfigDigest(bytes); }
		finally { bytes.buffer.fill(0); }
	};
	try {
		// Include the command form without stdoutFile and all restricted
		// Agent schemas. Never fingerprint an extension or a generated tool.
		const tools = getBuiltInTools().flatMap(tool => tool.name === 'run_command' ? [tool, withoutCommandOutputFile(tool)] : [tool]);
		tools.push(memberMessageTool(), memberAgentTool('Explore'), memberAgentTool('verification'), memberAgentTool('general-purpose'));
		const [entries, commands] = await Promise.all([
			Promise.all(tools.map(async tool => {
				const key = definition(tool);
				const hash = await digest('studio-member-tool-v1', [key, policy.rules[tool.name]]);
				return [key, { hash, name: tool.name }] as const;
			})),
			digest('studio-member-commands-v1', [policy.approval, policy.sandbox]),
		]);
		return { entries: new Map(entries), commands };
	} catch { return; }
}

/** Prepare once per recorded turn. Recheck only the rules for offered tools
 * on each transport attempt, including retries and read-only resumptions. */
export async function prepareMemberTools(scope: Scope, profile: string, configuration: IConfigurationService) {
	const policy = builtInPolicy(configuration);
	const prepared = policy && await catalog(scope, profile, policy);
	if (!prepared) { return; }
	return (tools: readonly AITool[], child: boolean) => {
		if (!tools.length || tools.length > maxTools) { return; }
		const names = new Set<string>();
		const definitions: string[] = [];
		for (const tool of tools) {
			const entry = prepared.entries.get(definition(tool));
			if (!entry || names.has(entry.name) || !Object.hasOwn(policy.rules, entry.name) || policy.rules[entry.name] === 'deny') { return; }
			if (child && (entry.name === 'Agent' || entry.name === 'SendMessage')) { return; }
			names.add(entry.name);
			definitions.push(entry.hash);
		}
		const commands = names.has('run_command');
		return (): MemberToolReceipt | undefined => {
			const current = builtInPolicy(configuration);
			if (!current || Array.from(names).some(name => current.rules[name] !== policy.rules[name])
				|| commands && (current.approval !== policy.approval || current.sandbox !== policy.sandbox)) { return; }
			return { v: 1, definitions: [...definitions], ...(commands && { commands: prepared.commands }) };
		};
	};
}

export type MemberToolCapture = Awaited<ReturnType<typeof prepareMemberTools>>;

export async function reviewMemberTools(info: TeamInputOverview, profile: string, policy: BuiltInPolicy | undefined): Promise<ToolPolicyState> {
	if (!info.scope || !policy || !info.requests.length || info.requests.some(item => !item.memberConnection
		|| !item.memberTools || !validMemberTools(item.memberTools, item.tools))) { return 'unavailable'; }
	const current = await catalog(info.scope, profile, policy);
	if (!current) { return 'unavailable'; }
	const known = new Map(Array.from(current.entries.values(), ({ hash, name }) => [hash, name]));
	let changed = false, commands = false;
	for (const { memberTools } of info.requests) {
		const names = memberTools!.definitions.map(key => known.get(key));
		if (names.includes(undefined)) { changed = true; }
		else if (names.includes('run_command') !== !!memberTools!.commands || new Set(names).size !== names.length) { return 'unavailable'; }
		if (memberTools!.commands && memberTools!.commands !== current.commands) { commands = true; }
	}
	return changed ? commands ? 'bothChanged' : 'rulesChanged' : commands ? 'commandsChanged' : 'same';
}
