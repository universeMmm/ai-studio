/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { rebaseEdit } from '../../../src/vs/platform/ai/common/rebaseEdit.js';

suite('AI text edit rebase', () => {
	function check(base: string, proposed: string, current: string, expected: string | undefined): void {
		assert.equal(rebaseEdit(base, proposed, current), expected);
		assert.equal(rebaseEdit(base, current, proposed), expected);
	}

	test('preserves no-ops and distinguishes a valid empty result from conflict', () => {
		check('original', 'original', 'user edit', 'user edit');
		check('', 'new', '', 'new');
		check('ab', 'a', 'b', '');
		check('', 'first', 'second', undefined);
	});

	test('merges several edits in base order, preserving intervening edits and shifted offsets', () => {
		check(
			'first\nmid\nlast\n',
			'FIRST\nmid\nLAST\n',
			'header\nfirst\nuser\nlast\nfooter\n',
			'header\nFIRST\nuser\nLAST\nfooter\n'
		);
		check('a=1, b=2, c=3', 'a=111, b=2, c=0', 'a=1, b=4, c=3', 'a=111, b=4, c=0');
		check('left\nremove\nright\n', 'left\nright\n', 'left\nremove\nRIGHT\n', 'left\nRIGHT\n');
	});

	test('preserves mixed line endings, trailing newline edits, Unicode and a BOM', () => {
		check('\uFEFF标题\r\n甲😀乙\n末', '\uFEFF标题\r\n甲🐱乙\n末', '\uFEFF标题\r\n甲😀丙\n末\r\n', '\uFEFF标题\r\n甲🐱丙\n末\r\n');
		check('one\r\ntwo\r\n', 'one\r\nTWO\r\n', 'one\ntwo\n', 'one\nTWO\n');
		check('abc\r\n', 'abc', 'abC\r\n', 'abC');
		check('😀', '😃', '🧐', undefined);
		check('abc\r\n', 'abc\r', 'abc\n', undefined);
	});

	test('checks every pair of deletion and replacement offsets across variable-width characters', () => {
		const units = ['甲', 'a', '😀', 'b', '🙂', 'c', '\n', 'd', '\r\n', 'e'];
		const base = units.join('');
		for (let i = 0; i < units.length; i++) {
			for (let j = 0; j < units.length; j++) {
				for (const replacement of ['', 'X', 'XY']) {
					for (const userEdit of ['', 'U', 'UV']) {
						const proposed = units.with(i, replacement);
						const current = units.with(j, userEdit);
						const expected = i === j ? undefined : proposed.with(j, userEdit).join('');
						assert.equal(rebaseEdit(base, proposed.join(''), current.join('')), expected);
					}
				}
			}
		}
	});

	test('rejects overlapping replacements, deletions and insertions without partial results', () => {
		check('ok\nx=1', 'OK\nx=2', 'ok\nx=3', undefined);
		check('abcdef', 'aef', 'abXXef', undefined);
		check('abcdef', 'aef', 'abXcdef', undefined);
		check('ab', 'a1b', 'a2b', undefined);
		check('abc\n', 'abc\nx\n', 'abc\ny\n', undefined);
		check('abc', 'ABC', 'ABC', undefined);
	});

	test('distinguishes independent added lines from changes extending a replaced value', () => {
		check('amount = 1', 'amount = 2', 'amount = 10', undefined);
		check('amount = 1', 'amount = 2', 'amount = -1', undefined);
		check('abc', '', 'abc\nnew', undefined);
		check('abc', 'ABC', 'user\nabc\n', 'user\nABC\n');
		check('a\nB\n', 'a\nB2\n', 'a\nB\nC\n', 'a\nB2\nC\n');
	});

	test('retains a uniquely anchored occurrence when another copy is added elsewhere', () => {
		check('start\nold\nend', 'start\nnew\nend', 'old\nstart\nold\nend', 'old\nstart\nnew\nend');
		check('a\nold\nb\nold\nc', 'a\nold\nb\nnew\nc', 'X\na\nold\nb\nold\nc', 'X\na\nold\nb\nnew\nc');
		check('a old b', 'a new b', 'old / a old b', 'old / a new b');
	});

	test('never chooses among interchangeable copies or reorders competing insertions', () => {
		check('start\nold\nend', 'start\nnew\nend', 'start\nold\nold\nend', undefined);
		check('old', 'new', 'old\nold', undefined);
		check('a\nx\nx\nz', 'a\nY\nx\nz', 'a\nx\nz', undefined);
		check('x xx y', 'x Ax y', 'x x y', undefined);
		check('aa', 'aaa', 'Xaa', undefined);
	});

	test('fails closed on excessive input, token count or total alignment work', () => {
		const huge = 'a'.repeat(256 * 1024);
		check(huge, huge + 'x', 'b' + huge, undefined);
		const manyLines = 'x\n'.repeat(9000);
		check(manyLines, 'start\n' + manyLines, manyLines + 'end\n', undefined);
		const longLine = 'a'.repeat(1600);
		check(longLine, 'X' + longLine, longLine + 'Y', undefined);
	});
});
