/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash, randomUUID } from 'crypto';
import { lstat, mkdir, open, realpath, rename, unlink } from 'fs/promises';
import { SequencerByKey } from '../../../base/common/async.js';
import { isAbsolute, join } from '../../../base/common/path.js';
import { isUUID } from '../../../base/common/uuid.js';
import { localDay, scheduleTimes, validFrequency, validWorkflowPath, type ScheduledDelivery, type ScheduleRequest, type ScheduleResponse, type ScheduleSource, type WorkflowSchedule } from '../common/workflowSchedule.js';
import type { WorkflowCheckpoint } from '../common/workflowRun.js';
import type { LocalFileScope } from './worktreeGrants.js';

const maxSchedules = 32;
const maxBytes = 2 * 1024 * 1024;
const invalid = { ok: false, reason: 'invalid' } as const;
const denied = { ok: false, reason: 'scope' } as const;
const busy = { ok: false, reason: 'busy' } as const;
const changed = { ok: false, reason: 'changed' } as const;
const storage = { ok: false, reason: 'storage' } as const;
const instant = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < 253402214400000;
const uuid = (id: string) => typeof id === 'string' && isUUID(id);
const text = (s: string, n: number) => typeof s === 'string' && s.length <= n && !!s.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s);
const outcomes = ['completed', 'failed', 'cancelled', 'changed', 'abandoned'];

function source(value: ScheduleSource): ScheduleSource | undefined {
	if (!value || !text(value.name, 128) || !text(value.path, 2048) || !validWorkflowPath(value.path)
		|| typeof value.fingerprint !== 'string' || !/^[0-9a-f]{40}$/.test(value.fingerprint) || !validFrequency(value.frequency)) { return; }
	const { name, path, fingerprint, frequency } = value;
	return { name, path, fingerprint, frequency: frequency.kind === 'daily'
		? { kind: 'daily', hour: frequency.hour, minute: frequency.minute } : { kind: 'interval', minutes: frequency.minutes } };
}

function delivery(value: ScheduledDelivery): ScheduledDelivery | undefined {
	if (!value || !uuid(value.runId) || !instant(value.due) || !instant(value.delivered)
		|| value.due > value.delivered || !text(value.timeZone, 128)) { return; }
	const { runId, due, delivered, timeZone } = value;
	return { runId, due, delivered, timeZone };
}

/** Only persist step IDs, progress and digests. Definition text and tool
 * arguments never cross this boundary. The renderer additionally verifies
 * dependencies and effects against the freshly loaded workflow on resume. */
function validCheckpoint(cp: WorkflowCheckpoint, runId: string, fingerprint: string): boolean {
	const keys = (o: object, fields: string[]) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => fields.includes(k));
	const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
	return keys(cp, ['version', 'runId', 'fingerprint', 'status', 'steps']) && cp.version === 1 && cp.runId === runId && cp.fingerprint === fingerprint
		&& ['running', 'completed', 'cancelled', 'failed', 'review', 'paused'].includes(cp.status)
		&& Array.isArray(cp.steps) && cp.steps.length > 0 && cp.steps.length <= 64 && cp.steps.every(p =>
			keys(p, ['id', 'status', 'attempts', 'reason', 'output', 'intent']) && text(p.id, 64)
			&& ['pending', 'running', 'completed', 'failed', 'skipped', 'review'].includes(p.status)
			&& Number.isSafeInteger(p.attempts) && p.attempts >= 0
			&& (p.reason === undefined || ['changed', 'error', 'denied', 'notRun'].includes(p.reason))
			&& (p.output === undefined || keys(p.output, ['kind', 'fingerprint']) && ['file', 'summary'].includes(p.output.kind) && digest(p.output.fingerprint))
			&& (p.intent === undefined || keys(p.intent, ['before', 'after']) && (p.intent.before === undefined || digest(p.intent.before))
				&& (p.intent.after === undefined || digest(p.intent.after))));
}

function validPlan(plan: WorkflowSchedule): boolean {
	if (!source(plan) || !uuid(plan.id) || typeof plan.enabled !== 'boolean' || !instant(plan.cursor)
		|| (plan.day !== undefined && (!Number.isSafeInteger(plan.day) || plan.day < 19700101 || plan.day > 99991231))) { return false; }
	const { active, last } = plan;
	return (active === undefined || !!delivery(active) && active.due <= plan.cursor
		&& (active.checkpoint === undefined || validCheckpoint(active.checkpoint, active.runId, plan.fingerprint)))
		&& (last === undefined || !!delivery(last) && last.due <= plan.cursor && instant(last.finished) && outcomes.includes(last.outcome));
}

