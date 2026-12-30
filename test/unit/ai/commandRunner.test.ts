/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { runAICommand } from '../../../src/vs/platform/ai/node/commandRunner.js';

suite('UTF-8 command output for text files', () => {
	const run = (script: string, maxBuffer?: number, requireUtf8 = true) => runAICommand({
		command: process.execPath, args: ['-e', script], maxBuffer, requireUtf8,
	}, new AbortController().signal);
	const invalid = { stdout: '', stderr: '标准输出不是完整的 UTF-8 文本', exitCode: -1 };

	test('preserves the BOM, line endings, literal replacement character and characters split between writes', async () => {
		const result = await run([
			'process.stdout.write(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0xf0, 0x9f]))',
			'setTimeout(() => process.stdout.write(Buffer.from([0x8c, 0x8d, 0xef, 0xbf, 0xbd, 0x0a])), 20)',
		].join(';\n'));
		assert.deepEqual(result, { stdout: '\uFEFFa\r\n🌍\uFFFD\n', stderr: '', exitCode: 0 });
	});

	test('discards the entire prefix on invalid bytes or an incomplete final sequence', async () => {
		for (const bytes of [[0xff, 0x62], [0xe4, 0xbd]]) {
			const script = 'process.stdout.write("prefix"); setTimeout(() => process.stdout.write(Buffer.from(' + JSON.stringify(bytes) + ')), 20)';
			assert.deepEqual(await run(script), invalid);
		}
	});

	test('validates bytes beyond the cap and distinguishes invalid text from a truncated valid stream', async () => {
		assert.deepEqual(await run('process.stdout.write("你好世界")', 5), { stdout: '你', stderr: '', exitCode: 0, stdoutTruncated: true });
		assert.deepEqual(await run('process.stdout.write("prefix"); setTimeout(() => process.stdout.write(Buffer.from([0xff])), 20)', 1), invalid);
	});

	test('does not tighten stderr or the decoding of ordinary commands', async () => {
		assert.deepEqual(await run('process.stderr.write(Buffer.from([0xff]))'), { stdout: '', stderr: '\uFFFD', exitCode: 0 });
		assert.deepEqual(await run('process.stdout.write(Buffer.from([0xff]))', 3, false), { stdout: '\uFFFD', stderr: '', exitCode: 0 });
	});
});
