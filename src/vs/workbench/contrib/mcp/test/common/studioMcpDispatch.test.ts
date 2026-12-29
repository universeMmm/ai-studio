/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import { constObservable, disposableObservableValue } from '../../../../../base/common/observable.js';
import { URI } from '../../../../../base/common/uri.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { toolPermissionsSetting } from '../../../../../platform/ai/common/toolPermissions.js';
import type { IConfigurationChangeEvent } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { type ConfirmedReason, IChatToolInvocation, ToolConfirmKind } from '../../../chat/common/chatService/chatService.js';
import type { IChatModel, IChatRequestModel, IChatResponseModel } from '../../../chat/common/model/chatModel.js';
import { ChatToolInvocation } from '../../../chat/common/model/chatProgressTypes/chatToolInvocation.js';
import { invokeStudioTool, type IToolData, type IToolImpl, StudioToolApproval, StudioToolError } from '../../../chat/common/tools/languageModelToolsService.js';
import { McpServer, McpTool } from '../../common/mcpServer.js';
import type { McpServerRequestHandler } from '../../common/mcpServerRequestHandler.js';
import { type IMcpElicitationService, type IMcpServerConnection, McpConnectionState, McpToolVisibility } from '../../common/mcpTypes.js';

const tool: IToolData = {
	id: 'server.test', displayName: 'test', modelDescription: 'test',
	source: { type: 'mcp', label: 'test', serverLabel: undefined, instructions: undefined, collectionId: 'collection', definitionId: 'server' },
};

