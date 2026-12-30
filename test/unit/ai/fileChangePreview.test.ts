/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { fileChangePreview, type ChangeSample } from '../../../src/vs/platform/ai/common/fileChangePreview.js';

function content(line: ChangeSample) {
	return line.prefix + line.highlight + line.suffix;
}

suite('Inline change previews', () => {
	test('emphasizes edited values with shared characters and preserves the entire short line', () => {
		for (const [from, to] of [['old', 'accepted'], ['10', '12'], ['🐳', '🐬'], ['e\u0300', 'e\u0301'], ['甲', '乙']]) {
			const line = (value: string) => '\tconst label = "' + value + '";';
			const document = (value: string) => 'before\r\n' + line(value) + '\r\nnext line';
			const { removed, added } = fileChangePreview(document(from), document(to));
			assert.equal(removed?.highlight, from);
			assert.equal(added?.highlight, to);
			assert.equal(content(removed), line(from));
			assert.equal(content(added), line(to));
		}
	});

	test('distinguishes empty sides, blank lines, inserted punctuation and carriage returns', () => {
		const creation = fileChangePreview('', 'alpha\rbravo');
		assert.equal(creation.removed, undefined);
		assert.equal(content(creation.added!), 'alpha');
		const blank = fileChangePreview('\n', '');
		assert.equal(blank.added, undefined);
		assert.equal(content(blank.removed!), '');
		const edit = fileChangePreview('a\rb()', 'a\rb(!)');
		assert.equal(content(edit.removed!), 'b()');
		assert.equal(edit.added?.highlight, '!');
		assert.equal(content(edit.added!), 'b(!)');
	});

	test('whole-line insertions and deletions do not mislabel a neighboring line', () => {
		const before = 'first\n  const a = 1;\n';
		for (const after of [before + '  const b = 2;', 'first\n  const b = 2;\n  const a = 1;\n']) {
			const insertion = fileChangePreview(before, after);
			assert.equal(insertion.removed, undefined);
			assert.equal(content(insertion.added!), '  const b = 2;');
			const deletion = fileChangePreview(after, before);
			assert.equal(deletion.added, undefined);
			assert.equal(content(deletion.removed!), '  const b = 2;');
		}
	});

	test('a change of line terminator remains visible even with identical characters', () => {
		assert.equal(fileChangePreview('a\nb', 'a\r\nb').added?.highlight, 'CRLF');
		assert.equal(fileChangePreview('a\rb', 'a\r\nb').removed?.highlight, 'CR');
		assert.equal(fileChangePreview('a\n', 'a').added?.highlight, '无换行');
		assert.equal(fileChangePreview('a\n', 'a').removed?.highlight, 'LF');
	});

	test('centers long previews near the change without cutting surrogate pairs at either end', () => {
		const line = (value: string) => '🐋'.repeat(400) + ' = ' + value + '🐋'.repeat(400);
		const { removed, added } = fileChangePreview(line('10'), line('99'));
		assert.equal(removed?.highlight, '10');
		assert.equal(added?.highlight, '99');
		for (const part of [removed, added]) {
			const preview = content(part);
			assert.ok(preview.startsWith('…') && preview.endsWith('…') && preview.isWellFormed());
			assert.ok(preview.length <= 182);
		}
	});
});
