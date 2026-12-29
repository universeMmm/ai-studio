/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import type { InputSource } from '../../../src/vs/platform/ai/common/inputRecord.js';
import type { IFileContent } from '../../../src/vs/platform/files/common/files.js';
import { MAX_TEXT_BYTES, resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { OmittedState, toFileVariableEntry, toPromptTextVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { canEditStudioFileSelection, describeStudioDraft, draftBudgetTitle, fileSelectionTarget, inspectFileSelection, isReadOnlyStudioSource, remainingFileSourceNotice, resolveSelectionPath, reviseFileSelection } from '../../../src/vs/workbench/contrib/chat/common/attachments/studioFileSelection.js';

const uri = URI.file('/project-a/note.ts');
const other = URI.file('/project-b/note.ts');

suite('Studio draft source preview', () => {
	type Inputs = Parameters<typeof resolveStudioAttachments>;
	async function previewStudioDraft(entries: Inputs[0], files: Inputs[1], token: CancellationToken, models?: Inputs[3]) {
		const sources: InputSource[] = [];
		await resolveStudioAttachments(entries, files, token, models, undefined, source => sources.push(source));
		return describeStudioDraft(entries, MAX_TEXT_BYTES, sources);
	}
	const unavailable = { realpath: async (resource: URI) => resource, readFile: async () => { throw new Error('Unavailable'); } };
	const paste = (id: string, code: string) => ({ kind: 'paste' as const, id, name: id, value: '', code, language: 'text', pastedLines: '1', fileName: '', copiedFrom: undefined });

	test('shows both limits and counts only the retained UTF-8 bytes in attachment order', async () => {
		assert.match(draftBudgetTitle(MAX_TEXT_BYTES), /24 KiB.*48 KiB/);
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
		const preview = await previewStudioDraft([
			paste('first', '中'.repeat(8193)), { kind: 'image', id: 'image', name: 'image', value: png },
			paste('second', 'z'.repeat(24 * 1024)), paste('third', 'private draft body'),
		], unavailable, CancellationToken.None);
		assert.match(preview.total!, /48 KiB/);
		assert.match(preview.rows[0].label, /预计截断.*24 KiB/);
		assert.match(preview.rows[1].label, /预计加入 8 字节/);
		assert.match(preview.rows[2].label, /预计加入 24 KiB/);
		assert.match(preview.rows[3].label, /未加入.*额度已满/);
		assert.deepStrictEqual(preview.rows.map(row => row.warning), [true, false, false, true]);
		assert.doesNotMatch(JSON.stringify(preview), /private draft body|中|已发送/);
		const partial = await previewStudioDraft([
			paste('first', 'a'.repeat(24 * 1024)), paste('second', 'b'.repeat(24 * 1024 - 2)), paste('third', '中'),
		], unavailable, CancellationToken.None);
		assert.match(partial.rows[2].label, /未加入.*仅余 2 字节/);
	});

	test('previews the large file and then only the selected text from the unsaved editor', async () => {
		const text = '12345678\r\n'.repeat(3000) + 'private fixture text ends !!!';
		assert.equal(VSBuffer.fromString(text).byteLength, 30_029);
		let reads = 0;
		const files = { realpath: unavailable.realpath, readFile: async () => {
			reads++;
			return upcastPartial<IFileContent>({ value: VSBuffer.fromString(text) });
		} };
		const full = await previewStudioDraft([toFileVariableEntry(uri)], files, CancellationToken.None);
		assert.match(full.rows[0].label, /预计截断.*24 KiB/);
		const model = createTextModel(text, null, {}, uri);
		try {
			model.setValue(text.replace('private', '选区'));
			const selection = toFileVariableEntry(uri, new Range(3001, 1, 3001, 3));
			const chosen = await previewStudioDraft([selection], files, CancellationToken.None, { getModel: () => model });
			assert.equal(chosen.rows[0].warning, false);
			assert.match(chosen.rows[0].label, /预计加入 6 字节/);
			assert.doesNotMatch(JSON.stringify(chosen), /选区|private|project-a|note.ts|已发送/);
			model.setValue('short');
			const stale = await previewStudioDraft([selection], files, CancellationToken.None, { getModel: () => model });
			assert.match(stale.rows[0].label, /未加入.*选区/);
			assert.equal(reads, 1);
		} finally { model.dispose(); }
	});

	test('separates read-only automatic references from explicit files, omitted entries and path-only directories', async () => {
		const automatic = { ...toFileVariableEntry(uri), id: 'rule', kind: 'promptFile' as const, value: uri, modelDescription: '', isRoot: true, automaticallyAdded: true };
		const reference = { ...automatic, id: 'indirect', isRoot: false, automaticallyAdded: false };
		const instructions = toPromptTextVariableEntry('private rule', true);
		const file = toFileVariableEntry(uri);
		for (const entry of [automatic, reference, instructions, { ...file, range: { start: 0, endExclusive: 2 } }]) {
			assert.equal(isReadOnlyStudioSource(entry), true);
		}
		assert.equal(isReadOnlyStudioSource({ ...automatic, automaticallyAdded: false }), false);
		assert.equal(isReadOnlyStudioSource(file), false);
		const preview = await previewStudioDraft([automatic, reference, instructions, file,
			{ ...file, id: 'omitted', omittedState: OmittedState.Full },
			{ ...file, id: 'folder', kind: 'directory', value: URI.file('/project-a') },
		], unavailable, CancellationToken.None);
		assert.equal(preview.total, undefined);
		assert.deepStrictEqual(preview.rows.map(row => row.warning), [false, false, false, true, true, false]);
		assert.match(preview.rows[0].label, /请求时核对/);
		assert.match(preview.rows[3].label, /未加入.*检查/);
		assert.match(preview.rows[4].label, /未加入.*重新选择/);
		assert.equal(preview.rows[5].label, '仅路径');
		assert.doesNotMatch(JSON.stringify(preview), /private rule|已发送|预计加入/);
	});

	test('reports inaccessible or unsupported entries and stops when the picker closes', async () => {
		const file = toFileVariableEntry(URI.file('/project/.env'));
		const preview = await previewStudioDraft([file, { ...file, id: 'other', kind: 'generic' }], unavailable, CancellationToken.None);
		assert.match(preview.rows[0].label, /未加入/);
		assert.match(preview.rows[1].label, /未加入.*不支持/);
		assert.doesNotMatch(JSON.stringify(preview), /\.env|project/);
		const failed = describeStudioDraft([file], MAX_TEXT_BYTES, undefined);
		assert.equal(failed.rows[0].warning, true);
		assert.match(failed.rows[0].label, /暂时无法核对/);
		await assert.rejects(previewStudioDraft([file], unavailable, CancellationToken.Cancelled));
	});
});

suite('Studio attachment removal explanations', () => {
	const removed = toFileVariableEntry(uri);
	const range = new Range(3, 1, 4, 5);
	const selection = toFileVariableEntry(uri, range);

	test('describes only the known remaining editor fields, without claiming a search or send', () => {
		const path = remainingFileSourceNotice(removed, [], { uri, hasSelection: false });
		const selected = remainingFileSourceNotice(selection, [], { uri, hasSelection: true });
		assert.match(path!, /活动编辑器.*路径和光标/);
		assert.doesNotMatch(path!, /选区|其他附件/);
		assert.match(selected!, /活动编辑器.*选区前 200/);
		assert.doesNotMatch(path! + selected!, /检索|命中|已发送|project-a|note.ts/);
	});

	test('identifies another attachment and an active editor independently or together', () => {
		const attachmentOnly = remainingFileSourceNotice(removed, [selection], { uri: other, hasSelection: true });
		assert.match(attachmentOnly!, /其他附件.*同一文件/);
		assert.doesNotMatch(attachmentOnly!, /编辑器/);
		const both = remainingFileSourceNotice(selection, [removed], { uri, hasSelection: true });
		assert.match(both!, /其他附件.*活动编辑器/);
		assert.doesNotMatch(both!, /已发送|检索|命中/);
		const copied = { kind: 'paste' as const, id: 'copy', name: 'copy', value: '', code: 'private text', language: 'typescript', pastedLines: '2', fileName: 'note.ts', copiedFrom: { uri, range } };
		assert.match(remainingFileSourceNotice(removed, [copied])!, /其他附件/);
		assert.doesNotMatch(remainingFileSourceNotice(copied, [removed])!, /private text/);
	});

	test('stays silent for unrelated roots, folders, omitted or automatic entries, non-local and protected resources', () => {
		const reference = { ...selection, id: 'reference', kind: 'promptFile' as const, value: uri, modelDescription: '', isRoot: true, automaticallyAdded: true };
		assert.strictEqual(remainingFileSourceNotice(removed, [
			{ ...selection, omittedState: OmittedState.Full }, { ...selection, kind: 'directory', value: URI.file('/project-a') },
			{ ...selection, kind: 'generic', value: uri }, toFileVariableEntry(other), reference,
		], { uri: other, hasSelection: true }), undefined);
		assert.match(remainingFileSourceNotice(removed, [{ ...reference, automaticallyAdded: false }])!, /其他附件/);
		assert.strictEqual(remainingFileSourceNotice(removed, [], { uri: uri.with({ scheme: 'remote' }), hasSelection: true }), undefined);
		for (const resource of [URI.file('/repo/.env'), URI.parse('remote://other/repo/a')]) {
			assert.strictEqual(remainingFileSourceNotice(toFileVariableEntry(resource), [toFileVariableEntry(resource, range)], { uri: resource, hasSelection: true }), undefined);
		}
		assert.strictEqual(remainingFileSourceNotice(removed, []), undefined);
	});
});

suite('Studio draft file selections', () => {
	test('only standalone explicit local text attachments are editable', () => {
		const entry = toFileVariableEntry(uri);
		const range = new Range(2, 1, 2, 10);
		assert.strictEqual(canEditStudioFileSelection(entry), true);
		assert.deepStrictEqual(fileSelectionTarget(toFileVariableEntry(uri, range)), { uri, range });
		assert.strictEqual(canEditStudioFileSelection({ ...entry, range: { start: 0, endExclusive: 3 } }), false);
		assert.strictEqual(canEditStudioFileSelection({ ...entry, omittedState: OmittedState.Full }), false);
		assert.strictEqual(canEditStudioFileSelection({ ...entry, kind: 'directory' }), false);
		assert.strictEqual(canEditStudioFileSelection({ ...entry, kind: 'promptFile', value: uri, automaticallyAdded: true, isRoot: true, modelDescription: '' }), false);
		for (const path of ['/repo/config/.env', '/repo/.git/HEAD', '/doc.pdf', '/image.png']) {
			assert.strictEqual(canEditStudioFileSelection(toFileVariableEntry(URI.file(path))), false);
		}
		assert.strictEqual(canEditStudioFileSelection(toFileVariableEntry(URI.parse('remote://a/note.ts'))), false);
	});

	test('rejects protected aliases and non-local real paths before resolving editor contents', async () => {
		let calls = 0;
		const files = { realpath: async () => { calls++; return URI.file('/repo/.env'); } };
		assert.strictEqual(await resolveSelectionPath(files, URI.file('/repo/.env')), undefined);
		assert.strictEqual(calls, 0);
		assert.strictEqual(await resolveSelectionPath(files, uri), undefined);
		assert.strictEqual(calls, 1);
		assert.strictEqual(await resolveSelectionPath({ realpath: async () => URI.parse('remote://a/file') }, uri), undefined);
	});

	test('revises a stale range with an unsaved selection in the intended workspace root', async () => {
		const model = createTextModel('old', null, {}, uri);
		try {
			model.setValue('left\r\n'.repeat(3000) + '😀未保存内容right');
			const entry = toFileVariableEntry(uri, new Range(4000, 1, 4000, 3));
			const otherEntry = toFileVariableEntry(other);
			assert.strictEqual(inspectFileSelection(model, fileSelectionTarget(entry)?.range), 'invalid');
			const selection = new Range(3001, 3, 3001, 8);
			const draft = [entry, otherEntry];
			const version = model.getVersionId();
			assert.strictEqual(reviseFileSelection(otherEntry, draft, other, model, version, selection), undefined);
			const replacement = reviseFileSelection(entry, draft, uri, model, version, selection);
			assert.ok(replacement && replacement !== 'duplicate');
			assert.deepStrictEqual(replacement, toFileVariableEntry(uri, selection));
			assert.ok(!JSON.stringify(replacement).includes('未保存'));
			const result = await resolveStudioAttachments([replacement], {
				realpath: async resource => resource, readFile: async () => { throw new Error('No disk fallback'); }
			}, CancellationToken.None, { getModel: resource => resource.toString() === uri.toString() ? model : null });
			assert.ok(result.text.endsWith('\n未保存内容'));
			assert.doesNotMatch(result.text, /left|right|😀|project-b/);
			assert.deepStrictEqual(result.warnings, []);
		} finally { model.dispose(); }
	});

	test('rejects removed entries, duplicate ranges, changed models and invalid coordinates', () => {
		const model = createTextModel('😀abc', null, {}, uri);
		try {
			const version = model.getVersionId();
			const entry = toFileVariableEntry(uri);
			const range = new Range(1, 3, 1, 5);
			assert.strictEqual(reviseFileSelection(entry, [], uri, model, version, range), undefined);
			assert.strictEqual(reviseFileSelection(entry, [entry, toFileVariableEntry(uri, range)], uri, model, version, range), 'duplicate');
			assert.strictEqual(inspectFileSelection(model, new Range(1, 1, 1, 2)), 'invalid');
			assert.strictEqual(inspectFileSelection(model, new Range(1, 2, 1, 3)), 'invalid');
			assert.strictEqual(inspectFileSelection(model, new Range(1, 3, 1, 3)), 'empty');
			assert.strictEqual(inspectFileSelection(model, new Range(1, 3, 1, 100)), 'invalid');
			assert.strictEqual(inspectFileSelection(model, { startLineNumber: 1, startColumn: 5, endLineNumber: 1, endColumn: 3 }), 'invalid');
			model.setValue('changed');
			assert.strictEqual(reviseFileSelection(entry, [entry], uri, model, version, range), undefined);
		} finally { model.dispose(); }
	});

	test('enforces the same byte bound as send, including CRLF, multibyte characters and large lines', () => {
		const model = createTextModel('中'.repeat(8193) + '\r\n' + 'z'.repeat(250_000) + '\r\n' + '\0binary', null, {}, uri);
		try {
			assert.strictEqual(inspectFileSelection(model, new Range(1, 1, 1, 8193)), 'valid');
			assert.strictEqual(inspectFileSelection(model, new Range(1, 1, 1, 8194)), 'overBudget');
			assert.strictEqual(inspectFileSelection(model, new Range(1, 2, 2, 1)), 'overBudget');
			assert.strictEqual(inspectFileSelection(model, new Range(2, 1, 2, 250001)), 'overBudget');
			assert.strictEqual(inspectFileSelection(model, new Range(3, 1, 3, 5)), 'binary');
		} finally { model.dispose(); }
	});
});
