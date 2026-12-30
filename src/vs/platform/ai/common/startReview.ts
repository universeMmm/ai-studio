/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasKey } from '../../../base/common/types.js';
import type { GitContextVersion, GitInputMatch, GitInputVersion } from './gitInput.js';
import type { InputAttempt, InputRecord, InputSource } from './inputRecord.js';
import type { InlineInputVersion } from './inlineInput.js';
import type { LocalRuleBinding } from './localRuleInput.js';
import type { ModelInputBinding } from './modelInput.js';
import type { ToolPolicyBinding } from './toolPolicyInput.js';
import type { PersonalRuleBinding } from './personalRuleInput.js';
import { type RootRuleBinding, validRootRule } from './rootRuleInput.js';
import { projectMemoryBlock, projectMemoryVersion } from './projectMemoryInput.js';
import type { ProjectMemoryOrigin, ProjectMemorySnapshot } from './projectMemoryStore.js';
import type { ProjectSettingsBinding } from './projectSettingsInput.js';
import { type ProjectSkillsBinding, validProjectSkills } from './projectSkillInput.js';
import type { StudioPdfRange } from './studioPdf.js';
import { isTurnBaseline, type TurnBaseline } from './turnBaseline.js';
import { userMemoryBlock, userMemoryScope, userMemoryVersion } from './userMemoryInput.js';
import type { MemorySummary } from './userMemoryStore.js';

export type StartReviewField = 'same' | 'different' | 'unknown';
export type StartReviewIssue = Extract<TurnBaseline, { ok: false }>['reason'] | 'missing' | 'invalid';

function successfulMain(attempt: InputAttempt): boolean {
	return attempt.purpose === 'chat' && attempt.delegate === undefined && attempt.stage === 'response' && !attempt.cancelled
		&& attempt.status !== undefined && attempt.status >= 200 && attempt.status < 300;
}

/** One successful transport for the original instruction, not a claim that
 * the server used that input or that the entire context is reproducible. */
function submitted<T extends { attempt: number }>(record: InputRecord | undefined, receipt?: T): T | undefined {
	if (!receipt || !record?.baseline?.ok || record.cancelled || record.limited) { return undefined; }
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	return attempt && successfulMain(attempt) ? receipt : undefined;
}

export function submittedQuestion(record: InputRecord | undefined): string | undefined {
	return submitted(record, record?.question)?.version;
}

export function historyInputBinding(record: InputRecord | undefined) {
	const receipt = submitted(record, record?.historyInput);
	const question = submittedQuestion(record);
	if (!record || !receipt || !question) { return; }
	const count = record.sources[receipt.source]?.count;
	if (!count || count % 2 || receipt.attempt !== record.question?.attempt) { return; }
	return { ...receipt, question, turns: count / 2 };
}

export function slashInputBinding(record: InputRecord | undefined) {
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || record.question?.v !== 2 || !question) { return; }
	return { ...record.question.slash, question, repository: record.baseline.repository, root: record.project?.root };
}

export function userMemoryBinding(record: InputRecord | undefined) {
	const proof = submitted(record, record?.userMemory);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question || proof.attempt !== record.question?.attempt) { return; }
	const source = record.sources[proof.source];
	if (source?.kind !== 'memory' || !source.count || !source.bytes) { return; }
	return { ...proof, repository: record.baseline.repository, question, count: source.count, bytes: source.bytes };
}

export type UserMemoryBinding = NonNullable<ReturnType<typeof userMemoryBinding>>;

/** Only entered from the explicit local summary action. Never use an old
 * profile, file path or entry name to choose what to read. */
export async function reviewUserMemory(binding: UserMemoryBinding, profile: string,
	permitted: () => boolean, projectAllows: () => Promise<boolean>,
	read: () => Promise<readonly MemorySummary[] | undefined>): Promise<MemoryState> {
	try {
		if (!profile || !permitted() || binding.scope !== await userMemoryScope(binding.repository, binding.question, profile)
			|| !permitted() || !await projectAllows() || !permitted()) { return 'unavailable'; }
		const entries = await read();
		if (!entries?.length || !permitted()) { return 'unavailable'; }
		const block = userMemoryBlock(entries);
		if (!block.isWellFormed()) { return 'unavailable'; }
		const version = await userMemoryVersion(binding.scope, entries.length, block);
		if (!permitted() || !await projectAllows() || !permitted()) { return 'unavailable'; }
		if (binding.version !== version) { return 'different'; }
		return binding.count === entries.length && binding.bytes === new TextEncoder().encode(block).length ? 'same' : 'unavailable';
	} catch { return 'unavailable'; }
}

