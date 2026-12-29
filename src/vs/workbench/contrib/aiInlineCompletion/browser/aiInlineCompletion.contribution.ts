/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { isWeb } from '../../../../base/common/platform.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { InlineCompletionsController } from '../../../../editor/contrib/inlineCompletions/browser/controller/inlineCompletionsController.js';
import { IAICompletionService, isAICompletionEnabled } from '../../../../platform/ai/browser/aiCompletionService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { AIInlineCompletionProvider } from './aiInlineCompletionProvider.js';

class AIInlineCompletionContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'vs.contrib.aiInlineCompletion';

	constructor(
		@ILanguageFeaturesService languages: ILanguageFeaturesService,
		@ICodeEditorService codeEditors: ICodeEditorService,
		@IEditorService editors: IEditorService,
		@IWorkbenchEnvironmentService environment: IWorkbenchEnvironmentService,
		@IWorkspaceTrustManagementService trust: IWorkspaceTrustManagementService,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@IConfigurationService configuration: IConfigurationService,
		@IAICompletionService completion: IAICompletionService,
	) {
		super();
		if (isWeb || environment.remoteAuthority) { return; }
		const provider = this._register(new AIInlineCompletionProvider(completion, {
			activeEditor: () => {
				if (!trust.isWorkspaceTrusted() || !isAICompletionEnabled(configuration)) { return undefined; }
				const editor = codeEditors.getFocusedCodeEditor();
				return editor && editor === editors.activeTextEditorControl ? editor : undefined;
			},
			onDidInvalidate: Event.any(editors.onDidActiveEditorChange, Event.signal(trust.onDidChangeTrust),
				Event.signal(workspace.onDidChangeWorkspaceFolders),
				Event.signal(Event.filter(configuration.onDidChangeConfiguration, event =>
					['ai', 'files.exclude', 'search.exclude'].some(key => event.affectsConfiguration(key))))),
			dismiss: (editor, list) => {
				const model = InlineCompletionsController.get(editor)?.model.get();
				if (model?.state.get()?.inlineSuggestion?.source.inlineSuggestions === list) { model.stop('automatic'); }
			},
		}));
		this._register(languages.inlineCompletionsProvider.register(AIInlineCompletionProvider.selector, provider));
	}
}

registerWorkbenchContribution2(AIInlineCompletionContribution.ID, AIInlineCompletionContribution, WorkbenchPhase.AfterRestored);
