/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compareAttempts } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import { pagingComparison, pagingScenario } from '../../../src/vs/platform/ai/common/pagingComparison.js';

// These checks also run where the independent Git replay is unavailable.
suite('Versioned offline paging comparison', () => {
	test('publishes only the reviewed example and the selected bytes from its own source', () => {
		const { version, file, before, after, evidence, command, question, cases, description } = pagingComparison;
		assert.equal(version, 1);
		assert.match(description, /离线合成案例/);
		assert.equal(pagingScenario(), evidence);
		assert.deepEqual(Object.keys(cases), ['case-1', 'case-2', 'case-3']);
		assert.ok(Object.values(cases).every(label => /\p{Script=Han}/u.test(label)));
		const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
		const lines = before.split('\n');
		for (const side of ['A', 'B'] as const) {
			const item = evidence[side];
			assert.equal(item.inputs.fixed, hash({ question, history: [], tools: [] }));
			assert.equal(item.original.command, hash(command.split(' ')));
			assert.equal(item.inputs.selections.length, 1);
			const { delivered, ...range } = item.inputs.selections[0];
			assert.equal(range.path, file);
			assert.equal(range.startColumn, 1);
			assert.equal(range.endColumn, lines[range.endLine - 1].length + 1);
			assert.equal(delivered, hash([range, lines.slice(range.startLine - 1, range.endLine).join('\n')]));
			assert.deepEqual(item.files, [{
				path: file, before: hash(['100644', before]), after: hash(['100644', after[side]]), testDefinition: false,
			}]);
			assert.ok(Object.isFrozen(item.inputs.selections[0]));
			assert.ok(Object.isFrozen(item.verification.passed));
		}
	});

	test('all scenarios link completed runs to sanitized TAP excerpts and leave the original example unchanged', () => {
		const { output, evidence } = pagingComparison;
		const original = JSON.stringify(pagingComparison);
		const ids = new Set<string>();
		for (const kind of ['verified', 'testsChanged', 'differentEnvironment', 'editedAfterCheck', 'targetUnavailable', 'notRun'] as const) {
			const { A, B } = pagingScenario(kind);
			const result = compareAttempts(A, B);
			const verified = kind === 'verified';
			assert.equal(result.comparable, verified);
			assert.equal(result.winner, verified ? 'B' : undefined);
			assert.deepEqual(result.preview, { A: false, B: verified });
			if (!verified) { assert.ok(result.blocks.some(issue => issue.reason === kind)); }
			for (const run of [A.original, B.original, A.verification, B.verification]) {
				if (run.status === 'notRun') {
					assert.equal(kind, 'notRun');
					assert.equal(run, B.verification);
					assert.deepEqual(run, { status: 'notRun', reason: 'sandbox' });
					continue;
				}
				ids.add(run.runId);
				const lines = output[run.runId].split('\n');
				assert.deepEqual(lines, [
					'合成案例 · 原始输出摘录',
					...Object.keys(pagingComparison.cases).map((id, i) => (run.failed.includes(id) ? 'not ok ' : 'ok ') + (i + 1) + ' - ' + id),
					'# tests 3', '# pass ' + run.passed.length, '# fail ' + run.failed.length,
				]);
			}
		}
		assert.deepEqual([...ids].sort(), Object.keys(output).sort());
		assert.equal(JSON.stringify(pagingComparison), original);
		assert.equal(compareAttempts(evidence.A, evidence.B).winner, 'B');
	});
});
