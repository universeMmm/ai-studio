/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { StringSHA1 } from '../../../../../base/common/hash.js';
import { URI } from '../../../../../base/common/uri.js';
import { type IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';

const storageKey = 'chat.studioSessionGrants.v1';
const maxGrants = 1024;
const maxDeleted = 512;
const workspacePattern = /^[0-9a-f]{32}$/;
const pointerPattern = /^studio\.(?:wholeSession|sessionExcerpt)\.[0-9a-f]{40}$/;

interface GrantState {
	readonly grants: [source: string, pointer: string][];
	readonly deleted: string[];
}

function digest(value: string): string {
	const hash = new StringSHA1();
	hash.update(storageKey + '\0' + value);
	return hash.digest();
}

function isDigest(value: unknown): value is string {
	return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function parseState(raw: string | undefined): GrantState | undefined {
	if (raw === undefined) { return { grants: [], deleted: [] }; }
	// A full ledger with 1024 digest pairs and 512 tombstones fits in 112 KiB.
	if (typeof raw !== 'string' || raw.length > 112 * 1024) { return undefined; }
	const state: GrantState = JSON.parse(raw);
	if (!state || Object.keys(state).length !== 2 || !Array.isArray(state.grants) || state.grants.length > maxGrants
		|| !Array.isArray(state.deleted) || state.deleted.length > maxDeleted || !state.deleted.every(isDigest)) { return undefined; }
	const deleted = new Set(state.deleted);
	if (deleted.size !== state.deleted.length) { return undefined; }
	const pointers = new Set<string>();
	for (const pair of state.grants) {
		if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isDigest)
			|| deleted.has(pair[0]) || pointers.has(pair[1])) { return undefined; }
		pointers.add(pair[1]);
	}
	// JSON.parse otherwise silently accepts a repeated key that overwrites revocations.
	return JSON.stringify(state) === raw ? state : undefined;
}

/** Local evidence of a picker choice. A session URI or content hash alone never authorizes reading. */
export class StudioSessionGrants {
	private cached?: { raw: string; state: GrantState };
	private readonly pendingDeletions = new Set<string>();
	private failedClosed = false;

	constructor(
		private readonly storage: Pick<IStorageService, 'get' | 'store'>,
		private readonly currentWorkspace: () => string,
	) { }

	/** Also identifies nested sources in local UI hints. A digest is never a pointer grant. */
	sourceDigest(resource: URI): string | undefined {
		try {
			const current = this.currentWorkspace();
			if (typeof current !== 'string' || !workspacePattern.test(current) || !URI.isUri(resource)
				|| resource.scheme !== 'ai-studio-session' || resource.query !== '' || resource.fragment !== ''
				|| typeof resource.authority !== 'string' || !workspacePattern.test(resource.authority) || resource.authority === current
				|| typeof resource.path !== 'string' || !/^\/[a-zA-Z0-9_-]{1,256}$/.test(resource.path)) { return undefined; }
			return digest(current + '\0' + resource.authority + '\0' + resource.path);
		} catch { return undefined; }
	}

	private read(): GrantState | undefined {
		try {
			const raw = this.storage.get(storageKey, StorageScope.WORKSPACE);
			if (this.cached && this.cached.raw === raw) { return this.cached.state; }
			const state = parseState(raw);
			this.cached = raw && state ? { raw, state } : undefined;
			return state;
		} catch { return undefined; }
	}

	private write(state: GrantState): boolean {
		try {
			const raw = JSON.stringify(state);
			this.storage.store(storageKey, raw, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			if (this.storage.get(storageKey, StorageScope.WORKSPACE) !== raw) { return false; }
			this.cached = { raw, state };
			return true;
		} catch { return false; }
	}

	allow(resource: URI, id: string): void {
		const source = this.sourceDigest(resource);
		if (!source || this.failedClosed || this.pendingDeletions.has(source) || typeof id !== 'string' || !pointerPattern.test(id)) { return; }
		const state = this.read();
		if (!state || state.deleted.includes(source)) { return; }
		const pointer = digest(source + '\0' + id);
		const grants = state.grants.filter(pair => pair[1] !== pointer);
		grants.push([source, pointer]);
		this.write({ grants: grants.slice(-maxGrants), deleted: state.deleted });
	}

	includes(resource: URI, id: string): boolean {
		const source = this.sourceDigest(resource);
		if (!source || this.failedClosed || this.pendingDeletions.has(source) || typeof id !== 'string' || !pointerPattern.test(id)) { return false; }
		const pointer = digest(source + '\0' + id);
		return this.read()?.grants.some(pair => pair[0] === source && pair[1] === pointer) ?? false;
	}

	markDeleted(resource: URI): void {
		const source = this.sourceDigest(resource);
		if (!source) { return; }
		// Revoke even during synchronous storage notifications or an unavailable store.
		this.pendingDeletions.add(source);
		const state = this.read();
		if (state) {
			const grants = state.grants.filter(pair => pair[0] !== source);
			const deleted = state.deleted.filter(key => key !== source);
			deleted.push(source);
			if (this.write({ grants, deleted: deleted.slice(-maxDeleted) })) { this.pendingDeletions.delete(source); }
		}
		if (this.pendingDeletions.size > maxDeleted) {
			// Never forget an unpersisted revocation and then trust an older grant.
			this.failedClosed = true;
			this.pendingDeletions.delete(this.pendingDeletions.values().next().value!);
		}
	}

	isDeleted(resource: URI): boolean {
		const source = this.sourceDigest(resource);
		return !!source && this.hasDeletedSource([source]);
	}

	hasDeletedSource(digests: readonly string[]): boolean {
		if (digests.some(source => this.pendingDeletions.has(source))) { return true; }
		const deleted = this.read()?.deleted;
		return !!deleted?.length && digests.some(source => deleted.includes(source));
	}
}
