/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { AgentRunJournal } from '../../../src/vs/platform/ai/common/agentRunResult.js';
import { RunChecks } from '../../../src/vs/platform/ai/common/runChecks.js';
import { auditKey } from '../../../src/vs/platform/ai/common/toolAudit.js';
import { readShareHistory, shareCheckText, summarizeShareHistory } from '../../../src/vs/workbench/contrib/aiChat/browser/studioShareHistory.js';

const binding = auditKey('session-1/request-1');
const flags = { after: false, changed: false, previous: undefined };
const step = { number: 1, tool: 'run_command', outcome: 'success', call: auditKey('SYNTHETIC_CALL') };

function restore(steps: readonly unknown[]) {
	return readShareHistory({ version: 1, binding, steps }, binding);
}

suite('Selective export history', () => {
	test('retains only tool results and unmatched calls, with hashed identifiers and diagnostic counts', () => {
		const journal = new AgentRunJournal({ runId: 'run', chatSessionId: 'chat', requestId: 'request' });
		const checks = new RunChecks('run');
		const invoke = { toolName: 'run_command', toolCallId: 'SYNTHETIC_CALL', content: 'SYNTHETIC_OUTPUT', timestamp: 1 };
		journal.step({ stepNumber: 1, type: 'plan', content: 'SYNTHETIC_PLAN', timestamp: 1 });
		journal.step({ ...invoke, stepNumber: 2, type: 'tool_use', toolInput: { command: 'SYNTHETIC_ARGUMENT' } });
		journal.step({ ...invoke, stepNumber: 3, type: 'tool_result', outcome: 'error' });
		checks.record(3, {
			kind: 'command', test: true, exitCode: 7, cwd: '/SYNTHETIC_WORKSPACE', sandbox: 'required', command: 'SYNTHETIC_COMMAND'
		}, 'SYNTHETIC_STDERR');
		journal.step({ stepNumber: 4, type: 'thought', content: 'SYNTHETIC_THOUGHT', timestamp: 2 });
		const marker = { path: 'SYNTHETIC_PATH', message: 'SYNTHETIC_DIAGNOSTIC', line: 42, column: 8 };
		journal.step({ stepNumber: 5, type: 'tool_result', toolName: 'read_lints', content: 'SYNTHETIC_LINT', timestamp: 2, outcome: 'success' });
		checks.record(5, {
			kind: 'diagnostics', truncated: true, items: [
				{ ...marker, severity: 'error' }, { ...marker, severity: 'error' }, { ...marker, severity: 'warning' }, { ...marker, severity: 'info' }
			]
		}, 'SYNTHETIC_DIAGNOSTICS');
		journal.step({ stepNumber: 6, type: 'tool_use', toolName: 'SYNTHETIC_EXTENSION', toolCallId: 'SYNTHETIC_PENDING', content: '', timestamp: 3 });
		journal.finish('partial', 'SYNTHETIC_ANSWER');
		const run = journal.result();
		const history = summarizeShareHistory(run, binding, checks.rows(run, []));
		assert.deepEqual(history, { version: 1, binding, steps: [
			{ ...step, number: 3, outcome: 'error', check: { ...flags, kind: 'test', exit: 7 } },
			{ number: 5, tool: 'read_lints', call: undefined, outcome: 'success', check: { ...flags, kind: 'diagnostics', errors: 2, warnings: 1, partial: true } },
			{ number: 6, tool: 'external', call: auditKey('SYNTHETIC_PENDING'), outcome: 'unknown', check: undefined },
		] });
		const json = JSON.stringify(history);
		assert.doesNotMatch(json, /SYNTHETIC/);
		assert.deepEqual(readShareHistory(JSON.parse(json), binding), history.steps);
	});

	test('rebuilds each check from its own allowed fields without retaining source objects', () => {
		const allowed = [
			{ ...flags, kind: 'command', exit: -1 },
			{ ...flags, kind: 'command', exit: 0, previous: 1, changed: true, after: true },
			{ ...flags, kind: 'test', exit: 2 },
			{ ...flags, kind: 'notRun' },
			{ ...flags, kind: 'diagnostics', errors: 0, warnings: 2, partial: true },
		];
		const raw = allowed.map((check, index) => ({
			...step, number: index + 1, toolInput: { path: 'SYNTHETIC_PATH' },
			check: {
				...check, ...(check.kind === 'diagnostics' ? { exit: 90 } : { errors: 91, warnings: 92, partial: true }),
				...(check.kind === 'notRun' && { exit: 93 }), output: 'SYNTHETIC_OUTPUT', items: [{ message: 'SYNTHETIC_MESSAGE' }],
			}
		}));
		const restored = restore(raw);
		assert.ok(restored);
		assert.deepEqual(restored.map(item => item.check), allowed);
		assert.doesNotMatch(JSON.stringify(restored), /SYNTHETIC/);
		for (const [i, source] of raw.entries()) {
			assert.notEqual(restored[i].check, source.check);
			source.check.after = !source.check.after;
		}
		assert.deepEqual(restored.map(item => item.check), allowed);
		assert.deepEqual(restored.map(item => shareCheckText(item.check!)), [
			'命令 · 退出码 -1', '命令 · 退出码 0 · 再次检查 · 执行环境有变 · 检查后又有改动',
			'测试命令 · 退出码 2', '检查未运行', '诊断结果 · 0 个错误 · 2 个警告（部分结果）'
		]);
	});

	test('recovers only the matching session and version, with bounded and ordered steps', () => {
		const history = { version: 1, binding, steps: [step] };
		assert.equal(readShareHistory(history, auditKey('other')), undefined);
		for (const raw of [undefined, null, {}, { ...history, version: 2 }, { ...history, steps: {} }]) {
			assert.equal(readShareHistory(raw, binding), undefined);
		}
		assert.deepEqual(restore([]), []);
		const steps = Array.from({ length: 2000 }, (_, index) => ({ ...step, number: index + 1 }));
		assert.equal(restore(steps)?.length, 2000);
		assert.equal(restore([...steps, { ...step, number: 2001 }]), undefined);
		assert.equal(restore([step, step]), undefined);
		assert.equal(restore([{ ...step, number: 3 }, step]), undefined);
		assert.equal(restore([step, null]), undefined);
	});

	test('drops unknown tool names and rejects malformed step identities or outcomes', () => {
		for (const tool of ['SYNTHETIC_EXTENSION', 'constructor', '__proto__', 'toString']) {
			assert.equal(restore([{ ...step, tool }])?.[0].tool, 'external');
		}
		for (const outcome of ['success', 'error', 'denied', 'cancelled', 'unknown']) {
			assert.equal(restore([{ ...step, outcome }])?.[0].outcome, outcome);
		}
		for (const patch of [
			{ number: 0 }, { number: -1 }, { number: 1.5 }, { number: Number.MAX_SAFE_INTEGER + 1 },
			{ tool: 123 }, { outcome: 'completed' }, { call: 'raw-call-id' }, { call: 'z'.repeat(40) }, { call: null },
		]) { assert.equal(restore([{ ...step, ...patch }]), undefined); }
	});

	test('invalid flags, counts, exit codes or forward links invalidate the whole history', () => {
		const valid = { ...flags, kind: 'test', exit: 0 };
		const diagnostics = { ...flags, kind: 'diagnostics', partial: false, errors: 0, warnings: 1 };
		for (const check of [
			null, {}, { ...valid, kind: 'unsupported' }, { ...valid, after: 1 }, { ...valid, changed: 'false' },
			{ ...valid, previous: 0 }, { ...valid, previous: 1.5 }, { ...valid, previous: 2 }, { ...valid, previous: 3 },
			{ ...valid, exit: '0' }, { ...valid, exit: Infinity }, { ...valid, kind: 'command', exit: undefined },
			{ ...diagnostics, errors: -1 }, { ...diagnostics, warnings: 0.5 }, { ...diagnostics, partial: undefined }
		]) {
			assert.equal(restore([{ ...step, check: valid }, { ...step, number: 2, check }]), undefined);
		}
	});
});