interface Lease {
	readonly owner: LocalFileScope['sender'];
	readonly runId: string;
	isCurrent(): boolean;
	dispose(): void;
}

/** One main process owns this user data directory. A delivery is committed
 * before handing it to any renderer. Renderer death clears only the lease,
 * leaving the original run ID and durable intent for explicit recovery. */
export class WorkflowScheduleStore {
	private readonly queue = new SequencerByKey<string>();
	private readonly leases = new Map<string, Lease>();

	constructor(private readonly directory: string, private readonly clock = Date.now) { }

	private async key(scope: LocalFileScope, root: string, profile: string): Promise<string | undefined> {
		const uri = scope.roots.find(u => u.scheme === 'file' && !u.authority && !u.query && !u.fragment && u.toString() === root);
		if (!uri || !isAbsolute(uri.fsPath) || !text(profile, 256) || !scope.isCurrent()) { return; }
		try {
			const canonical = await realpath(uri.fsPath);
			const info = await lstat(canonical, { bigint: true });
			if (!info.isDirectory() || !info.ino || !scope.isCurrent()) { return; }
			return createHash('sha256').update(JSON.stringify([profile, canonical, String(info.dev), String(info.ino), String(info.birthtimeNs)])).digest('hex');
		} catch { return; }
	}

	private async read(key: string): Promise<WorkflowSchedule[]> {
		const path = join(this.directory, key + '.json');
		try {
			if (!(await lstat(this.directory)).isDirectory()) { throw new Error(); }
			const info = await lstat(path, { bigint: true });
			if (!info.isFile() || info.size > BigInt(maxBytes) || info.nlink !== 1n) { throw new Error(); }
			const file = await open(path, 'r');
			try {
				const live = await file.stat({ bigint: true });
				if (live.ino !== info.ino || live.dev !== info.dev || live.size !== info.size) { throw new Error(); }
				const value = JSON.parse(await file.readFile('utf8'));
				if (value?.version !== 1 || value.project !== key || !Array.isArray(value.plans) || value.plans.length > maxSchedules
					|| !value.plans.every(validPlan) || new Set(value.plans.map((p: WorkflowSchedule) => p.id)).size !== value.plans.length) { throw new Error(); }
				return value.plans;
			} finally { await file.close(); }
		} catch (error) {
			if (error.code === 'ENOENT') { return []; }
			throw error;
		}
	}

	private async write(key: string, plans: WorkflowSchedule[]): Promise<void> {
		const data = JSON.stringify({ version: 1, project: key, plans });
		if (Buffer.byteLength(data) > maxBytes) { throw new Error(); }
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		if (!(await lstat(this.directory)).isDirectory()) { throw new Error(); }
		const path = join(this.directory, key + '.json');
		const temp = path + '.' + randomUUID();
		const file = await open(temp, 'wx', 0o600);
		try {
			try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
			await rename(temp, path);
		} catch (error) {
			await unlink(temp).catch(() => {});
			throw error;
		}
	}

	private lease(key: string): Lease | undefined {
		const lease = this.leases.get(key);
		if (lease && !lease.isCurrent()) { lease.dispose(); return; }
		return lease;
	}

	private own(key: string, scope: LocalFileScope, runId: string): void {
		const owner = scope.sender;
		const dispose = () => {
			if (this.leases.get(key)?.dispose !== dispose) { return; }
			this.leases.delete(key);
			owner.removeListener('destroyed', dispose);
			owner.removeListener('did-navigate', dispose);
			owner.removeListener('render-process-gone', dispose);
		};
		this.leases.set(key, { owner, runId, isCurrent: scope.isCurrent, dispose });
		owner.once('destroyed', dispose);
		// A subframe loading in the inspector must not give another renderer
		// the chance to resume a live workflow. Only the main frame navigated.
		owner.once('did-navigate', dispose);
		owner.once('render-process-gone', dispose);
	}

