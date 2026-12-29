/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { renderAsPlaintext } from '../../../../base/browser/markdownRenderer.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError, ExpectedError } from '../../../../base/common/errors.js';
import { URI } from '../../../../base/common/uri.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { readInputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { MemoryStore } from '../../../../platform/ai/common/memoryStore.js';
import { IStudioArtifacts } from '../../../../platform/ai/common/studioArtifacts.js';
import { IStudioShareService, type StudioShareDraft } from '../../../../platform/ai/common/studioShare.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { IDiffStore } from '../../aiDiffApply/browser/diffStore.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import { StudioShareSelection } from './studioShareDraft.js';
import { attachmentChoices, referenceChoice } from './studioShareInputs.js';
import { turnChoices, visibleShareTurn } from './studioShareTurns.js';

class StudioShareService implements IStudioShareService {
	declare readonly _serviceBrand: undefined;
	constructor(
		@IChatService private readonly chat: IChatService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IUserDataProfileService private readonly profiles: IUserDataProfileService,
		@IModelService private readonly models: IModelService,
		@IWorkingCopyService private readonly copies: IWorkingCopyService,
		@IFileService private readonly files: IFileService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IStudioArtifacts private readonly artifacts: IStudioArtifacts,
		@IDiffStore private readonly diffs: IDiffStore,
		@ILogService private readonly log: ILogService,
	) { }

	async prepare(sessionId: string, token: CancellationToken): Promise<StudioShareDraft> {
		const resource = URI.parse(sessionId, true);
		const model = LocalChatSessionUri.isLocalSession(resource) && this.chat.getSession(resource);
		if (!model || model.sessionResource.toString() !== sessionId || this.chat.isLocalSessionDeleted?.(resource)) {
			throw new ExpectedError('请先打开要导出的本地会话。');
		}
		if (model.hasActiveRequest.get()) { throw new ExpectedError('请等待当前任务结束或停止后再导出。'); }
		const requests = model.getRequests().filter(visibleShareTurn);
		if (!requests.length) { throw new ExpectedError('当前会话还没有可导出的内容。'); }
		const draft = new StudioShareSelection(resource, this.chat, this.files, this.dialogs);
		try {
			const invalidate = () => draft.invalidate();
			draft.watch(this.profiles.onDidChangeCurrentProfile(invalidate));
			draft.watch(this.workspace.onDidChangeWorkspaceFolders(invalidate));
			draft.watch(this.trust.onDidChangeTrust(invalidate));
			draft.watch(model.onDidDispose(invalidate));
			const versions = requests.map(request => request.version);
			draft.watch(model.onDidChange(() => {
				const current = model.getRequests().filter(visibleShareTurn);
				if (current.length !== requests.length || current.some((item, i) => item !== requests[i] || item.version !== versions[i])) { invalidate(); }
			}));
			const trusted = this.trust.isWorkspaceTrusted();
			const ids = new Set(requests.map(request => request.id));
			const runs = [];
			if (trusted) {
				for (const { uri } of this.workspace.getWorkspace().folders) {
					if (uri.scheme !== 'file' || uri.authority || token.isCancellationRequested || draft.invalid) { continue; }
					runs.push(...await new MemoryStore(uri.fsPath, this.files, this.log).runsForChat(sessionId, ids, token));
				}
			}
			const sources = new Map<string, number>();
			for (const [index, request] of requests.entries()) {
				if (token.isCancellationRequested) { throw new CancellationError(); }
				if (draft.invalid) { throw new ExpectedError(draft.invalid); }
				const matches = runs.filter(run => run.requestId === request.id);
				const run = matches.length === 1 ? matches[0] : undefined;
				const record = readInputRecord(request.response?.result?.metadata?.studioInput, sessionId, request.id);
				const inputs = trusted ? attachmentChoices(request, record, {
					files: this.files, copies: this.copies, models: this.models, workspace: this.workspace,
				}) : [];
				for (const entry of request.attachedContext ?? request.variableData.variables) {
					if (entry.kind !== 'sessionReference' || !URI.isUri(entry.value) || !entry.excerpt && !entry.whole) { continue; }
					const id = entry.value.toString();
					if (!sources.has(id)) { sources.set(id, sources.size + 1); }
					const choice = referenceChoice(entry, this.chat, resource, sources.get(id)!, renderAsPlaintext);
					inputs.push(trusted ? choice : { ...choice, issue: '受限工作区仅列来源。' });
				}
				const choices = turnChoices(request, run, inputs, this.diffs, this.workspace, this.artifacts);
				draft.addTurn(index + 1, trusted ? choices : choices.filter(row => ['request', 'answer', 'status', 'reference'].includes(row.kind)));
			}
			return draft;
		} catch (error) {
			draft.dispose();
			throw error;
		}
	}
}

registerSingleton(IStudioShareService, StudioShareService, InstantiationType.Delayed);
