/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { observableValue } from '../../../src/vs/base/common/observable.js';
import { holdTeamEdit, type TeamDraft } from '../../../src/vs/workbench/contrib/chat/browser/widget/studioTeamEdit.js';

suite('Team submission when editing a previous request', () => {
	let lifetime: DisposableStore;
	setup(() => { lifetime = new DisposableStore(); });
	teardown(() => lifetime.dispose());

	function fixture() {
		const changed = lifetime.add(new Emitter<void>());
		const switched = lifetime.add(new Emitter<void>());
		const selected = observableValue<string | undefined>('primary', undefined);
		const draft = { session: 'chat:/one', text: '[@A] 测试' };
		const state = {
			version: 1, text: draft.text, session: draft.session, editing: { id: 'old', pendingKind: undefined as string | undefined },
		};
		const model = { getVersionId: () => state.version, isDisposed: () => false };
		const submissions: (TeamDraft | undefined)[] = [];
		const widget = {
			viewModel: {
				get sessionResource() { return state.session; },
				get editing() { return state.editing; },
			},
			getInput: () => state.text,
			inputEditor: { getModel: () => model, onDidChangeModel: switched.event, onDidDispose: Event.None },
			input: { selectedLanguageModel: selected, onDidChangeCurrentChatMode: Event.None },
			attachmentModel: { onDidChange: Event.None },
			onDidChangeViewModel: Event.None, onDidChangeActiveInputEditor: Event.None, onDidAcceptInput: Event.None,
			async acceptInput(): Promise<void> { submissions.push(pending.get(widget)); },
		};
		const pending = new WeakMap<typeof widget, TeamDraft>();
		const hold = () => {
			pending.set(widget, draft);
			return lifetime.add(holdTeamEdit(widget, pending, () => changed.event)!);
		};
		return { widget, pending, draft, hold, state, changed, switched, selected, submissions };
	}

	test('keeps the gesture private across confirmation and snapshot restore, then returns it synchronously once', async () => {
		const f = fixture();
		const edit = f.hold();
		assert.strictEqual(f.pending.has(f.widget), false);
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.ok(edit.current());
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.strictEqual(f.pending.has(f.widget), false);
		edit.submit();
		edit.submit();
		assert.deepStrictEqual(f.submissions, [f.draft]);
		assert.strictEqual(f.pending.has(f.widget), false);
		assert.strictEqual(f.changed.hasListeners(), false);
	});

	test('does not convert an edited queued item into a foreground grant', () => {
		const f = fixture();
		f.state.editing = { id: 'queued', pendingKind: 'queued' };
		const edit = f.hold();
		assert.strictEqual(edit.current(), false);
		edit.submit();
		assert.deepStrictEqual(f.submissions, []);
		assert.strictEqual(f.pending.has(f.widget), false);
	});

	test('no gesture, cancelled confirmation and a superseded edit grant no permission', () => {
		const f = fixture();
		assert.strictEqual(holdTeamEdit(f.widget, f.pending, () => assert.fail()), undefined);
		const first = f.hold();
		const second = f.hold();
		first.submit();
		assert.ok(second.current());
		second.dispose();
		second.submit();
		assert.strictEqual(f.pending.has(f.widget), false);
		assert.deepStrictEqual(f.submissions, []);
		assert.strictEqual(f.changed.hasListeners(), false);
	});

	test('blocks changes to the draft, session, editing target, queue, text model or model providers', () => {
		const changes: ((f: ReturnType<typeof fixture>) => void)[] = [
			f => { f.state.version += 2; }, // Typing and undoing restores the text but not the version.
			f => { f.state.text += ' changed'; },
			f => { f.state.session = 'chat:/other'; },
			f => { f.state.editing = { id: 'other', pendingKind: undefined }; },
			f => { f.state.editing.pendingKind = 'queued'; },
			f => { f.switched.fire(); }, // Editor model replaced and restored.
			f => { f.changed.fire(); },
			f => {
				f.selected.set('different', undefined);
				f.selected.set(undefined, undefined);
			},
		];
		for (const change of changes) {
			const f = fixture();
			const edit = f.hold();
			change(f);
			assert.strictEqual(edit.current(), false, change.toString());
			edit.submit();
			assert.deepStrictEqual(f.submissions, []);
			assert.strictEqual(f.pending.has(f.widget), false);
		}
	});
});
