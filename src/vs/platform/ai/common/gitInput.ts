/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isHighSurrogate } from '../../../base/common/strings.js';
import type { GitBaseline } from './gitBaseline.js';
import { isStudioPdfRange, type StudioPdfRange } from './studioPdf.js';

/** Match only entries already enumerated by the current Git checkout. The
 * relative-path digest is never converted to a path or used to grant access. */
export interface GitInputQuery {
	readonly file: string;
	/** One-based, UTF-16 start line, start column, end line, exclusive end column. */
	readonly range?: readonly [number, number, number, number];
	/** Cursor-only editor context. Positions are one-based UTF-16 coordinates. */
	readonly cursor?: readonly [line: number, column: number];
	/** Exact UTF-8 byte count of a strict prefix of the file or selected range. */
	readonly prefixBytes?: number;
	/** Explicit physical pages. Binds the source bytes without parsing the PDF. */
	readonly pdf?: StudioPdfRange;
}

export interface GitInputMatch {
	readonly file: string;
	readonly version: string;
	/** Transient SHA-256 over the version, a NUL and the exact selected text,
	 * the full decoded text for cursor checks or the lowercase SHA-256 hex
	 * digest of the entire file for a PDF. */
	readonly binding: string;
	/** Transient binding for the default attachment limit, only when exceeded. */
	readonly prefix?: { readonly bytes: number; readonly binding: string };
}

export interface GitInputCapture {
	readonly baseline: GitBaseline;
	readonly matches: readonly (GitInputMatch | null)[];
}

export interface GitInputVersion {
	readonly variable: number;
	readonly query: GitInputQuery;
	readonly version: string;
	/** For PDF sources only. Bind the page receipt to the original question. */
	readonly pdfScope?: string;
}

export interface GitInputReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly versions: readonly GitInputVersion[];
}

/** System inputs refer to the assembled source list, not the user's
 * attachment ordinals. A range describes the exact text sent. A cursor
 * records only a position and never represents a text selection. */
export interface GitContextVersion {
	readonly source: number;
	readonly query: GitInputQuery;
	readonly version: string;
	/** Only for cursor-only context. Bind its position to this submission. */
	readonly cursorScope?: string;
}

export interface GitContextReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly versions: readonly GitContextVersion[];
}

export const maxGitInputs = 16;
export const maxGitInputPrefixBytes = 24 * 1024;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** New attachments must end at a position the editor can select. Historical
 * byte counts are checked separately, without rounding them down. */
export function encodeAttachmentPrefix(text: string, buffer: Uint8Array): { read: number; written: number } {
	const { read, written } = new TextEncoder().encodeInto(text, buffer);
	return text[read - 1] === '\r' && text[read] === '\n'
		? { read: read - 1, written: written - 1 }
		: { read, written };
}

export function isGitInputPrefixBytes(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maxGitInputPrefixBytes;
}

/** The caller can derive the expected prefix version from the original
 * full-file or selection version without receiving any source text. */
export function gitInputPrefixVersionKey(version: string, prefixBytes: number): string {
	return 'git-input-prefix-v1\0' + version + '\0' + prefixBytes;
}

/** Avoid spending a bounded text lookup on a type the host never decodes. */
export function canMatchGitInputPath(path: string): boolean {
	return !/\.(pdf|docx?|xlsx?|pptx?|zip|gz|7z|woff2?|ttf|mp[34]|mov|png|jpe?g|gif|webp|ico|bin|wasm)$/i.test(path);
}

const coordinate = (n: number): boolean => Number.isSafeInteger(n) && n > 0 && n <= 4 * 1024 * 1024 + 1;

export function isGitInputCursor(value: unknown): value is NonNullable<GitInputQuery['cursor']> {
	// Only the two indices and the array's own length may cross the boundary.
	return Array.isArray(value) && value.length === 2 && Reflect.ownKeys(value).length === 3
		&& Object.hasOwn(value, 0) && Object.hasOwn(value, 1) && coordinate(value[0]) && coordinate(value[1]);
}

export function isGitInputRange(value: unknown): value is NonNullable<GitInputQuery['range']> {
	if (!Array.isArray(value) || value.length !== 4) { return false; }
	const [first, start, last, end] = value;
	return [first, start, last, end].every(coordinate) && (first < last || first === last && start < end);
}

export function isGitInputQueryList(value: unknown): value is readonly GitInputQuery[] {
	if (!Array.isArray(value) || value.length > maxGitInputs) { return false; }
	for (const query of value) {
		if (!query || typeof query !== 'object' || Array.isArray(query) || !Object.hasOwn(query, 'file') || !digest(query.file)) { return false; }
		if (query.cursor !== undefined || Object.hasOwn(query, 'cursor')) {
			if (!Object.hasOwn(query, 'cursor') || !isGitInputCursor(query.cursor) || Reflect.ownKeys(query).length !== 2
				|| query.pdf !== undefined || query.range !== undefined || query.prefixBytes !== undefined) { return false; }
			continue;
		}
		if (query.pdf !== undefined) {
			if (!Object.hasOwn(query, 'pdf') || !isStudioPdfRange(query.pdf) || Object.keys(query).length !== 2
				|| query.range !== undefined || query.prefixBytes !== undefined) { return false; }
			continue;
		}
		if ((query.range !== undefined && (!Object.hasOwn(query, 'range') || !isGitInputRange(query.range)))
			|| (query.prefixBytes !== undefined && (!Object.hasOwn(query, 'prefixBytes') || !isGitInputPrefixBytes(query.prefixBytes)))
			|| Object.keys(query).length !== 1 + Number(query.range !== undefined) + Number(query.prefixBytes !== undefined)) { return false; }
	}
	return true;
}

