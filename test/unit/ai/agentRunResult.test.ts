/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { AgentRunJournal, readAgentRun, replayAgentRun, type AgentRunArchive } from '../../../src/vs/platform/ai/common/agentRunResult.js';
import type { AgentSession, AgentStep, ConversationTurn, DiffHunk } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { auditKey } from '../../../src/vs/platform/ai/common/toolAudit.js';

const owner = { runId: 'run', chatSessionId: 'chat', requestId: 'request' };
const answer = 'Final reply.\n';
const instruction = 'PRIVATE_INSTRUCTION';
const plan = 'Review both changes';
const path = '/project/PRIVATE_PATH/parser.ts';
const totals = { inputTokens: 90, outputTokens: 12 };
const turn: ConversationTurn = { requestId: owner.requestId, timestamp: 22, userMessage: instruction, assistantMessage: answer, reasoningContent: 'PRIVATE_REASONING' };
const previous: ConversationTurn = { ...turn, requestId: 'previous', timestamp: 3, assistantMessage: 'PRIVATE_PREVIOUS' };
const steps: AgentStep[] = [
	{ stepNumber: 1, type: 'thought', content: instruction, timestamp: 11 },
	{ stepNumber: 2, type: 'plan', content: plan, timestamp: 12 },
	{ stepNumber: 3, type: 'tool_use', toolName: 'write_file', toolCallId: 'one', content: 'write_file', toolInput: { path, content: 'PRIVATE_ARGUMENT' }, timestamp: 13 },
	{ stepNumber: 4, type: 'tool_result', toolName: 'write_file', toolCallId: 'one', outcome: 'success', content: 'PRIVATE_OUTPUT', timestamp: 14 },
	{ stepNumber: 5, type: 'tool_use', toolName: 'run_command', toolCallId: 'two', content: 'run_command', toolInput: { command: 'PRIVATE_COMMAND' }, timestamp: 15 },
	{ stepNumber: 6, type: 'tool_result', toolName: 'run_command', toolCallId: 'two', outcome: 'success', content: 'PRIVATE_TEST_RESULT', timestamp: 16 },
	{ stepNumber: 7, type: 'thought', content: answer, timestamp: 17 },
];
function hunk(id = 'edit', filePath = path): DiffHunk {
	return {
		id, filePath, kind: 'edit', origin: 'tool', status: 'applied',
		originalStartLine: 1, originalEndLine: 2, modifiedStartLine: 1, modifiedEndLine: 2,
		originalText: 'PRIVATE_BEFORE', modifiedText: 'PRIVATE_AFTER',
	};
}

function session(runArchive?: AgentRunArchive): AgentSession {
	return {
		sessionId: owner.runId, chatSessionId: owner.chatSessionId, runArchive,
		startedAt: 10, endedAt: 30, instruction, steps: [...steps], turns: [previous, turn],
		taskSnapshot: null, usage: totals, status: 'stopped', meta: { modelId: 'test', maxSteps: 20, maxTokens: 600 },
	};
}

function afterWrite() {
	const journal = new AgentRunJournal(owner);
	journal.attempt(1, 'sent');
	journal.attempt(1, 'received');
	journal.usage({ inputTokens: 50, outputTokens: 7 });
	for (const step of steps.slice(0, 3)) { journal.step(step); }
	journal.change(hunk(), 'one');
	journal.step(steps[3]);
	journal.attempt(2, 'sent');
	journal.attempt(2, 'received');
	journal.usage(totals);
	journal.step(steps[4]);
	return journal;
}

