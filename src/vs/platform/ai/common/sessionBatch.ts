/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IDisposable } from '../../../base/common/lifecycle.js';
import { isHighSurrogate } from '../../../base/common/strings.js';
import { abortable } from './indexCancellation.js';

/** Host-validated local identifiers and half-open offsets in the LF-normalized visible text. */
export interface SessionRange {
	readonly source: string;
	readonly requestId: string;
	readonly role: 'user' | 'assistant';
	readonly start: number;
	readonly end: number;
	readonly whole?: never;
}

export type SessionSelection = SessionRange | { readonly source: string; readonly whole: true };

export interface SessionAnchor {
	readonly start: number;
	readonly end: number;
	readonly selection: SessionSelection;
}

export interface SessionMessage {
	readonly requestId: string;
	readonly role: SessionRange['role'];
	readonly text: string;
	/** Only explicit, host-authorized references, anchored in this message. */
	readonly references?: readonly SessionAnchor[];
}

export interface SessionSnapshot {
	readonly source: string;
	readonly messages: readonly SessionMessage[];
}

export interface SessionBatch {
	readonly index: number;
	readonly ranges: readonly SessionRange[];
	/** Transient quoted data. No real session ID, URI or request ID is added to the prompt. */
	readonly text: string;
}

export interface SessionBatchPlan {
	readonly ranges: readonly SessionRange[];
	readonly batches: readonly SessionBatch[];
	readonly missing: readonly string[];
	readonly deleted: readonly string[];
}

export interface SessionBatchOptions {
	/** Estimate the complete request, including prompt, task, tools and output reservation. */
	readonly fits: (text: string) => boolean;
	/** A direct answer may have a different budget from tool-free reading. */
	readonly fitsDirect?: (text: string) => boolean;
	readonly isDeleted?: (source: string) => boolean;
	readonly signal?: AbortSignal;
}

const failures = {
	invalidSelection: '引用的消息或选区无效，请重新选择。',
	deleted: '来源已删除。请移除本轮引用或选择其他会话。',
	invalidSnapshot: '会话快照无效，请重新读取来源。',
	depth: '嵌套引用层级过多，请减少嵌套。',
	size: '会话引用超出本轮处理上限，请减少来源或缩小选区。',
	budget: '模型窗口无法容纳一段原文，请减少其他资料或调整模型窗口。',
	batchLimit: '所需读取批次过多，请缩小选区或调整模型窗口。',
	invalidPlan: '读取计划已失效，请重新读取来源。',
	read: '当前批次未成功读完，已保留此前读完的范围。',
};

export class SessionBatchError extends Error {
	constructor(readonly kind: keyof typeof failures) {
		super(failures[kind]);
		this.name = 'SessionBatchError';
	}
}

// Bound both data and graph work. Reaching a limit rejects the plan, never a prefix.
const maxSources = 64;
const maxMessages = 4096;
const maxSelections = 2048;
const maxDepth = 16;
const maxBatches = 128;
const maxText = 2 * 1024 * 1024;
const maxSummaries = 256 * 1024;
export const sessionBatchLimits = Object.freeze({ maxSources, maxMessages, maxSelections, maxDepth, maxBatches, maxText });

interface Message extends SessionMessage {
	readonly source: string;
	readonly label: string;
	readonly order: number;
}

interface Snapshot {
	readonly roots: readonly SessionSelection[];
	readonly sources: Map<string, Message[]>;
	readonly messages: Map<string, Message>;
	readonly fits: SessionBatchOptions['fits'];
	readonly isDeleted?: SessionBatchOptions['isDeleted'];
}

// Keep the temporary normalized graph out of enumerable plan data and durable metadata.
const prepared = new WeakMap<SessionBatchPlan, Snapshot>();
const identifier = (v: string) => typeof v === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(v);
const role = (v: string) => v === 'user' || v === 'assistant';
const key = (v: Pick<SessionRange, 'source' | 'requestId' | 'role'>) => v.source + '/' + v.requestId + '/' + v.role;
const boundary = (text: string, offset: number) => !isHighSurrogate(text.charCodeAt(offset - 1));
const offsets = (start: number, end: number) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
const inside = (text: string, start: number, end: number) => offsets(start, end) && end <= text.length && boundary(text, start) && boundary(text, end);

