/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentSession, AgentStep, DiffHunk } from './aiTypes.js';
import { auditKey } from './toolAudit.js';

interface AgentRunIdentity {
	readonly runId: string;
	readonly chatSessionId?: string;
	readonly requestId?: string;
}

export type AgentRunStatus = 'success' | 'failed' | 'cancelled' | 'partial' | 'unknown';
const controlStates = ['running', 'pausing', 'paused', 'waiting_for_approval', 'stopping'] as const;
export type AgentRunControlState = typeof controlStates[number];
type Control = { state: AgentRunControlState; revision: number; readOnly: boolean };
export type AgentRunStep = Readonly<Pick<AgentStep, 'stepNumber' | 'type' | 'timestamp' | 'toolName' | 'toolCallId' | 'toolUseStep' | 'outcome' | 'code' | 'isRetry'>>;
export type AgentRunError = Pick<AgentRunStep, 'stepNumber' | 'outcome' | 'code' | 'toolCallId'> & { readonly type: 'error' | 'tool_result' };
type Usage = Readonly<NonNullable<AgentSession['usage']>>;

export interface AgentRunAttempt {
	/** Sequence number of the matching input attempt, including transport retries. */
	readonly index: number;
	readonly phase: 'sent' | 'received' | 'failed' | 'cancelled';
}

export interface AgentRunChange {
	readonly id: string;
	readonly kind?: DiffHunk['kind'];
	readonly origin?: DiffHunk['origin'];
	readonly editorOnly: boolean;
	readonly toolCallId?: string;
}

export interface AgentRunResult extends AgentRunIdentity {
	readonly version: 1;
	readonly status: AgentRunStatus;
	readonly ended: boolean;
	readonly cancellationRequested: boolean;
	readonly finalMessage: string | null;
	readonly plan: string | null;
	readonly changedFiles: readonly { readonly fileKey: string; readonly changes: readonly AgentRunChange[] }[];
	readonly steps: readonly AgentRunStep[];
	readonly errors: readonly AgentRunError[];
	readonly attempts: readonly AgentRunAttempt[];
	readonly usage: Usage | null;
	readonly timeline: readonly AgentRunTimelineEvent[];
}

export type ToolProgressValue = { phase: 'reading' | 'running' | 'committed' } | { phase: 'lines'; count: number };
export type AgentToolProgress = Readonly<{ type: 'toolProgress'; toolCallId: string; stepNumber: number } & ToolProgressValue>;

type EventData =
	| AgentToolProgress
	| ({ type: 'control' } & Control)
	| { type: 'answerDelta'; count: number }
	| { type: 'step'; step: AgentRunStep; planKey?: string }
	| { type: 'change'; fileKey: string; change: AgentRunChange }
	| ({ type: 'attempt'; revision?: number } & AgentRunAttempt)
	| { type: 'usage'; totals: Usage }
	| { type: 'cancelRequested' }
	| { type: 'finished'; status: AgentRunStatus; answerKey?: string; turnIndex?: number };

export type AgentRunEvent = Readonly<EventData & { seq: number }>;

/** A presentation-safe projection. The final event carries the reconciled
 * status, and neither answer nor plan reference keys become UI content. */
export type AgentRunTimelineEvent = Readonly<{ seq: number } & (
	| Exclude<EventData, { type: 'step' | 'finished' }>
	| { type: 'step'; step: AgentRunStep }
	| { type: 'finished'; status: AgentRunStatus }
)>;

export interface AgentRunArchive extends AgentRunIdentity {
	readonly version: 1;
	readonly events: readonly AgentRunEvent[];
}

type Session = Omit<AgentSession, 'runArchive'> & { requestId?: string; runArchive?: unknown };
type Source = Pick<Session, 'steps' | 'turns'> & Partial<Pick<Session, 'sessionId' | 'chatSessionId' | 'requestId'>>;

