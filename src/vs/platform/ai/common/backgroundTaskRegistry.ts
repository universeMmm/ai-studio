/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { generateUuid, isUUID } from '../../../base/common/uuid.js';
import { isBackgroundActive, type BackgroundApproval, type BackgroundDecision, type BackgroundOwner, type BackgroundTask } from './backgroundTasks.js';
import type { SubAgentResult } from './aiTypes.js';

/** This is a description of what to revalidate, never a persisted permission or live handle. */
export interface BackgroundRoute {
	readonly workspace: string;
	readonly connection: string;
	readonly root?: string;
	readonly target?: string;
	readonly restricted: boolean;
	readonly disabled: readonly string[];
	readonly isolated: boolean;
}

export type BackgroundSeed = Omit<BackgroundTask, 'startedAt' | 'finishedAt' | 'status' | 'text' | 'toolCalls' | 'approvals' | 'edits' | 'collected'>;
interface Entry {
	readonly route: BackgroundRoute;
	task: BackgroundTask;
}

interface Decision {
	readonly request: BackgroundApproval;
	readonly settle: (answer: string) => void;
	readonly show?: () => Promise<boolean>;
	reviewing?: boolean;
}
interface Handle {
	readonly controller: AbortController;
	readonly decisions: Map<string, Decision>;
	readonly changes: Set<string>;
	readonly waiters: Set<() => void>;
}

export interface BackgroundWorker {
	readonly signal: AbortSignal;
	approve(request: BackgroundDecision, signal?: AbortSignal, review?: () => Promise<boolean>): Promise<string>;
	started(cwd: string): void;
	committed(hunkId: string): void;
	progress(toolCalls: number): void;
}

function sameOwner(task: BackgroundTask, owner: BackgroundOwner): boolean {
	return task.id === owner.id && task.sessionId === owner.sessionId && task.requestId === owner.requestId;
}

