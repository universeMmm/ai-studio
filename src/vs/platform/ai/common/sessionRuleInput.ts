/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import type { URI } from '../../../base/common/uri.js';
import { withinAttachmentBudget } from './inlineInput.js';
import type { InputRecord } from './inputRecord.js';
import { ruleDigest } from './localRuleInput.js';

export interface SessionRuleReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly source: number | null;
	readonly bytes: number;
	readonly scope: string;
	readonly version: string;
}

export function sessionRuleBlock(text: string): string {
	return text.trim() ? '\n## Session Rules\n' + text.trim() + '\n' : '';
}

/** Bind empty as well as non-empty state. A branch, another user profile or
 * another request cannot establish equivalence by copying the same text. */
export async function prepareSessionRule(repository: string, question: string, profile: string, root: URI, session: string, text: string) {
	if (!profile || !session || text.length > 16384 || !text.isWellFormed() || text && !text.trim()) { return; }
	const raw = VSBuffer.fromString(text);
	if (raw.byteLength > 16384) { return; }
	const scope = await ruleDigest(['studio-session-rule-scope-v1', repository, question, profile, root.toString(), session]);
	const version = await ruleDigest(['studio-session-rule-bytes-v1', scope], raw);
	return { scope, version, bytes: VSBuffer.fromString(text.trim()).byteLength };
}

export async function compareSessionRule(binding: SessionRuleReceipt & { repository: string; question: string },
	profile: string, root: URI, session: string, text: string): Promise<'same' | 'different' | 'unavailable'> {
	const latest = await prepareSessionRule(binding.repository, binding.question, profile, root, session, text).catch(() => undefined);
	if (!latest || binding.scope !== latest.scope) { return 'unavailable'; }
	return latest.version === binding.version && latest.bytes === binding.bytes ? 'same' : 'different';
}

export function validSessionRule(value: SessionRuleReceipt, record: InputRecord): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 6
		|| !['v', 'attempt', 'source', 'bytes', 'scope', 'version'].every(key => Object.hasOwn(value, key))
		|| value.v !== 1 || !record.question || value.attempt !== record.question.attempt
		|| ![value.scope, value.version].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
		|| !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > 16384) { return false; }
	const attempt = record.attempts.find(item => item.sequence === value.attempt);
	if (!attempt?.scope || attempt.purpose !== 'chat' || attempt.delegate !== undefined || attempt.provider === 'extension'
		|| record.sources.some((item, index) => item.sessionRule && index !== value.source)) { return false; }
	if (value.source === null) { return value.bytes === 0; }
	if (!Number.isSafeInteger(value.source) || !value.bytes || !record.sources[value.source]?.sessionRule
		|| attempt.scope.sources[value.source] !== 'included') { return false; }
	let total = value.bytes + (record.historyInput?.bytes ?? 0);
	for (const proof of [record.personalRule, record.projectMemory, record.projectTemplate, record.userMemory, ...record.localRules?.versions ?? []]) {
		if (proof && proof.source !== null) { total += record.sources[proof.source]?.bytes ?? 0; }
	}
	return total < attempt.textBytes && withinAttachmentBudget(record, attempt, total);
}