export function submittedProjectMemory(record: InputRecord | undefined): InputRecord['projectMemory'] {
	return submitted(record, record?.projectMemory);
}

/** Copy only the checked fields. Imported metadata is mutable while a review
 * is open. No project path, entry id or historical text is a lookup key. */
export function projectMemoryBinding(record: InputRecord | undefined) {
	const proof = submittedProjectMemory(record);
	const question = submittedQuestion(record);
	if (!record || !proof || !question) { return; }
	const { projectId, storeId, count, bytes, root } = record.sources[proof.source];
	if (!projectId || !storeId || !count || !bytes || root === undefined) { return; }
	return { ...proof, projectId, storeId, count, bytes, root, question };
}

export type MemoryBinding = NonNullable<ReturnType<typeof projectMemoryBinding>>;
export type MemoryState = 'same' | 'different' | 'unavailable';

export function modelInputBinding(record: InputRecord | undefined): ModelInputBinding | undefined {
	const proof = submitted(record, record?.modelInput);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question || proof.attempt !== record.question?.attempt) { return; }
	const attempt = record.attempts.find(item => item.sequence === proof.attempt);
	return {
		repository: record.baseline.repository, question, route: proof.route, parameters: proof.parameters,
		images: !!attempt?.images,
	};
}

export function toolPolicyBinding(record: InputRecord | undefined): ToolPolicyBinding | undefined {
	const proof = submitted(record, record?.toolPolicy);
	const model = modelInputBinding(record);
	if (!proof || !model || record?.modelInput?.attempt !== proof.attempt) { return; }
	return {
		repository: model.repository, question: model.question, rules: proof.rules, commands: proof.commands,
		...proof.v === 2 && { builtIns: { prompt: proof.builtIns.prompt, definitions: [...proof.builtIns.definitions] } },
	};
}

export function projectSettingsBinding(record: InputRecord | undefined): ProjectSettingsBinding | undefined {
	const proof = submitted(record, record?.projectSettings);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question || proof.attempt !== record.question?.attempt) { return; }
	const { root, present, scope, version } = proof;
	return { repository: record.baseline.repository, question, root, present, scope, version };
}

export function projectTemplateBinding(record: InputRecord | undefined) {
	const proof = submitted(record, record?.projectTemplate);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question) { return; }
	const { root, identity, resource, document, disk, bytes } = record.sources[proof.source];
	if (root === undefined || identity === undefined || resource === undefined || document === undefined || disk === undefined || !bytes) { return; }
	return { ...proof, question, repository: record.baseline.repository, root, identity, resource, document, disk, bytes };
}

export type TemplateBinding = NonNullable<ReturnType<typeof projectTemplateBinding>>;

export function rootRuleBinding(record: InputRecord | undefined): RootRuleBinding | undefined {
	const proof = submitted(record, record?.rootRule);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question || !validRootRule(proof, record)) { return; }
	const binding: RootRuleBinding = { ...proof, question, repository: record.baseline.repository };
	const file = (source: number) => {
		const { root, document, resource, identity, line, endLine } = record.sources[source];
		if (root === undefined || document === undefined || resource === undefined || identity === undefined || !line || !endLine) { return; }
		return { root, document, resource, identity, line, endLine };
	};
	return {
		...binding,
		...(proof.source === null ? {} : { file: file(proof.source) }),
		...(proof.v === 4 && proof.witness !== null ? { directoryFile: file(proof.witness) } : {}),
	};
}

export function sessionRuleBinding(record: InputRecord | undefined) {
	const proof = submitted(record, record?.sessionRule);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question || proof.attempt !== record.question?.attempt) { return; }
	return { ...proof, repository: record.baseline.repository, question };
}

export function personalRuleBinding(record: InputRecord | undefined): PersonalRuleBinding | undefined {
	const proof = submitted(record, record?.personalRule);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question || proof.attempt !== record.question?.attempt) { return; }
	const { root, scope, source, version } = proof;
	if (source === null) { return { repository: record.baseline.repository, question, root, scope, source, version, bytes: 0 }; }
	const item = record.sources[source];
	if (item?.kind !== 'rules' || item.treatment !== 'included' || item.document !== undefined || !item.bytes) { return; }
	return { repository: record.baseline.repository, question, root, source, scope, version, bytes: item.bytes };
}

