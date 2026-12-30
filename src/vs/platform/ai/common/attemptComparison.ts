/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isValidBasename } from '../../../base/common/extpath.js';
import { isGitInputRange } from './gitInput.js';
import { isSensitiveFile } from './sensitiveFiles.js';
import type { TurnBaseline } from './turnBaseline.js';
import { isVerifiableStart } from './turnContents.js';

export type AttemptSide = 'A' | 'B';
type Baseline = Extract<TurnBaseline, { ok: true }>;

export interface AttemptRange {
	readonly path: string;
	readonly startLine: number;
	readonly startColumn: number;
	readonly endLine: number;
	readonly endColumn: number;
}

/** Host-computed SHA-256 values. Normalize isolated roots to the common
 * source before hashing. The fixed part includes the question, history,
 * instructions, tools and every other delivered input in order. */
export interface AttemptInputs {
	readonly model: string;
	/** Set only for a host-approved model change with the identical selected input. */
	readonly modelPair?: string;
	readonly parameters: string;
	readonly permissions: string;
	readonly fixed: string;
	/** The delivered digest includes the normalized path, range and actual selected bytes. */
	readonly selections: readonly (AttemptRange & { readonly delivered: string })[];
	/** Requires confirmed delivery and no influential omitted or unsaved model inputs.
	 * Does not attest to files used by the test process. */
	readonly complete: boolean;
}

/** One final entry per changed, workspace-relative path. null means absent.
 * before and after are the content/mode fingerprints, never the file text. */
export interface AttemptFile {
	readonly path: string;
	readonly before: string | null;
	readonly after: string | null;
	readonly testDefinition: boolean;
}

export type AttemptNotRunReason = 'sandbox' | 'denied' | 'cancelled' | 'unavailable' | 'other';
/** Only actual test-runner outcomes belong here. Case IDs are opaque local
 * keys that remain stable across runs. A run ID links to separately gated
 * raw output. No command, test name, provider credential or output is copied. */
export type AttemptCheck =
	| { readonly status: 'notRun'; readonly reason: AttemptNotRunReason }
	| {
		readonly status: 'completed';
		readonly runId: string;
		readonly repository: string;
		/** The original run uses the initial tracked fingerprint. The rerun uses the checked patch revision. */
		readonly revision: string;
		readonly command: string;
		readonly environment: string;
		readonly definitions: string;
		readonly exitCode: number;
		readonly complete: boolean;
		readonly passed: readonly string[];
		readonly failed: readonly string[];
	};

export interface AttemptEvidence {
	readonly status: 'completed' | 'incomplete' | 'cancelled';
	/** The original checkout, then the actual starting state of the independent directory. */
	readonly source: TurnBaseline;
	readonly start: TurnBaseline;
	readonly inputs: AttemptInputs;
	readonly files: readonly AttemptFile[];
	/** Digest of the complete checked file set and versions, including deletions. */
	readonly patchRevision: string;
	readonly currentRevision: string;
	readonly target: 'current' | 'changed' | 'dirty' | 'revoked' | 'unknown';
	readonly original: AttemptCheck;
	readonly verification: AttemptCheck;
}

export type AttemptBlockReason = 'baselineUnavailable' | 'differentStart' | 'sharedDirectory' | 'unfinished' | 'targetUnavailable'
	| 'unverifiedInputs' | 'differentModel' | 'differentParameters' | 'differentPermissions' | 'differentInputs' | 'selectionCount'
	| 'invalidPath' | 'invalidPatch' | 'notRun' | 'incompleteCheck' | 'differentCommand' | 'differentEnvironment'
	| 'testsChanged' | 'differentFailures' | 'wrongRun' | 'editedAfterCheck' | 'inconsistentResults';

type FileAction = 'added' | 'modified' | 'deleted';
export interface AttemptPathComparison {
	readonly path: string;
	readonly A?: FileAction;
	readonly B?: FileAction;
	readonly sameResult: boolean;
}

type CheckSummary = { status: 'notRun'; reason: AttemptNotRunReason } | { status: 'completed'; runId?: string; exitCode?: number };
export interface AttemptVerification {
	readonly original: CheckSummary;
	readonly verification: CheckSummary;
	readonly originalFailures: readonly string[];
	readonly fixed: readonly string[];
	readonly remaining: readonly string[];
	readonly newFailures: readonly string[];
	readonly unverified: readonly string[];
}

