/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../../base/common/event.js';
import { StringSHA1 } from '../../../base/common/hash.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { generateUuid } from '../../../base/common/uuid.js';

const builtins = ['write_file', 'edit_file', 'delete_file', 'run_command', 'read_file', 'NotebookRead', 'NotebookEdit', 'Skill'] as const;
const tools = [...builtins, 'worktree', 'external'] as const;
const reviews = ['accepted', 'reverted', 'restored'] as const;
const actions = ['requested', 'approved', 'denied', 'started', 'completed', 'failed', 'cancelled', 'committed', ...reviews, 'notRun'] as const;
const approvals = ['user', 'policy', 'explicit', 'review'] as const;
const scopes = ['workspace', 'isolated', 'external'] as const;

export type AuditTool = typeof tools[number];
export type AuditAction = typeof actions[number];
export type AuditApproval = typeof approvals[number];
export type AuditScope = typeof scopes[number];
type Review = typeof reviews[number];

export function isAuditedTool(name: string): name is Exclude<AuditTool, 'external' | 'worktree'> {
	return builtins.some(tool => tool === name);
}

interface AuditIdentity {
	readonly session: string;
	readonly request: string;
	readonly call: string;
	readonly operation: string;
	readonly tool: AuditTool;
	readonly scope: AuditScope;
	readonly delegated: boolean;
}

export interface AuditEvent extends AuditIdentity {
	readonly time: number;
	readonly sequence: number;
	readonly action: AuditAction;
	readonly approval?: AuditApproval;
	readonly file?: string;
	readonly hunk?: string;
}

/** Only a recorded reversal confirms an undo. A dismissed review can also
 * have status 'rejected', without any change to the file on disk. */
export function undoReceipts(entries: readonly AuditEvent[], sessionId: string, requestId: string): ReadonlyMap<string, number> {
	const session = auditKey(sessionId), request = auditKey(requestId);
	const receipts = new Map<string, number>();
	for (const entry of entries) {
		if (entry.session === session && entry.request === request && entry.hunk && entry.file
			&& (entry.action === 'restored' || entry.action === 'reverted')) {
			receipts.set(entry.file + entry.hunk, entry.time);
		}
	}
	return receipts;
}

export interface AuditCall {
	record(action: AuditAction, approval?: AuditApproval, filePath?: string, hunkId?: string): void;
}

const retention = 30 * 24 * 60 * 60 * 1000;
const capacity = 512;
const fields = new Set<keyof AuditEvent>(['time', 'sequence', 'session', 'request', 'call', 'operation', 'tool', 'scope', 'delegated', 'action', 'approval', 'file', 'hunk']);
const isKey = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const valid = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= limit;
const isReview = (action: AuditAction): action is Review => reviews.some(value => value === action);

/** Correlation only. A local digest is neither proof of authorization nor an executable identity. */
export function auditKey(text: string): string {
	const hash = new StringSHA1();
	hash.update(JSON.stringify(text));
	return hash.digest();
}

function validEvent(value: unknown, now: number): value is AuditEvent {
	if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).every(key => fields.has(key as keyof AuditEvent))) { return false; }
	const e = value as AuditEvent;
	return Number.isSafeInteger(e.time) && e.time > now - retention && e.time <= now
		&& Number.isSafeInteger(e.sequence) && e.sequence > 0 && e.sequence <= Number.MAX_SAFE_INTEGER - capacity
		&& isKey(e.session) && isKey(e.request) && isKey(e.call)
		&& typeof e.operation === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(e.operation)
		&& tools.includes(e.tool) && scopes.includes(e.scope) && typeof e.delegated === 'boolean' && actions.includes(e.action)
		&& (e.approval === undefined || approvals.includes(e.approval))
		&& (e.file === undefined || isKey(e.file)) && (e.hunk === undefined || !!e.file && isKey(e.hunk))
		&& (e.action !== 'committed' && !isReview(e.action) || !!e.hunk);
}

function sameOperation(a: AuditIdentity, b: AuditIdentity): boolean {
	return a.operation === b.operation && a.session === b.session && a.request === b.request && a.call === b.call
		&& a.tool === b.tool && a.scope === b.scope && a.delegated === b.delegated;
}

/** Bounded local observations. Never synthesize an approval, completion or
 * rollback from neighbouring events. An older portion of a call can expire. */
export class ToolAudit extends Disposable {
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private entries: AuditEvent[] = [];
	private sequence = 0;
	// In-memory only. Don't leave a list of deleted session identifiers in storage.
	private readonly forgotten = new Set<string>();

	private prune(now: number): void {
		this.entries = this.entries.filter(event => event.time > now - retention);
	}

	get size(): number {
		this.prune(Date.now());
		return this.entries.length;
	}

