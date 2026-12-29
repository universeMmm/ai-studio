/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { AgentRunJournal } from '../../../src/vs/platform/ai/common/agentRunResult.js';
import type { DiffGroup, DiffHunk } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { RunChecks } from '../../../src/vs/platform/ai/common/runChecks.js';
import { auditKey, ToolAudit, type AuditEvent } from '../../../src/vs/platform/ai/common/toolAudit.js';
import type { ToolCheck } from '../../../src/vs/platform/ai/common/toolCheck.js';

const owner = { runId: 'run', chatSessionId: 'chat', requestId: 'request' };
const file = '/project/private.ts';
const command = { kind: 'command', cwd: '/project', sandbox: 'required', command: 'node --test', exitCode: 1, test: true } as const;
const marker = { path: file, line: 2, column: 8, severity: 'error', message: 'private marker' } as const;
const diagnostics = { kind: 'diagnostics', path: file, items: [marker, marker], truncated: false } as const;

function spec(failures: readonly string[], names = ['pageSize', 'maxPages']): string {
	const lines = names.map(name => (failures.includes(name) ? '✖ ' : '✔ ') + name + ' (1ms)');
	lines.push('ℹ tests ' + names.length, 'ℹ suites 0', 'ℹ pass ' + (names.length - failures.length),
		'ℹ fail ' + failures.length, 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 20');
	if (failures.length) {
		lines.push('', '✖ failing tests:');
		for (const name of failures) {
			lines.push('', 'test at test/paging.test.js:3:1', '✖ ' + name + ' (1ms)', '  Error: expected positive');
		}
	}
	return lines.join('\n');
}

function fixture() {
	const journal = new AgentRunJournal(owner);
	const checks = new RunChecks(owner.runId);
	const group: DiffGroup = { id: 'group', chatMessageId: owner.requestId, sessionId: owner.chatSessionId, createdAt: 1, hunks: [] };
	let stepNumber = 0;
	return {
		journal, checks, group,
		record(check: Parameters<RunChecks['record']>[1], output = 'private output', mismatch = false) {
			const code = check.kind === 'notRun' ? 'studio.commandNotRun' : undefined;
			journal.step({
				stepNumber: ++stepNumber, type: 'tool_result', content: output, toolCallId: 'reused', timestamp: stepNumber, code,
				toolName: check.kind === 'diagnostics' ? 'read_lints' : 'run_command',
				outcome: mismatch ? 'cancelled' : code || check.kind === 'command' && check.exitCode ? 'error' : 'success'
			});
			checks.record(stepNumber, check, output);
		},
		edit(path = file) {
			const hunk: DiffHunk = {
				id: 'edit-' + group.hunks.length, filePath: path, status: 'applied', originalStartLine: 1, originalEndLine: 1,
				modifiedStartLine: 1, modifiedEndLine: 1, originalText: 'A', modifiedText: 'B'
			};
			group.hunks.push(hunk);
			journal.change(hunk, 'reused');
			return hunk;
		},
		finish() { journal.finish('success'); return checks.rows(journal.result(), [group]); }
	};
}

suite('Latest local run checks', () => {
	test('preserves repeated failures, edits, later rollback and step order despite reused call IDs', () => {
		const f = fixture();
		f.record(command);
		const first = f.edit();
		f.record(command);
		f.edit('/project/another.ts');
		f.record({ ...command, exitCode: 0 });
		first.status = 'rejected';
		const rows = f.finish();
		assert.deepEqual(rows.map(row => [row.step, row.previous, row.laterEdits, row.changes.length]), [
			[1, undefined, true, 0], [2, 1, true, 1], [3, 2, false, 1]
		]);
		assert.equal(rows[1].changes[0].target?.hunk.status, 'rejected');
		assert.equal(rows[2].changes[0].target?.hunk.filePath, '/project/another.ts');
		assert.equal(f.journal.result().status, 'partial');
		assert.doesNotMatch(JSON.stringify(f.journal.archive()), /private|node --test/);
	});
	test('unavailable and cancelled commands never replace the original failure', () => {
		const f = fixture();
		f.record(command);
		f.record({ kind: 'notRun', command: command.command });
		f.record(command, 'cancelled', true);
		f.record({ ...command, exitCode: 0 });
		assert.deepEqual(f.finish().map(row => [row.step, row.check.kind, row.previous]), [[1, 'command', undefined], [2, 'notRun', undefined], [4, 'command', 1]]);
	});
	test('separate folders, sandbox settings, tasks and command strings cannot confirm each other', () => {
		const f = fixture();
		f.record(command);
		f.record({ ...command, cwd: '/other' });
		f.record({ ...command, sandbox: 'off' });
		f.record({ ...command, taskId: 'other' });
		f.record({ ...command, command: 'npm test' });
		const rows = f.finish();
		assert.deepEqual(rows.map(row => row.environmentChanged), [false, true, true, true, false]);
		assert.ok(rows.every(row => !row.previous));
	});
	test('compares unique cases by name across source edits and preserves each intermediate failure', () => {
		const f = fixture();
		f.record(command, spec(['pageSize', 'maxPages']));
		f.edit();
		f.record(command, spec(['maxPages'], ['maxPages', 'pageSize']));
		f.edit();
		f.record({ ...command, exitCode: 0 }, spec([]));
		f.record(command, spec(['pageSize']));
		const [first, second, third, fourth] = f.finish();
		assert.equal(first.caseChanges, undefined);
		assert.deepEqual(second.caseChanges, new Map([['pageSize', true], ['maxPages', true]]));
		assert.deepEqual(second.cases?.map(item => [item.name, item.failed]), [['maxPages', true], ['pageSize', false]]);
		assert.deepEqual(third.caseChanges, new Map([['maxPages', true], ['pageSize', false]]));
		assert.deepEqual(fourth.caseChanges, new Map([['pageSize', false], ['maxPages', false]]));
		assert.equal(fourth.cases?.[0].failed, true);
		assert.doesNotMatch(JSON.stringify(f.journal.archive()), /pageSize|maxPages|paging\.test|expected positive/);
	});
	test('renamed, missing, repeated or unreadable cases never inherit a previous comparison', () => {
		for (const output of [spec([], ['maxPages', 'newCase']), spec([], ['pageSize']), spec([], ['pageSize', 'pageSize']), 'truncated']) {
			const f = fixture();
			f.record(command, spec(['pageSize']));
			f.record({ ...command, exitCode: 0 }, output);
			f.record({ ...command, exitCode: 0 }, spec([]));
			const rows = f.finish();
			assert.ok(rows.every(row => !row.caseChanges));
			assert.equal(rows[1].output, output);
			assert.equal(rows[2].previous, 2);
		}
	});
	test('returning to a previous command context cannot bridge a different task, folder or sandbox', () => {
		for (const context of [{ taskId: 'second' }, { cwd: '/other' }, { sandbox: 'off' }]) {
			const f = fixture();
			f.record(command, spec(['pageSize']));
			f.record({ ...command, ...context }, spec(['maxPages']));
			f.record({ ...command, exitCode: 0 }, spec([]));
			const rows = f.finish();
			assert.deepEqual(rows.map(row => row.environmentChanged), [false, true, true]);
			assert.equal(rows[2].previous, 1);
			assert.ok(rows.every(row => row.cases?.length === 2 && !row.caseChanges));
		}
	});
	test('a possible test definition edit or missing diff suppresses only the comparison across that edit', () => {
		for (const path of ['/project/page.test.ts', '/project/Page.SPEC.js', '/project/tests/page.js', '/project/package.json', 'C:\\project\\__tests__\\page.ts', undefined]) {
			const f = fixture();
			f.record(command, spec(['pageSize']));
			f.edit(path);
			if (!path) { f.group.hunks.length = 0; }
			f.record({ ...command, exitCode: 0 }, spec([]));
			f.record({ ...command, exitCode: 0 }, spec([]));
			const [, second, third] = f.finish();
			assert.equal(second.testEdits, true);
			assert.equal(second.caseChanges, undefined);
			assert.equal(second.cases?.length, 2);
			assert.equal(third.testEdits, false);
			assert.equal(third.caseChanges?.size, 2);
		}
	});
	test('only a matching review after a check invalidates it, never dismissal or a neighbouring edit', () => {
		const f = fixture();
		f.record(diagnostics);
		const hunk = f.edit();
		f.record(diagnostics);
		f.record({ ...diagnostics, path: '/project/other.ts', items: [] });
		f.record({ ...command, exitCode: 0 }, spec([]));
		f.finish();
		const audit = new ToolAudit();
		try {
			const call = audit.begin(owner.chatSessionId, owner.requestId, 'reused', 'edit_file', 'workspace', false);
			assert.ok(call);
			call.record('committed', undefined, file, hunk.id);
			const rows = (events: readonly AuditEvent[]) => f.checks.rows(f.journal.result(), [f.group], events);
			for (const action of ['reverted', 'restored'] as const) {
				audit.review(owner.chatSessionId, owner.requestId, file, hunk.id, action);
				const entry = audit.list(owner.chatSessionId).at(-1)!;
				assert.equal(entry.action, action);
				hunk.status = 'applied';
				assert.ok(rows([entry]).every(row => !row.rolledBack));
				hunk.status = 'rejected';
				assert.ok(rows([]).every(row => !row.rolledBack));
				for (const mismatch of [
					{ action: 'accepted' as const }, { session: auditKey('other') }, { request: auditKey('other') },
					{ file: auditKey('other') }, { hunk: auditKey('other') }, { time: 1 },
				]) {
					assert.ok(rows([{ ...entry, ...mismatch }]).every(row => !row.rolledBack));
				}
				const current = rows([entry]);
				assert.deepEqual(current.map(row => row.rolledBack), [false, true, false, true]);
				assert.equal(current[3].output, spec([]));
			}
		} finally { audit.dispose(); }
	});
	test('two duplicate diagnostics, one removed and a new one remain distinct from a command', () => {
		const f = fixture();
		f.record(diagnostics);
		f.record(command);
		f.edit('/project/other.ts');
		f.edit();
		f.record({ ...diagnostics, items: [marker, { ...marker, line: 3 }] });
		f.record({ ...diagnostics, items: [], path: undefined });
		const rows = f.finish();
		assert.deepEqual([rows[2].previous, rows[2].absent, rows[2].added, rows[2].changes.length], [1, 1, 1, 1]);
		assert.deepEqual(rows[2].markerChanges, ['remaining', 'added']);
		assert.equal(rows[3].previous, undefined);
		assert.doesNotMatch(JSON.stringify(f.journal.archive()), /private/);
	});
	test('consumes one prior marker per matching item and reports new occurrences in display order', () => {
		const f = fixture();
		f.record(diagnostics);
		f.record({ ...diagnostics, items: [marker, { ...marker, source: 'other' }, marker, marker] });
		f.record({ ...diagnostics, items: [] });
		const [first, second, third] = f.finish();
		assert.equal(first.markerChanges, undefined);
		assert.deepEqual(second.markerChanges, ['remaining', 'added', 'remaining', 'added']);
		assert.deepEqual([second.added, second.absent], [2, 0]);
		assert.deepEqual(third.markerChanges, []);
		assert.deepEqual([third.added, third.absent], [0, 4]);
	});
	test('incomplete marker lists never imply changes to counts', () => {
		const f = fixture();
		f.record(diagnostics);
		f.record({ ...diagnostics, truncated: true });
		f.record({ ...diagnostics, items: [] });
		assert.ok(f.finish().every(row => row.added === undefined && row.absent === undefined && !row.markerChanges));
	});
	test('requires the exact completed run, request, hunk and path for a diff target', () => {
		const f = fixture();
		const hunk = f.edit();
		f.record(diagnostics);
		assert.deepEqual(f.checks.rows(f.journal.result(), [f.group]), []);
		const [row] = f.finish();
		assert.equal(row.changes[0].target?.hunk, hunk);
		const result = f.journal.result();
		assert.deepEqual(f.checks.rows({ ...result, runId: 'other' }, [f.group]), []);
		for (const group of [{ ...f.group, sessionId: 'other' }, { ...f.group, chatMessageId: 'other' }, { ...f.group, hunks: [{ ...hunk, filePath: 'other' }] }]) {
			assert.equal(f.checks.rows(result, [group])[0].changes[0].target, undefined);
		}
	});
	test('bounded retention, clipping and duplicate observations are explicit', () => {
		const f = fixture();
		for (let i = 0; i < 32; i++) { f.record(command); }
		const check: ToolCheck = { ...command, exitCode: 0 };
		f.record(check, 'x'.repeat(16385));
		f.checks.record(33, command, 'late');
		const rows = f.finish();
		assert.equal(rows.length, 32);
		assert.equal(rows[0].previous, undefined);
		assert.equal(rows.at(-1)?.output.length, 16384);
		assert.equal(rows.at(-1)?.clipped, true);
		assert.deepEqual(rows.at(-1)?.check, check);
	});
});
