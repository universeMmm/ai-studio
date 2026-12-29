/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../../base/common/buffer.js';
import { hash } from '../../../../base/common/hash.js';
import { deepClone, equals } from '../../../../base/common/objects.js';
import { isAbsolute } from '../../../../base/common/path.js';
import { isEqualOrParent, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { getCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { isLocation } from '../../../../editor/common/languages.js';
import { editorContextHeader } from '../../../../platform/ai/browser/studioEditorContext.js';
import { canMatchGitInputPath, gitInputPrefixVersionKey, isGitInputCursor, isGitInputMatches, isGitInputPrefixBytes, isGitInputRange, isGitInputReceipt, maxGitInputPrefixBytes, maxGitInputs, type GitContextVersion, type GitInputMatch, type GitInputQuery, type GitInputVersion } from '../../../../platform/ai/common/gitInput.js';
import { inputDocumentIdentity, inputModelIdentity, type GitContextInput, type InputDocument, type InputRecord, type InputSource } from '../../../../platform/ai/common/inputRecord.js';
import { submittedGitContext, submittedGitInputs, submittedQuestion } from '../../../../platform/ai/common/startReview.js';
import type { TurnBaseline } from '../../../../platform/ai/common/turnBaseline.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import { isStudioPdfRange, maxStudioPdfDocuments } from '../../../../platform/ai/common/studioPdf.js';
import type { IEditorService } from '../../../services/editor/common/editorService.js';
import type { IChatRequestVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { pdfSelectionTarget } from '../../chat/common/attachments/studioFileSelection.js';
import { takeStudioAttachment } from './studioAttachments.js';
import type { TurnObservation } from './studioTurnBaseline.js';

async function digest(value: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return encodeHex(VSBuffer.wrap(new Uint8Array(bytes)));
}

interface Candidate {
	readonly variable: number;
	readonly uri: string;
	readonly query: GitInputQuery;
}

export function inputPath(root: URI, uri: URI, pdf = false): string | undefined {
	if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment || !isEqualOrParent(uri, root) || isSensitiveFile(uri.fsPath)
		|| !(pdf ? /\.pdf$/i.test(uri.path) : canMatchGitInputPath(uri.path))) { return undefined; }
	const path = relativePath(root, uri);
	if (!path) { return; }
	const canonical = URI.joinPath(root, path);
	return canonical.toString() === uri.toString() && canonical.fsPath === uri.fsPath ? path : undefined;
}

/** Pin the ordered queries across the initial observation and subsequent
 * local inspections. The checkout fingerprint alone does not bind file modes
 * other than the executable bit, or the ranges of a revived attachment. */
export function reviewGitSources(record: InputRecord | undefined) {
	const key = (value: InputRecord | undefined) => ({
		baseline: value?.baseline, question: submittedQuestion(value), attempt: value?.question?.attempt,
		inputAttempt: value?.gitInputs?.attempt, contextAttempt: value?.gitContext?.attempt,
		inputs: submittedGitInputs(value), context: submittedGitContext(value),
		attachments: value?.sources.filter(item => item.variable !== undefined).map(item => [
			item.variable, item.kind, item.treatment, item.identity, item.resource, item.root, item.bytes, item.line, item.endLine,
		]),
		documents: submittedGitContext(value).map(({ source }) => {
			const item = value!.sources[source];
			return [item.document, item.kind, item.treatment, item.identity, item.resource, item.root, item.bytes, item.model, item.version, item.line, item.endLine];
		}),
	});
	const original = deepClone(key(record));
	const versions = [...original.inputs, ...original.context];
	const queries = versions.map(entry => entry.query);
	return {
		queries,
		current: (value: InputRecord | undefined) => equals(original, key(value)),
		matches: (observed: readonly (GitInputMatch | null)[]) => isGitInputMatches(observed, queries)
			&& versions.every((entry, i) => observed[i]?.version === entry.version),
	};
}

/** Neither the source ordinal nor a path digest can distinguish two turns
 * that used the same file. The question is bound to the chat and request. */
export function cursorScope(question: string, source: number, uri: URI, model: number, revision: number, query: GitInputQuery, version: string): Promise<string> {
	return digest(JSON.stringify(['studio-editor-cursor-v1', question, source, uri.toString(), model, revision, query.file, query.cursor, version]));
}

/** Cross-check the receipt against the native documents restored by chat.
 * A source ordinal or a shared pair of line numbers alone is ambiguous. */
export async function gitContextDocumentsMatch(root: URI | undefined, record: InputRecord, documents: readonly InputDocument[] | undefined): Promise<boolean> {
	if (!record.gitContext) { return true; }
	if (!root || !documents) { return false; }
	for (const { source, query, version, cursorScope: scope } of record.gitContext.versions) {
		const item = record.sources[source];
		const document = item?.document === undefined ? undefined : documents[item.document];
		const range = document?.ranges?.[0];
		if (!document || !URI.isUri(document.uri) || !range || document.ranges.length !== 1
			|| item.root !== hash(root.toString()) || item.resource !== hash(document.uri.toString())
			|| document.version !== (item.version ?? 0) || inputDocumentIdentity(document.uri, range) !== item.identity
			|| !equals(query.cursor ? [...query.cursor, ...query.cursor] : query.range,
				[range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn])) { return false; }
		const path = inputPath(root, document.uri);
		if (!path || query.file !== await digest(path)) { return false; }
		if (query.cursor && (!record.question || record.question.attempt !== record.gitContext.attempt
			|| item.kind !== 'editor' || item.treatment !== 'path' || item.model === undefined || item.version === undefined
			|| scope !== await cursorScope(record.question.version, source, document.uri, item.model, item.version, query, version))) { return false; }
	}
	return true;
}

export async function gitInputTextMatches(match: GitInputMatch, text: string): Promise<boolean> {
	return text.isWellFormed() && match.binding === await digest(match.version + '\0' + text);
}

/** The cursor can share the turn's first authorized Git read. Never read the
 * editor buffer here, displace an attachment or perform a second scan for it. */
async function cursorCandidate(root: URI, editors: () => Pick<IEditorService, 'activeTextEditorControl'>) {
	const editor = getCodeEditor(editors().activeTextEditorControl);
	const model = editor?.getModel();
	const selections = editor?.getSelections();
	if (!model || model.isDisposed() || selections?.length !== 1 || !selections[0].isEmpty()) { return; }
	const uri = model.uri;
	const path = inputPath(root, uri);
	const cursor = [selections[0].positionLineNumber, selections[0].positionColumn] as const;
	if (!path || /(^|\/)\.(?:git|ai-studio)(\/|$)/i.test(path) || !isGitInputCursor(cursor)) { return; }
	const language = model.getLanguageId();
	const header = editorContextHeader(uri, language, ...cursor);
	if (!header.isWellFormed() || /[\r\n]/.test(uri.fsPath + language)) { return; }
	const modelId = inputModelIdentity(model.id);
	const revision = model.getVersionId();
	return { uri: uri.toString(), header, modelId, revision, query: { file: await digest(path), cursor } };
}

export async function captureInitialGitInputs(root: URI | undefined, entries: readonly IChatRequestVariableEntry[],
	editors: (() => Pick<IEditorService, 'activeTextEditorControl'>) | undefined, read: (queries: readonly GitInputQuery[]) => Promise<TurnObservation>) {
	const candidates = await gitInputCandidates(root, entries).catch(() => []);
	const queries = candidates.map(item => item.query);
	const point = editors && root?.scheme === 'file' && !root.authority && !root.query && !root.fragment && queries.length < maxGitInputs
		? await cursorCandidate(root, editors).catch(() => undefined) : undefined;
	if (point) { queries.push(point.query); }
	const start = await read(queries);
	const valid = start.baseline?.ok && isGitInputMatches(start.matches, queries);
	const match = valid && point && start.matches[candidates.length];
	const cursor = point && match ? { ...point, version: match.version, baseline: start.baseline } : undefined;
	const verifier = valid && candidates.length ? new GitInputVerifier(candidates, { baseline: start.baseline, matches: start.matches.slice(0, candidates.length) }) : undefined;
	return { baseline: start.baseline, verifier, cursor };
}

type CursorObservation = Awaited<ReturnType<typeof captureInitialGitInputs>>['cursor'];

async function matchCursor(point: CursorObservation, input: GitContextInput): Promise<GitContextVersion | undefined> {
	if (!point || !input.cursor || input.uri.toString() !== point.uri || input.text !== point.header
		|| input.cursor.model !== point.modelId || input.cursor.version !== point.revision) { return; }
	const { startLineNumber, startColumn, endLineNumber, endColumn } = input.range;
	const [line, column] = point.query.cursor;
	if (line !== startLineNumber || line !== endLineNumber || column !== startColumn || column !== endColumn) { return; }
	const scope = await cursorScope(input.cursor.question, input.source, input.uri, point.modelId, point.revision, point.query, point.version);
	return { source: input.source, query: point.query, version: point.version, cursorScope: scope };
}

/** Derive opaque lookup keys from this turn's explicit files only. Never open
 * a file here. Untracked, ignored or external sources cannot acquire a match. */
export async function gitInputCandidates(root: URI | undefined, entries: readonly IChatRequestVariableEntry[], allowPdf = true): Promise<Candidate[]> {
	if (!root || root.scheme !== 'file' || root.authority || root.query || root.fragment) { return []; }
	const work: Promise<Candidate>[] = [];
	const seen = new Set<string>();
	let pdfCount = 0;
	for (const [variable, entry] of entries.entries()) {
		const attachment = takeStudioAttachment(entry, seen);
		if (!attachment || attachment.omitted || attachment.skill || (entry.kind !== 'file' && entry.kind !== 'promptFile')) { continue; }
		const value = entry.value;
		const location = isLocation(value) ? value : undefined;
		const uri = URI.isUri(value) ? value : location?.uri ?? (typeof value === 'string' && isAbsolute(value) ? URI.file(value) : undefined);
		if (!uri) { continue; }
		const pdf = entry.kind === 'file' ? entry.pdfRange : undefined;
		if (pdf !== undefined && (!allowPdf || !pdfSelectionTarget(entry) || !isStudioPdfRange(pdf))) { continue; }
		const path = inputPath(root, uri, !!pdf);
		if (!path || (pdf && ++pdfCount > maxStudioPdfDocuments)) { continue; }
		const range = location?.range;
		const coordinates = range && [range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn] as const;
		if (coordinates && !isGitInputRange(coordinates)) { continue; }
		const scope = pdf ? { pdf: { start: pdf.start, end: pdf.end } } : coordinates ? { range: coordinates } : {};
		work.push(digest(path).then(file => ({ variable, uri: uri.toString(), query: { file, ...scope } })));
		if (work.length >= maxGitInputs) { break; }
	}
	return Promise.all(work);
}

/** Page receipts contain no body. Bind their precise extraction status and
 * size to this turn's question, native attachment and tracked file version.
 * Changes to imported metadata must fail before starting a Git read. */
export async function bindPdfScopes(versions: readonly GitInputVersion[], sources: readonly InputSource[],
	entries: readonly IChatRequestVariableEntry[], question: string | undefined): Promise<readonly GitInputVersion[]> {
	if (!versions.some(item => item.query.pdf)) { return versions; }
	const scoped = await Promise.all(versions.map(async (item): Promise<GitInputVersion | undefined> => {
		const { variable, query, version } = item;
		if (!query.pdf) { return item; }
		const source = sources.find(input => input.variable === variable);
		const entry = entries[variable] && pdfSelectionTarget(entries[variable]);
		if (!entry || !question || !source?.pdf || !source.pdfVersion || source.identity !== hash(entry.id)
			|| !equals(query.pdf, entry.pdfRange) || !equals(query.pdf, source.pdf.range)) { return undefined; }
		const { start, end } = query.pdf;
		const proof = ['studio-pdf-source-v1', question, variable, entry.id, query.file, version, start, end,
			source.root, source.resource, source.disk, source.pdfVersion, source.bytes, source.treatment, source.pdf.total, source.pdf.pages.map(page => page.state)];
		const pdfScope = await digest(JSON.stringify(proof)).catch(() => undefined);
		return pdfScope ? { ...item, pdfScope } : undefined;
	}));
	return scoped.filter(item => item !== undefined);
}

/** Reproduce the original attachment ordering and eligibility without opening a file.
 * The restored variable ID is opaque. Reconstructing it from a revived plain range
 * would lose the original editor selection's string representation. */
export async function gitInputAttachmentsMatch(root: URI | undefined, record: InputRecord, entries: readonly IChatRequestVariableEntry[] | undefined): Promise<boolean> {
	if (record.gitInputs === undefined) { return true; }
	if (!root || !Array.isArray(entries) || !isGitInputReceipt(record.gitInputs)) { return false; }
	// Older turns used all sixteen slots for text. Their PDF attachments
	// must not push a previously verified text file out of today's lookup.
	const pdf = record.gitInputs.versions.some(item => item.query.pdf);
	const { versions } = record.gitInputs;
	if (pdf && !equals(versions, await bindPdfScopes(versions, record.sources, entries, record.question?.version))) { return false; }
	const candidates = await gitInputCandidates(root, entries, pdf).catch(() => []);
	return record.gitInputs.versions.every(({ variable, query }) => {
		const candidate = candidates.find(item => item.variable === variable);
		const entry = entries[variable];
		const index = record.sources.findIndex(item => item.variable === variable);
		const source = record.sources[index];
		if (!candidate || !entry || typeof entry.id !== 'string' || !source || !equals(source.pdf?.range, query.pdf) || source.document !== undefined
			|| index !== record.sources.findLastIndex(item => item.variable === variable)
			|| source.identity !== hash(entry.id) || source.root !== hash(root.toString()) || source.resource !== hash(candidate.uri)
			|| candidate.query.file !== query.file || !equals(candidate.query.pdf, query.pdf) || !equals(candidate.query.range, query.range)) { return false; }
		// URI.revive can carry cached paths. Require the independently reconstructed
		// local URI to agree with both the native path and the receipt's resource.
		const value = entry.value;
		const uri = URI.isUri(value) ? value : isLocation(value) ? value.uri : typeof value === 'string' && isAbsolute(value) ? URI.file(value) : undefined;
		if (!uri) { return false; }
		const canonical = URI.from(uri);
		const path = inputPath(root, canonical, !!query.pdf);
		if (!path || /(^|\/)\.ai-studio(\/|$)/i.test(path) || uri.fsPath !== canonical.fsPath || canonical.toString() !== candidate.uri) { return false; }
		if (query.pdf) {
			return source.kind === 'file' && !!source.bytes && (source.treatment === 'included' || source.treatment === 'truncated')
				&& equals(pdfSelectionTarget(entry)?.pdfRange, query.pdf);
		}
		const { range, prefixBytes } = query;
		return source.kind === (range ? 'selection' : 'file') && source.line === range?.[0] && source.endLine === range?.[2]
			&& source.treatment === (prefixBytes === undefined ? 'included' : 'truncated')
			&& source.bytes !== undefined && Number.isSafeInteger(source.bytes) && source.bytes >= (range ? 1 : 0)
			&& source.bytes <= maxGitInputPrefixBytes && (prefixBytes === undefined || source.bytes === prefixBytes);
	});
}

/** Check synchronously before and after every asynchronous project read.
 * The user can edit a native selection while a previous result is visible.
 * Keep a private copy of bounded metadata only, never the attachment body. */
export function watchPdfSelection(record: InputRecord | undefined, current: () => InputRecord | undefined,
	variables: () => readonly IChatRequestVariableEntry[]): (() => boolean) | undefined {
	const selected = submittedGitInputs(record).filter(input => input.query.pdf);
	if (!selected.length || !record) { return undefined; }
	const snapshot = (data: InputRecord | undefined) => {
		const versions = submittedGitInputs(data).filter(input => input.query.pdf);
		if (!data || versions.length !== selected.length) { return undefined; }
		const entries = variables();
		if (!Array.isArray(entries)) { return undefined; }
		const items = [];
		for (const version of versions) {
			const { variable, query } = version;
			const entry = entries[variable] && pdfSelectionTarget(entries[variable]);
			const source = data.sources.find(item => item.variable === variable);
			const seen = new Set<string>();
			for (let i = 0; i < variable && i < entries.length; i++) { takeStudioAttachment(entries[i], seen); }
			if (!entry || seen.has(entry.id) || !source || typeof entry.id !== 'string' || hash(entry.id) !== source.identity
				|| !isStudioPdfRange(entry.pdfRange) || !equals(entry.pdfRange, query.pdf)) { return undefined; }
			const uri = URI.from(entry.value);
			if (uri.toString() !== entry.value.toString() || uri.fsPath !== entry.value.fsPath || hash(uri.toString()) !== source.resource) { return undefined; }
			items.push({ version, source, id: entry.id, uri: uri.toString() });
		}
		return { items, question: data.question };
	};
	const read = (original = false) => {
		try { return snapshot(original ? record : current()); }
		catch { return undefined; }
	};
	const original = deepClone(read(true));
	return () => !!original && equals(original, read());
}

/** A file version is useful only if its exact selected text entered the
 * outgoing user message. Retain neither the text nor a standalone digest. */
export async function matchGitInput(candidates: readonly Candidate[], matches: readonly (GitInputMatch | null)[],
	variable: number, uri: URI, text: string): Promise<GitInputVersion | undefined> {
	const index = candidates.findIndex(item => item.variable === variable && item.uri === uri.toString());
	const match = matches[index];
	if (!match || candidates[index].query.cursor || candidates[index].query.pdf || match.file !== candidates[index].query.file || !await gitInputTextMatches(match, text)) { return undefined; }
	return { variable, query: candidates[index].query, version: match.version };
}

interface Verification {
	readonly entry: GitInputVersion;
	/** Only for a shorter request-specific budget. Never persisted. */
	readonly expectedBinding?: string;
}

type Recheck = (queries: readonly GitInputQuery[], repository: string) => Promise<TurnObservation>;

/** Automatic documents are discovered during assembly, after the original
 * Git read. Recheck all ranges together and reject a different starting point.
 * Text stays here. Only bounded, opaque queries cross the process boundary. */
export async function verifyGitContext(root: URI, start: TurnBaseline, inputs: readonly GitContextInput[], slots: number, recheck: Recheck, point?: CursorObservation): Promise<GitContextVersion[]> {
	if (!start.ok || root.scheme !== 'file' || root.authority || root.query || root.fragment
		|| !Number.isSafeInteger(slots) || slots < 1 || slots > maxGitInputs) { return []; }
	let cursor: GitContextVersion | undefined;
	const candidates: GitContextInput[] = [];
	const work: Promise<GitInputQuery>[] = [];
	for (const input of inputs) {
		if (input.cursor) {
			if (point && inputPath(root, input.uri) && equals(point.baseline, start)) { cursor = await matchCursor(point, input); }
			continue;
		}
		const path = inputPath(root, input.uri);
		if (!path || /(^|\/)\.(?:git|ai-studio)(\/|$)/i.test(path) || !input.text || !input.text.isWellFormed()) { continue; }
		const { startLineNumber, startColumn, endLineNumber, endColumn } = input.range;
		const range = [startLineNumber, startColumn, endLineNumber, endColumn] as const;
		if (!isGitInputRange(range)) { continue; }
		candidates.push(input);
		work.push(digest(path).then(file => ({ file, range })));
		if (work.length === slots) { break; }
	}
	if (!work.length) { return cursor ? [cursor] : []; }
	const queries = await Promise.all(work);
	const current = await recheck(queries, start.repository);
	if (!equals(current.baseline, start) || !isGitInputMatches(current.matches, queries)) { return []; }
	const versions: GitContextVersion[] = [];
	for (const [index, match] of current.matches.entries()) {
		const { source, text } = candidates[index];
		if (match && await gitInputTextMatches(match, text)) {
			versions.push({ source, query: queries[index], version: match.version });
		}
	}
	// Prefer submitted text if the automatic lookup budget is exhausted.
	if (cursor && versions.length < slots) {
		versions.push(cursor);
		versions.sort((a, b) => a.source - b.source);
	}
	return versions;
}

/** Compare only text already assembled for this turn. A clipped input needs
 * its own proof and cannot reuse the digest of the entire selected text. */
export class GitInputVerifier {
	private readonly pending: Promise<Verification | undefined>[] = [];

	constructor(private readonly candidates: readonly Candidate[], private readonly start: TurnObservation) { }

	add(source: InputSource, uri: URI, text: string): void {
		if (!this.start.baseline?.ok || source.variable === undefined || source.pdf || !text.isWellFormed()
			|| (source.kind !== 'file' && source.kind !== 'selection')) { return; }
		const { variable, treatment, bytes } = source;
		if (treatment === 'included') {
			this.pending.push(matchGitInput(this.candidates, this.start.matches, variable, uri, text)
				.then(entry => entry && { entry }).catch(() => undefined));
		} else if (treatment === 'truncated' && isGitInputPrefixBytes(bytes) && new TextEncoder().encode(text).length === bytes) {
			this.pending.push(this.prefix(variable, uri, text, bytes).catch(() => undefined));
		}
	}

	/** Compare the exact bytes supplied to the isolated parser with the original
	 * tracked file. Neither the bytes nor their unsalted digest are recorded. */
	addPdf(source: InputSource, uri: URI, raw: string): void {
		const { variable, pdf } = source;
		if (!this.start.baseline?.ok || variable === undefined || !pdf || !source.bytes || source.kind !== 'file'
			|| (source.treatment !== 'included' && source.treatment !== 'truncated')) { return; }
		const index = this.candidates.findIndex(item => item.variable === variable && item.uri === uri.toString());
		const query = this.candidates[index]?.query;
		const match = this.start.matches[index];
		if (!match || !query?.pdf || match.file !== query.file || !equals(pdf.range, query.pdf)) { return; }
		this.pending.push(gitInputTextMatches(match, raw).then(valid =>
			valid ? { entry: { variable, query, version: match.version } } : undefined).catch(() => undefined));
	}

	private async prefix(variable: number, uri: URI, text: string, prefixBytes: number): Promise<Verification | undefined> {
		const i = this.candidates.findIndex(candidate => candidate.variable === variable && candidate.uri === uri.toString());
		const match = this.start.matches[i];
		if (!match || this.candidates[i].query.cursor || this.candidates[i].query.pdf || match.file !== this.candidates[i].query.file) { return undefined; }
		const version = await digest(gitInputPrefixVersionKey(match.version, prefixBytes));
		const expectedBinding = await digest(version + '\0' + text);
		const entry = { variable, query: { ...this.candidates[i].query, prefixBytes }, version };
		// The first Git read already covers the common per-file limit.
		if (match.prefix?.bytes === prefixBytes) {
			return expectedBinding === match.prefix.binding ? { entry } : undefined;
		}
		return { entry, expectedBinding };
	}

	async finish(recheck: Recheck): Promise<GitInputVersion[]> {
		if (!this.start.baseline?.ok) { return []; }
		const verified = (await Promise.all(this.pending.splice(0))).filter(item => item !== undefined);
		const queries = verified.filter(item => item.expectedBinding).map(item => item.entry.query);
		if (!queries.length) { return verified.map(item => item.entry); }

		// A BOM or earlier attachments can reduce the number of bytes sent.
		// Batch these into one fresh authorized read. Never advance the turn's
		// baseline, accept a substitution, or let a failed read block chat.
		const current = await recheck(queries, this.start.baseline.repository).catch(() => undefined);
		const matches = current && equals(current.baseline, this.start.baseline) && isGitInputMatches(current.matches, queries)
			? current.matches : [];
		let i = 0;
		const result: GitInputVersion[] = [];
		for (const { entry, expectedBinding } of verified) {
			if (expectedBinding) {
				const match = matches[i++];
				if (match?.version !== entry.version || match.binding !== expectedBinding) { continue; }
			}
			result.push(entry);
		}
		return result;
	}
}
