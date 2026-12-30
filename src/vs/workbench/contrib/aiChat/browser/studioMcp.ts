/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { disposableTimeout, raceCancellation, raceCancellationError } from '../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { isMacintosh } from '../../../../base/common/platform.js';
import { auditKey } from '../../../../platform/ai/common/toolAudit.js';
import type { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { McpAutoStartValue, mcpAutoStartConfig } from '../../../../platform/mcp/common/mcpManagement.js';
import { isContributionEnabled } from '../../chat/common/enablement.js';
import { usesMcpSandboxRuntime } from '../../mcp/common/mcpSandboxService.js';
import { type IMcpServer, type IMcpServerConnection, type IMcpService, McpConnectionState, McpServerCacheState, McpServerTransportType, UserInteractionRequiredError } from '../../mcp/common/mcpTypes.js';
import { startServerAndWaitForLiveTools } from '../../mcp/common/mcpTypesUtils.js';

type Issue = 'startupTimeout' | 'callTimeout' | 'unavailable' | 'interaction' | 'failed' | 'cancelled' | 'unsupported' | 'denied';
const issues = new WeakMap<IMcpServer, Issue>();
const changed = new Emitter<void>();
export const onDidChangeStudioMcpIssue = changed.event;

function setIssue(server: IMcpServer, issue?: Issue): void {
	if (issues.get(server) === issue) { return; }
	if (issue) { issues.set(server, issue); } else { issues.delete(server); }
	changed.fire();
}

interface StartAttempt {
	readonly source: CancellationTokenSource;
	readonly result: Promise<boolean>;
	waiters: number;
}
const attempts = new WeakMap<IMcpServer, StartAttempt>();
// The host may report Running until it acknowledges stop. Never accept a
// tool or approval from the retired connection during that interval.
const retired = new WeakSet<IMcpServerConnection>();
function retire(server: IMcpServer): void {
	const connection = server.connection.get();
	if (!connection || retired.has(connection)) { return; }
	const wasLive = studioMcpLive(server);
	retired.add(connection);
	if (wasLive) { changed.fire(); }
}

export function disconnectStudioMcp(server: IMcpServer): Promise<void> {
	attempts.get(server)?.source.cancel();
	retire(server);
	return server.stop();
}

/** Stable within one collection and host. Labels and tool names are not identities. */
export function studioMcpId(server: IMcpServer): string {
	return auditKey(JSON.stringify([server.collection.id, server.definition.id, server.readDefinitions().get().collection?.remoteAuthority ?? null]));
}

export function studioMcpSettings(configuration: IConfigurationService) {
	const local = (key: string) => {
		const value = configuration.inspect<unknown>('ai.mcp.' + key);
		return value.policyValue ?? value.userLocalValue ?? value.applicationValue;
	};
	const duration = (key: string, fallback: number, max: number) => {
		const value = local(key);
		return typeof value === 'number' && Number.isSafeInteger(value) && value >= 500 && value <= max ? value : fallback;
	};
	const raw = local('requiredServers') ?? [];
	const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && /^[a-f0-9]{40}$/.test(id)) : [];
	return {
		required: [...new Set(ids)], invalid: !Array.isArray(raw) || ids.length !== raw.length,
		startupTimeoutMs: duration('startupTimeoutMs', 10000, 120000),
		callTimeoutMs: duration('callTimeoutMs', 60000, 600000),
	};
}

export function studioMcpIssue(server: IMcpServer): Issue | undefined {
	return issues.get(server);
}

/** Eligibility for startup only. Recheck the actual resolved transport below. */
export function studioMcpSupported(server: IMcpServer): boolean {
	const { server: definition, collection } = server.readDefinitions().get();
	if (!collection || !definition) { return false; }
	return definition.launch.type === McpServerTransportType.HTTP
		|| definition.launch.type === McpServerTransportType.Stdio && isMacintosh && collection.remoteAuthority === null && !!definition.sandboxEnabled;
}

