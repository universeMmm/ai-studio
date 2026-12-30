/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../base/common/objects.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { compareAttempts, isAttemptBaseline, isAttemptInputPair, sameSnapshot, type AttemptComparison, type AttemptEvidence, type AttemptInputs, type AttemptSide } from './attemptComparison.js';
import type { TurnBaseline } from './turnBaseline.js';

type Baseline = Extract<TurnBaseline, { ok: true }>;
type Binding = { readonly start: Baseline; readonly inputs: AttemptInputs };
export interface AttemptPlan {
	readonly source: Baseline;
	/** Host digest covering canonical target URIs, identities, disk/editor versions and grant lifetime. */
	readonly targetRevision: string;
	readonly command: string;
	readonly A: Binding;
	readonly B: Binding;
}

export interface AttemptRun extends Binding {
	readonly sessionId: string;
	/** Unique approval scope. Never reuse an external-effect approval from another run. */
	readonly runId: string;
	readonly side: AttemptSide;
	readonly source: Baseline;
	readonly targetRevision: string;
	readonly command: string;
}

type Location = {
	readonly runId: string;
	/** Fresh directory observation. The patch digest alone cannot reveal new excluded files. */
	readonly baseline: TurnBaseline;
	readonly permissions: string;
	readonly currentRevision: string;
};
export interface AttemptInspection {
	readonly source: TurnBaseline;
	readonly targetRevision: string;
	readonly target: AttemptEvidence['target'];
	/** Trusted observation: every input, ID, mode and index entry is still
	 * identical. Only contents of the single authorized target may differ. */
	readonly onlyTargetEdited?: true;
	readonly A: Location;
	readonly B: Location;
}

export interface AttemptPreview {
	readonly id: string;
	readonly requiresReview?: 'dirty' | 'changed';
	readonly side: AttemptSide;
}

export interface AttemptProposal extends AttemptPreview {
	readonly run: AttemptRun;
	readonly patchRevision: string;
	readonly files: AttemptEvidence['files'];
}

type CommitResult = 'applied' | 'conflict' | 'incomplete';
type UndoResult = 'undone' | 'conflict' | 'incomplete';
export interface AttemptSessionHost {
	/** Atomically lease the main task slot shared with regular tasks and other comparisons. */
	tryAcquire(): (() => void) | undefined;
	/** Recheck the live source, isolated start, model, inputs and independent grant before execution. */
	authorize(run: AttemptRun, signal: AbortSignal): Promise<boolean>;
	/** Settle only once tools, approvals and in-flight effects have drained. */
	run(run: AttemptRun, signal: AbortSignal): Promise<{ runId: string; evidence: AttemptEvidence }>;
	/** Resolve current versions and authority for these exact runs, without reactivating their execution grants. */
	inspect(runs: Readonly<Record<AttemptSide, AttemptRun>>): Promise<AttemptInspection>;
	/** Present only this proposal. Success means the user confirmed this exact preview. */
	confirmPreview(proposal: AttemptProposal, signal: AbortSignal): Promise<boolean>;
	/** Revalidate identity, editor state, permissions and expected versions inside the protected write.
	 * Return conflict only if nothing was written. Unknown or partial effects must be incomplete. */
	apply(proposal: AttemptProposal): Promise<CommitResult>;
	/** Never fall back to apply. The user must confirm a new diff based on
	 * the live file or draft, with version checks inside the write. */
	reviewAndApply?(proposal: AttemptProposal): Promise<CommitResult>;
	/** Restore only the actual bytes written by apply, under the same protected version checks.
	 * A conflict means no effects. Never retry an indeterminate restore. */
	undo?(proposal: AttemptProposal): Promise<UndoResult>;
}

const digest = (value: string) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function validate(plan: AttemptPlan): boolean {
	const { source, A, B } = plan;
	if (!isAttemptBaseline(source) || !digest(plan.targetRevision) || !digest(plan.command)) { return false; }
	for (const { start } of [A, B]) {
		if (!isAttemptBaseline(start) || !sameSnapshot(start, source)) { return false; }
	}
	return new Set([source.repository, A.start.repository, B.start.repository]).size === 3
		&& isAttemptInputPair(A.inputs, B.inputs);
}

type RunResult = AttemptEvidence['status'] | 'busy' | 'blocked' | 'failed';
type RecordEntry = { run: AttemptRun; evidence: AttemptEvidence };

/** One process-local session per pair. No command execution, filesystem access,
 * serialized approvals or automatic retry of an uncertain write. */
