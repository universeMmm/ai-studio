/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstat, realpath } from 'fs/promises';
import { basename, dirname, isAbsolute, resolve } from '../../../base/common/path.js';
import { extUriBiasedIgnorePathCase } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid, isUUID } from '../../../base/common/uuid.js';
import type { ExternalFileRequest, ExternalFileResult, ExternalFileTarget } from '../common/externalFileAccess.js';
import { nativeFileLimit } from '../common/nativeFileRequest.js';
import type { NativeFileRevision } from '../common/nativeFileTypes.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { isWindowsFileRoot, sameWindowsFilePath } from '../common/windowsFilePath.js';
import { probeNativeAIFile, readBoundNativeAIFile, writeNativeAIFile } from './nativeFile.js';
import type { LocalFileScope } from './worktreeGrants.js';

const denied = { ok: false, reason: 'denied' } as const;
const cancelled = { ok: false, reason: 'cancelled' } as const;
const expired = { ok: false, reason: 'expired' } as const;
const invalid = { ok: false, reason: 'invalidTarget' } as const;
const targetKeys = ['sessionId', 'requestId', 'toolCallId', 'tool', 'path'] as const;

interface Grant {
	readonly scope: LocalFileScope;
	readonly target: ExternalFileTarget;
	readonly controller: AbortController;
	readonly expiresAt: number;
	readonly revoke: () => void;
	phase: 'busy' | 'read' | 'commit';
	roots?: string;
	binding?: string;
	revision?: NativeFileRevision;
}

function fields(value: unknown, names: readonly string[]): boolean {
	return !!value && typeof value === 'object' && !Array.isArray(value)
		&& names.length === Object.keys(value).length && names.every(name => Object.hasOwn(value, name));
}

function validText(text: string, limit: number): boolean {
	return typeof text === 'string' && text.length > 0 && text.length <= limit && text.trim() === text
		&& text.isWellFormed() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text);
}

function valid(request: ExternalFileRequest): boolean {
	const target = request?.target;
	if (!fields(target, targetKeys) || !validText(target.sessionId, 2048) || !validText(target.requestId, 512) || !validText(target.toolCallId, 512)
		|| !['read_file', 'edit_file', 'write_file', 'undo'].includes(target.tool)
		|| !validText(target.path, 4096) || (process.platform === 'win32' ? !isWindowsFileRoot(target.path) : /[\\:]/.test(target.path))
		|| !isAbsolute(target.path) || resolve(target.path) !== target.path || !basename(target.path)) {
		return false;
	}
	if (request.kind === 'prepare') { return fields(request, ['kind', 'target']); }
	if (typeof request.ticket !== 'string' || !isUUID(request.ticket)) { return false; }
	if (request.kind === 'commit') { return fields(request, ['kind', 'target', 'ticket', 'bytes']) && request.bytes instanceof Uint8Array; }
	return (request.kind === 'read' || request.kind === 'cancel') && fields(request, ['kind', 'target', 'ticket']);
}

// Include all roots, even unrelated ones. A changed workspace invalidates the
// pending decision. The external target never becomes an authorized directory.
async function workspaceStamp(scope: LocalFileScope, path: string): Promise<string | undefined> {
	if (!scope.workspace || !scope.roots.length || !scope.isCurrent()) { return undefined; }
	const file = URI.file(path);
	const roots = [];
	for (const root of scope.roots) {
		if (root.scheme !== 'file' || root.authority || root.query || root.fragment || !isAbsolute(root.fsPath)
			|| extUriBiasedIgnorePathCase.isEqualOrParent(file, root)) { return undefined; }
		if (process.platform === 'win32' && !isWindowsFileRoot(root.fsPath)) { return undefined; }
		const canonical = await realpath(root.fsPath);
		if (process.platform === 'win32' && !sameWindowsFilePath(root.fsPath, canonical)) { return undefined; }
		if (extUriBiasedIgnorePathCase.isEqualOrParent(file, URI.file(canonical))) { return undefined; }
		const info = await lstat(canonical, { bigint: true });
		if (!info.isDirectory()) { return undefined; }
		roots.push([root.fsPath, canonical, String(info.dev), String(info.ino), String(info.birthtimeNs)]);
	}
	return JSON.stringify(roots);
}

/**
 * The workbench requests a metadata-only ticket, then asks the user. An
 * approved read consumes it. A write has one local preview read, followed
 * by one version-checked update. Only the native revision survives preview.
 */
export class ExternalFileGrants {
	private readonly grants = new Map<string, Grant>();
	// Remember only a bounded set of expired nonces to explain late clicks.
	private readonly expired = new Set<string>();

	constructor(private readonly executable: string, private readonly lifetimeMs = 120_000) { }