const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const key = (value: unknown): value is string => text(value) && /^[0-9a-f]{40}$/.test(value);
const validUsage = (usage?: Usage | null): usage is Usage => !!usage && natural(usage.inputTokens) && natural(usage.outputTokens);

function validControl(value: Control): boolean {
	return controlStates.includes(value.state) && natural(value.revision) && typeof value.readOnly === 'boolean';
}

function controlChanged(previous: Control | undefined, next: Control, cancelling: boolean): boolean {
	if (cancelling && next.state !== 'stopping') { return false; }
	if (!previous) { return true; }
	if (previous.state === 'stopping' || previous.revision > next.revision || previous.readOnly && !next.readOnly) { return false; }
	return previous.state !== next.state || previous.revision !== next.revision || previous.readOnly !== next.readOnly;
}

function acceptsDelta(control: Control | undefined, cancelling: boolean): boolean {
	return !cancelling && (!control || control.state === 'running' || control.state === 'pausing');
}

function identity({ runId, requestId, chatSessionId }: AgentRunIdentity): AgentRunIdentity {
	return { runId: text(runId) ? runId : '', ...(text(requestId) && { requestId }), ...(text(chatSessionId) && { chatSessionId }) };
}

// Explicit projections are also used when reading persisted events. A step may
// carry the entire instruction, a tool response or a local file's contents.
function summarizeStep(step: AgentRunStep & { isError?: boolean }): AgentRunStep | undefined {
	if (!step || !natural(step.stepNumber) || !natural(step.timestamp)
		|| !['thought', 'tool_use', 'tool_result', 'plan', 'error'].includes(step.type)) { return undefined; }
	const { stepNumber, type, timestamp, toolName, toolCallId, toolUseStep, code } = step;
	if (toolUseStep !== undefined && (type !== 'tool_result' || !natural(toolUseStep) || toolUseStep >= stepNumber)) { return undefined; }
	const tool = type === 'tool_use' || type === 'tool_result';
	const outcome = step.outcome ?? (step.isError === true ? 'error' : undefined);
	return Object.freeze({
		stepNumber, type, timestamp,
		...(tool && text(toolName) && { toolName }),
		...(tool && text(toolCallId) && { toolCallId }),
		...(toolUseStep !== undefined && { toolUseStep }),
		...(outcome && ['success', 'error', 'denied', 'cancelled'].includes(outcome) && { outcome }),
		...(step.isRetry === true && { isRetry: true }),
		...((code === 'studio.commandNotRun' || code === 'studio.modelConnection') && { code }),
	});
}

function summarizeChange(change: AgentRunChange): AgentRunChange {
	const { id, kind, origin, toolCallId } = change;
	return Object.freeze({
		id, editorOnly: change.editorOnly === true,
		...(kind && ['edit', 'write', 'create', 'delete'].includes(kind) && { kind }),
		...(origin && ['tool', 'delegate', 'command'].includes(origin) && { origin }),
		...(text(toolCallId) && { toolCallId }),
	});
}

/** New results point at an exact start. Only older records need a FIFO lookup. */
export class OpenToolSteps<T extends AgentRunStep = AgentRunStep> {
	private readonly pending = new Map<number, { step: T; phase?: ToolProgressValue['phase'] }>();

	accept(step: T): T | undefined {
		if (!step.toolCallId) { return undefined; }
		if (step.type === 'tool_use') {
			this.pending.set(step.stepNumber, { step });
		} else if (step.type === 'tool_result') {
			const start = step.toolUseStep !== undefined ? this.pending.get(step.toolUseStep)?.step
				: Array.from(this.pending.values()).find(item => item.step.toolCallId === step.toolCallId && (!step.toolName || item.step.toolName === step.toolName))?.step;
			if (start && start.toolCallId === step.toolCallId && (!step.toolName || start.toolName === step.toolName)) {
				this.pending.delete(start.stepNumber);
				return start;
			}
		}
		return undefined;
	}