suite('Versioned agent run results', () => {
	test('two overlapping reads can share an ID, finish in reverse order and replay without leaking any tool data', () => {
		const journal = new AgentRunJournal(owner);
		const start: AgentStep = { ...steps[2], toolName: 'read_file' };
		const end: AgentStep = { ...steps[3], toolName: 'read_file' };
		journal.step(start);
		journal.step({ ...start, stepNumber: 4 });
		assert.ok(!journal.toolProgress(3, 'wrong', { phase: 'reading' }));
		assert.ok(!journal.toolProgress(4, 'one', { phase: 'lines', count: 20 }));
		assert.ok(journal.toolProgress(3, 'one', { phase: 'reading' }));
		assert.ok(journal.toolProgress(4, 'one', { phase: 'reading' }));
		assert.ok(!journal.toolProgress(3, 'one', { phase: 'reading' }));
		assert.ok(!journal.toolProgress(3, 'one', { phase: 'lines', count: -1 }));
		assert.ok(journal.toolProgress(4, 'one', { phase: 'lines', count: 8 }));
		journal.step({ ...end, stepNumber: 5, toolUseStep: 4 });
		assert.ok(!journal.toolProgress(4, 'one', { phase: 'lines', count: 9 }));
		assert.ok(journal.toolProgress(3, 'one', { phase: 'lines', count: 3 }));
		journal.step({ ...end, stepNumber: 6, toolUseStep: 3 });
		journal.finish('failed');
		const archive = journal.archive();
		const events = archive.events.map(event => ({ ...event, path, text: instruction }));
		const replay = replayAgentRun({ ...archive, events: [...events].reverse().concat(events) });
		assert.deepEqual(replay, journal.result());
		assert.deepEqual(replay.steps.map(item => item.toolUseStep), [undefined, undefined, 4, 3]);
		assert.deepEqual(replay.timeline.filter(e => e.type === 'toolProgress').map(e => [e.stepNumber, e.phase, e.phase === 'lines' ? e.count : null]),
			[[3, 'reading', null], [4, 'reading', null], [4, 'lines', 8], [3, 'lines', 3]]);
		assert.doesNotMatch(JSON.stringify([replay, archive]), /PRIVATE_/);
	});

	test('late, duplicate and out-of-order milestones never reopen a finished tool or a cancelled run', () => {
		const journal = new AgentRunJournal(owner);
		journal.step(steps[2]);
		assert.ok(!journal.toolProgress(3, 'one', { phase: 'committed' }));
		assert.ok(journal.toolProgress(3, 'one', { phase: 'running' }));
		journal.step(steps[3]); // Legacy, no toolUseStep.
		assert.ok(!journal.toolProgress(3, 'one', { phase: 'committed' }));
		journal.step(steps[4]);
		journal.cancelRequested();
		assert.ok(!journal.toolProgress(5, 'two', { phase: 'running' }));
		const { events } = journal.archive();
		const replay = replayAgentRun({ version: 1, ...owner, events: [...events,
			{ seq: events.length + 1, type: 'toolProgress', phase: 'running', stepNumber: 5, toolCallId: 'two' },
			{ seq: events.length + 2, type: 'finished', status: 'cancelled' },
		] });
		assert.deepEqual(replay.timeline.filter(e => e.type === 'toolProgress'), journal.toolProgressEvents);
		assert.equal(replay.status, 'cancelled');
	});

	test('two successful tools retain their own IDs, a single reference to the final turn, plan and cumulative usage', () => {
		const journal = afterWrite();
		journal.step(steps[5]);
		journal.step(steps[6]);
		journal.finish('success', answer, 1);
		const result = journal.result();
		assert.equal(journal.ended, true);
		assert.equal(result.status, 'success');
		assert.equal(result.ended, true);
		assert.equal(result.cancellationRequested, false);
		assert.equal(result.finalMessage, answer);
		assert.equal(result.plan, plan);
		assert.deepEqual(result.usage, totals);
		assert.deepEqual(result.errors, []);
		assert.deepEqual(result.steps.filter(step => step.type === 'tool_result').map(step => step.toolCallId), ['one', 'two']);
		assert.deepEqual(result.changedFiles, [{ fileKey: auditKey(path), changes: [{ id: 'edit', kind: 'edit', origin: 'tool', editorOnly: false, toolCallId: 'one' }] }]);
		assert.deepEqual(result.attempts, [{ index: 1, phase: 'sent' }, { index: 1, phase: 'received' }, { index: 2, phase: 'sent' }, { index: 2, phase: 'received' }]);
		const archive = journal.archive();
		assert.deepEqual(archive.events.map(e => e.seq), archive.events.map((_, index) => index + 1));
		assert.doesNotMatch(JSON.stringify(archive), /PRIVATE_|Review both changes|Final reply|toolInput|reasoningContent/);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|toolInput|reasoningContent/);
		assert.deepEqual(readAgentRun(JSON.parse(JSON.stringify(session(archive)))), result);
	});

	test('cancellation is only a request until the executor finishes, including a write that settles after the request', () => {
		const journal = afterWrite();
		journal.cancelRequested();
		journal.cancelRequested();
		assert.equal(journal.ended, false);
		const pending = journal.archive();
		assert.equal(pending.events.filter(e => e.type === 'cancelRequested').length, 1);
		const waiting = readAgentRun(session(pending));
		assert.equal(waiting.ended, false);
		assert.equal(waiting.cancellationRequested, true);
		assert.equal(waiting.status, 'unknown');
		assert.equal(waiting.finalMessage, null);
		journal.change({ ...hunk('capture'), origin: 'command', editorModel: 'PRIVATE_MODEL' }, 'two');
		journal.step({ ...steps[5], outcome: 'cancelled' });
		journal.finish('cancelled');
		journal.finish('success', 'late', 0);
		journal.step(steps[6]);
		journal.change(hunk('late'));
		journal.usage({ inputTokens: 1000, outputTokens: 1000 });
		const result = journal.result();
		assert.equal(result.status, 'cancelled');
		assert.equal(result.cancellationRequested, true);
		assert.equal(result.finalMessage, null);
		assert.equal(result.steps.length, 6);
		assert.equal(result.changedFiles.length, 1);
		assert.deepEqual(result.changedFiles[0].changes.map(c => [c.id, c.editorOnly]), [['edit', false], ['capture', true]]);
		assert.deepEqual(result.usage, totals);
		assert.equal(journal.archive().events.filter(e => e.type === 'finished').length, 1);
		assert.equal(replayAgentRun(pending).ended, false);
		assert.deepEqual(readAgentRun(session(journal.archive())), result);
	});

	test('a repeated terminal page cannot append an answer, duplicate a write or reopen a cancelled run', () => {
		const journal = afterWrite();
		journal.change(hunk(), 'one');
		journal.step(steps[4]);
		journal.step({ ...steps[5], outcome: 'cancelled' });
		journal.cancelRequested();
		journal.finish('cancelled', answer, 1);
		const archive = journal.archive();
		const page = archive.events.slice(-8);
		const repeated = { ...archive, events: [...page, ...archive.events, ...page, ...page] };
		const restored = readAgentRun(session(repeated));
		assert.deepEqual(restored, journal.result());
		assert.equal(restored.finalMessage, answer);
		assert.equal(restored.changedFiles[0].changes.length, 1);
		assert.equal(restored.status, 'cancelled');
		assert.deepEqual(restored.errors, [{ type: 'tool_result', toolCallId: 'two', outcome: 'cancelled', stepNumber: 6 }]);
	});

	test('failure after a registered change is partial, with no answer borrowed from history or a thought', () => {
		const journal = afterWrite();
		journal.step({ ...steps[5], code: 'studio.commandNotRun', outcome: 'error' });
		journal.step({ type: 'error', code: 'studio.modelConnection', stepNumber: 7, timestamp: 21, content: 'PRIVATE_FAILURE' });
		journal.finish('failed');
		const restored = readAgentRun(session(journal.archive()));
		assert.equal(restored.status, 'partial');
		assert.equal(restored.finalMessage, null);
		assert.deepEqual(restored.errors.map(e => e.code), ['studio.commandNotRun', 'studio.modelConnection']);
		assert.equal(restored.changedFiles.length, 1);
		assert.doesNotMatch(JSON.stringify(restored), /PRIVATE_/);
	});

	test('successful text after a refused second tool keeps the answer and reports partial completion', () => {
		const journal = afterWrite();
		journal.step({ ...steps[5], outcome: 'denied' });
		journal.finish('success', answer);
		const restored = readAgentRun(session(journal.archive()));
		assert.equal(restored.finalMessage, answer);
		assert.equal(restored.status, 'partial');
		assert.equal(restored.errors[0].outcome, 'denied');
	});

	test('an empty completion does not count as an answer or imply token usage', () => {
		for (const changed of [false, true]) {
			const journal = new AgentRunJournal(owner);
			if (changed) { journal.change(hunk()); }
			journal.step(steps[6]);
			journal.finish('success', '   ', 1);
			const restored = readAgentRun(session(journal.archive()));
			assert.equal(restored.status, changed ? 'partial' : 'failed');
			assert.equal(restored.finalMessage, null);
			assert.equal(restored.usage, null);
		}
	});

	test('same-named files are distinct, retries and multipart tool calls keep their supplied step numbers', () => {
		const journal = new AgentRunJournal(owner);
		journal.attempt(4, 'failed');
		journal.attempt(5, 'sent');
		journal.attempt(5, 'sent');
		journal.attempt(5, 'cancelled');
		journal.step({ ...steps[0], isRetry: true });
		journal.step(steps[2]);
		journal.step({ ...steps[2], stepNumber: 5 });
		journal.change(hunk());
		journal.change({ ...hunk('other', '/other/PRIVATE_PATH/parser.ts'), origin: 'delegate' });
		journal.finish('cancelled');
		const result = journal.result();
		assert.equal(result.cancellationRequested, false);
		assert.equal(result.steps[0].isRetry, true);
		assert.deepEqual(result.steps.map(s => s.stepNumber), [1, 3, 5]);
		assert.deepEqual(result.attempts.map(a => a.phase), ['failed', 'sent', 'cancelled']);
		assert.equal(result.changedFiles.length, 2);
		assert.notEqual(result.changedFiles[0].fileKey, result.changedFiles[1].fileKey);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
	});

	test('deleted, changed or mismatched sources do not cause an old answer or plan to resurface', () => {
		const journal = afterWrite();
		journal.finish('success', answer, 1);
		const archive = journal.archive();
		const missing = replayAgentRun(archive);
		assert.equal(missing.finalMessage, null);
		assert.equal(missing.plan, null);
		assert.equal(missing.ended, true);
		const saved = session(archive);
		const other = replayAgentRun(archive, { ...saved, sessionId: 'another run' });
		assert.equal(other.plan, null);
		assert.equal(other.finalMessage, null);
		saved.steps = saved.steps.map(s => s.type === 'plan' ? { ...s, content: 'other plan' } : s);
		saved.turns[1] = { ...turn, assistantMessage: 'other text' };
		assert.equal(readAgentRun(saved).plan, null);
		assert.equal(readAgentRun(saved).finalMessage, null);
		saved.turns[1] = { ...turn, requestId: 'different' };
		assert.equal(readAgentRun(saved).finalMessage, null);
		saved.turns = [turn];
		assert.equal(readAgentRun(saved).finalMessage, answer);
	});

	test('a native ID must uniquely identify an unindexed answer; standalone archives require an explicit index', () => {
		const byId = new AgentRunJournal(owner);
		byId.finish('success', answer);
		const duplicate = session(byId.archive());
		duplicate.turns.push(turn);
		assert.equal(readAgentRun(duplicate).finalMessage, null);
		const unbound = { ...turn, requestId: undefined };
		for (const index of [undefined, 0]) {
			const journal = new AgentRunJournal({ runId: 'standalone' });
			journal.finish('success', answer, index);
			const restored = replayAgentRun(journal.archive(), { steps: [], turns: [unbound] });
			assert.equal(restored.finalMessage, index === 0 ? answer : null);
		}
	});

	test('an unsupported archive, another run, another chat or a missing page never falls back to a plausible legacy result', () => {
		const journal = afterWrite();
		journal.finish('success', answer, 1);
		const archive = journal.archive();
		for (const runArchive of [
			{ ...archive, version: 2 }, { ...archive, runId: 'different' }, { ...archive, chatSessionId: 'other' },
			{ ...archive, events: [{ type: 'unknown', seq: 1 }, ...archive.events.slice(1)] },
			{ ...archive, events: [{ type: 'usage', totals: { inputTokens: -1, outputTokens: 3 }, seq: 1 }, ...archive.events.slice(1)] },
			{ ...archive, events: archive.events.slice(1) }, { ...archive, events: {} }, null,
		]) {
			const result = readAgentRun({ ...session(), runArchive });
			assert.equal(result.ended, false);
			assert.equal(result.status, 'unknown');
			assert.equal(result.finalMessage, null);
			assert.equal(result.changedFiles.length, 0);
		}
	});

	test('legacy sessions keep only unambiguous existing evidence without inferring cancellation or file changes', () => {
		const legacy = session();
		const restored = readAgentRun(legacy);
		assert.equal(restored.requestId, turn.requestId);
		assert.equal(restored.status, 'unknown');
		assert.equal(restored.finalMessage, answer);
		assert.equal(restored.plan, plan);
		assert.deepEqual(restored.usage, totals);
		assert.deepEqual(restored.changedFiles, []);
		assert.doesNotMatch(JSON.stringify(restored), /PRIVATE_/);
		const missing = { ...legacy, turns: [{ ...previous, timestamp: 10 }] };
		assert.equal(readAgentRun(missing).finalMessage, null);
		assert.equal(readAgentRun({ ...legacy, requestId: 'another' }).finalMessage, null);
		assert.equal(readAgentRun({ ...legacy, turns: [previous], startedAt: 0, endedAt: 0, steps: [] }).finalMessage, null);
		assert.equal(readAgentRun({ ...legacy, status: 'error' }).status, 'failed');
		assert.equal(readAgentRun({ ...legacy, status: 'error' }).finalMessage, null);
		assert.equal(readAgentRun({ ...legacy, status: 'running' }).ended, false);
	});
});

