/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import { Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { constObservable, observableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILoggerService, NullLoggerService } from '../../../../../platform/log/common/log.js';
import { StorageScope } from '../../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { NullTelemetryService } from '../../../../../platform/telemetry/common/telemetryUtils.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { TestStorageService } from '../../../../test/common/workbenchTestServices.js';
import { ContributionEnablementState, type IEnablementModel } from '../../../chat/common/enablement.js';
import { McpDevModeServerAttache } from '../../common/mcpDevMode.js';
import { IMcpRegistry, type IMcpResolveConnectionOptions } from '../../common/mcpRegistryTypes.js';
import { McpServer, McpServerMetadataCache } from '../../common/mcpServer.js';
import { type IMcpServerConnection, type McpCollectionDefinition, McpConnectionState, type McpServerDefinition, McpServerTransportType } from '../../common/mcpTypes.js';

const definition: McpServerDefinition = {
	id: 'fixture', label: 'Fixture', cacheNonce: 'v1',
	launch: { type: McpServerTransportType.HTTP, uri: URI.parse('https://fixture.invalid'), headers: [] },
};
const stopped: McpConnectionState = { state: McpConnectionState.Kind.Stopped };
const running: McpConnectionState = { state: McpConnectionState.Kind.Running };

function transport() {
	const state = observableValue<McpConnectionState>('transport state', stopped);
	const stats = { starts: 0, stops: 0, disposals: 0 };
	const connection: IMcpServerConnection = {
		definition, launchDefinition: definition.launch, state,
		handler: constObservable(undefined), onPotentialSandboxBlock: Event.None,
		async start() {
			stats.starts++;
			state.set(running, undefined);
			return running;
		},
		async stop() { stats.stops++; state.set(stopped, undefined); },
		dispose() { stats.disposals++; state.set(stopped, undefined); },
	};
	return { connection, stats };
}

suite('Studio MCP start queue', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function fixture(resolveConnection: IMcpRegistry['resolveConnection'], activate?: () => Promise<void>) {
		const collection = upcastPartial<McpCollectionDefinition>({ id: 'ext.fixture', label: 'Fixture', remoteAuthority: null });
		const instantiation = store.add(new TestInstantiationService());
		instantiation.stubInstance(McpDevModeServerAttache, Disposable.None);
		instantiation.set(IMcpRegistry, upcastPartial<IMcpRegistry>({
			getServerDefinition: () => constObservable({ server: definition, collection }),
			delegates: constObservable([]), resolveConnection,
		}));
		instantiation.set(IExtensionService, upcastPartial<IExtensionService>({ activationEventIsDone: () => false, activateByEvent: activate }));
		instantiation.set(IWorkbenchEnvironmentService, upcastPartial<IWorkbenchEnvironmentService>({ remoteAuthority: undefined }));
		instantiation.set(ILoggerService, store.add(new NullLoggerService()));
		instantiation.set(ITelemetryService, NullTelemetryService);
		const cache = store.add(new McpServerMetadataCache(StorageScope.PROFILE, store.add(new TestStorageService())));
		const enablement = upcastPartial<IEnablementModel>({ readEnabled: () => ContributionEnablementState.EnabledProfile });
		return store.add(instantiation.createInstance(McpServer, collection, definition, [], !!activate, cache, 'fixture', enablement));
	}

	for (const shared of [false, true]) {
		test('a cancelled resolver releases the queue and disposes only a late unused connection (shared: ' + shared + ')', async () => {
			const source = store.add(new CancellationTokenSource());
			const entered = new DeferredPromise<IMcpResolveConnectionOptions>();
			const blocked = new DeferredPromise<IMcpServerConnection>();
			const fresh = transport(), late = shared ? fresh : transport();
			let calls = 0;
			const server = fixture(options => {
				if (++calls > 1) { return Promise.resolve(fresh.connection); }
				void entered.complete(options);
				return blocked.p;
			});
			const pending = server.start({ studioStartToken: source.token });
			const first = await entered.p;
			source.cancel();
			await assert.rejects(pending, CancellationError);
			assert.deepStrictEqual(await server.start(), running);
			server.trustedAtNonce = 'fresh';
			first.trustNonceBearer.trustedAtNonce = 'stale';
			await blocked.complete(late.connection);
			assert.strictEqual(server.trustedAtNonce, 'fresh');
			assert.strictEqual(server.connection.get(), fresh.connection);
			assert.deepStrictEqual(fresh.stats, { starts: 1, stops: 0, disposals: 0 });
			if (!shared) { assert.deepStrictEqual(late.stats, { starts: 0, stops: 0, disposals: 1 }); }
		});
	}

	test('an already cancelled queued attempt never resolves or launches a transport', async () => {
		const source = store.add(new CancellationTokenSource());
		const blocked = new DeferredPromise<undefined>();
		let calls = 0;
		const server = fixture(() => { calls++; return blocked.p; });
		const first = server.start();
		const next = server.start({ studioStartToken: source.token });
		source.cancel();
		await blocked.complete(undefined);
		assert.deepStrictEqual(await first, stopped);
		await assert.rejects(next, CancellationError);
		assert.strictEqual(calls, 1);
	});

	test('a stalled activation cannot delay a retry or resolve another connection later', async () => {
		const source = store.add(new CancellationTokenSource());
		const activated = new DeferredPromise<void>();
		const blocked = new DeferredPromise<void>();
		const fresh = transport();
		let attempts = 0, resolutions = 0;
		const server = fixture(async () => { resolutions++; return fresh.connection; }, () => {
			if (++attempts > 1) { return Promise.resolve(); }
			void activated.complete();
			return blocked.p;
		});
		const pending = server.start({ studioStartToken: source.token });
		await activated.p;
		source.cancel();
		await assert.rejects(pending, CancellationError);
		assert.deepStrictEqual(await server.start(), running);
		await blocked.complete();
		assert.strictEqual(resolutions, 1);
		assert.strictEqual(fresh.stats.starts, 1);
	});

	test('cancelling a wait for an existing handler leaves the borrowed transport running', async () => {
		const source = store.add(new CancellationTokenSource());
		const existing = transport();
		const server = fixture(async () => existing.connection);
		assert.deepStrictEqual(await server.start(), running);
		const pending = server.start({ studioStartToken: source.token, errorOnUserInteraction: true });
		await timeout(0); // The transport is running but no handler has arrived.
		source.cancel();
		await assert.rejects(pending, CancellationError);
		assert.deepStrictEqual(await server.start(), running);
		assert.strictEqual(server.connection.get(), existing.connection);
		assert.deepStrictEqual(existing.stats, { starts: 3, stops: 0, disposals: 0 });
	});
});