	/** Limit each operation to two distinct milestones. Project fields again
	 * when replaying so a stored event can never inject a path or tool output. */
	progress(stepNumber: number, toolCallId: string, value: ToolProgressValue): AgentToolProgress | undefined {
		const pending = this.pending.get(stepNumber);
		if (!pending || pending.step.toolCallId !== toolCallId) { return undefined; }
		const { phase } = value;
		const name = pending.step.toolName;
		const base = { type: 'toolProgress' as const, stepNumber, toolCallId };
		if (phase === 'lines' && pending.phase === 'reading' && natural(value.count)) {
			pending.phase = phase;
			return { ...base, phase, count: value.count };
		}
		if ((phase === 'reading' && name === 'read_file' && !pending.phase)
			|| (phase === 'running' && name !== 'read_file' && !pending.phase)
			|| (phase === 'committed' && pending.phase === 'running' && name && ['edit_file', 'write_file', 'delete_file', 'NotebookEdit', 'run_command'].includes(name))) {
			pending.phase = phase;
			return { ...base, phase };
		}
		return undefined;
	}
}

/** One writer per execution. Plans and answers remain in their original step
 * and turn. The keys detect stale references, never authorize an operation. */
export class AgentRunJournal {
	private readonly owner: AgentRunIdentity;
	private readonly events: AgentRunEvent[] = [];
	private readonly recorded = new Set<string>();
	private readonly tools = new OpenToolSteps();
	private answer: string | null = null;
	private plan: string | null = null;
	private currentControl?: Control;
	private sentRevision = 0;
	private pendingCharacters = 0;

	constructor(owner: AgentRunIdentity) { this.owner = identity(owner); }

	get ended(): boolean { return this.recorded.has('finished'); }

	private append(id: string | undefined, data: EventData): boolean {
		if (this.ended || id && this.recorded.has(id)) { return false; }
		if (id) { this.recorded.add(id); }
		if (this.pendingCharacters) {
			this.events.push(this.delta());
			this.pendingCharacters = 0;
		}
		this.events.push(Object.freeze({ seq: this.events.length + 1, ...data }));
		return true;
	}

	control(state: AgentRunControlState, revision: number, readOnly: boolean): void {
		const next = { state, revision, readOnly };
		if (validControl(next) && controlChanged(this.currentControl, next, this.recorded.has('cancelRequested'))
			&& this.append(undefined, { type: 'control', ...next })) { this.currentControl = next; }
	}

	/** Count UTF-16 code units, not text. A long contiguous stream consumes
	 * one sequence slot, even across repeated partial snapshots. */
	answerDelta(count: number): void {
		if (this.ended || !natural(count) || !acceptsDelta(this.currentControl, this.recorded.has('cancelRequested'))) { return; }
		this.pendingCharacters = Math.min(Number.MAX_SAFE_INTEGER, this.pendingCharacters + count);
	}

	private delta(): AgentRunEvent {
		return Object.freeze({ type: 'answerDelta', seq: this.events.length + 1, count: this.pendingCharacters });
	}

	step(value: AgentStep): void {
		const step = summarizeStep(value);
		if (!step) { return; }
		const plan = step.type === 'plan' && text(value.content) ? value.content : null;
		if (this.append('step:' + step.stepNumber, { type: 'step', step, ...(plan && { planKey: auditKey(plan) }) })) {
			this.tools.accept(step);
			if (step.type === 'plan') { this.plan = plan; }
		}
	}

	toolProgress(stepNumber: number, toolCallId: string, value: ToolProgressValue): AgentToolProgress | undefined {
		if (this.ended || !acceptsDelta(this.currentControl, this.recorded.has('cancelRequested'))) { return undefined; }
		const progress = this.tools.progress(stepNumber, toolCallId, value);
		return progress && this.append(undefined, progress) ? Object.freeze(progress) : undefined;
	}

