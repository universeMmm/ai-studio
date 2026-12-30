/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { generateUuid, isUUID } from '../../../base/common/uuid.js';
import { hasPendingDependencies } from './taskManager.js';
import type { Task } from './aiTypes.js';
import { type WorkflowDefinition, type WorkflowOutput, type WorkflowStep, workflowOutputKind } from './workflow.js';

export type WorkflowStatus = 'running' | 'completed' | 'cancelled' | 'failed' | 'review' | 'paused';
export type StepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'review';
export interface WorkflowStepProgress {
	readonly id: string;
	status: StepStatus;
	attempts: number;
	output?: WorkflowOutput;
	/** Persisted before a mutation or command. An interrupted intent never authorizes a retry. */
	intent?: { after?: string; before?: string };
	reason?: 'denied' | 'error' | 'changed' | 'notRun';
}
export interface WorkflowCheckpoint {
	readonly version: 1;
	readonly runId: string;
	readonly fingerprint: string;
	status: WorkflowStatus;
	readonly steps: WorkflowStepProgress[];
}
export interface WorkflowStepResult {
	readonly outcome: 'success' | 'error' | 'denied' | 'cancelled' | 'unknown' | 'waiting';
	readonly digest?: string;
	readonly code?: 'studio.commandNotRun';
}

export interface WorkflowHost {
	save(checkpoint: WorkflowCheckpoint): Promise<void>;
	/** Only positive independent evidence can complete an uncertain effect. */
	reconcile(step: WorkflowStep, expected: string | undefined, signal: AbortSignal): Promise<string | undefined>;
	execute(step: WorkflowStep, expectedInput: string | undefined, signal: AbortSignal,
		intent: (after?: string, before?: string) => Promise<void>): Promise<WorkflowStepResult>;
}

export function newWorkflowCheckpoint(definition: WorkflowDefinition, fingerprint: string): WorkflowCheckpoint {
	return { version: 1, runId: generateUuid(), fingerprint, status: 'paused',
		steps: definition.steps.map(({ id }) => ({ id, status: 'pending', attempts: 0 })) };
}

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const effect = (step: WorkflowStep) => step.type === 'write' || step.type === 'edit' || step.type === 'command';
const terminal = (p: WorkflowStepProgress) => p.status === 'completed' || p.status === 'failed' || p.status === 'skipped';

/** Only accept a matching, internally consistent local checkpoint. Never restore executable input from it. */
export function restoreWorkflowCheckpoint(value: unknown, definition: WorkflowDefinition, fingerprint: string): WorkflowCheckpoint | undefined {
	const raw = value as Partial<WorkflowCheckpoint> | null;
	if (!raw || raw.version !== 1 || typeof raw.runId !== 'string' || !isUUID(raw.runId) || raw.fingerprint !== fingerprint
		|| !raw.status || !['running', 'completed', 'cancelled', 'failed', 'review', 'paused'].includes(raw.status)
		|| !Array.isArray(raw.steps) || raw.steps.length !== definition.steps.length) { return; }
	const next = newWorkflowCheckpoint(definition, fingerprint);
	let active = 0;
	for (const [i, step] of definition.steps.entries()) {
		const p = raw.steps[i];
		if (!p || p.id !== step.id || !['pending', 'running', 'completed', 'failed', 'skipped', 'review'].includes(p.status)
			|| !Number.isSafeInteger(p.attempts) || p.attempts < 0 || (p.status !== 'pending' && p.status !== 'skipped' && !p.attempts)) { return; }
		const copy = next.steps[i];
		copy.status = p.status;
		copy.attempts = p.attempts;
		if (p.status === 'running' || p.status === 'review') { active++; }
		if (p.status === 'completed') {
			if (!p.output || p.output.kind !== workflowOutputKind(step) || !digest(p.output.fingerprint)) { return; }
			copy.output = { kind: p.output.kind, fingerprint: p.output.fingerprint };
		} else if (p.output !== undefined) { return; }
		if (p.intent !== undefined) {
			if (!effect(step) || !p.intent || (p.status !== 'running' && p.status !== 'review')
				|| (step.type !== 'command' && !digest(p.intent.after)) || (p.intent.before !== undefined && !digest(p.intent.before))) { return; }
			copy.intent = { after: step.type === 'command' ? undefined : p.intent.after, before: p.intent.before };
			copy.status = 'review';
		} else if (p.status === 'review') { return; }
		else if (p.status === 'running') { copy.status = 'pending'; }
		if (p.reason && ['denied', 'error', 'changed', 'notRun'].includes(p.reason)) { copy.reason = p.reason; }
	}
	if (active > 1 || !completedInOrder(definition, next)) { return; }
	const states = new Map(next.steps.map(p => [p.id, p]));
	for (const [index, step] of definition.steps.entries()) {
		const p = next.steps[index];
		if (p.status === 'pending') { continue; }
		const ready = dependencyState(step, states);
		if (ready === 'wait' || (p.status === 'skipped') !== (ready === 'skip')) { return; }
		if (step.type === 'edit' && p.intent && p.intent.before !== states.get(step.from)?.output?.fingerprint) { return; }
	}
	const done = next.steps.every(terminal);
	const status = next.steps.some(p => p.status === 'review' || p.reason === 'changed' && p.status === 'completed') ? 'review'
		: done ? next.steps.some(p => p.status === 'failed') ? 'failed' : 'completed'
		: raw.status === 'cancelled' ? 'cancelled' : 'paused';
	return { ...next, runId: raw.runId, status };
}

