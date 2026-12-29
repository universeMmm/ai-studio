/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import { basename } from '../../../base/common/resources.js';
import { splitLines } from '../../../base/common/strings.js';
import type { URI } from '../../../base/common/uri.js';
import { withinAttachmentBudget } from './inlineInput.js';
import type { InputDocument, InputRecord } from './inputRecord.js';

/** These ceilings limit verification only. They never trim the system prompt. */
export const localRuleLimits = { files: 16, bytes: 256 * 1024, total: 1024 * 1024 } as const;

export interface LocalRuleVersion {
	readonly source: number;
	readonly version: string;
}

/** A v1 receipt always identifies at least one submitted document. Only a
 * separate v2 observation can attest to the absence of local rules. */
export type LocalRuleProof =
	| { readonly v: 1; readonly scope: string; readonly versions: readonly LocalRuleVersion[] }
	| { readonly v: 2; readonly scope: string; readonly root: number; readonly versions: readonly [] };
export type LocalRuleReceipt = LocalRuleProof & { readonly attempt: number };

export interface LocalRuleBinding {
	readonly repository: string;
	readonly question: string;
	readonly root: number;
	readonly scope: string;
	/** References of other rules, if this request had no directory rules. */
	readonly otherRules?: readonly number[];
	readonly entries: readonly (LocalRuleVersion & {
		readonly document: number;
		readonly resource: number;
		readonly identity: number;
		readonly bytes: number;
		readonly line: number;
		readonly endLine: number;
	})[];
}

export function isLocalRuleName(name: string): boolean {
	return name.endsWith('.md') && name.isWellFormed() && !/[\\/\p{Cc}\p{Cf}]/u.test(name);
}

/** Positions in Monaco exclude a leading BOM. The delivered range excludes
 * the heading, leading and trailing whitespace, including any final newline. */
export function localRuleRange(raw: string): InputDocument['ranges'][number] {
	const leading = splitLines(raw.slice(raw.charCodeAt(0) === 0xFEFF ? 1 : 0, raw.length - raw.trimStart().length));
	const lines = splitLines(raw.trim());
	const startColumn = leading[leading.length - 1].length + 1;
	return {
		startLineNumber: leading.length, startColumn, endLineNumber: leading.length + lines.length - 1,
		endColumn: lines[lines.length - 1].length + (lines.length === 1 ? startColumn : 1),
	};
}

export async function ruleDigest(fields: readonly unknown[], raw?: VSBuffer): Promise<string> {
	const header = new TextEncoder().encode(JSON.stringify(fields));
	const bytes = new Uint8Array(header.length + 1 + (raw?.byteLength ?? 0));
	bytes.set(header);
	if (raw) { bytes.set(raw.buffer, header.length + 1); }
	try {
		return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
	} finally {
		bytes.fill(0);
	}
}

/** Hash the original bytes, even when BOM or whitespace did not reach the
 * model. A lossy UTF-8 decode must not silently certify a different input. */
export async function localRuleVersion(repository: string, question: string, source: number, uri: URI, raw: VSBuffer): Promise<string | undefined> {
	return ruleBytesVersion(['studio-local-rule-v1', repository, question, source, uri.toString()], raw);
}

export async function ruleBytesVersion(fields: readonly unknown[], raw: VSBuffer): Promise<string | undefined> {
	if (!raw.byteLength || raw.byteLength > localRuleLimits.bytes) { return; }
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(raw.buffer);
		return await ruleDigest(fields, raw);
	} catch { return; }
}

/** Bind the entire sequence, not a subset of surviving files. Check this
 * against the native references before reading anything in the directory. */
export function localRuleScope(repository: string, question: string, entries: LocalRuleBinding['entries'], documents: readonly InputDocument[]): Promise<string> {
	return ruleDigest(['studio-local-rule-set-v1', repository, question, entries.map(entry => {
		const doc = documents[entry.document];
		const range = doc.ranges[0];
		return [entry.source, entry.version, entry.document, doc.uri.toString(), entry.bytes,
			range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn];
	})]);
}

export function emptyLocalRuleScope(repository: string, question: string, root: URI): Promise<string> {
	return ruleDigest(['studio-local-rules-empty-v2', repository, question, root.toString()]);
}

/** A partial or transplanted receipt must not trigger a Git read either. */
export async function matchesLocalRuleScope(binding: LocalRuleBinding, documents: readonly InputDocument[] | undefined, root: URI): Promise<boolean> {
	try {
		if (!binding.entries.length) {
			return await emptyLocalRuleScope(binding.repository, binding.question, root) === binding.scope;
		}
		return !!documents && await localRuleScope(binding.repository, binding.question, binding.entries, documents) === binding.scope;
	} catch { return false; }
}

/** This object lives only until the first main request. Keep the original
 * offsets and filenames from assembly, never search for matching rule text. */
