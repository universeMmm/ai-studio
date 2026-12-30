/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Workspace change review commands and diff snapshots.
 *--------------------------------------------------------------------------------------------*/

import { hash } from '../../../../base/common/hash.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IEnvironmentService } from '../../../../platform/environment/common/environment.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { basename, resolve } from '../../../../base/common/path.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { getCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeybindingsRegistry } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ACTIVE_GROUP, IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { MultiDiffEditorInput } from '../../multiDiffEditor/browser/multiDiffEditorInput.js';
import { MultiDiffEditorItem } from '../../multiDiffEditor/browser/multiDiffSourceResolverService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { DiffDecorator } from './diffDecorator.js';
import { DiffStore, IDiffStore } from './diffStore.js';
import { DiffApplyController, IDiffApplyController } from './diffApplyController.js';
import { undoTaskCommand } from './taskUndoCommand.js';
import { IStudioFileEdits } from '../../../../platform/ai/browser/studioFileEdits.js';
import { StudioFileEdits } from './studioFileEdits.js';
import { IStudioEditorContext } from '../../../../platform/ai/browser/studioEditorContext.js';
import { StudioEditorContext } from './studioEditorContext.js';
import type { DiffHunk } from '../common/diffTypes.js';
import { notebookChangeLabel, notebookVersionLabel, openNotebookChange, snapshotLanguage } from './studioNotebookReview.js';

registerSingleton(IDiffStore, new SyncDescriptor(DiffStore, [], true));
registerSingleton(IDiffApplyController, DiffApplyController, InstantiationType.Delayed);
registerSingleton(IStudioFileEdits, StudioFileEdits, InstantiationType.Delayed);
registerSingleton(IStudioEditorContext, StudioEditorContext, InstantiationType.Delayed);

const snapshotScheme = 'ai-studio-change';

class AIDiffApplyContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'vs.contrib.aiDiffApply';
	constructor(
		@IInstantiationService instantiation: IInstantiationService,
		@IDiffStore store: IDiffStore,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@IEnvironmentService environment: IEnvironmentService,
		@ITextModelService textModels: ITextModelService,
		@IModelService models: IModelService,
		@ILanguageService languages: ILanguageService,
		@ILifecycleService lifecycle: ILifecycleService,
		@IChatService chat: IChatService,
	) {
		super();
		this._register(chat.onDidDisposeSession(event => {
			// Releasing an inactive chat model also fires this event. Only forget
			// records for an explicit history deletion.
			for (const uri of event.sessionResources) {
				if (chat.isLocalSessionDeleted?.(uri)) { store.audit.forget(uri.toString()); }
			}
		}));
		this._register(instantiation.createInstance(DiffDecorator));
		const restore = () => {
			const { folders, id } = workspace.getWorkspace();
			if (!folders.length || folders.some(folder => folder.uri.scheme !== 'file')) { return store.initialize(''); }
			// In a multi-root workspace, never write another project's review data
			// into the first folder. Reordering roots keeps the same review history.
			if (folders.length === 1 && !workspace.getWorkspace().configuration) { return store.initialize(folders[0].uri.fsPath); }
			const key = hash(folders.map(folder => folder.uri.toString()).sort());
			return store.initialize(URI.joinPath(environment.workspaceStorageHome, id, 'studio-review-' + key + '.json'));
		};
		this._register(workspace.onDidChangeWorkspaceFolders(restore));
		this._register(lifecycle.onWillShutdown(event => event.join(store.whenSaved(), { id: 'aiStudio.review', label: '保存变更审查状态' })));
		void restore();
		this._register(textModels.registerTextModelContentProvider(snapshotScheme, {
			provideTextContent: async uri => {
				await restore();
				const query = new URLSearchParams(uri.query);
				const hunk = store.groups.find(g => g.id === query.get('group'))?.hunks.find(h => h.id === query.get('hunk'));
				if (!hunk) { return null; }
				const text = query.get('side') === 'before' ? hunk.originalText : hunk.modifiedText;
				return models.getModel(uri) ?? models.createModel(text, snapshotLanguage(languages, URI.file(hunk.filePath), hunk.notebook), uri);
			}
		}));
	}
}
registerWorkbenchContribution2(AIDiffApplyContribution.ID, AIDiffApplyContribution, WorkbenchPhase.BlockRestore);

function snapshot(name: string, group: string, hunk: string, side: 'before' | 'after'): URI {
	return URI.from({ scheme: snapshotScheme, path: '/' + name, query: new URLSearchParams({ group, hunk, side }).toString() });
}

function snapshotName(name: string, { notebook }: DiffHunk): string {
	// A cell source snapshot is text. Giving it a .ipynb extension would
	// cause the notebook resolver to try deserializing it as a full file.
	return notebook ? [name, notebookChangeLabel(notebook), notebookVersionLabel(notebook)].join(' · ') : name;
}

CommandsRegistry.registerCommand('aiDiff.openPreview', async (a, groupId: string, hunkId: string, beside = false) => {
	const hunk = a.get(IDiffStore).groups.find(g => g.id === groupId)?.hunks.find(h => h.id === hunkId);
	if (!hunk) { return false; }
	const name = snapshotName(basename(hunk.filePath), hunk);
	return !!await a.get(IEditorService).openEditor({
		original: { resource: snapshot(name, groupId, hunkId, 'before') }, modified: { resource: snapshot(name, groupId, hunkId, 'after') },
		label: name + ' · 变更对比', options: { pinned: true },
	}, beside ? SIDE_GROUP : ACTIVE_GROUP);
});

