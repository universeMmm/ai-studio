/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isSensitiveFile } from './sensitiveFiles.js';
import type { WorkflowCheckpoint } from './workflowRun.js';

export type WorkflowFrequency =
	| { readonly kind: 'interval'; readonly minutes: number }
	| { readonly kind: 'daily'; readonly hour: number; readonly minute: number };

export interface ScheduleSource {
	readonly name: string;
	readonly path: string;
	readonly fingerprint: string;
	readonly frequency: WorkflowFrequency;
}

export type ScheduledOutcome = 'completed' | 'failed' | 'cancelled' | 'changed' | 'abandoned';
export interface ScheduledDelivery {
	readonly runId: string;
	readonly due: number;
	readonly delivered: number;
	readonly timeZone: string;
}

export interface WorkflowSchedule extends ScheduleSource {
	readonly id: string;
	readonly enabled: boolean;
	/** Last consumed occurrence or the instant at which the plan was enabled. */
	readonly cursor: number;
	/** Suppress a repeated local calendar day after a time zone change. */
	readonly day?: number;
	readonly active?: ScheduledDelivery & { readonly checkpoint?: WorkflowCheckpoint };
	readonly last?: ScheduledDelivery & { readonly outcome: ScheduledOutcome; readonly finished: number };
}

export interface ScheduleView extends WorkflowSchedule {
	readonly occupied: boolean;
	readonly next: number;
	readonly due?: number;
}

export type ScheduleRequest =
	| { readonly kind: 'list' }
	| { readonly kind: 'create'; readonly source: ScheduleSource }
	| { readonly kind: 'enable'; readonly id: string; readonly enabled: boolean }
	| { readonly kind: 'remove'; readonly id: string }
	| { readonly kind: 'claim'; readonly id: string }
	| { readonly kind: 'resume'; readonly id: string; readonly runId: string }
	| { readonly kind: 'abandon'; readonly id: string; readonly runId: string }
	| { readonly kind: 'save'; readonly id: string; readonly checkpoint: WorkflowCheckpoint }
	| { readonly kind: 'release'; readonly id: string; readonly runId: string; readonly outcome?: Exclude<ScheduledOutcome, 'abandoned'> };

export type ScheduleResponse =
	| { readonly ok: true; readonly schedules: readonly ScheduleView[]; readonly claimed?: WorkflowSchedule }
	| { readonly ok: false; readonly reason: 'unavailable' | 'scope' | 'invalid' | 'busy' | 'changed' | 'storage' | 'limit' };

export function validWorkflowPath(path: string): boolean {
	return typeof path === 'string' && !isSensitiveFile(path) && !/[\\:\p{Cc}\p{Cf}]/u.test(path)
		&& path.split('/').every(part => !!part && part !== '.' && part !== '..')
		&& (/^\.ai-studio\/workflows\/[^/]+\.json$/i.test(path) || /\.workflow\.json$/i.test(path));
}

export function validFrequency(value: WorkflowFrequency): boolean {
	return value?.kind === 'interval' ? Number.isInteger(value.minutes) && value.minutes >= 1 && value.minutes <= 1440
		: value?.kind === 'daily' && Number.isInteger(value.hour) && value.hour >= 0 && value.hour < 24
			&& Number.isInteger(value.minute) && value.minute >= 0 && value.minute < 60;
}

export function localDay(epoch: number): number {
	const date = new Date(epoch);
	return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

/** Never enumerate missed intervals. Daily times follow the device's current
 * zone. The local Date constructor shifts a nonexistent time by the DST gap
 * and picks the first occurrence of an ambiguous time. */
export function scheduleTimes(plan: Pick<WorkflowSchedule, 'frequency' | 'cursor' | 'day'>, now: number): { next: number; due?: number } {
	const { frequency, cursor, day } = plan;
	if (frequency.kind === 'interval') {
		const period = frequency.minutes * 60000;
		const elapsed = Math.max(0, Math.floor((now - cursor) / period));
		return { next: cursor + (elapsed + 1) * period, due: elapsed ? cursor + elapsed * period : undefined };
	}
	const { hour, minute } = frequency;
	const at = (date: Date, offset: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, hour, minute).getTime();
	const today = new Date(Math.max(cursor, now));
	const time = at(today, 0);
	const before = time > today.getTime();
	const latest = before ? at(today, -1) : time;
	let next = before ? time : at(today, 1);
	if (day !== undefined && localDay(next) <= day) {
		next = new Date(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100 + 1, hour, minute).getTime();
	}
	return { next, due: latest > cursor && latest <= now && (day === undefined || localDay(latest) > day) ? latest : undefined };
}
