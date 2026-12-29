/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import { URI } from '../../../base/common/uri.js';
import { FileOperationResult, type IFileService, toFileOperationResult } from '../../files/common/files.js';
import { withinAttachmentBudget } from './inlineInput.js';
import { type DirectoryRuleProof, validDirectoryRules } from './directoryRuleInput.js';
import type { InputRecord } from './inputRecord.js';
import { localRuleLimits, ruleDigest } from './localRuleInput.js';
import { inProject, type RootFileState, sameProjectFile } from './projectRules.js';
import { additionalRootRuleNames, agentRuleName } from './ruleFiles.js';

/** The primary file changes the effective source even when a previously
 * submitted legacy file still matches Git. A null version is observed
 * absence. A present but empty primary file suppresses legacy rules. */
export type RootRuleReceipt = {
	readonly attempt: number;
	readonly source: number | null;
	readonly scope: string;
	readonly version: string | null;
	/** Bytes delivered to the model after trimming the rule text. */
	readonly bytes: number;
} & (
	| { readonly v: 1; readonly diskBytes?: never }
	| { readonly v: 2; readonly diskBytes: number }
	| { readonly v: 3; readonly diskBytes: number; readonly additional: readonly string[] | null }
	| {
		readonly v: 4;
		readonly diskBytes: number;
		readonly additional: readonly string[] | null;
		readonly directory: DirectoryRuleProof | null;
		readonly witness: number | null;
	}
);

export type RootRuleReview = 'same' | 'different' | 'unavailable' | { readonly changed: readonly string[] };
export type RootFileStates = readonly (RootFileState | null)[];
type ObservedRoot =
	| { phase: 'capture'; loaded: ReadonlyMap<string, RootFileState> }
	| { phase: 'review'; primary: RootFileState | null };

/** A companion's presence and disk metadata cannot establish a content
 * match. The existing Git or automatic-input review still covers its body.
 * Never open files or accept file names from a stored request here. */
