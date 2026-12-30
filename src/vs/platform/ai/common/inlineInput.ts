/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { InputAttempt, InputRecord } from './inputRecord.js';
import { maxGitInputPrefixBytes } from './gitInput.js';
import { maxStudioPdfDocuments } from './studioPdf.js';

export const maxAttachmentTextBytes = 48 * 1024;
export const maxImageBytes = 5 * 1024 * 1024;
export const maxTotalImageBytes = 20 * 1024 * 1024;
export const maxImages = 10;

export interface InlineInputVersion {
	readonly variable: number;
	readonly kind: 'paste' | 'image';
	readonly bytes: number;
	readonly partial?: true;
	readonly version: string;
}

export interface InlineInputReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly versions: readonly InlineInputVersion[];
}

/** Only the digest and scope survive. The encoded images are compared with
 * the actual serialized message and must never be copied to the receipt. */
export interface PreparedInlineInputs {
	readonly versions: readonly InlineInputVersion[];
	readonly images: readonly { media_type: string; data: string }[];
}

export function withinAttachmentBudget(record: InputRecord, attempt: InputAttempt, memoryBytes = 0): boolean {
	if (!attempt.scope) { return false; }
	// On reload, PDF verification can reach this check before the command
	// receipt has been validated. Never debit an untrusted or missing amount.
	const commandBytes = record.question?.v === 2 ? record.question.slash?.bytes : 0;
	if (!Number.isSafeInteger(commandBytes) || commandBytes < 0) { return false; }
	let text = attempt.textBytes - memoryBytes - commandBytes;
	// All manually attached text shares one budget, including PDF page
	// labels and sources without a version. Count each submitted source once.
	let total = 0;
	let pdfs = 0;
	let imageBytes = 0;
	let images = 0;
	for (const [index, source] of record.sources.entries()) {
		if (source.variable === undefined || source.bytes === undefined) { continue; }
		const treatment = attempt.scope.sources[index];
		if (treatment !== 'included' && treatment !== 'truncated') { continue; }
		if (source.kind === 'file' || source.kind === 'selection' || source.kind === 'paste') {
			if (source.bytes > maxGitInputPrefixBytes || (source.pdf && ++pdfs > maxStudioPdfDocuments)) { return false; }
			total += source.bytes;
		} else if (source.kind === 'image') {
			if (source.bytes > maxImageBytes || treatment !== 'included') { return false; }
			images++;
			imageBytes += source.bytes;
		}
	}
	for (const { source } of record.gitContext?.versions ?? []) { text -= record.sources[source]?.bytes ?? 0; }
	return total <= maxAttachmentTextBytes && total <= text && images <= maxImages && images <= attempt.images && imageBytes <= maxTotalImageBytes;
}

/** Validate structural and submission evidence independently of the current
 * user-visible attachment. A failed HTTP attempt is not usable for review. */
export function validInlineInputs(value: InlineInputReceipt, record: InputRecord): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3
		|| !Object.hasOwn(value, 'v') || !Object.hasOwn(value, 'attempt') || !Object.hasOwn(value, 'versions')
		|| value.v !== 1 || !record.question || record.question.attempt !== value.attempt
		|| !Array.isArray(value.versions) || !value.versions.length || value.versions.length > record.sources.length
		|| Object.keys(value.versions).length !== value.versions.length) { return false; }
	const attempt = record.attempts.find(item => item.sequence === value.attempt);
	if (!attempt?.scope || !withinAttachmentBudget(record, attempt) || attempt.delegate !== undefined || attempt.purpose !== 'chat' || attempt.provider === 'extension') { return false; }
	let previous = -1;
	for (const item of value.versions) {
		if (!item || typeof item !== 'object' || Array.isArray(item)) { return false; }
		const { variable, version, bytes, kind, partial } = item;
		if (Object.keys(item).length !== (partial === true ? 5 : 4)
			|| !['variable', 'kind', 'bytes', 'version'].every(key => Object.hasOwn(item, key))
			|| (partial !== undefined && (partial !== true || !Object.hasOwn(item, 'partial')))
			|| !Number.isSafeInteger(variable) || variable <= previous || !Number.isSafeInteger(variable + 1)
			|| typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version) || !Number.isSafeInteger(bytes) || bytes <= 0) { return false; }
		previous = variable;
		const index = record.sources.findIndex(source => source.variable === variable);
		const source = record.sources[index];
		const treatment = partial ? 'truncated' : 'included';
		if (!source || index !== record.sources.findLastIndex(entry => entry.variable === variable) || source.identity === undefined
			|| source.bytes !== bytes || source.kind !== kind || source.treatment !== treatment || attempt.scope.sources[index] !== treatment) { return false; }
		if (kind !== 'paste' && (kind !== 'image' || partial)) { return false; }
	}
	return true;
}