export function projectSkillsBinding(record: InputRecord | undefined): ProjectSkillsBinding | undefined {
	const proof = submitted(record, record?.projectSkills);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !question || !proof || !validProjectSkills(proof, record)) { return; }
	const entries = proof.versions.map(item => {
		const { bytes, identity, skill } = record.sources[item.source];
		return { ...item, bytes: bytes!, identity: identity!, skill: { ...skill! } };
	});
	return { repository: record.baseline.repository, session: record.session, request: record.request, question, root: proof.root, entries };
}

export function localRuleBinding(record: InputRecord | undefined): LocalRuleBinding | undefined {
	const proof = submitted(record, record?.localRules);
	const question = submittedQuestion(record);
	if (!record?.baseline?.ok || !proof || !question || proof.attempt !== record.question?.attempt) { return; }
	if (proof.v === 2) {
		const otherRules = record.sources.flatMap(item => item.kind === 'rules' && item.document !== undefined ? [item.document] : []);
		return { root: proof.root, repository: record.baseline.repository, question, scope: proof.scope, entries: [], otherRules };
	}
	const root = record.sources[proof.versions[0]?.source]?.root;
	if (root === undefined) { return; }
	const entries = [];
	for (const { source, version } of proof.versions) {
		const item = record.sources[source];
		if (item?.kind !== 'rules' || item.root !== root || item.document === undefined || item.identity === undefined
			|| item.resource === undefined || !item.line || !item.endLine || !item.bytes) { return; }
		const { document, identity, resource, line, endLine, bytes } = item;
		entries.push({ source, version, document, identity, resource, line, endLine, bytes });
	}
	return { root, repository: record.baseline.repository, question, scope: proof.scope, entries };
}

export async function reviewProjectMemory(binding: MemoryBinding, read: (origin: ProjectMemoryOrigin) => Promise<ProjectMemorySnapshot>): Promise<MemoryState> {
	const { projectId, storeId, count, bytes, question, version } = binding;
	try {
		const snapshot = await read({ projectId, storeId });
		if (snapshot.projectId !== projectId || snapshot.storeId !== storeId || !snapshot.entries.length) { return 'unavailable'; }
		if (snapshot.entries.length < count || new TextEncoder().encode(projectMemoryBlock(snapshot, count)).length !== bytes) { return 'different'; }
		return await projectMemoryVersion(snapshot, count, question) === version ? 'same' : 'different';
	} catch { return 'unavailable'; }
}

export function submittedInlineInputs(record: InputRecord | undefined): readonly InlineInputVersion[] {
	return submitted(record, record?.inlineInputs)?.versions ?? [];
}

export function submittedGitInputs(record: InputRecord | undefined): readonly GitInputVersion[] {
	return submitted(record, record?.gitInputs)?.versions ?? [];
}

export function submittedGitContext(record: InputRecord | undefined): readonly GitContextVersion[] {
	return submitted(record, record?.gitContext)?.versions ?? [];
}

/** The observation contains one ordered reply to a single Git read. A
 * missing entry must not shift the automatic rows onto attachment matches. */
function reviewVersions(record: InputRecord | undefined, current: TurnBaseline | undefined, matches: readonly (GitInputMatch | null)[]) {
	const explicit = submittedGitInputs(record);
	const context = submittedGitContext(record);
	const comparable = record?.baseline?.ok && current?.ok && record.baseline.repository === current.repository
		&& matches.length === explicit.length + context.length;
	const state = (entry: GitInputVersion | GitContextVersion, index: number): StartReviewField | 'unavailable' => {
		const match = matches[index];
		if (!comparable || match === undefined) { return 'unknown'; }
		if (match === null) { return 'unavailable'; }
		return match.file !== entry.query.file ? 'unknown' : match.version === entry.version ? 'same' : 'different';
	};
	return { explicit, context, state };
}

