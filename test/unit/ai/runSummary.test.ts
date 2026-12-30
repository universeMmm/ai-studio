/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { AgentRunJournal } from '../../../src/vs/platform/ai/common/agentRunResult.js';
import { readRunSummary, summarizeRun } from '../../../src/vs/platform/ai/common/runSummary.js';

suite('Native chat run summary', () => {
	const session = 'SYNTHETIC_SESSION';
	const request = 'SYNTHETIC_REQUEST';
	const make = () => new AgentRunJournal({ runId: 'SYNTHETIC_RUN', chatSessionId: session, requestId: request });

	test('retains only counts and the terminal disposition after the step archive expires', () => {
		const journal = make();
		journal.step({ stepNumber: 1, type: 'tool_use', toolName: 'SYNTHETIC_TOOL', content: 'SYNTHETIC_BODY', timestamp: 1 });
		journal.attempt(1, 'sent');
		journal.attempt(1, 'received');
		journal.usage({ inputTokens: 3, outputTokens: 1 });
		assert.equal(summarizeRun(journal.result(), session, request), undefined);
		journal.finish('success', 'SYNTHETIC_ANSWER');
		const summary = summarizeRun(journal.result(), session, request);
		assert.ok(summary);
		assert.equal(summary.sent, 1);
		assert.equal(summary.received, 1);
		assert.equal(summary.hasAnswer, true);
		assert.ok(!JSON.stringify(summary).includes('SYNTHETIC'));
		assert.deepEqual(readRunSummary(JSON.parse(JSON.stringify(summary)), session, request), summary);
		assert.equal(summarizeRun(journal.result(), session, 'other'), undefined);
		assert.equal(readRunSummary(summary, 'other', request), undefined);
		assert.equal(readRunSummary(summary, session, 'other'), undefined);
	});

	test('discards invalid counts, unrelated versions, injected fields and empty input', () => {
		const journal = make();
		journal.cancelRequested();
		journal.finish('cancelled');
		const summary = summarizeRun(journal.result(), session, request);
		assert.ok(summary);
		assert.equal(summary.hasAnswer, false);
		for (const patch of [{ v: 2 }, { status: 'running' }, { sent: -1 }, { usage: {} }, { files: 0.5 }, { errors: 'unknown' }]) {
			assert.equal(readRunSummary({ ...summary, ...patch }, session, request), undefined);
		}
		assert.deepEqual(readRunSummary({ ...summary, instruction: 'SYNTHETIC' }, session, request), summary);
		assert.equal(readRunSummary(undefined, session, request), undefined);
	});
});
