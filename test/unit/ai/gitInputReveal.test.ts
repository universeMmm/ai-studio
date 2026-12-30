/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { type GitInputQuery, maxGitInputPrefixBytes, selectGitInput } from '../../../src/vs/platform/ai/common/gitInput.js';
import { gitInputRevealRange } from '../../../src/vs/platform/ai/common/gitInputReveal.js';

const file = 'a'.repeat(64);

suite('Editor range of a submitted Git attachment', () => {
	test('counts UTF-16 columns, tabs, mixed line endings and a final empty line', () => {
		assert.equal(gitInputRevealRange({ file, pdf: { start: 1, end: 2 } }, 'text'), undefined);
		assert.equal(gitInputRevealRange({ file, cursor: [1, 2] }, 'text'), undefined);
		assert.deepEqual(gitInputRevealRange({ file }, '甲🌱\t'), [1, 1, 1, 5]);
		assert.deepEqual(gitInputRevealRange({ file }, '甲\r\n🌱\r乙\n'), [1, 1, 4, 1]);
		assert.deepEqual(gitInputRevealRange({ file, range: [2, 8, 2, 11] }, '甲🌱'), [2, 8, 2, 11]);
		assert.deepEqual(gitInputRevealRange({ file, range: [4, 7, 6, 1] }, '甲\n🌱\r\n'), [4, 7, 6, 1]);
	});

	test('uses the decoded file without stripping a second or selected U+FEFF', () => {
		const text = new TextDecoder().decode(Buffer.from('\uFEFF\uFEFF中🌱'));
		assert.deepEqual(gitInputRevealRange({ file, prefixBytes: 6 }, text), [1, 1, 1, 3]);
		assert.deepEqual(gitInputRevealRange({ file, range: [2, 3, 2, 7], prefixBytes: 3 }, text), [2, 3, 2, 4]);
	});

	test('round trips every representable prefix of a multiline selection from a nonzero offset', () => {
		const document = 'first\r\nabc中文🌱\r\n\tü\nlast';
		const range = [2, 4, 4, 3] as const;
		const selected = selectGitInput(document, range)!;
		assert.equal(selected, '中文🌱\r\n\tü\nla');
		const endings = new Map<number, [number, number]>([
			[3, [2, 5]], [6, [2, 6]], [10, [2, 8]], [12, [3, 1]],
			[13, [3, 2]], [15, [3, 3]], [16, [4, 1]], [17, [4, 2]],
		]);
		for (let prefixBytes = 1; prefixBytes <= Buffer.byteLength(selected) + 1; prefixBytes++) {
			const reveal = gitInputRevealRange({ file, range, prefixBytes }, selected);
			const ending = endings.get(prefixBytes);
			if (!ending) {
				assert.equal(reveal, undefined, 'invalid byte boundary ' + prefixBytes);
				continue;
			}
			assert.ok(reveal);
			assert.deepEqual(reveal, [2, 4, ...ending]);
			assert.equal(selectGitInput(document, reveal), Buffer.from(selected).subarray(0, prefixBytes).toString());
		}
	});

	test('reveals exactly the file budget, never a partial scalar, a partial CRLF or a full-length prefix', () => {
		const body = '甲'.repeat(maxGitInputPrefixBytes / 3);
		const query = { file, prefixBytes: maxGitInputPrefixBytes };
		assert.deepEqual(gitInputRevealRange(query, body + '🌱'.repeat(100000)), [1, 1, 1, body.length + 1]);
		assert.equal(gitInputRevealRange(query, body), undefined);
		assert.equal(gitInputRevealRange({ file, prefixBytes: 3 }, '🌱tail'), undefined);
		assert.equal(gitInputRevealRange({ file, prefixBytes: 2 }, 'A\r\nB'), undefined);
		assert.deepEqual(gitInputRevealRange({ file, prefixBytes: 3 }, 'A\r\nB'), [1, 1, 2, 1]);
		assert.deepEqual(gitInputRevealRange({ file, prefixBytes: 2 }, 'A\rB'), [1, 1, 2, 1]);
	});

	test('validates the entire original selection even when the sent prefix still fits', () => {
		const query = { file, range: [1, 4, 2, 3] as const, prefixBytes: 1 };
		assert.deepEqual(gitInputRevealRange(query, 'a\r\nbc'), [1, 4, 1, 5]);
		for (const text of ['abc', 'a\nb', 'a\nbcd', 'a\n\nbc', 'a\nb\uD800', 'a\n\uDC00c']) {
			assert.equal(gitInputRevealRange(query, text), undefined);
		}
		assert.equal(gitInputRevealRange({ file, range: [1, 4, 1, 6] }, 'a'), undefined);
	});

	test('rejects empty sources, malformed UTF-16, noncanonical queries and invalid limits', () => {
		for (const text of ['', '\uD800', '\uDC00', 'x\uD800y']) {
			assert.equal(gitInputRevealRange({ file }, text), undefined);
		}
		for (const query of [
			null, {}, { file: 'a.ts' }, { file, path: 'a.ts' }, { file, range: [1, 0, 1, 3] },
			{ file, range: [1, 1, 1, 1] }, { file, range: [2, 3, 1, 2] }, { file, range: [1, 2, 3] },
			...[0, -1, 1.5, NaN, Infinity, maxGitInputPrefixBytes + 1].map(prefixBytes => ({ file, prefixBytes })),
		]) {
			assert.equal(gitInputRevealRange(query as GitInputQuery, 'abc'), undefined);
		}
	});
});