function selection(value: SessionSelection): SessionSelection {
	if (!value || !identifier(value.source)) { throw new SessionBatchError('invalidSelection'); }
	if (value.whole === true) {
		if (!Object.hasOwn(value, 'whole') || Object.keys(value).some(k => k !== 'whole' && k !== 'source')) { throw new SessionBatchError('invalidSelection'); }
		return { source: value.source, whole: true };
	}
	const { source, requestId, role: author, start, end } = value;
	if (Object.hasOwn(value, 'whole') || !identifier(requestId) || !role(author) || !offsets(start, end)) { throw new SessionBatchError('invalidSelection'); }
	return { source, requestId, role: author, start, end };
}

function snapshot(roots: readonly SessionSelection[], snapshots: readonly SessionSnapshot[], options: SessionBatchOptions): Snapshot {
	const sources = new Map<string, Message[]>();
	const messages = new Map<string, Message>();
	let size = 0;
	let selections = roots.length;
	if (snapshots.length > maxSources || selections > maxSelections) { throw new SessionBatchError('size'); }
	for (const item of snapshots) {
		options.signal?.throwIfAborted();
		if (!item || !identifier(item.source) || sources.has(item.source) || !Array.isArray(item.messages)) { throw new SessionBatchError('invalidSnapshot'); }
		const source = item.source;
		const list: Message[] = [];
		sources.set(source, list);
		if (messages.size + item.messages.length > maxMessages) { throw new SessionBatchError('size'); }
		for (const entry of item.messages) {
			if (!entry || !identifier(entry.requestId) || !role(entry.role) || typeof entry.text !== 'string'
				|| (entry.references !== undefined && !Array.isArray(entry.references))) { throw new SessionBatchError('invalidSnapshot'); }
			size += entry.text.length;
			selections += entry.references?.length ?? 0;
			if (size > maxText || selections > maxSelections) { throw new SessionBatchError('size'); }
			const text = entry.text.replace(/\r\n?/g, '\n');
			if (!text.isWellFormed()) { throw new SessionBatchError('invalidSnapshot'); }
			const message: Message = {
				source, requestId: entry.requestId, role: entry.role, text, order: messages.size,
				label: '资料 ' + sources.size + ' · 消息 ' + (list.length + 1) + (entry.role === 'user' ? ' · 提问' : ' · 回答'),
				references: entry.references?.map((anchor: SessionAnchor) => {
					if (!anchor || !inside(text, anchor.start, anchor.end)) { throw new SessionBatchError('invalidSnapshot'); }
					return { start: anchor.start, end: anchor.end, selection: selection(anchor.selection) };
				}),
			};
			if (messages.has(key(message))) { throw new SessionBatchError('invalidSnapshot'); }
			list.push(message);
			messages.set(key(message), message);
		}
	}
	return { roots: roots.map(selection), sources, messages, fits: options.fits, isDeleted: options.isDeleted };
}

function union(graph: Snapshot, ranges: readonly SessionRange[]): readonly SessionRange[] {
	const result: SessionRange[] = [];
	const sorted = [...ranges].sort((a, b) => graph.messages.get(key(a))!.order - graph.messages.get(key(b))!.order || a.start - b.start);
	for (const range of sorted) {
		const last = result.at(-1);
		if (last && key(last) === key(range) && last.end >= range.start) {
			result[result.length - 1] = Object.freeze({ ...last, end: Math.max(last.end, range.end) });
		} else { result.push(Object.freeze(range)); }
	}
	return Object.freeze(result);
}

/** A shared selection can be reached through different parents. An earlier
 * path is sufficient only if it blocked no more sources than this path.
 * Both the local loader and deletion replay use this rule. */
export function rememberSessionPath<T>(paths: Map<T, (readonly string[])[]>, item: T, ancestors: readonly string[]): boolean {
	const previous = paths.get(item);
	if (previous?.some(path => path.every(source => ancestors.includes(source)))) { return false; }
	if (previous) { previous.push(ancestors); }
	else { paths.set(item, [ancestors]); }
	return true;
}

