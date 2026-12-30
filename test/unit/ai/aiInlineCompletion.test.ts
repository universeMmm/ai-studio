/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { ICodeEditor } from '../../../src/vs/editor/browser/editorBrowser.js';
import { EditorOption } from '../../../src/vs/editor/common/config/editorOptions.js';
import { Position } from '../../../src/vs/editor/common/core/position.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { Selection } from '../../../src/vs/editor/common/core/selection.js';
import type { ICursorSelectionChangedEvent } from '../../../src/vs/editor/common/cursorEvents.js';
import { LanguageFeatureRegistry } from '../../../src/vs/editor/common/languageFeatureRegistry.js';
import type { InlineCompletionContext, InlineCompletions, InlineCompletionsProvider, SelectedSuggestionInfo } from '../../../src/vs/editor/common/languages.js';
import type { ITextModel } from '../../../src/vs/editor/common/model.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import type { IAICompletionService } from '../../../src/vs/platform/ai/browser/aiCompletionService.js';
import type { FileContext } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { AIInlineCompletionProvider } from '../../../src/vs/workbench/contrib/aiInlineCompletion/browser/aiInlineCompletionProvider.js';

const context: InlineCompletionContext = {
	triggerKind: 0, requestUuid: 'fixture', includeInlineCompletions: true, includeInlineEdits: true,
	selectedSuggestionInfo: undefined, requestIssuedDateTime: 0, earliestShownDateTime: 0,
};

function fixture(store: DisposableStore, uri = URI.file('/tmp/demo.ts'), text = 'const demo = \n// next') {
	const model = store.add(createTextModel(text, 'typescript', {}, uri));
	const position = new Position(1, model.getLineMaxColumn(1));
	const cursor = store.add(new Emitter<ICursorSelectionChangedEvent>());
	const switchEditor = store.add(new Emitter<void>());
	const blur = store.add(new Emitter<void>());
	const active = { model: model as ITextModel, selections: [Selection.fromPositions(position)], focused: true, enabled: true, readOnly: false, available: true };
	const editor = upcastPartial<ICodeEditor>({
		hasTextFocus: () => active.focused,
		getModel: () => active.model,
		getSelections: () => active.selections,
		getOption: ((key: EditorOption) => key === EditorOption.readOnly ? active.readOnly : { enabled: active.enabled }) as ICodeEditor['getOption'],
		onDidChangeModelContent: listener => model.onDidChangeContent(listener),
		onDidChangeCursorSelection: cursor.event,
		onDidChangeModelLanguage: model.onDidChangeLanguage,
		onDidBlurEditorText: blur.event,
		onDidChangeModel: Event.None, onDidDispose: Event.None, onDidChangeConfiguration: Event.None,
	});
	const requests: { prefix: string; suffix: string; file: FileContext; token: CancellationToken; reply: DeferredPromise<{ text: string }> }[] = [];
	const service = upcastPartial<IAICompletionService>({
		provideInlineCompletion: (prefix, suffix, file, token = CancellationToken.None) => {
			const reply = new DeferredPromise<{ text: string }>();
			requests.push({ prefix, suffix, file, token, reply });
			return reply.p; // Intentionally ignores cancellation like a delayed remote response.
		},
	});
	const dismissed: InlineCompletions[] = [];
	const provider = store.add(new AIInlineCompletionProvider(service, {
		activeEditor: () => active.available ? editor : undefined,
		onDidInvalidate: switchEditor.event,
		dismiss: (owner, list) => { assert.equal(owner, editor); dismissed.push(list); },
	}));
	const registry = new LanguageFeatureRegistry<InlineCompletionsProvider>();
	store.add(registry.register(AIInlineCompletionProvider.selector, provider));
	const ask = (token = CancellationToken.None, options = context) => provider.provideInlineCompletions(model, position, options, token);
	return { registry, model, provider, active, position, ask, requests, cursor, switchEditor, blur, dismissed };
}

