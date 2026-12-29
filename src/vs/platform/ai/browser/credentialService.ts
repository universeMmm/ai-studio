/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Credential Service
 *  Stores API keys via VS Code SecretStorage, bound to provider and endpoint origin.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../base/common/async.js';
import { encodeBase64, VSBuffer } from '../../../base/common/buffer.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { createDecorator } from '../../../platform/instantiation/common/instantiation.js';
import { ISecretStorageService } from '../../../platform/secrets/common/secrets.js';
import { ConfigurationTarget, IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { getAICredentialTarget, getConfiguredAICredentialTarget, type AICredentialTarget } from '../common/aiSecurityConfiguration.js';

export const IAIKeychainService = createDecorator<IAIKeychainService>('aiKeychainService');

export interface AICredentialMigrationState {
	readonly reason: 'unknownTarget' | 'conflict' | 'storageUnavailable' | 'verificationFailed' | 'cleanupFailed';
	/** Original local user binding, with no path, query, fragment or URL credentials. */
	readonly target?: AICredentialTarget;
}

export interface IAIKeychainService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeApiKey: Event<void>;
	/** Changes to the same provider and origin, including edits from other windows. */
	apiKeyChanges?(target: AICredentialTarget): Event<void>;
	readonly migrationState: AICredentialMigrationState | undefined;
	readonly onDidChangeMigrationState: Event<AICredentialMigrationState | undefined>;
	retryMigration(apiKey: string, target: AICredentialTarget): Promise<boolean>;
	getApiKey(target?: AICredentialTarget): Promise<string | undefined>;
	setApiKey(apiKey: string, target?: AICredentialTarget, options?: { requirePersisted: boolean }): Promise<void>;
	deleteApiKey(target?: AICredentialTarget): Promise<void>;
}

// Coordinate AI credential writers across same-origin workbench windows. In
// hosts without Web Locks we can serialize only writers in the current process.
const writes = new Sequencer();
function withCredentialLock<T>(write: () => Promise<T>): Promise<T> {
	const locks = globalThis.navigator?.locks;
	return locks ? locks.request('ai-studio.credential-update', write) : writes.queue(write);
}

// Keep no second plaintext copy while waiting for a user to confirm a retry.
async function fingerprint(value: string): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	return encodeBase64(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}

type PersistenceFailure = 'storageUnavailable' | 'conflict' | 'verificationFailed';

export class AIKeychainService extends Disposable implements IAIKeychainService {
	declare readonly _serviceBrand: undefined;
	private readonly _migration: Promise<void>;
	private readonly _onDidChangeApiKey = this._register(new Emitter<string>());
	readonly onDidChangeApiKey: Event<void> = Event.map(this._onDidChangeApiKey.event, () => undefined, this._store);
	private readonly _onDidChangeMigrationState = this._register(new Emitter<AICredentialMigrationState | undefined>());
	readonly onDidChangeMigrationState = this._onDidChangeMigrationState.event;
	private _pending?: { state: AICredentialMigrationState; source: string };
	get migrationState(): AICredentialMigrationState | undefined { return this._pending?.state; }

	constructor(
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ILogService private readonly logService: ILogService,
	) {
		super();
		this._register(this.secretStorageService.onDidChangeSecret(key => {
			if (key.startsWith('ai-studio.apiKey.v2:')) { this._onDidChangeApiKey.fire(key); }
		}));
		this._register(this.configurationService.onDidChangeConfiguration(event => {
			if (this._pending && event.affectsConfiguration('ai.apiKey') && !this._legacyKey()) { this._clearPending(); }
		}));
		// Capture the old user-selected destination before any asynchronous settings changes.
		this._migration = this._startMigration().catch(() => {
			this.logService.warn('[AIKeychain] User credential migration could not finish. No plaintext fallback will be used.');
		});
	}

	apiKeyChanges(target: AICredentialTarget): Event<void> {
		const key = this._secretKey(target);
		// Keep the storage key private, even for the window-wide event.
		return (listener, thisArgs, disposables) => this._onDidChangeApiKey.event(changed => {
			if (changed === key) { listener.call(thisArgs, undefined); }
		}, undefined, disposables);
	}

	async getApiKey(target = getConfiguredAICredentialTarget(this.configurationService)): Promise<string | undefined> {
		const key = this._secretKey(target);
		await this._migration;
		try { return (await this.secretStorageService.get(key)) || undefined; }
		catch { throw new Error('Credential storage is unavailable.'); }
	}

	async setApiKey(apiKey: string, target = getConfiguredAICredentialTarget(this.configurationService), options?: { requirePersisted: boolean }): Promise<void> {
		if (typeof apiKey !== 'string' || !apiKey.trim()) { throw new Error('API key must not be empty.'); }
		const key = this._secretKey(target);
		await this._migration;
		await withCredentialLock(async () => {
			if (options?.requirePersisted) {
				const failure = await this._savePersistent(key, apiKey);
				if (failure === 'conflict') { throw new Error('This destination already has a different credential.'); }
				if (failure === 'verificationFailed') { throw new Error('Credential storage could not be verified.'); }
				if (failure) { throw new Error('Persistent secret storage is required to replace a legacy credential.'); }
			} else {
				// Only an ordinary, explicit key edit may replace an existing binding.
				try { await this.secretStorageService.set(key, apiKey); }
				catch { throw new Error('Credential storage is unavailable.'); }
			}
		});
		this._onDidChangeApiKey.fire(key);
	}

