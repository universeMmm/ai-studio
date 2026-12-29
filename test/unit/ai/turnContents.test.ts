/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { maxBaselineEntries } from '../../../src/vs/platform/ai/common/gitBaseline.js';
import { isTurnContents, type TurnContents, type VerifiedStart } from '../../../src/vs/platform/ai/common/turnContents.js';

function baseline(tracked: number, staged: number, changed: number): VerifiedStart {
	return {
		ok: true, kind: 'fingerprint', repository: '1'.repeat(64), commit: '2'.repeat(40), index: '3'.repeat(64),
		fingerprint: '4'.repeat(64), sourceIdentity: '5'.repeat(64), ignored: 0, tracked, staged, changed,
	};
}

const mixed: TurnContents = {
	files: 2, bytes: 0, modified: 1, modeOnly: 1, deleted: 1,
	staged: { added: 1, modified: 1, modeOnly: 1, deleted: 1 }, both: 3, reverted: 2,
};

suite('Read-only turn change counts', () => {
	test('separates staged deletions from missing files and counts one change per path against HEAD', () => {
		const start = baseline(3, 4, 2);
		assert.ok(isTurnContents(mixed, start));
		assert.ok(isTurnContents({ ...mixed, bytes: 8 * 1024 * 1024 }, start));
		for (const invalid of [baseline(4, 4, 2), baseline(3, 3, 2), baseline(3, 4, 3), { ...start, ignored: 1 }]) {
			assert.ok(!isTurnContents(mixed, invalid));
		}
		const deletion = {
			files: 0, bytes: 0, modified: 0, modeOnly: 0, deleted: 0,
			staged: { added: 0, modified: 0, modeOnly: 0, deleted: 1 }, both: 0, reverted: 0,
		};
		assert.ok(isTurnContents(deletion, baseline(0, 1, 1)));
		assert.ok(!isTurnContents({ ...deletion, bytes: 1 }, baseline(0, 1, 1)));
		const full = { ...deletion, files: maxBaselineEntries - 1, bytes: 32 * 1024 * 1024 };
		assert.ok(isTurnContents(full, baseline(full.files, 1, 1)));
		assert.ok(!isTurnContents({ ...full, bytes: full.bytes + 1 }, baseline(full.files, 1, 1)));
		assert.ok(!isTurnContents({ ...full, files: maxBaselineEntries }, baseline(maxBaselineEntries, 1, 1)));
	});

	test('accepts only complete count fields, with no paths, invalid counts or inherited substitutes', () => {
		const start = baseline(3, 4, 2);
		const { staged, ...rest } = mixed;
		const { added, ...others } = staged;
		for (const item of [
			null, undefined, [], rest, { ...mixed, path: 'src/file' }, { ...mixed, bytes: 8 * 1024 * 1024 + 1 },
			...[
				null, [], { ...staged, path: 'src/file' }, others,
				Object.assign(Object.create({ added }), others, { extra: 1 }),
			].map(value => ({ ...rest, staged: value })),
		]) {
			assert.ok(!isTurnContents(item, start));
		}
		for (const count of [-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', false, null, undefined]) {
			for (const key of Object.keys(rest)) { assert.ok(!isTurnContents({ ...mixed, [key]: count }, start)); }
			for (const key of Object.keys(staged)) { assert.ok(!isTurnContents({ ...rest, staged: { ...staged, [key]: count } }, start)); }
		}
	});

	test('matches every feasible combination of staged and saved changes for up to four index entries', () => {
		// Each index entry has blob a, non-executable. A is a with the other
		// executable bit, b and c are different blobs, and "-" means absent.
		const paths = [];
		for (const head of ['-', 'a', 'A', 'b']) {
			for (const disk of ['-', 'a', 'A', 'b', 'c']) {
				const both = head !== 'a' && disk !== 'a';
				paths.push([head === '-', head === 'b', head === 'A', disk === '-', disk === 'b' || disk === 'c',
					disk === 'A', both, both && head === disk].map(Number));
			}
		}
		let possible = new Set(['0,0,0,0,0,0,0,0']);
		for (let n = 0; n <= 4; ++n) {
			const categories: [number, number, number][] = [];
			for (let i = 0; i <= n; ++i) {
				for (let j = 0; i + j <= n; ++j) {
					for (let k = 0; i + j + k <= n; ++k) { categories.push([i, j, k]); }
				}
			}
			for (const [a, b, c] of categories) {
				const staged = { added: a, modified: b, modeOnly: c, deleted: 0 };
				for (const [deleted, modified, modeOnly] of categories) {
					for (let both = 0; both <= n; ++both) {
						for (let reverted = 0; reverted <= both; ++reverted) {
							const counts = { files: n - deleted, bytes: 0, staged, deleted, modified, modeOnly, both, reverted };
							const key = [a, b, c, deleted, modified, modeOnly, both, reverted].join();
							const start = baseline(n, a + b + c, a + b + c + deleted + modified + modeOnly - both - reverted);
							assert.equal(isTurnContents(counts, start), possible.has(key), n + ' entries, ' + key);
						}
					}
				}
			}
			const next = new Set<string>();
			for (const key of possible) {
				const current = key.split(',').map(Number);
				for (const path of paths) { next.add(path.map((count, i) => count + current[i]).join()); }
			}
			possible = next;
		}
	});
});