	begin(sessionId: string | undefined, requestId: string | undefined, toolCallId: string | undefined,
		tool: AuditTool, scope: AuditScope, delegated: boolean): AuditCall | undefined {
		if (this._store.isDisposed || !valid(sessionId, 4096) || !valid(requestId, 512)
			|| toolCallId !== undefined && !valid(toolCallId, 1024)
			|| !tools.includes(tool) || !scopes.includes(scope) || typeof delegated !== 'boolean') { return undefined; }
		const session = auditKey(sessionId);
		if (this.forgotten.has(session)) { return undefined; }
		const operation = generateUuid();
		const identity: AuditIdentity = { session, request: auditKey(requestId), call: auditKey(toolCallId ?? operation), operation, tool, scope, delegated };
		return {
			record: (action, approval, filePath, hunkId) => {
				if (!actions.includes(action) || approval !== undefined && !approvals.includes(approval)
					|| filePath !== undefined && !valid(filePath, 8192) || hunkId !== undefined && !valid(hunkId, 512)) { return; }
				this.append(identity, action, approval, filePath && auditKey(filePath), hunkId && auditKey(hunkId));
			},
		};
	}

	private append(owner: AuditIdentity, action: AuditAction, approval?: AuditApproval, file?: string, hunk?: string): void {
		if (this._store.isDisposed || this.forgotten.has(owner.session)) { return; }
		const now = Date.now();
		this.prune(now);
		const { session, request, call, operation, tool, scope, delegated } = owner;
		const event: AuditEvent = {
			session, request, call, operation, tool, scope, delegated, time: now, sequence: this.sequence + 1, action,
			...(approval && { approval }), ...(file && { file }), ...(hunk && { hunk }),
		};
		if (!validEvent(event, now)) { return; }
		if (isReview(action) && !this.entries.some(e => e.action === 'committed' && sameOperation(e, event) && e.hunk === hunk && e.file === file)) { return; }
		if (hunk && this.entries.some(e => e.operation === operation && e.hunk === hunk && e.file === file && e.action === action)) { return; }
		this.sequence = event.sequence;
		this.entries.push(Object.freeze(event));
		if (this.entries.length > capacity) { this.entries.shift(); }
		this.changed.fire();
	}

	review(sessionId: string | undefined, requestId: string | undefined, filePath: string, hunkId: string, action: Review): void {
		if (!valid(sessionId, 4096) || !valid(requestId, 512) || !valid(filePath, 8192) || !valid(hunkId, 512) || !isReview(action)) { return; }
		const session = auditKey(sessionId), request = auditKey(requestId), file = auditKey(filePath), hunk = auditKey(hunkId);
		this.prune(Date.now());
		const matches = this.entries.filter(e => e.action === 'committed' && e.session === session && e.request === request && e.file === file && e.hunk === hunk);
		if (matches.length === 1) { this.append(matches[0], action, undefined, file, hunk); }
	}

	list(sessionId: string, filePath?: string): readonly AuditEvent[] {
		if (!valid(sessionId, 4096) || filePath !== undefined && !valid(filePath, 8192)) { return []; }
		this.prune(Date.now());
		const session = auditKey(sessionId);
		const events = this.entries.filter(event => event.session === session);
		if (filePath === undefined) { return events; }
		const file = auditKey(filePath);
		const operations = new Set(events.filter(event => event.file === file).map(event => event.operation));
		return events.filter(event => event.file === file || !event.file && operations.has(event.operation));
	}

	forget(sessionId: string): void {
		if (this._store.isDisposed || !valid(sessionId, 4096)) { return; }
		const session = auditKey(sessionId);
		this.forgotten.add(session);
		const count = this.entries.length;
		this.entries = this.entries.filter(event => event.session !== session);
		if (this.entries.length !== count) { this.changed.fire(); }
	}

	/** False means the caller must leave the stored history untouched. A
	 * recognized envelope can still contain expired or invalid individual events. */
	load(serialized: string | undefined): boolean {
		if (this._store.isDisposed || this.sequence) { return false; }
		if (serialized === undefined) { return true; }
		if (!valid(serialized, 384 * 1024)) { return false; }
		let data: unknown;
		try { data = JSON.parse(serialized); } catch { return false; }
		const source = data as { version?: unknown; events?: unknown };
		if (!source || source.version !== 1 || !Array.isArray(source.events) || Object.keys(source).length !== 2) { return false; }
		const now = Date.now();
		const owners = new Map<string, AuditIdentity>();
		for (const event of source.events.slice(-capacity)) {
			if (!validEvent(event, now) || event.sequence <= this.sequence || this.forgotten.has(event.session)) { continue; }
			const owner = owners.get(event.operation);
			if (owner && !sameOperation(owner, event)) { continue; }
			owners.set(event.operation, event);
			this.sequence = event.sequence;
			this.entries.push(Object.freeze(event));
		}
		return true;
	}

	serialize(): string {
		this.prune(Date.now());
		return JSON.stringify({ version: 1, events: this.entries });
	}

	override dispose(): void {
		this.entries.length = 0;
		this.forgotten.clear();
		super.dispose();
	}
}