	private reserve(scope: LocalFileScope, target: ExternalFileTarget, ticket: string): Grant | undefined {
		if (this.grants.size >= 64 || !Number.isSafeInteger(this.lifetimeMs) || this.lifetimeMs <= 0) { return undefined; }
		const { sender } = scope;
		let count = 0;
		for (const grant of this.grants.values()) {
			if (grant.scope.sender !== sender) { continue; }
			const other = grant.target;
			if (++count >= 8 || (other.sessionId === target.sessionId && other.requestId === target.requestId && other.toolCallId === target.toolCallId)) { return undefined; }
		}
		const controller = new AbortController();
		const revoke = () => {
			if (!this.grants.delete(ticket)) { return; }
			clearTimeout(timer);
			sender.removeListener('destroyed', revoke);
			sender.removeListener('did-navigate', revoke);
			sender.removeListener('render-process-gone', revoke);
			controller.abort();
		};
		const timer = setTimeout(() => {
			this.rememberExpiry(ticket);
			revoke();
		}, this.lifetimeMs);
		sender.once('destroyed', revoke);
		sender.once('did-navigate', revoke);
		sender.once('render-process-gone', revoke);
		const grant: Grant = { scope, target: { ...target }, controller, expiresAt: Date.now() + this.lifetimeMs, revoke, phase: 'busy' };
		this.grants.set(ticket, grant);
		return grant;
	}

	private rememberExpiry(ticket: string): void {
		this.expired.add(ticket);
		if (this.expired.size > 128) { this.expired.delete(this.expired.values().next().value!); }
	}

	async run(scope: LocalFileScope, request: ExternalFileRequest, signal: AbortSignal): Promise<ExternalFileResult> {
		if (!valid(request)) { return invalid; }
		if (isSensitiveFile(request.target.path)) { return { ok: false, reason: 'sensitive' }; }
		const { kind } = request;
		const ticket = kind === 'prepare' ? generateUuid() : request.ticket;
		const grant = kind === 'prepare' ? this.reserve(scope, request.target, ticket) : this.grants.get(ticket);
		if (!grant) { return this.expired.has(ticket) ? expired : denied; }
		if (grant.scope.sender !== scope.sender || !targetKeys.every(key => request.target[key] === grant.target[key])) { return denied; }
		if (kind === 'cancel' || signal.aborted) { grant.revoke(); return cancelled; }
		if (kind !== 'prepare' && kind !== grant.phase) { return denied; }
		// Claim this phase before the first await. Explicit revocation is still
		// possible while the native helper or a workspace check is running.
		grant.phase = 'busy';
		const lifetime = grant.controller.signal;
		signal.addEventListener('abort', grant.revoke, { once: true, signal: lifetime });
		const stop = () => {
			if (this.expired.has(ticket) || Date.now() >= grant.expiresAt) { this.rememberExpiry(ticket); return expired; }
			if (lifetime.aborted) { return cancelled; }
			if (scope.workspace !== grant.scope.workspace || !scope.isCurrent() || !grant.scope.isCurrent()) { return denied; }
			return undefined;
		};
		try {
			const { path, tool } = grant.target;
			const root = dirname(path);
			const name = basename(path);
			const interrupted = stop();
			if (interrupted) { return interrupted; }
			if (kind === 'commit' && request.bytes.byteLength > nativeFileLimit) { return { ok: false, reason: 'tooLarge' }; }
			const bytes = kind === 'commit' ? new Uint8Array(request.bytes) : undefined;
			const roots = await workspaceStamp(scope, path);
			if (!roots || grant.roots && grant.roots !== roots) { return denied; }
			const stopped = stop();
			if (stopped) { return stopped; }
			if (kind === 'prepare') {
				const result = await probeNativeAIFile(root, name, lifetime, this.executable);
				const ended = stop();
				if (ended) { return ended; }
				if (!result.ok) { return result; }
				grant.binding = result.binding;
				grant.roots = roots;
				grant.phase = 'read';
				return { ok: true, ticket, expiresAt: grant.expiresAt };
			}
			if (kind === 'read' && grant.binding) {
				const result = await readBoundNativeAIFile(root, name, grant.binding, nativeFileLimit, lifetime, this.executable);
				const ended = stop();
				if (ended) { return ended; }
				if (!result.ok) { return result; }
				if (tool !== 'read_file') {
					grant.revision = { identity: result.identity, version: result.version };
					grant.phase = 'commit';
				}
				return result;
			}
			if (bytes && grant.revision && tool !== 'read_file') {
				// Once dispatched, a write must report the real result, including
				// any incomplete recovery. Never turn it into a late cancellation.
				return await writeNativeAIFile(root, name, bytes, grant.revision, lifetime, this.executable);
			}
			return denied;
		} catch {
			return lifetime.aborted ? cancelled : denied;
		} finally {
			if (grant.phase === 'busy') { grant.revoke(); }
		}
	}
}