export interface AttemptComparison {
	readonly inputs: readonly { index: number; A?: AttemptRange; B?: AttemptRange }[];
	readonly files: readonly AttemptPathComparison[];
	readonly checks: Readonly<Record<AttemptSide, AttemptVerification>>;
	readonly blocks: readonly { side: AttemptSide | 'both'; reason: AttemptBlockReason }[];
	readonly comparable: boolean;
	/** Eligibility for a user-selected preview only. Never authorizes applying a patch. */
	readonly preview: Readonly<Record<AttemptSide, boolean>>;
	readonly winner?: AttemptSide;
	/** The historical patch remains comparable, but writing it requires a separate current-content review. */
	readonly requiresReview?: 'dirty' | 'changed';
}

const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const localKey = (value: string) => typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(value);
const same = (first: string, second: string) => digest(first) && first === second;
// A tracked-only observation remains useful for history. Existing input and
// environment receipts cannot prove excluded files were irrelevant to checks.
// An ignored directory counts as one entry regardless of what is inside.
export const isAttemptBaseline = isVerifiableStart;
// Separate directories have different local identities. Compare their portable evidence only.
export const sameSnapshot = (a: Baseline, b: Baseline) => a.commit === b.commit && a.index === b.index && a.fingerprint === b.fingerprint
	&& a.tracked === b.tracked && a.staged === b.staged && a.changed === b.changed;

const pathKey = (path: string) => path.normalize('NFC').toLowerCase();
function relative(path: string): boolean {
	return typeof path === 'string' && path.length <= 4096 && !isSensitiveFile(path) && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(path)
		&& path.split('/').every(part => isValidBasename(part, true) && part.toLowerCase() !== '.ai-studio');
}

/** A file and its descendants cannot coexist in a single tree. Check the
 * before and after trees separately to permit a file-to-directory change. */
function hasFileAncestor(files: ReadonlySet<string>): boolean {
	for (const path of files) {
		for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
			if (files.has(path.slice(0, i))) { return true; }
		}
	}
	return false;
}

type Selection = AttemptInputs['selections'][number];
function range(item?: Selection): AttemptRange | undefined {
	if (!item || !relative(item.path)) { return undefined; }
	const { path, startLine, startColumn, endLine, endColumn } = item;
	if (!isGitInputRange([startLine, startColumn, endLine, endColumn])) { return undefined; }
	return { path, startLine, startColumn, endLine, endColumn };
}

function sameRange(a: AttemptRange, b: AttemptRange): boolean {
	return a.path === b.path && a.startLine === b.startLine && a.startColumn === b.startColumn && a.endLine === b.endLine && a.endColumn === b.endColumn;
}

function action(file?: AttemptFile): FileAction | undefined {
	return !file ? undefined : file.before === null ? 'added' : file.after === null ? 'deleted' : 'modified';
}

type Completed = Extract<AttemptCheck, { status: 'completed' }>;
const cases = (run: Completed) => [...run.passed, ...run.failed];
function equivalent(first: readonly string[], second: readonly string[]): boolean {
	const keys = new Set(first);
	return keys.size === second.length && second.every(key => keys.has(key));
}

function complete(run: Completed): boolean {
	const ids = cases(run);
	return run.complete === true && localKey(run.runId) && ids.length > 0 && ids.every(localKey) && new Set(ids).size === ids.length
		&& Number.isSafeInteger(run.exitCode) && run.exitCode >= 0 && (run.exitCode === 0) === (run.failed.length === 0)
		&& [run.repository, run.revision, run.command, run.environment, run.definitions].every(digest);
}

function summary(check: AttemptCheck): CheckSummary {
	if (check.status === 'notRun') { return { status: 'notRun', reason: check.reason }; }
	return { status: 'completed', runId: localKey(check.runId) ? check.runId : undefined,
		exitCode: Number.isSafeInteger(check.exitCode) ? check.exitCode : undefined };
}

