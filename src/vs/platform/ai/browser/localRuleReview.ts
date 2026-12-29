/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import type { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { hash } from '../../../base/common/hash.js';
import { equals } from '../../../base/common/objects.js';
import { basename, extUriBiasedIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, type IBaseFileStatWithMetadata, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import { isGitInputRange } from '../common/gitInput.js';
import { reviewDirectoryRules } from '../common/directoryRuleInput.js';
import { inputDocumentIdentity, type InputDocument } from '../common/inputRecord.js';
import { inspectLocalRuleDirectory } from '../common/localRuleDirectory.js';
import { isLocalRuleName, localRuleLimits, localRuleRange, localRuleScope, localRuleVersion, matchesLocalRuleScope, type LocalRuleBinding } from '../common/localRuleInput.js';
import { inProject, sameProjectFile } from '../common/projectRules.js';
import { additionalRootVersions, inspectAdditionalRootRules, prepareRootRule, type RootRuleBinding, type RootRuleReview, rootRuleScope, type RuleDocument } from '../common/rootRuleInput.js';
import { additionalRootRuleNames, agentRuleName, directoryRuleNames } from '../common/ruleFiles.js';

const directory = '.ai-studio/rules';

function canonical(uri: URI, expected?: URI): boolean {
	const rebuilt = URI.from(uri, true);
	return uri.scheme === 'file' && !uri.authority && !uri.query && !uri.fragment
		&& rebuilt.toString() === uri.toString() && rebuilt.fsPath === uri.fsPath
		&& (!expected || expected.toString() === uri.toString() && expected.fsPath === uri.fsPath);
}

function stable(before: IBaseFileStatWithMetadata, after: IBaseFileStatWithMetadata | undefined): boolean {
	return !!after && before.etag === after.etag && before.ctime === after.ctime && before.size === after.size;
}

function guardReads(allowed: () => boolean) {
	return async <T>(run: () => Promise<T>): Promise<T> => {
		if (!allowed()) { throw new CancellationError(); }
		const result = await run();
		if (!allowed()) { throw new CancellationError(); }
		return result;
	};
}

export function rootRuleDocumentMatches(binding: RootRuleBinding, root: URI, documents: readonly InputDocument[] | undefined): boolean {
	try {
		if (!canonical(root) || !inProject(root, root, [root])) { return false; }
		const matches = (file: RuleDocument, uri: URI) => {
			if (file.root !== hash(root.toString()) || file.resource !== hash(uri.toString())) { return false; }
			const document = documents?.[file.document];
			const range = document?.ranges?.[0];
			return !!document && URI.isUri(document.uri) && canonical(document.uri, uri) && document.version === 0
				&& document.ranges.length === 1 && !!range && range.startLineNumber === file.line && range.endLineNumber === file.endLine
				&& isGitInputRange([range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn])
				&& inputDocumentIdentity(uri, range) === file.identity;
		};
		const { file, source, directoryFile } = binding;
		if (binding.v === 4 && binding.witness !== null) {
			const uri = directoryFile && documents?.[directoryFile.document]?.uri;
			if (!uri || !URI.isUri(uri) || !directoryRuleNames.some(name => basename(uri) === name)
				|| !inProject(uri, root, [root]) || !matches(directoryFile, uri)) { return false; }
		} else if (directoryFile) { return false; }
		return source === null ? file === undefined : !!file && matches(file, URI.joinPath(root, agentRuleName));
	} catch { return false; }
}

/** Reconstruct the fixed name from a live, verified root. An earlier
 * absence only authorizes a metadata check, never a read of a new file. */
export async function reviewRootRule(binding: RootRuleBinding, root: URI, profile: string, session: string, documents: readonly InputDocument[] | undefined,
	files: IFileService, token: CancellationToken, current: () => boolean, targets: readonly URI[] = []): Promise<RootRuleReview> {
	const allowed = () => !token.isCancellationRequested && current() && rootRuleDocumentMatches(binding, root, documents);
	const guarded = guardReads(allowed);
	try {
		const { repository, question, source, version } = binding;
		if (!profile || !session || await guarded(() => rootRuleScope(repository, question, profile, root, session, source, version === null)) !== binding.scope) {
			return 'unavailable';
		}
		const physical = await guarded(() => files.realpath(root));
		if (!physical || !canonical(physical) || !inProject(physical, physical, [physical])) { return 'unavailable'; }
		const checkAdditional = async (primary: IBaseFileStatWithMetadata | null): Promise<RootRuleReview> => {
			if (binding.v !== 3 && binding.v !== 4) { return 'same'; }
			const original = binding.additional;
			if (!original) { return 'unavailable'; }
			const legacy = version === null;
			const states = await guarded(() => inspectAdditionalRootRules(files, root, physical, legacy, allowed, { phase: 'review', primary }));
			if (!states) { return 'unavailable'; }
			const versions = await guarded(() => additionalRootVersions(binding.scope, legacy, states));
			const changed = additionalRootRuleNames(legacy).filter((_, i) => versions[i] !== original[i]);
			if (binding.v === 4) {
				const witness = binding.directoryFile && documents?.[binding.directoryFile.document]?.uri;
				const proof = binding.directory;
				const result = proof && await guarded(() => reviewDirectoryRules(files, root, physical, binding.scope, proof, witness ? [witness] : targets, allowed));
				if (!result || result === 'unavailable') { return changed.length ? { changed } : 'unavailable'; }
				if (result !== 'same') { return { changed: [...changed, ...result.changed] }; }
			}
			return changed.length ? { changed } : 'same';
		};
		const uri = URI.joinPath(physical, agentRuleName);
		const target = URI.joinPath(root, agentRuleName);
		const inspect = async () => {
			if (!sameProjectFile(await guarded(() => files.realpath(root)), physical)) { return; }
			let stat;
			try { stat = await guarded(() => files.stat(uri)); }
			catch (error) { return allowed() && toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND ? null : undefined; }
			if (!stat.isFile || stat.isSymbolicLink || !canonical(stat.resource, uri) || !stat.etag
				|| !sameProjectFile(await guarded(() => files.realpath(target)), uri)) { return; }
			return stat;
		};
		const before = await inspect();
		if (before === undefined || !allowed()) { return 'unavailable'; }
		if (before === null) { return version === null ? await checkAdditional(null) : 'different'; }
		if (version === null) { return 'different'; }
		if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > localRuleLimits.bytes) { return 'unavailable'; }
		// Size alone can disprove a match, but never establishes one. A v1
		// receipt didn't distinguish an empty file from whitespace-only text.
		if (binding.v !== 1 && before.size !== binding.diskBytes) { return 'different'; }
		const proof = (raw: VSBuffer) => guarded(() => prepareRootRule(repository, question, profile, root, session, source, raw));
		if (binding.v === 1 && source === null && before.size) {
			return (await proof(VSBuffer.alloc(0)))?.version === version ? 'different' : 'unavailable';
		}
		let raw = VSBuffer.alloc(0);
		if (before.size) {
			const read = await guarded(() => files.readFile(uri, { limits: { size: before.size } }, token));
			if (!stable(before, read) || !canonical(read.resource, uri) || read.value.byteLength !== before.size) { return 'unavailable'; }
			raw = read.value;
		}
		const result = await proof(raw);
		if (!stable(before, await inspect() ?? undefined) || !allowed()) { return 'unavailable'; }
		if (result?.version !== version) { return 'different'; }
		if (result.bytes !== binding.bytes || binding.file && !equals(localRuleRange(raw.toString()), documents?.[binding.file.document]?.ranges[0])) {
			return 'unavailable';
		}
		return await checkAdditional(before);
	} catch { return 'unavailable'; }
}

/** Native references corroborate the submitted order and ranges. They must
 * never supply a read target, including through a cached fsPath on revival. */
export function localRuleDocumentsMatch(binding: LocalRuleBinding, root: URI, documents: readonly InputDocument[] | undefined): boolean {
	try {
		if (binding.entries.length > localRuleLimits.files
			|| !canonical(root) || !inProject(root, root, [root]) || hash(root.toString()) !== binding.root) { return false; }
		if (!binding.entries.length) {
			// Other rules (e.g. AGENTS.md) can still be present. No document is
			// published at all when there were only the question and base prompt.
			const folder = URI.joinPath(root, directory);
			return !!binding.otherRules?.every(index => {
				const uri = documents?.[index]?.uri;
				return !!uri && URI.isUri(uri) && canonical(uri) && inProject(uri, root, [root])
					&& !extUriBiasedIgnorePathCase.isEqualOrParent(uri, folder);
			});
		}
		if (!documents) { return false; }
		let previous = '';
		let source = -1;
		let index = -1;
		for (const entry of binding.entries) {
			const document = documents[entry.document];
			const range = document?.ranges?.[0];
			if (!document || !URI.isUri(document.uri) || document.version !== 0 || !range || document.ranges.length !== 1
				|| !Number.isSafeInteger(entry.source) || entry.source <= source || !Number.isSafeInteger(entry.document) || entry.document <= index
				|| !isGitInputRange([range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn])
				|| range.startLineNumber !== entry.line || range.endLineNumber !== entry.endLine) { return false; }
			const name = basename(document.uri);
			if (!isLocalRuleName(name) || name <= previous || !canonical(document.uri, URI.joinPath(root, directory, name))
				|| !inProject(document.uri, root, [root]) || hash(document.uri.toString()) !== entry.resource
				|| inputDocumentIdentity(document.uri, range) !== entry.identity) { return false; }
			previous = name;
			source = entry.source;
			index = entry.document;
		}
		return true;
	} catch { return false; }
}

/** Enumerate the live project independently of the request. A new rule can
 * change the set without granting permission to open it. If any original is
 * absent or unverifiable, stop before reading even the surviving files. */
export async function reviewLocalRules(binding: LocalRuleBinding, root: URI, documents: readonly InputDocument[] | undefined,
	files: IFileService, token: CancellationToken, current: () => boolean): Promise<'same' | 'different' | 'unavailable'> {
	const allowed = () => !token.isCancellationRequested && current();
	const guarded = guardReads(allowed);
	try {
		if (!allowed() || !localRuleDocumentsMatch(binding, root, documents)) { return 'unavailable'; }
		const { repository, question, entries, scope } = binding;
		if (!entries.length) {
			if (!await guarded(() => matchesLocalRuleScope(binding, documents, root))) { return 'unavailable'; }
			const state = await guarded(() => inspectLocalRuleDirectory(files, root, allowed));
			if (!localRuleDocumentsMatch(binding, root, documents)) { return 'unavailable'; }
			return state === 'empty' ? 'same' : state === 'present' ? 'different' : 'unavailable';
		}
		if (!documents) { return 'unavailable'; }
		const matchesScope = () => guarded(() => localRuleScope(repository, question, entries, documents));
		if (await matchesScope() !== scope) { return 'unavailable'; }
		const physical = await guarded(() => files.realpath(root));
		if (!physical || !canonical(physical) || !inProject(physical, physical, [physical])) { return 'unavailable'; }
		const folder = URI.joinPath(physical, directory);
		const matchesPath = async (uri: URI, expected: URI) => {
			const real = await guarded(() => files.realpath(uri));
			return !!real && canonical(real) && sameProjectFile(real, expected);
		};
		const list = async () => {
			for (const path of ['.ai-studio', directory]) {
				const uri = URI.joinPath(physical, path);
				if (!await matchesPath(URI.joinPath(root, path), uri)) { return; }
				const stat = await guarded(() => files.stat(uri));
				if (!stat.isDirectory || stat.isSymbolicLink || !canonical(stat.resource, uri)) { return; }
			}
			const stat = await guarded(() => files.resolve(folder));
			if (!stat.isDirectory || stat.isSymbolicLink || !stat.children || !canonical(stat.resource, folder)) { return; }
			const names: string[] = [];
			for (const child of stat.children) {
				if (!child.isFile || !child.name.endsWith('.md')) { continue; }
				if (!isLocalRuleName(child.name) || child.isSymbolicLink) { return; }
				const uri = URI.joinPath(folder, child.name);
				if (!canonical(child.resource, uri) || !inProject(uri, physical, [physical])) { return; }
				names.push(child.name);
			}
			return names.sort();
		};
		const names = await list();
		if (!names || !allowed() || new Set(names).size !== names.length
			|| entries.some(entry => !names.includes(basename(documents[entry.document].uri)))) { return 'unavailable'; }
		if (names.length !== entries.length) { return 'different'; }

		const inspect = async (name: string) => {
			const uri = URI.joinPath(folder, name);
			if (!await matchesPath(URI.joinPath(root, directory, name), uri)) { return; }
			const stat = await guarded(() => files.stat(uri));
			if (!stat.isFile || stat.isSymbolicLink || !canonical(stat.resource, uri) || !stat.etag
				|| !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > localRuleLimits.bytes) { return; }
			return stat;
		};
		let total = 0;
		const versions: IBaseFileStatWithMetadata[] = [];
		for (const name of names) {
			const stat = await inspect(name);
			if (!stat || total + stat.size > localRuleLimits.total) { return 'unavailable'; }
			total += stat.size;
			versions.push(stat);
		}
		for (const [index, name] of names.entries()) {
			const entry = entries[index];
			const uri = URI.joinPath(folder, name);
			const before = versions[index];
			if (!stable(before, await inspect(name))) { return 'unavailable'; }
			if (!before.size) { return 'different'; }
			const read = await guarded(() => files.readFile(uri, { limits: { size: before.size } }, token));
			if (!stable(before, read) || !canonical(read.resource, uri) || read.size !== read.value.byteLength
				|| !stable(before, await inspect(name))) { return 'unavailable'; }
			const logical = URI.joinPath(root, directory, name);
			const version = await guarded(() => localRuleVersion(repository, question, entry.source, logical, read.value));
			if (!version) { return 'unavailable'; }
			if (version !== entry.version) { return 'different'; }
			const text = read.value.toString();
			if (new TextEncoder().encode(text.trim()).length !== entry.bytes
				|| !equals(localRuleRange(text), documents[entry.document].ranges[0])) { return 'unavailable'; }
		}
		const latest = await list();
		if (!equals(names, latest)) { return 'unavailable'; }
		for (const [index, name] of names.entries()) {
			if (!stable(versions[index], await inspect(name))) { return 'unavailable'; }
		}
		return await matchesScope() === scope && allowed() && localRuleDocumentsMatch(binding, root, documents) ? 'same' : 'unavailable';
	} catch { return 'unavailable'; }
}