export function isGitInputMatches(value: unknown, queries: readonly GitInputQuery[]): value is readonly (GitInputMatch | null)[] {
	if (!Array.isArray(value) || value.length !== queries.length) { return false; }
	for (const [i, match] of value.entries()) {
		if (match === null) { continue; }
		if (!match || typeof match !== 'object' || Array.isArray(match) || Object.keys(match).length !== (match.prefix === undefined ? 3 : 4)
			|| !Object.hasOwn(match, 'file') || !Object.hasOwn(match, 'version') || !Object.hasOwn(match, 'binding')
			|| match.file !== queries[i].file || !digest(match.version) || !digest(match.binding)) { return false; }
		const prefix = match.prefix;
		// At most three bytes remain when the next UTF-8 scalar would not fit.
		if (prefix !== undefined && (queries[i].cursor !== undefined || queries[i].pdf !== undefined || queries[i].prefixBytes !== undefined || !Object.hasOwn(match, 'prefix')
			|| !prefix || typeof prefix !== 'object' || Array.isArray(prefix) || Object.keys(prefix).length !== 2
			|| !Object.hasOwn(prefix, 'bytes') || !Object.hasOwn(prefix, 'binding') || !digest(prefix.binding)
			|| !isGitInputPrefixBytes(prefix.bytes) || prefix.bytes < maxGitInputPrefixBytes - 3)) { return false; }
	}
	return true;
}

function validReceipt(value: unknown, field: 'variable' | 'source', slots: number): boolean {
	const receipt = value as GitInputReceipt | GitContextReceipt;
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== 3
		|| !Object.hasOwn(receipt, 'v') || !Object.hasOwn(receipt, 'attempt') || !Object.hasOwn(receipt, 'versions')
		|| receipt.v !== 1 || !Number.isSafeInteger(receipt.attempt) || receipt.attempt < 1
		|| !Array.isArray(receipt.versions) || !receipt.versions.length || receipt.versions.length > slots
		|| Object.keys(receipt.versions).length !== receipt.versions.length) { return false; }
	const seen = new Set<number>();
	for (const entry of receipt.versions) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)
			|| !Object.hasOwn(entry, field) || !Object.hasOwn(entry, 'query') || !Object.hasOwn(entry, 'version')
			|| !digest(entry.version) || !isGitInputQueryList([entry.query])) { return false; }
		const pdf = entry.query.pdf !== undefined;
		const cursor = entry.query.cursor !== undefined;
		if (Reflect.ownKeys(entry).length !== (pdf || cursor ? 4 : 3)
			|| (pdf && (field !== 'variable' || !Object.hasOwn(entry, 'pdfScope') || !digest((entry as GitInputVersion).pdfScope)))
			|| (cursor && (field !== 'source' || !Object.hasOwn(entry, 'cursorScope') || !digest((entry as GitContextVersion).cursorScope)))) { return false; }
		const index = field === 'source' ? (entry as GitContextVersion).source : (entry as GitInputVersion).variable;
		if (!Number.isSafeInteger(index) || index < 0 || seen.has(index)) { return false; }
		if (field === 'source' && !cursor && (!entry.query.range || Object.keys(entry.query.range).length !== 4 || entry.query.prefixBytes !== undefined)) { return false; }
		seen.add(index);
	}
	return true;
}

export function isGitInputReceipt(value: unknown): value is GitInputReceipt {
	return validReceipt(value, 'variable', maxGitInputs);
}

/** One bounded lookup rechecks both receipts, explicit inputs first. */
export function isGitContextReceipt(value: unknown, explicitCount = 0): value is GitContextReceipt {
	return Number.isSafeInteger(explicitCount) && explicitCount >= 0 && validReceipt(value, 'source', maxGitInputs - explicitCount);
}

/** Use the exact same offsets and line endings when resolving an attachment
 * and checking it against the saved bytes. Never split a surrogate pair. */
export function selectGitInput(text: string, range: NonNullable<GitInputQuery['range']>): string | undefined {
	return readGitInputRange(text, range)?.text;
}

/** Resolve both offsets while scanning. Searching for the selected text can
 * otherwise splice a different occurrence of an identical fragment. */
export function readGitInputRange(text: string, range: NonNullable<GitInputQuery['range']>): { start: number; end: number; text: string } | undefined {
	if (!isGitInputRange(range)) { return undefined; }
	return resolveTextSpan(text, ...range);
}

/** A valid insertion point may be at the end of a line, including the only
 * position in an empty file. Ranges still require nonempty text. */
export function isGitInputCursorInText(text: string, cursor: NonNullable<GitInputQuery['cursor']>): boolean {
	return isGitInputCursor(cursor) && !!resolveTextSpan(text, cursor[0], cursor[1], cursor[0], cursor[1]);
}

function resolveTextSpan(text: string, first: number, startColumn: number, last: number, endColumn: number) {
	const newline = /\r\n|\r|\n/g;
	let start = 0;
	for (let line = 1; line <= last; line++) {
		const lineStart = newline.lastIndex;
		const match = newline.exec(text);
		const lineEnd = match?.index ?? text.length;
		if (line === first) {
			start = lineStart + startColumn - 1;
			if (start > lineEnd || isHighSurrogate(text.charCodeAt(start - 1))) { return undefined; }
		}
		if (line === last) {
			const end = lineStart + endColumn - 1;
			if (end > lineEnd || isHighSurrogate(text.charCodeAt(end - 1))) { return undefined; }
			return { start, end, text: text.slice(start, end) };
		}
		if (!match) { return undefined; }
	}
	return undefined;
}
