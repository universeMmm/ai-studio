/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { nodeTestResults } from '../../../src/vs/platform/ai/common/nodeTestResults.js';

const cwd = resolve('/fixture');
const path = resolve(cwd, 'test/paging.test.mjs');
const command = { kind: 'command', cwd, sandbox: 'required', command: 'node --test', exitCode: 1, test: true } as const;
const summary = ['tests 2', 'suites 0', 'pass 1', 'fail 1', 'cancelled 0', 'skipped 0', 'todo 0', 'duration_ms 39.21'];
const tap = [
	'TAP version 13',
	'# Subtest: 每页条数', 'ok 1 - 每页条数',
	'  ---', '  duration_ms: 1.5', '  type: \'test\'', '  ...',
	'# Subtest: 最大页数', 'not ok 2 - 最大页数',
	'  ---', '  duration_ms: 2', '  type: \'test\'', '  location: \'' + path + ':7:3\'',
	'  failureType: \'testCodeFailure\'', '  error: \'expected a positive value\'', '  ...',
	'1..2', ...summary.map(line => '# ' + line), '',
].join('\n');
const spec = [
	'✔ 每页条数 (1.5ms)', '✖ 最大页数 (2ms)', ...summary.map(line => 'ℹ ' + line),
	'', '✖ failing tests:', '', 'test at test/paging.test.mjs:7:3', '✖ 最大页数 (2ms)',
	'  AssertionError: expected a positive value', '    at TestContext.test (test/paging.test.mjs:8:5)', '',
].join('\n');

suite('Node test output in the local timeline', () => {
	test('reads complete flat TAP and spec including wrapped errors, CRLF and relative locations', () => {
		for (const output of [tap, spec, 'Command failed (exit 1): ' + tap, 'Sandboxed command failed (exit 1): ' + spec]) {
			const results = nodeTestResults(command, output.replaceAll('\n', '\r\n'));
			assert.ok(results);
			assert.deepEqual(results.map(item => [item.name, item.failed]), [['每页条数', false], ['最大页数', true]]);
			assert.equal(results[0].location, undefined);
			assert.deepEqual(results[1].location, { path, line: 7, column: 3 });
		}
	});
	test('only a completed, direct, successful node --test can report an all-green set', () => {
		for (const output of [
			tap.slice(0, tap.indexOf('# Subtest: 最大页数')) + '1..1\n' + summary.map(line => '# ' + line).join('\n'),
			'✔ 每页条数 (1.5ms)\n' + summary.map(line => 'ℹ ' + line).join('\n'),
		]) {
			const success = output.replace('tests 2', 'tests 1').replace('fail 1', 'fail 0');
			const results = nodeTestResults({ ...command, exitCode: 0 }, success);
			assert.deepEqual(results?.map(result => result.failed), [false]);
			assert.equal(nodeTestResults(command, success), undefined);
		}
		for (const different of [
			{ test: false }, { exitCode: 0 }, { exitCode: 2 }, { command: 'npm test' },
			{ command: 'node --test | cat' }, { command: 'node --test --watch' },
		]) {
			assert.equal(nodeTestResults({ ...command, ...different }, tap), undefined);
		}
	});
	test('incomplete summaries, nested or skipped tests and mismatched counts retain only the raw view', () => {
		for (const output of [tap, spec]) {
			for (const invalid of [
				output.slice(0, output.indexOf('duration_ms 39')), output.replace('pass 1', 'pass 2'),
				output.replace('skipped 0', 'skipped 1'), output.replace('todo 0', 'todo 1'),
				output.replace('cancelled 0', 'cancelled 1'), output.replace('suites 0', 'suites 1'),
				output.replace('duration_ms 39.21', 'duration_ms NaN'), output.replace('tests 2', 'tests 33'),
				'unrelated output\n' + output, output + 'unrelated output\n', output.padEnd(16385),
			]) {
				assert.equal(nodeTestResults(command, invalid), undefined);
			}
		}
	});
	test('rejects malformed TAP rows and incomplete or unmatched spec failure details', () => {
		for (const invalid of [
			tap.replace('not ok 2', 'not ok 3'), tap.replace('1..2', '1..1'), tap.replace('# Subtest: 最大页数', '# Subtest: another'),
			tap.replace('  ...\n', ''), tap.replace('  duration_ms: 1.5\n', ''),
			tap.replace('  duration_ms: 1.5', '  duration_ms: 1\n  duration_ms: 2'),
			spec.slice(0, spec.indexOf('✖ failing tests:')), spec.slice(0, spec.indexOf('test at ')),
			spec.replace('test at test/paging.test.mjs:7:3\n✖ 最大页数', 'test at test/paging.test.mjs:7:3\n✖ 每页条数'),
			spec + '\ntest at another.mjs:1:1\n✖ 最大页数 (2ms)',
		]) {
			assert.equal(nodeTestResults(command, invalid), undefined);
		}
	});
	test('duplicate, oversized and control-bearing names cannot identify cases', () => {
		for (const name of ['每页条数', ' ', 'x'.repeat(201), 'a\u202eb', 'a\u0000b', 'a\u001b[31mb', 'a\u2028b']) {
			for (const output of [tap, spec]) {
				assert.equal(nodeTestResults(command, output.replaceAll('最大页数', name)), undefined);
			}
		}
	});
	test('unsafe paths, ambiguous sources and out-of-range coordinates cannot become jump targets', () => {
		for (const source of [
			'../other.js:1:1', 'src/../test.js:1:1', resolve(cwd, '..', 'other', 'file.js') + ':7:3',
			'//host/share/file.js:1:2', 'file:///outside.js:1:2', '.git/check.js:1:2', 'secrets/test.js:1:2',
			'test\u202e.js:7:3', 'test?.js:1:2', 'test.md:1:2', 'test.js:0:3', 'test.js:2:0', 'test.js:100000000:1',
		]) {
			for (const output of [tap.replace(path + ':7:3', source), spec.replace('test/paging.test.mjs:7:3', source)]) {
				const results = nodeTestResults(command, output);
				assert.equal(results?.[1].location, undefined);
			}
		}
		const ambiguous = tap.replace('  location: ', '  location: \'another.js:8:1\'\n  location: ');
		assert.equal(nodeTestResults(command, ambiguous)?.[1].location, undefined);
	});
});
