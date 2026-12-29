/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import { CancellationTokenSource, type CancellationToken } from '../../../base/common/cancellation.js';
import { hash } from '../../../base/common/hash.js';
import { toDisposable, type IDisposable } from '../../../base/common/lifecycle.js';
import { isEqualOrParent } from '../../../base/common/resources.js';
import type { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import type { AIMessage, AIRequestOptions, AIRequestTraceEvent, AITool } from './aiTypes.js';
import { agentInputLimit, ContextOrigins, type ContextCompactionStats, type ContextCoverage, estimateAgentInputTokens } from './contextCompaction.js';
import { isTurnBaseline, type TurnBaseline } from './turnBaseline.js';
import { isGitContextReceipt, isGitInputReceipt, maxGitInputs, type GitContextReceipt, type GitContextVersion, type GitInputReceipt, type GitInputVersion } from './gitInput.js';
import type { ConversationTurn } from './conversationMemory.js';
import { type BuiltInInput, type prepareBuiltIns, submittedBuiltIns } from './builtInInput.js';
import { type HistoryInputReceipt, prepareHistoryInput, validHistoryInput } from './historyInput.js';
import { emptyLocalRuleScope, LocalRuleCapture, type LocalRuleProof, type LocalRuleReceipt, validLocalRules } from './localRuleInput.js';
import { type ModelInputReceipt, prepareModelInput, validModelInput } from './modelInput.js';
import { captureToolPolicy, type ToolPolicyReceipt, validToolPolicy } from './toolPolicyInput.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import type { ModelPlan } from './modelPlan.js';
import { observeSubmittedInstruction, observeSubmittedMember, observeSubmittedModel, observeSubmittedTaskInput } from './modelRequestTrace.js';
import type { ModelTeam, TeamParticipant } from './modelTeam.js';
import { type MemberConnectionCheck, prepareMemberConnection } from './teamModelInput.js';
import { type MemberToolCapture, type MemberToolReceipt, prepareMemberTools, validMemberTools } from './teamToolInput.js';
import { emptyGlobalScope, emptyGlobalVersion, type EmptyGlobalRule, personalRuleLimit, type PersonalRuleReceipt, preparePersonalRule, validGlobalRuleSource, validPersonalRule } from './personalRuleInput.js';
import { prepareSessionRule, sessionRuleBlock, type SessionRuleReceipt, validSessionRule } from './sessionRuleInput.js';
import { additionalRootVersions, prepareRootRule, type RootFileStates, type RootRuleReceipt, validRootRule } from './rootRuleInput.js';
import { type DirectoryRuleCapture, type DirectoryRuleProof, prepareDirectoryRules } from './directoryRuleInput.js';
import { ProjectSkillCapture, type ProjectSkillsReceipt, validProjectSkills } from './projectSkillInput.js';
import { projectMemoryVersion, type ProjectMemoryReceipt, validProjectMemory } from './projectMemoryInput.js';
import type { ProjectMemorySnapshot } from './projectMemoryStore.js';
import { type SlashInput, validSlashInput } from './slashInput.js';
import { prepareProjectSettings, type ProjectSettingsReceipt, validProjectSettings } from './projectSettingsInput.js';
import { projectTemplateVersion, type ProjectTemplateReceipt, validProjectTemplate } from './projectTemplateInput.js';
import { prepareUserMemory, type UserMemoryReceipt, userMemoryReviewLimits, validUserMemory } from './userMemoryInput.js';
import { type InlineInputReceipt, type PreparedInlineInputs, validInlineInputs, withinAttachmentBudget } from './inlineInput.js';
import { type GlobalRuleName, type RuleScope, ruleScopes } from './ruleFiles.js';
import { isSensitiveFile } from './sensitiveFiles.js';
import { type SessionReadReceipt, validReadReceipt } from './sessionReading.js';
import { isSessionInputVersion, type SessionInputVersion } from './sessionInputVersion.js';
import { submittedQuestion } from './startReview.js';
import { withSystemPrompt } from './systemPrompt.js';
import { isStudioLLMKey } from './llmProvider.js';
import { isToolProviderReceipt, type ToolProviderReceipt } from './toolProvider.js';
import { isSkillReceipt, type SkillReceipt } from './agentSkills.js';
import { copyStudioPdfReceipt, isStudioPdfReceipt, maxStudioPdfText, type StudioPdfReceipt } from './studioPdf.js';

export const sourceKinds = ['instruction', 'supplement', 'file', 'selection', 'directory', 'paste', 'image', 'excerpt', 'rules', 'editor', 'memory', 'projectMemory', 'skill', 'extensionTool', 'commands', 'history', 'retrieval'] as const;
export type InputSourceKind = typeof sourceKinds[number];
export type InputTreatment = 'included' | 'path' | 'truncated' | 'omitted' | 'summary';
export type InputSourceTreatment = InputTreatment | 'mixed' | 'unknown';

export interface InputCoverage {
	original: number;
	/** Originals replaced by a summary. No claim that every fact was retained. */
	summary: number;
	omitted: number;
}

export interface InputScope {
	/** Aligned with the assembled sources by ordinal within this record. */
	sources: InputSourceTreatment[];
	history: InputCoverage;
	/** Includes tool results quoted as data in a summarization prompt. */
	toolResults: InputCoverage;
}

export interface InputBudget {
	/** Estimate used for context planning, not usage returned by a provider. */
	estimatedInputTokens: number;
	inputLimitTokens: number;
	contextTokens: number;
	windowSource?: AIRequestOptions['contextWindowSource'];
	outputTokens: number;
}

export interface InputSource {
	kind: InputSourceKind;
	treatment: InputTreatment;
	/** Global rules have no openable file or home path in a record. */
	globalRule?: true;
	sessionRule?: true;
	/** Ordinal in the parent request. No copy of the attachment, name or absolute path. */
	variable?: number;
	/** Index in the native chat usedContext documents, for editor, rule and index sources. */
	document?: number;
	snippet?: number;
	identity?: number;
	root?: number;
	/** Digest only. The settings host verifies it against the current workspace. */
	projectId?: string;
	storeId?: string;
	skill?: SkillReceipt;
	provider?: ToolProviderReceipt;
	/** Pages and extraction outcomes only. Page text belongs to this request. */
	pdf?: StudioPdfReceipt;
	/** Opaque version of an explicit file and the exact selected PDF text. */
	pdfVersion?: string;
	/** Correlate a file with a new selection on the same workspace resource. */
	resource?: number;
	line?: number;
	endLine?: number;
	version?: number;
	model?: number;
	disk?: number;
	count?: number;
	bytes?: number;
}

export interface InputAttempt {
	sequence: number;
	/** One-based launch order within this turn. Absent for the main agent. */
	delegate?: number;
	/** Local positions only. No task names, prompts, model IDs or connection details. */
	memberTask?: number;
	memberChild?: number;
	/** Exact local submission check, never a claim of model compliance. */
	sharedRules?: 'included' | 'unverified';
	/** System rules and user-supplied task rules travel in different messages. */
	memberRules?: { scope: RuleScope; state: 'included' | 'unverified' };
	/** One-based pause revisions newly appended to this actor's chat request. */
	pauseUpdate?: { first: number; last: number; state: 'included' | 'unverified' };
	/** Scoped local version, only after an exact team transport match. */
	memberConnection?: string;
	/** Opaque versions of a submitted team tool list and the relevant local rules. */
	memberTools?: MemberToolReceipt;
	purpose: 'chat' | 'summary';
	sessionReading?: true;
	provider: AIRequestTraceEvent['provider'];
	extensionKey?: string;
	stage: AIRequestTraceEvent['stage'];
	status?: number;
	cancelled?: boolean;
	messages: number;
	textBytes: number;
	images: number;
	toolResults: number;
	tools: number;
	compaction?: ContextCompactionStats;
	budget?: InputBudget;
	scope?: InputScope;
}

export interface InputRecord {
	v: 1;
	session: number;
	request: number;
	sources: InputSource[];
	attempts: InputAttempt[];
	limited: boolean;
	cancelled?: boolean;
	/** Counts from this request's file review records at the time the executor settled. */
	stopped?: { diskFiles: number; editorFiles: number; deletedFiles?: number };
	readOnlyEligible?: boolean;
	/** Previous request hash, valid only inside this session. */
	retryOf?: number;
	/** Evidence only. Must never be used as authorization or a recoverable checkout. */
	baseline?: TurnBaseline;
	/** A raw question, or an original slash invocation paired with its submitted expansion. */
	question?: { v: 1; attempt: number; version: string } | { v: 2; attempt: number; version: string; slash: SlashInput };
	/** A complete ordered prefix of earlier visible turns in this session. */
	historyInput?: HistoryInputReceipt;
	/** Submitted paste prefixes and image bytes. No clipboard or file access. */
	inlineInputs?: InlineInputReceipt;
	/** Only for explicit tracked attachments verified against the submitted user message. */
	gitInputs?: GitInputReceipt;
	/** Tracked ranges in the actual system prompt. Never contains its text. */
	gitContext?: GitContextReceipt;
	/** A whole-entry prefix in the same system message as the original question. */
	projectMemory?: ProjectMemoryReceipt;
	/** The configuration source and its exact system block, without either body. */
	projectTemplate?: ProjectTemplateReceipt;
	/** Configuration without a template, or a verified absent file. Never a prompt source. */
	projectSettings?: ProjectSettingsReceipt;
	/** Scoped to the first main request and the bytes actually dispatched. */
	modelInput?: ModelInputReceipt;
	toolPolicy?: ToolPolicyReceipt;
	/** Ordered .ai-studio/rules inputs. Internal paths never enter the Git scan. */
	localRules?: LocalRuleReceipt;
	/** Only the home rule actually submitted. No document or link to the home directory. */
	personalRule?: PersonalRuleReceipt;
	sessionRule?: SessionRuleReceipt;
	rootRule?: RootRuleReceipt;
	/** Files selected explicitly in this project and sent with the original question. */
	projectSkills?: ProjectSkillsReceipt;
	/** Only the ordered user memory summaries in the submitted system message. */
	userMemory?: UserMemoryReceipt;
	sessionRead?: SessionReadReceipt;
	/** Source content covered by sessionRead, bound to the same submission as question. */
	sessionVersion?: SessionInputVersion;
	/** No repository text, provider settings, root paths or external tool IDs. */
	project?: {
		root: number;
		version: 0 | 1;
		model: number;
		source: 'project' | 'user' | 'fallback';
		disabled: number;
	};
}

const maxSources = 256;
const maxAttempts = 128;

// Monaco model ids are process-local and can be reused after a restart.
const windowId = generateUuid();
export function inputModelIdentity(id: string): number {
	return hash([windowId, id]);
}

interface InputRange {
	startLineNumber: number;
	startColumn: number;
	endLineNumber: number;
	endColumn: number;
}

export function inputDocumentIdentity(uri: URI, range: InputRange): number {
	return hash([uri.toString(), range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn]);
}

export function snippetFingerprint(uri: URI, text: string): number {
	return hash([uri.toString(), text.replace(/\r\n?/g, '\n')]);
}

export interface InputDocument {
	uri: URI;
	version: number;
	ranges: InputRange[];
}

/** Temporary inputs for one local verification. Never part of InputRecord. */
export interface GitContextInput {
	readonly source: number;
	readonly uri: URI;
	readonly range: InputRange;
	/** Exact selection or, for an empty selection, the submitted editor header. */
	readonly text: string;
	readonly cursor?: { readonly question: string; readonly model: number; readonly version: number };
}

type VerifyContext = (inputs: readonly GitContextInput[], slots: number, token: CancellationToken) => Promise<readonly GitContextVersion[]>;

interface RequestInput {
	revision?: number;
	sessionReading?: boolean;
	/** An ephemeral comparison value supplied only by the team dispatcher. */
	taskWithRules?: string;
	/** Immutable system text as assembled by the host before compaction. Never stored. */
	memberRules?: { scope: RuleScope; system: string };
	messages: AIMessage[];
	tools: readonly AITool[];
	options: Pick<AIRequestOptions, 'maxContextTokens' | 'maxTokens' | 'contextWindowSource'>;
	coverage?: ContextCoverage;
}

function countCoverage(origins: ReadonlyMap<number, number>, coverage: ContextCoverage): InputCoverage {
	const counts = { original: 0, summary: 0, omitted: 0 };
	for (const [id, count] of origins) {
		if (coverage.original.has(id)) { counts.original += count; }
		else if (coverage.summary.has(id)) { counts.summary += count; }
		else { counts.omitted += count; }
	}
	return counts;
}

function historyTreatment(history: InputCoverage, count?: number): InputSourceTreatment {
	if (!count || count !== history.original + history.summary + history.omitted) { return 'unknown'; }
	if (count === history.original) { return 'included'; }
	if (count === history.summary) { return 'summary'; }
	return count === history.omitted ? 'omitted' : 'mixed';
}

/** A resumed task may add material after earlier requests were prepared or
 * sent. Retries can share one scope, so extend from its actual length. */
function extendScope(scope: InputScope | undefined, delegate: number | undefined, sources: readonly InputSource[]): void {
	if (!scope) { return; }
	while (scope.sources.length < sources.length) {
		const added = sources[scope.sources.length];
		if (delegate === undefined && added.kind === 'history' && added.count) { scope.history.omitted += added.count; }
		scope.sources.push(delegate === undefined ? 'omitted' : 'unknown');
	}
}

// Attributions come from assembly and message identities. Cross-check totals
// only to discard those attributions if a provider sent a different payload.
function expectedContent(messages: readonly AIMessage[]) {
	const encoder = new TextEncoder();
	let textBytes = 0, images = 0, toolResults = 0;
	function count(content: AIMessage['content']): void {
		if (typeof content === 'string') { textBytes += encoder.encode(content).byteLength; return; }
		for (const block of content) {
			if (block.type === 'text' && block.text) { textBytes += encoder.encode(block.text).byteLength; }
			if (block.type === 'image' && block.source) { images++; }
			if (block.type === 'tool_result') {
				toolResults++;
				if (block.content) { count(block.content); }
			}
		}
	}
	for (const message of messages) {
		if (message.role === 'tool' && typeof message.content === 'string') { toolResults++; }
		count(message.content);
	}
	return { textBytes, images, toolResults };
}

/** Each chat or delegated task owns its message identities and compaction state. */
class InputAttemptRecorder {
	readonly origins = new ContextOrigins();
	protected readonly sourceMessages = new Map<number, number>();
	protected readonly history = new Map<number, number>();
	private readonly results = new Map<number, number>();
	private readonly pendingSupplements: { revision: number; message: AIMessage; text: string }[] = [];
	private nextCompaction?: ContextCompactionStats;
	private cancelled = false;

	constructor(protected readonly timeline: { data: InputRecord; sequence: number; observe?: (attempt: InputAttempt, revision?: number) => void }, private readonly delegate?: number,
		private readonly memberTask?: number, private readonly memberChild?: number, private readonly memberConnection?: MemberConnectionCheck,
		private readonly captureTools?: MemberToolCapture) { }

	protected publishContext(): void { /* Only the main task publishes native document links. */ }

	supplement(message: AIMessage, revision: number): void {
		if ((this.delegate === undefined || this.memberTask !== undefined) && message.role === 'user' && typeof message.content === 'string') {
			this.pendingSupplements.push({ revision, message, text: message.content });
		}
	}

	trackToolResults(messages: readonly AIMessage[]): void {
		for (const message of messages) {
			if (message.role !== 'tool') { continue; }
			const count = typeof message.content === 'string' ? 1 : message.content.filter(block => block.type === 'tool_result').length;
			this.results.set(this.origins.id(message), count);
		}
	}

	compacted(stats: ContextCompactionStats): void {
		const { compressedMessages, retainedHistoryMessages, retainedToolMessages, retainedCurrentUser, retainedSystemMessages, summaryPasses } = stats;
		this.nextCompaction = { compressedMessages, retainedHistoryMessages, retainedToolMessages, retainedCurrentUser, retainedSystemMessages, summaryPasses };
	}

	cancel(): void {
		this.cancelled = true;
		const { data } = this.timeline;
		if (this.delegate === undefined) { data.cancelled = true; }
		// Preserve received HTTP statuses. Multiple delegates may be awaiting
		// headers at the same time, and one delegate can stop independently.
		for (const attempt of data.attempts) {
			if (attempt.stage === 'submitted' && (this.delegate === undefined || attempt.delegate === this.delegate)) {
				attempt.cancelled = true;
				this.timeline.observe?.(attempt);
			}
		}
	}

	private scope(coverage: ContextCoverage): InputScope {
		const history = countCoverage(this.history, coverage);
		const sources = this.timeline.data.sources.map((source, index): InputSourceTreatment => {
			// The delegated task may quote any part of the parent's inputs.
			// It provides no reliable item-by-item provenance.
			if (this.delegate !== undefined) { return 'unknown'; }
			if (source.treatment === 'omitted') { return 'omitted'; }
			if (source.kind === 'history') { return historyTreatment(history, source.count); }
			const id = this.sourceMessages.get(index);
			if (id === undefined) { return 'unknown'; }
			if (coverage.original.has(id)) { return source.treatment; }
			return coverage.summary.has(id) ? 'summary' : 'omitted';
		});
		return { sources, history, toolResults: countCoverage(this.results, coverage) };
	}

	private prepare(purpose: InputAttempt['purpose'], request: RequestInput) {
		const { options, tools } = request;
		const messages = withSystemPrompt(request.messages);
		const budget: InputBudget = {
			estimatedInputTokens: estimateAgentInputTokens(messages, tools),
			inputLimitTokens: agentInputLimit(options, purpose),
			contextTokens: options.maxContextTokens,
			...(options.contextWindowSource && { windowSource: options.contextWindowSource }),
			outputTokens: options.maxTokens,
		};
		const coverage = purpose === 'chat' ? this.origins.coverage(request.messages) : request.coverage;
		return { budget, scope: coverage && this.scope(coverage), expected: expectedContent(messages), tools: tools.length };
	}

	observe(purpose: InputAttempt['purpose'], request?: RequestInput): (event: AIRequestTraceEvent) => void {
		let prepared: ReturnType<InputAttemptRecorder['prepare']> | undefined;
		try { prepared = request && this.prepare(purpose, request); }
		catch { /* Observation must not prevent a request or log its inputs. */ }
		const attempts = new Map<number, InputAttempt>();
		const compaction = purpose === 'chat' ? this.nextCompaction : undefined;
		if (compaction) { this.nextCompaction = undefined; }
		const member = this.memberTask !== undefined && purpose === 'chat' ? request : undefined;
		const task = member?.taskWithRules;
		const inherited = member?.memberRules;
		let systemMatched: number | undefined;
		const updates = purpose === 'chat' ? this.pendingSupplements.splice(0) : [];
		let matched: number | undefined;
		let supplemented: number | undefined;
		let sentTo: number | undefined;
		let memberTools: MemberToolReceipt | undefined;
		const notify = (event: AIRequestTraceEvent) => {
			const { data } = this.timeline;
			if (data.cancelled || this.cancelled) { return; }
			const previous = attempts.get(event.attempt);
			if (previous) {
				previous.stage = event.stage;
				previous.status = event.status;
				previous.cancelled = event.cancelled;
				this.timeline.observe?.(previous);
				return;
			}
			const attempt: InputAttempt = {
				sequence: ++this.timeline.sequence, purpose, provider: event.provider, stage: event.stage,
				...(event.provider === 'extension' && isStudioLLMKey(event.extensionKey) ? { extensionKey: event.extensionKey } : {}),
				...(request?.sessionReading && { sessionReading: true as const }),
				status: event.status, cancelled: event.cancelled, messages: event.messages.length,
				textBytes: 0, images: 0, toolResults: 0, tools: event.toolCount,
				...(compaction ? { compaction } : {}),
				...(this.delegate === undefined ? {} : { delegate: this.delegate }),
				...(this.memberTask !== undefined && { memberTask: this.memberTask }),
				...(this.memberChild !== undefined && { memberChild: this.memberChild }),
			};
			for (const message of event.messages) {
				attempt.textBytes += message.textBytes;
				attempt.images += message.imageParts;
				attempt.toolResults += message.toolResults;
			}
			if (prepared) {
				const { expected, scope, budget } = prepared;
				extendScope(scope, this.delegate, data.sources);
				if (validBudget(purpose, budget)) { attempt.budget = budget; }
				if (scope && event.stage !== 'beforeSendFailed' && attempt.messages > 0 && attempt.tools === prepared.tools
					&& attempt.textBytes === expected.textBytes && attempt.images === expected.images && attempt.toolResults === expected.toolResults
					&& validScope(attempt, scope, data.sources)) {
					attempt.scope = scope;
				}
			}
			if (event.stage === 'submitted' && event.provider !== 'extension') {
				if (task) { attempt.sharedRules = matched === event.attempt && attempt.scope ? 'included' : 'unverified'; }
				if (inherited) {
					const state = systemMatched === event.attempt && attempt.scope ? 'included' : 'unverified';
					attempt.memberRules = { scope: inherited.scope, state };
				}
			}
			if (updates.length && event.stage === 'submitted') {
				const first = updates[0].revision;
				const last = updates[updates.length - 1].revision;
				const confirmed = supplemented === event.attempt && !!attempt.scope && event.provider !== 'extension'
					&& (this.delegate !== undefined || last === request?.revision);
				attempt.pauseUpdate = {
					first, last, state: confirmed ? 'included' : 'unverified',
				};
				if (this.delegate === undefined && !confirmed && attempt.scope) {
					// An equal-size replacement can pass the general byte count.
					// Downgrade this attempt only. Its retry gets an independent check.
					let revision = 0;
					const sources = attempt.scope.sources.map((treatment, i) => {
						if (data.sources[i].kind === 'supplement' && ++revision >= first && revision <= last && treatment === 'included') { return 'unknown'; }
						return treatment;
					});
					attempt.scope = { ...attempt.scope, sources };
				}
			}
			if (this.memberConnection && sentTo === event.attempt && event.stage === 'submitted' && attempt.scope && attempt.budget) {
				attempt.memberConnection = this.memberConnection.version;
				if (memberTools && validMemberTools(memberTools, attempt.tools)) { attempt.memberTools = memberTools; }
			}
			attempts.set(event.attempt, attempt);
			if (data.attempts.length === maxAttempts) {
				data.limited = true;
				const dropped = data.attempts.shift();
				if (dropped && data.question?.attempt === dropped.sequence) { delete data.question; }
				if (dropped && data.inlineInputs?.attempt === dropped.sequence) { delete data.inlineInputs; }
				if (dropped && data.gitInputs?.attempt === dropped.sequence) { delete data.gitInputs; }
				if (dropped && data.gitContext?.attempt === dropped.sequence) { delete data.gitContext; }
				if (dropped && data.historyInput?.attempt === dropped.sequence) { delete data.historyInput; }
				if (dropped && data.projectMemory?.attempt === dropped.sequence) { delete data.projectMemory; }
				if (dropped && data.projectTemplate?.attempt === dropped.sequence) { delete data.projectTemplate; }
				if (dropped && data.projectSettings?.attempt === dropped.sequence) { delete data.projectSettings; }
				if (dropped && data.modelInput?.attempt === dropped.sequence) { delete data.modelInput; }
				if (dropped && data.toolPolicy?.attempt === dropped.sequence) { delete data.toolPolicy; }
				if (dropped && data.localRules?.attempt === dropped.sequence) { delete data.localRules; }
				if (dropped && data.personalRule?.attempt === dropped.sequence) { delete data.personalRule; }
				if (dropped && data.sessionRule?.attempt === dropped.sequence) { delete data.sessionRule; }
				if (dropped && data.rootRule?.attempt === dropped.sequence) { delete data.rootRule; }
				if (dropped && data.projectSkills?.attempt === dropped.sequence) { delete data.projectSkills; }
				if (dropped && data.userMemory?.attempt === dropped.sequence) { delete data.userMemory; }
			}
			data.attempts.push(attempt);
			this.timeline.observe?.(attempt, this.delegate === undefined && attempt.pauseUpdate?.state === 'included' ? attempt.pauseUpdate.last : undefined);
			if (purpose === 'chat' && event.stage !== 'beforeSendFailed') { this.publishContext(); }
		};
		if (prepared && this.memberConnection && purpose === 'chat') {
			const catalog = request?.tools;
			const capture = catalog && this.captureTools?.(catalog, this.memberChild !== undefined);
			observeSubmittedMember(notify, this.memberConnection, prepared.budget.outputTokens, (attempt, sameTools) => {
				sentTo = attempt;
				memberTools = sameTools ? capture?.() : undefined;
			}, capture ? catalog : undefined);
		}
		if (prepared && (task || inherited || updates.length) && request) {
			const messages = withSystemPrompt(request.messages);
			const first = messages.findIndex(message => message.role !== 'system');
			const systems = messages.slice(0, first).flatMap(message => typeof message.content === 'string' ? [message.content] : []);
			if (systems.length === first) {
				const original = messages[first]?.role === 'user' && messages[first].content === task ? task : undefined;
				const expected = inherited?.system && inherited.system.isWellFormed()
					? withSystemPrompt([{ role: 'system', content: inherited.system }]) : undefined;
				const intact = expected && systems.length === expected.length && expected.every((message, index) => message.content === systems[index]);
				// An equal string from a new summary or an inbox message is not the
				// original supplement. Keep only its revision in the saved attempt.
				const start = messages.length - updates.length;
				const retained = updates.every(({ message, text }, i) => messages[start + i] === message && message.role === 'user' && message.content === text);
				observeSubmittedTaskInput(notify, systems, original, retained ? updates.map(update => update.text) : [], (attempt, rules, supplements) => {
					if (intact) { systemMatched = attempt; }
					if (rules) { matched = attempt; }
					if (supplements) { supplemented = attempt; }
				});
			}
		}
		return notify;
	}
}

function isInputVersion(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function matchesUserText(content: AIMessage['content'], expected: string): boolean {
	if (typeof content === 'string') { return content === expected; }
	const text = content.filter(part => part.type !== 'image');
	return text.length === 1 && text[0].type === 'text' && text[0].text === expected;
}

/** Request-scoped counts, fixed labels and opaque versions. Identity hashes
 * disambiguate local references, never authorize a read. */
export class InputRecorder extends InputAttemptRecorder {
	private readonly teamConnections = new WeakMap<TeamParticipant, MemberConnectionCheck>();
	private teamTools?: MemberToolCapture;
	private expected?: {
		instruction: string;
		questionVersion?: string;
		profile?: string;
		personal?: {
			source: number; offset: number; block: string; system?: string;
			pending: Promise<{ scope: string; version: string } | undefined>;
			proof?: { scope: string; version: string };
		};
		slash?: SlashInput;
		inline?: PreparedInlineInputs;
		history?: NonNullable<ReturnType<typeof prepareHistoryInput>> & { version?: string };
		versions: readonly GitInputVersion[];
		verify?: VerifyContext;
		context?: { system: string; versions: readonly GitContextVersion[] };
		memory?: { source: number; system: string; pending: Promise<string | undefined>; version?: string };
		template?: { source: number; offset: number; block: string; pending: Promise<string | undefined>; system?: string; version?: string };
		rules?: LocalRuleCapture;
		skillCapture?: ProjectSkillCapture;
		skills?: { system: string; message: number; proof: Pick<ProjectSkillsReceipt, 'root' | 'versions'> };
		emptyRules?: { root: number; prefix: string; message: number; pending: Promise<string | undefined> };
		localRules?: { system: string; message: number; proof: LocalRuleProof };
		model?: {
			plan: ModelPlan;
			policy?: ReturnType<typeof captureToolPolicy>;
			settings?: Pick<ToolPolicyReceipt, 'rules' | 'commands'>;
			builtIns?: Awaited<ReturnType<typeof prepareBuiltIns>>;
			pending: ReturnType<typeof prepareModelInput>;
			proof?: Awaited<ReturnType<typeof prepareModelInput>>;
		};
		settings?: {
			root: number; current: () => boolean; system?: string; message?: number;
			pending: Promise<Awaited<ReturnType<typeof prepareProjectSettings>> | undefined>;
			proof?: Awaited<ReturnType<typeof prepareProjectSettings>>;
		};
		rootRule?: {
			message: number; source: number | null; offset?: number; text: string; system?: string;
			pending: ReturnType<typeof prepareRootRule>;
			prefix?: string;
			files?: RootFileStates;
			directory?: DirectoryRuleCapture | null;
			witness?: number;
			proof?: NonNullable<Awaited<ReturnType<typeof prepareRootRule>>> & { additional: readonly string[] | null } & (
				{ v: 3 } | { v: 4; directory: DirectoryRuleProof | null; witness: number | null }
			);
		};
		sessionRule?: {
			source: number | null; prefix: string; message: number; system?: string;
			pending: ReturnType<typeof prepareSessionRule>;
			proof?: Awaited<ReturnType<typeof prepareSessionRule>>;
		};
		personalRule?: {
			source: number | null; message: number; root: number; offset: number; block: string; bytes: number; system?: string;
			pending: ReturnType<typeof preparePersonalRule>;
			proof?: { scope: string; version: string };
		};
	};
	private readonly spans = new Map<number, { offset: number; length: number }>();
	private checking?: CancellationTokenSource;
	private readonly documents: InputDocument[] = [];
	private publishedDocuments = false;
	private nextDelegate = 0;

	constructor(private readonly sessionId: string, requestId: string, private readonly publishDocuments?: (documents: InputDocument[]) => void) {
		super({ data: { v: 1, session: hash(sessionId), request: hash(requestId), sources: [], attempts: [], limited: false }, sequence: 0 });
	}

	get data(): InputRecord { return this.timeline.data; }

	/** Observe transitions, including delegates, without wrapping the transport
	 * callback whose identity binds the submitted instruction to a receipt. */
	trackAttempts(observe: (attempt: Pick<InputAttempt, 'sequence' | 'stage' | 'cancelled'>, revision?: number) => void): IDisposable {
		this.timeline.observe = observe;
		return toDisposable(() => {
			if (this.timeline.observe === observe) { this.timeline.observe = undefined; }
		});
	}

	override cancel(): void {
		super.cancel();
		this.expected = undefined;
		this.spans.clear();
		this.checking?.cancel();
	}

	expectGitInputs(instruction: string, versions: readonly GitInputVersion[], verify?: VerifyContext, question?: { text: string; version: string; slash?: SlashInput; profile?: string },
		inline?: PreparedInlineInputs): void {
		// Attachments and session excerpts are appended after two line feeds.
		// Never search for the question inside a command expansion or an attachment.
		const { text, version } = question ?? {};
		const questionVersion = typeof text === 'string' && text.trim() && text.isWellFormed() && isInputVersion(version)
			&& (!question?.slash || question.slash.bytes === new TextEncoder().encode(text).length)
			&& (instruction === text || instruction.startsWith(text + '\n\n')) ? version : undefined;
		this.expected = (versions.length || verify || questionVersion) && this.data.baseline?.ok
			? { instruction, questionVersion, profile: question?.profile, slash: question?.slash, versions, verify, inline } : undefined;
	}

	expectModel(plan: ModelPlan | undefined, configuration?: IConfigurationService): void {
		const expected = this.expected;
		if (!plan || !expected?.questionVersion || expected.model || !this.data.baseline?.ok
			|| this.data.cancelled || this.data.limited || this.data.retryOf !== undefined) { return; }
		const snapshot = structuredClone(plan);
		const policy = configuration && captureToolPolicy(this.data.baseline.repository, expected.questionVersion, configuration);
		expected.model = { plan: snapshot, pending: prepareModelInput(this.data.baseline.repository, expected.questionVersion, snapshot), policy };
	}

	expectProjectSettings(root: URI, digest: string | null, current: () => boolean): void {
		const expected = this.expected;
		if (!expected?.questionVersion || expected.settings || !this.data.baseline?.ok || this.data.cancelled || this.data.limited
			|| this.data.retryOf !== undefined || (digest !== null && !isInputVersion(digest)) || !current()) { return; }
		const pending = prepareProjectSettings(this.data.baseline.repository, expected.questionVersion, root, digest).catch(() => undefined);
		expected.settings = { root: hash(root.toString()), pending, current };
	}

	userMemory(count: number, block: string, offset: number, system: AIMessage): void {
		if (this.data.cancelled) { return; }
		const source = this.data.sources.length;
		this.source({ kind: 'memory', treatment: 'summary', count }, system);
		const expected = this.expected;
		if (!this.data.sources[source] || !expected?.questionVersion || !expected.profile || !this.data.baseline?.ok || this.data.limited
			|| count > userMemoryReviewLimits.entries || block.length > userMemoryReviewLimits.totalBytes || !block.isWellFormed()) { return; }
		const bytes = new TextEncoder().encode(block).length;
		if (bytes > userMemoryReviewLimits.totalBytes) { return; }
		this.data.sources[source].bytes = bytes;
		const pending = prepareUserMemory(this.data.baseline.repository, expected.questionVersion, expected.profile, count, block).catch(() => undefined);
		expected.personal = { source, offset, block, pending };
	}

	/** Capture the exact system string before compaction. No local document
	 * or Git lookup slot is required for a confirmed project convention. */
	expectProjectMemory(source: number, snapshot: ProjectMemorySnapshot, system: string): void {
		const expected = this.expected;
		const item = this.data.sources[source];
		if (!expected?.questionVersion || !item?.count || !item.storeId || this.data.limited) { return; }
		const pending = projectMemoryVersion(snapshot, item.count, expected.questionVersion).catch(() => undefined);
		expected.memory = { source, system, pending };
	}

	/** This internal configuration is intentionally outside the tracked Git
	 * inputs. Keep the existing native file reference for older clients. */
	projectTemplate(uri: URI, root: URI, disk: number | undefined, digest: string | undefined, block: string, system: AIMessage): void {
		const source = this.data.sources.length;
		this.document({ kind: 'rules', treatment: 'included', disk }, uri, root,
			{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, system);
		const expected = this.expected;
		if (!expected?.questionVersion || !this.data.baseline?.ok || !isInputVersion(digest) || disk === undefined
			|| this.data.sources[source]?.document === undefined || this.data.limited || !block.isWellFormed()
			|| system.role !== 'system' || typeof system.content !== 'string') { return; }
		const pending = projectTemplateVersion(this.data.baseline.repository, expected.questionVersion, uri, digest, block).catch(() => undefined);
		expected.template = { source, offset: system.content.length, block, pending };
	}

	localRule(source: number, bytes: VSBuffer, count: number, offset: number): void {
		const expected = this.expected;
		const document = this.data.sources[source]?.document;
		if (!expected?.questionVersion || !this.data.baseline?.ok || document === undefined || this.data.limited) { return; }
		const capture = expected.rules ??= new LocalRuleCapture(this.data.baseline.repository, expected.questionVersion, count);
		capture.add(source, this.documents[document].uri, bytes, offset);
	}

	/** The file was read as part of the original prompt. Use only that
	 * buffer and the loader's exact offset, even if the text occurs elsewhere. */
	projectSkill(source: number, root: URI, uri: URI, raw: VSBuffer, text: string, offset: number): void {
		const expected = this.expected;
		const { session, request, baseline, limited, cancelled, retryOf } = this.data;
		const item = this.data.sources[source];
		if (!expected?.questionVersion || !expected.profile || !baseline?.ok || limited || cancelled || retryOf !== undefined
			|| !item?.skill || item.identity !== hash(uri.toString()) || item.treatment !== 'included') { return; }
		const capture = expected.skillCapture ??= new ProjectSkillCapture();
		capture.add({ session, request, repository: baseline.repository, question: expected.questionVersion },
			expected.profile, root, uri, source, item.skill, raw, text, offset);
	}

	rootRule(root: URI, raw: VSBuffer | null, system: AIMessage, offset?: number): void {
		const expected = this.expected;
		if (!expected?.questionVersion || !expected.profile || !this.data.baseline?.ok || this.data.cancelled || this.data.limited
			|| expected.rootRule || this.data.retryOf !== undefined || typeof system.content !== 'string') { return; }
		const source = offset === undefined ? null : this.data.sources.length - 1;
		const message = this.origins.id(system);
		if (source !== null && (this.sourceMessages.get(source) !== message || this.data.sources[source]?.kind !== 'rules')) { return; }
		const pending = prepareRootRule(this.data.baseline.repository, expected.questionVersion, expected.profile, root, this.sessionId, source, raw)
			.catch(() => undefined);
		expected.rootRule = { message, source, offset, text: raw?.toString().trim() ?? '', pending };
	}

	get canObserveRootFiles(): boolean {
		return !!this.expected?.rootRule && !this.data.limited && !this.data.cancelled;
	}

	completeRootRules(system: AIMessage, instructions: string, files: RootFileStates | undefined, allowed: boolean,
		directory?: DirectoryRuleCapture | null, witness?: number): void {
		const expected = this.expected;
		const primary = expected?.rootRule;
		if (!expected || !primary) { return; }
		if (!allowed || primary.message !== this.origins.id(system) || typeof system.content !== 'string') {
			expected.rootRule = undefined;
			return;
		}
		primary.prefix = system.content + instructions;
		primary.files = files;
		primary.directory = directory;
		primary.witness = witness;
	}

	sessionRule(text: string, system: AIMessage, instructions: string, root?: URI): void {
		const expected = this.expected;
		const source = text ? this.data.sources.length : null;
		if (text) { this.source({ kind: 'rules', treatment: 'included', sessionRule: true }, system); }
		if (!root || !expected?.questionVersion || !expected.profile || !this.data.baseline?.ok || this.data.cancelled || this.data.limited
			|| this.data.retryOf !== undefined || expected.sessionRule || typeof system.content !== 'string') { return; }
		const pending = prepareSessionRule(this.data.baseline.repository, expected.questionVersion, expected.profile, root, this.sessionId, text)
			.catch(() => undefined);
		expected.sessionRule = { source, prefix: system.content + instructions + sessionRuleBlock(text), message: this.origins.id(system), pending };
	}

	/** As with a project skill, the loader supplies the original bytes and exact insertion point. */
	personalRule(source: number, root: URI, home: URI, name: GlobalRuleName, label: string, value: VSBuffer, contentOffset: number): void {
		const expected = this.expected;
		const item = this.data.sources[source];
		if (item?.kind !== 'rules' || item.document !== undefined || !expected?.questionVersion || !expected.profile
			|| expected.personalRule || !this.data.baseline?.ok || this.data.cancelled || this.data.limited
			|| this.data.retryOf !== undefined || value.byteLength > personalRuleLimit) { return; }
		const message = this.sourceMessages.get(source);
		if (message === undefined) { return; }
		const text = value.toString().trim();
		if (!text) { return; }
		const heading = '\n### ' + label + '\n';
		const pending = preparePersonalRule(this.data.baseline.repository, expected.questionVersion, expected.profile, root, home, name, value)
			.catch(() => undefined);
		expected.personalRule = {
			source, message, root: hash(root.toString()), offset: contentOffset - heading.length, block: heading + text + '\n',
			bytes: new TextEncoder().encode(text).length, pending,
		};
	}

	get canObserveEmptyGlobalRule(): boolean {
		return !!this.expected?.questionVersion && !!this.expected.profile && !this.expected.personalRule && !!this.data.baseline?.ok
			&& !this.data.limited && !this.data.cancelled && this.data.retryOf === undefined;
	}

	emptyGlobalRule(root: URI, home: URI, state: EmptyGlobalRule, system: AIMessage, instructions: string): void {
		const expected = this.expected;
		if (!this.canObserveEmptyGlobalRule || !expected?.questionVersion || !expected.profile || !this.data.baseline?.ok
			|| system.role !== 'system' || typeof system.content !== 'string' || !system.content) { return; }
		const pending = emptyGlobalScope(this.data.baseline.repository, expected.questionVersion, expected.profile, root, home)
			.then(async scope => ({ scope, version: await emptyGlobalVersion(scope, state) })).catch(() => undefined);
		expected.personalRule = {
			source: null, message: this.origins.id(system), root: hash(root.toString()), offset: 0,
			block: system.content + instructions, bytes: 0, pending,
		};
	}

	get canObserveEmptyRules(): boolean {
		return !!this.expected?.questionVersion && !this.expected.rules && !this.expected.emptyRules && !!this.data.baseline?.ok
			&& !this.data.limited && !this.data.cancelled && this.data.retryOf === undefined;
	}

	/** An empty rule set has no native document or prompt block. Pin the
	 * original system message and its assembled prefix instead of inventing a source. */
	emptyLocalRules(root: URI, system: AIMessage, instructions: string): void {
		const expected = this.expected;
		if (!this.canObserveEmptyRules || !expected?.questionVersion || !this.data.baseline?.ok
			|| system.role !== 'system' || typeof system.content !== 'string' || !system.content) { return; }
		const pending = emptyLocalRuleScope(this.data.baseline.repository, expected.questionVersion, root).catch(() => undefined);
		expected.emptyRules = { root: hash(root.toString()), prefix: system.content + instructions, message: this.origins.id(system), pending };
	}

	/** Extract by construction offsets, never by searching the prompt for a
	 * repeated substring. Only the first main request can consume this proof. */
	async prepareGitContext(system: AIMessage | undefined): Promise<void> {
		const expected = this.expected;
		if (expected?.skillCapture && system?.role === 'system' && typeof system.content === 'string') {
			const prompt = system.content;
			const proof = await expected.skillCapture.finish(prompt);
			expected.skillCapture = undefined;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			if (proof) { expected.skills = { system: prompt, message: this.origins.id(system), proof }; }
		}
		if (expected?.model) {
			expected.model.proof = await expected.model.pending;
			expected.model.settings = await expected.model.policy?.pending;
			expected.model.builtIns = await expected.model.policy?.builtIns;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
		}
		const settings = expected?.settings;
		if (settings && system?.role === 'system' && typeof system.content === 'string' && system.content) {
			settings.system = system.content;
			settings.message = this.origins.id(system);
			settings.proof = await settings.pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
		}
		if (expected?.rules && system?.role === 'system' && typeof system.content === 'string') {
			const prompt = system.content;
			const id = this.origins.id(system);
			const result = await expected.rules.finish(this.data, this.documents, prompt, source => this.sourceMessages.get(source) === id).catch(() => undefined);
			expected.rules = undefined;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			if (result) {
				for (const { source, bytes } of result.entries) { this.data.sources[source].bytes = bytes; }
				const versions = result.entries.map(({ source, version }) => ({ source, version }));
				expected.localRules = { system: prompt, message: id, proof: { v: 1, scope: result.scope, versions } };
			}
		} else if (expected?.emptyRules && system?.role === 'system' && typeof system.content === 'string') {
			const { root, prefix, message, pending } = expected.emptyRules;
			expected.emptyRules = undefined;
			const prompt = system.content;
			const scope = message === this.origins.id(system) && prompt.startsWith(prefix) && await pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			if (scope) { expected.localRules = { system: prompt, message, proof: { v: 2, root, scope, versions: [] } }; }
		}
		const primary = expected?.rootRule;
		if (primary && system?.role === 'system' && typeof system.content === 'string' && primary.message === this.origins.id(system)
			&& primary.prefix !== undefined && system.content.startsWith(primary.prefix)
			&& (primary.source === null || primary.offset !== undefined && system.content.startsWith(primary.text + '\n', primary.offset))) {
			const prompt = system.content;
			const proof = await primary.pending;
			const additional = proof && primary.files
				? await additionalRootVersions(proof.scope, proof.version === null, primary.files).catch(() => null) : null;
			const directory = proof && primary.directory ? await prepareDirectoryRules(proof.scope, primary.directory).catch(() => null) : null;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			if (proof) {
				primary.system = prompt;
				primary.proof = primary.directory === undefined ? { v: 3, ...proof, additional }
					: { v: 4, ...proof, additional, directory, witness: directory ? primary.witness ?? null : null };
			}
		}
		const session = expected?.sessionRule;
		if (session && system?.role === 'system' && typeof system.content === 'string' && session.message === this.origins.id(system)
			&& system.content.startsWith(session.prefix)) {
			const prompt = system.content;
			const proof = await session.pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			if (proof) { session.system = prompt; session.proof = proof; }
		}
		const rule = expected?.personalRule;
		if (rule && system?.role === 'system' && typeof system.content === 'string' && rule.offset >= 0
			&& rule.message === this.origins.id(system) && system.content.startsWith(rule.block, rule.offset)) {
			const prompt = system.content;
			const proof = await rule.pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			if (proof) {
				rule.system = prompt;
				rule.proof = proof;
				if (rule.source !== null) { this.data.sources[rule.source].bytes = rule.bytes; }
			}
		}
		const personal = expected?.personal;
		if (personal && system?.role === 'system' && typeof system.content === 'string'
			&& this.sourceMessages.get(personal.source) === this.origins.id(system) && system.content.startsWith(personal.block, personal.offset)) {
			const prompt = system.content;
			personal.proof = await personal.pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			personal.system = prompt;
		}
		const template = expected?.template;
		if (template && system?.role === 'system' && typeof system.content === 'string'
			&& this.sourceMessages.get(template.source) === this.origins.id(system) && system.content.startsWith(template.block, template.offset)) {
			const prompt = system.content;
			const version = await template.pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
			if (version) {
				template.version = version;
				template.system = prompt;
				this.data.sources[template.source].bytes = new TextEncoder().encode(template.block).length;
			}
		}
		if (expected?.history) {
			const history = expected.history;
			history.version = await history.pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
		}
		if (expected?.memory) {
			const memory = expected.memory;
			memory.version = await memory.pending;
			if (expected !== this.expected || this.data.cancelled || this.data.limited) { return; }
		}
		if (!expected?.verify) { return; }
		const verify = expected.verify;
		expected.verify = undefined;
		const slots = maxGitInputs - expected.versions.length;
		if (!this.spans.size || slots <= 0 || this.data.limited || this.data.cancelled || system?.role !== 'system' || typeof system.content !== 'string') { return; }
		const prompt = system.content;
		const id = this.origins.id(system);
		const fragments: GitContextInput[] = [];
		let end = 0;
		for (const [source, { offset, length }] of this.spans) {
			const item = this.data.sources[source];
			const document = item?.document !== undefined && this.documents[item.document];
			if (!document || this.sourceMessages.get(source) !== id || offset < end || length <= 0 || offset + length > prompt.length) { continue; }
			end = offset + length;
			const fragment = { source, uri: document.uri, range: document.ranges[0], text: prompt.slice(offset, end) };
			if (item.kind === 'editor' && item.treatment === 'path') {
				if (expected.questionVersion && item.model !== undefined && item.version !== undefined && prompt[end] === '\n') {
					fragments.push({ ...fragment, cursor: { question: expected.questionVersion, model: item.model, version: item.version } });
				}
			} else {
				fragments.push(fragment);
			}
		}
		this.spans.clear();
		if (!fragments.length) { return; }
		const checking = this.checking = new CancellationTokenSource();
		try {
			const versions = await verify(fragments, slots, checking.token);
			if (!versions.length || this.data.cancelled || this.data.limited || expected !== this.expected) { return; }
			const bound = new Set(versions.map(version => version.source));
			const encoder = new TextEncoder();
			for (const { source, text, cursor } of fragments) {
				// An editor header has no selected source bytes.
				if (cursor) { continue; }
				if (bound.has(source)) { this.data.sources[source].bytes = encoder.encode(text).length; }
			}
			expected.context = { system: prompt, versions };
		} catch { /* An unavailable local version must never prevent sending. */ }
		finally {
			checking.dispose();
			this.checking = undefined;
		}
	}

	appendSessionMaterial(material: string): void {
		if (!this.expected) { return; }
		if (material && !material.startsWith('\n\n')) { this.expected.questionVersion = undefined; }
		this.expected.instruction += material;
	}

	override observe(purpose: InputAttempt['purpose'], request?: RequestInput): (event: AIRequestTraceEvent) => void {
		const record = super.observe(purpose, request);
		const expected = this.expected;
		if (!expected || purpose !== 'chat') { return record; }
		// Bind only the initial main user message, never a later tool turn or delegate.
		this.expected = undefined;
		const user = request?.messages.at(-1);
		if (!user || user.role !== 'user') { return record; }
		const ordinal = this.origins.id(user);
		if (!this.data.sources.some((source, i) => source.kind === 'instruction' && this.sourceMessages.get(i) === ordinal)) { return record; }
		const versions = expected.versions.filter(version => this.data.sources.some((source, index) =>
			source.variable === version.variable && this.sourceMessages.get(index) === ordinal));
		const context = expected.context;
		const system = request?.messages[0];
		const automatic = context && system?.role === 'system' && system.content === context.system
			&& context.versions.every(entry => this.sourceMessages.get(entry.source) === this.origins.id(system)) ? context : undefined;
		const questionVersion = expected.questionVersion && matchesUserText(user.content, expected.instruction) ? expected.questionVersion : undefined;
		const slash = expected.slash;
		const command = this.data.sources.findIndex(source => source.kind === 'commands');
		const commandMatches = !slash || (command >= 0 && this.sourceMessages.get(command) === ordinal);
		const memory = expected.memory;
		const proof = questionVersion && memory?.version && system?.role === 'system' && system.content === memory.system
			&& this.sourceMessages.get(memory.source) === this.origins.id(system)
			? { source: memory.source, version: memory.version } : undefined;
		const personal = expected.personal;
		const userProof = questionVersion && personal?.proof && system?.role === 'system' && system.content === personal.system
			&& this.sourceMessages.get(personal.source) === this.origins.id(system)
			? { source: personal.source, ...personal.proof } : undefined;
		const template = expected.template;
		const templateProof = questionVersion && template?.version && system?.role === 'system' && system.content === template.system
			&& this.sourceMessages.get(template.source) === this.origins.id(system)
			? { source: template.source, version: template.version } : undefined;
		const rules = expected.localRules;
		const ruleProof = questionVersion && rules && system?.role === 'system' && system.content === rules.system
			&& rules.message === this.origins.id(system) && rules.proof.versions.every(({ source }) => this.sourceMessages.get(source) === rules.message)
			? rules.proof : undefined;
		const settings = expected.settings;
		const settingsProof = questionVersion && settings?.proof && system?.role === 'system' && settings.system === system.content
			&& settings.message === this.origins.id(system) ? { root: settings.root, ...settings.proof } : undefined;
		const homeRule = expected.personalRule;
		const primary = expected.rootRule;
		const primaryProof = questionVersion && primary?.proof && system?.role === 'system' && system.content === primary.system
			&& primary.message === this.origins.id(system) && (primary.source === null || this.sourceMessages.get(primary.source) === primary.message)
			&& (primary.witness === undefined || this.sourceMessages.get(primary.witness) === primary.message)
			? primary.proof : undefined;
		const sessionRule = expected.sessionRule;
		const sessionProof = questionVersion && sessionRule?.proof && system?.role === 'system' && system.content === sessionRule.system
			&& sessionRule.message === this.origins.id(system) ? { source: sessionRule.source, ...sessionRule.proof } : undefined;
		const skills = expected.skills;
		const skillProof = questionVersion && skills && system?.role === 'system' && system.content === skills.system
			&& skills.message === this.origins.id(system) && skills.proof.versions.every(({ source }) => this.sourceMessages.get(source) === skills.message)
			? skills.proof : undefined;
		const homeProof = questionVersion && homeRule?.proof && system?.role === 'system' && system.content === homeRule.system
			&& homeRule.message === this.origins.id(system) && (homeRule.source === null || this.sourceMessages.get(homeRule.source) === homeRule.message)
			? { root: homeRule.root, ...homeRule.proof, ...(homeRule.source === null
				? { v: 2 as const, source: null } : { v: 1 as const, source: homeRule.source }) } : undefined;
		if (!versions.length && !automatic && !questionVersion) { return record; }
		let matched: number | undefined;
		let modelAttempt: number | undefined;
		let policyAttempt: number | undefined;
		let builtIns: BuiltInInput | undefined;
		const model = expected.model;
		let systemMatches = false;
		let imagesMatch = false;
		let historyMatches = false;
		const history = expected.history;
		const inline = questionVersion && expected.inline ? expected.inline : undefined;
		const bound = inline?.versions.filter(version => this.data.sources.some((source, index) =>
			source.variable === version.variable && source.kind === version.kind && this.sourceMessages.get(index) === ordinal)) ?? [];
		const originals = inline?.images;
		const current = Array.isArray(user.content) ? user.content.filter(part => part.type === 'image') : [];
		const images = originals?.length && originals.length === current.length
			&& bound.filter(item => item.kind === 'image').length === originals.length
			&& originals.every((image, i) => {
				const source = current[i].source;
				return source?.type === 'base64' && image.media_type === source.media_type && image.data === source.data;
			}) ? originals : undefined;
		const notify = (event: AIRequestTraceEvent) => {
			const checked = event.attempt === matched;
			matched = undefined;
			const sequence = this.timeline.sequence + 1;
			record(event);
			if (!checked || event.stage !== 'submitted' || this.data.cancelled || this.data.limited) { return; }
			const submitted = this.data.attempts.at(-1);
			if (!submitted || submitted.sequence !== sequence || submitted.stage !== 'submitted' || !submitted.scope || submitted.delegate !== undefined) { return; }
			// Never splice together receipts from two compatibility attempts.
			delete this.data.question;
			delete this.data.historyInput;
			delete this.data.inlineInputs;
			delete this.data.gitInputs;
			delete this.data.gitContext;
			delete this.data.projectMemory;
			delete this.data.projectTemplate;
			delete this.data.projectSettings;
			delete this.data.modelInput;
			delete this.data.toolPolicy;
			delete this.data.localRules;
			delete this.data.personalRule;
			delete this.data.sessionRule;
			delete this.data.rootRule;
			delete this.data.projectSkills;
			delete this.data.userMemory;
			if (questionVersion && commandMatches) {
				const question = slash
					? { v: 2, attempt: submitted.sequence, version: questionVersion, slash } as const
					: { v: 1, attempt: submitted.sequence, version: questionVersion } as const;
				if (validQuestion(question, this.data)) { this.data.question = question; }
			}
			if (this.data.question && historyMatches && history?.version) {
				const { source, version, bytes } = history;
				const receipt: HistoryInputReceipt = { v: 1, attempt: submitted.sequence, source, version, bytes };
				if (validHistoryInput(receipt, this.data)) { this.data.historyInput = receipt; }
			}
			const files = this.data.question ? versions : versions.filter(entry => !entry.query.pdf);
			const receipt: GitInputReceipt = { v: 1, attempt: submitted.sequence, versions: files };
			if (files.length && validGitInputs(receipt, this.data)) { this.data.gitInputs = receipt; }
			if (systemMatches && automatic) {
				const versions = this.data.question ? automatic.versions : automatic.versions.filter(item => !item.query.cursor);
				const proof: GitContextReceipt = { v: 1, attempt: submitted.sequence, versions };
				if (validGitContext(proof, this.data)) { this.data.gitContext = proof; }
			}
			if (systemMatches && proof && this.data.question) {
				const receipt: ProjectMemoryReceipt = { v: 1, attempt: submitted.sequence, ...proof };
				if (validProjectMemory(receipt, this.data)) { this.data.projectMemory = receipt; }
			}
			if (systemMatches && templateProof && this.data.question) {
				const receipt: ProjectTemplateReceipt = { v: 1, attempt: submitted.sequence, ...templateProof };
				if (validProjectTemplate(receipt, this.data)) { this.data.projectTemplate = receipt; }
			}
			if (systemMatches && userProof && this.data.question) {
				const receipt: UserMemoryReceipt = { v: 1, attempt: submitted.sequence, ...userProof };
				if (validUserMemory(receipt, this.data)) { this.data.userMemory = receipt; }
			}
			if (systemMatches && ruleProof && this.data.question) {
				const receipt: LocalRuleReceipt = { attempt: submitted.sequence, ...ruleProof };
				if (validLocalRules(receipt, this.data)) { this.data.localRules = receipt; }
			}
			if (systemMatches && homeProof && this.data.question) {
				const receipt: PersonalRuleReceipt = { attempt: submitted.sequence, ...homeProof };
				if (validPersonalRule(receipt, this.data)) { this.data.personalRule = receipt; }
			}
			if (systemMatches && sessionProof && this.data.question) {
				const receipt: SessionRuleReceipt = { v: 1, attempt: submitted.sequence, ...sessionProof };
				if (validSessionRule(receipt, this.data)) { this.data.sessionRule = receipt; }
			}
			if (systemMatches && primaryProof && this.data.question) {
				const receipt: RootRuleReceipt = { attempt: submitted.sequence, ...primaryProof };
				if (validRootRule(receipt, this.data)) { this.data.rootRule = receipt; }
			}
			if (systemMatches && settingsProof && this.data.question && settings?.current()) {
				const receipt: ProjectSettingsReceipt = { v: 1, attempt: submitted.sequence, ...settingsProof };
				if (validProjectSettings(receipt, this.data)) { this.data.projectSettings = receipt; }
			}
			if (systemMatches && skillProof && this.data.question) {
				const receipt: ProjectSkillsReceipt = { v: 1, attempt: submitted.sequence, ...skillProof };
				if (validProjectSkills(receipt, this.data)) { this.data.projectSkills = receipt; }
			}
			if (systemMatches && model?.proof && event.attempt === modelAttempt && submitted.provider === model.plan.provider
				&& submitted.budget?.contextTokens === model.plan.contextTokens
				&& submitted.budget.outputTokens === (model.plan.fields.max_tokens ?? model.plan.fields.max_completion_tokens)
				&& (this.data.project?.source ?? 'user') === model.plan.source) {
				const receipt: ModelInputReceipt = { v: 1, attempt: submitted.sequence, ...model.proof };
				if (validModelInput(receipt, this.data)) { this.data.modelInput = receipt; }
				if (model.settings && event.attempt === policyAttempt && model.policy?.current()) {
					const settings: ToolPolicyReceipt = {
						attempt: submitted.sequence, ...model.settings,
						...builtIns ? { v: 2, builtIns } as const : { v: 1 } as const,
					};
					if (validToolPolicy(settings, this.data)) { this.data.toolPolicy = settings; }
				}
			}
			if (this.data.question && bound.length) {
				const versions = bound.filter(item => item.kind === 'paste' || imagesMatch);
				const proof: InlineInputReceipt = { v: 1, attempt: submitted.sequence, versions };
				if (validInlineInputs(proof, this.data)) { this.data.inlineInputs = proof; }
			}
		};
		observeSubmittedInstruction(notify, expected.instruction, (attempt, sameSystem, sameImages, sameHistory) => {
			matched = attempt;
			systemMatches = sameSystem;
			imagesMatch = sameImages;
			historyMatches = sameHistory;
		}, (automatic || proof || templateProof || settingsProof || ruleProof || homeProof || skillProof || userProof) && typeof system?.content === 'string' ? system.content : undefined, images, history?.messages);
		if (model?.proof && (settingsProof || templateProof)) {
			const policy = model.settings && model.policy;
			const tools = request?.tools;
			const catalog = policy && tools?.length && policy.current() && tools.every(tool => policy.permits(tool.name))
				&& new Set(tools.map(tool => tool.name)).size === tools.length ? tools : undefined;
			if (catalog) { builtIns = submittedBuiltIns(model.builtIns, system?.content, catalog); }
			observeSubmittedModel(notify, model.plan, (attempt, sameTools) => {
				modelAttempt = attempt;
				policyAttempt = sameTools ? attempt : undefined;
			}, catalog);
		}
		return notify;
	}

	/** The delegate shares ordering, cancellation and retention limits only. */
	async expectTeam(team: ModelTeam, configuration?: IConfigurationService): Promise<void> {
		const { baseline, session, request, limited, cancelled, retryOf } = this.data;
		const profile = this.expected?.profile;
		if (!baseline?.ok || !profile || limited || cancelled || retryOf !== undefined || this.data.attempts.length) { return; }
		const scope = { repository: baseline.repository, session, request };
		const tools = configuration && prepareMemberTools(scope, profile, configuration);
		await Promise.all(team.map(async member => {
			const link = await prepareMemberConnection(scope, profile, member);
			if (link && this.data.baseline === baseline && !this.data.cancelled) { this.teamConnections.set(member, link); }
		}));
		const prepared = await tools;
		if (this.data.baseline === baseline && !this.data.cancelled) { this.teamTools = prepared; }
	}

	createDelegate(memberTask?: number, memberChild?: number, member?: TeamParticipant): InputAttemptRecorder {
		return new InputAttemptRecorder(this.timeline, ++this.nextDelegate, memberTask, memberTask === undefined ? undefined : memberChild,
			member && memberTask !== undefined ? this.teamConnections.get(member) : undefined, this.teamTools);
	}

	protected override publishContext(): void {
		if (!this.publishedDocuments && this.documents.length) {
			this.publishedDocuments = true;
			this.publishDocuments?.(this.documents);
		}
	}

	override supplement(message: AIMessage, revision: number): void {
		super.supplement(message, revision);
		this.source({ kind: 'supplement', treatment: 'included' }, message);
	}

	source(source: InputSource, message?: AIMessage): void {
		if (this.data.cancelled) { return; }
		if (this.data.sources.length === maxSources) { this.data.limited = true; return; }
		if ((source.pdf !== undefined || source.pdfVersion !== undefined) && !validPdfSource(source)) { this.data.limited = true; return; }
		// Deliberately avoid spreading runtime objects into persistent metadata.
		const { kind, treatment, variable, document, snippet, identity, root, resource, line, endLine, model, version, disk, count, bytes } = source;
		const projectId = source.kind === 'projectMemory' && source.projectId && /^[a-f0-9]{64}$/.test(source.projectId) ? source.projectId : undefined;
		const storeId = projectId && isInputVersion(source.storeId) ? source.storeId : undefined;
		const skill = kind === 'skill' && isSkillReceipt(source.skill) ? source.skill : undefined;
		const provider = kind === 'extensionTool' && isToolProviderReceipt(source.provider) ? source.provider : undefined;
		if (kind === 'extensionTool' && !provider) { return; }
		if (message) { this.sourceMessages.set(this.data.sources.length, this.origins.id(message)); }
		this.data.sources.push({ kind, treatment, variable, document, snippet, identity, root, resource, line, endLine, model, version, disk, count, bytes,
			...(kind === 'rules' && source.globalRule === true && { globalRule: true as const }),
			...(kind === 'rules' && source.sessionRule === true && { sessionRule: true as const }),
			...(source.pdf ? { pdf: copyStudioPdfReceipt(source.pdf) } : {}),
			...(source.pdfVersion && { pdfVersion: source.pdfVersion }),
			...(provider ? { provider: { extensionId: provider.extensionId, name: provider.name, capabilities: [...provider.capabilities], isError: provider.isError } } : {}),
			...(storeId ? { storeId } : {}), ...(projectId ? { projectId } : {}), ...(skill ? { skill: { name: skill.name, source: skill.source, scope: skill.scope, mode: skill.mode } } : {}) });
		for (const attempt of this.data.attempts) { extendScope(attempt.scope, attempt.delegate, this.data.sources); }
	}

	/** The composer resolves these sources before the user message exists. */
	bindInstruction(message: AIMessage): void {
		for (const [index, source] of this.data.sources.entries()) {
			if (!this.sourceMessages.has(index) && ['instruction', 'commands', 'file', 'selection', 'directory', 'paste', 'excerpt'].includes(source.kind)) {
				this.sourceMessages.set(index, this.origins.id(message));
			}
		}
	}

	bindImages(message: AIMessage): void {
		if (!Array.isArray(message.content)) { return; }
		const images = this.data.sources.flatMap((s, index) => s.kind === 'image' && s.treatment !== 'omitted' ? [index] : []);
		if (images.length !== message.content.filter(block => block.type === 'image' && block.source).length) { return; }
		for (const index of images) { this.sourceMessages.set(index, this.origins.id(message)); }
	}

	bindHistory(messages: readonly AIMessage[], turns?: readonly ConversationTurn[]): void {
		if (!messages.length) { return; }
		const source = this.data.sources.length;
		this.source({ kind: 'history', treatment: 'included', count: messages.length });
		if (turns && this.expected?.questionVersion && !this.data.limited) {
			this.expected.history = prepareHistoryInput(turns, messages, source, this.expected.questionVersion);
		}
		for (const message of messages) { this.history.set(this.origins.id(message), 1); }
	}

	/** Only the workbench's native reference list stores the validated URI and
	 * range. Do not retain a Monaco selection object, text, or an external path. */
	document(source: InputSource, uri: URI, root: URI | undefined, range: InputRange, message?: AIMessage, span?: { offset: number; length: number }): void {
		if (this.data.cancelled || this.publishedDocuments) { return; }
		if (this.data.sources.length >= maxSources) { this.data.limited = true; return; }
		if (uri.scheme !== 'file' || uri.query || uri.fragment || !root || !isEqualOrParent(uri, root) || isSensitiveFile(uri.fsPath)) {
			this.source({ kind: source.kind, treatment: source.treatment }, message);
			return;
		}
		const { startLineNumber, startColumn, endLineNumber, endColumn } = range;
		if (this.expected?.verify && message?.role === 'system' && span && Number.isSafeInteger(span.offset) && Number.isSafeInteger(span.length)) {
			this.spans.set(this.data.sources.length, span);
		}
		const document = this.documents.length;
		this.documents.push({ uri, version: source.version ?? 0, ranges: [{ startLineNumber, startColumn, endLineNumber, endColumn }] });
		this.source({ ...source, document, identity: inputDocumentIdentity(uri, range), root: hash(root.toString()), resource: hash(uri.toString()), line: startLineNumber, endLine: endLineNumber }, message);
	}
}

const natural = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function validCoverage(counts: InputCoverage): boolean {
	return !!counts && Object.keys(counts).length === 3 && [counts.original, counts.summary, counts.omitted].every(natural)
		&& Number.isSafeInteger(counts.original + counts.summary + counts.omitted);
}

function validScope(attempt: InputAttempt, scope: InputScope, sources: InputSource[]): boolean {
	if (!scope || Object.keys(scope).length !== 3 || attempt.stage === 'beforeSendFailed' || !attempt.messages
		|| !Array.isArray(scope.sources) || scope.sources.length !== sources.length
		|| !validCoverage(scope.history) || !validCoverage(scope.toolResults)
		|| (attempt.purpose === 'chat' ? scope.toolResults.original !== attempt.toolResults : attempt.toolResults !== 0 || attempt.tools !== 0)) {
		return false;
	}
	const historyCount = scope.history.original + scope.history.summary + scope.history.omitted;
	if (attempt.delegate !== undefined) {
		// Delegates have their own task prompt and no imported chat history.
		for (const treatment of scope.sources) { if (treatment !== 'unknown') { return false; } }
		return historyCount === 0;
	}
	if (historyCount && sources.length < maxSources && !sources.some(source => source.kind === 'history')) { return false; }
	for (const [index, source] of sources.entries()) {
		const treatment = scope.sources[index];
		if (source.treatment === 'omitted') {
			if (treatment !== 'omitted') { return false; }
		} else if (source.kind === 'history') {
			if (historyCount !== source.count || treatment !== historyTreatment(scope.history, source.count)) { return false; }
		} else if (treatment !== source.treatment && treatment !== 'unknown' && treatment !== 'omitted' && treatment !== 'summary') {
			return false;
		}
	}
	return true;
}

function validBudget(purpose: InputAttempt['purpose'], budget: InputBudget): boolean {
	return !!budget && Object.keys(budget).length === (budget.windowSource === undefined ? 4 : 5)
		&& (budget.windowSource === undefined || ['manual', 'model', 'fallback'].includes(budget.windowSource))
		&& [budget.contextTokens, budget.outputTokens, budget.estimatedInputTokens, budget.inputLimitTokens].every(n => natural(n) && n > 0)
		&& budget.contextTokens >= 4096 && budget.outputTokens <= Math.floor(budget.contextTokens / 4)
		&& budget.inputLimitTokens === agentInputLimit({ maxContextTokens: budget.contextTokens, maxTokens: budget.outputTokens }, purpose)
		&& budget.estimatedInputTokens <= budget.inputLimitTokens;
}

const pdfSourceKeys = new Set(['kind', 'treatment', 'variable', 'identity', 'root', 'resource', 'disk', 'bytes', 'pdf', 'pdfVersion']);

function validPdfSource(source: InputSource): boolean {
	const pdf = source.pdf;
	if (source.kind !== 'file' || !isStudioPdfReceipt(pdf) || !natural(source.variable) || !Number.isSafeInteger(source.identity)
		|| Object.entries(source).some(([key, value]) => value !== undefined && !pdfSourceKeys.has(key))) { return false; }
	const hasText = pdf.pages.some(page => page.state === 'text' || page.state === 'truncated');
	if (!hasText) { return source.pdfVersion === undefined && source.treatment === 'path' && (source.bytes === undefined || source.bytes === 0); }
	if (source.pdfVersion !== undefined && !isInputVersion(source.pdfVersion)) { return false; }
	return source.bytes !== undefined && natural(source.bytes) && source.bytes > 0 && source.bytes <= maxStudioPdfText
		&& source.treatment === (pdf.pages.every(page => page.state === 'text') ? 'included' : 'truncated');
}

/** A complete read alone is not evidence that the resulting material was sent.
 * Both direct and summarized inputs must be present in the initial main request. */
export function canRecordSessionVersion(record: InputRecord): boolean {
	const read = record.sessionRead;
	if (!read || read.status !== 'completed' || !read.ranges.length || read.deleted || read.missing || !submittedQuestion(record)) { return false; }
	const scope = record.attempts.find(attempt => attempt.sequence === record.question?.attempt)?.scope;
	const variables = new Set<number>();
	for (const [index, source] of record.sources.entries()) {
		if (source.kind !== 'excerpt' || source.treatment === 'omitted') { continue; }
		if (source.variable === undefined || variables.has(source.variable)
			|| (source.treatment !== 'included' && source.treatment !== 'summary')
			|| scope?.sources[index] !== source.treatment) { return false; }
		variables.add(source.variable);
	}
	return variables.size > 0;
}

function validQuestion(receipt: NonNullable<InputRecord['question']>, record: InputRecord): boolean {
	if (!record.baseline?.ok || !receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== (receipt.v === 2 ? 4 : 3)
		|| !Object.hasOwn(receipt, 'v') || !Object.hasOwn(receipt, 'attempt') || !Object.hasOwn(receipt, 'version')
		|| (receipt.v !== 1 && (receipt.v !== 2 || !Object.hasOwn(receipt, 'slash'))) || !isInputVersion(receipt.version)
		|| (record.gitInputs && record.gitInputs.attempt !== receipt.attempt)
		|| (record.gitContext && record.gitContext.attempt !== receipt.attempt)) { return false; }
	const main = record.attempts.filter(item => item.purpose === 'chat' && item.delegate === undefined);
	const attempt = main.find(item => item.sequence === receipt.attempt);
	if (!attempt?.scope || !attempt.textBytes || attempt.provider === 'extension') { return false; }
	// Only the first main call can use this proof, including its one built-in
	// stream_options compatibility retry. A follow-up can repeat the question.
	if (attempt !== main[0] && !(attempt === main[1] && main[0].provider === 'openai' && attempt.provider === 'openai'
		&& (main[0].status === 400 || main[0].status === 422))) { return false; }
	const index = record.sources.findIndex(source => source.kind === 'instruction');
	return index >= 0 && index === record.sources.findLastIndex(source => source.kind === 'instruction')
		&& record.sources[index].treatment === 'included' && attempt.scope.sources[index] === 'included'
		&& (receipt.v === 2 ? validSlashInput(receipt.slash, record, attempt) : !record.sources.some(source => source.kind === 'commands'));
}

function validGitInputs(receipt: GitInputReceipt, record: InputRecord): boolean {
	if (!record.baseline?.ok || !isGitInputReceipt(receipt)) { return false; }
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	if (!attempt?.scope || attempt.purpose !== 'chat' || attempt.delegate !== undefined) { return false; }
	if (receipt.versions.some(entry => entry.query.pdf) && (record.question?.attempt !== receipt.attempt
		|| (record.gitContext !== undefined && !isGitContextReceipt(record.gitContext, receipt.versions.length))
		|| !withinAttachmentBudget(record, attempt))) { return false; }
	const included = attempt.scope.sources;
	if (!record.sources.some((source, index) => source.kind === 'instruction' && source.treatment === 'included' && included[index] === 'included')) { return false; }
	let remaining = attempt.textBytes;
	return receipt.versions.every(({ variable, query }) => {
		const index = record.sources.findIndex(source => source.variable === variable);
		const source = record.sources[index];
		if (!source || source.root === undefined || source.resource === undefined || source.bytes === undefined || source.bytes > remaining
			|| index !== record.sources.findLastIndex(item => item.variable === variable)) { return false; }
		remaining -= source.bytes;
		if (query.pdf) {
			return !!source.bytes && !!source.pdfVersion && validPdfSource(source) && included[index] === source.treatment
				&& source.pdf?.range.start === query.pdf.start && source.pdf.range.end === query.pdf.end;
		}
		if (source.pdf !== undefined) { return false; }
		// Bind the exact scope at submission. A full version cannot vouch for
		// a prefix, or vice versa. Review separately checks this attempt's response.
		const treatment = query.prefixBytes === undefined ? 'included' : 'truncated';
		return included[index] === treatment && source.treatment === treatment
			&& (query.prefixBytes === undefined || query.prefixBytes === source.bytes)
			&& (query.range ? source.kind === 'selection' && source.line === query.range[0] && source.endLine === query.range[2]
				: source.kind === 'file' && source.line === undefined && source.endLine === undefined);
	});
}

function validGitContext(receipt: GitContextReceipt, record: InputRecord): boolean {
	const explicit = record.gitInputs;
	if (!record.baseline?.ok || !isGitContextReceipt(receipt, explicit?.versions.length)
		|| (explicit && explicit.attempt !== receipt.attempt)) { return false; }
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	if (!attempt?.scope || attempt.purpose !== 'chat' || attempt.delegate !== undefined || attempt.provider === 'extension') { return false; }
	const included = attempt.scope.sources;
	if (!record.sources.some((source, i) => source.kind === 'instruction' && source.treatment === 'included' && included[i] === 'included')) { return false; }
	let remaining = attempt.textBytes;
	for (const { variable } of explicit?.versions ?? []) {
		const bytes = record.sources.find(item => item.variable === variable)?.bytes;
		if (bytes === undefined) { return false; }
		remaining -= bytes;
	}
	const documents = new Set<number>();
	return receipt.versions.every(({ source: index, query }) => {
		const source = record.sources[index];
		if (!source || source.document === undefined || documents.has(source.document) || source.variable !== undefined
			|| source.identity === undefined || source.root === undefined || source.resource === undefined || included[index] !== source.treatment) { return false; }
		documents.add(source.document);
		if (query.cursor) {
			return record.question?.attempt === receipt.attempt && source.kind === 'editor' && source.treatment === 'path'
				&& source.line === query.cursor[0] && source.endLine === source.line && source.model !== undefined && source.version !== undefined
				&& source.bytes === undefined && source.disk === undefined && source.snippet === undefined
				&& record.sources.findLastIndex(item => item.kind === 'editor') === record.sources.findIndex(item => item.kind === 'editor');
		}
		if (!query.range || source.line !== query.range[0] || source.endLine !== query.range[2] || !source.bytes || source.bytes > remaining
			|| (source.treatment !== 'included' && !(source.kind === 'editor' && source.treatment === 'truncated'))) { return false; }
		remaining -= source.bytes;
		switch (source.kind) {
			case 'rules': return source.disk !== undefined && source.snippet === undefined;
			case 'editor': return source.model !== undefined && source.version !== undefined && source.snippet === undefined;
			case 'retrieval': return source.snippet !== undefined && source.model === undefined && source.disk === undefined && source.version === undefined;
			default: return false;
		}
	});
}

function validMemberRules(attempt: InputAttempt): boolean {
	const rules = attempt.memberRules;
	return !!rules && typeof rules === 'object' && !Array.isArray(rules) && Object.keys(rules).length === 2
		&& Object.hasOwn(rules, 'scope') && Object.hasOwn(rules, 'state') && ruleScopes.includes(rules.scope)
		&& !!attempt.memberTask && attempt.purpose === 'chat' && attempt.provider !== 'extension' && attempt.stage !== 'beforeSendFailed'
		&& (rules.state === 'unverified' || rules.state === 'included' && !!attempt.scope && !!attempt.textBytes && attempt.messages >= 2);
}

function validPauseUpdate(attempt: InputAttempt, sources: readonly InputSource[], limited: boolean): boolean {
	const update = attempt.pauseUpdate;
	if (update === undefined) { return true; }
	if (!update || attempt.delegate !== undefined && !attempt.memberTask || attempt.purpose !== 'chat' || attempt.stage === 'beforeSendFailed'
		|| typeof update !== 'object' || Array.isArray(update) || Object.keys(update).length !== 3
		|| !Object.hasOwn(update, 'first') || !Object.hasOwn(update, 'last') || !Object.hasOwn(update, 'state')
		|| !natural(update.first) || update.first < 1 || !natural(update.last) || update.last < update.first) { return false; }
	if (attempt.delegate === undefined) {
		let revision = 0;
		for (const [index, source] of sources.entries()) {
			if (source.kind !== 'supplement' || ++revision < update.first || revision > update.last) { continue; }
			if ((attempt.scope?.sources?.[index] === 'included') !== (update.state === 'included')) { return false; }
		}
		if (!limited && revision < update.last) { return false; }
	}
	return update.state === 'unverified' || update.state === 'included' && attempt.provider !== 'extension' && !!attempt.scope && !!attempt.textBytes
		&& attempt.messages > update.last - update.first + 1;
}

/** Task numbers explain a retained request. They never authorize a model
 * call or identify input sources. A long turn may have dropped its parent. */
function validActorAttempts(attempts: readonly InputAttempt[], limited: boolean): boolean {
	if (!attempts.some(item => item.memberTask !== undefined || item.memberChild !== undefined || item.pauseUpdate !== undefined)) { return true; }
	const dropped = limited && attempts[0].sequence > 1;
	const owners = new Map<number, string>();
	const delegates = new Map<string, number>();
	const providers = new Map<number, InputAttempt['provider']>();
	const connections = new Map<number, string>();
	const supplements = new Map<number, NonNullable<InputAttempt['pauseUpdate']>>();
	for (const { delegate, memberTask, memberChild, provider, sessionReading, memberConnection, pauseUpdate } of attempts) {
		if (pauseUpdate) {
			const actor = delegate ?? 0;
			const previous = supplements.get(actor);
			// A compatibility retry checks the same batch against a fresh body.
			if (previous && pauseUpdate.first <= previous.last
				&& (pauseUpdate.first !== previous.first || pauseUpdate.last !== previous.last)) { return false; }
			supplements.set(actor, pauseUpdate);
		}
		if (delegate === undefined) {
			if (memberTask !== undefined || memberChild !== undefined) { return false; }
			continue;
		}
		if (memberTask !== undefined && (!natural(memberTask) || !memberTask)
			|| memberChild !== undefined && (!natural(memberChild) || !memberChild || memberTask === undefined)) { return false; }
		const key = memberTask === undefined ? '' : memberTask + '/' + (memberChild ?? 0);
		if (owners.has(delegate) && owners.get(delegate) !== key) { return false; }
		owners.set(delegate, key);
		if (memberTask === undefined) { continue; }
		if (memberConnection !== undefined) {
			if (connections.has(memberTask) && connections.get(memberTask) !== memberConnection) { return false; }
			connections.set(memberTask, memberConnection);
		}
		if (sessionReading || provider === 'extension'
			|| providers.has(memberTask) && providers.get(memberTask) !== provider
			|| delegates.has(key) && delegates.get(key) !== delegate) { return false; }
		const parent = delegates.get(memberTask + '/0');
		if (memberChild !== undefined && (parent === undefined ? !dropped : parent >= delegate)) { return false; }
		providers.set(memberTask, provider);
		delegates.set(key, delegate);
	}
	return true;
}

/** History may be imported, edited externally, or produced by another version. */
export function readInputRecord(value: unknown, sessionId: string, requestId: string): InputRecord | undefined {
	const record = value as Partial<InputRecord> | undefined;
	if (!record || record.v !== 1 || typeof record.limited !== 'boolean' || record.session !== hash(sessionId) || record.request !== hash(requestId)
		|| (record.cancelled !== undefined && typeof record.cancelled !== 'boolean')
		|| (record.readOnlyEligible !== undefined && typeof record.readOnlyEligible !== 'boolean')
		|| (record.baseline !== undefined && !isTurnBaseline(record.baseline))
		|| (record.sessionRead !== undefined && !validReadReceipt(record.sessionRead))
		|| (record.project !== undefined && (!record.project || Object.keys(record.project).length !== 5
			|| !Number.isSafeInteger(record.project.root) || !Number.isSafeInteger(record.project.model)
			|| ![0, 1].includes(record.project.version) || !['project', 'user', 'fallback'].includes(record.project.source)
			|| !natural(record.project.disabled) || record.project.disabled > 128))
		|| (record.retryOf !== undefined && !Number.isSafeInteger(record.retryOf))
		|| (record.stopped !== undefined && (!record.cancelled || !record.stopped || Object.keys(record.stopped).length !== (record.stopped.deletedFiles === undefined ? 2 : 3)
			|| (record.stopped.deletedFiles !== undefined && !natural(record.stopped.deletedFiles))
			|| !natural(record.stopped.diskFiles) || !natural(record.stopped.editorFiles)))
		|| !Array.isArray(record.sources) || record.sources.length > maxSources
		|| !Array.isArray(record.attempts) || record.attempts.length > maxAttempts) { return undefined; }
	for (const source of record.sources) {
		if (!source || !sourceKinds.includes(source.kind) || !['included', 'path', 'truncated', 'omitted', 'summary'].includes(source.treatment)
			|| (source.globalRule !== undefined && !validGlobalRuleSource(source))
			|| (source.sessionRule !== undefined && (source.kind !== 'rules' || source.treatment !== 'included' || source.sessionRule !== true
				|| Object.entries(source).some(([key, field]) => field !== undefined && !['kind', 'treatment', 'sessionRule', 'bytes'].includes(key))))
			|| ((source.pdf !== undefined || source.pdfVersion !== undefined) && !validPdfSource(source))
			|| (source.projectId !== undefined && (source.kind !== 'projectMemory' || typeof source.projectId !== 'string' || !/^[a-f0-9]{64}$/.test(source.projectId)))
			|| (source.storeId !== undefined && (!source.projectId || !isInputVersion(source.storeId)))
			|| (source.kind === 'extensionTool' ? !isToolProviderReceipt(source.provider) : source.provider !== undefined)
			|| (source.skill !== undefined && (source.kind !== 'skill' || !isSkillReceipt(source.skill)))
			|| [source.variable, source.document, source.line, source.endLine, source.version, source.count, source.bytes].some(n => n !== undefined && !natural(n))
			|| (source.document !== undefined && (source.document >= maxSources || source.variable !== undefined || !['editor', 'retrieval', 'rules'].includes(source.kind)))
			|| source.line === 0 || (source.endLine !== undefined && (source.line === undefined || source.endLine < source.line))
			|| [source.identity, source.root, source.resource, source.model, source.disk, source.snippet].some(n => n !== undefined && !Number.isSafeInteger(n))
			|| (source.disk !== undefined && (source.version !== undefined || source.model !== undefined))) { return undefined; }
	}
	let lastSequence = 0;
	for (const attempt of record.attempts) {
		const summary = attempt?.compaction;
		if (summary !== undefined && (!summary || attempt.purpose !== 'chat'
			|| ![summary.compressedMessages, summary.retainedHistoryMessages, summary.retainedToolMessages,
				summary.retainedSystemMessages, summary.summaryPasses].every(natural)
			|| summary.compressedMessages < 1 || summary.summaryPasses < 1 || ![0, 1].includes(summary.retainedCurrentUser))) { return undefined; }
		if (!attempt || !['chat', 'summary'].includes(attempt.purpose) || (attempt.provider === 'extension' ? !isStudioLLMKey(attempt.extensionKey) : !['openai', 'anthropic'].includes(attempt.provider) || attempt.extensionKey !== undefined)
			|| (attempt.sessionReading !== undefined && (attempt.sessionReading !== true || attempt.purpose !== 'summary'))
			|| !['beforeSendFailed', 'submitted', 'response', 'transportFailed'].includes(attempt.stage)
			|| ![attempt.sequence, attempt.messages, attempt.textBytes, attempt.images, attempt.toolResults, attempt.tools].every(natural)
			|| (attempt.delegate !== undefined && (!natural(attempt.delegate) || attempt.delegate === 0))
			|| !validPauseUpdate(attempt, record.sources, record.limited)
			|| (attempt.memberRules !== undefined && !validMemberRules(attempt))
			|| (attempt.sharedRules !== undefined && (!attempt.memberTask || attempt.purpose !== 'chat' || attempt.stage === 'beforeSendFailed'
				|| (attempt.sharedRules === 'included' ? !attempt.scope || !attempt.textBytes || attempt.messages < 2 : attempt.sharedRules !== 'unverified')))
			|| (attempt.memberConnection !== undefined && (!record.baseline?.ok || record.retryOf !== undefined || !attempt.memberTask
				|| attempt.purpose !== 'chat' || !attempt.scope || !attempt.budget || !isInputVersion(attempt.memberConnection)))
			|| (attempt.memberTools !== undefined && (!attempt.memberConnection || attempt.stage === 'beforeSendFailed' || !validMemberTools(attempt.memberTools, attempt.tools)))
			|| attempt.sequence <= lastSequence || (attempt.cancelled !== undefined && typeof attempt.cancelled !== 'boolean')
			|| (attempt.budget !== undefined && !validBudget(attempt.purpose, attempt.budget))
			|| (attempt.scope !== undefined && !validScope(attempt, attempt.scope, record.sources))
			|| (attempt.stage === 'response' && attempt.provider !== 'extension'
				? !natural(attempt.status) || attempt.status! < 100 || attempt.status! > 599
				: attempt.status !== undefined)) { return undefined; }
		lastSequence = attempt.sequence;
	}
	if (!validActorAttempts(record.attempts, record.limited)) { return undefined; }
	if (record.gitInputs !== undefined && !validGitInputs(record.gitInputs, record as InputRecord)) { return undefined; }
	if (record.gitContext !== undefined && !validGitContext(record.gitContext, record as InputRecord)) { return undefined; }
	if (record.question !== undefined && !validQuestion(record.question, record as InputRecord)) { return undefined; }
	if (record.historyInput !== undefined && !validHistoryInput(record.historyInput, record as InputRecord)) { return undefined; }
	if (record.inlineInputs !== undefined && !validInlineInputs(record.inlineInputs, record as InputRecord)) { return undefined; }
	if (record.projectMemory !== undefined && !validProjectMemory(record.projectMemory, record as InputRecord)) { return undefined; }
	if (record.projectTemplate !== undefined && !validProjectTemplate(record.projectTemplate, record as InputRecord)) { return undefined; }
	if (record.userMemory !== undefined && !validUserMemory(record.userMemory, record as InputRecord)) { return undefined; }
	if (record.localRules !== undefined && !validLocalRules(record.localRules, record as InputRecord)) { return undefined; }
	if (record.personalRule !== undefined && !validPersonalRule(record.personalRule, record as InputRecord)) { return undefined; }
	if (record.sessionRule !== undefined && !validSessionRule(record.sessionRule, record as InputRecord)) { return undefined; }
	if (record.rootRule !== undefined && !validRootRule(record.rootRule, record as InputRecord)) { return undefined; }
	if (record.projectSettings !== undefined && !validProjectSettings(record.projectSettings, record as InputRecord)) { return undefined; }
	if (record.projectSkills !== undefined && !validProjectSkills(record.projectSkills, record as InputRecord)) { return undefined; }
	if (record.modelInput !== undefined && !validModelInput(record.modelInput, record as InputRecord)) { return undefined; }
	if (record.toolPolicy !== undefined && !validToolPolicy(record.toolPolicy, record as InputRecord)) { return undefined; }
	if (record.sessionVersion !== undefined && (!record.sessionRead || !canRecordSessionVersion(record as InputRecord)
		|| !isSessionInputVersion(record.sessionVersion, record.sessionRead))) { return undefined; }
	return record as InputRecord;
}
