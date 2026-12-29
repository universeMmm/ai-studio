/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../base/common/async.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid, isUUID } from '../../../../base/common/uuid.js';
import { mock, upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { ExtensionIdentifier, IExtension, IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import { NullLogService } from '../../../../platform/log/common/log.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { ILanguageModelToolsService, IToolData, IToolImpl } from '../../../contrib/chat/common/tools/languageModelToolsService.js';
import { nullExtensionDescription } from '../../../services/extensions/common/extensions.js';
import { DidUninstallExtensionOnServerEvent, IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../../services/extensionManagement/common/extensionManagement.js';
import { MainThreadLanguageModelTools } from '../../browser/mainThreadLanguageModelTools.js';
import { ExtHostLanguageModelToolsShape } from '../../common/extHost.protocol.js';
import { ExtHostLanguageModelTools } from '../../common/extHostLanguageModelTools.js';
import { SingleProxyRPCProtocol } from '../common/testRPCProtocol.js';

suite('Language model tool registration bridge', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const id = 'fixture_lookup';
	const contribution = { name: id, displayName: 'Lookup', modelDescription: 'Lookup' };
	const extension = {
		...nullExtensionDescription, identifier: new ExtensionIdentifier('fixture.owner'),
		contributes: { languageModelTools: [contribution] },
	};
	const sessionResource = URI.parse('chat-session:/fixture');
	const workingDirectory = URI.file('/private/project');
	const parameters = { query: 'approved' };
	const prepare = { parameters, toolCallId: 'provider-call', chatSessionResource: sessionResource, workingDirectory, chatRequestId: 'request', modelId: 'model' };
	const invocation = {
		parameters, toolId: id, callId: 'provider-call', context: { sessionResource, workingDirectory },
		chatRequestId: 'request', traceparent: 'trace', tokenBudget: 123, userSelectedTools: { other: true },
	};
	const token = CancellationToken.None;
	const progress = { report: () => { } };
	const provider = {
		...extension, identifier: new ExtensionIdentifier('Fixture.HTTP'),
		enabledApiProposals: ['aiToolProvider', 'chatParticipantPrivate', 'chatParticipantAdditions', 'toolProgress', 'languageModelToolSupportsModel'],
	};
	const definition = {
		name: 'search', description: 'Look up an entry', capabilities: ['network'] as const,
		inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
	};
	const providerId = 'ai.fixture.http.search';
	const approved = { ...invocation, toolId: providerId };

	function registryFor(owner: IExtensionDescription) {
		const changes = disposables.add(new Emitter<void>());
		let active: IExtensionDescription | undefined = owner;
		return {
			onDidChange: changes.event,
			getExtensionDescription: () => active,
			change(extension?: IExtensionDescription) { active = extension; changes.fire(); },
		};
	}

	function fixture() {
		let implementation: IToolImpl | undefined;
		const dynamic = new Map<string, { data: IToolData; impl: IToolImpl }>();
		const service = new class extends mock<ILanguageModelToolsService>() {
			override readonly onDidChangeTools = Event.None;
			override getAllToolsIncludingDisabled() { return Array.from(dynamic.values(), entry => entry.data); }
			override getTool(): IToolData {
				return { id, ...contribution, source: { type: 'extension', extensionId: extension.identifier, label: 'Owner' } };
			}
			override registerToolImplementation(name: string, impl: IToolImpl) {
				assert.strictEqual(name, id);
				assert.strictEqual(implementation, undefined);
				implementation = impl;
				return toDisposable(() => { implementation = undefined; });
			}
			override registerTool(data: IToolData, impl: IToolImpl) {
				if (data.id === id) { return this.registerToolImplementation(data.id, impl); }
				assert.ok(!dynamic.has(data.id));
				dynamic.set(data.id, { data, impl });
				return toDisposable(() => dynamic.delete(data.id));
			}
		}();
		const calls: string[] = [];
		const bridge: Pick<ExtHostLanguageModelToolsShape, '$prepareToolInvocation' | '$invokeTool'> = {
			$prepareToolInvocation(name, registration, request, cancellation) {
				calls.push(JSON.stringify(request));
				return host.$prepareToolInvocation(name, registration, request, cancellation);
			},
			$invokeTool(request, registration, cancellation) {
				calls.push(JSON.stringify(request));
				return host.$invokeTool(request, registration, cancellation);
			},
		};
		const disabled = disposables.add(new Emitter<readonly IExtension[]>());
		const uninstalled = disposables.add(new Emitter<DidUninstallExtensionOnServerEvent>());
		const main = disposables.add(new MainThreadLanguageModelTools(SingleProxyRPCProtocol(bridge), service, new NullLogService(), {} as IProductService,
			upcastPartial<IWorkbenchExtensionEnablementService>({ onEnablementChanged: disabled.event, isEnabled: () => false }),
			upcastPartial<IWorkbenchExtensionManagementService>({ onDidUninstallExtension: uninstalled.event, onDidChangeProfile: Event.None })));
		const host = new ExtHostLanguageModelTools(SingleProxyRPCProtocol(main), undefined!);
		const inputs: string[] = [];
		const tool = {
			prepareInvocation(options: object) { inputs.push(JSON.stringify(options)); return undefined; },
			invoke(options: object) { inputs.push(JSON.stringify(options)); return { content: [] }; },
		};
		return { main, host, tool, inputs, calls, dynamic, disabled, uninstalled, current: () => implementation! };
	}

	for (const kind of ['manifest', 'definition']) {
		test(kind + ' only sends the approved Studio input and checks dispatch immediately before RPC', async () => {
			const { host, tool, current, inputs, calls } = fixture();
			disposables.add(kind === 'manifest' ? host.registerTool(extension, id, tool) : host.registerToolDefinition(
				{ ...extension, enabledApiProposals: ['languageModelToolSupportsModel', 'chatParticipantPrivate', 'chatParticipantAdditions'] },
				{ ...contribution, description: 'Lookup', tags: [], inputSchema: undefined, source: undefined }, tool));
			const impl = current();
			assert.strictEqual(impl.studioExtension?.extensionId, extension.identifier.value);
			assert.ok(isUUID(impl.studioExtension!.registrationId));
			await impl.prepareToolInvocation!(prepare, token, () => assert.fail('Extensions do not bind an MCP target'));
			await assert.rejects(impl.invoke(invocation, async () => 0, progress, token, () => { throw new CancellationError(); }), CancellationError);
			assert.strictEqual(calls.length, 1);
			await impl.invoke({ ...invocation, modelId: 'model' }, async () => 0, progress, token, () => calls.push('checked'));
			const { toolCallId } = JSON.parse(calls[0]);
			const { callId } = JSON.parse(calls[2]);
			assert.ok(isUUID(toolCallId) && isUUID(callId));
			assert.deepStrictEqual(calls.map(value => value === 'checked' ? value : JSON.parse(value)), [
				{ parameters, toolCallId }, 'checked', { toolId: id, parameters, callId },
			]);
			assert.deepStrictEqual(inputs.map(value => JSON.parse(value)), [{ input: parameters }, { input: parameters }]);
		});
	}

	test('rejects foreign owners and duplicates, and a late call or unregister cannot touch a replacement', async () => {
		const { main, host, tool, current, inputs } = fixture();
		assert.throws(() => host.registerTool(nullExtensionDescription, id, tool), /not contributed/);
		assert.throws(() => host.registerTool({ ...extension, identifier: new ExtensionIdentifier('fixture.other') }, id, tool), /not contributed/);
		const original = disposables.add(host.registerTool(extension, id, tool));
		const old = current();
		const registration = old.studioExtension!.registrationId;
		assert.throws(() => host.registerTool(extension, id, tool), /already registered/);
		original.dispose();
		disposables.add(host.registerTool(extension, id, tool));
		main.$unregisterTool(registration);
		assert.notStrictEqual(current().studioExtension!.registrationId, registration);
		await assert.rejects(host.$prepareToolInvocation(id, registration, prepare, token), CancellationError);
		await assert.rejects(host.$invokeTool(invocation, registration, token), CancellationError);
		await assert.rejects(old.invoke(invocation, async () => 0, progress, token), CancellationError);
		assert.deepStrictEqual(inputs, []);
		await current().prepareToolInvocation!(prepare, token);
		await current().invoke(invocation, async () => 0, progress, token);
		assert.strictEqual(JSON.parse(inputs[0]).chatRequestId, 'request');
		assert.deepStrictEqual(JSON.parse(inputs[1]).toolInvocationToken, JSON.parse(JSON.stringify(invocation.context)));
	});

	test('a dynamic definition must identify the registering extension', () => {
		const { main, current } = fixture();
		assert.throws(() => main.$registerToolWithDefinition(extension.identifier, {
			id, ...contribution, source: { type: 'extension', label: 'Other', extensionId: new ExtensionIdentifier('fixture.other') }
		}, generateUuid(), false), /Invalid source/);
		assert.strictEqual(current(), undefined);
	});

	test('providers require the proposal, an active owner, a valid schema and only the invoke handler', () => {
		const { host, tool, dynamic } = fixture();
		const registry = registryFor(provider);
		const handler = { invoke: tool.invoke };
		assert.throws(() => host.registerToolProvider(extension, definition, handler, registry), /aiToolProvider/);
		for (const enabledApiProposals of [[], ['languageModelToolSupportsModel']]) {
			const other = { ...provider, enabledApiProposals };
			assert.throws(() => host.registerToolProvider(other, definition, handler, registryFor(other)), /aiToolProvider/);
		}
		assert.throws(() => host.registerToolProvider(provider, definition, tool, registry), /only the invoke/);
		const streaming = { ...handler, handleToolStream() { } };
		assert.throws(() => host.registerToolProvider(provider, definition, streaming, registry), /only the invoke/);
		assert.throws(() => host.registerToolProvider(provider, { ...definition, inputSchema: { type: 'string' } }, handler, registry), /inputSchema/);
		registry.change();
		assert.throws(() => host.registerToolProvider(provider, definition, handler, registry), /no longer active/);
		assert.strictEqual(dynamic.size, 0);
	});

	test('providers cannot claim another namespace, stream, or register through legacy entry points', () => {
		const { main, host, tool, dynamic } = fixture();
		const dto = {
			...contribution, id: providerId,
			source: { type: 'extension' as const, extensionId: provider.identifier, label: 'Untrusted label' },
			inputSchema: { type: 'object' as const },
		};
		const data = { ...dto, studioProvider: { name: 'search', capabilities: definition.capabilities, timeoutMs: 5000 } };
		assert.throws(() => main.$registerToolWithDefinition(provider.identifier, { ...data, id: 'ai.fixture.db.search' }, generateUuid(), false), /Invalid AI Studio/);
		assert.throws(() => main.$registerToolWithDefinition(provider.identifier, data, generateUuid(), true), /Invalid AI Studio/);
		assert.throws(() => main.$registerToolWithDefinition(provider.identifier, { ...data, inputSchema: { type: 'array' } }, generateUuid(), false), /inputSchema/);
		assert.throws(() => main.$registerToolWithDefinition(provider.identifier, dto, generateUuid(), false), /reserved/);
		assert.throws(() => main.$registerTool(provider.identifier, providerId, generateUuid(), false), /reserved/);
		const legacy = { ...contribution, description: 'Lookup', tags: [], inputSchema: undefined, source: undefined };
		assert.throws(() => host.registerToolDefinition(provider, { ...legacy, name: providerId }, tool), /reserved/);
		disposables.add(host.registerToolDefinition(provider, { ...legacy, name: 'ai.search' }, tool));
		assert.deepStrictEqual([...dynamic.keys()], ['ai.search']);
	});

	test('providers receive only the approved Studio input even when the extension has other proposals', async () => {
		const { main, host, dynamic, calls } = fixture();
		const registry = registryFor(provider);
		const inputs: object[] = [];
		const handler = { invoke(options: object) { inputs.push(options); return { content: [] }; } };
		disposables.add(host.registerToolProvider(provider, definition, handler, registry));
		assert.throws(() => host.registerToolProvider(provider, definition, handler, registry), /already registered/);
		handler.invoke = () => assert.fail('The registered handler must be captured');
		const { data, impl } = dynamic.get(providerId)!;
		assert.strictEqual(data.toolReferenceName, 'search');
		assert.ok(data.displayName.includes(provider.identifier.value));
		assert.deepStrictEqual(data.source, { type: 'extension', extensionId: provider.identifier, label: provider.identifier.value });
		assert.deepStrictEqual(data.studioProvider, { name: 'search', capabilities: ['network'], timeoutMs: 30000 });
		assert.strictEqual(impl.prepareToolInvocation, undefined);
		assert.strictEqual(impl.handleToolStream, undefined);
		await assert.rejects(main.$invokeTool(approved), /approved Studio/);
		await assert.rejects(impl.invoke(approved, async () => 0, progress, token), CancellationError);
		await assert.rejects(impl.invoke(invocation, async () => 0, progress, token, () => { }), CancellationError);
		await assert.rejects(impl.invoke(approved, async () => 0, progress, token, () => { throw new CancellationError(); }), CancellationError);
		assert.strictEqual(calls.length, 0);
		await impl.invoke(approved, async () => 0, progress, token, () => calls.push('checked'));
		assert.strictEqual(calls[0], 'checked');
		assert.deepStrictEqual(inputs, [{ input: parameters, toolInvocationToken: undefined }]);
	});

	test('vscode.lm lists callable legacy tools while Studio providers stay in the Studio catalog', async () => {
		const { main, host, dynamic, tool } = fixture();
		disposables.add(host.registerToolDefinition(provider, {
			...contribution, name: 'ai.lookup', description: 'Lookup', tags: [], inputSchema: undefined, source: undefined,
		}, tool));
		disposables.add(host.registerToolProvider(provider, definition, { invoke: tool.invoke }, registryFor(provider)));
		assert.deepStrictEqual([...dynamic.keys()], ['ai.lookup', providerId]);
		host.$onDidChangeTools(await main.$getTools());
		assert.deepStrictEqual(host.getTools(extension).map(tool => tool.name), ['ai.lookup']);
	});

	test('removing one owner cancels its running call and rejects stale registrations without affecting a namesake', async () => {
		const { main, host, dynamic, tool, inputs } = fixture();
		const registry = registryFor(provider);
		const db = { ...provider, identifier: new ExtensionIdentifier('fixture.db') };
		const dbId = 'ai.fixture.db.search';
		const late = new DeferredPromise<{ content: [] }>();
		let callToken: CancellationToken | undefined;
		const first = disposables.add(host.registerToolProvider(provider, definition, {
			invoke(_options, token) { callToken = token; return late.p; }
		}, registry));
		disposables.add(host.registerToolProvider(db, { ...definition, capabilities: ['read'] }, { invoke: tool.invoke }, registryFor(db)));
		const old = dynamic.get(providerId)!.impl;
		const oldId = old.studioExtension!.registrationId;
		const pending = old.invoke(approved, async () => 0, progress, token, () => { });
		registry.change(provider);
		assert.ok(callToken && !callToken.isCancellationRequested);
		registry.change();
		assert.ok(callToken.isCancellationRequested);
		await assert.rejects(pending, CancellationError);
		assert.deepStrictEqual([...dynamic.keys()], [dbId]);
		await dynamic.get(dbId)!.impl.invoke({ ...approved, toolId: dbId }, async () => 0, progress, token, () => { });
		registry.change(provider);
		disposables.add(host.registerToolProvider(provider, definition, { invoke: tool.invoke }, registry));
		await late.complete({ content: [] });
		first.dispose();
		main.$unregisterTool(oldId);
		await assert.rejects(old.invoke(approved, async () => 0, progress, token, () => { }), CancellationError);
		await assert.rejects(host.$invokeTool(approved, oldId, token), CancellationError);
		await dynamic.get(providerId)!.impl.invoke(approved, async () => 0, progress, token, () => { });
		assert.strictEqual(inputs.length, 2);
	});

	for (const reason of ['disabled', 'uninstalled']) {
		test('an activated provider is withdrawn before reload when ' + reason, async () => {
			const { host, dynamic, tool, disabled, uninstalled } = fixture();
			const registry = registryFor(provider);
			const first = disposables.add(host.registerToolProvider(provider, definition, { invoke: tool.invoke }, registry));
			const identifier = { id: provider.identifier.value.toUpperCase() };
			uninstalled.fire(upcastPartial<DidUninstallExtensionOnServerEvent>({ identifier, error: 'failed' }));
			const old = dynamic.get(providerId)!.impl;
			if (reason === 'disabled') { disabled.fire([upcastPartial<IExtension>({ identifier })]); }
			else { uninstalled.fire(upcastPartial<DidUninstallExtensionOnServerEvent>({ identifier })); }
			assert.strictEqual(dynamic.size, 0);
			await assert.rejects(old.invoke(approved, async () => 0, progress, token, () => { }), CancellationError);
			first.dispose();
			assert.throws(() => host.registerToolProvider(provider, definition, { invoke: tool.invoke }, registry), CancellationError);
		});
	}

	test('an asynchronous main thread rejection releases only that provider registration', async () => {
		const { main, host, dynamic, tool } = fixture();
		const registry = registryFor(provider);
		const publish = main.$registerToolWithDefinition;
		main.$registerToolWithDefinition = () => Promise.reject(new CancellationError());
		const failed = disposables.add(host.registerToolProvider(provider, definition, { invoke: tool.invoke }, registry));
		await Promise.resolve();
		main.$registerToolWithDefinition = publish;
		disposables.add(host.registerToolProvider(provider, definition, { invoke: tool.invoke }, registry));
		failed.dispose();
		assert.deepStrictEqual([...dynamic.keys()], [providerId]);
	});
});