function dependencyState(step: WorkflowStep, states: ReadonlyMap<string, WorkflowStepProgress>): 'wait' | 'skip' | 'run' {
	const dependencies = (step.needs ?? []).map(id => states.get(id)!);
	if (dependencies.some(dependency => !terminal(dependency))) { return 'wait'; }
	if (step.type === 'edit' && states.get(step.from)?.status !== 'completed') { return 'skip'; }
	if (step.when === 'failure') { return dependencies.some(dependency => dependency.status === 'failed') ? 'run' : 'skip'; }
	// Use the same completion rule as interactive tasks. A skipped step is not a successful input.
	const tasks: Task[] = dependencies.map(p => ({ id: p.id, subject: '', description: '', blocks: [], blockedBy: [], status: p.status === 'completed' ? 'completed' : 'pending' }));
	const target: Task = { id: step.id, subject: '', description: '', status: 'pending', blockedBy: [...(step.needs ?? [])], blocks: [] };
	return hasPendingDependencies(target, tasks) ? 'skip' : 'run';
}

/** Reconstruct the scheduler's deterministic order, including forward references.
 * A checkpoint cannot skip an earlier ready node to claim a later success. */
function completedInOrder(definition: WorkflowDefinition, run: WorkflowCheckpoint): WorkflowStep[] | undefined {
	const done = new Set<string>();
	const ordered: WorkflowStep[] = [];
	const count = run.steps.filter(terminal).length;
	while (ordered.length < count) {
		const i = definition.steps.findIndex(step => !done.has(step.id) && step.needs?.every(id => done.has(id)) !== false);
		if (i < 0 || !terminal(run.steps[i])) { return; }
		const step = definition.steps[i];
		done.add(step.id);
		ordered.push(step);
	}
	return ordered;
}

/** A single writer owns checkpoint persistence. Running in definition order among
 * ready nodes avoids competing approval dialogs and concurrent project edits. */
