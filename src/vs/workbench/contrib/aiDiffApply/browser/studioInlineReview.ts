/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { status } from '../../../../base/browser/ui/aria/aria.js';
import type { DeferredPromise } from '../../../../base/common/async.js';
import { KeyCode } from '../../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun, type IObservable } from '../../../../base/common/observable.js';
import type { URI } from '../../../../base/common/uri.js';
import { isCodeEditor, type ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { Range } from '../../../../editor/common/core/range.js';
import type { LineRangeMapping } from '../../../../editor/common/diff/rangeMapping.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { localize } from '../../../../nls.js';
import { type TeamRequester, teamRequesterLabel } from '../../../../platform/ai/common/teamSubagents.js';
import { ContextKeyExpr, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { KeybindingWeight, KeybindingsRegistry } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';

const active = new RawContextKey<boolean>('studioInlineReviewActive', false);
const ready = new RawContextKey<boolean>('studioInlineReviewReady', false);
const pending = new WeakMap<ICodeEditor, (accepted: boolean) => void>();

// Stay below editor contributions, snippets, completion lists and custom bindings.
// Only the editor that owns the explicitly opened review receives this context.
for (const accept of [true, false]) {
	KeybindingsRegistry.registerCommandAndKeybindingRule({
		id: accept ? 'aiDiff.acceptInlineReview' : 'aiDiff.dismissInlineReview',
		primary: accept ? KeyCode.Tab : KeyCode.Escape,
		weight: KeybindingWeight.EditorCore + 1,
		when: ContextKeyExpr.and(active, EditorContextKeys.editorTextFocus, EditorContextKeys.writable,
			accept ? ready : undefined,
			accept ? EditorContextKeys.tabDoesNotMoveFocus : undefined,
			...['suggestWidgetVisible', 'inlineSuggestionVisible', 'inlineEditIsVisible', 'inSnippetMode', 'renameInputVisible'].map(key => ContextKeyExpr.not(key))),
		handler: accessor => {
			const editor = accessor.get(IEditorService).activeTextEditorControl;
			if (isCodeEditor(editor) && editor.hasTextFocus()) { pending.get(editor)?.(accept); }
		},
	});
}

/** Keep the host-issued number visible even when a connection has a long name. */
export function appendReviewRequester(parent: HTMLElement, requester: TeamRequester, store: DisposableStore): string {
	const { role, model } = requester;
	const task = teamRequesterLabel(requester);
	const label = localize('studio.review.requester', '请求方');
	const title = [task, role, model].join(' · ');
	const row = dom.append(parent, dom.$('.studio-edit-review-requester', { title }));
	dom.append(row, dom.$('span', {}, label), dom.$('strong', {}, task));
	const actor = dom.append(row, dom.$('span.studio-edit-review-actor', { role: 'group', 'aria-label': title, dir: 'ltr' }));
	dom.append(actor, dom.$('bdi', {}, role), ' · ', dom.$('bdi', {}, model));
	// Keep the host task number in place. Only clipped names need a tab stop.
	const resize = store.add(new dom.DisposableResizeObserver('studio.review.requester', () => {
		const clipped = actor.scrollWidth > actor.clientWidth;
		actor.tabIndex = clipped ? 0 : -1;
		if (clipped) { actor.setAttribute('aria-description', localize('studio.review.pan', '用左右方向键查看完整的职责和模型名。')); }
		else { actor.removeAttribute('aria-description'); }
	}, dom.getWindow(parent)));
	store.add(resize.observe(actor));
	store.add(dom.addDisposableListener(actor, 'keydown', (event: KeyboardEvent) => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) { return; }
		const step = Math.max(1, Math.floor(actor.clientWidth * 0.75));
		switch (event.key) {
			case 'Home': actor.scrollLeft = 0; break;
			case 'End': actor.scrollLeft = actor.scrollWidth; break;
			case 'ArrowLeft': actor.scrollLeft -= step; break;
			case 'ArrowRight': actor.scrollLeft += step; break;
			default: return;
		}
		event.preventDefault();
		event.stopPropagation();
	}));
	store.add(dom.addDisposableListener(actor, 'blur', () => { actor.scrollLeft = 0; }));
	return label + ' ' + title;
}