export async function inspectAdditionalRootRules(files: Pick<IFileService, 'realpath' | 'stat'>, root: URI, physical: URI, legacy: boolean,
	current: () => boolean, observed: ObservedRoot): Promise<RootFileStates | undefined> {
	try {
		const pinned = async () => current() && sameProjectFile(await files.realpath(root), physical) && current();
		if (!inProject(root, root, [root]) || !inProject(physical, physical, [physical]) || !await pinned()) { return; }
		const states: (RootFileState | null)[] = [];
		// Recheck the primary after inspecting the other entries. A change
		// during discovery must not certify an obsolete set of fallbacks.
		for (const name of [...additionalRootRuleNames(legacy), agentRuleName]) {
			if (!current()) { return; }
			const uri = URI.joinPath(physical, name);
			const primary = name === agentRuleName;
			const expected = observed.phase === 'capture' ? observed.loaded.get(name) : primary ? observed.primary : undefined;
			let stat;
			try { stat = await files.stat(uri); }
			catch (error) {
				if (!current() || expected || toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { return; }
				if (primary && !legacy) { return; }
				if (!primary) { states.push(null); }
				continue;
			}
			if (!current() || primary && legacy || stat.isFile !== true || stat.isDirectory !== false || stat.isSymbolicLink !== false
				|| !stat.etag || !Number.isFinite(stat.ctime) || !Number.isSafeInteger(stat.size) || stat.size < 0 || !sameProjectFile(stat.resource, uri)
				|| (observed.phase === 'capture' || primary) && (!expected || expected.etag !== stat.etag || expected.size !== stat.size || expected.ctime !== stat.ctime)
				|| !sameProjectFile(await files.realpath(URI.joinPath(root, name)), uri) || !current()) { return; }
			if (!primary) { states.push({ etag: stat.etag, size: stat.size, ctime: stat.ctime }); }
		}
		return await pinned() ? states : undefined;
	} catch { return; }
}

export function additionalRootVersions(scope: string, legacy: boolean, states: RootFileStates) {
	const names = additionalRootRuleNames(legacy);
	return Promise.all(states.map((state, index) =>
		ruleDigest(['studio-project-additional-file-v1', scope, names[index], state?.etag ?? null, state?.size ?? null, state?.ctime ?? null])));
}

export interface RuleDocument {
	readonly root: number;
	readonly document: number;
	readonly resource: number;
	readonly identity: number;
	readonly line: number;
	readonly endLine: number;
}

export type RootRuleBinding = RootRuleReceipt & {
	readonly repository: string;
	readonly question: string;
	readonly file?: RuleDocument;
	readonly directoryFile?: RuleDocument;
};

export function rootRuleScope(repository: string, question: string, profile: string, root: URI, session: string,
	source: number | null, missing: boolean): Promise<string> {
	return ruleDigest(['studio-project-agent-file-v1', repository, question, profile, root.toString(), session, source, missing]);
}

export async function prepareRootRule(repository: string, question: string, profile: string, root: URI, session: string,
	source: number | null, raw: VSBuffer | null) {
	if (!profile || !session || raw && raw.byteLength > localRuleLimits.bytes) { return; }
	const text = raw ? new TextDecoder('utf-8', { fatal: true }).decode(raw.buffer).trim() : '';
	if (!!text !== (source !== null)) { return; }
	const scope = await rootRuleScope(repository, question, profile, root, session, source, raw === null);
	const version = raw ? await ruleDigest(['studio-project-agent-bytes-v1', scope], raw) : null;
	return { scope, version, source, bytes: new TextEncoder().encode(text).length, diskBytes: raw?.byteLength ?? 0 };
}

export function validRootRule(value: RootRuleReceipt, record: InputRecord): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value) || value.v !== 1 && value.v !== 2 && value.v !== 3 && value.v !== 4
		|| Object.keys(value).length !== (value.v === 1 ? 6 : value.v === 2 ? 7 : value.v === 3 ? 8 : 10)
		|| value.v === 4 && (!Object.hasOwn(value, 'directory') || !Object.hasOwn(value, 'witness')
			|| value.directory !== null && !validDirectoryRules(value.directory))
		|| (value.v === 3 || value.v === 4) && (!Object.hasOwn(value, 'additional') || value.additional !== null && (!Array.isArray(value.additional)
			|| value.additional.length !== additionalRootRuleNames(value.version === null).length
			|| new Set(value.additional).size !== value.additional.length
			|| [...value.additional].some(digest => typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))))
		|| value.v !== 1 && (!Object.hasOwn(value, 'diskBytes') || !Number.isSafeInteger(value.diskBytes)
			|| value.diskBytes < value.bytes || value.diskBytes > localRuleLimits.bytes || value.version === null && value.diskBytes !== 0)
		|| !['v', 'attempt', 'source', 'scope', 'version', 'bytes'].every(key => Object.hasOwn(value, key))
		|| !record.question || value.attempt !== record.question.attempt || !record.baseline?.ok
		|| typeof value.scope !== 'string' || !/^[a-f0-9]{64}$/.test(value.scope)
		|| value.version !== null && (typeof value.version !== 'string' || !/^[a-f0-9]{64}$/.test(value.version))
		|| !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > localRuleLimits.bytes) { return false; }
	const attempt = record.attempts.find(item => item.sequence === value.attempt);
	if (!attempt?.scope || attempt.purpose !== 'chat' || attempt.delegate !== undefined || attempt.provider === 'extension') { return false; }
	if (value.v === 4 && value.witness !== null) {
		const source = value.witness;
		const file = record.sources[source];
		if (!value.directory || !Number.isSafeInteger(source) || source === value.source || !file || file.kind !== 'rules'
			|| file.treatment !== 'included' || file.globalRule || file.sessionRule || file.document === undefined || file.identity === undefined
			|| file.root === undefined || file.resource === undefined || file.disk === undefined || !file.line || !file.endLine
			|| record.project && record.project.root !== file.root || attempt.scope.sources[source] !== 'included'
			|| record.localRules?.versions.some(entry => entry.source === source) || record.projectTemplate?.source === source) { return false; }
	}
	if (value.source === null) { return value.bytes === 0; }
	const item = record.sources[value.source];
	if (value.version === null || !Number.isSafeInteger(value.source) || !value.bytes || !item || item.kind !== 'rules'
		|| item.treatment !== 'included' || item.globalRule || item.sessionRule || item.document === undefined || item.identity === undefined
		|| item.root === undefined || item.resource === undefined || item.disk === undefined || !item.line || !item.endLine
		|| record.project && record.project.root !== item.root || attempt.scope.sources[value.source] !== 'included'
		|| record.localRules?.versions.some(entry => entry.source === value.source) || record.projectTemplate?.source === value.source) { return false; }
	let total = value.bytes + (record.historyInput?.bytes ?? 0) + (record.sessionRule?.bytes ?? 0);
	for (const proof of [record.personalRule, record.projectMemory, record.projectTemplate, record.userMemory, ...record.localRules?.versions ?? []]) {
		if (proof && proof.source !== null) { total += record.sources[proof.source]?.bytes ?? 0; }
	}
	return total < attempt.textBytes && withinAttachmentBudget(record, attempt, total);
}
