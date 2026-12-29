/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import type { MemoryEntry } from './aiTypes.js';
import { withinAttachmentBudget } from './inlineInput.js';
import type { InputRecord } from './inputRecord.js';

export const userMemoryReviewLimits = { entries: 128, fileBytes: 256 * 1024, totalBytes: 2 * 1024 * 1024 } as const;

export interface UserMemoryReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly source: number;
	readonly scope: string;
	readonly version: string;
}

/** Preserve the existing order and text. Neither the body nor the file name
 * is a source for the version unless the latter is itself the displayed name. */
export function userMemoryBlock(entries: readonly Pick<MemoryEntry, 'name' | 'type' | 'description'>[]): string {
	let block = '\n## User Memory\n\n';
	block += 'You have a persistent memory system at `~/.ai-studio/memory/`.\n';
	block += 'The following memories are available (use LocalMemoryRecall to read details):\n';
	for (const entry of entries) {
		block += `- **${entry.name}** (${entry.type}): ${entry.description}\n`;
	}
	return block + '\n';
}

async function digest(fields: readonly (string | number)[]): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(fields));
	try {
		return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
	} finally {
		bytes.fill(0);
	}
}

// Check the profile before looking at the current directory. A stored
// reference cannot select a path, profile or entry on the host.
export function userMemoryScope(repository: string, question: string, profile: string): Promise<string> {
	return digest(['studio-user-memory-scope-v1', repository, question, profile]);
}

export function userMemoryVersion(scope: string, count: number, block: string): Promise<string> {
	return digest(['studio-user-memory-summary-v1', scope, count, block]);
}

export async function prepareUserMemory(repository: string, question: string, profile: string, count: number, block: string) {
	const scope = await userMemoryScope(repository, question, profile);
	return { scope, version: await userMemoryVersion(scope, count, block) };
}

const fields = new Set(['kind', 'treatment', 'count', 'bytes']);

export function validUserMemory(receipt: UserMemoryReceipt, record: InputRecord): boolean {
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== 5
		|| !['v', 'attempt', 'source', 'scope', 'version'].every(key => Object.hasOwn(receipt, key))
		|| receipt.v !== 1 || !record.question || receipt.attempt !== record.question.attempt || !Number.isSafeInteger(receipt.source)
		|| ![receipt.scope, receipt.version].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) { return false; }
	const item = record.sources[receipt.source];
	const attempt = record.attempts.find(value => value.sequence === receipt.attempt);
	if (!attempt?.scope || attempt.scope.sources[receipt.source] !== 'summary' || item?.kind !== 'memory' || item.treatment !== 'summary'
		|| !item.count || item.count > userMemoryReviewLimits.entries || !item.bytes || item.bytes <= userMemoryBlock([]).length
		|| item.bytes > userMemoryReviewLimits.totalBytes || item.bytes >= attempt.textBytes
		|| Object.entries(item).some(([key, value]) => value !== undefined && !fields.has(key))
		|| record.sources.some((other, index) => index !== receipt.source && other.kind === 'memory')) { return false; }
	const project = record.projectMemory ? record.sources[record.projectMemory.source].bytes! : 0;
	const template = record.projectTemplate ? record.sources[record.projectTemplate.source].bytes! : 0;
	return withinAttachmentBudget(record, attempt, item.bytes + project + template + (record.historyInput?.bytes ?? 0));
}