	get toolProgressEvents(): readonly AgentToolProgress[] {
		return this.events.filter(event => event.type === 'toolProgress');
	}

	change(hunk: DiffHunk, toolCallId?: string): void {
		if (!text(hunk.id) || !text(hunk.filePath)) { return; }
		const change = summarizeChange({ id: hunk.id, kind: hunk.kind, origin: hunk.origin, editorOnly: !!hunk.editorModel, toolCallId });
		this.append('change:' + hunk.id, { type: 'change', fileKey: auditKey(hunk.filePath), change });
	}

	/** null marks delegate or summary traffic. Neither consumes the next
	 * verified main-chat supplement, nor does a failed pre-send attempt. */
	attempt(index: number, phase: AgentRunAttempt['phase'], revision: number | null = this.currentControl?.revision ?? 0): void {
		if (!natural(index)) { return; }
		const mark = phase === 'sent' && revision !== null && natural(revision) && revision > this.sentRevision
			&& revision === this.currentControl?.revision && this.currentControl.state === 'running' && !this.recorded.has('cancelRequested');
		if (this.append('attempt:' + index + ':' + phase, { type: 'attempt', index, phase, ...(mark && { revision }) }) && mark) {
			this.sentRevision = revision;
		}
	}

	/** Provider totals are cumulative for this run. Never add snapshots on replay. */
	usage(totals: Usage): void {
		if (!validUsage(totals)) { return; }
		const { inputTokens, outputTokens } = totals;
		this.append(undefined, { type: 'usage', totals: Object.freeze({ inputTokens, outputTokens }) });
	}

	cancelRequested(): void { this.append('cancelRequested', { type: 'cancelRequested' }); }

	finish(status: AgentRunStatus, finalMessage?: string | null, turnIndex?: number): void {
		const answer = finalMessage?.trim() ? finalMessage : null;
		if (this.append('finished', {
			type: 'finished', status, ...(answer && { answerKey: auditKey(answer) }),
			...(answer && turnIndex !== undefined && natural(turnIndex) && { turnIndex }),
		})) { this.answer = answer; }
	}

	archive(): AgentRunArchive {
		const events = this.events.slice();
		if (this.pendingCharacters) { events.push(this.delta()); }
		return { version: 1, ...this.owner, events };
	}

	result(): AgentRunResult {
		return { ...replayAgentRun(this.archive()), plan: this.plan, finalMessage: this.answer };
	}
}

function answerFor(source: Source | undefined, requestId: string | undefined, end: Extract<AgentRunEvent, { type: 'finished' }>): string | null {
	if (!key(end.answerKey) || !Array.isArray(source?.turns)) { return null; }
	const turns = source.turns;
	let turn = end.turnIndex !== undefined && natural(end.turnIndex) ? turns[end.turnIndex] : undefined;
	if (requestId && turn?.requestId !== requestId) {
		const matches = turns.filter(item => item?.requestId === requestId);
		turn = matches.length === 1 ? matches[0] : undefined;
	}
	return turn && turn.requestId === requestId && text(turn.assistantMessage) && auditKey(turn.assistantMessage) === end.answerKey
		? turn.assistantMessage : null;
}

/** Read only. Repeated page anchors, steps, hunks and terminal events cannot
 * re-apply a tool or append a second answer. Missing events leave an open run. */
