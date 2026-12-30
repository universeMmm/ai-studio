/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { ExecutionSnapshot } from '../../../src/vs/platform/ai/common/agentExecution.js';
import { AgentRunJournal } from '../../../src/vs/platform/ai/common/agentRunResult.js';
import { type ExecutionAnnouncement, StudioExecutionAnnouncements } from '../../../src/vs/workbench/contrib/aiChat/browser/studioExecutionAnnouncement.js';
import { createAgentDeps, createTestAgent } from './helpers/testMocks.js';

suite('Studio task announcements', () => {
	const session = { sessionResource: URI.parse('test:///PRIVATE_SESSION') };
	const sessionId = session.sessionResource.toString();
	const requestId = 'PRIVATE_REQUEST';
	const running: ExecutionSnapshot = { id: 'PRIVATE_ID', sessionId, requestId, state: 'running', readOnly: false };
	const owner = { runId: 'PRIVATE_RUN', chatSessionId: sessionId, requestId };
	const response = { session, requestId };

	test('real agent events and repeated renders never announce reasoning, tokens or the final answer', async () => {
		const store = new DisposableStore();
		try {
			const agentDeps = createAgentDeps();
			const agent = store.add(createTestAgent(agentDeps));
			const announcements = new StudioExecutionAnnouncements();
			const received: ExecutionAnnouncement[] = [];
			const render = () => {
				const item = agent.execution
					? announcements.progress(response, agent.execution, agent.status)
					: announcements.finish(response, agent.lastResult);
				if (item) { received.push(item); }
			};
			store.add(agent.onDidChangeExecution(render));
			store.add(agent.onDidChangeStatus(render));
			agentDeps.aiModelService.streamChat = (_messages, _tools, _options, callbacks) => {
				callbacks.onReasoning?.('PRIVATE_REASONING');
				for (const token of ['PRIVATE_ANSWER', '1', '2', '3']) {
					callbacks.onToken(token);
					render();
				}
				callbacks.onDone('end_turn');
				return new AbortController();
			};
			await agent.run('PRIVATE_INSTRUCTION', { sessionId, requestId });
			render();
			assert.deepEqual(received, [{ state: 'running', text: '任务执行中' }, { state: 'success', text: '任务已完成' }]);
			assert.doesNotMatch(JSON.stringify(received), /PRIVATE/);
		} finally { store.dispose(); }
	});

	test('approval, pause and resume are distinct and cancelling waits for a settled outcome', () => {
		const announcements = new StudioExecutionAnnouncements();
		const journal = new AgentRunJournal(owner);
		const waiting = () => announcements.progress(response, running, 'waiting_for_approval');
		assert.equal(waiting()?.text, '任务等待审批');
		assert.equal(waiting(), undefined);
		assert.equal(announcements.progress(response, { ...running, state: 'pausing' }, 'waiting_for_approval')?.state, 'pausing');
		assert.equal(announcements.progress(response, { ...running, state: 'paused' }, 'running')?.text, '任务已暂停');
		assert.equal(announcements.progress(response, { ...running, readOnly: true }, 'running')?.text, '任务以只读模式继续');
		assert.equal(waiting()?.state, 'waiting_for_approval');
		assert.equal(announcements.progress(response, { ...running, state: 'stopping' }, 'waiting_for_approval')?.state, 'stopping');
		journal.cancelRequested();
		assert.equal(announcements.progress(response, running, 'stopped'), undefined);
		assert.equal(announcements.finish(response, journal.result()), undefined);
		journal.finish('cancelled');
		assert.deepEqual(announcements.finish(response, journal.result()), { state: 'cancelled', text: '任务已取消' });
		assert.equal(announcements.finish(response, journal.result(), 'cancelled'), undefined);
		assert.equal(waiting(), undefined);
	});

	test('another session, another request and restored records cannot claim a live outcome', () => {
		const announcements = new StudioExecutionAnnouncements();
		const journal = new AgentRunJournal(owner);
		journal.finish('failed');
		assert.equal(announcements.finish(response, journal.result()), undefined);
		assert.equal(announcements.progress(response, { ...running, sessionId: 'other' }, 'running'), undefined);
		assert.equal(announcements.progress(response, { ...running, requestId: 'other' }, 'running'), undefined);
		assert.equal(announcements.progress(response, running, 'running')?.state, 'running');
		assert.equal(announcements.finish(response, { ...journal.result(), chatSessionId: 'other' }), undefined);
		assert.equal(announcements.finish(response, { ...journal.result(), requestId: 'other' }), undefined);
		assert.equal(announcements.finish(response, journal.result())?.text, '任务执行失败');
		assert.equal(announcements.finish(response, journal.result()), undefined);
	});

	test('a partial result is never success and an early failure is not a prior result', () => {
		const announcements = new StudioExecutionAnnouncements();
		const journal = new AgentRunJournal(owner);
		journal.step({ type: 'tool_result', outcome: 'denied', toolCallId: 'PRIVATE_TOOL', content: 'PRIVATE_PATH', stepNumber: 1, timestamp: 1 });
		journal.finish('success', 'PRIVATE_ANSWER');
		announcements.progress(response, running, 'running');
		assert.deepEqual(announcements.finish(response, journal.result()), { state: 'partial', text: '任务部分完成' });
		const next = { session, requestId: 'next' };
		assert.equal(announcements.finish(next, journal.result(), 'failed')?.state, 'failed');
		assert.equal(announcements.finish(next, journal.result(), 'failed'), undefined);
		assert.equal(announcements.finish({ session, requestId: 'preflight' }, undefined, 'cancelled')?.state, 'cancelled');
	});
});
