/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import type { URI } from '../../../base/common/uri.js';
import { withinAttachmentBudget } from './inlineInput.js';
import type { InputRecord, InputSource } from './inputRecord.js';
import { localRuleLimits, ruleBytesVersion, ruleDigest } from './localRuleInput.js';
import { agentRuleName, type GlobalRuleName } from './ruleFiles.js';

export const personalRuleLimit = localRuleLimits.bytes;

export type EmptyGlobalRule = 'missing' | 'empty' | 'legacyEmpty';

/** An absent global rule has no submitted source and authorizes metadata
 * checks only. Do not infer v2 from older records without a receipt. */
export type PersonalRuleReceipt = {
	readonly attempt: number;
	readonly root: number;
	readonly scope: string;
	readonly version: string;
} & ({ readonly v: 1; readonly source: number } | { readonly v: 2; readonly source: null });

export interface PersonalRuleBinding {
	readonly repository: string;
	readonly question: string;
	readonly source: number | null;
	readonly root: number;
	readonly scope: string;
	readonly version: string;
	readonly bytes: number;
}

/** Verify the active profile and home before observing any personal file.
 * Neither the directory nor the profile is stored or selected by history. */
export function personalRuleScope(repository: string, question: string, profile: string, root: URI, home: URI, name: GlobalRuleName): Promise<string> {
	// Existing records refer only to the legacy file. Never treat a rename or a
	// second file with identical bytes as the same input.
	const domain = name === agentRuleName ? 'studio-global-agent-rule-scope-v1' : 'studio-personal-rule-scope-v1';
	return ruleDigest([domain, repository, question, profile, root.toString(), home.toString()]);
}

export function emptyGlobalScope(repository: string, question: string, profile: string, root: URI, home: URI): Promise<string> {
	return ruleDigest(['studio-empty-global-rule-scope-v1', repository, question, profile, root.toString(), home.toString()]);
}

export function emptyGlobalVersion(scope: string, state: EmptyGlobalRule): Promise<string> {
	return ruleDigest(['studio-empty-global-rule-v1', scope, state]);
}

export function personalRuleVersion(scope: string, raw: VSBuffer): Promise<string | undefined> {
	return ruleBytesVersion(['studio-personal-rule-v1', scope], raw);
}

export async function preparePersonalRule(repository: string, question: string, profile: string, root: URI, home: URI, name: GlobalRuleName, raw: VSBuffer) {
	const scope = await personalRuleScope(repository, question, profile, root, home, name);
	const version = await personalRuleVersion(scope, raw);
	return version ? { scope, version } : undefined;
}

const fields = new Set(['kind', 'treatment', 'globalRule', 'bytes']);
export function validGlobalRuleSource(item: InputSource): boolean {
	return item.kind === 'rules' && item.treatment === 'included' && item.globalRule === true
		&& Object.entries(item).every(([key, field]) => field === undefined || fields.has(key));
}

/** A personal rule never has an openable document, file id or Git slot.
 * Validate after all other receipts so the byte limits include every group. */
export function validPersonalRule(value: PersonalRuleReceipt, record: InputRecord): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 6
		|| !['v', 'attempt', 'source', 'root', 'scope', 'version'].every(key => Object.hasOwn(value, key))
		|| !record.question || value.attempt !== record.question.attempt || !record.baseline?.ok
		|| !Number.isSafeInteger(value.root)
		|| ![value.scope, value.version].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
		|| (record.project && record.project.root !== value.root)
		|| (record.localRules?.v === 2 && record.localRules.root !== value.root)) { return false; }
	const attempt = record.attempts.find(other => other.sequence === value.attempt);
	if (!attempt?.scope || attempt.purpose !== 'chat' || attempt.delegate !== undefined || attempt.provider === 'extension') { return false; }
	if (value.v === 2) {
		return value.source === null && !record.sources.some(item => item.kind === 'rules'
			&& (item.globalRule || item.root !== undefined && item.root !== value.root
				|| item.document === undefined && !item.sessionRule));
	}
	if (value.v !== 1 || !Number.isSafeInteger(value.source)) { return false; }
	const item = record.sources[value.source];
	if (attempt.scope.sources[value.source] !== 'included' || item?.kind !== 'rules' || item.treatment !== 'included'
		|| !item.bytes || item.bytes > personalRuleLimit
		|| Object.entries(item).some(([key, field]) => field !== undefined && !fields.has(key))
		|| record.sources.some((other, index) => other.kind === 'rules' && (other.root !== undefined && other.root !== value.root
			|| index !== value.source && other.document === undefined && other.bytes !== undefined))) { return false; }
	let total = item.bytes + (record.historyInput?.bytes ?? 0);
	for (const proof of [record.projectMemory, record.projectTemplate, record.userMemory, ...record.localRules?.versions ?? []]) {
		if (proof) { total += record.sources[proof.source].bytes!; }
	}
	return total < attempt.textBytes && withinAttachmentBudget(record, attempt, total);
}