function allowed(server: IMcpServer, connection: IMcpServerConnection): boolean {
	if (retired.has(connection)) { return false; }
	const definition = server.readDefinitions().get().server;
	const launch = connection.launchDefinition;
	return !!definition && definition.id === connection.definition.id && definition.cacheNonce === connection.definition.cacheNonce
		&& studioMcpSupported(server) && definition.launch.type === launch.type && (launch.type === McpServerTransportType.HTTP
			? launch.uri.scheme === 'https' || launch.uri.scheme === 'http'
			: usesMcpSandboxRuntime(launch));
}

export function studioMcpLive(server: IMcpServer): boolean {
	const connection = server.connection.get();
	return isContributionEnabled(server.enablement.get()) && server.connectionState.get().state === McpConnectionState.Kind.Running
		&& server.cacheState.get() === McpServerCacheState.Live && !!connection?.handler.get() && allowed(server, connection);
}

async function start(server: IMcpServer, timeoutMs: number, token: CancellationToken, manual: boolean): Promise<boolean> {
	if (token.isCancellationRequested || !isContributionEnabled(server.enablement.get())) { return false; }
	if (!studioMcpSupported(server)) { setIssue(server, 'unsupported'); return false; }
	if (!manual && studioMcpLive(server)) { return true; }
	let attempt = attempts.get(server);
	if (!attempt || manual || attempt.source.token.isCancellationRequested) {
		attempt?.source.cancel();
		if (manual) { retire(server); }
		const source = new CancellationTokenSource();
		// Publish before launching so synchronous observers see the same attempt.
		const result = Promise.resolve().then(() => launch(server, timeoutMs, source, manual));
		attempt = { source, result, waiters: 0 };
		attempts.set(server, attempt);
	}
	// Two chat turns can share startup. Cancelling one must not stop the other.
	attempt.waiters++;
	try {
		return await raceCancellation(attempt.result, token, false);
	} finally {
		attempt.waiters--;
		if (attempt.waiters === 0 && token.isCancellationRequested && attempts.get(server) === attempt) {
			attempt.source.cancel();
			await attempt.result;
		}
	}
}

async function launch(server: IMcpServer, timeoutMs: number, source: CancellationTokenSource, manual: boolean): Promise<boolean> {
	const identity = studioMcpId(server);
	let owned: IMcpServerConnection | undefined;
	let timeout = false;
	let problem: Issue | undefined;
	const timer = disposableTimeout(() => { timeout = true; source.cancel(); }, timeoutMs);
	setIssue(server);
	try {
		if (source.token.isCancellationRequested) { return false; }
		if (manual) { await raceCancellationError(server.stop(), source.token); }
		if (source.token.isCancellationRequested) { return false; }
		const ready = await raceCancellationError(startServerAndWaitForLiveTools(server, {
			promptType: manual ? 'all-untrusted' : 'never',
			errorOnUserInteraction: !manual,
			studioStartToken: source.token,
			studioCanStart(connection, created) {
				if (source.token.isCancellationRequested || studioMcpId(server) !== identity || !isContributionEnabled(server.enablement.get())) { return false; }
				if (!allowed(server, connection)) { problem = 'unsupported'; return false; }
				if (created) { owned = connection; }
				return true;
			},
		}, source.token), source.token);
		if (!ready || source.token.isCancellationRequested || !studioMcpLive(server)) { problem ??= 'unavailable'; return false; }
		return true;
	} catch (error) {
		problem = error instanceof UserInteractionRequiredError && error.reason !== 'start' ? 'interaction' : 'failed';
		return false;
	} finally {
		timer.dispose();
		if (source.token.isCancellationRequested) {
			problem = timeout ? 'startupTimeout' : 'cancelled';
			// Never tear down a connection opened elsewhere, or its replacement.
			if (owned && server.connection.get() === owned) {
				retire(server);
				void owned.stop().catch(() => { });
			}
		}
		if (attempts.get(server)?.source === source) {
			attempts.delete(server);
			if (problem) { setIssue(server, problem); }
		}
		source.dispose();
	}
}

export function connectStudioMcp(server: IMcpServer, configuration: IConfigurationService): Promise<boolean> {
	return start(server, studioMcpSettings(configuration).startupTimeoutMs, CancellationToken.None, true);
}

