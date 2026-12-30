/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { IStudioFileEdits, StudioEditReview } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { refreshTurnEdit, TurnAdoption } from '../../../src/vs/platform/ai/browser/turnAdoption.js';
import type { AttemptProposal } from '../../../src/vs/platform/ai/common/attemptSession.js';
import type { AIStudioIpcRenderer } from '../../../src/vs/platform/ai/common/desktopIpc.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { ToolMutationQueue } from '../../../src/vs/platform/ai/common/toolMutationQueue.js';

suite('Reviewing and adopting a checked project selection', () => {
	const globals = globalThis as typeof globalThis & { vscode?: { ipcRenderer?: AIStudioIpcRenderer } };
	const root = URI.file('/project'), path = 'src/page.ts', uri = URI.joinPath(root, path);
	const range = { path, startLine: 1, startColumn: 7, endLine: 1, endColumn: 12 };
	const before = 'const limit = 10;\r\n', after = before.replace('limit', 'count');
	const proposal = upcastPartial<AttemptProposal>({
		id: 'choice', files: [{ path, testDefinition: false, before: 'base', after: 'patch' }],
		run: upcastPartial<AttemptProposal['run']>({
			inputs: upcastPartial<AttemptProposal['run']['inputs']>({ selections: [{ ...range, delivered: 'receipt' }] }),
		}),
	});
	let previous: typeof globals.vscode, subject: TurnAdoption;
	let disk: string, identity: string, version: number, writes: number;
	let editor: { value: string; version: number } | undefined;
	let grant: boolean, checkPair: boolean, allow: boolean;
	let reviews: StudioEditReview[];
	let duringReview: () => void;
	let failure: 'late' | 'incomplete' | undefined;

	setup(async () => {
		previous = globals.vscode;
		disk = '\uFEFF' + before;
		identity = 'file';
		version = 1;
		writes = 0;
		grant = checkPair = allow = true;
		editor = failure = undefined;
		reviews = [];
		duringReview = () => {};
		const edits: IStudioFileEdits = {
			_serviceBrand: undefined, useNative: true, isDirty: () => !!editor,
			async dirtyDocument() {
				const current = editor;
				return current && {
					...current, id: 'document', uri, eol: '\r\n', isCurrent: () => current === editor,
					apply(value) { assert.equal(editor, current); editor = { version: current.version + 1, value }; },
				};
			},
			async review(request) {
				reviews.push(request);
				duringReview();
				await request.source?.validate();
				return allow;
			},
		};
		globals.vscode = { ipcRenderer: { async invoke<T>(channel: string, request: NativeFileRequest) {
			assert.equal(channel, 'vscode:ai-studio:workspaceFile');
			assert.equal(request.root, root.fsPath);
			assert.equal(request.path, path);
			if (request.operation === 'write') {
				assert.deepEqual(request.expected, { identity, version: String(version) });
				if (failure === 'late') { return { ok: false, reason: 'versionChanged' } as T; }
				writes++;
				disk = new TextDecoder('utf-8', { ignoreBOM: true }).decode(request.bytes);
				version++;
				if (failure === 'incomplete') { return { ok: false, reason: 'incomplete' } as T; }
			} else { assert.equal(request.operation, 'read'); }
			return { ok: true, bytes: new TextEncoder().encode(disk), identity, version: String(version) } as T;
		} } };
		subject = new TurnAdoption({ uri, root, path, before, signal: new AbortController().signal, current: () => grant,
			async verify() { if (!checkPair) { throw new Error(); } } }, edits, new ToolMutationQueue());
		await subject.bind();
	});
	teardown(() => { globals.vscode = previous; });

	test('a single confirmed patch preserves the BOM and line endings, and its exact undo is single-use', async () => {
		assert.equal(await subject.status(), 'current');
		assert.equal(await subject.apply(proposal, after, false), 'applied');
		assert.equal(disk, '\uFEFF' + after);
		assert.equal(reviews.length, 0);
		assert.equal(await subject.undo({ ...proposal, id: 'other' }), 'conflict');
		assert.equal(await subject.undo(proposal), 'undone');
		assert.equal(disk, '\uFEFF' + before);
		assert.equal(await subject.undo(proposal), 'conflict');
		assert.equal(writes, 2);
	});

	test('rebases only a unique unchanged selection and rejects edits to surrounding code', () => {
		const apply = (value: string) => refreshTurnEdit(before, after, range, value);
		assert.equal(apply('// notes\r\n' + before), '// notes\r\n' + after);
		for (const value of [after, before + before, '', '\0' + before, 'x'.repeat(65536) + before]) { assert.equal(apply(value), undefined); }
		assert.equal(refreshTurnEdit(before, 'unexpected\n' + after, range, before), undefined);
		assert.equal(refreshTurnEdit(before, after + 'extra', range, before), undefined);
	});

	test('later saved changes require a new diff and cannot be lost to undo', async () => {
		disk = '// user\r\n' + before;
		version++;
		assert.equal(await subject.status(), 'changed');
		allow = false;
		assert.equal(await subject.apply(proposal, after, false), 'conflict');
		assert.equal(writes, 0);
		assert.deepEqual([reviews[0].dirty, reviews[0].refreshed, reviews[0].before, reviews[0].after], [false, true, disk, '// user\r\n' + after]);
		allow = true;
		assert.equal(await subject.apply(proposal, after, true), 'applied');
		assert.equal(disk, '// user\r\n' + after);
		version++;
		assert.equal(await subject.undo(proposal), 'conflict');
		assert.equal(writes, 1);
	});

	test('an editor-only refresh survives a second draft change and never touches disk', async () => {
		editor = { value: before + '// draft', version: 1 };
		duringReview = () => { if (reviews.length === 1) { editor = { value: before + '// latest', version: 2 }; } };
		assert.equal(await subject.status(), 'dirty');
		assert.equal(await subject.apply(proposal, after, true), 'applied');
		assert.deepEqual(reviews.map(r => [r.dirty, r.refreshed, r.before]), [[true, true, before + '// draft'], [true, true, before + '// latest']]);
		assert.equal(editor.value, after + '// latest');
		assert.equal(await subject.undo(proposal), 'undone');
		assert.equal(editor.value, before + '// latest');
		assert.equal(writes, 0);
		assert.equal(disk, '\uFEFF' + before);
	});

	test('a different identity, revoked grant, edited other copy or late disk conflict cannot be confirmed away', async () => {
		identity = 'replacement';
		assert.equal(await subject.apply(proposal, after, true), 'conflict');
		identity = 'file';
		grant = false;
		assert.equal(await subject.apply(proposal, after, true), 'conflict');
		grant = true;
		checkPair = false;
		assert.equal(await subject.apply(proposal, after, false), 'conflict');
		checkPair = true;
		failure = 'late';
		assert.equal(await subject.apply(proposal, after, false), 'conflict');
		assert.deepEqual([writes, reviews.length], [0, 0]);
		failure = 'incomplete';
		assert.equal(await subject.apply(proposal, after, false), 'incomplete');
		assert.equal(await subject.undo(proposal), 'conflict');
	});
});