export function replayAgentRun(archive: AgentRunArchive, source?: Source): AgentRunResult {
	const owner = identity(archive);
	if (source && (source.sessionId !== undefined && source.sessionId !== owner.runId
		|| source.chatSessionId !== undefined && source.chatSessionId !== owner.chatSessionId
		|| source.requestId !== undefined && source.requestId !== owner.requestId)) {
		source = undefined;
	}
	const steps: AgentRunStep[] = [];
	const errors: AgentRunError[] = [];
	const attempts: AgentRunAttempt[] = [];
	const timeline: AgentRunTimelineEvent[] = [];
	const files = new Map<string, AgentRunChange[]>();
	const seenSteps = new Set<number>();
	const tools = new OpenToolSteps();
	const seenHunks = new Set<string>();
	const seenAttempts = new Set<string>();
	let status: AgentRunStatus = 'unknown';
	let ended = false;
	let cancellationRequested = false;
	let control: Control | undefined;
	let sentRevision = 0;
	let plan: string | null = null;
	let planStep: number | undefined;
	let planKey: string | undefined;
	let finalMessage: string | null = null;
	let usage: Usage | null = null;
	let seq = 0;
	const events: AgentRunEvent[] = archive.version === 1 && Array.isArray(archive.events)
		? archive.events.filter(event => event && natural(event.seq)) : [];
	// A partial page can end in an unsealed batch. Its longer copy wins at
	// the same anchor regardless of which page arrived first.
	events.sort((a, b) => a.seq - b.seq || (a.type === 'answerDelta' && b.type === 'answerDelta'
		&& natural(a.count) && natural(b.count) ? b.count - a.count : 0));
	replay: for (const event of events) {
		if (ended || event.seq > seq + 1) { break; }
		if (event.seq <= seq) { continue; }
		seq = event.seq;
		switch (event.type) {
			case 'control': {
				if (!validControl(event)) { break replay; }
				if (!controlChanged(control, event, cancellationRequested)) { break; }
				control = { state: event.state, revision: event.revision, readOnly: event.readOnly };
				timeline.push({ seq, type: 'control', ...control });
				break;
			}
			case 'answerDelta':
				if (!natural(event.count) || !event.count) { break replay; }
				if (acceptsDelta(control, cancellationRequested)) { timeline.push({ seq, type: 'answerDelta', count: event.count }); }
				break;
			case 'toolProgress': {
				if (!acceptsDelta(control, cancellationRequested)) { break; }
				const progress = tools.progress(event.stepNumber, event.toolCallId, event);
				if (progress) { timeline.push({ seq, ...progress }); }
				break;
			}
			case 'step': {
				const step = summarizeStep(event.step);
				if (!step) { break replay; }
				if (seenSteps.has(step.stepNumber)) { break; }
				seenSteps.add(step.stepNumber);
				tools.accept(step);
				steps.push(step);
				timeline.push({ seq, type: 'step', step });
				const { type, stepNumber, toolCallId, outcome, code } = step;
				if (type === 'plan') {
					planStep = stepNumber;
					planKey = event.planKey;
				}
				if (type === 'error' || type === 'tool_result' && outcome && outcome !== 'success') {
					errors.push({ type, stepNumber, ...(outcome && { outcome }), ...(code && { code }), ...(toolCallId && { toolCallId }) });
				}
				break;
			}
			case 'change': {
				if (!key(event.fileKey) || !text(event.change?.id) || typeof event.change.editorOnly !== 'boolean') { break replay; }
				if (seenHunks.has(event.change.id)) { break; }
				seenHunks.add(event.change.id);
				const changes = files.get(event.fileKey) ?? [];
				const change = summarizeChange(event.change);
				changes.push(change);
				files.set(event.fileKey, changes);
				timeline.push({ seq, type: 'change', fileKey: event.fileKey, change });
				break;
			}
			case 'attempt': {
				const { index, phase, revision } = event;
				if (!natural(index) || !['sent', 'received', 'failed', 'cancelled'].includes(phase)
					|| revision !== undefined && !natural(revision)) { break replay; }
				const id = index + ':' + phase;
				if (!seenAttempts.has(id)) {
					seenAttempts.add(id);
					attempts.push({ index, phase });
					const mark = phase === 'sent' && revision !== undefined && revision > sentRevision
						&& revision === control?.revision && control.state === 'running' && !cancellationRequested;
					timeline.push({ seq, type: 'attempt', index, phase, ...(mark && { revision }) });
					if (mark) { sentRevision = revision; }
				}
				break;
			}
			case 'cancelRequested':
				if (!cancellationRequested) { timeline.push({ seq, type: 'cancelRequested' }); }
				cancellationRequested = true;
				break;
			case 'usage':
				if (!validUsage(event.totals)) { break replay; }
				usage = { inputTokens: event.totals.inputTokens, outputTokens: event.totals.outputTokens };
				timeline.push({ seq, type: 'usage', totals: usage });
				break;
			case 'finished':
				if (!['success', 'failed', 'partial', 'cancelled', 'unknown'].includes(event.status)
					|| event.answerKey !== undefined && !key(event.answerKey)
					|| event.turnIndex !== undefined && !natural(event.turnIndex)) { break replay; }
				ended = true;
				finalMessage = answerFor(source, owner.requestId, event);
				status = event.status;
				if (status === 'success' && !key(event.answerKey)) { status = 'failed'; }
				if ((status === 'success' && errors.length) || (status === 'failed' && files.size)) { status = 'partial'; }
				timeline.push({ seq, type: 'finished', status });
				break;
			default: break replay;
		}
	}
	if (planStep !== undefined && key(planKey) && Array.isArray(source?.steps)) {
		const stored = source.steps.find(item => item?.stepNumber === planStep && item.type === 'plan');
		if (stored && text(stored.content) && auditKey(stored.content) === planKey) { plan = stored.content; }
	}
	return {
		version: 1, ...owner, status, ended, cancellationRequested, finalMessage, plan, usage, steps, errors, attempts, timeline,
		changedFiles: Array.from(files, ([fileKey, changes]) => ({ fileKey, changes })),
	};
}