function verification(attempt: AttemptEvidence, block: (reason: AttemptBlockReason) => void): AttemptVerification {
	const { original, verification: rerun, start, source } = attempt;
	const failures = new Set(original.status === 'completed' ? original.failed.filter(localKey) : []);
	const failed = new Set(rerun.status === 'completed' ? rerun.failed.filter(localKey) : []);
	const passed = new Set(rerun.status === 'completed' ? rerun.passed.filter(localKey) : []);
	let valid = true;
	const invalidate = (reason: AttemptBlockReason) => { valid = false; block(reason); };
	if (attempt.files.some(file => file.testDefinition)) { invalidate('testsChanged'); }
	if (original.status !== 'completed' || rerun.status !== 'completed') {
		invalidate('notRun');
	} else {
		if (!complete(original) || !complete(rerun) || !failures.size) { invalidate('incompleteCheck'); }
		if (!isAttemptBaseline(start) || !isAttemptBaseline(source) || original.revision !== start.fingerprint || original.runId === rerun.runId || same(original.revision, rerun.revision)
			|| original.repository !== start.repository && original.repository !== source.repository || rerun.repository !== start.repository) { invalidate('wrongRun'); }
		if (!same(rerun.revision, attempt.patchRevision) || !same(rerun.revision, attempt.currentRevision)) { invalidate('editedAfterCheck'); }
		if (!same(original.command, rerun.command)) { invalidate('differentCommand'); }
		if (!same(original.environment, rerun.environment)) { invalidate('differentEnvironment'); }
		if (!same(original.definitions, rerun.definitions) || !equivalent(cases(original), cases(rerun))) { invalidate('testsChanged'); }
	}
	const originalFailures = [...failures];
	return {
		original: summary(original), verification: summary(rerun), originalFailures,
		fixed: valid ? originalFailures.filter(id => passed.has(id)) : [],
		remaining: originalFailures.filter(id => failed.has(id)),
		newFailures: [...failed].filter(id => !failures.has(id)),
		unverified: valid ? [] : originalFailures.filter(id => !failed.has(id)),
	};
}

/** Use the same input rules before either run and when checking its evidence.
 * A completed pair must also agree with the paths reported by both patches. */
function inputDifferences(a: AttemptInputs, b: AttemptInputs,
	block: (reason: AttemptBlockReason, side?: AttemptSide) => void,
	aliases = new Map<string, string>(), originals = new Set<string>()): AttemptComparison['inputs'] {
	if (a.complete !== true) { block('unverifiedInputs', 'A'); }
	if (b.complete !== true) { block('unverifiedInputs', 'B'); }
	if (!Array.isArray(a.selections) || !Array.isArray(b.selections)) { block('unverifiedInputs'); return []; }
	const paired = a.modelPair !== undefined || b.modelPair !== undefined;
	if (paired) {
		if (!a.modelPair || !b.modelPair || !same(a.modelPair, b.modelPair)
			|| !digest(a.model) || !digest(b.model) || a.model === b.model) { block('differentModel'); }
		if (a.selections.length !== 1 || b.selections.length !== 1) { block('selectionCount'); }
	} else if (!same(a.model, b.model)) { block('differentModel'); }
	if (!same(a.parameters, b.parameters)) { block('differentParameters'); }
	if (!same(a.permissions, b.permissions)) { block('differentPermissions'); }
	if (!same(a.fixed, b.fixed)) { block('differentInputs'); }
	// The same source range has exactly one delivered fingerprint, including
	// when it occurs at a different position in the two requests.
	const deliveries = new Map<string, string>();
	const ranges = new Map<string, string>();
	function selection(item: Selection | undefined, side: AttemptSide): AttemptRange | undefined {
		const result = range(item);
		if (!item || !result) { return undefined; }
		const key = pathKey(result.path);
		if (aliases.has(key) && aliases.get(key) !== result.path) { block('invalidPath', side); return undefined; }
		aliases.set(key, result.path);
		originals.add(key);
		const location = JSON.stringify(result);
		if (deliveries.has(location) && deliveries.get(location) !== item.delivered
			|| ranges.has(item.delivered) && ranges.get(item.delivered) !== location) { block('unverifiedInputs'); }
		deliveries.set(location, item.delivered);
		ranges.set(item.delivered, location);
		return result;
	}
	const inputs: Array<AttemptComparison['inputs'][number]> = [];
	for (let i = 0; i < Math.max(a.selections.length, b.selections.length); i++) {
		const first = a.selections[i], second = b.selections[i];
		const A = selection(first, 'A'), B = selection(second, 'B');
		const changedRange = !A || !B || !sameRange(A, B);
		const changedDelivery = first?.delivered !== second?.delivered;
		if (!A || !B || !digest(first.delivered) || !digest(second.delivered) || changedRange !== changedDelivery) { block('unverifiedInputs'); }
		if (paired && (changedRange || changedDelivery)) { block('differentInputs'); }
		if (paired || changedRange || changedDelivery) { inputs.push({ index: i, A, B }); }
	}
	if (inputs.length !== 1) { block('selectionCount'); }
	if (hasFileAncestor(originals)) { block('invalidPatch'); }
	return inputs;
}

export function isAttemptInputPair(a: AttemptInputs, b: AttemptInputs): boolean {
	let valid = true;
	inputDifferences(a, b, () => { valid = false; });
	return valid;
}

/** Read-only view over two trusted host observations. The UI must revalidate
 * selection, URI, disk and editor versions, and permissions at apply time. */
