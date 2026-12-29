/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import { equals } from '../../../base/common/objects.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import { getUserAIConfiguration } from './aiSecurityConfiguration.js';
import { type BuiltInInput, prepareBuiltIns, validBuiltInInput } from './builtInInput.js';
import type { InputRecord } from './inputRecord.js';
import { projectConfigDigest } from './projectTemplateInput.js';
import { builtInToolRules } from './toolPermissions.js';
import type { ToolDecision } from './toolPolicy.js';

/** Only the effective local settings for built-in tools. No grants,
 * environment capabilities, tool arguments, or external registry IDs. */
export interface BuiltInPolicy {
	readonly rules: Readonly<Record<string, ToolDecision | 'default'>>;
	readonly approval: string;
	readonly sandbox: string;
}

export type ToolPolicyReceipt = {
	readonly attempt: number;
	readonly rules: string;
	readonly commands: string;
} & ({ readonly v: 1 } | { readonly v: 2; readonly builtIns: BuiltInInput });

export interface ToolPolicyBinding {
	readonly repository: string;
	readonly question: string;
	readonly rules: string;
	readonly commands: string;
	readonly builtIns?: BuiltInInput;
}

export type ToolPolicyState = 'same' | 'rulesChanged' | 'commandsChanged' | 'bothChanged' | 'unavailable';

export function builtInPolicy(configuration: IConfigurationService): BuiltInPolicy | undefined {
	try {
		const approval = getUserAIConfiguration<string>(configuration, 'ai.commandApproval', 'unsafe');
		const sandbox = getUserAIConfiguration<string>(configuration, 'ai.commandSandbox', 'required');
		if (!['all', 'unsafe', 'none'].includes(approval) || !['required', 'off'].includes(sandbox)) { return; }
		const rules = builtInToolRules(configuration);
		if (rules.read_file === 'deny') { return; }
		return { rules, approval, sandbox };
	} catch { return; }
}

const version = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

async function versions(repository: string, question: string, policy: BuiltInPolicy) {
	if (!version(repository) || !version(question)) { return; }
	const digest = async (name: string, value: unknown) => {
		const bytes = VSBuffer.fromString(JSON.stringify([name, repository, question, value]));
		try { return await projectConfigDigest(bytes); }
		finally { bytes.buffer.fill(0); }
	};
	try {
		const [rules, commands] = await Promise.all([
			digest('studio-builtin-rules-v1', policy.rules),
			digest('studio-command-settings-v1', [policy.approval, policy.sandbox]),
		]);
		return { rules, commands };
	} catch { return; }
}

export function captureToolPolicy(repository: string, question: string, configuration: IConfigurationService) {
	const policy = builtInPolicy(configuration);
	if (!policy) { return; }
	return {
		pending: versions(repository, question, policy),
		builtIns: prepareBuiltIns(repository, question),
		current: () => equals(policy, builtInPolicy(configuration)),
		permits: (name: string) => Object.hasOwn(policy.rules, name) && policy.rules[name] !== 'deny',
	};
}

export async function reviewToolPolicy(binding: ToolPolicyBinding, policy: BuiltInPolicy | undefined): Promise<ToolPolicyState> {
	if (!policy || !version(binding.rules) || !version(binding.commands)) { return 'unavailable'; }
	const current = await versions(binding.repository, binding.question, policy);
	if (!current) { return 'unavailable'; }
	const rules = current.rules === binding.rules;
	const commands = current.commands === binding.commands;
	return rules ? commands ? 'same' : 'commandsChanged' : commands ? 'rulesChanged' : 'bothChanged';
}

export function validToolPolicy(receipt: ToolPolicyReceipt, record: InputRecord): boolean {
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== (receipt.v === 2 ? 5 : 4)
		|| !['v', 'attempt', 'rules', 'commands'].every(key => Object.hasOwn(receipt, key))
		|| receipt.v !== 1 && receipt.v !== 2 || !version(receipt.rules) || !version(receipt.commands)
		|| !record.modelInput || record.modelInput.attempt !== receipt.attempt || record.question?.attempt !== receipt.attempt
		|| record.retryOf !== undefined) { return false; }
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	return !!attempt?.scope && attempt.tools > 0 && attempt.purpose === 'chat' && attempt.delegate === undefined
		&& (receipt.v === 1 || Object.hasOwn(receipt, 'builtIns') && validBuiltInInput(receipt.builtIns, attempt.tools));
}
