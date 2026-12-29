/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Barrier } from '../../../src/vs/base/common/async.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { CancellationError } from '../../../src/vs/base/common/errors.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import type { IWorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { createStudioExternalTools } from '../../../src/vs/workbench/contrib/aiChat/browser/studioExternalTools.js';
import { IChatToolInvocation, ToolConfirmKind } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';
import { ChatToolInvocation } from '../../../src/vs/workbench/contrib/chat/common/model/chatProgressTypes/chatToolInvocation.js';
import { awaitToolApproval, type ILanguageModelToolsService, type IToolData } from '../../../src/vs/workbench/contrib/chat/common/tools/languageModelToolsService.js';

const tool: IToolData = {
	id: 'server.test', displayName: 'test', modelDescription: 'test',
	source: { type: 'mcp', label: 'test', serverLabel: undefined, instructions: undefined, collectionId: 'collection', definitionId: 'server' },
};

function adapter(invokeTool: ILanguageModelToolsService['invokeTool']) {
	const [external] = createStudioExternalTools(
		upcastPartial<Parameters<typeof createStudioExternalTools>[0]>({ sessionResource: URI.parse('test:/session'), requestId: 'turn' }),
		upcastPartial<ILanguageModelToolsService>({ getTools: () => [tool], invokeTool }), upcastPartial<Parameters<typeof createStudioExternalTools>[2]>({})
	);
	const call = { id: 'call', name: external.definition.name, input: { path: 'file.txt' } };
	return (stop: AbortSignal, pause?: AbortSignal) => external.invoke(call, stop, pause);
}

suite('Studio extension catalog', () => {
	type Host = NonNullable<Parameters<typeof createStudioExternalTools>[3]>;
	const extension: IToolData = {
		...tool, id: 'lookup', source: { type: 'extension', label: 'Fixture', extensionId: { value: 'fixture.owner', _lower: 'fixture.owner' } },
	};
	function catalog() {
		const state = {
			trusted: true, selected: true, id: 'project', rule: 'confirm' as string | undefined,
			folders: [upcastPartial<IWorkspaceFolder>({ uri: URI.file('/project') })], current: extension,
		};
		const create = () => createStudioExternalTools(
			upcastPartial<Parameters<typeof createStudioExternalTools>[0]>({
				sessionResource: URI.parse('test:/session'), requestId: 'turn',
				get userSelectedTools() { return { lookup: state.selected }; },
			}),
			upcastPartial<ILanguageModelToolsService>({ getTools: () => [state.current], invokeTool: async () => assert.fail('unexpected handoff') }),
			upcastPartial<Parameters<typeof createStudioExternalTools>[2]>({}),
			{
				trust: upcastPartial<Host['trust']>({ isWorkspaceTrusted: () => state.trusted, onDidChangeTrust: Event.None }),
				workspace: upcastPartial<Host['workspace']>({
					getWorkspace: () => ({ id: state.id, folders: state.folders }),
					onDidChangeWorkspaceFolders: Event.None, onDidChangeWorkbenchState: Event.None,
				}),
				configuration: upcastPartial<Host['configuration']>({
					onDidChangeConfiguration: Event.None,
					inspect: <T>() => ({
						userLocalValue: state.rule ? { 'extension:lookup': state.rule } : {},
						workspaceValue: { 'extension:lookup': 'allow' },
					} as IConfigurationValue<T>),
				}),
			},
		);
		return { state, create };
	}

	test('a project cannot configure its own extension tools, and local allow still uses host dispatch', () => {
		const { state, create } = catalog();
		for (const rule of [undefined, 'deny', 'unknown', 'confirm', 'allow']) {
			state.rule = rule;
			assert.deepEqual(create().map(tool => tool.identity), rule === 'allow' || rule === 'confirm' ? [{ type: 'extension', id: 'lookup' }] : []);
		}
		assert.equal(create()[0].reportsDispatch, true);
		state.trusted = false;
		assert.deepEqual(create(), []);
		state.trusted = true;
		state.selected = false;
		assert.deepEqual(create(), []);
		state.selected = true;
		state.folders = [];
		assert.deepEqual(create(), []);
	});

	test('trust, workspace, permission, selection and registration changes invalidate a previously offered tool', async () => {
		for (const replacement of [{ trusted: false }, { selected: false }, { id: 'other' }, { folders: [] },
			{ folders: [{ uri: URI.file('/other') }] }, { rule: 'allow' }, { rule: undefined }, { current: { ...extension } }]) {
			const { state, create } = catalog();
			const [first] = create();
			assert.equal(first.isCurrent?.(), true);
			Object.assign(state, replacement);
			assert.equal(first.isCurrent?.(), false);
			assert.equal((await first.invoke({ id: 'call', name: first.definition.name, input: {} }, new AbortController().signal)).outcome, 'denied');
		}
	});
});

suite('MCP approval interruption', () => {
	test('Studio binds the native MCP registry entry, keeps the guard local and rejects a replay', async () => {
		let dispatched = 0;
		const invoke = adapter(async (dto, _count, _token, _signal, studio) => {
			assert.equal(studio?.tool, tool);
			assert.ok(studio.isCurrent());
			assert.equal(Object.hasOwn(dto, 'studio'), false);
			dispatched++;
			return { content: [] };
		});
		const { signal } = new AbortController();
		assert.equal((await invoke(signal)).outcome, 'success');
		assert.equal((await invoke(signal)).outcome, 'denied');
		assert.equal(dispatched, 1);
	});

	test('a re-registered tool cannot use the earlier catalog, and ordinary extensions stay hidden', async () => {
		let current = tool;
		const extension: IToolData = { ...tool, id: 'other', source: upcastPartial<Extract<IToolData['source'], { type: 'extension' }>>({ type: 'extension', label: 'other' }) };
		const tools = createStudioExternalTools(
			upcastPartial<Parameters<typeof createStudioExternalTools>[0]>({ sessionResource: URI.parse('test:/session'), requestId: 'turn' }),
			upcastPartial<ILanguageModelToolsService>({ getTools: () => [current, extension], invokeTool: async () => assert.fail('unexpected dispatch') }),
			upcastPartial<Parameters<typeof createStudioExternalTools>[2]>({})
		);
		assert.equal(tools.length, 1);
		assert.deepEqual(tools[0].identity, { type: 'mcp', id: tool.id });
		current = { ...tool };
		assert.equal((await tools[0].invoke({ id: 'call', name: tools[0].definition.name, input: {} }, new AbortController().signal)).outcome, 'denied');
	});

	test('an already-paused turn never opens a native approval', async () => {
		let calls = 0;
		const invoke = adapter(async () => { calls++; return { content: [] }; });
		const pause = new AbortController();
		pause.abort();
		assert.equal((await invoke(new AbortController().signal, pause.signal)).outcome, 'denied');
		assert.equal(calls, 0);
	});

	for (const approveFirst of [false, true]) {
		test(approveFirst ? 'pause wins in the same turn as approval' : 'pause closes only the pending approval and late clicks cannot dispatch', async () => {
			const confirmationMessages = { title: 'Run?', message: 'Review the operation' };
			const current = new ChatToolInvocation({ confirmationMessages }, tool, 'call', undefined, {});
			const other = new ChatToolInvocation({ confirmationMessages }, tool, 'other', undefined, {});
			const pause = new AbortController();
			let executions = 0;
			const invoke = adapter(async (_dto, _count, token, approvalSignal) => {
				assert.equal(approvalSignal, pause.signal);
				const reason = await awaitToolApproval(current, token, 'execute', approvalSignal);
				if (reason.type === ToolConfirmKind.Denied) { throw new CancellationError(); }
				executions++;
				return { content: [] };
			});
			const pending = invoke(new AbortController().signal, pause.signal);
			if (approveFirst) { assert.ok(IChatToolInvocation.confirmWith(current, { type: ToolConfirmKind.UserAction })); }
			pause.abort();
			assert.equal(IChatToolInvocation.confirmWith(current, { type: ToolConfirmKind.UserAction }), false);
			assert.equal(other.state.get().type, IChatToolInvocation.StateKind.WaitingForConfirmation);
			const result = await pending;
			assert.equal(result.outcome, 'denied');
			assert.match(result.text, /暂停/);
			assert.equal(executions, 0);
		});
	}

	test('pause during execution waits for one backend result without cancelling or retrying it', async () => {
		const release = new Barrier();
		let executions = 0;
		let finished = false;
		const invoke = adapter(async (dto, _count, token) => {
			executions++;
			assert.equal(Object.hasOwn(dto, 'approvalSignal'), false);
			await release.wait();
			assert.equal(token.isCancellationRequested, false);
			return { content: [{ kind: 'text', value: 'write committed' }] };
		});
		const pause = new AbortController();
		const pending = invoke(new AbortController().signal, pause.signal).finally(() => { finished = true; });
		assert.equal(executions, 1);
		pause.abort();
		await Promise.resolve();
		assert.equal(finished, false);
		release.open();
		const result = await pending;
		assert.equal(result.outcome, 'success');
		assert.equal(result.text, 'write committed');
		assert.equal(executions, 1);
	});

	for (const early of [false, true]) {
		test('pause ' + (early ? 'before' : 'during') + ' result review skips sharing an already-executed call', async () => {
			const current = new ChatToolInvocation({ confirmationMessages: { confirmResults: true } }, tool, 'call', undefined, {});
			const pause = new AbortController();
			if (early) { pause.abort(); }
			await current.didExecuteTool({ content: [{ kind: 'text', value: 'private result' }] });
			assert.equal(current.state.get().type, IChatToolInvocation.StateKind.WaitingForPostApproval);
			const pending = awaitToolApproval(current, CancellationToken.None, 'share', pause.signal);
			pause.abort();
			assert.equal((await pending).type, ToolConfirmKind.Skipped);
			assert.equal(IChatToolInvocation.confirmWith(current, { type: ToolConfirmKind.UserAction }), false);
			assert.doesNotMatch(JSON.stringify(current.toJSON()), /private result/);
		});
	}

	test('ordinary stop still cancels the backend without an approval signal', async () => {
		const stop = new AbortController();
		let cancelled = false;
		const invoke = adapter(async (_dto, _count, token, signal) => {
			assert.equal(signal, undefined);
			stop.abort();
			cancelled = token.isCancellationRequested;
			throw new CancellationError();
		});
		assert.equal((await invoke(stop.signal)).outcome, 'cancelled');
		assert.ok(cancelled);
	});
});
