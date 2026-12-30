/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hash } from '../../../../base/common/hash.js';
import { Schemas } from '../../../../base/common/network.js';
import { equals } from '../../../../base/common/objects.js';
import { isAbsolute } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { isLocation } from '../../../../editor/common/languages.js';
import type { InputRecord, InputSource } from '../../../../platform/ai/common/inputRecord.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import { isStudioPdfRange, isStudioPdfReceipt } from '../../../../platform/ai/common/studioPdf.js';
import { IChatRequestVariableEntry, OmittedState } from '../../chat/common/attachments/chatVariableEntries.js';
import { pdfSelectionTarget } from '../../chat/common/attachments/studioFileSelection.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';

export interface RetrySource {
	readonly original?: InputSource;
	entry?: IChatRequestVariableEntry;
	removed?: boolean;
	selectedRange?: boolean;
	/** The version selected or explicitly accepted in this draft. */
	accepted?: InputSource;
}

export function isRetryFile(uri: URI): boolean {
	return uri.scheme === Schemas.file && !uri.authority && !uri.path.startsWith('//') && isAbsolute(uri.fsPath) && !isSensitiveFile(uri.fsPath);
}

/** Copy only explicit payloads that the Studio resolver knows how to validate.
 * No provider metadata, commands, automatic instructions, image fetching or
 * implicit references. An unavailable source stays visible until removed. */
function copyEntry(entry: IChatRequestVariableEntry | undefined, source: InputSource): IChatRequestVariableEntry | undefined {
	if (!entry || typeof entry.id !== 'string' || hash(entry.id) !== source.identity || typeof entry.name !== 'string'
		|| source.treatment === 'omitted' || entry.omittedState === OmittedState.Full || entry.omittedState === OmittedState.ImageLimitExceeded) {
		return undefined;
	}
	const { name, id } = entry;
	if (source.pdf !== undefined || entry.kind === 'file' && entry.pdfRange !== undefined) {
		const file = pdfSelectionTarget(entry);
		if (!file || !isRetryFile(file.value) || source.kind !== 'file' || !isStudioPdfReceipt(source.pdf)
			|| source.resource !== hash(file.value.toString()) || !Number.isSafeInteger(source.disk)
			|| !isStudioPdfRange(file.pdfRange) || !equals(file.pdfRange, source.pdf.range)) { return undefined; }
		const { start, end } = source.pdf.range;
		return { kind: 'file', name, id, value: file.value, pdfRange: { start, end } };
	}
	switch (entry.kind) {
		case 'file':
		case 'directory':
		case 'promptFile': {
			const value = typeof entry.value === 'string' && isAbsolute(entry.value) ? URI.file(entry.value) : entry.value;
			const uri = URI.isUri(value) ? value : isLocation(value) ? value.uri : undefined;
			if (!uri || !isRetryFile(uri) || (source.resource !== undefined && source.resource !== hash(uri.toString()))) { return undefined; }
			if (entry.kind === 'directory') {
				return source.kind === 'directory' ? { kind: 'directory', name, id, value: uri } : undefined;
			}
			if (entry.kind === 'promptFile' && (!entry.isRoot || entry.automaticallyAdded)) { return undefined; }
			if (isLocation(value)) {
				if (source.kind !== 'selection' || value.range.startLineNumber !== source.line || value.range.endLineNumber !== source.endLine) { return undefined; }
				return { kind: 'file', name, id, value: { uri, range: value.range } };
			}
			return source.kind === 'file' ? { kind: 'file', name, id, value: uri } : undefined;
		}
		case 'sessionReference': {
			if (source.kind !== 'excerpt' || !entry.excerpt || !URI.isUri(entry.value) || !LocalChatSessionUri.isLocalSession(entry.value)) { return undefined; }
			const { requestId, role, start, end, digest } = entry.excerpt;
			return { kind: 'sessionReference', name, id, value: entry.value, excerpt: { requestId, role, start, end, digest } };
		}
		case 'paste':
			return source.kind === 'paste' && typeof entry.code === 'string' ? {
				kind: 'paste', name, id, value: entry.code, code: entry.code, language: entry.language,
				pastedLines: entry.pastedLines, fileName: entry.fileName, copiedFrom: undefined
			} : undefined;
		case 'image': {
			if (source.kind !== 'image' || !(entry.value instanceof Uint8Array) || entry.isURL) { return undefined; }
			const references = [];
			for (const { reference } of entry.references ?? []) {
				if (!URI.isUri(reference) || !isRetryFile(reference)) { return undefined; }
				references.push({ kind: 'reference' as const, reference });
			}
			return { kind: 'image', name, id, value: entry.value, references, isPasted: entry.isPasted, mimeType: entry.mimeType };
		}
		default: return undefined;
	}
}

export function restoreRetrySources(request: Pick<IChatRequestModel, 'attachedContext' | 'variableData'>, record: InputRecord): RetrySource[] {
	// Restored local chats have variableData only. Never infer attachments from
	// the previous answer, the active editor or another file with the same name.
	const entries = request.attachedContext ?? request.variableData.variables;
	return record.sources.flatMap(original => original.variable === undefined ? [] : [{
		original, entry: copyEntry(entries[original.variable], original)
	}]);
}

export function retryEntries(rows: readonly RetrySource[]): IChatRequestVariableEntry[] {
	return rows.flatMap(row => !row.removed && row.entry ? [row.entry] : []);
}

/** Bind the exact page selection before reading. A stale or missing range must
 * not cause another page or a replacement file to be opened for a retry. */
export function matchesRetryPdfEntries(entries: readonly IChatRequestVariableEntry[], expected: readonly InputSource[]): boolean {
	const pages = new Set<number>();
	for (const source of expected) {
		if (source.pdf === undefined) { continue; }
		if (source.variable === undefined || pages.has(source.variable) || !copyEntry(entries[source.variable], source)) { return false; }
		pages.add(source.variable);
	}
	return entries.every((entry, index) => entry.kind !== 'file' || entry.pdfRange === undefined || pages.has(index));
}

/** A disk etag and a live editor version are different kinds of evidence.
 * Reopening a selection in another editor requires a fresh choice. */
export function sameRetryVersion(previous: InputSource, current: InputSource): boolean {
	if (current.kind !== previous.kind || current.identity !== previous.identity) { return false; }
	if (previous.pdf !== undefined || current.pdf !== undefined) {
		return current.kind === 'file' && isStudioPdfReceipt(previous.pdf) && isStudioPdfReceipt(current.pdf)
			&& current.treatment === previous.treatment && current.bytes === previous.bytes && equals(previous.pdf, current.pdf)
			&& (previous.pdfVersion === undefined || current.pdfVersion === previous.pdfVersion)
			&& Number.isSafeInteger(current.disk) && current.disk === previous.disk && current.resource === previous.resource;
	}
	if (current.kind !== 'file' && current.kind !== 'selection') { return true; }
	if (current.treatment === 'path') { return previous.treatment === 'path'; }
	if (current.disk !== undefined) { return current.disk === previous.disk; }
	return current.model !== undefined && current.model === previous.model && current.version !== undefined && current.version === previous.version;
}

export function retryNeedsReview(row: RetrySource, current: InputSource | undefined): boolean {
	if (row.removed) { return false; }
	if (!row.entry || !current || current.treatment === 'omitted'
		|| row.entry.kind === 'file' && row.entry.pdfRange !== undefined && (!current.pdf || !Number.isSafeInteger(current.disk))) { return true; }
	const expected = row.accepted ?? row.original;
	return !!expected && !sameRetryVersion(expected, current);
}
