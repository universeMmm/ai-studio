/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { SubAgentConfig } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { createAgentDeps, MockFileService } from './helpers/testMocks.js';

const owner = { sessionId: 'session-a', requestId: 'turn-a' };

function child(name: string, delegationId: string): SubAgentConfig {
	return { name, delegationId, description: delegationId, subagent_type: 'Explore', mode: 'default', run_in_background: false };
}

function fixture() {
	const files = new MockFileService();
	const deps = createAgentDeps({ fileService: files });
	const manager = new SubAgentManager(deps.aiModelService, deps.logService, files, deps.workspaceContextService,
		deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService);
	const model = deps.aiModelService;
	const inboxes = new Map<string, string[]>();
	model.streamChat = (messages, _tools, _options, callbacks) => {
		const user = messages.filter(item => item.role === 'user').map(item => String(item.content));
		inboxes.set(user[0], user.slice(1));
		callbacks.onToken('done');
		callbacks.onDone('end_turn');
		return new AbortController();
	};
	return { manager, files, model, inboxes, cwd: deps.workspaceContextService.getWorkspace().folders[0].uri.fsPath };
}

suite('Delegated messages', () => {
	test('a blank final answer cannot satisfy a dependency', async () => {
		const { manager, files, model } = fixture();
		model.streamChat = (_messages, _tools, _options, callbacks) => {
			callbacks.onToken('  ');
			callbacks.onDone('end_turn');
			return new AbortController();
		};
		try {
			const [result] = await manager.execute([child('empty', 'id')], owner);
			assert.equal(result.status, 'error');
			assert.match(result.error ?? '', /未返回有效结果/);
		} finally { files.dispose(); }
	});

	test('active IDs, names and broadcasts stay in their parent request and session', async () => {
		const { manager, files, inboxes, cwd } = fixture();
		const started: [string, string, string | undefined][] = [];
		try {
			const first = manager.execute([child('read', 'a'), child('plan', 'b')], {
				...owner, onDelegateStarted: (id, name, dir) => started.push([id, name, dir]),
			});
			const second = manager.execute([child('read', 'c')], { sessionId: 'session-b', requestId: owner.requestId });
			const third = manager.execute([child('read', 'd')], { control: new AgentExecution(owner.sessionId, 'turn-b', () => { }) });
			assert.deepEqual(started, [['a', 'read', cwd], ['b', 'plan', cwd]]);
			assert.equal(manager.sendMessage('parent', 'read', 'unscoped', 'no').delivered, 0);
			assert.equal(manager.sendMessage('parent', 'c', 'wrong session', 'no', owner).delivered, 0);
			assert.equal(manager.sendMessage('parent', 'd', 'wrong request', 'no', owner).delivered, 0);
			assert.equal(manager.sendMessage('parent', 'read', 'name', 'first', owner).delivered, 1);
			assert.equal(manager.sendMessage('parent', 'b', 'id', 'second', owner).delivered, 1);
			assert.equal(manager.sendMessage('parent', '*', 'shared', 'third', owner).delivered, 2);
			assert.equal(manager.sendMessage('read', '*', 'peers', 'fourth', owner).delivered, 1);
			const results = (await Promise.all([first, second, third])).flat();
			assert.deepEqual(results.map(r => r.name), ['read', 'plan', 'read', 'read']);
			assert.ok(results.every(r => r.status === 'completed'));
			assert.deepEqual(inboxes.get('a'), ['[Message from parent] name\nfirst', '[Message from parent] shared\nthird']);
			assert.deepEqual(inboxes.get('b'), ['[Message from parent] id\nsecond', '[Message from parent] shared\nthird', '[Message from read] peers\nfourth']);
			assert.deepEqual(inboxes.get('c'), []);
			assert.deepEqual(inboxes.get('d'), []);
			assert.deepEqual(manager.getRunningAgents(), []);
			assert.ok(manager.sendMessage('parent', 'read', 'after', 'no', owner).reason);
		} finally { files.dispose(); }
	});

	test('an accepted message ID cannot be redirected or replayed into a replacement delegate', async () => {
		const { manager, files, inboxes } = fixture();
		const receipt = { ...owner, messageId: 'same-message' };
		const send = () => manager.sendMessage('parent', 'agent', 'notice', 'hello', receipt);
		try {
			assert.ok(send().reason);
			const first = manager.execute([child('agent', 'one'), child('peer', 'two')], owner);
			assert.deepEqual(send(), { delivered: 1, duplicate: false });
			assert.deepEqual(send(), { delivered: 0, duplicate: true });
			assert.ok(manager.sendMessage('parent', 'agent', 'notice', 'replacement', receipt).reason);
			assert.ok(manager.sendMessage('parent', 'peer', 'notice', 'hello', receipt).reason);
			await first;
			const next = manager.execute([child('agent', 'retry')], owner);
			assert.deepEqual(send(), { delivered: 0, duplicate: true });
			const unrelated = manager.execute([child('agent', 'another')], { ...owner, requestId: 'other' });
			assert.equal(manager.sendMessage('parent', 'agent', 'notice', 'hello', { ...receipt, requestId: 'other' }).delivered, 1);
			await Promise.all([next, unrelated]);
			assert.deepEqual(inboxes.get('one'), ['[Message from parent] notice\nhello']);
			assert.deepEqual(inboxes.get('two'), []);
			assert.deepEqual(inboxes.get('retry'), []);
			assert.deepEqual(inboxes.get('another'), ['[Message from parent] notice\nhello']);
		} finally { files.dispose(); }
	});

	test('messages arriving during the final answer reach a follow-up request in order', async () => {
		const { manager, files, model } = fixture();
		const seen: string[][] = [];
		model.streamChat = (messages, _tools, _options, callbacks) => {
			seen.push(messages.filter(m => m.role === 'user').map(m => String(m.content)));
			if (seen.length === 1) {
				assert.equal(manager.sendMessage('parent', 'a', 'one', 'late', owner).delivered, 1);
				assert.equal(manager.sendMessage('parent', 'a', 'two', 'later', owner).delivered, 1);
				callbacks.onToken('early');
			} else {
				assert.equal(messages.at(-3)?.role, 'assistant');
				callbacks.onToken('updated');
			}
			callbacks.onDone('end_turn');
			return new AbortController();
		};
		try {
			const [result] = await manager.execute([child('read', 'a')], owner);
			assert.equal(result.status, 'completed', result.error);
			assert.equal(result.text, 'updated');
			assert.deepEqual(seen, [['a'], ['a', '[Message from parent] one\nlate', '[Message from parent] two\nlater']]);
		} finally { files.dispose(); }
	});

	test('a delegate at its turn limit declines additional messages', async () => {
		const { manager, files, model } = fixture();
		let calls = 0;
		model.streamChat = (_messages, _tools, _options, callbacks) => {
			const receipt = manager.sendMessage('parent', 'a', 'another', String(++calls), owner);
			callbacks.onToken(receipt.delivered ? 'wait' : 'done');
			callbacks.onDone('end_turn');
			return new AbortController();
		};
		try {
			const [result] = await manager.execute([child('read', 'a')], owner);
			assert.equal(result.status, 'completed', result.error);
			assert.equal(result.text, 'done');
			assert.equal(calls, 10);
		} finally { files.dispose(); }
	});

	test('shutdown and parent cancellation close only their own inboxes immediately', async () => {
		const { manager, files, inboxes } = fixture();
		const stop = new AbortController();
		try {
			const first = manager.execute([child('read', 'a'), child('plan', 'b')], { ...owner, signal: stop.signal });
			const second = manager.execute([child('read', 'c')], { ...owner, requestId: 'other' });
			assert.equal(manager.sendMessage('parent', 'read', '', { type: 'shutdown_response', approve: true }, owner).delivered, 1);
			assert.ok(manager.sendMessage('parent', 'read', '', 'ignored', owner).reason);
			assert.equal(manager.sendMessage('parent', '*', '', 'one remaining', owner).delivered, 1);
			stop.abort();
			assert.ok(manager.sendMessage('parent', '*', '', 'none remaining', owner).reason);
			assert.deepEqual((await first).map(item => item.status), ['aborted', 'aborted']);
			assert.equal((await second)[0].status, 'completed');
			assert.deepEqual([...inboxes.keys()], ['c']);
			assert.deepEqual(manager.getRunningAgents(), []);
		} finally { files.dispose(); }
	});
});
