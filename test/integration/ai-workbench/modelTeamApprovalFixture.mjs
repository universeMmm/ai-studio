/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createEditorServices } from '../../../src/vs/workbench/test/browser/componentFixtures/fixtureUtils.js';
import { installStudioTheme } from './studioComponentTheme.mjs';
import { CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { CodeEditorWidget } from '../../../src/vs/editor/browser/widget/codeEditor/codeEditorWidget.js';
import { IDiffProviderFactoryService } from '../../../src/vs/editor/browser/widget/diffEditor/diffProviderFactoryService.js';
import { linesDiffComputers } from '../../../src/vs/editor/common/diff/linesDiffComputers.js';
import { IModelService } from '../../../src/vs/editor/common/services/model.js';
import { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkbenchLayoutService } from '../../../src/vs/workbench/services/layout/browser/layoutService.js';
import { IEditorService } from '../../../src/vs/workbench/services/editor/common/editorService.js';
import { IChatWidgetService } from '../../../src/vs/workbench/contrib/chat/browser/chat.js';
import { confirmStudioDelete, confirmStudioRule } from '../../../src/vs/workbench/contrib/aiChat/browser/studioDeleteApproval.js';
import { reviewStudioEdit } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/studioEditReview.js';

// DiffEditorWidget uses the editor's real line differ in-process here. No
// workers, project files or running chat sessions are needed for a decision.
export async function mountApproval(state, { dark, contrast, kind, rule, teamRequester, zoom = 1 }) {
	const { root, store } = state;
	const colorTheme = await installStudioTheme(root, store, dark, contrast);
	root.style.cssText = 'background: var(--vscode-editor-background); color: var(--vscode-foreground); position: relative;';
	root.style.zoom = zoom;
	root.style.height = 100 / zoom + 'vh';
	const folder = URI.file('/project');
	const uri = URI.joinPath(folder, 'src', 'login.ts');
	const before = 'export function allow(attempts: number) {\n    return attempts <= 10;\n}\n';
	const after = before.replace('<= 10', '< 10');
	const session = URI.parse('fixture:team');
	const response = { isComplete: false };
	const viewModel = { sessionResource: session, model: { lastRequest: { id: 'request', response }, onDidChange: Event.None } };
	const anchor = root.appendChild(document.createElement('div'));
	const widget = {
		domNode: root, viewModel, onDidHide: Event.None, onDidChangeViewModel: Event.None,
		inputPart: { gettingStartedTipContainerElement: anchor }, inputEditor: { onDidDispose: Event.None },
	};
	const editors = { onDidActiveEditorChange: Event.None };
	const services = createEditorServices(store, {
		colorTheme,
		additionalServices(reg) {
			reg.definePartialInstance(IWorkspaceContextService, { getWorkspaceFolder: () => ({ name: '登录服务', uri: folder }) });
			reg.definePartialInstance(IWorkbenchLayoutService, { activeContainer: root, mainContainer: root, getContainer: () => root });
			reg.definePartialInstance(IEditorService, editors);
			reg.definePartialInstance(IChatWidgetService, { getWidgetBySessionResource: () => widget });
			reg.defineInstance(IDiffProviderFactoryService, {
				createDiffProvider() {
					return {
						onDidChange: Event.None,
						async computeDiff(original, modified, options) {
							const result = linesDiffComputers.getDefault().computeDiff(original.getLinesContent(), modified.getLinesContent(), options);
							return { ...result, quitEarly: result.hitTimeout, identical: original.getValue() === modified.getValue() };
						},
					};
				},
			});
		},
	});
	const host = root.appendChild(document.createElement('div'));
	const editor = editors.activeTextEditorControl = store.add(services.createInstance(CodeEditorWidget, host, {
		minimap: { enabled: false }, lineNumbersMinChars: 2, scrollBeyondLastLine: false, automaticLayout: false,
	}, { isSimpleWidget: true, contributions: [] }));
	const model = store.add(services.get(IModelService).createModel(before, null, uri));
	editor.setModel(model);
	editor.layout({ width: root.clientWidth, height: rule || kind === 'delete' ? 105 : root.clientHeight });
	widget.focusInput = () => editor.focus();
	editor.focus();
	const token = store.add(new CancellationTokenSource());
	const controller = new AbortController();
	state.cancel = () => { token.cancel(); controller.abort(); };
	state.expire = () => { response.isComplete = true; };
	const start = () => rule ? services.invokeFunction(confirmStudioRule, rule, session, 'request', token.token) : kind === 'delete'
		? services.invokeFunction(confirmStudioDelete, { teamRequester, root: folder.fsPath, path: uri.fsPath, bytes: 324 }, session, 'request', token.token)
		: services.invokeFunction(reviewStudioEdit, { teamRequester, uri, before, after, dirty: kind === 'draft', refreshed: false }, controller.signal);
	state.duplicate = start;
	state.result = start();
	state.result.catch(error => { state.error = error.stack ?? String(error); });
	state.inspect = () => ({ unchanged: model.getValue() === before, focused: editor.hasTextFocus(), error: state.error });
}