suite('Agent progress replay', () => {
	test('concurrent tool calls close in observed order and the latest plan is linked by its original step number', () => {
		const journal = new AgentRunJournal(owner);
		const revised = { ...steps[1], stepNumber: 15, content: 'Revised plan' };
		const trace: AgentStep[] = [
			steps[1],
			{ ...steps[2], toolName: 'read_file' },
			{ ...steps[4], toolName: 'read_file' },
			{ ...steps[5], toolName: 'read_file', outcome: 'denied' },
			{ ...steps[3], toolName: 'read_file', stepNumber: 7 },
			revised,
		];
		journal.control('running', 0, false);
		for (const step of trace) { journal.step(step); }
		journal.answerDelta(4);
		journal.finish('success', answer, 1);
		const loaded = readAgentRun({ ...session(journal.archive()), steps: trace });
		assert.deepEqual(loaded, journal.result());
		assert.equal(loaded.plan, revised.content);
		assert.equal(loaded.finalMessage, answer);
		assert.deepEqual(loaded.timeline.flatMap(event => event.type === 'step' ? [[event.step.stepNumber, event.step.toolCallId, event.step.outcome]] : []), [
			[2, undefined, undefined], [3, 'one', undefined], [5, 'two', undefined], [6, 'two', 'denied'], [7, 'one', 'success'], [15, undefined, undefined],
		]);
		assert.deepEqual(loaded.timeline.at(-1), { seq: 9, type: 'finished', status: 'partial' });
		assert.doesNotMatch(JSON.stringify(loaded.timeline), /PRIVATE_|Revised plan|Review both changes|Final reply|answerKey|planKey|toolInput/);
	});

	test('pause, approval and read-only supplements affect only the next confirmed main-chat submission', () => {
		const journal = new AgentRunJournal(owner);
		journal.control('running', 0, false);
		journal.control('waiting_for_approval', 0, false);
		journal.control('waiting_for_approval', 0, false);
		journal.control('pausing', 0, false);
		journal.control('paused', 0, false);
		journal.answerDelta(123);
		journal.control('running', 1, true);
		journal.control('paused', 0, false);
		journal.control('running', 1, false);
		journal.attempt(1, 'sent', null);
		journal.attempt(2, 'failed', 1);
		journal.attempt(3, 'sent', 0);
		journal.attempt(4, 'sent', 1);
		journal.attempt(4, 'received', 1);
		journal.attempt(5, 'sent', 1);
		journal.control('pausing', 1, true);
		journal.control('paused', 1, true);
		journal.control('running', 2, true);
		journal.attempt(6, 'sent');
		const { timeline } = replayAgentRun(journal.archive());
		assert.deepEqual(timeline.flatMap(e => e.type === 'control' ? [[e.state, e.revision, e.readOnly]] : []), [
			['running', 0, false], ['waiting_for_approval', 0, false], ['pausing', 0, false], ['paused', 0, false],
			['running', 1, true], ['pausing', 1, true], ['paused', 1, true], ['running', 2, true],
		]);
		assert.deepEqual(timeline.flatMap(e => e.type === 'attempt' && e.revision ? [[e.index, e.phase, e.revision]] : []),
			[[4, 'sent', 1], [6, 'sent', 2]]);
		assert.ok(!timeline.some(e => e.type === 'answerDelta'));
	});

	test('a cancellation request supersedes queued resume and late tokens while the outstanding tool may still settle', () => {
		const journal = new AgentRunJournal(owner);
		journal.control('running', 0, false);
		journal.step(steps[2]);
		journal.control('pausing', 0, false);
		journal.cancelRequested();
		journal.control('running', 1, true);
		journal.control('stopping', 0, false);
		journal.control('paused', 0, false);
		journal.answerDelta(5);
		journal.change(hunk(), 'one');
		journal.step(steps[3]);
		const pending = journal.result();
		assert.equal(pending.cancellationRequested, true);
		assert.equal(pending.ended, false);
		assert.equal(pending.status, 'unknown');
		journal.finish('cancelled');
		journal.control('running', 2, true);
		journal.answerDelta(7);
		const loaded = readAgentRun(session(journal.archive()));
		assert.equal(loaded.status, 'cancelled');
		assert.equal(loaded.changedFiles.length, 1);
		assert.deepEqual(loaded.timeline.map(e => e.type === 'control' ? e.state : e.type),
			['running', 'step', 'pausing', 'cancelRequested', 'stopping', 'change', 'step', 'finished']);
	});

	test('an interrupted stream replays duplicate anchors and out-of-order pages without moving late text to the next run', () => {
		const first = new AgentRunJournal(owner);
		first.control('running', 0, false);
		first.attempt(1, 'sent');
		first.answerDelta(3);
		const partial = first.archive();
		first.answerDelta(4);
		first.usage(totals);
		first.step({ stepNumber: 1, type: 'error', content: 'PRIVATE_DISCONNECT', timestamp: 20 });
		first.finish('failed');
		const next = new AgentRunJournal({ ...owner, runId: 'next' });
		next.control('running', 0, false);
		next.answerDelta(1);
		first.answerDelta(999);
		first.finish('success', 'late answer');
		const saved = first.archive();
		const overlap = [...partial.events, ...saved.events.slice(2).reverse(), ...saved.events];
		const replayed = readAgentRun(session({ ...saved, events: overlap }));
		assert.deepEqual(replayed, first.result());
		assert.equal(replayed.finalMessage, null);
		assert.deepEqual(replayed.timeline.map(e => e.seq), [1, 2, 3, 4, 5, 6]);
		assert.deepEqual(replayed.timeline[2], { seq: 3, type: 'answerDelta', count: 7 });
		assert.deepEqual(replayAgentRun(partial).timeline.at(-1), { seq: 3, type: 'answerDelta', count: 3 });
		assert.deepEqual(next.result().timeline.at(-1), { seq: 2, type: 'answerDelta', count: 1 });
		assert.doesNotMatch(JSON.stringify(replayed), /PRIVATE_|late answer/);
	});

	test('very long contiguous streams use one bounded counter per segment across repeated snapshots', () => {
		const journal = new AgentRunJournal(owner);
		journal.control('running', 0, false);
		for (let i = 0; i < 100_000; i++) {
			journal.answerDelta(2);
			if (i % 100 === 0) {
				journal.control('running', 0, false);
				assert.equal(journal.archive().events.length, 2);
			}
		}
		for (const count of [NaN, Infinity, -3, 0.5, 0, Number.MAX_SAFE_INTEGER + 1]) { journal.answerDelta(count); }
		journal.attempt(2, 'sent');
		journal.answerDelta(10);
		journal.finish('success', answer, 1);
		const serialized = JSON.stringify(journal.archive());
		assert.ok(serialized.length < 1024);
		const result = readAgentRun(session(JSON.parse(serialized)));
		assert.deepEqual(result.timeline.flatMap(e => e.type === 'answerDelta' ? [e.count] : []), [200_000, 10]);
		assert.equal(result.finalMessage, answer);
		assert.equal(result.timeline.filter(e => e.type === 'finished').length, 1);
	});

	test('corrupt control or count data leaves a verified prefix, and older archives need no stream events', () => {
		const journal = afterWrite();
		journal.finish('success', answer, 1);
		const archive = journal.archive();
		for (const event of [
			{ type: 'control', state: 'running', revision: 1, readOnly: 'yes' },
			{ type: 'control', state: 'done', revision: 0, readOnly: true },
			{ type: 'answerDelta', count: -3 }, { type: 'answerDelta', count: 'PRIVATE_DELTA' },
		]) {
			const restored = readAgentRun({ ...session(), runArchive: { ...archive, events: [archive.events[0], { seq: 2, ...event }, ...archive.events.slice(2)] } });
			assert.equal(restored.ended, false);
			assert.equal(restored.timeline.length, 1);
			assert.equal(restored.finalMessage, null);
			assert.doesNotMatch(JSON.stringify(restored), /PRIVATE_/);
		}
		const previous = readAgentRun(session(archive));
		assert.equal(previous.status, 'success');
		assert.ok(previous.timeline.every(e => e.type !== 'control' && e.type !== 'answerDelta'));
	});
});