export async function runWorkflow(definition: WorkflowDefinition, run: WorkflowCheckpoint, host: WorkflowHost, signal: AbortSignal): Promise<void> {
	const states = new Map(run.steps.map(p => [p.id, p]));
	const save = async (status: WorkflowStatus) => {
		run.status = status;
		await host.save(structuredClone(run));
	};
	const review = run.steps.find(p => p.status === 'review');
	const completed = completedInOrder(definition, run);
	if (!completed) { throw new Error('工作流的完成顺序不一致。'); }
	if (review) {
		const step = definition.steps.find(s => s.id === review.id)!;
		const verified = await host.reconcile(step, review.intent?.after, signal);
		if (signal.aborted || !digest(verified) || (step.type !== 'command' && verified !== review.intent?.after)) {
			review.reason = 'changed';
			return save('review');
		}
		review.output = { kind: workflowOutputKind(step), fingerprint: verified };
		review.status = 'completed';
		delete review.intent;
		delete review.reason;
	}
	// A confirmed write is never replayed, even if the user undid it after
	// cancelling. Check only the last writer for each path, in execution order.
	const latest = new Map<string, WorkflowStep>();
	for (const step of completed) {
		if ((step.type === 'edit' || step.type === 'write') && states.get(step.id)?.status === 'completed') {
			latest.set(step.path, step);
		}
	}
	if (review) {
		const step = definition.steps.find(s => s.id === review.id)!;
		if (step.type === 'edit' || step.type === 'write') { latest.delete(step.path); }
	}
	if (!run.steps.every(terminal)) {
		for (const step of latest.values()) {
			const progress = states.get(step.id)!;
			const expected = progress.output?.fingerprint;
			if (signal.aborted) { return save('cancelled'); }
			if (!expected || await host.reconcile(step, expected, signal) !== expected) {
				progress.reason = 'changed';
				return save('review');
			}
			delete progress.reason;
		}
	}
	await save('running');
	while (!run.steps.every(terminal)) {
		if (signal.aborted) { return save('cancelled'); }
		const step = definition.steps.find(item => states.get(item.id)?.status === 'pending' && dependencyState(item, states) !== 'wait');
		if (!step) { throw new Error('工作流状态与依赖不一致。'); }
		const progress = states.get(step.id)!;
		if (dependencyState(step, states) === 'skip') {
			progress.status = 'skipped';
			await save('running');
			continue;
		}
		const input = step.type === 'edit' ? states.get(step.from)?.output?.fingerprint : undefined;
		if (step.type === 'edit' && !digest(input)) { throw new Error('缺少编辑前的读取记录。'); }
		progress.status = 'running';
		progress.attempts++;
		await save('running');
		const intent = async (after?: string, before?: string) => {
			signal.throwIfAborted();
			if (!effect(step) || progress.status !== 'running' || progress.intent || step.type !== 'command' && !digest(after)
				|| step.type === 'edit' && input !== before) { throw new Error('工作流步骤的写入记录无效。'); }
			progress.intent = { after, before };
			await save('running');
			signal.throwIfAborted();
		};
		let result: WorkflowStepResult;
		try {
			signal.throwIfAborted();
			result = await host.execute(step, input, signal, intent);
		} catch {
			result = { outcome: progress.intent ? 'unknown' : signal.aborted ? 'cancelled' : 'error' };
		}
		if (result.outcome === 'waiting' && !progress.intent && !signal.aborted) {
			// A scheduled step that needs a person has not been attempted. A
			// restart must neither spend its retry budget nor imply approval.
			progress.attempts--;
			progress.status = 'pending';
			return save('paused');
		}
		if (result.outcome === 'success' && digest(result.digest)
			&& (!effect(step) || progress.intent && (step.type === 'command' || progress.intent.after === result.digest))) {
			progress.status = 'completed';
			progress.output = { kind: workflowOutputKind(step), fingerprint: result.digest };
		} else if (progress.intent && (result.outcome === 'unknown' || result.outcome === 'success' || result.outcome === 'waiting')) {
			progress.status = 'review';
			return save('review');
		} else if (result.outcome === 'cancelled' || signal.aborted && !progress.intent) {
			progress.status = 'pending';
			delete progress.intent;
			return save('cancelled');
		} else if (result.outcome === 'error' && !effect(step) && progress.attempts <= (step.retries ?? 0)) {
			progress.status = 'pending';
		} else {
			progress.status = 'failed';
			progress.reason = result.outcome === 'denied' ? 'denied' : result.code ? 'notRun' : 'error';
		}
		delete progress.intent;
		await save('running');
	}
	await save(run.steps.some(p => p.status === 'failed') ? 'failed' : 'completed');
}
