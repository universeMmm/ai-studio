/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../base/common/objects.js';
import { sourceKinds, type InputRecord, type InputSource, type InputSourceKind, type InputTreatment } from './inputRecord.js';
import { copyStudioPdfReceipt, isStudioPdfReceipt } from './studioPdf.js';

type Summary = Pick<InputSource, 'line' | 'endLine' | 'bytes' | 'treatment' | 'pdf'>;

export interface RetryInputChange {
	kind: InputSourceKind;
	change: 'added' | 'removed' | 'changed' | 'unchanged';
	before?: Summary;
	after?: Summary;
}

const treatments: ReadonlySet<InputTreatment> = new Set(['included', 'path', 'truncated', 'omitted', 'summary']);
const singletons: ReadonlySet<InputSourceKind> = new Set(['instruction', 'rules', 'memory', 'commands', 'history']);

// Project an explicit allowlist even when imported records contain extra fields.
function summary(source: InputSource): Summary {
	const result: Summary = { treatment: source.treatment };
	if (source.kind === 'file' && isStudioPdfReceipt(source.pdf)) { result.pdf = copyStudioPdfReceipt(source.pdf); }
	if (source.line !== undefined && Number.isSafeInteger(source.line) && source.line > 0) {
		result.line = source.line;
		if (source.endLine !== undefined && Number.isSafeInteger(source.endLine) && source.endLine >= source.line) {
			result.endLine = source.endLine;
		}
	}
	if (source.bytes !== undefined && Number.isSafeInteger(source.bytes) && source.bytes >= 0) { result.bytes = source.bytes; }
	return result;
}

function sameMetadata(a: InputSource, b: InputSource): boolean {
	// Variable and document ordinals belong to a single request. Reordering
	// attachments alone does not change a source.
	return a.provider?.extensionId === b.provider?.extensionId && a.provider?.name === b.provider?.name
		&& a.provider?.isError === b.provider?.isError && a.provider?.capabilities.join() === b.provider?.capabilities.join()
		&& a.kind === b.kind && a.treatment === b.treatment && a.identity === b.identity
		&& equals(a.pdf, b.pdf) && (a.pdfVersion === undefined || a.pdfVersion === b.pdfVersion)
		&& a.line === b.line && a.endLine === b.endLine && a.bytes === b.bytes && a.count === b.count
		&& a.version === b.version && a.model === b.model && a.disk === b.disk && a.snippet === b.snippet;
}

function sameScope(a: InputSource, b: InputSource): boolean {
	return a.root === b.root && (a.resource === undefined || b.resource === undefined || a.resource === b.resource);
}

function sameReference(a: InputSource, b: InputSource): boolean {
	return sameScope(a, b) && a.kind === b.kind && a.identity !== undefined && a.identity === b.identity;
}

function isFile(kind: InputSourceKind): boolean {
	return kind === 'file' || kind === 'selection';
}

function sameOrigin(a: InputSource, b: InputSource): boolean {
	if (!sameScope(a, b)) { return false; }
	if (a.kind === b.kind && singletons.has(a.kind)) {
		return a.identity === undefined && b.identity === undefined;
	}
	if (a.root === undefined || !(isFile(a.kind) && isFile(b.kind)
		|| a.kind === b.kind && (a.kind === 'editor' || a.kind === 'retrieval'))) { return false; }
	// Older records lack a range-independent URI fingerprint. A matching
	// window-scoped model or URI-bound disk/snippet fingerprint can still link them.
	return a.resource !== undefined && a.resource === b.resource
		|| a.model !== undefined && a.model === b.model
		|| a.disk !== undefined && a.disk === b.disk
		|| a.snippet !== undefined && a.snippet === b.snippet;
}

/** Compare recorded assembly metadata, not message bodies or provider delivery.
 * New order comes first, followed by unpaired old entries in their original order. */
export function compareRetryInputs(before: InputRecord, after: InputRecord): RetryInputChange[] {
	const visible = (entry: InputSource) => entry && sourceKinds.includes(entry.kind) && treatments.has(entry.treatment);
	const old = before.sources.filter(visible);
	const current = after.sources.filter(visible);
	const used = new Set<number>();
	const paired = new Map<number, InputSource>();

	function pair(matches: (a: InputSource, b: InputSource) => boolean, unique = true): void {
		for (const [index, item] of current.entries()) {
			if (paired.has(index)) { continue; }
			const i = old.findIndex((candidate, j) => !used.has(j) && matches(candidate, item));
			if (i < 0) { continue; }
			if (unique && (old.some((candidate, j) => j !== i && !used.has(j) && matches(candidate, item))
				|| current.some((candidate, j) => j !== index && !paired.has(j) && matches(old[i], candidate)))) { continue; }
			used.add(i);
			paired.set(index, old[i]);
		}
	}

	// Match exact ranges first, so a new selection cannot steal a surviving
	// reference from the same file. Ambiguous replacements stay separate.
	pair((a, b) => sameReference(a, b) && sameMetadata(a, b), false);
	pair(sameReference);
	pair(sameOrigin);
	const changes = current.map<RetryInputChange>((item, index) => {
		const previous = paired.get(index);
		return previous
			? { kind: item.kind, change: sameMetadata(previous, item) ? 'unchanged' : 'changed', before: summary(previous), after: summary(item) }
			: { kind: item.kind, change: 'added', after: summary(item) };
	});
	for (const [index, previous] of old.entries()) {
		if (!used.has(index)) { changes.push({ kind: previous.kind, change: 'removed', before: summary(previous) }); }
	}
	return changes;
}