/** Full pre-v1 sessions include the conversation history. A prior turn can
 * contain exactly the same question, even when this run never got an answer. */
export function readAgentRun(session: Session): AgentRunResult {
	const { sessionId: runId, requestId, chatSessionId, runArchive } = session;
	const journal = new AgentRunJournal({ runId, requestId, chatSessionId });
	if (runArchive !== undefined) {
		const archive = runArchive as AgentRunArchive;
		if (!archive || archive.version !== 1 || archive.runId !== runId || archive.chatSessionId !== chatSessionId
			|| requestId !== undefined && archive.requestId !== requestId || !Array.isArray(archive.events)) {
			return journal.result();
		}
		return replayAgentRun(archive, session);
	}
	if (Array.isArray(session.steps)) { for (const step of session.steps) { journal.step(step); } }
	if (validUsage(session.usage)) { journal.usage(session.usage); }
	if (session.status === 'error') { journal.finish('failed'); }
	if (session.status !== 'stopped') { return journal.result(); }
	const turns = Array.isArray(session.turns) ? session.turns : [];
	// Reloading history used to assign fresh timestamps before the first step.
	// A matching question from that history is not the answer to this run.
	const lastStep = Array.isArray(session.steps) ? session.steps.at(-1) : undefined;
	const matches = turns.filter(turn => {
		if (!turn || !text(turn.assistantMessage)) { return false; }
		if (requestId) { return turn.requestId === requestId; }
		return text(session.instruction) && turn.userMessage === session.instruction && natural(turn.timestamp)
			&& natural(session.startedAt) && session.startedAt > 0 && turn.timestamp >= session.startedAt
			&& natural(session.endedAt) && turn.timestamp <= session.endedAt && (!lastStep || turn.timestamp >= lastStep.timestamp);
	});
	const last = matches.length === 1 && (requestId || matches[0] === turns.at(-1)) ? matches[0] : undefined;
	// Older 'stopped' conflated cancellation, plan rejection and completion.
	journal.finish('unknown', last?.assistantMessage);
	return { ...journal.result(), ...(!requestId && text(last?.requestId) && { requestId: last.requestId }) };
}