export function reviewGitInputs(record: InputRecord | undefined, current: TurnBaseline | undefined, matches: readonly (GitInputMatch | null)[]) {
	const { explicit, state } = reviewVersions(record, current, matches);
	return explicit.map((entry, i) => {
		const { query, variable } = entry;
		return { variable, selection: !!query.range, state: state(entry, i),
			...(query.prefixBytes !== undefined && { prefixBytes: query.prefixBytes }) };
	});
}

export interface ReviewedContext {
	readonly source: number;
	readonly kind: 'rules' | 'editor' | 'retrieval';
	readonly state: StartReviewField | 'unavailable';
	readonly line: number;
	readonly endLine: number;
	readonly truncated: boolean;
	/** The system message described a position without sending a selection. */
	readonly cursorColumn?: number;
}

export function reviewGitContext(record: InputRecord | undefined, current: TurnBaseline | undefined, matches: readonly (GitInputMatch | null)[]): ReviewedContext[] {
	const { explicit, context, state } = reviewVersions(record, current, matches);
	const rows: ReviewedContext[] = [];
	for (const [i, entry] of context.entries()) {
		const input = record?.sources[entry.source];
		const { cursor, range } = entry.query;
		if (!input || (input.kind !== 'rules' && input.kind !== 'editor' && input.kind !== 'retrieval')) { continue; }
		if (cursor && input.kind === 'editor' && input.treatment === 'path') {
			rows.push({
				source: entry.source, kind: 'editor', state: state(entry, explicit.length + i),
				line: cursor[0], endLine: cursor[0], cursorColumn: cursor[1], truncated: false,
			});
			continue;
		}
		if (!range) { continue; }
		rows.push({
			source: entry.source, kind: input.kind, state: state(entry, explicit.length + i),
			line: range[0], endLine: range[2], truncated: input.treatment === 'truncated',
		});
	}
	return rows;
}

type SourceCoverage = 'unverified' | 'partial' | 'summary' | 'path' | 'omitted' | 'missing';

export interface ReviewedInput {
	/** Display order in the parent request, one-based. Never a lookup key. */
	readonly ordinal: number;
	readonly kind: 'file' | 'selection' | 'pdf' | 'directory' | 'paste' | 'image' | 'excerpt';
	/** Only a version receipt can produce a comparison, including 'unknown'
	 * when that receipt cannot be checked against this checkout. */
	readonly state: StartReviewField | 'unavailable' | SourceCoverage;
	readonly line?: number;
	readonly endLine?: number;
	/** Only the original file version and page selection are compared. */
	readonly pdf?: { readonly range: StudioPdfRange; readonly partial: boolean };
	/** UTF-8 length bound to a submitted file or selection prefix, even if
	 * the source version cannot be compared in the current checkout. */
	readonly prefixBytes?: number;
	/** UTF-8 length of a partial original without a verified version. */
	readonly bytes?: number;
}

/** Counts only. No file name, tool ID, or other source metadata is needed to
 * explain which inputs lack version evidence. */
export interface UnverifiedContextGroup {
	readonly kind: Exclude<InputSource['kind'], 'instruction' | ReviewedInput['kind']>;
	readonly state: SourceCoverage;
	readonly count: number;
}

function classifySource(source: InputSource): { attachment: ReviewedInput['kind'] } | { context: UnverifiedContextGroup['kind'] } | undefined {
	switch (source.kind) {
		case 'instruction': return undefined;
		case 'file': return { attachment: source.pdf ? 'pdf' : 'file' };
		case 'selection': case 'directory': case 'paste': case 'image': case 'excerpt': return { attachment: source.kind };
		default: return { context: source.kind };
	}
}

/** Strongest recorded coverage across successful main requests. A later
 * compaction cannot erase an earlier inclusion. Omission needs affirmative
 * evidence in every such request. Summaries do not establish verbatim use. */
function sourceCoverage(attempts: readonly InputAttempt[], index: number, instruction: number, kind?: ReviewedInput['kind']): SourceCoverage {
	if (!attempts.length) { return 'missing'; }
	let state: SourceCoverage = 'omitted';
	for (const attempt of attempts) {
		const user = attempt.scope?.sources[instruction];
		let treatment = attempt.scope?.sources[index];
		// Explicit attachments belong to the same user message. Do not
		// promote internally contradictory scope data from imported history.
		if (kind && treatment !== 'omitted' && ((user !== 'included' && !(user === 'summary' && treatment === 'summary'))
			|| (kind === 'image' && treatment === 'included' && !attempt.images))) {
			treatment = 'unknown';
		}
		switch (treatment) {
			case 'included': return 'unverified';
			case 'path': state = 'path'; break;
			case 'mixed': case 'truncated': state = 'partial'; break;
			case 'summary':
				if (state === 'omitted' || state === 'missing') { state = 'summary'; }
				break;
			case 'omitted': break;
			default: if (state === 'omitted') { state = 'missing'; }
		}
	}
	return state;
}

