/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { constObservable, observableValue } from '../../../../../base/common/observable.js';
import { isMacintosh } from '../../../../../base/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { runWithFakedTimers } from '../../../../../base/test/common/timeTravelScheduler.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ConfigurationTarget, type IConfigurationService, type IConfigurationValue } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import type { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import type { IFileService, IFileStatWithMetadata } from '../../../../../platform/files/common/files.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { McpAutoStartValue, mcpAutoStartConfig } from '../../../../../platform/mcp/common/mcpManagement.js';
import type { IMcpResourceScannerService } from '../../../../../platform/mcp/common/mcpResourceScannerService.js';
import type { IRemoteAgentService } from '../../../../services/remote/common/remoteAgentService.js';
import { ContributionEnablementState } from '../../../chat/common/enablement.js';
import { McpSandboxService, releaseMcpSandboxRuntime } from '../../../mcp/common/mcpSandboxService.js';
import type { McpServerRequestHandler } from '../../../mcp/common/mcpServerRequestHandler.js';
import { type IMcpServer, type IMcpServerConnection, type IMcpServerStartOpts, type IMcpTool, type McpCollectionDefinition, McpConnectionState, McpServerCacheState, type McpServerDefinition, type McpServerLaunch, McpServerTransportType, UserInteractionRequiredError } from '../../../mcp/common/mcpTypes.js';
import { TestMcpService } from '../../../mcp/test/common/testMcpService.js';
import { connectStudioMcp, onDidChangeStudioMcpIssue, prepareStudioMcp, studioMcpId, studioMcpIssue, studioMcpLive, studioMcpSettings, studioMcpSupported } from '../../browser/studioMcp.js';

const http: McpServerLaunch = { type: McpServerTransportType.HTTP, uri: URI.parse('https://fixture.invalid/mcp'), headers: [] };
const stdio: McpServerLaunch = { type: McpServerTransportType.Stdio, command: 'fixture', args: [], env: {}, cwd: undefined, envFile: undefined, sandbox: undefined };
const stopped: McpConnectionState = { state: McpConnectionState.Kind.Stopped };
const running: McpConnectionState = { state: McpConnectionState.Kind.Running };

/** Exposes the same pre-launch gate as McpServer. No transport or handler performs I/O. */
class Peer {
	readonly server: IMcpServer;
	readonly connection = observableValue<IMcpServerConnection | undefined>(this, undefined);
	readonly state = observableValue<McpConnectionState>(this, stopped);
	readonly cache = observableValue<McpServerCacheState>(this, McpServerCacheState.Unknown);
	readonly enablement = observableValue<ContributionEnablementState>(this, ContributionEnablementState.EnabledProfile);
	readonly handler = observableValue<McpServerRequestHandler | undefined>(this, upcastPartial<McpServerRequestHandler>({}));
	readonly tools = observableValue<readonly IMcpTool[]>(this, [upcastPartial<IMcpTool>({ id: 'read' })]);
	readonly starts: IMcpServerStartOpts[] = [];
	readonly entered = new DeferredPromise<void>();
	definition: McpServerDefinition;
	resolved: McpServerLaunch;
	created = true;
	startup?: DeferredPromise<McpConnectionState>;
	launches = 0;
	serverStops = 0;
	stopping?: DeferredPromise<void>;
	transportStops = 0;

	constructor(collectionId: string, launch: McpServerLaunch = http, remoteAuthority: string | null = null, sandboxEnabled = false) {
		const collection = upcastPartial<McpCollectionDefinition>({ id: collectionId, label: 'Same name', order: 1, remoteAuthority });
		this.definition = { id: 'server', label: 'Same name', cacheNonce: 'v1', launch, sandboxEnabled };
		this.resolved = launch;
		this.server = upcastPartial<IMcpServer>({
			collection, definition: this.definition, connection: this.connection, connectionState: this.state,
			cacheState: this.cache, tools: this.tools, enablement: this.enablement,
			readDefinitions: () => constObservable({ server: this.definition, collection }),
			stop: async () => { this.serverStops++; await this.stopping?.p; this.state.set(stopped, undefined); },
			start: async (options = {}) => {
				this.starts.push(options);
				const connection = this.newConnection();
				if (!options.studioCanStart?.(connection, this.created)) { return stopped; }
				this.connection.set(connection, undefined);
				this.launches++;
				await this.entered.complete();
				if (this.startup) { return this.startup.p; }
				this.state.set(running, undefined);
				this.cache.set(McpServerCacheState.Live, undefined);
				return running;
			}
		});
	}

	newConnection(): IMcpServerConnection {
		return upcastPartial<IMcpServerConnection>({
			definition: this.definition, launchDefinition: this.resolved, handler: this.handler,
			stop: async () => { this.transportStops++; },
		});
	}

	connectElsewhere(): void {
		this.connection.set(this.newConnection(), undefined);
		this.cache.set(McpServerCacheState.Live, undefined);
		this.state.set(running, undefined);
	}
}

suite('AI Studio MCP connection lifecycle', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function configuration(mode = McpAutoStartValue.OnlyNew, required: unknown = []) {
		const config = new TestConfigurationService({
			[mcpAutoStartConfig]: mode, 'ai.mcp.requiredServers': required, 'ai.mcp.startupTimeoutMs': 500, 'ai.mcp.callTimeoutMs': 2200,
		});
		store.add(config.onDidChangeConfigurationEmitter);
		return config;
	}

	function service(...peers: Peer[]) {
		const service = new TestMcpService();
		service.servers.set(peers.map(peer => peer.server), undefined);
		return service;
	}

	test('only policy, local user and application settings can select requirements and timeouts', () => {
		const id = 'a'.repeat(40);
		const scopes: Record<string, IConfigurationValue<unknown>> = {
			'ai.mcp.requiredServers': { workspaceValue: [id], workspaceFolderValue: [id], userRemoteValue: [id], userValue: [id], value: [id] },
			'ai.mcp.startupTimeoutMs': { userLocalValue: 900, userRemoteValue: 2000, applicationValue: 800, policyValue: 750 },
			'ai.mcp.callTimeoutMs': { userLocalValue: 1000, applicationValue: 1500, workspaceValue: 2000 },
		};
		const config = upcastPartial<IConfigurationService>({
			inspect: <T>(key: string) => scopes[key] as IConfigurationValue<Readonly<T>>,
		});
		assert.deepStrictEqual(studioMcpSettings(config), { required: [], invalid: false, startupTimeoutMs: 750, callTimeoutMs: 1000 });
		scopes['ai.mcp.requiredServers'] = { applicationValue: [id, id] };
		scopes['ai.mcp.startupTimeoutMs'] = { userLocalValue: 499 };
		scopes['ai.mcp.callTimeoutMs'] = { policyValue: 600001 };
		assert.deepStrictEqual(studioMcpSettings(config), { required: [id], invalid: false, startupTimeoutMs: 10000, callTimeoutMs: 60000 });
	});

	test('a malformed local requirement cannot silently weaken the turn', async () => {
		const peer = new Peer('A');
		peer.connectElsewhere();
		const id = studioMcpId(peer.server);
		for (const raw of [id, [id, 'Same name'], [id, 12], [id, 'A'.repeat(40)]]) {
			const config = configuration(McpAutoStartValue.Never, raw);
			assert.ok(studioMcpSettings(config).invalid);
			assert.ok(!(await prepareStudioMcp(service(peer), config, CancellationToken.None)).ready());
		}
	});

	test('never does not start even required peers and a cached catalog cannot be bound', async () => {
		const peer = new Peer('A');
		const config = configuration(McpAutoStartValue.Never, [studioMcpId(peer.server)]);
		const prepare = () => prepareStudioMcp(service(peer), config, CancellationToken.None);
		assert.strictEqual((await prepare()).ready(), false);
		peer.connectElsewhere();
		peer.cache.set(McpServerCacheState.Cached, undefined);
		const cached = await prepare();
		assert.strictEqual(cached.bind('A', 'server', 'read'), undefined);
		assert.strictEqual(cached.ready(), false);
		peer.cache.set(McpServerCacheState.Live, undefined);
		assert.strictEqual((await prepare()).ready(), true);
		assert.strictEqual(peer.starts.length, 0);
	});

	test('only the requested automatic mode refreshes an outdated optional catalog', async () => {
		const stale = new Peer('A'), cached = new Peer('B');
		stale.cache.set(McpServerCacheState.Outdated, undefined);
		cached.cache.set(McpServerCacheState.Cached, undefined);
		const registry = service(stale, cached);
		await prepareStudioMcp(registry, configuration(), CancellationToken.None);
		assert.strictEqual(stale.starts.length, 0);
		const current = await prepareStudioMcp(registry, configuration(McpAutoStartValue.NewAndOutdated), CancellationToken.None);
		assert.ok(current.bind('A', 'server', 'read')?.current());
		assert.strictEqual(current.bind('B', 'server', 'read'), undefined);
		assert.strictEqual(cached.starts.length, 0);
	});

	test('manual retry can request interaction and clears the previous issue exactly once', async () => {
		const peer = new Peer('A'), config = configuration();
		const issues: (string | undefined)[] = [];
		store.add(onDidChangeStudioMcpIssue(() => issues.push(studioMcpIssue(peer.server))));
		peer.startup = new DeferredPromise<McpConnectionState>();
		const preparing = prepareStudioMcp(service(peer), config, CancellationToken.None);
		await peer.entered.p;
		await peer.startup.error(new UserInteractionRequiredError('authentication'));
		assert.match((await preparing).warning ?? '', /需要确认或登录/);
		assert.strictEqual(peer.starts[0].promptType, 'never');
		assert.strictEqual(peer.starts[0].errorOnUserInteraction, true);
		peer.startup = undefined;
		assert.strictEqual(await connectStudioMcp(peer.server, config), true);
		assert.strictEqual(peer.serverStops, 1);
		assert.strictEqual(peer.starts[1].promptType, 'all-untrusted');
		assert.strictEqual(peer.starts[1].errorOnUserInteraction, false);
		assert.deepStrictEqual(issues, ['interaction', undefined]);
	});

	test('required startup timeout stops its transport, preserves the healthy peer and ignores late rejection', () => {
		return runWithFakedTimers({ useFakeTimers: true }, async () => {
			const slow = new Peer('A'), healthy = new Peer('B');
			slow.startup = new DeferredPromise<McpConnectionState>();
			const config = configuration(McpAutoStartValue.OnlyNew, [studioMcpId(slow.server)]);
			const catalog = await prepareStudioMcp(service(slow, healthy), config, CancellationToken.None);
			assert.match(catalog.warning ?? '', /启动超时/);
			assert.strictEqual(catalog.ready(), false);
			assert.strictEqual(slow.transportStops, 1);
			assert.ok(catalog.bind('B', 'server', 'read')?.current());
			assert.strictEqual(healthy.transportStops, 0);
			await slow.startup.error(new Error('late failure'));
			await timeout(0);
			assert.strictEqual(studioMcpIssue(slow.server), 'startupTimeout');
		});
	});

	test('reconnecting invalidates old approvals before the host acknowledges stop', async () => {
		const peer = new Peer('A');
		const config = configuration(McpAutoStartValue.Never), registry = service(peer);
		peer.connectElsewhere();
		const catalog = await prepareStudioMcp(registry, config, CancellationToken.None);
		const binding = catalog.bind('A', 'server', 'read');
		assert.ok(binding && binding.current());
		peer.stopping = new DeferredPromise<void>();
		const reconnect = connectStudioMcp(peer.server, config);
		assert.strictEqual(binding.current(), false);
		assert.strictEqual((await prepareStudioMcp(registry, config, CancellationToken.None)).bind('A', 'server', 'read'), undefined);
		await peer.stopping.complete();
		assert.ok(await reconnect);
		assert.ok((await prepareStudioMcp(registry, config, CancellationToken.None)).bind('A', 'server', 'read')?.current());
		assert.strictEqual(binding.current(), false);
	});

	test('simultaneous turns share one launch until the last waiter cancels', async () => {
		const peer = new Peer('A');
		const config = configuration(), registry = service(peer);
		peer.startup = new DeferredPromise<McpConnectionState>();
		const source = store.add(new CancellationTokenSource());
		const first = prepareStudioMcp(registry, config, source.token);
		const second = prepareStudioMcp(registry, config, CancellationToken.None);
		await peer.entered.p;
		source.cancel();
		assert.strictEqual((await first).ready(), false);
		assert.strictEqual(peer.transportStops, 0);
		assert.strictEqual(peer.starts.length, 1);
		assert.strictEqual(peer.starts[0].studioStartToken?.isCancellationRequested, false);
		peer.cache.set(McpServerCacheState.Live, undefined);
		peer.state.set(running, undefined);
		await peer.startup.complete(running);
		assert.ok((await second).bind('A', 'server', 'read')?.current());
		assert.strictEqual(studioMcpIssue(peer.server), undefined);
	});

	for (const ownership of ['owned', 'borrowed', 'replaced']) {
		test('cancel during pending startup respects connection ownership: ' + ownership, async () => {
			const peer = new Peer('A');
			peer.created = ownership !== 'borrowed';
			peer.startup = new DeferredPromise<McpConnectionState>();
			const source = store.add(new CancellationTokenSource());
			const preparing = prepareStudioMcp(service(peer), configuration(), source.token);
			await peer.entered.p;
			if (ownership === 'replaced') { peer.connectElsewhere(); }
			source.cancel();
			assert.strictEqual((await preparing).ready(), false);
			assert.strictEqual(peer.transportStops, ownership === 'owned' ? 1 : 0);
			assert.strictEqual(peer.starts[0].studioCanStart?.(peer.newConnection(), true), false);
			await peer.startup.error(new Error('rejected after cancellation'));
			await timeout(0);
			assert.strictEqual(studioMcpIssue(peer.server), 'cancelled');
		});
	}

	test('same-name peers bind separately, and replacements cannot inherit an earlier binding or report errors for it', async () => {
		const a = new Peer('A'), b = new Peer('B');
		assert.notStrictEqual(studioMcpId(a.server), studioMcpId(b.server));
		assert.notStrictEqual(studioMcpId(a.server), studioMcpId(new Peer('A', http, 'remote').server));
		const registry = service(a, b);
		const catalog = await prepareStudioMcp(registry, configuration(), CancellationToken.None);
		const first = catalog.bind('A', 'server', 'read'), second = catalog.bind('B', 'server', 'read');
		assert.ok(first && second);
		assert.strictEqual(first.timeoutMs, 2200);
		assert.strictEqual(catalog.bind('A', 'server', 'unknown'), undefined);
		first.record('callTimeout');
		assert.strictEqual(studioMcpIssue(a.server), 'callTimeout');
		assert.strictEqual(studioMcpIssue(b.server), undefined);
		first.record();
		a.connectElsewhere();
		assert.strictEqual(first.current(), false);
		first.record('failed');
		assert.strictEqual(studioMcpIssue(a.server), undefined);
		assert.strictEqual(second.current(), true);
		b.handler.set(upcastPartial<McpServerRequestHandler>({}), undefined);
		assert.strictEqual(second.current(), false);
		const duplicate = new Peer('A');
		duplicate.connectElsewhere();
		const ambiguous = await prepareStudioMcp(service(a, duplicate), configuration(), CancellationToken.None);
		assert.strictEqual(ambiguous.bind('A', 'server', 'read'), undefined);
	});

	test('missing, disabled, disconnected and removed requirements fail even after a successful initial check', async () => {
		const peer = new Peer('A');
		const config = configuration(McpAutoStartValue.OnlyNew, [studioMcpId(peer.server)]);
		assert.strictEqual((await prepareStudioMcp(service(), config, CancellationToken.None)).ready(), false);
		const registry = service(peer);
		peer.enablement.set(ContributionEnablementState.DisabledWorkspace, undefined);
		assert.strictEqual((await prepareStudioMcp(registry, config, CancellationToken.None)).ready(), false);
		assert.strictEqual(peer.starts.length, 0);
		peer.enablement.set(ContributionEnablementState.EnabledProfile, undefined);
		const catalog = await prepareStudioMcp(registry, config, CancellationToken.None);
		const binding = catalog.bind('A', 'server', 'read');
		assert.ok(binding && catalog.ready());
		peer.state.set(stopped, undefined);
		assert.strictEqual(catalog.ready(), false);
		assert.strictEqual(binding.current(), false);
		peer.state.set(running, undefined);
		peer.tools.set([], undefined);
		assert.strictEqual(binding.current(), false);
		registry.servers.set([], undefined);
		assert.strictEqual(catalog.ready(), false);
	});

	test('a changed required set or a changed definition invalidates a prepared turn', async () => {
		const a = new Peer('A'), b = new Peer('B');
		const config = configuration(McpAutoStartValue.OnlyNew, [studioMcpId(a.server)]);
		const catalog = await prepareStudioMcp(service(a, b), config, CancellationToken.None);
		assert.strictEqual(catalog.ready(), true);
		await config.setUserConfiguration('ai.mcp.requiredServers', [studioMcpId(b.server)]);
		assert.strictEqual(catalog.ready(), false);
		a.definition = { ...a.definition, cacheNonce: 'v2' };
		assert.strictEqual(studioMcpLive(a.server), false);
	});

	test('unverified remote stdio, disabled sandbox and resolved transport changes never launch', async () => {
		const remote = new Peer('remote', stdio, 'remote', true), local = new Peer('local', stdio);
		const changed = new Peer('changed'), invalid = new Peer('invalid');
		changed.resolved = stdio;
		invalid.resolved = { type: McpServerTransportType.HTTP, uri: URI.parse('file:///fixture'), headers: [] };
		await prepareStudioMcp(service(remote, local, changed, invalid), configuration(), CancellationToken.None);
		for (const peer of [remote, local, changed, invalid]) {
			assert.strictEqual(peer.launches, 0);
			assert.strictEqual(studioMcpIssue(peer.server), 'unsupported');
		}
		assert.strictEqual(remote.starts.length, 0);
		assert.strictEqual(local.starts.length, 0);
	});

	test('native stdio requires an actual sandbox resolution with a settings file on the supported host', async () => {
		const peer = new Peer('local', stdio, null, true);
		const config = configuration();
		assert.strictEqual(studioMcpSupported(peer.server), isMacintosh);
		assert.strictEqual(await connectStudioMcp(peer.server, config), false);
		assert.strictEqual(peer.launches, 0);
		if (!isMacintosh) { return; }
		const sandbox = store.add(new McpSandboxService(
			upcastPartial<IFileService>({ createFile: async () => upcastPartial<IFileStatWithMetadata>({}), del: async () => {} }),
			upcastPartial<IEnvironmentService & { tmpDir: URI }>({ tmpDir: URI.file('/fixture') }),
			store.add(new NullLogService()), upcastPartial<IMcpResourceScannerService>({}),
			upcastPartial<IRemoteAgentService>({ getEnvironment: async () => null }),
		));
		const wrapped = await sandbox.launchInSandboxIfEnabled(peer.definition, stdio, undefined, ConfigurationTarget.USER_LOCAL);
		peer.resolved = { ...wrapped };
		assert.strictEqual(await connectStudioMcp(peer.server, config), false);
		peer.resolved = wrapped;
		assert.strictEqual(await connectStudioMcp(peer.server, config), true);
		const catalog = await prepareStudioMcp(service(peer), config, CancellationToken.None);
		const binding = catalog.bind('local', 'server', 'read');
		assert.ok(binding && binding.current());
		assert.strictEqual(peer.launches, 1);
		releaseMcpSandboxRuntime(wrapped);
		assert.strictEqual(binding.current(), false);
	});
});
