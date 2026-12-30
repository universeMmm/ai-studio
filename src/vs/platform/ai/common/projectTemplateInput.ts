/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import type { URI } from '../../../base/common/uri.js';
import type { InputRecord } from './inputRecord.js';
import { withinAttachmentBudget } from './inlineInput.js';
import { projectConfigBytes } from './projectConfiguration.js';

export interface ProjectTemplateReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly source: number;
	readonly version: string;
}

export function projectTemplateBlock(text: string): string {
	return '\n\n## Project Template\n' + text + '\n';
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	try {
		return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
	} finally {
		bytes.fill(0);
	}
}

/** Use the bytes actually parsed, including any BOM and JSON escapes. The
 * standalone content digest is transient, never a key in saved history. */
export function projectConfigDigest(value: VSBuffer): Promise<string> {
	return digest(Uint8Array.from(value.buffer));
}

export function projectTemplateVersion(repository: string, question: string, uri: URI, configDigest: string, block: string): Promise<string> {
	return digest(new TextEncoder().encode(JSON.stringify(['studio-project-template-v1', repository, question, uri.toString(), configDigest, block])));
}

const sourceFields = new Set(['kind', 'treatment', 'root', 'document', 'resource', 'identity', 'line', 'endLine', 'disk', 'bytes']);

export function validProjectTemplate(value: ProjectTemplateReceipt, record: InputRecord): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4
		|| !['v', 'attempt', 'source', 'version'].every(key => Object.hasOwn(value, key))
		|| value.v !== 1 || !record.question || record.question.attempt !== value.attempt || record.project?.version !== 1
		|| typeof value.version !== 'string' || !/^[a-f0-9]{64}$/.test(value.version) || !Number.isSafeInteger(value.source)) { return false; }
	const attempt = record.attempts.find(item => item.sequence === value.attempt);
	const item = record.sources[value.source];
	if (!attempt?.scope || attempt.scope.sources[value.source] !== 'included' || item?.kind !== 'rules' || item.treatment !== 'included'
		|| item.root !== record.project.root || item.identity === undefined || item.resource === undefined || item.document === undefined
		|| item.disk === undefined || item.line !== 1 || item.endLine !== 1 || !item.bytes || item.bytes <= projectTemplateBlock('').length
		|| item.bytes > projectConfigBytes || item.bytes >= attempt.textBytes
		|| Object.entries(item).some(([key, field]) => field !== undefined && !sourceFields.has(key))
		|| record.sources.some((other, index) => index !== value.source && other.document === item.document)
		|| record.gitContext?.versions.some(entry => entry.source === value.source)) { return false; }
	const memoryBytes = record.projectMemory ? record.sources[record.projectMemory.source].bytes! : 0;
	return withinAttachmentBudget(record, attempt, memoryBytes + item.bytes);
}