/** Evaluate each authorized edge before merging intervals. Two partial selections
 * cannot implicitly authorize an anchor that neither selection contains. */
function expand(graph: Snapshot, deleted: Set<string>, isDeleted?: SessionBatchOptions['isDeleted']) {
	const missing = new Set<string>();
	const seen = new Map<string, (readonly string[])[]>();
	const sources = new Set<string>();
	const ranges: SessionRange[] = [];
	const queue: { selected: SessionSelection; ancestors: readonly string[]; first: boolean }[] = [];
	const add = (selected: SessionSelection, ancestors: readonly string[]) => {
		// An excerpt may point to a source that refers back to the entire
		// original session. Do not use that loop to widen the excerpt.
		if (ancestors.includes(selected.source)) { return; }
		const id = selected.whole ? selected.source : key(selected) + '/' + selected.start + '/' + selected.end;
		const first = !seen.has(id);
		if (!rememberSessionPath(seen, id, ancestors)) { return; }
		if (ancestors.length >= maxDepth) { throw new SessionBatchError('depth'); }
		if (queue.length >= maxSelections) { throw new SessionBatchError('size'); }
		queue.push({ selected, ancestors, first });
	};
	for (const selected of graph.roots) { add(selected, []); }
	for (const { selected, ancestors, first } of queue) {
		const { source } = selected;
		if (!sources.has(source)) {
			sources.add(source);
			if (sources.size > maxSources) { throw new SessionBatchError('size'); }
			if (isDeleted?.(source)) { deleted.add(source); }
		}
		if (deleted.has(source)) { continue; }
		const messages = graph.sources.get(source);
		if (!messages?.length) { missing.add(source); continue; }
		const path = [...ancestors, source];
		const include = (message: Message, start: number, end: number) => {
			if (!inside(message.text, start, end)) { throw new SessionBatchError('invalidSelection'); }
			if (first) { ranges.push({ source, requestId: message.requestId, role: message.role, start, end }); }
			for (const anchor of message.references ?? []) {
				if (start <= anchor.start && end >= anchor.end) { add(anchor.selection, path); }
			}
		};
		if (selected.whole) {
			for (const message of messages) { if (message.text.length) { include(message, 0, message.text.length); } }
		} else {
			const message = graph.messages.get(key(selected));
			if (!message) { throw new SessionBatchError('invalidSelection'); }
			include(message, selected.start, selected.end);
		}
	}
	return { ranges: union(graph, ranges), missing: Object.freeze([...missing]) };
}

/** Remove accepted coverage without bridging an unselected gap. */
function remaining(graph: Snapshot, ranges: readonly SessionRange[], covered: readonly SessionRange[]): SessionRange[] {
	const result: SessionRange[] = [];
	let cursor = 0;
	for (const range of ranges) {
		const order = graph.messages.get(key(range))!.order;
		let start = range.start;
		// Both inputs are ordered by snapshot message and offset. One accepted
		// span may cover more than one disjoint input, so retain the cursor then.
		for (; cursor < covered.length; cursor++) {
			const other = covered[cursor];
			const position = graph.messages.get(key(other))!.order;
			if (position < order || position === order && other.end <= start) { continue; }
			if (position > order || other.start >= range.end) { break; }
			if (start < other.start) { result.push({ ...range, start, end: other.start }); }
			start = other.end;
			if (start >= range.end) { break; }
		}
		if (start < range.end) { result.push({ ...range, start }); }
	}
	return result;
}

function render(graph: Snapshot, ranges: readonly SessionRange[]): string {
	return ranges.map(range => {
		const message = graph.messages.get(key(range))!;
		return '【' + message.label + ' · [' + range.start + ',' + range.end + ')】\n' + message.text.slice(range.start, range.end);
	}).join('\n\n');
}

/** Probe geometrically before binary search. Avoid remeasuring every prefix of
 * a many-message conversation or repeatedly encoding a multi-megabyte tail. */
function fittingPrefix(length: number, initial: number, fits: (size: number) => boolean): number {
	let low = 0;
	let high = Math.min(length, initial);
	while (fits(high)) {
		if (high === length) { return high; }
		low = high;
		high = Math.min(length, high * 2);
	}
	while (low + 1 < high) {
		const size = Math.floor((low + high) / 2);
		if (fits(size)) { low = size; }
		else { high = size; }
	}
	return low;
}

