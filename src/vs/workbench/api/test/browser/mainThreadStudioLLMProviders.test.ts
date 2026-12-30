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
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IStudioLLMProviderService, studioLLMKey, StudioLLMChatRequest, StudioLLMDefinition, StudioLLMPart, StudioLLMProvider } from '../../../../platform/ai/common/llmProvider.js';
import { ExtensionIdentifier, IExtension, IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { ILocalExtension } from '../../../../platform/extensionManagement/common/extensionManagement.js';
import { DidChangeProfileForServerEvent, DidUninstallExtensionOnServerEvent, IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../../services/extensionManagement/common/extensionManagement.js';
import { nullExtensionDescription } from '../../../services/extensions/common/extensions.js';
import { ExtensionHostKind } from '../../../services/extensions/common/extensionHostKind.js';
import { RPCProtocol } from '../../../services/extensions/common/rpcProtocol.js';
import { MainThreadStudioLLMProviders } from '../../browser/mainThreadStudioLLMProviders.js';
import { ExtHostContext, MainContext } from '../../common/extHost.protocol.js';
import { ExtHostStudioLLMProviders } from '../../common/extHostStudioLLMProviders.js';

suite('AI Studio model provider bridge', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const extension = { ...nullExtensionDescription, identifier: new ExtensionIdentifier('Fixture.Chat'), enabledApiProposals: ['aiLLMProvider'] };
	const definition: StudioLLMDefinition = { id: 'local', target: 'alpha', label: 'Chat', capabilities: {} };
	const key = 'ai.fixture.chat.local/alpha';
	const request: StudioLLMChatRequest = {
		model: 'shared', messages: [{ role: 'user', content: 'hello' }], tools: [], maxTokens: 42, temperature: 0,
	};
	const token = CancellationToken.None;
	const provider: vscode.AILLMProvider = {
		async provideModels() { return [{ name: 'Shared model', id: 'shared' }]; },
		async provideChatResponse() { return 'end_turn'; },
	};

	function fixture() {
		// Use the RPC protocol's serialization and cancellation handling, including
		// the separate progress calls made while a chat request is pending.
		const toHost = disposables.add(new Emitter<VSBuffer>());
		const toMain = disposables.add(new Emitter<VSBuffer>());
		const hostRpc = disposables.add(new RPCProtocol({ onMessage: toHost.event, send: buffer => queueMicrotask(() => toMain.fire(buffer)) }));
		const mainRpc = disposables.add(new RPCProtocol({ onMessage: toMain.event, send: buffer => queueMicrotask(() => toHost.fire(buffer)) }));
		const entries = new Map<string, StudioLLMProvider>();
		const service = upcastPartial<IStudioLLMProviderService>({
			register(owner, data, implementation) {
				const id = studioLLMKey(owner, data);
				assert.strictEqual(owner, owner.toLowerCase());
				assert.ok(!entries.has(id));
				entries.set(id, implementation);
				return toDisposable(() => entries.delete(id));
			},
		});
		const disabled = disposables.add(new Emitter<readonly IExtension[]>());
		const uninstalled = disposables.add(new Emitter<DidUninstallExtensionOnServerEvent>());
		const profile = disposables.add(new Emitter<DidChangeProfileForServerEvent>());
		const main = mainRpc.set(MainContext.MainThreadStudioLLMProviders, disposables.add(new MainThreadStudioLLMProviders(
			Object.assign(mainRpc, { remoteAuthority: null, extensionHostKind: ExtensionHostKind.LocalProcess }),
			service,
			upcastPartial<IWorkbenchExtensionEnablementService>({ onEnablementChanged: disabled.event, isEnabled: () => false }),
			upcastPartial<IWorkbenchExtensionManagementService>({ onDidUninstallExtension: uninstalled.event, onDidChangeProfile: profile.event }),
		)));
		const host = hostRpc.set(ExtHostContext.ExtHostStudioLLMProviders, new ExtHostStudioLLMProviders(hostRpc));
		const changes = disposables.add(new Emitter<void>());
		const owners = new Map<string, IExtensionDescription>();
		const registry = {
			getExtensionDescription: (id: string | ExtensionIdentifier) => owners.get(ExtensionIdentifier.toKey(id)),
			onDidChange: changes.event,
		};
		const register = (handlers = provider, data = definition, owner: IExtensionDescription = extension) => {
			owners.set(ExtensionIdentifier.toKey(owner.identifier), owner);
			return disposables.add(host.registerLLMProvider(owner, data, handlers, registry));
		};
		return { main, host, registry, register, entries, disabled, uninstalled, profile, owners, changes };
	}

	test('requires this exact proposal, active ownership, a valid definition and handlers for declared capabilities', () => {
		const { register, host, registry } = fixture();
		for (const enabledApiProposals of [undefined, [], ['aiToolProvider']]) {
			assert.throws(() => register(provider, definition, { ...extension, enabledApiProposals }), /aiLLMProvider/);
		}
		assert.throws(() => host.registerLLMProvider(extension, definition, provider, registry), CancellationError);
		assert.throws(() => register(provider, { ...definition, target: 'invalid target' }));
		assert.throws(() => register(provider, { ...definition, capabilities: { completion: true } }), /required handler/);
		assert.throws(() => register(provider, { ...definition, capabilities: { embeddings: true } }), /required handler/);
		register();
		assert.throws(() => register(), /already registered/);
	});

	test('forwards chat fields and ordered deltas, tools and usage without internal options or late writes', async () => {
		const { register, entries } = fixture();
		const parts: StudioLLMPart[] = [
			{ kind: 'reasoning', text: 'thinking' }, { kind: 'text', text: 'answer' },
			{ kind: 'tool', id: 'call', name: 'lookup', input: { query: 'ok' } },
			{ kind: 'usage', inputTokens: 4, outputTokens: 2 },
		];
		let received: vscode.AILLMChatRequest | undefined;
		let retained: vscode.Progress<vscode.AILLMPart> | undefined;
		register({
			...provider,
			async provideChatResponse(data, progress) {
				received = data;
				retained = progress;
				for (const part of parts) { progress.report(part); }
				return 'tool_use';
			},
		}, { ...definition, capabilities: { tools: true } });
		await Promise.resolve();
		const impl = entries.get(key)!;
		assert.strictEqual((await impl.provideModels(token))[0].id, 'shared');
		assert.strictEqual(impl.provideCompletion, undefined);
		assert.strictEqual(impl.provideEmbeddings, undefined);
		const tools = [{ name: 'lookup', description: 'Lookup', input_schema: { type: 'object' as const, required: [], properties: {} } }];
		const data = {
			...request, messages: [{ ...request.messages[0], session: 'private' }], tools: [{ ...tools[0], context: 'private' }],
			token: 'private', projectModel: {}, apiKey: 'private', workingDirectory: 'private', trace: () => { },
		};
		const seen: StudioLLMPart[] = [];
		assert.strictEqual(await impl.provideChatResponse(data, { report: part => seen.push(part) }, token), 'tool_use');
		assert.deepStrictEqual(received, { ...request, tools });
		retained!.report({ kind: 'text', text: 'late' });
		await Promise.resolve();
		assert.deepStrictEqual(seen, parts);
	});

	test('optional methods pass only completion inputs or ordered embedding texts', async () => {
		const { register, entries } = fixture();
		const data = { model: 'shared', prefix: 'a', suffix: 'b', temperature: 0, maxTokens: 15, stopSequences: ['end'] };
		let received: vscode.AILLMCompletionRequest | undefined;
		register({
			...provider,
			async provideCompletion(value, progress) { received = value; progress.report('x'); progress.report('y'); },
			async provideEmbeddings(_model, texts) { return texts.map(text => [text.length]); },
		}, { ...definition, capabilities: { completion: true, embeddings: true } });
		await Promise.resolve();
		const impl = entries.get(key)!;
		const seen: string[] = [];
		const input = { ...data, filePath: '/project/private', apiKey: 'private' };
		await impl.provideCompletion!(input, { report: part => seen.push(part) }, token);
		assert.deepStrictEqual(received, data);
		assert.deepStrictEqual(seen, ['x', 'y']);
		assert.deepStrictEqual(await impl.provideEmbeddings!('shared', ['a', 'ccc'], token), [[1], [3]]);
	});

	test('provider exceptions and broken streams surface only a generic error', async () => {
		const { register, entries } = fixture();
		register({
			async provideModels() { throw new Error('private API key'); },
			async provideChatResponse(_data, progress) {
				progress.report({ kind: 'text', text: 'partial' });
				throw new Error('private response body');
			},
		});
		await Promise.resolve();
		const impl = entries.get(key)!;
		const generic = { message: 'AI model provider request failed.' };
		await assert.rejects(impl.provideModels(token), generic);
		await assert.rejects(impl.provideChatResponse(request, { report() { } }, token), generic);
	});

	for (const reason of ['cancel', 'dispose', 'registry', 'disable', 'uninstall', 'profile', 'host shutdown']) {
		test(reason + ' cancels a hung stream and isolates same-name models and later registrations', async () => {
			const { register, entries, owners, changes, disabled, uninstalled, profile, main } = fixture();
			const started = new DeferredPromise<void>();
			const cancelled = new DeferredPromise<void>();
			const late = new DeferredPromise<vscode.AILLMFinish>();
			let retained: vscode.Progress<vscode.AILLMPart> | undefined;
			const first = register({
				...provider,
				provideChatResponse(_data, progress, cancellation) {
					retained = progress;
					disposables.add(cancellation.onCancellationRequested(() => cancelled.complete()));
					void started.complete();
					return late.p;
				},
			});
			const other = { ...extension, identifier: new ExtensionIdentifier('fixture.other') };
			register(provider, definition, other);
			await Promise.resolve();
			const original = entries.get(key)!;
			const caller = disposables.add(new CancellationTokenSource());
			const seen: StudioLLMPart[] = [];
			const pending = original.provideChatResponse(request, { report: part => seen.push(part) }, caller.token);
			await started.p;
			const identifier = { id: 'fixture.chat' };
			switch (reason) {
				case 'cancel': caller.cancel(); break;
				case 'dispose': first.dispose(); break;
				case 'registry': owners.delete(identifier.id); changes.fire(); break;
				case 'disable': disabled.fire([upcastPartial<IExtension>({ identifier })]); break;
				case 'uninstall': uninstalled.fire(upcastPartial<DidUninstallExtensionOnServerEvent>({ identifier })); break;
				case 'profile': profile.fire(upcastPartial<DidChangeProfileForServerEvent>({ removed: [upcastPartial<ILocalExtension>({ identifier })] })); break;
				case 'host shutdown': main.dispose(); break;
			}
			await assert.rejects(pending, CancellationError);
			await cancelled.p;
			assert.strictEqual(entries.has(key), reason === 'cancel');
			if (reason === 'dispose' || reason === 'registry') {
				register();
				await Promise.resolve();
				first.dispose();
				assert.notStrictEqual(entries.get(key), original);
				await assert.rejects(original.provideModels(token), CancellationError);
				assert.strictEqual(await entries.get(key)!.provideChatResponse(request, { report() { } }, token), 'end_turn');
			}
			if (reason !== 'host shutdown') {
				const namesake = entries.get('ai.fixture.other.local/alpha')!;
				assert.strictEqual((await namesake.provideModels(token))[0].id, 'shared');
			}
			retained!.report({ kind: 'text', text: 'late' });
			await late.complete('end_turn');
			await Promise.resolve();
			assert.deepStrictEqual(seen, []);
		});
	}
});