suite('AI inline editor completions', () => {
	const store = new DisposableStore();
	teardown(() => store.clear());
	suiteTeardown(() => store.dispose());

	test('native selector matches only local file and untitled editors, including a dirty model with no backing file', async () => {
		for (const uri of [URI.file('/tmp/demo.ts'), URI.parse('untitled:Untitled-1'), URI.parse('untitled:/tmp/draft.ts')]) {
			const f = fixture(store, uri);
			assert.deepEqual(f.registry.all(f.model), [f.provider]);
			f.model.applyEdits([{ range: new Range(1, 7, 1, 11), text: 'edit' }]);
			const answer = f.ask();
			const request = f.requests[0];
			assert.equal(request.prefix, 'const edit = ');
			assert.equal(request.suffix, '\n// next');
			assert.equal(request.file.filePath, uri.path === 'Untitled-1' ? '' : uri.fsPath);
			assert.equal(request.file.cursorLine, 1);
			assert.equal(request.file.cursorColumn, f.position.column);
			assert.equal(request.file.content, '');
			await request.reply.complete({ text: 'makePreview(4301);' });
			const list = await answer;
			assert.ok(list);
			assert.deepEqual(list.items, [{
				insertText: 'makePreview(4301);', range: Range.fromPositions(f.position), showRange: Range.fromPositions(f.position), doNotLog: true,
			}]);
			assert.equal(list.enableForwardStability, false);
			assert.equal(list.suppressSuggestions, undefined);
			f.provider.disposeInlineCompletions(list);
			assert.equal(f.model.getValue(), 'const edit = \n// next');
		}
		const remote = fixture(store, URI.parse('vscode-remote://ssh-remote+test/root/demo.ts'));
		assert.equal(remote.registry.has(remote.model), false);
	});

	test('only a bounded neighborhood of the current buffer is captured', async () => {
		const f = fixture(store, undefined, 'PRIVATE_PREFIX' + 'a'.repeat(3000) + '\n' + 'b'.repeat(1000) + 'PRIVATE_SUFFIX');
		const answer = f.ask();
		const request = f.requests[0];
		assert.equal(request.prefix, 'a'.repeat(2048));
		assert.equal(request.suffix, '\n' + 'b'.repeat(511));
		await request.reply.complete({ text: 'newText' });
		assert.ok(await answer);
	});

	test('sensitive, nonlocal, virtual and ambiguous resources cannot request completion', async () => {
		for (const uri of [URI.file('/tmp/.env'), URI.file('/tmp/SECRET/data.ts'), URI.parse('untitled:/tmp/key.pem'),
			URI.parse('file://another/share/demo.ts'), URI.parse('file:///tmp/demo.ts?query'), URI.parse('vscode-remote://host/demo.js'),
			URI.parse('git:/tmp/demo.ts'), URI.parse('vscode-chat-code-block:/demo.ts')]) {
			const f = fixture(store, uri);
			assert.equal(await f.ask(), undefined);
			assert.equal(f.requests.length, 0);
		}
	});

	test('no request for multiple cursors, selections, read-only, disabled, inactive or unfocused editors and suggestion list previews', async () => {
		const f = fixture(store);
		for (const changes of [
			{ selections: [] }, { selections: [...f.active.selections, ...f.active.selections] },
			{ selections: [new Selection(1, 1, 1, f.position.column)] }, { selections: [new Selection(1, 3, 1, 3)] },
			{ available: false }, { focused: false }, { enabled: false }, { readOnly: true },
		]) {
			const initial = { ...f.active };
			Object.assign(f.active, changes);
			assert.equal(await f.ask(), undefined);
			Object.assign(f.active, initial);
		}
		assert.equal(await f.ask(CancellationToken.Cancelled), undefined);
		assert.equal(await f.ask(CancellationToken.None, { ...context, selectedSuggestionInfo: upcastPartial<SelectedSuggestionInfo>({ text: 'selected' }) }), undefined);
		assert.equal(await f.ask(CancellationToken.None, { ...context, includeInlineCompletions: false }), undefined);
		assert.equal(f.requests.length, 0);
	});

	test('a matching keystroke, cursor movement, loss of focus, editor switch, token cancellation or disposal invalidates the request immediately', async () => {
		for (const kind of ['typed', 'cursor', 'blur', 'switch', 'cancelled', 'disposed']) {
			const f = fixture(store);
			const source = new CancellationTokenSource();
			const pending = f.ask(source.token);
			const request = f.requests[0];
			switch (kind) {
				case 'typed': f.model.applyEdits([{ range: Range.fromPositions(f.position), text: 'm' }]); break;
				case 'cursor': f.cursor.fire(upcastPartial<ICursorSelectionChangedEvent>({})); break;
				case 'blur': f.blur.fire(); break;
				case 'switch': f.switchEditor.fire(); break;
				case 'cancelled': source.cancel(); break;
				case 'disposed': f.provider.dispose(); break;
			}
			assert.ok(request.token.isCancellationRequested, kind);
			await request.reply.complete({ text: 'makePreview()' });
			assert.equal(await pending, undefined, kind);
			source.dispose();
		}
	});

	test('a final identity check rejects silent model replacement, different cursor, new secondary cursor or focus change', async () => {
		for (const kind of ['replacement', 'cursor', 'multiple', 'focus', 'switched']) {
			const f = fixture(store);
			const pending = f.ask();
			switch (kind) {
				case 'replacement': f.active.model = store.add(createTextModel(f.model.getValue(), 'typescript', {}, f.model.uri)); break;
				case 'cursor': f.active.selections = [new Selection(1, 1, 1, 1)]; break;
				case 'multiple': f.active.selections.push(Selection.fromPositions(f.position)); break;
				case 'focus': f.active.focused = false; break;
				case 'switched': f.active.available = false; break;
			}
			await f.requests[0].reply.complete({ text: 'late' });
			assert.equal(await pending, undefined, kind);
		}
	});

	test('a superseded request cannot hide the new one, and visible completions expire on further edits', async () => {
		const f = fixture(store);
		const first = f.ask();
		const next = f.ask();
		assert.equal(f.requests[0].token.isCancellationRequested, true);
		await f.requests[0].reply.complete({ text: 'late' });
		assert.equal(await first, undefined);
		assert.equal(f.requests[1].token.isCancellationRequested, false);
		await f.requests[1].reply.complete({ text: 'makePreview()' });
		const list = await next;
		assert.ok(list);
		f.model.applyEdits([{ range: Range.fromPositions(f.position), text: 'm' }]);
		assert.deepEqual(f.dismissed, [list]);
		f.provider.disposeInlineCompletions(list);
		f.blur.fire();
		assert.equal(f.dismissed.length, 1);
		assert.equal(f.model.getLineContent(1), 'const demo = m');
	});

	test('releasing an unaccepted list does not alter the model or leave listeners active', async () => {
		const f = fixture(store);
		const version = f.model.getVersionId();
		const pending = f.ask();
		await f.requests[0].reply.complete({ text: 'preview()' });
		const list = await pending;
		assert.ok(list);
		f.provider.disposeInlineCompletions(list);
		f.switchEditor.fire();
		assert.equal(f.model.getVersionId(), version);
		assert.equal(f.dismissed.length, 0);
	});
});