export interface StudioMcpBinding {
	readonly current: () => boolean;
	readonly record: (issue?: Issue) => void;
	readonly timeoutMs: number;
}

export interface StudioMcpCatalog {
	readonly warning?: string;
	readonly ready: () => boolean;
	readonly bind: (collection: string, definition: string, tool: string) => StudioMcpBinding | undefined;
}

/** Snapshot the exact live connections for this turn, never the cached tool catalog. */
export async function prepareStudioMcp(service: IMcpService, configuration: IConfigurationService, token: CancellationToken): Promise<StudioMcpCatalog> {
	const settings = studioMcpSettings(configuration);
	const mode = configuration.getValue<McpAutoStartValue>(mcpAutoStartConfig);
	const notices = new Set<string>();
	const required = new Set(settings.required);
	const automatic = mode === McpAutoStartValue.OnlyNew || mode === McpAutoStartValue.NewAndOutdated;
	if (automatic || required.size) {
		const discovery = new CancellationTokenSource(token);
		const timer = disposableTimeout(() => discovery.cancel(), settings.startupTimeoutMs);
		try { await raceCancellationError(service.activateCollections(), discovery.token); }
		catch { notices.add('连接发现未完成'); }
		finally { timer.dispose(); discovery.dispose(); }
	}
	const servers = service.servers.get();
	await Promise.all(servers.map(async server => {
		if (token.isCancellationRequested || !isContributionEnabled(server.enablement.get()) || studioMcpLive(server)) { return; }
		const mandatory = required.has(studioMcpId(server));
		const cache = server.cacheState.get();
		const state = server.connectionState.get().state;
		const eligible = cache === McpServerCacheState.Unknown || mode === McpAutoStartValue.NewAndOutdated && cache === McpServerCacheState.Outdated;
		if (!automatic || !mandatory && !attempts.has(server) && (state === McpConnectionState.Kind.Error || !eligible)) { return; }
		if (await start(server, settings.startupTimeoutMs, token, false)) { return; }
		switch (issues.get(server)) {
			case 'startupTimeout': notices.add('启动超时'); break;
			case 'unsupported': notices.add('执行环境未通过隔离核对'); break;
			case 'interaction': notices.add('需要确认或登录'); break;
			default: notices.add('未就绪');
		}
	}));
	const catalog = new Map<string, IMcpServer | undefined>();
	const connections = new Map<IMcpServer, () => boolean>();
	const key = (collection: string, definition: string) => JSON.stringify([collection, definition]);
	for (const server of servers) {
		const id = key(server.collection.id, server.definition.id);
		catalog.set(id, catalog.has(id) ? undefined : server);
	}
	for (const server of catalog.values()) {
		if (!server || !studioMcpLive(server)) { continue; }
		const connection = server.connection.get()!;
		const handler = connection.handler.get();
		connections.set(server, () => service.servers.get().includes(server) && server.connection.get() === connection
			&& connection.handler.get() === handler && studioMcpLive(server));
	}
	return {
		warning: notices.size ? '部分 MCP 连接' + [...notices].join('、') + '。请在「技能与连接 → MCP 连接」中查看。' : undefined,
		ready: () => {
			const latest = studioMcpSettings(configuration);
			if (settings.invalid || latest.invalid || token.isCancellationRequested || latest.required.length !== required.size) { return false; }
			if (!required.size) { return true; }
			const live = new Set([...connections].filter(([, current]) => current()).map(([server]) => studioMcpId(server)));
			return latest.required.every(id => required.has(id) && live.has(id));
		},
		bind(collection, definition, tool) {
			const server = catalog.get(key(collection, definition));
			const valid = server && connections.get(server);
			if (!server || !valid) { return undefined; }
			const current = () => !token.isCancellationRequested && valid() && server.tools.get().some(entry => entry.id === tool);
			if (!current()) { return undefined; }
			return {
				current, timeoutMs: settings.callTimeoutMs,
				record: issue => {
					if (!valid()) { return; }
					setIssue(server, issue);
				},
			};
		},
	};
}