	async request(scope: LocalFileScope, root: string, profile: string, request: ScheduleRequest): Promise<ScheduleResponse> {
		try {
			const key = await this.key(scope, root, profile);
			if (!key) { return denied; }
			return await this.queue.queue(key, async () => {
				const closing = request?.kind === 'release' ? this.lease(key + request.id) : undefined;
				try {
					const plans = await this.read(key);
					if (!scope.isCurrent()) { return denied; }
					return await this.update(scope, root, profile, key, plans, request);
				} catch (error) {
					// Keep the last durable checkpoint recoverable if the owner
					// cannot acknowledge a finished delivery (e.g. full disk).
					if (request?.kind === 'release' && closing?.owner === scope.sender && closing.runId === request.runId) { closing.dispose(); }
					throw error;
				}
			});
		} catch { return storage; }
	}

	private async update(scope: LocalFileScope, root: string, profile: string, key: string, plans: WorkflowSchedule[], request: ScheduleRequest): Promise<ScheduleResponse> {
		const now = this.clock();
		if (!instant(now) || !request) { return invalid; }
		let claimed: WorkflowSchedule | undefined;
		let close: Lease | undefined;
		if (request.kind === 'create') {
			const config = source(request.source);
			if (!config) { return invalid; }
			if (plans.length >= maxSchedules) { return { ok: false, reason: 'limit' }; }
			plans.push({ ...config, id: randomUUID(), enabled: true, cursor: now });
		} else if (request.kind !== 'list') {
			const index = plans.findIndex(p => p.id === request.id);
			const plan = plans[index];
			if (!plan) { return changed; }
			const { id, active } = plan;
			const lease = this.lease(key + id);
			switch (request.kind) {
				case 'enable':
					if (typeof request.enabled !== 'boolean') { return invalid; }
					if (request.enabled === plan.enabled) { return changed; }
					plans[index] = { ...plan, enabled: request.enabled, cursor: Math.max(now, plan.cursor) };
					break;
				case 'remove':
					if (active || lease) { return busy; }
					plans.splice(index, 1);
					break;
				case 'claim': {
					if (active || lease || !plan.enabled) { return busy; }
					const { due } = scheduleTimes(plan, now);
					if (due === undefined) { return changed; }
					claimed = plans[index] = { ...plan, cursor: due, day: plan.frequency.kind === 'daily' ? localDay(due) : undefined,
						active: { runId: randomUUID(), due, delivered: now, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } };
					break;
				}
				case 'resume':
					if (lease) { return busy; }
					if (!active || active.runId !== request.runId) { return changed; }
					claimed = plan;
					break;
				case 'save':
					if (!active || lease?.owner !== scope.sender || lease.runId !== active.runId) { return denied; }
					if (!validCheckpoint(request.checkpoint, active.runId, plan.fingerprint)) { return invalid; }
					plans[index] = { ...plan, active: { ...active, checkpoint: request.checkpoint } };
					break;
				case 'abandon':
				case 'release': {
					if (!active || request.runId !== active.runId) { return changed; }
					if (request.kind === 'release') {
						if (lease?.owner !== scope.sender || lease.runId !== active.runId) { return denied; }
						close = lease;
						if (!request.outcome) { break; }
						if (!['completed', 'failed', 'cancelled', 'changed'].includes(request.outcome)) { return invalid; }
						if (request.outcome !== 'changed' && active.checkpoint?.status !== request.outcome) { return changed; }
						if (request.outcome === 'changed' && active.checkpoint) {
							// An interrupted edit or command may already have had an
							// effect. Only explicit abandonment can erase this record.
							plans[index] = { ...plan, enabled: false };
							break;
						}
					} else if (lease) { return busy; }
					const outcome = request.kind === 'abandon' ? 'abandoned' : request.outcome;
					if (!outcome) { return invalid; }
					plans[index] = { ...plan, active: undefined, enabled: outcome !== 'changed' && outcome !== 'abandoned' && plan.enabled,
						last: { ...delivery(active)!, outcome, finished: now } };
					break;
				}
				default: return invalid;
			}
		}
		if (request.kind !== 'list' && request.kind !== 'resume' && !(request.kind === 'release' && !request.outcome)) {
			if (key !== await this.key(scope, root, profile)) { return denied; }
			await this.write(key, plans);
		}
		close?.dispose();
		if (!scope.isCurrent()) { return denied; }
		if (claimed?.active) { this.own(key + claimed.id, scope, claimed.active.runId); }
		return { ok: true, schedules: plans.map(p => ({ ...p, occupied: !!this.lease(key + p.id), ...scheduleTimes(p, now) })), claimed };
	}
}