export class AttemptSession {
	readonly id = generateUuid();
	private readonly plan: AttemptPlan;
	private readonly records: Partial<Record<AttemptSide, RecordEntry>> = {};
	private next: AttemptSide | undefined = 'A';
	private running?: { run: AttemptRun; controller: AbortController };
	private busy = false;
	private closed = false;
	private choice?: AttemptSide;
	private generation = 0;
	private compared?: Readonly<Record<AttemptSide, TurnBaseline>>;
	private confirmation?: AbortController;
	private ticket?: AttemptProposal;
	private outcome?: { side: AttemptSide; status: 'applying' | 'applied' | 'incomplete' | 'undone' };
	private applied?: AttemptProposal;

	constructor(plan: AttemptPlan, private readonly host: AttemptSessionHost) {
		this.plan = structuredClone(plan);
		if (!validate(this.plan)) { throw new Error('Invalid attempt comparison plan'); }
	}

	get active() { return this.running && { side: this.running.run.side, runId: this.running.run.runId }; }
	get selected(): AttemptSide | undefined { return this.choice; }
	get adoption() { return this.outcome && { ...this.outcome }; }
	evidence(side: AttemptSide): AttemptEvidence | undefined { return structuredClone(this.records[side]?.evidence); }

	private enter(undo = false): (() => void) | undefined {
		if (this.busy || this.closed || (undo ? !this.applied : !!this.outcome)) { return undefined; }
		this.busy = true;
		const generation = this.generation;
		let release: (() => void) | undefined;
		try { release = this.host.tryAcquire(); }
		catch { this.busy = false; return undefined; }
		if (!release) { this.busy = false; return undefined; }
		const leave = () => { try { release(); } finally { this.busy = false; } };
		if (this.generation !== generation) { leave(); return undefined; }
		return leave;
	}

	async run(side: AttemptSide): Promise<RunResult> {
		if (this.closed || !this.next || side !== this.next) { return 'blocked'; }
		const release = this.enter();
		if (!release) { return 'busy'; }
		const { source, targetRevision, command } = this.plan;
		const { start, inputs } = this.plan[side];
		const run = { sessionId: this.id, runId: generateUuid(), side, source, targetRevision, command, start, inputs };
		const controller = new AbortController();
		this.running = { run, controller };
		try {
			const authorized = await this.host.authorize(structuredClone(run), controller.signal);
			if (controller.signal.aborted) { return 'cancelled'; }
			if (authorized !== true) { return 'blocked'; }
			const { runId, evidence } = await this.host.run(structuredClone(run), controller.signal);
			if (controller.signal.aborted) { return 'cancelled'; }
			if (runId !== run.runId || !equals(evidence.source, source) || !equals(evidence.start, run.start)
				|| !equals(evidence.inputs, run.inputs) || evidence.original.status === 'completed' && evidence.original.command !== command) {
				return 'blocked';
			}
			this.records[side] = { run, evidence: structuredClone(evidence) };
			return evidence.status;
		} catch {
			return controller.signal.aborted ? 'cancelled' : 'failed';
		} finally {
			this.running = undefined;
			this.next = side === 'A' ? 'B' : undefined;
			controller.abort();
			release();
		}
	}

	cancel(runId: string): boolean {
		if (!this.running || this.running.run.runId !== runId || this.running.controller.signal.aborted) { return false; }
		this.running.controller.abort();
		return true;
	}

	/** Call on grant revocation, source changes or editor changes, including changes later reverted. */
	invalidate(): void {
		this.generation++;
		this.ticket = undefined;
		this.confirmation?.abort();
		this.running?.controller.abort();
	}

	select(side: AttemptSide | undefined): boolean {
		if (this.closed || this.outcome || !this.records.A || !this.records.B || side !== undefined && side !== 'A' && side !== 'B') { return false; }
		this.invalidate();
		this.choice = side;
		return true;
	}

