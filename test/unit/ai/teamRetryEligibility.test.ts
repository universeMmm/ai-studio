/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { stub } from 'sinon';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { IStudioAgentMiddlewareService } from '../../../src/vs/platform/ai/common/agentMiddleware.js';
import type { AIStreamCallbacks, SubAgentConfig } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import type { SubAgentExecutionContext } from '../../../src/vs/platform/ai/common/subAgentManager.js';
import { createAgentDeps, MockFileService } from './helpers/testMocks.js';

const owner = { sessionId: 's', requestId: 'r' };
const task: SubAgentConfig = { delegationId: 'id', name: 'worker', description: 'check', subagent_type: 'general-purpose', mode: 'default', run_in_background: false };
const fail = (cb: AIStreamCallbacks) => cb.onError(new Error('offline'));

function fixture(files: MockFileService, middleware?: IStudioAgentMiddlewareService) {
	const deps = createAgentDeps({ fileService: files });
	const manager = new SubAgentManager(deps.aiModelService, deps.logService, files, deps.workspaceContextService,
		deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, middleware ?? deps.middlewareService);
	const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
	const control = new AgentExecution(owner.sessionId, owner.requestId, () => { });
	control.restrictProject(root);
	const grant = new AbortController();
	let current = true;
	const catalog = teamCatalog([{ vendor: 'ai-studio', name: 'one', settings: { one: { apiType: 'openai', endpoint: 'https://member.invalid/v1', modelId: 'worker' } } }]);
	const [teamMember] = catalog.bind([{ role: '后端', model: catalog.models[0].id }], grant.signal, () => current);
	const run = async (request: (cb: AIStreamCallbacks, turn: number) => void, context: SubAgentExecutionContext = {}, config = task) => {
		let count = 0;
		deps.aiModelService.streamChat = (_messages, _tools, _options, cb) => {
			request(cb, ++count);
			return new AbortController();
		};
		const [result] = await manager.execute([config], { ...owner, control, teamMember, approve: async () => false, ...context });
		return result;
	};
	const afterTool = (name: string, input: Record<string, unknown>) => run((cb, turn) => {
		if (turn === 1) { cb.onToolUse(name, input, 'tool'); cb.onDone('tool_use'); }
		else { fail(cb); }
	});
	return { manager, control, grant, root, teamMember, run, afterTool, revoke: () => current = false };
}