CommandsRegistry.registerCommand('aiDiff.openTaskPreview', async (a, session: string, message: string, path?: string, beside = false, inlineFeedback = false) => {
	const changes = a.get(IDiffStore).groups.filter(group => group.sessionId === session && group.chatMessageId === message)
		.flatMap(group => group.hunks.filter(hunk => path === undefined || hunk.filePath === path).map(hunk => ({ group: group.id, hunk })));
	if (!changes.length) {
		if (!inlineFeedback) { a.get(INotificationService).info('本次变更的对比记录已不可用。'); }
		return false;
	}
	if (changes.length === 1) {
		const [{ group, hunk }] = changes;
		return a.get(ICommandService).executeCommand('aiDiff.openPreview', group, hunk.id, beside);
	}
	// One snapshot per edit. Never compare a historical operation to today's file.
	const items = changes.map(({ group, hunk }) => {
		const name = snapshotName(hunk.relativePath ?? basename(hunk.filePath), hunk);
		return new MultiDiffEditorItem(snapshot(name, group, hunk.id, 'before'), snapshot(name, group, hunk.id, 'after'),
			hunk.kind === 'delete' ? undefined : URI.file(hunk.filePath));
	});
	const input = a.get(IInstantiationService).createInstance(MultiDiffEditorInput, URI.parse('multi-diff-editor:' + generateUuid()), '本轮变更对比', items, false);
	return !!await a.get(IEditorService).openEditor(input, { pinned: true }, beside ? SIDE_GROUP : ACTIVE_GROUP);
});

CommandsRegistry.registerCommand('aiDiff.undoTask', undoTaskCommand);

CommandsRegistry.registerCommand('aiDiff.acceptHunk', (a, gid: string, hid: string) => a.get(IDiffApplyController).acceptHunk(gid, hid));

CommandsRegistry.registerCommand('aiDiff.rejectAll', async (a, gid?: string) => {
	const groups = a.get(IDiffStore).groups;
	const session = a.get(IChatWidgetService).lastFocusedWidget?.viewModel?.sessionResource.toString();
	const id = gid ?? groups.findLast(group => (!session || group.sessionId === session) && group.hunks.some(h => h.status === 'applied'))?.id;
	if (id) { await a.get(IDiffApplyController).rejectAll(id); }
});

CommandsRegistry.registerCommand('aiDiff.rejectHunk', async (a, gid?: string, hid?: string) => {
	const controller = a.get(IDiffApplyController);
	if (gid && hid) { return controller.rejectHunk(gid, hid); }
	const editor = getCodeEditor(a.get(IEditorService).activeTextEditorControl);
	const model = editor?.getModel();
	const position = editor?.getPosition();
	if (!model || !position) { return; }
	for (const group of [...a.get(IDiffStore).groups].reverse()) {
		const hunk = group.hunks.find(h => !h.notebook && h.status === 'applied' && h.filePath === model.uri.fsPath &&
			h.modifiedStartLine <= position.lineNumber && h.modifiedEndLine >= position.lineNumber);
		if (hunk) { return controller.rejectHunk(group.id, hunk.id); }
	}
});

CommandsRegistry.registerCommand('aiDiff.jumpToNextFile', async a => {
	const editors = a.get(IEditorService);
	const store = a.get(IDiffStore);
	const files = [...new Set(store.getAllAppliedHunks().map(h => h.filePath))];
	if (!files.length) { return; }
	const current = editors.activeEditor?.resource?.fsPath ?? '';
	const next = files[(files.indexOf(current) + 1) % files.length];
	const hunk = store.getAppliedHunksForFile(next)[0];
	const resource = URI.file(resolve(next));
	if (hunk.notebook) { return openNotebookChange(editors, resource, hunk); }
	await editors.openEditor({ resource, options: { selection: { startLineNumber: hunk.modifiedStartLine, startColumn: 1 } } });
});

// The toolbar opens review first so the user can see the file and change being acted on.
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'aiDiff.reviewChangesFromToolbar', title: localize2('aiDiff.reviewChanges', '审查文件变更'), icon: Codicon.diff,
			menu: [{ id: MenuId.ChatMultiDiffContext, group: 'navigation', order: 1 }]
		});
	}
	override async run(a: ServicesAccessor): Promise<void> {
		await a.get(ICommandService).executeCommand('aiStudio.openInspector', 'changes');
	}
});

CommandsRegistry.registerCommand('aiDiff.rollbackChangesFromToolbar', a => a.get(ICommandService).executeCommand('aiDiff.rejectAll'));
KeybindingsRegistry.registerKeybindingRule({ id: 'aiDiff.rejectAll', primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Backspace, weight: 200 });
KeybindingsRegistry.registerKeybindingRule({ id: 'aiDiff.rejectHunk', primary: KeyMod.Alt | KeyCode.KeyR, weight: 200 });
KeybindingsRegistry.registerKeybindingRule({ id: 'aiDiff.jumpToNextFile', primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyY, weight: 200 });
