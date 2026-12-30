/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import type { IObservable } from '../../../../../base/common/observable.js';

export interface TeamDraft { readonly session: string; readonly text: string }

interface EditWidget {
	readonly viewModel?: { readonly sessionResource: { toString(): string }; readonly editing?: { readonly id: string; readonly pendingKind?: unknown } };
	readonly inputEditor: {
		getModel(): { getVersionId(): number; isDisposed(): boolean } | null;
		readonly onDidChangeModel: Event<unknown>;
		readonly onDidDispose: Event<void>;
	};
	readonly input: { readonly onDidChangeCurrentChatMode: Event<void>; readonly selectedLanguageModel: IObservable<unknown> };
	readonly attachmentModel: { readonly onDidChange: Event<unknown> };
	readonly onDidChangeViewModel: Event<unknown>;
	readonly onDidChangeActiveInputEditor: Event<void>;
	readonly onDidAcceptInput: Event<void>;
	getInput(): string;
	acceptInput(): Promise<unknown>;
}

const editing = new WeakMap<EditWidget, DisposableStore>();

/** Remove the gesture from circulation while the user confirms undoing edits.
 * Only the original action can return it, synchronously, to acceptInput. */
export function holdTeamEdit<T extends EditWidget>(widget: T, pending: WeakMap<T, TeamDraft>, modelChanges: () => Event<void>) {
	const draft = pending.get(widget);
	if (!draft) { return; }
	pending.delete(widget);
	editing.get(widget)?.dispose();
	const store = new DisposableStore();
	editing.set(widget, store);
	const dispose = () => {
		if (editing.get(widget) === store) { editing.delete(widget); }
		store.dispose();
	};
	const view = widget.viewModel;
	const request = view?.editing;
	const editor = widget.inputEditor;
	const model = editor.getModel();
	const version = model?.getVersionId();
	const input = widget.input;
	store.add(widget.onDidChangeViewModel(dispose));
	store.add(widget.onDidChangeActiveInputEditor(dispose));
	store.add(widget.onDidAcceptInput(dispose));
	store.add(editor.onDidChangeModel(dispose));
	store.add(editor.onDidDispose(dispose));
	store.add(widget.attachmentModel.onDidChange(dispose));
	store.add(input.onDidChangeCurrentChatMode(dispose));
	store.add(Event.fromObservableLight(input.selectedLanguageModel)(dispose));
	store.add(modelChanges()(dispose));
	const current = () => !store.isDisposed && !pending.has(widget)
		&& !!view && view === widget.viewModel && view.sessionResource.toString() === draft.session
		&& !!request && view.editing === request && request.pendingKind === undefined
		&& !!model && !model.isDisposed() && widget.inputEditor === editor && editor.getModel() === model
		&& model.getVersionId() === version && widget.getInput().trim() === draft.text;
	return {
		current, dispose,
		submit() {
			if (!current()) { return; }
			dispose();
			pending.set(widget, draft);
			try {
				void widget.acceptInput();
			} finally {
				if (pending.get(widget) === draft) { pending.delete(widget); }
			}
		},
	};
}