function valid(value: unknown): value is Entry {
	const { task, route } = (value ?? {}) as Partial<Entry>;
	const label = (field: unknown): field is string => typeof field === 'string' && field.length > 0 && field.length <= 16384;
	const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
	return !!task && !!route && label(task.id) && isUUID(task.id) && label(task.sessionId) && label(task.requestId)
		&& label(task.name) && label(task.description) && typeof task.prompt === 'string' && task.prompt.length <= 131072
		&& ['general-purpose', 'Explore', 'Plan', 'verification'].includes(task.type)
		&& label(task.model) && label(task.provider) && count(task.startedAt) && count(task.edits) && count(task.toolCalls)
		&& (task.cwd === undefined || label(task.cwd)) && (task.collected === undefined || typeof task.collected === 'boolean')
		&& (task.retryOf === undefined || label(task.retryOf) && isUUID(task.retryOf))
		&& (task.text === undefined || typeof task.text === 'string')
		&& (isBackgroundActive(task.status) || ['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status)
			&& typeof task.finishedAt === 'number' && count(task.finishedAt))
		&& label(route.workspace) && label(route.connection) && Array.isArray(route.disabled) && route.disabled.every(label)
		&& typeof route.restricted === 'boolean' && typeof route.isolated === 'boolean'
		&& (route.root === undefined || label(route.root)) && (route.target === undefined || label(route.target));
}

function endedText(task: BackgroundTask, outcome: string): string {
	return task.edits ? outcome + ' 已完成 ' + task.edits + ' 项文件变更，请在原会话审查。' : outcome;
}

/** A single workspace owns the live handles. Views can reconnect to this registry
 * without starting a worker. A new host cannot infer liveness from a saved row. */
export class BackgroundTaskRegistry extends Disposable {
	private readonly entries = new Map<string, Entry>();
	private readonly live = new Map<string, Handle>();
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;

	constructor(saved: unknown, private readonly persist: (snapshot: object) => void, private readonly reportFailure?: () => void) {
		super();
		const state = saved as { version?: unknown; entries?: unknown } | undefined;
		if (state?.version !== 1 || !Array.isArray(state.entries)) { return; }
		let recovered = false;
		for (const entry of state.entries) {
			if (!valid(entry) || this.entries.has(entry.task.id)) { continue; }
			const { route, task } = entry;
			const missing = isBackgroundActive(task.status);
			this.entries.set(task.id, { route, task: Object.freeze({
				...task, approvals: [], ...(missing ? { status: 'interrupted' as const, finishedAt: Date.now(),
					text: endedText(task, '工作台已重启，无法确认原任务仍在运行。未自动重试。') } : {}),
			}) });
			recovered ||= missing;
		}
		if (recovered) { this.save(); }
	}

	private save(starting = false): void {
		// A failing storage backend must not keep a cancelled worker alive or
		// strand its approvals. Reject a new job before it can have side effects.
		try {
			this.persist({ version: 1, entries: [...this.entries.values()].map(({ task, route }) => ({ task: { ...task, approvals: [] }, route })) });
		} catch {
			this.reportFailure?.();
			if (starting) { throw new ExpectedError('无法保存后台任务，尚未启动。'); }
		}
		this.changed.fire();
	}

	private put(entry: Entry, patch: Partial<BackgroundTask>): void {
		entry.task = Object.freeze({ ...entry.task, ...patch });
		this.save();
	}

	list(sessionId: string): readonly BackgroundTask[] {
		return [...this.entries.values()].filter(e => e.task.sessionId === sessionId).map(e => e.task);
	}

	find(owner: BackgroundOwner): Readonly<Entry> | undefined {
		const entry = this.entries.get(owner.id);
		return entry && sameOwner(entry.task, owner) ? entry : undefined;
	}

	get running(): number { return this.live.size; }

	start(seed: BackgroundSeed, route: BackgroundRoute, run: (worker: BackgroundWorker) => Promise<SubAgentResult>): BackgroundTask {
		const task: BackgroundTask = Object.freeze({ ...seed, startedAt: Date.now(), status: 'running', approvals: [], edits: 0, toolCalls: 0 });
		const entry = { route, task };
		if (!valid(entry) || this.entries.has(task.id) || this._store.isDisposed) { throw new ExpectedError('后台任务标识重复或输入无效。'); }
		const handle: Handle = { controller: new AbortController(), decisions: new Map(), waiters: new Set(), changes: new Set() };
		this.entries.set(task.id, entry);
		this.live.set(task.id, handle);
		try { this.save(true); }
		catch (error) {
			this.live.delete(task.id);
			this.entries.delete(task.id);
			throw error;
		}
		const current = () => this.live.get(task.id) === handle;
		const signal = handle.controller.signal;
		const worker: BackgroundWorker = {
			signal,
			approve: (decision, abort, show) => this.approval(entry, handle, decision, abort, show),
			started: cwd => { if (current() && cwd !== entry.task.cwd) { this.put(entry, { cwd }); } },
			committed: id => {
				// A conditional write may commit after Stop. Keep its receipt, even
				// though the cancelled answer must never be accepted as a success.
				if (current() && !handle.changes.has(id)) {
					handle.changes.add(id);
					this.put(entry, { edits: handle.changes.size });
				}
			},
			progress: toolCalls => {
				if (current() && Number.isSafeInteger(toolCalls) && toolCalls > entry.task.toolCalls) { this.put(entry, { toolCalls }); }
			},
		};
		const finish = (result?: SubAgentResult) => {
			if (!current()) { return; }
			this.live.delete(task.id);
			const stopped = signal.aborted || result?.status === 'aborted';
			const status = stopped ? 'cancelled' : result?.status === 'completed' ? 'completed' : 'failed';
			const text = stopped ? endedText(entry.task, '已停止后台任务。') : status === 'completed' ? result!.text
				: endedText(entry.task, result?.error || '后台执行失败，请检查模型与项目状态。');
			this.put(entry, { status, text, toolCalls: Math.max(entry.task.toolCalls, result?.toolCalls ?? 0), finishedAt: Date.now(), approvals: [] });
			this.release(handle);
		};
		// Return the ID before waiting for provider startup or user decisions.
		void Promise.resolve().then(() => { signal.throwIfAborted(); return run(worker); }).then(finish, () => finish());
		return task;
	}

	private release(handle: Handle): void {
		handle.controller.abort();
		for (const pending of handle.decisions.values()) { pending.settle(''); }
		for (const wake of handle.waiters) { wake(); }
	}

	private approval(entry: Entry, handle: Handle, decision: BackgroundDecision, abort?: AbortSignal, show?: () => Promise<boolean>): Promise<string> {
		const signal = handle.controller.signal;
		if (signal.aborted || abort?.aborted || this.live.get(entry.task.id) !== handle) { return Promise.resolve(''); }
		return new Promise(resolve => {
			const id = generateUuid();
			const request = Object.freeze({ ...decision, id });
			const update = () => {
				if (this.live.get(entry.task.id) !== handle || signal.aborted) { return; }
				const approvals = Array.from(handle.decisions.values(), d => d.request);
				this.put(entry, { status: approvals.length ? 'waiting' : 'running', approvals });
			};
			const cancel = () => settle('');
			const settle = (answer: string) => {
				if (!handle.decisions.delete(id)) { return; }
				abort?.removeEventListener('abort', cancel);
				signal.removeEventListener('abort', cancel);
				update();
				resolve(answer);
			};
			handle.decisions.set(id, { request, settle, show });
			signal.addEventListener('abort', cancel, { once: true });
			abort?.addEventListener('abort', cancel, { once: true });
			update();
		});
	}

	private pending(owner: BackgroundOwner, id: string): Decision | undefined {
		return this.find(owner)?.task.status === 'waiting' ? this.live.get(owner.id)?.decisions.get(id) : undefined;
	}

	answer(owner: BackgroundOwner, id: string, answer: string): boolean {
		const decision = this.pending(owner, id);
		if (!decision || decision.reviewing) { return false; }
		const approval = decision.request;
		if (answer) {
			if (approval.kind === 'review') { return false; }
			if (approval.kind === 'question' && !approval.question.toolConfirmation) {
				if (!approval.question.options.some(option => option.description === answer)) { return false; }
			} else if (answer !== 'allow-once') { return false; }
		}
		decision.settle(answer);
		return true;
	}

	async review(owner: BackgroundOwner, id: string, active: () => boolean): Promise<boolean> {
		const decision = this.pending(owner, id);
		if (!decision?.show || decision.request.kind !== 'review' || decision.reviewing || !active()) { return false; }
		decision.reviewing = true;
		let allowed = false;
		try { allowed = await decision.show(); }
		finally {
			if (this.pending(owner, id) === decision) { decision.settle(allowed && active() ? 'allow-once' : ''); }
		}
		return true;
	}

	stop(owner: BackgroundOwner): boolean {
		const entry = this.entries.get(owner.id);
		const handle = this.live.get(owner.id);
		if (!entry || !sameOwner(entry.task, owner) || !handle || handle.controller.signal.aborted || entry.task.status === 'stopping') { return false; }
		this.put(entry, { status: 'stopping', approvals: [] });
		handle.controller.abort();
		return true;
	}

	collect(owner: BackgroundOwner): boolean {
		const entry = this.entries.get(owner.id);
		if (!entry || !sameOwner(entry.task, owner) || entry.task.status !== 'completed' || entry.task.collected || !entry.task.text) { return false; }
		this.put(entry, { collected: true });
		return true;
	}

	/** A waiting caller owns only its timer, never the worker's cancellation. */
	async wait(owner: BackgroundOwner, timeoutMs: number, signal: AbortSignal): Promise<BackgroundTask | undefined> {
		signal.throwIfAborted();
		const entry = this.find(owner);
		const handle = this.live.get(owner.id);
		if (!entry || !handle || timeoutMs <= 0) { return entry?.task; }
		await new Promise<void>(resolve => {
			const wake = () => {
				clearTimeout(timer);
				handle.waiters.delete(wake);
				signal.removeEventListener('abort', wake);
				resolve();
			};
			const timer = setTimeout(wake, Math.min(timeoutMs, 30000));
			handle.waiters.add(wake);
			signal.addEventListener('abort', wake, { once: true });
		});
		signal.throwIfAborted();
		return this.find(owner)?.task;
	}

	forgetSession(sessionId: string): void {
		let changed = false;
		for (const task of this.list(sessionId)) {
			changed = this.entries.delete(task.id) || changed;
			const handle = this.live.get(task.id);
			this.live.delete(task.id);
			if (handle) { this.release(handle); }
		}
		if (changed) { this.save(); }
	}

	stopAll(): void {
		for (const { task } of this.entries.values()) { this.stop(task); }
	}

	override dispose(): void {
		// No verified completion on shutdown. Leave the last snapshot for the
		// next host, and invalidate all callbacks before cancelling their work.
		const handles = [...this.live.values()];
		this.live.clear();
		for (const handle of handles) { this.release(handle); }
		super.dispose();
	}
}