export class LocalRuleCapture {
	private readonly fragments: { source: number; offset: number; block: string; bytes: number; pending: Promise<string | undefined> }[] = [];
	private total = 0;

	constructor(private readonly repository: string, private readonly question: string, private readonly count: number) { }

	add(source: number, uri: URI, raw: VSBuffer, offset: number): void {
		this.total += raw.byteLength;
		const name = basename(uri);
		if (!isLocalRuleName(name) || this.count > localRuleLimits.files || this.total > localRuleLimits.total
			|| raw.byteLength > localRuleLimits.bytes || this.fragments.length >= this.count) { return; }
		const text = raw.toString().trim();
		const heading = '\n### ' + name.slice(0, -3) + '\n';
		this.fragments.push({
			source, offset: offset - heading.length, block: heading + text + '\n', bytes: new TextEncoder().encode(text).length,
			pending: localRuleVersion(this.repository, this.question, source, uri, raw),
		});
	}

	async finish(record: InputRecord, documents: readonly InputDocument[], prompt: string, belongs: (source: number) => boolean) {
		if (!this.count || this.fragments.length !== this.count) { return; }
		const entries = [];
		let end: number | undefined;
		for (const { source, offset, block, bytes, pending } of this.fragments) {
			const item = record.sources[source];
			if (item?.kind !== 'rules' || !belongs(source) || item.document === undefined || item.identity === undefined
				|| item.resource === undefined || !item.line || !item.endLine || !bytes
				|| offset < 0 || (end !== undefined && end !== offset) || !prompt.startsWith(block, offset)) { return; }
			const version = await pending;
			if (!version) { return; }
			const { document, identity, resource, line, endLine } = item;
			entries.push({ source, version, document, identity, resource, line, endLine, bytes });
			end = offset + block.length;
		}
		const scope = await localRuleScope(this.repository, this.question, entries, documents);
		return { scope, entries };
	}
}

function version(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

const fields = new Set(['kind', 'treatment', 'root', 'document', 'resource', 'identity', 'line', 'endLine', 'disk', 'bytes']);

export function validLocalRules(receipt: LocalRuleReceipt, record: InputRecord): boolean {
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== (receipt.v === 2 ? 5 : 4)
		|| !['v', 'attempt', 'scope', 'versions'].every(key => Object.hasOwn(receipt, key))
		|| !record.question || receipt.attempt !== record.question.attempt || !version(receipt.scope)
		|| !Array.isArray(receipt.versions) || receipt.versions.length > localRuleLimits.files
		|| Object.keys(receipt.versions).length !== receipt.versions.length) { return false; }
	if (receipt.v === 2) {
		if (!Object.hasOwn(receipt, 'root') || !Number.isSafeInteger(receipt.root) || receipt.versions.length !== 0
			|| (record.project && record.project.root !== receipt.root)
			|| record.sources.some(item => item.kind === 'rules' && item.root !== undefined && item.root !== receipt.root)) { return false; }
	} else if (receipt.v !== 1 || !receipt.versions.length) { return false; }
	const attempt = record.attempts.find(value => value.sequence === receipt.attempt);
	if (!attempt?.scope || attempt.purpose !== 'chat' || attempt.delegate !== undefined || attempt.provider === 'extension') { return false; }
	let root = record.project?.root;
	let previous: number | undefined;
	let document: number | undefined;
	let total = 0;
	for (const entry of receipt.versions) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== 2
			|| !Object.hasOwn(entry, 'source') || !Object.hasOwn(entry, 'version') || !version(entry.version)
			|| !Number.isSafeInteger(entry.source) || (previous !== undefined && entry.source !== previous + 1)) { return false; }
		const item = record.sources[entry.source];
		if (item?.kind !== 'rules' || item.treatment !== 'included' || attempt.scope.sources[entry.source] !== 'included'
			|| item.root === undefined || (root !== undefined && root !== item.root) || item.disk === undefined
			|| item.identity === undefined || item.resource === undefined || !item.line || !item.endLine
			|| item.document === undefined || (document !== undefined && item.document !== document + 1)
			|| !item.bytes || item.bytes > localRuleLimits.bytes
			|| Object.entries(item).some(([key, field]) => field !== undefined && !fields.has(key))
			|| record.sources.some((other, i) => i !== entry.source && other.document === item.document)
			|| record.gitContext?.versions.some(other => other.source === entry.source)
			|| record.projectTemplate?.source === entry.source) { return false; }
		previous = entry.source;
		document = item.document;
		root = item.root;
		total += item.bytes;
	}
	if (total > localRuleLimits.total) { return false; }
	for (const proof of [record.projectMemory, record.projectTemplate, record.userMemory]) {
		if (proof) { total += record.sources[proof.source].bytes!; }
	}
	total += record.historyInput?.bytes ?? 0;
	return total < attempt.textBytes && withinAttachmentBudget(record, attempt, total);
}
