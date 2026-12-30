/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import { parseProjectConfiguration } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { readSlashCommands } from '../../../src/vs/platform/ai/common/slashCommands.js';
import { parseSlashInput, readSlashSelection, resolveSlashCommand, selectSlashCommand, SlashChoiceError, type StudioSlashEntry } from '../../../src/vs/platform/ai/common/slashSelection.js';

const prompt = 'PRIVATE-TEMPLATE $ARGUMENTS';
const users = readSlashCommands({ review: { prompt: 'Personal $ARGUMENTS' } });
const user: StudioSlashEntry = { source: 'user', name: 'review', command: users.review };
function project(id: string, text: string = prompt) {
	const root = URI.file('/example/' + id);
	const config = parseProjectConfiguration(JSON.stringify({ version: 1, slashCommands: { review: { prompt: text } } }));
	const entry: StudioSlashEntry = { source: 'project', name: 'review', root: root.toString(), command: config.slashCommands!.review };
	return { entry, root, config, trusted: true };
}
const a = project('A'), b = project('B');
const catalog = [user, a.entry, b.entry];
function select(text: string, entries = catalog) {
	const input = parseSlashInput(text);
	assert.ok(input);
	return selectSlashCommand(input, entries);
}

suite('Studio slash selection', () => {
	test('only a complete leading command token is eligible, arguments remain literal', () => {
		for (const text of ['ordinary /review', '\\/review', '//review', '/path/to/source', '/clear/foo', '/clear\\foo', '@agent /review', 'https://example.com/']) {
			assert.equal(parseSlashInput(text), undefined);
		}
		assert.deepEqual(parseSlashInput(' \t/project:审查  "a b"  $$\n/clear  '),
			{ source: 'project', key: 'project:审查', name: '审查', args: '"a b"  $$\n/clear  ' });
		assert.equal(parseSlashInput('/name')?.args, '');
	});

	test('ambiguous and mistyped names return actionable unique choices, with no submitted arguments', () => {
		for (const text of ['/review confidential', '/reveiw confidential']) {
			assert.throws(() => select(text), error => error instanceof SlashChoiceError && !error.message.includes('confidential')
				&& error.choices.join(',') === '/user:review,/project:review');
		}
		assert.equal(select('/review', [user]).source, 'user');
		assert.equal(select('/review', [a.entry, b.entry]).source, 'project');
	});

	test('a version identifies a definition and root without storing prompt, raw arguments or paths', () => {
		const text = '/project:review $& /user:review';
		const marker = select(text);
		assert.equal(marker.versions.length, 2);
		assert.deepEqual(select(text, [...catalog].reverse()), marker);
		assert.doesNotMatch(JSON.stringify(marker), /PRIVATE|example|user:review|ARGUMENTS/);
		const result = resolveSlashCommand(text, marker, users, b);
		assert.equal(result.instruction, 'PRIVATE-TEMPLATE $& /user:review');
		assert.equal(result.selection.versions.length, 1);
		assert.throws(() => resolveSlashCommand(text, result.selection, users, a));
		assert.deepEqual(resolveSlashCommand(text, result.selection, users, b), result);
	});

	test('a saved project command cannot be redirected to a new template, source, name, root or restricted workspace', () => {
		const text = '/project:review abc';
		const marker = select(text);
		for (const current of [project('C'), project('A', 'changed'), { ...b, trusted: false }, { ...a, config: undefined }]) {
			assert.throws(() => resolveSlashCommand(text, marker, users, current), /命令已变更/);
		}
		for (const different of ['/project:other', '/user:review', 'plain', '//review']) {
			assert.throws(() => resolveSlashCommand(different, marker, users, b), /不一致/);
		}
	});

	test('a user command does not consult a repository on retry or expand a changed personal definition', () => {
		const text = '/review abc';
		const marker = select(text, [user]);
		assert.equal(resolveSlashCommand(text, marker, users, a).instruction, 'Personal abc');
		assert.equal(resolveSlashCommand(text, marker, users, { trusted: false }).instruction, 'Personal abc');
		assert.throws(() => resolveSlashCommand(text, marker, {}, a), /命令已变更/);
		assert.throws(() => resolveSlashCommand(text, marker, readSlashCommands({ review: { prompt } }), a), /命令已变更/);
	});

	test('persisted markers are bounded and restored without arbitrary extra data', () => {
		const valid = select('/user:review');
		assert.deepEqual(readSlashSelection({ ...valid, prompt }), valid);
		for (const patch of [{ name: 'project:review' }, { name: '__proto__' }, { source: 'other' }, { versions: [null] },
			{ versions: [] }, { versions: ['abc'] }, { versions: valid.versions.concat(valid.versions) },
			{ source: 'project', versions: Array(129).fill(valid.versions[0]) }]) {
			assert.equal(readSlashSelection({ ...valid, ...patch }), undefined);
		}
	});
});