export function compareAttempts(a: AttemptEvidence, b: AttemptEvidence): AttemptComparison {
	const blocks: Array<AttemptComparison['blocks'][number]> = [];
	const block = (reason: AttemptBlockReason, side: AttemptSide | 'both' = 'both') => {
		if (!blocks.some(item => item.reason === reason && item.side === side)) { blocks.push({ side, reason }); }
	};
	const paths = { A: new Map<string, AttemptFile>(), B: new Map<string, AttemptFile>() };
	const aliases = new Map<string, string>();
	const originals = new Set<string>();
	for (const [side, attempt] of [['A', a], ['B', b]] as const) {
		if (attempt.status !== 'completed') { block('unfinished', side); }
		if (attempt.target !== 'current') { block('targetUnavailable', side); }
		if (!isAttemptBaseline(attempt.source) || !isAttemptBaseline(attempt.start)) { block('baselineUnavailable', side); }
		else {
			if (!sameSnapshot(attempt.source, attempt.start)) { block('differentStart', side); }
			if (attempt.source.repository === attempt.start.repository) { block('sharedDirectory', side); }
		}
		if (!attempt.files.length) { block('invalidPatch', side); }
		for (const file of attempt.files) {
			if (!relative(file.path)) { block('invalidPath', side); continue; }
			const key = pathKey(file.path);
			if (paths[side].has(file.path) || aliases.has(key) && aliases.get(key) !== file.path) { block('invalidPath', side); continue; }
			if (file.before === file.after || file.before !== null && !digest(file.before) || file.after !== null && !digest(file.after)
				|| typeof file.testDefinition !== 'boolean') { block('invalidPatch', side); continue; }
			aliases.set(key, file.path);
			if (file.before !== null) { originals.add(key); }
			paths[side].set(file.path, file);
		}
	}
	if (isAttemptBaseline(a.source) && isAttemptBaseline(b.source) && (a.source.repository !== b.source.repository
		|| a.source.sourceIdentity !== b.source.sourceIdentity || !sameSnapshot(a.source, b.source))) { block('differentStart'); }
	if (isAttemptBaseline(a.start) && isAttemptBaseline(b.start) && a.start.repository === b.start.repository) { block('sharedDirectory'); }
	const files = [...aliases.values()].sort().map(path => {
		const first = paths.A.get(path), second = paths.B.get(path);
		if (first && second && first.before !== second.before) { block('differentStart'); }
		return { path, A: action(first), B: action(second), sameResult: !!first && !!second && first.after === second.after };
	});
	if (same(a.patchRevision, b.patchRevision) && files.some(file => !file.sameResult)) { block('invalidPatch'); }
	const inputs = inputDifferences(a.inputs, b.inputs, block, aliases, originals);
	for (const side of ['A', 'B'] as const) {
		const result = new Set(originals);
		for (const file of paths[side].values()) {
			const key = pathKey(file.path);
			if (file.before === null && originals.has(key)) { block('invalidPatch', side); }
			if (file.after === null) { result.delete(key); }
			else { result.add(key); }
		}
		if (hasFileAncestor(result)) { block('invalidPatch', side); }
	}
	if (a.original.status === 'completed' && b.original.status === 'completed') {
		if (a.original.runId === b.original.runId && (a.original.repository !== b.original.repository || a.original.exitCode !== b.original.exitCode)) { block('wrongRun'); }
		if (!same(a.original.command, b.original.command)) { block('differentCommand'); }
		if (!same(a.original.environment, b.original.environment)) { block('differentEnvironment'); }
		if (!same(a.original.definitions, b.original.definitions) || !equivalent(cases(a.original), cases(b.original))) { block('testsChanged'); }
		if (!equivalent(a.original.failed, b.original.failed)) { block('differentFailures'); }
	}
	if (a.verification.status === 'completed' && b.verification.status === 'completed') {
		if (a.verification.runId === b.verification.runId || a.original.status === 'completed' && a.original.runId === b.verification.runId
			|| b.original.status === 'completed' && b.original.runId === a.verification.runId) { block('wrongRun'); }
		if (files.length && files.every(file => file.sameResult) && !equivalent(a.verification.failed, b.verification.failed)) {
			block('inconsistentResults');
		}
	}
	const checks = { A: verification(a, reason => block(reason, 'A')), B: verification(b, reason => block(reason, 'B')) };
	const comparable = !blocks.length;
	const passed = (check: AttemptCheck) => comparable && check.status === 'completed' && check.exitCode === 0;
	const preview = { A: passed(a.verification), B: passed(b.verification) };
	return { inputs, files, checks, blocks, comparable, preview, winner: preview.A === preview.B ? undefined : preview.A ? 'A' : 'B' };
}
