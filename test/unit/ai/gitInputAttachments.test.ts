/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hash } from '../../../src/vs/base/common/hash.js';
import { parse, stringify } from '../../../src/vs/base/common/marshalling.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import type { GitInputQuery } from '../../../src/vs/platform/ai/common/gitInput.js';
import { readInputRecord, type InputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { gitInputAttachmentsMatch } from '../../../src/vs/workbench/contrib/aiChat/browser/studioGitInputs.js';
import { IChatRequestVariableEntry, OmittedState, toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';

const root = URI.file('/tmp/studio-attachments');
const path = 'src/测试 space.ts';
const file = URI.joinPath(root, path);
const whole = toFileVariableEntry(file);
const range = new Range(2, 9, 3, 40);
const selection = toFileVariableEntry(file, range);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const query: GitInputQuery = { file: digest(path), range: [2, 9, 3, 40], prefixBytes: 10 };
const entries = [whole, selection];

function receipt(selected = query): InputRecord {
	const coverage = { original: 0, summary: 0, omitted: 0 };
	const saved = readInputRecord({
		v: 1, session: hash('session'), request: hash('turn'), limited: false,
		baseline: {
			ok: true, kind: 'fingerprint', repository: digest('repository'), commit: 'f'.repeat(40),
			index: digest('stage'), fingerprint: digest('disk'), tracked: 1, staged: 0, changed: 0, ignored: 0
		},
		sources: [
			{ kind: 'instruction', treatment: 'included' },
			{ kind: 'file', variable: 0, identity: hash(whole.id), root: hash(root.toString()), resource: hash(file.toString()), treatment: 'included', bytes: 100 },
			{ kind: 'selection', variable: 1, identity: hash(selection.id), root: hash(root.toString()), resource: hash(file.toString()),
				line: 2, endLine: 3, treatment: 'truncated', bytes: 10 },
		],
		attempts: [{
			sequence: 1, purpose: 'chat', provider: 'openai', stage: 'response', status: 200, messages: 2,
			textBytes: 150, images: 0, toolResults: 0, tools: 0,
			scope: { sources: ['included', 'included', 'truncated'], history: coverage, toolResults: coverage },
		}],
		gitInputs: { v: 1, attempt: 1, versions: [
			{ variable: 0, query: { file: digest(path) }, version: digest('full') },
			{ variable: 1, query: selected, version: digest('prefix') },
		] },
	}, 'session', 'turn');
	assert.ok(saved);
	return saved;
}

suite('Git input receipt and restored native attachments', () => {
	test('keeps full-file and clipped selection ordinals across chat serialization', async () => {
		const saved = receipt();
		assert.ok(await gitInputAttachmentsMatch(root, saved, entries));
		const revived: IChatRequestVariableEntry[] = parse(stringify(entries.map(IChatRequestVariableEntry.toExport)));
		assert.ok(await gitInputAttachmentsMatch(root, saved, revived.map(IChatRequestVariableEntry.fromExport)));
		assert.ok(await gitInputAttachmentsMatch(undefined, { ...saved, gitInputs: undefined }, undefined));
		assert.ok(!await gitInputAttachmentsMatch(root, saved, undefined));
		assert.ok(!await gitInputAttachmentsMatch(undefined, saved, entries));
		assert.ok(!await gitInputAttachmentsMatch(root.with({ query: 'other' }), saved, entries));
		assert.ok(!await gitInputAttachmentsMatch(root, saved, [selection, whole]));
		assert.ok(!await gitInputAttachmentsMatch(root, saved, [whole]));
	});

	test('does not borrow an identical basename, another path digest or the same line numbers at different columns', async () => {
		const other = URI.joinPath(root, 'lib/测试 space.ts');
		const changed = { ...selection, value: { uri: other, range } };
		assert.ok(!await gitInputAttachmentsMatch(root, receipt(), [whole, changed]));
		assert.ok(!await gitInputAttachmentsMatch(root, receipt({ ...query, file: digest('lib/测试 space.ts') }), entries));
		assert.ok(!await gitInputAttachmentsMatch(root, receipt({ ...query, range: [2, 10, 3, 41] }), entries));
		assert.ok(!await gitInputAttachmentsMatch(root, receipt(), [whole, { ...selection, value: { uri: file, range: new Range(2, 8, 3, 39) } }]));
		assert.ok(!await gitInputAttachmentsMatch(root, receipt(), [whole, { ...selection, value: file }]));
	});

	test('rejects an inconsistent native filesystem path cache after restoration', async () => {
		const other = file.fsPath + '.other';
		const state = { ...file.toJSON(), fsPath: other };
		const stale = URI.revive(state);
		assert.equal(stale.toString(), file.toString());
		assert.equal(stale.fsPath, other);
		assert.ok(!await gitInputAttachmentsMatch(root, receipt(), [{ ...whole, value: stale }, selection]));
	});

	test('requires the original identity, root, URI and prefix size even for a valid native location', async () => {
		for (const patch of [{ identity: 0 }, { root: 0 }, { resource: 0 }, { bytes: 11 }, { treatment: 'included' }, { line: 1 }]) {
			const saved = receipt();
			Object.assign(saved.sources[2], patch);
			assert.ok(!await gitInputAttachmentsMatch(root, saved, entries));
		}
		const duplicate = receipt();
		duplicate.sources.push(duplicate.sources[2]);
		assert.ok(!await gitInputAttachmentsMatch(root, duplicate, entries));
		assert.ok(!await gitInputAttachmentsMatch(root, receipt(), [whole, { ...selection, id: 'replaced' }]));
	});

	test('respects the original first occurrence and rejects skipped, non-file or decorated references', async () => {
		const saved = receipt();
		assert.ok(await gitInputAttachmentsMatch(root, saved, [...entries, selection]));
		const later = { ...saved, gitInputs: { ...saved.gitInputs!, versions: saved.gitInputs!.versions.slice(1) } };
		assert.ok(await gitInputAttachmentsMatch(root, later, entries));
		assert.ok(!await gitInputAttachmentsMatch(root, later, [{ ...selection, omittedState: OmittedState.Full }, selection]));
		const replaced: IChatRequestVariableEntry[] = [
			{ ...selection, omittedState: OmittedState.Full }, { ...selection, id: whole.id },
			{ ...selection, kind: 'sessionReference', value: file, whole: true },
			{ ...selection, pdfRange: { start: 1, end: 1 } },
			...[file.with({ query: 'alternate' }), file.with({ fragment: 'line' }), file.with({ authority: 'remote' }),
				URI.joinPath(root, '..', path), URI.joinPath(root, '.env')].map(uri => ({ ...selection, value: { uri, range } })),
		];
		for (const item of replaced) {
			assert.ok(!await gitInputAttachmentsMatch(root, saved, [whole, item, selection]));
		}
	});
});