suite('Studio MCP and extension single-use dispatch', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	function stage(rule: string | null = 'allow', target = tool, implementation?: IToolImpl) {
		const sessionResource = URI.parse('test:/session');
		const requests: IChatRequestModel[] = [];
		const session = upcastPartial<IChatModel>({ sessionResource, getRequests: () => requests });
		const response = { isCanceled: false, isComplete: false };
		const request = upcastPartial<IChatRequestModel>({
			id: 'turn', session, response: upcastPartial<IChatResponseModel>(response), shouldBeBlocked: constObservable(false),
		});
		requests.push(request);
		const key = target.source.type + ':' + target.id;
		const config = new TestConfigurationService({ [toolPermissionsSetting]: rule === null ? {} : { [key]: rule } });
		disposables.add(config.onDidChangeConfigurationEmitter);
		const parameters = { path: 'file.txt' };
		const dto = { context: { sessionResource }, chatRequestId: 'turn', callId: 'call', toolId: target.id, parameters };
		const host = {
			session, requests, response, dto, config, toolEnabled: true, connected: true, interrupted: false, dispatched: 0,
			entry: { data: target, impl: target.source.type === 'mcp' ? upcastPartial<IToolImpl>({}) : implementation }
		};
		const approval = new StudioToolApproval(dto, {
			tool: target, isCurrent: () => host.toolEnabled, onDispatch: () => { host.dispatched++; }
		}, config, { getSession: () => host.session }, () => host.entry, () => host.interrupted);
		disposables.add(approval.watchPolicy(() => { host.interrupted = true; }));
		if (target.source.type === 'mcp') { approval.bindTarget(() => host.connected); }
		const prepared = approval.prepare(target.source.type === 'mcp' ? {
			confirmationMessages: { allowAutoConfirm: true, confirmResults: true },
			toolSpecificData: { kind: 'input', rawInput: parameters },
		} : undefined);
		const invocation = new ChatToolInvocation(prepared, target, dto.callId, undefined, parameters);
		const confirm = (reason: ConfirmedReason = { type: ToolConfirmKind.UserAction }) => {
			assert.ok(IChatToolInvocation.confirmWith(invocation, reason));
			approval.confirm(reason, invocation);
		};
		return { host, confirm, prepared, invocation, approval, dispatch: approval.dispatch };
	}

	test('even an allowed or read-only-hinted tool requires one human decision with fixed arguments', () => {
		const { host, prepared, invocation, confirm, dispatch } = stage();
		assert.equal(invocation.state.get().type, IChatToolInvocation.StateKind.WaitingForConfirmation);
		assert.equal(prepared.confirmationMessages?.allowAutoConfirm, false);
		assert.equal(prepared.confirmationMessages?.confirmResults, true);
		assert.match(JSON.stringify(prepared.confirmationMessages?.message), /file\.txt/);
		assert.equal(prepared.toolSpecificData, undefined);
		assert.throws(dispatch, CancellationError);
		confirm();
		assert.equal(IChatToolInvocation.confirmWith(invocation, { type: ToolConfirmKind.UserAction }), false);
		dispatch();
		assert.throws(dispatch, CancellationError);
		assert.equal(host.dispatched, 1);
	});

	for (const reason of [
		{ type: ToolConfirmKind.ConfirmationNotNeeded },
		{ type: ToolConfirmKind.Setting, id: 'global' },
		{ type: ToolConfirmKind.LmServicePerTool, scope: 'session' },
		{ type: ToolConfirmKind.Skipped }, { type: ToolConfirmKind.Denied },
	] as const) {
		test('automatic, declined or skipped decisions never dispatch (' + reason.type + ')', () => {
			const { confirm, dispatch } = stage();
			assert.throws(() => confirm(reason), CancellationError);
			assert.throws(dispatch, CancellationError);
		});
	}

	test('a denied or invalid permission cannot even prepare', () => {
		assert.throws(() => stage('deny'), CancellationError);
		assert.throws(() => stage('unrecognized'), CancellationError);
	});

	test('a result must belong to the same live target and the same request after dispatch', async () => {
		for (const change of ['disconnect', 'registration', 'response', 'parameters']) {
			const { host, approval, dispatch, confirm } = stage();
			confirm();
			assert.strictEqual(approval.acceptsResult(), false);
			await assert.rejects(invokeStudioTool(async () => {
				dispatch();
				assert.strictEqual(approval.acceptsResult(), true);
				if (change === 'disconnect') { host.connected = false; }
				else if (change === 'registration') { host.entry = { ...host.entry }; }
				else if (change === 'response') { host.response.isComplete = true; }
				else { host.dto.parameters.path = 'changed'; }
				return 'late';
			}, CancellationToken.None, undefined, approval.acceptsResult), CancellationError);
			assert.strictEqual(host.dispatched, 1);
		}
	});

	test('cancellation wins over an uncooperative handler and a late rejection', async () => {
		const source = disposables.add(new CancellationTokenSource());
		let rejectLate!: (reason: Error) => void;
		let child: CancellationToken | undefined;
		const pending = invokeStudioTool(token => new Promise((_, reject) => {
			child = token;
			rejectLate = reject;
		}), source.token, undefined, () => true);
		source.cancel();
		await assert.rejects(pending, CancellationError);
		assert.strictEqual(child?.isCancellationRequested, true);
		rejectLate(new Error('ignored'));
		await assert.rejects(invokeStudioTool(() => assert.fail('must not dispatch'), source.token, undefined, () => true), CancellationError);
	});

	test('a timeout cancels only this invocation and reports a host-generated error', async () => {
		const source = disposables.add(new CancellationTokenSource());
		let child: CancellationToken | undefined;
		await assert.rejects(invokeStudioTool(token => new Promise(() => { child = token; }), source.token, 5, () => true),
			(error: unknown) => error instanceof StudioToolError && error.code === 'timeout');
		assert.strictEqual(child?.isCancellationRequested, true);
		assert.strictEqual(source.token.isCancellationRequested, false);
		assert.strictEqual(await invokeStudioTool(async () => 'next', source.token, 100, () => true), 'next');
	});

	test('native input overrides and custom approval buttons cannot substitute an operation', () => {
		const changed = stage();
		changed.invocation.toolSpecificData = { kind: 'input', rawInput: { path: 'changed.txt' } };
		assert.throws(changed.confirm, CancellationError);
		assert.throws(changed.dispatch, CancellationError);
		const custom = stage();
		assert.throws(() => custom.confirm({ type: ToolConfirmKind.UserAction, selectedButton: 'always' }), CancellationError);
		assert.throws(custom.dispatch, CancellationError);
	});

	test('a changed policy invalidates the pending decision, including a change followed by a revert', async () => {
		const { host, confirm } = stage();
		await host.config.setUserConfiguration(toolPermissionsSetting, { ['mcp:' + tool.id]: 'deny' });
		host.config.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === toolPermissionsSetting }));
		await host.config.setUserConfiguration(toolPermissionsSetting, { ['mcp:' + tool.id]: 'allow' });
		host.config.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === toolPermissionsSetting }));
		assert.throws(confirm, CancellationError);
		for (const rule of ['deny', 'confirm']) {
			const call = stage();
			call.confirm();
			await call.host.config.setUserConfiguration(toolPermissionsSetting, { ['mcp:' + tool.id]: rule });
			assert.throws(call.dispatch, CancellationError);
		}
	});

	const replace: Record<string, (host: ReturnType<typeof stage>['host']) => void> = {
		'new request': host => host.requests.push({ ...host.requests[0], id: 'other' }),
		'replaced session': host => { host.session = { ...host.session }; },
		'finished response': host => { host.response.isComplete = true; },
		'cancelled response': host => { host.response.isCanceled = true; },
		'changed parameters': host => { host.dto.parameters.path = 'another.txt'; },
		'changed call': host => { host.dto.callId = 'another'; },
		'changed session resource': host => { host.dto.context.sessionResource = URI.parse('test:/another'); },
		'changed registry ID': host => { host.dto.toolId = 'other'; },
		'replaced implementation': host => { host.entry.impl = upcastPartial<IToolImpl>({}); },
		'replaced service': host => { host.connected = false; },
		'disabled tool': host => { host.toolEnabled = false; },
		'paused or stopped request': host => { host.interrupted = true; },
	};
	for (const [what, change] of Object.entries(replace)) {
		test(what + ' invalidates approval both before confirmation and before transport', () => {
			const waiting = stage();
			change(waiting.host);
			assert.throws(waiting.confirm, CancellationError);
			const approved = stage();
			approved.confirm();
			change(approved.host);
			assert.throws(approved.dispatch, CancellationError);
		});
	}

	suite('Extension registration and host approval', () => {
		const owner = 'fixture.studio-extension-check';
		const extension: IToolData = {
			id: 'studio_fixture_echo', displayName: 'Echo', modelDescription: 'Fixture',
			source: { type: 'extension', label: 'Fixture', extensionId: new ExtensionIdentifier(owner) },
		};
		const key = 'extension:' + extension.id;

		function registration(extensionId = owner) {
			const studioExtension = { extensionId, registrationId: generateUuid() };
			const prepared: unknown[] = [];
			const impl: IToolImpl = {
				studioExtension,
				prepareToolInvocation: async context => { prepared.push(context.parameters); return undefined; },
				invoke: async () => ({ content: [] }),
			};
			return { impl, studioExtension, prepared };
		}

		test('requires an explicit local rule for the registered tool ID', () => {
			for (const rule of [null, 'deny', 'unknown']) {
				assert.throws(() => stage(rule, extension, registration().impl), CancellationError);
			}
		});

		test('provider validation precedes approval and the approved target cannot be replaced while running', async () => {
			const provider: IToolData = {
				...extension, id: 'ai.' + owner + '.search',
				studioProvider: { name: 'search', capabilities: ['read', 'network'], timeoutMs: 100 },
				inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
			};
			const target = registration();
			assert.throws(() => stage('confirm', { ...provider, inputSchema: { type: 'object', properties: { path: { type: 'number' } } } }, target.impl),
				(error: unknown) => error instanceof StudioToolError && error.code === 'invalidInput' && error.message.includes('$.path') && !error.message.includes('file.txt'));
			assert.deepStrictEqual(target.prepared, []);
			const { host, approval, dispatch, confirm, prepared } = stage('confirm', provider, target.impl);
			assert.match(JSON.stringify(prepared.confirmationMessages?.message), /读取、联网/);
			confirm();
			approval.bindExtension();
			await assert.rejects(invokeStudioTool(async () => {
				dispatch();
				host.entry.impl = registration().impl;
				return 'late';
			}, CancellationToken.None, 100, approval.acceptsResult), CancellationError);
			assert.strictEqual(host.dispatched, 1);
		});

		test('keeps extension preparation behind the host decision and consumes the dispatch callback once', async () => {
			const target = registration();
			const { approval, invocation, prepared, host, confirm, dispatch } = stage('confirm', extension, target.impl);
			assert.equal(invocation.state.get().type, IChatToolInvocation.StateKind.WaitingForConfirmation);
			assert.equal(prepared.confirmationMessages?.allowAutoConfirm, false);
			assert.match(JSON.stringify(prepared.confirmationMessages?.message), /file\.txt/);
			assert.equal(prepared.toolSpecificData, undefined);
			assert.throws(() => approval.bindExtension(), CancellationError);
			assert.throws(dispatch, CancellationError);
			assert.deepStrictEqual(target.prepared, []);
			confirm();
			assert.throws(dispatch, CancellationError);
			const bound = approval.bindExtension();
			assert.strictEqual(bound, target.impl);
			await bound.prepareToolInvocation?.({
				parameters: host.dto.parameters, toolCallId: host.dto.callId, chatSessionResource: undefined,
			}, CancellationToken.None);
			assert.deepStrictEqual(target.prepared, [{ path: 'file.txt' }]);
			assert.equal(host.dispatched, 0);
			dispatch();
			assert.throws(dispatch, CancellationError);
			assert.throws(() => approval.bindExtension(), CancellationError);
			assert.equal(host.dispatched, 1);
		});

		test('binds the first owned lazy registration only after the host decision, even with an allow rule', () => {
			const { host, confirm, approval, dispatch } = stage('allow', extension);
			assert.equal(host.entry.impl, undefined);
			assert.throws(() => approval.bindExtension(), CancellationError);
			confirm();
			assert.throws(() => approval.bindTarget(() => true), CancellationError);
			assert.throws(dispatch, CancellationError);
			host.entry.impl = registration().impl;
			assert.strictEqual(approval.bindExtension(), host.entry.impl);
			assert.throws(() => approval.bindExtension(), CancellationError);
			dispatch();
			assert.equal(host.dispatched, 1);
		});

		test('a lazy registration cannot be replaced or renewed during asynchronous preparation', () => {
			for (const replacement of [true, false]) {
				const { host, confirm, approval, dispatch } = stage('confirm', extension);
				confirm();
				const target = registration();
				host.entry.impl = target.impl;
				assert.strictEqual(approval.bindExtension(), target.impl);
				if (replacement) { host.entry.impl = registration().impl; }
				else { target.studioExtension.registrationId = generateUuid(); }
				assert.throws(dispatch, CancellationError);
				assert.equal(host.dispatched, 0);
			}
		});

		test('rejects missing, unattributed and differently owned implementations after approval', () => {
			for (const impl of [undefined, upcastPartial<IToolImpl>({}), registration('another.publisher').impl]) {
				const { host, confirm, approval, dispatch } = stage('confirm', extension);
				confirm();
				host.entry.impl = impl;
				assert.throws(() => approval.bindExtension(), CancellationError);
				assert.throws(dispatch, CancellationError);
				assert.equal(host.dispatched, 0);
			}
		});

		test('refuses a replacement registration from the same owner before binding or dispatch', () => {
			for (const bound of [false, true]) {
				const { host, confirm, approval, dispatch } = stage('confirm', extension, registration().impl);
				confirm();
				if (bound) { approval.bindExtension(); }
				host.entry.impl = registration().impl;
				if (!bound) { assert.throws(() => approval.bindExtension(), CancellationError); }
				assert.throws(dispatch, CancellationError);
				assert.equal(host.dispatched, 0);
			}
		});

		test('rechecks the bound registration generation and owner even if the implementation object stays the same', () => {
			for (const field of ['registrationId', 'extensionId'] as const) {
				const target = registration();
				const { host, confirm, approval, dispatch } = stage('confirm', extension, target.impl);
				confirm();
				approval.bindExtension();
				target.studioExtension[field] = field === 'registrationId' ? generateUuid() : 'another.publisher';
				assert.throws(dispatch, CancellationError);
				assert.equal(host.dispatched, 0);
			}
		});

		test('a skipped, denied or automatic decision cannot expose the parameters to an extension', () => {
			for (const type of [ToolConfirmKind.Skipped, ToolConfirmKind.Denied, ToolConfirmKind.ConfirmationNotNeeded] as const) {
				const target = registration();
				const { host, confirm, approval, dispatch } = stage('confirm', extension, target.impl);
				assert.throws(() => confirm({ type }), CancellationError);
				assert.throws(() => approval.bindExtension(), CancellationError);
				assert.throws(dispatch, CancellationError);
				assert.deepStrictEqual(target.prepared, []);
				assert.equal(host.dispatched, 0);
			}
		});

		test('permission changes invalidate extension approvals before binding and again at dispatch', async () => {
			const pending = stage('confirm', extension, registration().impl);
			pending.confirm();
			await pending.host.config.setUserConfiguration(toolPermissionsSetting, { [key]: 'deny' });
			pending.host.config.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: name => name === toolPermissionsSetting }));
			await pending.host.config.setUserConfiguration(toolPermissionsSetting, { [key]: 'confirm' });
			assert.throws(() => pending.approval.bindExtension(), CancellationError);
			assert.equal(pending.host.dispatched, 0);
			for (const rules of [{ [key]: 'deny' }, { [key]: 'allow' }, {}]) {
				const { host, confirm, approval, dispatch } = stage('confirm', extension, registration().impl);
				confirm();
				approval.bindExtension();
				await host.config.setUserConfiguration(toolPermissionsSetting, rules);
				assert.throws(dispatch, CancellationError);
				assert.equal(host.dispatched, 0);
			}
		});
	});

	test('the MCP transport consumes one approval, never retries Studio calls and keeps native retry behavior', async () => {
		const handler = upcastPartial<McpServerRequestHandler>({
			capabilities: {},
			callTool: async params => {
				assert.equal(Object.hasOwn(params._meta ?? {}, 'studioDispatch'), false);
				requests++;
				throw new Error('lost response');
			},
		});
		const connection = upcastPartial<IMcpServerConnection>({ handler: constObservable(handler), dispose: () => {} });
		const server = upcastPartial<McpServer>({
			start: async () => ({ state: McpConnectionState.Kind.Running }),
			connection: disposables.add(disposableObservableValue<IMcpServerConnection | undefined>('test', connection)),
			connectionState: constObservable({ state: McpConnectionState.Kind.Error, message: 'disconnected', shouldRetry: true }),
			runningToolCalls: new Set(),
		});
		const native = new McpTool(server, '', {
			name: 'test', serverToolName: 'test', _icons: [], visibility: McpToolVisibility.Model, inputSchema: { type: 'object' }
		}, upcastPartial<IMcpElicitationService>({}));
		let requests = 0;
		const { host, confirm, dispatch } = stage();
		confirm();
		const context = { chatSessionResource: host.session.sessionResource, studioDispatch: dispatch };
		await assert.rejects(native.call(host.dto.parameters, context), /lost response/);
		assert.equal(requests, 1);
		await assert.rejects(native.call(host.dto.parameters, context), CancellationError);
		assert.equal(requests, 1);
		assert.equal(server.runningToolCalls.size, 0);
		await assert.rejects(native.call({}), /lost response/);
		assert.equal(requests, 3);
	});
});
