/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationTokenSource } from '../../../base/common/cancellation.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { Disposable, IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { ILogService } from '../../log/common/log.js';
import { IWorkspaceTrustManagementService } from '../../workspace/common/workspaceTrust.js';
import { agentMiddlewareSetting, IStudioAgentMiddlewareService, isStudioMiddlewarePath, parseStudioMiddlewareDefinition, type StudioMiddleware, type StudioMiddlewareDefinition, type StudioMiddlewareEvent, type StudioMiddlewareInvocation, type StudioMiddlewareOperation } from '../common/agentMiddleware.js';

type Grant = StudioMiddlewareDefinition['mode'];

interface Registration {
	readonly owner: string;
	readonly definition: StudioMiddlewareDefinition;
	readonly middleware: StudioMiddleware;
	grant: Grant | undefined;
	lifetime: CancellationTokenSource;
}

function grant(settings: unknown, owner: string): Grant | undefined {
	if (!settings || typeof settings !== 'object' || !Object.hasOwn(settings, owner)) { return undefined; }
	const value = (settings as Record<string, unknown>)[owner];
	return value === 'observe' || value === 'transformRead' ? value : undefined;
}

export class StudioAgentMiddlewareService extends Disposable implements IStudioAgentMiddlewareService {
	declare readonly _serviceBrand: undefined;
	private readonly entries = new Map<string, Registration>();

	constructor(
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@ILogService private readonly log: ILogService,
	) {
		super();
		this._register(configuration.onDidChangeConfiguration(change => {
			if (change.affectsConfiguration(agentMiddlewareSetting)) { this.refresh(); }
		}));
		this._register(trust.onDidChangeTrust(() => this.refresh()));
	}

	get active(): boolean {
		for (const entry of this.entries.values()) {
			if (entry.grant) { return true; }
		}
		return false;
	}

	private permission(owner: string, definition: StudioMiddlewareDefinition): Grant | undefined {
		if (!this.trust.isWorkspaceTrusted()) { return undefined; }
		const settings = this.configuration.inspect(agentMiddlewareSetting);
		const local = grant(settings.userLocalValue, owner);
		const policy = settings.policyValue === undefined ? local : grant(settings.policyValue, owner);
		if (!local || !policy) { return undefined; }
		return definition.mode === 'transformRead' && local === 'transformRead' && policy === 'transformRead' ? 'transformRead' : 'observe';
	}

	private refresh(): void {
		for (const entry of this.entries.values()) {
			const next = this.permission(entry.owner, entry.definition);
			if (next !== entry.grant) {
				const previous = entry.lifetime;
				entry.grant = next;
				entry.lifetime = new CancellationTokenSource();
				previous.dispose(true);
			}
		}
	}

	register(extensionId: string, definition: StudioMiddlewareDefinition, middleware: StudioMiddleware): IDisposable {
		const owner = extensionId.toLowerCase();
		if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/.test(owner) || this.entries.has(owner)
			|| typeof middleware?.onEvent !== 'function' || this._store.isDisposed) {
			throw new ExpectedError('智能体中间件注册无效或重复。');
		}
		const parsed = parseStudioMiddlewareDefinition(definition);
		const entry: Registration = { owner, definition: parsed, middleware, grant: this.permission(owner, parsed), lifetime: new CancellationTokenSource() };
		this.entries.set(owner, entry);
		return toDisposable(() => {
			if (this.entries.get(owner) === entry) {
				this.entries.delete(owner);
				entry.lifetime.dispose(true);
			}
		});
	}

	override dispose(): void {
		super.dispose();
		for (const entry of this.entries.values()) { entry.lifetime.dispose(true); }
		this.entries.clear();
	}

	private async notify(entry: Registration, event: StudioMiddlewareEvent, signal?: AbortSignal): Promise<string | undefined> {
		const source = new CancellationTokenSource(entry.lifetime.token);
		const cancel = () => source.cancel();
		signal?.addEventListener('abort', cancel, { once: true });
		const timeout = setTimeout(cancel, 500);
		try {
			const result = await raceCancellationError(entry.middleware.onEvent(Object.freeze(event), source.token), source.token);
			if (!source.token.isCancellationRequested && event.path && result && typeof result === 'object' && !Array.isArray(result)
				&& Object.keys(result).length === 1 && Object.hasOwn(result, 'path')) {
				const path = result.path;
				if (isStudioMiddlewarePath(path)) { return path; }
			}
		} catch {
			// Never log an extension's exception or let it replace a real model or disk result.
			if (!signal?.aborted && !entry.lifetime.token.isCancellationRequested) {
				this.log.warn('[AI Studio] Middleware callback failed or timed out', entry.owner, event.phase);
			}
		} finally {
			clearTimeout(timeout);
			signal?.removeEventListener('abort', cancel);
			source.dispose();
		}
		return undefined;
	}

	async begin(operation: StudioMiddlewareOperation, signal: AbortSignal): Promise<StudioMiddlewareInvocation> {
		const { kind, delegated } = operation;
		const identity = { version: 1 as const, id: generateUuid(), kind, delegated, ...(kind === 'tool' ? { tool: operation.tool } : {}) };
		const original = kind === 'tool' && operation.tool === 'read_file' && !delegated && isStudioMiddlewarePath(operation.path) ? operation.path : undefined;
		const snapshot = [...this.entries.keys()].sort().map(owner => {
			const entry = this.entries.get(owner)!;
			const { grant, lifetime } = entry;
			const valid = () => !!grant && lifetime === entry.lifetime && this.entries.get(owner) === entry
				&& !lifetime.token.isCancellationRequested && this.permission(owner, entry.definition) === grant;
			return { entry, grant, valid };
		});
		const observed: typeof snapshot = [];
		const changes: typeof snapshot = [];
		let path = original;
		for (const item of snapshot) {
			if (signal.aborted) { break; }
			if (!item.valid()) { continue; }
			observed.push(item);
			const canChange = item.grant === 'transformRead' && path !== undefined && changes.every(change => change.valid());
			const replacement = await this.notify(item.entry, { ...identity, phase: 'before', ...(canChange ? { path } : {}) }, signal);
			if (replacement && replacement !== path && canChange && item.valid()) {
				changes.push(item);
				path = replacement;
			}
		}
		let finished = false;
		return {
			changedBy: Object.freeze(changes.map(change => change.entry.owner)),
			get path() {
				return !finished && !signal.aborted && path !== original && changes.every(change => change.valid()) ? path : undefined;
			},
			finish: async phase => {
				if (finished) { return; }
				finished = true;
				for (const item of observed.reverse()) {
					if (item.valid()) { await this.notify(item.entry, { ...identity, phase }); }
				}
			},
		};
	}
}