/** Project a validated readInputRecord onto display-only data. Request scopes
 * describe message assembly and transport counts, never a version match. */
export function reviewInputCoverage(record: InputRecord | undefined, current: TurnBaseline | undefined, matches: readonly (GitInputMatch | null)[],
	inline?: ReadonlyMap<number, StartReviewField | 'unavailable'>) {
	const items: ReviewedInput[] = [];
	const automatic = { included: 0, partial: 0, omitted: 0, unknown: 0 };
	const groups = new Map<string, UnverifiedContextGroup>();
	if (!record) { return { items, automatic, unverified: [] }; }
	const versions = new Map(reviewGitInputs(record, current, matches).map(input => [input.variable, input]));
	const embedded = new Map(submittedInlineInputs(record).map(input => [input.variable, input]));
	const verifiedContext = new Set(submittedGitContext(record).map(item => item.source));
	const history = historyInputBinding(record);
	if (history) { verifiedContext.add(history.source); }
	const personal = userMemoryBinding(record);
	if (personal) { verifiedContext.add(personal.source); }
	const memory = submittedProjectMemory(record);
	if (memory) { verifiedContext.add(memory.source); }
	const template = projectTemplateBinding(record);
	if (template) { verifiedContext.add(template.source); }
	const rule = personalRuleBinding(record);
	if (rule && rule.source !== null) { verifiedContext.add(rule.source); }
	const session = sessionRuleBinding(record);
	if (session && session.source !== null) { verifiedContext.add(session.source); }
	const primary = rootRuleBinding(record);
	if (primary && primary.source !== null) { verifiedContext.add(primary.source); }
	for (const { source } of projectSkillsBinding(record)?.entries ?? []) { verifiedContext.add(source); }
	for (const { source } of localRuleBinding(record)?.entries ?? []) { verifiedContext.add(source); }
	if (slashInputBinding(record)) { verifiedContext.add(record.sources.findIndex(source => source.kind === 'commands')); }
	const instruction = record.sources.findIndex(source => source.kind === 'instruction' && source.treatment === 'included');
	const attempts = record.limited || record.cancelled || instruction < 0
		? [] : record.attempts.filter(successfulMain);
	const variables = new Map<number, number>();
	for (const { variable } of record.sources) {
		if (variable !== undefined) { variables.set(variable, (variables.get(variable) ?? 0) + 1); }
	}
	let fallback = 0;
	for (const [index, source] of record.sources.entries()) {
		if (verifiedContext.has(index)) { continue; }
		const category = classifySource(source);
		if (!category) { continue; }
		if (hasKey(category, { context: true })) {
			const coverage = sourceCoverage(attempts, index, instruction);
			const key = category.context + ':' + coverage;
			groups.set(key, { kind: category.context, state: coverage, count: (groups.get(key)?.count ?? 0) + 1 });
			switch (coverage) {
				case 'unverified': automatic.included++; break;
				case 'partial': case 'path': case 'summary': automatic.partial++; break;
				case 'omitted': automatic.omitted++; break;
				case 'missing': automatic.unknown++; break;
			}
			continue;
		}
		const kind = category.attachment;
		const coverage = sourceCoverage(attempts, index, instruction, kind);
		const { variable } = source;
		// Older/imported records can omit or repeat ordinals. Keep their rows
		// distinct without borrowing a receipt or displacing a valid ordinal.
		if (variable === undefined || variables.get(variable) !== 1 || !Number.isSafeInteger(variable + 1)) {
			while (variables.has(fallback)) { fallback++; }
			items.push({ ordinal: ++fallback, kind, state: 'missing' });
			continue;
		}
		const version = versions.get(variable);
		const content = embedded.get(variable);
		const state = version?.state ?? (content ? inline?.get(variable) ?? 'unknown' : coverage);
		const bytes = source.bytes;
		items.push({
			ordinal: variable + 1, kind, state,
			...(version && kind === 'selection' && { line: source.line, endLine: source.endLine }),
			...(version && source.pdf && { pdf: { range: source.pdf.range, partial: source.treatment === 'truncated' } }),
			...(version?.prefixBytes !== undefined && { prefixBytes: version.prefixBytes }),
			...(content && (content.partial ? { prefixBytes: content.bytes } : { bytes: content.bytes })),
			...(state === 'partial' && bytes && attempts.some(attempt => attempt.scope?.sources[index] === 'truncated'
				&& bytes <= attempt.textBytes) && { bytes }),
		});
	}
	// Deferred session references may be recorded after later attachments.
	items.sort((a, b) => a.ordinal - b.ordinal);
	return { items, automatic, unverified: Array.from(groups.values()) };
}

