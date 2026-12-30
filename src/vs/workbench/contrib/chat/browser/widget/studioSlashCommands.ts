/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../../../../base/browser/dom.js';
import { equals } from '../../../../../base/common/arrays.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { ExpectedError } from '../../../../../base/common/errors.js';
import { DisposableStore, toDisposable } from '../../../../../base/common/lifecycle.js';
import { loadProjectConfiguration, ProjectConfigurationError } from '../../../../../platform/ai/browser/projectConfiguration.js';
import { getUserAIConfiguration } from '../../../../../platform/ai/common/aiSecurityConfiguration.js';
import { readSlashCommands } from '../../../../../platform/ai/common/slashCommands.js';
import { parseSlashInput, qualifiedSlashName, selectSlashCommand, SlashChoiceError, slashSelectionForGroup, type StudioSlashEntry, type StudioSlashSelection } from '../../../../../platform/ai/common/slashSelection.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import type { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../../platform/workspace/common/workspaceTrust.js';
import { IMcpService } from '../../../mcp/common/mcpTypes.js';
import { localChatSessionType } from '../../common/chatSessionsService.js';
import { ICustomizationHarnessService } from '../../common/customizationHarnessService.js';
import { getChatSessionType } from '../../common/model/chatUri.js';
import { IChatSlashCommandService } from '../../common/participants/chatSlashCommands.js';
import { matchesSessionType } from '../../common/promptSyntax/service/promptsService.js';
import { ChatRequestAgentPart, ChatRequestAgentSubcommandPart, ChatRequestSlashCommandPart } from '../../common/requestParser/chatParserTypes.js';
import type { IChatWidget } from '../chat.js';

export function isStudioComposer(widget: IChatWidget): boolean {
	return !!widget.viewModel && getChatSessionType(widget.viewModel.sessionResource) === localChatSessionType
		&& (!widget.lockedAgentId || widget.lockedAgentId === 'ai-studio.chat')
		&& !!widget.domNode.closest('.studio-chat-editor');
}