function partition(graph: Snapshot, ranges: readonly SessionRange[], signal?: AbortSignal, offset = 0): readonly SessionBatch[] {
	if (!ranges.length) { return []; }
	const batches: SessionBatch[] = [];
	const fits = (values: readonly SessionRange[]) => {
		signal?.throwIfAborted();
		const ok = graph.fits(render(graph, values));
		signal?.throwIfAborted();
		return ok;
	};
	const append = (values: readonly SessionRange[]) => {
		const index = offset + batches.length + 1;
		if (index > maxBatches) { throw new SessionBatchError('batchLimit'); }
		const batch = { index, ranges: Object.freeze(values.map(range => Object.freeze(range))), text: render(graph, values) };
		Object.defineProperty(batch, 'text', { enumerable: false });
		batches.push(Object.freeze(batch));
	};
	if (fits(ranges)) {
		append(ranges);
	} else {
		// Keep summaries independent across sources so revocation need not replay siblings.
		for (let i = 0; i < ranges.length;) {
			let stop = i + 1;
			while (stop < ranges.length && ranges[stop].source === ranges[i].source) { stop++; }
			while (i < stop) {
				const count = fittingPrefix(stop - i, 1, n => fits(ranges.slice(i, i + n)));
				if (count) {
					append(ranges.slice(i, i + count));
					i += count;
					continue;
				}
				const range = ranges[i++];
				const text = graph.messages.get(key(range))!.text;
				let start = range.start;
				const piece = (size: number) => ({ ...range, start, end: boundary(text, start + size) ? start + size : start + size + 1 });
				while (start < range.end) {
					const size = fittingPrefix(range.end - start, 128, n => fits([piece(n)]));
					if (!size) { throw new SessionBatchError('budget'); }
					const part = piece(size);
					append([part]);
					start = part.end;
				}
			}
		}
	}
	return Object.freeze(batches);
}

export function prepareSessionBatches(roots: readonly SessionSelection[], snapshots: readonly SessionSnapshot[], options: SessionBatchOptions): SessionBatchPlan {
	options.signal?.throwIfAborted();
	const graph = snapshot(roots, snapshots, options);
	const deleted = new Set<string>();
	const { ranges, missing } = expand(graph, deleted, options.isDeleted);
	const direct = ranges.length && options.fitsDirect?.(render(graph, ranges));
	const batches = partition(direct ? { ...graph, fits: () => true } : graph, ranges, options.signal);
	const plan = Object.freeze({ ranges, batches, missing, deleted: Object.freeze([...deleted]) });
	prepared.set(plan, graph);
	return plan;
}

export interface SessionBatchProgress {
	readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
	readonly completed: number;
	readonly total: number;
	/** Calls to read(), not HTTP delivery or confirmation that the model finished. */
	readonly dispatched: number;
	readonly missing: readonly string[];
	readonly deleted: readonly string[];
	readonly failure?: SessionBatchError['kind'];
}

export interface SessionBatchResult extends SessionBatchProgress {
	readonly status: Exclude<SessionBatchProgress['status'], 'running'>;
	readonly covered: readonly SessionRange[];
	/** Only available for immediate use after completion. Never serialized. */
	readonly summaries: readonly string[];
}

export interface SessionBatchReader {
	readonly signal: AbortSignal;
	/** Resolve only after a complete, successful, tool-free model reply. */
	readonly read: (batch: SessionBatch, signal: AbortSignal) => Promise<string>;
	readonly isDeleted?: (source: string) => boolean;
	readonly onDidDelete?: (listener: (source: string) => void) => IDisposable;
	readonly onProgress?: (progress: SessionBatchProgress) => void;
}

/** Consume one snapshot exactly once. Never dispatch a later batch until its
 * predecessor completed, and never let a late provider callback mutate a receipt. */