/** These comparisons concern recorded Git evidence only. No checkout, source
 * content, paths, or authorization can be recovered from this report. */
export interface StartReview {
	readonly recordedIssue?: StartReviewIssue;
	readonly currentIssue?: StartReviewIssue;
	readonly repository: StartReviewField;
	readonly commit: StartReviewField;
	readonly index: StartReviewField;
	/** Saved tracked changes relative to the same HEAD. */
	readonly saved: StartReviewField;
	/** All tracked file identities in the original repository, independent of saved content. */
	readonly identity: StartReviewField;
	/** Individual version matches cannot attest to the whole model request. */
	readonly inputs: 'missing' | 'incomplete' | 'unbound';
	readonly recoverable: false;
	readonly canCreate: false;
}

function issue(baseline: TurnBaseline | undefined): StartReviewIssue | undefined {
	if (baseline === undefined) { return 'missing'; }
	if (!isTurnBaseline(baseline)) { return 'invalid'; }
	return baseline.ok ? undefined : baseline.reason;
}

function inputEvidence(record: InputRecord | undefined): StartReview['inputs'] {
	if (!record) { return 'missing'; }
	if (record.limited || record.cancelled || !record.sources.some(source => source.kind === 'instruction')
		|| record.sources.some(source => source.treatment !== 'included') || !record.attempts.length) {
		return 'incomplete';
	}
	for (const attempt of record.attempts) {
		const scope = attempt.scope;
		if (!successfulMain(attempt)
			|| !scope || scope.sources.length !== record.sources.length || scope.sources.some(value => value !== 'included')
			|| scope.history.summary || scope.history.omitted || scope.toolResults.summary || scope.toolResults.omitted) {
			return 'incomplete';
		}
	}
	return 'unbound';
}

function compare(original: string, current: string, consistent = true): StartReviewField {
	if (original !== current) { return 'different'; }
	// Inconsistent counts invalidate an apparent digest match.
	return consistent ? 'same' : 'unknown';
}

/** Pass the original session/request-bound result of readInputRecord and a
 * fresh, independently authorized observation. This function performs no I/O. */
export function reviewStart(record: InputRecord | undefined, current: TurnBaseline | undefined): StartReview {
	const original = record?.baseline;
	const recordedIssue = issue(original);
	const currentIssue = issue(current);
	const report: StartReview = {
		...(recordedIssue && { recordedIssue }),
		...(currentIssue && { currentIssue }),
		repository: 'unknown', commit: 'unknown', index: 'unknown', saved: 'unknown', identity: 'unknown',
		inputs: inputEvidence(record), recoverable: false, canCreate: false,
	};
	if (!recordedIssue && currentIssue === 'repositoryMismatch') { return { ...report, repository: 'different' }; }
	if (recordedIssue || currentIssue || !original?.ok || !current?.ok) { return report; }
	if (original.repository !== current.repository) { return { ...report, repository: 'different' }; }

	const commit = compare(original.commit, current.commit);
	// The raw index digest is independent of HEAD. Staged counts and the
	// saved delta are relative to HEAD, so a moved HEAD changes their basis.
	const index = compare(original.index, current.index,
		original.tracked === current.tracked && (commit !== 'same' || original.staged === current.staged));
	const saved = commit === 'same' ? compare(original.fingerprint, current.fingerprint, original.changed === current.changed) : 'unknown';
	const identity = original.sourceIdentity && current.sourceIdentity ? compare(original.sourceIdentity, current.sourceIdentity) : 'unknown';
	return { ...report, repository: 'same', commit, index, saved, identity };
}
