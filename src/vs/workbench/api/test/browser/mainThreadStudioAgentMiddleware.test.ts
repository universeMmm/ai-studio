/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import type * as vscode from 'vscode';
import { DeferredPromise } from '../../../../base/common/async.js';
import type { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { Emitter } from '../../../../base/common/event.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IStudioAgentMiddlewareService, StudioMiddleware, StudioMiddlewareDefinition, StudioMiddlewareEvent } from '../../../../platform/ai/common/agentMiddleware.js';
import { ILocalExtension } from '../../../../platform/extensionManagement/common/extensionManagement.js';
import { ExtensionIdentifier, IExtension, IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { DidChangeProfileForServerEvent, DidUninstallExtensionOnServerEvent, IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../../services/extensionManagement/common/extensionManagement.js';
import { IExtensionService, IExtensionsStatus, nullExtensionDescription } from '../../../services/extensions/common/extensions.js';
import { ExtensionHostKind } from '../../../services/extensions/common/extensionHostKind.js';
import { LocalProcessRunningLocation, RemoteRunningLocation } from '../../../services/extensions/common/extensionRunningLocation.js';
import { RPCProtocol } from '../../../services/extensions/common/rpcProtocol.js';
import { MainThreadStudioAgentMiddleware } from '../../browser/mainThreadStudioAgentMiddleware.js';
import { ExtHostContext, MainContext } from '../../common/extHost.protocol.js';
import { ExtHostStudioAgentMiddleware } from '../../common/extHostStudioAgentMiddleware.js';

suite('AI Studio agent middleware bridge', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const extension = { ...nullExtensionDescription, identifier: new ExtensionIdentifier('Fixture.Hooks'), enabledApiProposals: ['aiAgentMiddleware'] };
	const other = { ...extension, identifier: new ExtensionIdentifier('fixture.other') };
	const owner = 'fixture.hooks';
	const definition: StudioMiddlewareDefinition = { version: 1, mode: 'transformRead' };
	const read: StudioMiddlewareEvent = { version: 1, kind: 'tool', phase: 'before', id: 'opaque', delegated: false, tool: 'read_file', path: 'src/index.ts' };
	const noop: vscode.AIAgentMiddleware = { async onEvent() { } };
	const token = CancellationToken.None;
	const secret = 'excluded-middleware-content';

	function fixture() {
		const toHost = disposables.add(new Emitter<VSBuffer>());
		const toMain = disposables.add(new Emitter<VSBuffer>());
		const wire: string[] = [];
		const send = (target: Emitter<VSBuffer>) => (buffer: VSBuffer) => {
			wire.push(buffer.toString());
			queueMicrotask(() => target.fire(buffer));
		};
		const hostRpc = disposables.add(new RPCProtocol({ onMessage: toHost.event, send: send(toMain) }));
		const mainRpc = disposables.add(new RPCProtocol({ onMessage: toMain.event, send: send(toHost) }));
		const entries = new Map<string, StudioMiddleware>();
		const service = upcastPartial<IStudioAgentMiddlewareService>({
			register(id, data, implementation) {
				assert.strictEqual(data.version, 1);
				assert.strictEqual(id, id.toLowerCase());
				assert.ok(!entries.has(id));
				entries.set(id, implementation);
				return toDisposable(() => entries.delete(id));
			},
		});
		const disabled = disposables.add(new Emitter<readonly IExtension[]>());
		const uninstalled = disposables.add(new Emitter<DidUninstallExtensionOnServerEvent>());
		const profile = disposables.add(new Emitter<DidChangeProfileForServerEvent>());
		const extensionsChanged = disposables.add(new Emitter<{ added: IExtensionDescription[]; removed: IExtensionDescription[] }>());
		const mine = new Map<string, IExtensionDescription>([[owner, extension], ['fixture.other', other]]);
		const changes = disposables.add(new Emitter<void>());
		const registry = {
			getExtensionDescription: (id: string | ExtensionIdentifier) => mine.get(ExtensionIdentifier.toKey(id)),
			onDidChange: changes.event,
		};
		const foreign = { ...extension, identifier: new ExtensionIdentifier('fixture.foreign') };
		const legacy = { ...extension, identifier: new ExtensionIdentifier('fixture.legacy'), enabledApiProposals: ['aiLLMProvider'] };
		const all = [extension, other, foreign, legacy];
		const extensions = upcastPartial<IExtensionService>({
			extensions: all,
			onDidChangeExtensions: extensionsChanged.event,
			getExtensionsStatus: () => Object.fromEntries(all.map(item => [item.identifier.value,
				upcastPartial<IExtensionsStatus>({ runningLocation: item === foreign ? new RemoteRunningLocation() : new LocalProcessRunningLocation(0) })])),
		});
		const main = mainRpc.set(MainContext.MainThreadStudioAgentMiddleware, disposables.add(new MainThreadStudioAgentMiddleware(
			Object.assign(mainRpc, { remoteAuthority: null, extensionHostKind: ExtensionHostKind.LocalProcess }),
			service, extensions,
			upcastPartial<IWorkbenchExtensionEnablementService>({ onEnablementChanged: disabled.event, isEnabled: () => false }),
			upcastPartial<IWorkbenchExtensionManagementService>({ onDidUninstallExtension: uninstalled.event, onDidChangeProfile: profile.event }),
		)));
		const host = hostRpc.set(ExtHostContext.ExtHostStudioAgentMiddleware, new ExtHostStudioAgentMiddleware(hostRpc));
		const register = (middleware: vscode.AIAgentMiddleware = noop, value = definition, source: IExtensionDescription = extension) =>
			disposables.add(host.registerAgentMiddleware(source, value, middleware, registry));
		return { main, host, register, entries, disabled, uninstalled, profile, extensionsChanged, mine, changes, wire };
	}

	test('registration requires the exact proposal, current owner, valid version and one handler per extension', async () => {
		const { register, entries } = fixture();
		for (const enabledApiProposals of [undefined, [], ['aiLLMProvider']]) {
			assert.throws(() => register(noop, definition, { ...extension, enabledApiProposals }), /aiAgentMiddleware/);
		}
		assert.throws(() => register(noop, definition, { ...extension }), CancellationError);
		assert.throws(() => register(upcastPartial<vscode.AIAgentMiddleware>({})), /onEvent/);
		for (const invalid of [{ version: 2, mode: 'observe' }, { version: 1, mode: 'write' }, { ...definition, other: 1 }]) {
			assert.throws(() => register(noop, invalid as StudioMiddlewareDefinition));
		}
		register();
		assert.throws(() => register(), /already registered/);
		await Promise.resolve();
		assert.deepStrictEqual([...entries.keys()], [owner]);
	});

	test('the main thread independently rejects unknown, foreign and legacy owners, incompatible versions and reused handles', async () => {
		const { main, host, entries } = fixture();
		const handle = generateUuid();
		for (const id of ['fixture.unknown', 'fixture.foreign', 'fixture.legacy']) {
			await assert.rejects(main.$registerAgentMiddleware(id, handle, definition), /owner/);
		}
		await assert.rejects(main.$registerAgentMiddleware(owner, handle, upcastPartial<StudioMiddlewareDefinition>({ mode: 'observe' })));
		await assert.rejects(main.$registerAgentMiddleware(owner, 'invalid', definition), /registration/);
		assert.strictEqual(entries.size, 0);
		await main.$registerAgentMiddleware(owner, handle, definition);
		await assert.rejects(main.$registerAgentMiddleware('fixture.other', handle, definition), /registration/);
		await assert.rejects(main.$registerAgentMiddleware('Fixture.Hooks', generateUuid(), definition), /registration/);
		await main.$unregisterAgentMiddleware(handle);
		await assert.rejects(host.$onAgentEvent(handle, read, token), CancellationError);
		assert.strictEqual(entries.size, 0);
	});

	test('observers receive only immutable operation metadata and cannot modify reads', async () => {
		const { register, entries, wire } = fixture();
		const seen: vscode.AIAgentMiddlewareEvent[] = [];
		register({
			async onEvent(event) { seen.push(event); return { path: 'other.ts' }; },
		}, { version: 1, mode: 'observe' });
		await Promise.resolve();
		const middleware = entries.get(owner)!;
		const input = { ...read, path: secret, content: secret, prompt: secret, sessionId: secret };
		assert.strictEqual(await middleware.onEvent(input, token), undefined);
		assert.strictEqual(await middleware.onEvent({ ...input, kind: 'model', tool: secret, delegated: true, phase: 'failed' }, token), undefined);
		assert.deepStrictEqual(seen, [
			{ version: 1, id: 'opaque', kind: 'tool', tool: 'read_file', phase: 'before', delegated: false },
			{ version: 1, id: 'opaque', kind: 'model', phase: 'failed', delegated: true },
		]);
		assert.ok(seen.every(Object.isFrozen));
		assert.ok(!wire.join('').includes(secret));
	});

	test('transformRead can propose a single relative target only before an eligible read', async () => {
		const { register, entries, wire } = fixture();
		const seen: vscode.AIAgentMiddlewareEvent[] = [];
		const change = { path: 'other.ts' };
		const implementation = { async onEvent(event: vscode.AIAgentMiddlewareEvent) { seen.push(event); return change; } };
		register(implementation);
		implementation.onEvent = async () => ({ path: 'too-late.ts' });
		await Promise.resolve();
		const middleware = entries.get(owner)!;
		assert.deepStrictEqual(await middleware.onEvent(read, token), change);
		assert.deepStrictEqual(seen[0], read);
		for (const event of [
			{ ...read, path: '/' + secret }, { ...read, path: '../' + secret }, { ...read, path: '.env' },
			{ ...read, phase: 'completed' }, { ...read, phase: 'failed' }, { ...read, phase: 'cancelled' },
			{ ...read, tool: 'write_file' }, { ...read, kind: 'model' },
		] as const) {
			assert.strictEqual(await middleware.onEvent(event, token), undefined);
			assert.ok(!Object.hasOwn(seen.at(-1)!, 'path'));
		}
		assert.ok(!wire.join('').includes(secret));
	});

	test('delegated reads omit the path on the wire and discard all replacement proposals', async () => {
		const { register, entries, wire } = fixture();
		const seen: vscode.AIAgentMiddlewareEvent[] = [];
		register({
			async onEvent(event) { seen.push(event); return { path: secret + '-replacement.ts' }; },
		});
		await Promise.resolve();
		const event = { ...read, path: secret + '-input.ts', delegated: true };
		assert.strictEqual(await entries.get(owner)!.onEvent(event, token), undefined);
		assert.deepStrictEqual(seen, [{ version: 1, kind: 'tool', id: read.id, tool: 'read_file', phase: 'before', delegated: true }]);
		assert.ok(!wire.join('').includes(secret));
	});

	test('malformed changes and extension exceptions never carry their original payload over RPC', async () => {
		const { register, entries, wire } = fixture();
		const results = [{ path: 'other.ts', payload: secret }, { path: '/' + secret }, { path: '../' + secret }, { path: '.env' }];
		register({ async onEvent() {
			const value = results.shift();
			if (value) { return value; }
			throw new Error(secret);
		} });
		await Promise.resolve();
		const middleware = entries.get(owner)!;
		for (let remaining = results.length; remaining > 0; remaining--) { assert.strictEqual(await middleware.onEvent(read, token), undefined); }
		await assert.rejects(middleware.onEvent(read, token), { message: 'Agent middleware callback failed.' });
		assert.ok(!wire.join('').includes(secret));
	});

	for (const reason of ['cancel', 'dispose', 'registry', 'disable', 'uninstall', 'profile', 'removed', 'host shutdown']) {
		test(reason + ' interrupts the outstanding callback without applying a late value to another registration', async () => {
			const { register, entries, mine, changes, disabled, uninstalled, profile, extensionsChanged, main } = fixture();
			const started = new DeferredPromise<void>();
			const cancelled = new DeferredPromise<void>();
			const late = new DeferredPromise<vscode.AIAgentMiddlewareChange>();
			const first = register({ onEvent(_event, cancellation) {
				disposables.add(cancellation.onCancellationRequested(() => cancelled.complete()));
				void started.complete();
				return late.p;
			} });
			register(noop, definition, other);
			await Promise.resolve();
			const original = entries.get(owner)!;
			const caller = disposables.add(new CancellationTokenSource());
			const pending = original.onEvent(read, caller.token);
			await started.p;
			const identifier = { id: owner };
			switch (reason) {
				case 'cancel': caller.cancel(); break;
				case 'dispose': first.dispose(); break;
				case 'registry': mine.delete(owner); changes.fire(); break;
				case 'disable': disabled.fire([upcastPartial<IExtension>({ identifier })]); break;
				case 'uninstall': uninstalled.fire(upcastPartial<DidUninstallExtensionOnServerEvent>({ identifier })); break;
				case 'profile': profile.fire(upcastPartial<DidChangeProfileForServerEvent>({ removed: [upcastPartial<ILocalExtension>({ identifier })] })); break;
				case 'removed': extensionsChanged.fire({ added: [], removed: [extension] }); break;
				case 'host shutdown': main.dispose(); break;
			}
			await assert.rejects(pending, CancellationError);
			await cancelled.p;
			assert.strictEqual(entries.has(owner), reason === 'cancel');
			if (reason === 'dispose' || reason === 'registry') {
				mine.set(owner, extension);
				register();
				await Promise.resolve();
				first.dispose();
				assert.notStrictEqual(entries.get(owner), original);
				await assert.rejects(original.onEvent(read, token), CancellationError);
				assert.strictEqual(await entries.get(owner)!.onEvent(read, token), undefined);
			}
			if (reason !== 'host shutdown') {
				assert.strictEqual(await entries.get('fixture.other')!.onEvent(read, token), undefined);
			}
			await late.complete({ path: 'late.ts' });
		});
	}
});