	async deleteApiKey(target = getConfiguredAICredentialTarget(this.configurationService)): Promise<void> {
		const key = this._secretKey(target);
		await this._migration;
		try { await withCredentialLock(() => this.secretStorageService.delete(key)); }
		catch { throw new Error('Credential storage is unavailable.'); }
		this._onDidChangeApiKey.fire(key);
	}

	private _secretKey(target: AICredentialTarget): string {
		const normalized = getAICredentialTarget(target.provider, target.origin);
		return `ai-studio.apiKey.v2:${normalized.provider}:${encodeURIComponent(normalized.origin)}`;
	}

	private _legacyKey(): string | undefined {
		// Migrate only the local user's old value, never a policy/default/remote value.
		const configuredKey = this.configurationService.inspect<string>('ai.apiKey').userLocalValue;
		return typeof configuredKey === 'string' && configuredKey.trim() ? configuredKey : undefined;
	}

	private _legacyTarget(): AICredentialTarget | undefined {
		const endpoint = this.configurationService.inspect<string>('ai.apiBase');
		const provider = this.configurationService.inspect<string>('ai.apiType');
		// A destination previously supplied only by a repository has no trustworthy binding.
		const ambiguous = [endpoint, provider].some(value => value.userLocalValue === undefined
			&& (value.userRemoteValue !== undefined || value.workspaceValue !== undefined || value.workspaceFolderValue !== undefined));
		if (ambiguous) { return undefined; }
		try { return Object.freeze(getAICredentialTarget(provider.userLocalValue ?? 'openai', endpoint.userLocalValue ?? '')); }
		catch { return undefined; }
	}

	private _clearPending(): void {
		if (this._pending) {
			this._pending = undefined;
			this._onDidChangeMigrationState.fire(undefined);
		}
	}

	private async _failed(reason: AICredentialMigrationState['reason'], original: string, target?: AICredentialTarget): Promise<false> {
		const current = this._legacyKey();
		if (!current) { this._clearPending(); return false; }
		if (original !== current) { reason = 'conflict'; target = this._legacyTarget(); }
		const source = await fingerprint(current);
		if (!this._legacyKey() || this._store.isDisposed) { this._clearPending(); return false; }
		const state = Object.freeze({ reason, ...(target && { target }) });
		this._pending = { state, source };
		this._onDidChangeMigrationState.fire(state);
		return false;
	}

	/** Reuse the same verified, non-overwriting write for old models and user settings. */
	private async _savePersistent(key: string, value: string, original?: string): Promise<PersistenceFailure | undefined> {
		try {
			const existing = await this.secretStorageService.get(key); // Initializes the storage backend.
			if (this._store.isDisposed || this.secretStorageService.type !== 'persisted') { return 'storageUnavailable'; }
			if ((existing && existing !== value) || (original !== undefined && original !== this._legacyKey())) { return 'conflict'; }
			if (!existing) { await this.secretStorageService.set(key, value); }
			const verified = await this.secretStorageService.get(key);
			if (this._store.isDisposed || this.secretStorageService.type !== 'persisted') { return 'storageUnavailable'; }
			return verified === value ? undefined : 'verificationFailed';
		} catch { return 'storageUnavailable'; }
	}

	private async _startMigration(): Promise<void> {
		// The unbound global ai-studio.apiKey secret has no provider/profile/origin
		// metadata. Never inspect, copy or delete it based on a window's settings.
		const original = this._legacyKey();
		if (!original) { return; }
		const target = this._legacyTarget();
		if (!target) { await this._failed('unknownTarget', original); return; }
		await this._migrate(original, target, target, original);
	}

	async retryMigration(apiKey: string, target: AICredentialTarget): Promise<boolean> {
		if (typeof apiKey !== 'string' || !apiKey.trim() || typeof target?.origin !== 'string' || !target.origin.trim()) { return false; }
		let destination: AICredentialTarget;
		try { destination = getAICredentialTarget(target.provider, target.origin); }
		catch { return false; }
		await this._migration;
		const pending = this._pending;
		const original = this._legacyKey();
		if (!original) { this._clearPending(); return false; }
		if (!pending || this._store.isDisposed) { return false; }
		if (await fingerprint(original) !== pending.source) {
			return this._failed('conflict', original, this._legacyTarget());
		}
		// Only the newly entered value may be sent to the confirmed destination.
		const migrated = await this._migrate(original, pending.state.target, destination, apiKey);
		if (migrated) { this._onDidChangeApiKey.fire(this._secretKey(destination)); }
		return migrated;
	}

	private async _migrate(original: string, source: AICredentialTarget | undefined, destination: AICredentialTarget, value: string): Promise<boolean> {
		try {
			return await withCredentialLock(async () => {
				if (this._store.isDisposed || this._legacyKey() !== original) { return this._failed('conflict', original, source); }
				const failure = await this._savePersistent(this._secretKey(destination), value, original);
				if (failure) { return this._failed(failure, original, source); }
				// Another window may have replaced the local setting during secure storage I/O.
				if (this._legacyKey() !== original) { return this._failed('conflict', original, source); }
				try { await this.configurationService.updateValue('ai.apiKey', undefined, ConfigurationTarget.USER_LOCAL); }
				catch { return this._failed('cleanupFailed', original, source); }
				if (this._legacyKey()) { return this._failed('cleanupFailed', original, source); }
				this._clearPending();
				return true;
			});
		} catch { return this._failed('storageUnavailable', original, source); }
	}
}
