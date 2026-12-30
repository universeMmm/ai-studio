/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { Disposable } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { AIAgentService, IAIAgentService } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import { IAIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import { IProjectMemoryService } from '../../../src/vs/platform/ai/browser/projectMemoryService.js';
import { IStudioBackgroundTasks } from '../../../src/vs/platform/ai/common/backgroundTasks.js';
import { IStudioLLMProviderService } from '../../../src/vs/platform/ai/common/llmProvider.js';
import { TaskManager } from '../../../src/vs/platform/ai/common/taskManager.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../src/vs/platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { IStorageService } from '../../../src/vs/platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { AIStudioChatAgentContribution } from '../../../src/vs/workbench/contrib/aiChat/browser/aiStudioChatAgent.js';
import { IChatWidgetService } from '../../../src/vs/workbench/contrib/chat/browser/chat.js';
import { sessionRuleSnapshot } from '../../../src/vs/workbench/contrib/chat/common/chatService/studioSessionRules.js';
import { ILanguageModelsService } from '../../../src/vs/workbench/contrib/chat/common/languageModels.js';
import { IUserDataProfileService } from '../../../src/vs/workbench/services/userDataProfile/common/userDataProfile.js';

/** Exercise the same agent registration, submission, model loop, approval,
 * storage and cancellation used by a local chat. No desktop or network. */
export async function bindRuleChat(services, widget, model, config, store) {
	const workspace = services.get(IWorkspaceContextService);
	const profile = services.get(IUserDataProfileService).currentProfile;
	const changed = store.add(new Emitter());
	const trustChanged = store.add(new Emitter());
	const connectionChanged = store.add(new Emitter());
	const profiles = { currentProfile: profile, onDidChangeCurrentProfile: changed.event };
	let trusted = true;
	const trust = { isWorkspaceTrusted: () => trusted, onDidChangeTrust: trustChanged.event };
	const storage = services.get(IStorageService);
	const log = new NullLogService();
	const files = store.add(new FileService(log));
	store.add(files.registerProvider('file', store.add(new InMemoryFileSystemProvider())));
	files.realpath = async uri => uri;
	await files.createFolder(workspace.getWorkspace().folders[0].uri);
	const sent = [];
	const responses = [
		{ after: '使用 pnpm' },
		{ before: '使用 pnpm', after: '使用 npm' },
		{ before: '使用 pnpm', after: '使用 yarn' },
		{ before: '使用 yarn' },
		{ after: '被中断的规则' },
	];
	const models = {
		currentProviderId: 'openai', currentModelId: config.getValue('ai.modelId'), connection: {}, onDidChangeConnectionState: connectionChanged.event, supportsTools: () => true,
		streamChat(messages, tools, options, callbacks) {
			sent.push({ model: options.model, tools: tools.map(item => item.name), body: messages.at(-1)?.content });
			const input = responses.shift() ?? { after: '失效的提案' };
			queueMicrotask(() => {
				callbacks.onToolUse('ProposeRuleChange', input, 'call_' + sent.length);
				callbacks.onDone('tool_use');
			});
			return new AbortController();
		},
	};
	const diffs = { groups: [], audit: { list: () => [] } };
	const agent = store.add(new AIAgentService(models, {}, {}, files, log, config, diffs, {}, workspace, new TaskManager(), {}, {}, {}, { active: false }));
	const chat = { getSession: uri => uri.toString() === model.sessionResource.toString() ? model : undefined, onDidDisposeSession: Event.None };
	const deps = new Map([
		[IUserDataProfileService, profiles], [IWorkspaceTrustManagementService, trust],
		[IAIAgentService, agent], [IAIModelService, models], [IStudioLLMProviderService, {}], [IProjectMemoryService, { has: async () => false }],
		[IStudioBackgroundTasks, {}], [IChatWidgetService, { getWidgetBySessionResource: () => widget }],
	]);
	const accessor = { get: key => deps.get(key) ?? services.get(key) };
	const instantiation = { invokeFunction: (fn, ...args) => fn(accessor, ...args), createInstance: () => Disposable.None };
	let implementation;
	const registration = { registerAgent: () => Disposable.None, registerAgentImplementation: (_, agent) => { implementation = agent; return Disposable.None; } };
	store.add(new AIStudioChatAgentContribution(instantiation, registration, chat, diffs, { setTodos() {} }, {}, workspace, files, {}, {}, {},
		services.get(ILanguageModelsService), {}));
	const read = () => sessionRuleSnapshot(storage, workspace.getWorkspace(), profiles.currentProfile.id, model.sessionResource).value;
	let token;
	let error;
	let task;
	return {
		status: () => ({ sent, value: read(), error, status: agent.status }),
		cancel() { token?.cancel(); },
		async interrupt(kind) {
			if (kind === 'busy' || kind === 'intervening') {
				task = kind;
				return;
			}
			if (kind === 'profile') {
				profiles.currentProfile = { id: 'other' };
				changed.fire();
				profiles.currentProfile = profile;
				changed.fire();
			} else if (kind === 'trust') {
				trusted = false;
				trustChanged.fire(false);
				trusted = true;
				trustChanged.fire(true);
			} else if (kind === 'connection') {
				const original = models.connection;
				models.connection = {};
				connectionChanged.fire();
				models.connection = original;
				connectionChanged.fire();
			} else if (kind === 'model') {
				const original = widget.input.selectedLanguageModel.get();
				const identifier = 'ai-studio:Claude';
				widget.input.setCurrentLanguageModel({ identifier, metadata: services.get(ILanguageModelsService).lookupLanguageModel(identifier) });
				widget.input.setCurrentLanguageModel(original);
			} else if (kind === 'project') {
				const folder = URI.joinPath(workspace.getWorkspace().folders[0].uri, '.ai-studio');
				await files.createFolder(folder);
				await files.writeFile(URI.joinPath(folder, 'config.json'), VSBuffer.fromString('{"version":1,"disabledTools":["write_file"]}'));
			} else { throw new Error(kind); }
		},
		async submit(message, submission, userSelectedModelId) {
			error = undefined;
			const row = model.addRequest({ text: message, parts: [] }, { variables: [] }, 0);
			token = store.add(new CancellationTokenSource());
			const visible = [];
			try {
				const before = task === 'busy' && agent.tryAcquireTaskSlot();
				const invocation = implementation.invoke({
					requestId: row.id, sessionResource: model.sessionResource, message, location: widget.location, userSelectedModelId,
					variables: { variables: [{ kind: 'implicit', id: 'editor' }] }, studioTeamSubmission: submission,
				}, parts => visible.push(...parts.filter(item => item.kind === 'markdownContent').map(item => item.content.value)), [], token.token);
				if (task) {
					// A separate operation in the same window can finish completely
					// while the attachment / model preflight has yielded.
					const release = before || agent.tryAcquireTaskSlot();
					task = undefined;
					if (!release) { throw new Error('Unable to reserve the task slot'); }
					release();
				}
				const result = await invocation;
				model.setResponse(row, result);
				row.response.complete();
				error = result.errorDetails?.message;
				return { visible, error, value: read(), requests: sent.length, managed: result.metadata?.studioRuleChange === true };
			} catch (err) {
				error = err.stack ?? err.message;
				return { error };
			}
		}
	};
}