/** Only offer a complete, compact replacement in the active buffer. Multi-hunk,
 * layout-sensitive or ambiguous edits stay in the full diff viewer. */
export function inlineReviewTarget(editors: IEditorService, uri: URI, before: string, after: string, change: LineRangeMapping, teamRequester?: TeamRequester) {
	const editor = editors.activeTextEditorControl;
	if (!isCodeEditor(editor) || editor.getOption(EditorOption.readOnly) || editor.getOption(EditorOption.inDiffEditor)
		|| editor.getSelections()?.length !== 1 || !editor.getSelection()?.isEmpty() || pending.has(editor)) { return undefined; }
	const model = editor.getModel();
	if (!model || model.uri.toString() !== uri.toString() || model.getValue() !== before) { return undefined; }
	const { original, modified } = change;
	if (original.startLineNumber !== modified.startLineNumber || Math.max(original.length, modified.length) > 6) { return undefined; }
	const start = original.startLineNumber;
	const from = before.split(model.getEOL());
	const to = after.split(model.getEOL());
	const removed = from.slice(start - 1, original.endLineNumberExclusive - 1);
	const added = to.slice(start - 1, modified.endLineNumberExclusive - 1);
	const reconstructed = [...from.slice(0, start - 1), ...added, ...from.slice(original.endLineNumberExclusive - 1)];
	if (reconstructed.join(model.getEOL()) !== after || ![...removed, ...added].every(line => line.length <= 160)
		|| added.length && !added.join('').trim()) { return undefined; }
	const version = model.getVersionId();
	const available = () => editors.activeTextEditorControl === editor && editor.getModel() === model && !model.isDisposed()
		&& version === model.getVersionId() && editor.getSelections()?.length === 1 && !!editor.getSelection()?.isEmpty()
		&& !editor.getOption(EditorOption.readOnly) && !!editor.getDomNode()?.isConnected;

	return async (decision: DeferredPromise<boolean>, checking: IObservable<boolean>, signal?: AbortSignal) => {
		if (decision.isSettled) { return await decision.p && !signal?.aborted; }
		if (!available() || signal?.aborted || pending.has(editor)) { return false; }
		const store = new DisposableStore();
		// Monaco marks the whole view-zone layer aria-hidden. Use it only to
		// reserve space, and expose the controls in a matching overlay widget.
		const row = dom.$('.studio-inline-review', { role: 'group', 'aria-label': localize('studio.inline.group', '第 {0} 行的修改建议', start) });
		const overlay = { getId: () => 'studio.inlineReview', getDomNode: () => row, getPosition: () => null };
		row.style.top = '-10000px';
		const panel = dom.append(row, dom.$('.studio-inline-review-panel'));
		const requester = teamRequester && appendReviewRequester(panel, teamRequester, store);
		if (requester) { row.setAttribute('aria-label', localize('studio.inline.teamGroup', '第 {0} 行的修改建议，{1}', start, requester)); }
		const code = dom.append(panel, dom.$('pre', {}, added.length ? added.join('\n') : localize('studio.inline.delete', '删除标记的行')));
		const actions = dom.append(panel, dom.$('.studio-inline-review-actions'));
		const title = localize('studio.inline.title', '仅应用到编辑器');
		dom.append(actions, dom.$('span', {}, title));
		const reject = dom.append(actions, dom.$<HTMLButtonElement>('button', { type: 'button' }, localize('studio.inline.reject', '拒绝')));
		const accept = dom.append(actions, dom.$<HTMLButtonElement>('button.studio-inline-accept', { type: 'button' }, localize('studio.inline.accept', '接受')));
		dom.append(accept, dom.$('kbd', {}, 'Tab'));
		const line = Math.min(start, model.getLineCount());
		const position = { lineNumber: line, column: 1 };
		const decoration = editor.createDecorationsCollection(original.isEmpty ? [] : [{
			range: new Range(start, 1, original.endLineNumberExclusive - 1, 1),
			options: { description: 'studio-inline-before', isWholeLine: true, className: 'studio-inline-before' },
		}]);
		let zone: string | undefined;
		let disposed = false;
		const context = editor.invokeWithinContext(accessor => accessor.get(IContextKeyService));
		const key = active.bindTo(context);
		const canAccept = ready.bindTo(context);
		const current = () => !disposed && !signal?.aborted && available() && !!editor.getPosition()?.equals(position);
		const inView = () => {
			const rect = panel.getBoundingClientRect();
			const bounds = editor.getDomNode()?.getBoundingClientRect();
			return !!bounds && rect.width > 0 && rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
		};
		// Recheck at activation too: the panel can move between pointer down
		// and click. A clipped proposal is still pending, never a rejection.
		const eligible = (busy: boolean) => !busy && current() && inView();
		const settle = (accepted: boolean) => {
			if (accepted && !eligible(checking.get())) { return; }
			if (!decision.isSettled) { void decision.complete(accepted); }
		};
		const cancel = () => settle(false);
		const updateActions = (busy: boolean) => {
			const enabled = eligible(busy);
			if (!enabled && row.ownerDocument.activeElement === accept) { editor.focus(); }
			accept.disabled = !enabled;
			canAccept.set(enabled);
		};
		const layout = () => {
			const info = editor.getLayoutInfo();
			row.style.left = info.contentLeft + 'px';
			panel.style.width = Math.max(0, info.contentWidth - info.verticalScrollbarWidth - 12) + 'px';
			updateActions(checking.get());
		};
		try {
			pending.set(editor, settle);
			editor.setPosition(position);
			editor.setScrollLeft(0);
			editor.applyFontInfo(code);
			const lineHeight = editor.getOption(EditorOption.lineHeight);
			editor.addOverlayWidget(overlay);
			editor.changeViewZones(accessor => {
				zone = accessor.addZone({
					domNode: dom.$('div'), afterLineNumber: original.endLineNumberExclusive - 1,
					heightInPx: Math.max(1, added.length) * lineHeight + 76 + (requester ? 28 : 0),
					suppressMouseDown: true, onDomNodeTop: top => {
						if (!disposed) {
							row.style.top = top + 'px';
							layout();
						}
					},
				});
			});
			store.add(editor.onDidDispose(() => { disposed = true; cancel(); }));
			store.add(editor.onDidChangeModel(cancel));
			store.add(editor.onDidChangeModelContent(cancel));
			store.add(editor.onDidChangeConfiguration(event => {
				if (event.hasChanged(EditorOption.readOnly) && editor.getOption(EditorOption.readOnly)) { cancel(); }
			}));
			store.add(editor.onDidChangeCursorSelection(() => { if (!current()) { cancel(); } }));
			store.add(editor.onDidLayoutChange(layout));
			store.add(editor.onDidScrollChange(layout));
			store.add(editors.onDidActiveEditorChange(cancel));
			store.add(dom.addDisposableListener(accept, 'click', () => settle(true)));
			store.add(dom.addDisposableListener(reject, 'click', cancel));
			// Focus on the overlay buttons is outside editorTextFocus. Leave
			// editor shortcuts and completion precedence to the rules above.
			store.add(dom.addDisposableListener(row, 'keydown', (event: KeyboardEvent) => {
				if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
					event.preventDefault();
					event.stopPropagation();
					return;
				}
				if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
					event.preventDefault();
					event.stopPropagation();
					cancel();
				}
			}));
			key.set(true);
			store.add(autorun(reader => updateActions(checking.read(reader))));
			editor.revealLineInCenter(line);
			editor.focus();
			layout();
			store.add(dom.scheduleAtNextAnimationFrame(dom.getWindow(row), layout));
			const announcement = localize('studio.inline.a11y', '第 {0} 行有修改建议。按 Tab 接受，按 Escape 拒绝。', line);
			status(requester ? requester + '。' + announcement : announcement);
			return await decision.p && current();
		} finally {
			pending.delete(editor);
			store.dispose();
			if (!disposed) {
				const restoreFocus = row.contains(row.ownerDocument.activeElement);
				editor.removeOverlayWidget(overlay);
				if (zone) { editor.changeViewZones(accessor => accessor.removeZone(zone!)); }
				decoration.clear();
				key.reset();
				canAccept.reset();
				if (restoreFocus && editors.activeTextEditorControl === editor) { editor.focus(); }
			}
		}
	};
}