suite('Model team retry eligibility', () => {
	let files: MockFileService;
	setup(() => { files = new MockFileService(); });
	teardown(() => files.dispose());

	test('only failed live foreground team requests qualify, even without submission evidence', async () => {
		const { run, teamMember } = fixture(files);
		assert.equal((await run(fail)).teamRetryable, true);
		assert.equal((await run(() => { throw new Error('missing credential'); })).teamRetryable, true);
		assert.equal((await run(cb => cb.onDone('error'))).teamRetryable, true);
		assert.equal((await run(cb => { cb.onToken('  '); cb.onDone('end_turn'); })).teamRetryable, true);
		assert.equal((await run(cb => { cb.onToken('done'); cb.onDone('end_turn'); })).teamRetryable, undefined);
		assert.equal((await run(fail, { teamMember: undefined })).teamRetryable, undefined);
		assert.equal((await run(fail, { teamMember: { ...teamMember } })).teamRetryable, undefined);
		assert.equal((await run(fail, {}, { ...task, run_in_background: true })).teamRetryable, undefined);
		assert.equal((await run(fail, {}, { ...task, isolation: 'worktree' })).teamRetryable, undefined);
	});

	test('successful local reads preserve eligibility while a committed edit and denied read close it', async () => {
		const { root, control, afterTool } = fixture(files);
		await files.createFolder(root);
		files.setFile(URI.joinPath(root, 'a.ts').fsPath, 'a');
		const read = await afterTool('read_file', { path: 'a.ts' });
		assert.equal(read.toolCalls, 1);
		assert.equal(read.teamRetryable, true, read.error);
		const write = await afterTool('write_file', { path: 'b.ts', content: 'b' });
		assert.equal(write.error, 'offline');
		assert.equal((await files.readFile(URI.joinPath(root, 'b.ts'))).value.toString(), 'b');
		assert.equal(write.teamRetryable, undefined);
		control.restrictTools(['read_file']);
		const denied = await afterTool('read_file', { path: 'a.ts' });
		assert.equal(denied.error, 'offline');
		assert.equal(denied.teamRetryable, undefined);
	});

	test('even successful commands, network calls and external reads preclude replay', async () => {
		const { afterTool } = fixture(files);
		const execute = stub(ToolExecutor.prototype, 'executeCall').callsFake(async name =>
			({ outcome: 'success', text: 'ok', externalRead: name === 'read_file' ? true : undefined }));
		try {
			for (const result of [
				await afterTool('run_command', { command: 'echo test' }),
				await afterTool('web_search', { query: 'example' }),
				await afterTool('read_file', { path: '/other/a.ts' }),
			]) {
				assert.equal(result.error, 'offline');
				assert.equal(result.teamRetryable, undefined);
			}
			assert.deepEqual(execute.getCalls().map(call => call.args[0]), ['run_command', 'web_search', 'read_file']);
		} finally { execute.restore(); }
	});

	test('receiving a directed message is safe, sending one is not', async () => {
		const { manager, run, afterTool } = fixture(files);
		const incoming: string[] = [];
		const read = await run(cb => {
			manager.sendMessage('peer', 'worker', 'info', 'contract', owner);
			fail(cb);
		}, { onDelegateMessage: (_id, text) => incoming.push(text) });
		assert.equal(incoming.length, 1);
		assert.equal(read.teamRetryable, true);
		const sent = stub(manager, 'sendMessage').returns({ delivered: 1, duplicate: false });
		const write = await afterTool('SendMessage', { to: 'peer', message: 'contract' });
		assert.equal(sent.callCount, 1);
		assert.equal(write.error, 'offline');
		assert.equal(write.teamRetryable, undefined);
	});

	test('cancellation, invalidation, changed instructions and permission restrictions block replay', async () => {
		const { run, revoke, grant } = fixture(files);
		assert.equal((await run(cb => cb.onDone('aborted'))).teamRetryable, undefined);
		assert.equal((await run(cb => cb.onError(new DOMException('stop', 'AbortError')))).teamRetryable, undefined);
		assert.equal((await run(cb => { revoke(); fail(cb); })).teamRetryable, undefined);
		grant.abort();
		assert.equal((await run(fail)).teamRetryable, undefined);
		for (const supplement of [{ text: 'new scope' }, { readOnly: true }]) {
			const f = fixture(files);
			const { control } = f;
			const id = control.snapshot.id;
			control.pause(id);
			const paused = control.checkpoint(new AbortController().signal);
			assert.equal(control.resume(id, supplement), true);
			await paused;
			assert.equal((await f.run(fail)).teamRetryable, undefined);
		}
	});

	test('middleware errors before and after the request are ineligible', async () => {
		for (const before of [true, false]) {
			const { run } = fixture(files, upcastPartial<IStudioAgentMiddlewareService>({ active: true, begin: async () => {
				if (before) { throw new Error('before'); }
				return { changedBy: [], finish: async () => { throw new Error('after'); } };
			} }));
			const result = await run(fail);
			assert.equal(result.error, before ? 'before' : 'after');
			assert.equal(result.teamRetryable, undefined);
		}
	});

	test('tool round and output limits do not offer a retry', async () => {
		const { root, run } = fixture(files);
		await files.createFolder(root);
		files.setFile(URI.joinPath(root, 'a.ts').fsPath, 'a');
		const result = await run((cb, turn) => {
			cb.onToolUse('read_file', { path: 'a.ts' }, String(turn));
			cb.onDone('tool_use');
		});
		assert.equal(result.toolCalls, 10);
		assert.match(result.error ?? '', /turn limit/);
		assert.equal(result.teamRetryable, undefined);
		assert.equal((await run(cb => cb.onDone('max_tokens'))).teamRetryable, undefined);
	});
});