async function discover(accessor: ServicesAccessor, widget: IChatWidget, token: CancellationToken) {
	const files = accessor.get(IFileService);
	const workspace = accessor.get(IWorkspaceContextService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const trusted = trust.isWorkspaceTrusted();
	const users = readSlashCommands(getUserAIConfiguration(accessor.get(IConfigurationService), 'ai.slashCommands', {}));
	const folders = trusted ? workspace.getWorkspace().folders.filter(f => f.uri.scheme === 'file' && !f.uri.authority) : [];
	const reserved = new Set(accessor.get(IChatSlashCommandService).getCommands(widget.location, widget.input.currentModeKind)
		.filter(c => matchesSessionType(c.sessionTypes, localChatSessionType)).map(c => c.command));
	for (const server of accessor.get(IMcpService).servers.get()) {
		for (const prompt of server.prompts.get()) { reserved.add('mcp.' + prompt.id); }
	}
	const harness = accessor.get(ICustomizationHarnessService);
	const pending = folders.map(async folder => {
		try { return { folder, commands: (await loadProjectConfiguration(files, folder, token))?.config.slashCommands }; }
		catch (error) { return { folder, error: error instanceof ProjectConfigurationError ? error.message : '无法读取项目命令。' }; }
	});
	const [prompts, projects] = await Promise.all([harness.getSlashCommands(widget.viewModel!.sessionResource, token), Promise.all(pending)]);
	const conflicts = new Set<string>();
	const names = new Set<string>();
	for (const prompt of prompts) {
		if (!matchesSessionType(prompt.sessionTypes, localChatSessionType)) { continue; }
		if (names.has(prompt.name)) { conflicts.add(prompt.name); }
		names.add(prompt.name);
		if (prompt.userInvocable) { reserved.add(prompt.name); }
	}
	if (token.isCancellationRequested || trusted !== trust.isWorkspaceTrusted() || folders.some(folder => !workspace.getWorkspace().folders.includes(folder))) {
		throw new ExpectedError('项目范围已变化，请重新选择命令。');
	}
	const entries: StudioSlashEntry[] = Object.entries(users).map(([name, command]) => ({ source: 'user', name, command }));
	for (const { folder, commands } of projects) {
		for (const [name, command] of Object.entries(commands ?? {})) {
			entries.push({ source: 'project', name, command, root: folder.uri.toString(), folder: folder.name });
		}
	}
	return { entries: entries.filter(entry => !reserved.has(qualifiedSlashName(entry).slice(1))), reserved, conflicts, error: projects.find(p => p.error)?.error };
}

export async function studioSlashSuggestions(accessor: ServicesAccessor, widget: IChatWidget, token: CancellationToken) {
	const { entries } = await discover(accessor, widget, token);
	const groups = new Map<string, StudioSlashEntry[]>();
	for (const entry of entries) {
		const key = qualifiedSlashName(entry);
		const group = groups.get(key);
		if (group) { group.push(entry); } else { groups.set(key, [entry]); }
	}
	return Array.from(groups, ([label, group]) => {
		const first = group[0];
		const source = first.source === 'user' ? '用户' : group.length > 1 ? '项目' : '项目 · ' + first.folder;
		const description = group.length > 1 ? '在 ' + group.length + ' 个项目中可用' : first.command.description;
		return { label, description: description ? source + '　' + description : source, selection: slashSelectionForGroup(group) };
	});
}

// Remember the selected definition across edits to the arguments, but never
// across edits to the command name, a session change, or a successful send.
const picks = new WeakMap<IChatWidget, { selection: StudioSlashSelection; store: DisposableStore }>();

export function rememberStudioSlash(widget: IChatWidget, selection: StudioSlashSelection): void {
	picks.get(widget)?.store.dispose();
	const label = qualifiedSlashName(selection);
	const current = () => '/' + parseSlashInput(widget.getInput())?.key === label;
	if (!current()) { return; }
	const store = new DisposableStore();
	picks.set(widget, { selection, store });
	store.add(toDisposable(() => picks.delete(widget)));
	store.add(widget.inputEditor.onDidChangeModelContent(() => { if (!current()) { store.dispose(); } }));
	store.add(widget.inputEditor.onDidDispose(() => store.dispose()));
	store.add(widget.onDidChangeViewModel(() => store.dispose()));
}

export function captureStudioDraft(widget: IChatWidget) {
	const model = widget.inputEditor.getModel();
	const version = model?.getVersionId();
	const session = widget.viewModel;
	const attached = widget.attachmentModel.attachments;
	return () => !!model && !model.isDisposed() && session === widget.viewModel && widget.inputEditor.getModel() === model
		&& model.getVersionId() === version && equals(attached, widget.attachmentModel.attachments);
}

const notices = new WeakMap<IChatWidget, DisposableStore>();

function showNotice(widget: IChatWidget, message: string, choices?: readonly string[]): void {
	notices.get(widget)?.dispose();
	const host = widget.input.gettingStartedTipContainerElement;
	const store = new DisposableStore();
	notices.set(widget, store);
	const notice = host.ownerDocument.createElement('div');
	notice.className = 'studio-slash-notice';
	notice.setAttribute('role', 'alert');
	host.after(notice);
	const label = notice.appendChild(host.ownerDocument.createElement('span'));
	label.textContent = message;
	const model = widget.inputEditor.getModel();
	const word = /^(\s*)\/(\S*)/.exec(widget.getInput());
	if (choices && model && word) {
		const start = model.getPositionAt(word[1].length);
		const end = model.getPositionAt(word[0].length);
		const action = (label: string, text: string) => {
			const button = notice.appendChild(host.ownerDocument.createElement('button'));
			button.type = 'button';
			button.textContent = label;
			store.add(addDisposableListener(button, 'click', () => {
				if (model !== widget.inputEditor.getModel()) { return; }
				const editor = widget.inputEditor;
				editor.pushUndoStop();
				editor.executeEdits('studioSlashCorrection', [{
					range: { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column },
					text,
				}]);
				editor.pushUndoStop();
				widget.focusInput();
			}));
		};
		for (const choice of choices) { action(choice, choice + (word[0].length === model.getValueLength() ? ' ' : '')); }
		action('作为文本', '\\/' + word[2]);
	}
	store.add(toDisposable(() => { notices.delete(widget); notice.remove(); }));
	store.add(widget.inputEditor.onDidChangeModelContent(() => store.dispose()));
	store.add(widget.inputEditor.onDidDispose(() => store.dispose()));
	store.add(widget.onDidChangeViewModel(() => store.dispose()));
	store.add(widget.onDidAcceptInput(() => store.dispose()));
	store.add(widget.onDidHide(() => store.dispose()));
	widget.focusInput();
}

export function needsSlashCheck(widget: IChatWidget): boolean {
	return !!parseSlashInput(widget.getInput()) && isStudioComposer(widget)
		&& (picks.has(widget) || !widget.parsedInput.parts.some(p => p instanceof ChatRequestAgentPart || p instanceof ChatRequestAgentSubcommandPart || p instanceof ChatRequestSlashCommandPart));
}

/** Before consuming any attachments, cancelling pending requests or restoring an edit checkpoint. */
export async function checkStudioSlash(accessor: ServicesAccessor, widget: IChatWidget): Promise<StudioSlashSelection | false | undefined> {
	const current = captureStudioDraft(widget);
	const input = parseSlashInput(widget.getInput());
	if (!input) { return undefined; }
	try {
		const { entries, reserved, conflicts, error } = await discover(accessor, widget, CancellationToken.None);
		if (!current()) { return false; }
		const picked = picks.get(widget)?.selection;
		if (picked && reserved.has(input.key)) { throw new ExpectedError('命令来源已变化，请重新选择。'); }
		if (conflicts.has(input.key)) { throw new ExpectedError('有多个同名提示文件，请先更改名称。'); }
		if (reserved.has(input.key)) { return undefined; }
		if (error && input.source === 'project' && !entries.some(e => e.source === 'project' && e.name === input.name)) {
			throw new ExpectedError(error);
		}
		const selection = selectSlashCommand(input, entries, [...reserved]);
		if (picked && !equals(picked.versions, selection.versions)) {
			throw new ExpectedError('命令已变更，请重新选择。');
		}
		return selection;
	} catch (error) {
		if (current()) { showNotice(widget, error instanceof ExpectedError ? error.message : '暂时无法核对命令，请重试。', error instanceof SlashChoiceError ? error.choices : undefined); }
		return false;
	}
}