export async function runSessionBatches(plan: SessionBatchPlan, reader: SessionBatchReader): Promise<SessionBatchResult> {
	const graph = prepared.get(plan);
	if (!graph) { throw new SessionBatchError('invalidPlan'); }
	prepared.delete(plan);
	const { signal } = reader;
	const deleted = new Set(plan.deleted);
	const watched = new Set([...plan.ranges.map(range => range.source), ...plan.missing]);
	let allowed = plan.ranges;
	let missing = plan.missing;
	let pending = [...plan.batches];
	let completed: { batch: SessionBatch; summary: string }[] = [];
	let dispatched = 0;
	let current: { batch: SessionBatch; controller: AbortController } | undefined;
	let changed = false;
	let invalidated: SessionBatchError | undefined;
	const valid = (batch: SessionBatch) => remaining(graph, batch.ranges, allowed).length === 0;
	const coverage = () => union(graph, completed.flatMap(entry => entry.batch.ranges));
	const revoke = (source: string) => {
		if (!watched.delete(source)) { return; }
		deleted.add(source);
		changed = true;
		// Dropping a parent also removes indirect access, unless another explicit
		// path still authorizes the same interval.
		try { ({ ranges: allowed, missing } = expand(graph, deleted)); }
		catch (error) {
			// Removing a short path can expose an over-depth alternative. Fail
			// closed without throwing into a host deletion notification.
			allowed = [];
			invalidated = error instanceof SessionBatchError ? error : new SessionBatchError('invalidPlan');
		}
		if (current && !valid(current.batch)) { current.controller.abort(); }
	};
	const poll = () => {
		for (const source of watched) {
			if (graph.isDeleted?.(source) || reader.isDeleted?.(source)) { revoke(source); }
		}
	};
	const reconcile = () => {
		poll();
		if (invalidated) { throw invalidated; }
		if (!changed) { return; }
		changed = false;
		// A summary mixing revoked and live data cannot be redacted by string
		// matching. Re-read only its still-authorized, uncovered source ranges.
		completed = completed.filter(entry => valid(entry.batch));
		pending = [...partition(graph, remaining(graph, allowed, coverage()), signal, dispatched)];
	};
	const publish = (status: SessionBatchProgress['status'], failure?: SessionBatchError['kind']) => {
		const progress = Object.freeze({
			status, completed: completed.length, total: completed.length + pending.length,
			dispatched, missing, deleted: Object.freeze([...deleted]), ...(failure && { failure }),
		});
		try { reader.onProgress?.(progress); } catch { /* Progress is observational only. */ }
		return progress;
	};
	let status: SessionBatchResult['status'] = 'completed';
	let failure: SessionBatchError['kind'] | undefined;
	let subscription: IDisposable | undefined;
	const cancel = () => current?.controller.abort();
	signal.addEventListener('abort', cancel, { once: true });
	try {
		subscription = reader.onDidDelete?.(revoke);
		reconcile();
		publish('running');
		while (!signal.aborted) {
			reconcile();
			if (signal.aborted || !pending.length) { break; }
			const batch = pending[0];
			const controller = new AbortController();
			current = { batch, controller };
			dispatched++;
			let summary: string | undefined;
			try {
				const reading = abortable(reader.read(batch, controller.signal), controller.signal);
				publish('running');
				summary = await reading;
			} catch { /* A revoked source can be skipped; other failures stop the run. */ }
			finally { current = undefined; }
			poll();
			if (signal.aborted) { break; }
			if (!valid(batch)) { continue; }
			if (typeof summary !== 'string' || !summary.trim()) { throw new SessionBatchError('read'); }
			if (completed.reduce((size, entry) => size + entry.summary.length, summary.length) > maxSummaries) { throw new SessionBatchError('size'); }
			pending.shift();
			completed.push({ batch, summary });
			reconcile();
			publish('running');
		}
	} catch (error) {
		status = 'failed';
		failure = error instanceof SessionBatchError ? error.kind : 'read';
	} finally {
		signal.removeEventListener('abort', cancel);
		subscription?.dispose();
	}
	if (signal.aborted) { status = 'cancelled'; failure = undefined; }
	if (changed) { completed = completed.filter(entry => valid(entry.batch)); }
	const result = {
		...publish(status, failure), status, covered: coverage(),
		summaries: Object.freeze(status === 'completed' ? completed.map(entry => entry.summary) : []),
	};
	Object.defineProperty(result, 'summaries', { enumerable: false });
	return Object.freeze(result);
}