	private async inspect(): Promise<AttemptComparison | undefined> {
		const { A, B } = this.records;
		if (!A || !B) { return undefined; }
		const generation = this.generation;
		const state = await this.host.inspect(structuredClone({ A: A.run, B: B.run }));
		if (generation !== this.generation) { return undefined; }
		const before = A.run.source;
		const requiresReview = this.host.reviewAndApply && state.onlyTargetEdited === true
			&& (state.target === 'dirty' || state.target === 'changed') && digest(state.targetRevision)
			&& isAttemptBaseline(state.source) && state.source.repository === before.repository
			&& state.source.commit === before.commit && state.source.index === before.index
			&& state.source.sourceIdentity === before.sourceIdentity && state.source.tracked === before.tracked
			&& state.source.staged === before.staged ? state.target : undefined;
		const current = (entry: RecordEntry): AttemptEvidence => {
			const { run, evidence } = entry;
			const live = state[run.side];
			const baseline = isAttemptBaseline(live.baseline) ? live.baseline : undefined;
			const target = !baseline ? 'unknown'
				: live.runId !== run.runId || baseline.repository !== run.start.repository || live.permissions !== run.inputs.permissions ? 'revoked'
					: requiresReview ? 'current'
						: !equals(state.source, run.source) || state.targetRevision !== run.targetRevision ? 'changed' : state.target;
			// These proposals edit saved files, not HEAD or the prepared index.
			// A file revision alone cannot detect a restage or a moved ref.
			const changed = baseline && (baseline.commit !== run.start.commit || baseline.index !== run.start.index
				|| this.compared && !equals(this.compared[run.side], baseline));
			const currentRevision = evidence.currentRevision === evidence.patchRevision ? live.currentRevision : evidence.currentRevision;
			return {
				...evidence,
				target: evidence.target === 'current' ? target : evidence.target,
				currentRevision: changed ? '' : currentRevision,
			};
		};
		const result = compareAttempts(current(A), current(B));
		// Patching can legitimately change file identities and fingerprints.
		// Keep both post-edit observations across selections and renewed previews.
		if (result.comparable && !this.compared) {
			this.compared = structuredClone({ A: state.A.baseline, B: state.B.baseline });
		}
		return requiresReview ? { ...result, requiresReview } : result;
	}

	async compare(): Promise<AttemptComparison | undefined> {
		const release = this.enter();
		if (!release) { return undefined; }
		const generation = this.generation;
		try {
			const result = await this.inspect();
			if (this.generation !== generation) { return undefined; }
			if (this.ticket && !result?.preview[this.ticket.side]) { this.invalidate(); }
			return result;
		} catch { this.invalidate(); return undefined; }
		finally { release(); }
	}

	async preview(): Promise<AttemptPreview | undefined> {
		const side = this.choice;
		if (!side) { return undefined; }
		const release = this.enter();
		if (!release) { return undefined; }
		this.invalidate();
		const generation = this.generation;
		const controller = this.confirmation = new AbortController();
		try {
			const result = await this.inspect();
			if (this.generation !== generation || !result?.preview[side]) { return undefined; }
			const { run, evidence } = this.records[side]!;
			const proposal = { id: generateUuid(), side, run, patchRevision: evidence.patchRevision, files: evidence.files };
			const confirmed = await this.host.confirmPreview(structuredClone(proposal), controller.signal);
			if (confirmed !== true || this.generation !== generation) { return undefined; }
			const verified = await this.inspect();
			if (this.generation !== generation || !verified?.preview[side]) { return undefined; }
			this.ticket = proposal;
			return { id: proposal.id, side, ...(verified.requiresReview && { requiresReview: verified.requiresReview }) };
		} catch { return undefined; }
		finally { this.confirmation = undefined; release(); }
	}

	async adopt(previewId: string): Promise<CommitResult | 'blocked' | 'busy'> {
		const proposal = this.ticket;
		if (!proposal || previewId !== proposal.id || this.choice !== proposal.side) { return 'blocked'; }
		// Consume the capability synchronously, before any asynchronous validation.
		this.ticket = undefined;
		const release = this.enter();
		if (!release) { return 'busy'; }
		const generation = this.generation;
		try {
			const result = await this.inspect();
			if (this.generation !== generation || !result?.preview[proposal.side]) { return 'conflict'; }
			this.outcome = { side: proposal.side, status: 'applying' };
			const status = result.requiresReview
				? await this.host.reviewAndApply?.(structuredClone(proposal)) ?? 'conflict'
				: await this.host.apply(structuredClone(proposal));
			if (status === 'conflict') { this.outcome = undefined; return status; }
			this.outcome.status = status === 'applied' ? 'applied' : 'incomplete';
			if (status === 'applied') { this.applied = proposal; }
			return this.outcome.status;
		} catch {
			if (!this.outcome) { return 'conflict'; }
			this.outcome.status = 'incomplete';
			return 'incomplete';
		} finally { release(); }
	}

	/** Undo is terminal too. A successful restore does not renew either proposal. */
	async undo(): Promise<UndoResult | 'blocked' | 'busy'> {
		const applied = this.applied;
		if (!applied || !this.host.undo || this.closed || this.outcome?.status !== 'applied') { return 'blocked'; }
		const release = this.enter(true);
		if (!release) { return 'busy'; }
		try {
			const status = await this.host.undo(structuredClone(applied));
			if (status === 'conflict') { return status; }
			this.applied = undefined;
			this.outcome.status = status === 'undone' ? 'undone' : 'incomplete';
			return this.outcome.status;
		} catch {
			this.applied = undefined;
			this.outcome.status = 'incomplete';
			return 'incomplete';
		} finally { release(); }
	}

	dispose(): void {
		this.closed = true;
		this.invalidate();
	}
}
