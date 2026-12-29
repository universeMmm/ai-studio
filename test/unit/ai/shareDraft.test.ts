/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { isCancellationError } from '../../../src/vs/base/common/errors.js';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { InputRecorder } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { deletedShareSource } from '../../../src/vs/platform/ai/common/shareDocument.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { StudioShareSelection } from '../../../src/vs/workbench/contrib/aiChat/browser/studioShareDraft.js';
import { attachmentChoices } from '../../../src/vs/workbench/contrib/aiChat/browser/studioShareInputs.js';
import { toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';

const current = URI.parse('session:/a');
const peer = URI.parse('session:/b');
const folder = URI.file('/exports');
const target = URI.joinPath(folder, 'selected.html');
const token = CancellationToken.None;
const ignore = () => { };

suite('Offline share selection and save', () => {
	const disposables = new DisposableStore();
	teardown(() => disposables.clear());

	function fixture() {
		const entries = new Map<string, VSBuffer>();
		const deleted = new Set<string>();
		const changed = disposables.add(new Emitter<void>());
		const hooks = { onMove: ignore, onRead: ignore };
		const files = {
			realpath: async (uri: URI) => uri,
			exists: async (uri: URI) => entries.has(uri.path),
			createFile: async (uri: URI, value: VSBuffer, options: { overwrite: boolean }) => {
				assert.equal(options.overwrite, false);
				assert.ok(!entries.has(uri.path));
				entries.set(uri.path, value);
			},
			readFile: async (uri: URI) => { hooks.onRead(); return { value: entries.get(uri.path)! }; },
			move: async (from: URI, to: URI, overwrite: boolean) => {
				assert.equal(overwrite, false);
				assert.ok(!entries.has(to.path));
				const value = entries.get(from.path)!;
				entries.set(to.path, value);
				entries.delete(from.path);
				hooks.onMove();
				return { size: value.byteLength, etag: 'original' };
			},
			stat: async () => ({ etag: 'original' }),
			del: async (uri: URI) => { entries.delete(uri.path); },
		};
		const chat = {
			onDidDisposeSession: changed.event,
			isLocalSessionDeleted: (resource: URI) => deleted.has(resource.path),
		};
		const dialogs = { defaultFilePath: async () => folder, showSaveDialog: async () => target };
		type Inputs = ConstructorParameters<typeof StudioShareSelection>;
		const draft = disposables.add(new StudioShareSelection(current, chat as unknown as Inputs[1], files as unknown as Inputs[2], dialogs as unknown as Inputs[3]));
		draft.addTurn(1, [{ kind: 'answer', label: '回答', text: '原有回答', selected: true }]);
		return { draft, entries, hooks, remove(resource: URI) { deleted.add(resource.path); changed.fire(); } };
	}

	test('PDF preview and export reject equal-size substitutions of the source or selected page under the same etag', async () => {
		const { draft, entries } = fixture();
		const root = URI.file('/project');
		const uri = URI.joinPath(root, 'ledger.pdf');
		const range = { start: 2, end: 2 };
		const entry = { ...toFileVariableEntry(uri), pdfRange: range };
		const original = { file: '%PDF-1.7\nRAW_A', page: 'PAGE_A' };
		const live = { ...original };
		const receipt = { range, total: 3, pages: [{ page: 2, state: 'text' }] };
		const invoke = async () => ({ receipt, text: [live.page] });
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
		try {
			type Args = Parameters<typeof attachmentChoices>;
			const host = {
				files: {
					realpath: async (file: URI) => file,
					readFile: async () => ({ value: VSBuffer.fromString(live.file), etag: 'same' }),
				},
				copies: { isDirty: () => false }, models: { getModel: () => null },
				workspace: { getWorkspaceFolder: () => ({ uri: root }) },
			} as unknown as Args[2];
			const recorder = new InputRecorder('session', 'turn');
			await resolveStudioAttachments([entry], host.files, token, { getModel: () => null, isDirty: () => false }, undefined,
				source => recorder.source({ ...source, root: hash(root.toString()), resource: hash(uri.toString()) }));
			assert.match(recorder.data.sources[0].pdfVersion!, /^[0-9a-f]{64}$/);
			const request = { variableData: { variables: [entry] } } as unknown as Args[0];
			draft.addTurn(1, attachmentChoices(request, recorder.data, host));
			const select = (selected: boolean) => draft.setSelected('item-2', selected, token);
			assert.equal(draft.items[1].text, '');
			for (const replacement of [{ file: '%PDF-1.7\nRAW_B' }, { page: 'PAGE_B' }]) {
				await select(true);
				assert.equal(draft.items[1].text, '[第 2 页]\nPAGE_A');
				Object.assign(live, replacement);
				await assert.rejects(draft.save('html', token, ignore), /版本已变化/);
				assert.equal(entries.size, 0);
				await select(false);
				await assert.rejects(select(true), /版本已变化/);
				assert.equal(draft.items[1].selected, false);
				assert.equal(draft.items[1].text, '');
				assert.doesNotMatch(JSON.stringify(draft.items), /PAGE_B|RAW_/);
				Object.assign(live, original);
			}
			await select(true);
			await draft.save('html', token, ignore);
			const html = entries.get(target.path)!.toString();
			assert.match(html, /PAGE_A/);
			assert.doesNotMatch(html, /PAGE_B|RAW_/);
		} finally {
			if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});

	test('a source deleted while loading cannot reappear, including after a new save', async () => {
		const { draft, remove, entries } = fixture();
		let loads = 0;
		draft.addTurn(2, [{
			kind: 'reference', label: '会话引用', resource: peer, source: '乙工作区',
			load: async () => { loads++; return { text: 'PRIVATE_BODY' }; },
		}]);
		assert.equal(loads, 0);
		await draft.setSelected('item-2', true, token);
		assert.equal(draft.items[1].text, 'PRIVATE_BODY');
		await draft.setSelected('item-2', false, token);
		assert.equal(draft.items[1].text, '');
		const loading = draft.setSelected('item-2', true, token);
		remove(peer);
		await loading;
		assert.equal(draft.items[1].source, deletedShareSource);
		assert.equal(draft.items[1].selected, false);
		await draft.save('html', token, ignore);
		const html = entries.get(target.path)!.toString();
		assert.match(html, /来源已删除/);
		assert.match(html, /原有回答/);
		assert.doesNotMatch(html, /PRIVATE_BODY|乙工作区/);
	});

	test('deleting a source during the second verification revokes the staged file', async () => {
		const { draft, remove, entries } = fixture();
		let checks = 0;
		draft.addTurn(2, [{
			kind: 'reference', label: '会话引用', resource: peer, source: '乙', text: 'PRIVATE', selected: true,
			verify: async () => { if (++checks === 2) { remove(peer); } },
		}]);
		await assert.rejects(draft.save('html', token, ignore), /重新保存/);
		assert.equal(entries.size, 0);
		assert.equal(checks, 2);
		await draft.save('html', token, ignore);
		assert.doesNotMatch(entries.get(target.path)!.toString(), /PRIVATE/);
	});

	test('never overwrites existing output and never leaves a temporary file after cancellation', async () => {
		const { draft, entries } = fixture();
		entries.set(target.path, VSBuffer.fromString('original'));
		await assert.rejects(draft.save('html', token, ignore), /不会被覆盖/);
		assert.equal(entries.get(target.path)!.toString(), 'original');
		entries.clear();
		const cancel = disposables.add(new CancellationTokenSource());
		await assert.rejects(draft.save('html', cancel.token, phase => {
			if (phase === 'verifying') { cancel.cancel(); }
		}), isCancellationError);
		assert.equal(entries.size, 0);
		await draft.save('html', token, ignore);
		assert.deepEqual([...entries.keys()], [target.path]);
	});

	test('a late cancellation removes only the unchanged result', async () => {
		for (const replaced of [false, true]) {
			const { draft, hooks, entries } = fixture();
			const cancel = disposables.add(new CancellationTokenSource());
			hooks.onMove = () => {
				cancel.cancel();
				if (replaced) { entries.set(target.path, VSBuffer.fromString('newer')); }
			};
			await assert.rejects(draft.save('html', cancel.token, ignore), isCancellationError);
			assert.deepEqual([...entries.values()].map(value => value.toString()), replaced ? ['newer'] : []);
		}
	});

	test('reopening is required if the active session is removed while checking the saved bytes', async () => {
		const { draft, remove, hooks, entries } = fixture();
		hooks.onRead = () => remove(current);
		await assert.rejects(draft.save('html', token, ignore), /重新打开/);
		assert.equal(entries.size, 0);
		assert.equal(draft.items.length, 0);
	});
});
