/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { ResourceSet } from '../../../src/vs/base/common/map.js';
import { env } from '../../../src/vs/base/common/process.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { OffsetRange } from '../../../src/vs/editor/common/core/ranges/offsetRange.js';
import { loadAgentInstructions } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { getBuiltInTools, withoutCommandOutputFile } from '../../../src/vs/platform/ai/common/aiTools.js';
import { IAIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import { loadProjectConfiguration } from '../../../src/vs/platform/ai/browser/projectConfiguration.js';
import { IProjectMemoryService } from '../../../src/vs/platform/ai/browser/projectMemoryService.js';
import { captureProjectSettings } from '../../../src/vs/platform/ai/browser/projectSettingsCapture.js';
import { TurnSkills } from '../../../src/vs/platform/ai/common/agentSkills.js';
import { InputRecorder } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { chatModelPlan } from '../../../src/vs/platform/ai/common/modelPlan.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { memberAgentTool, memberMessageTool } from '../../../src/vs/platform/ai/common/teamSubagents.js';
import { resolveProjectModel } from '../../../src/vs/platform/ai/common/projectModel.js';
import { SYSTEM_PROMPT, withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { userMemoryBlock } from '../../../src/vs/platform/ai/common/userMemoryInput.js';
import { IUserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { IConfigurationService } from '../../../src/vs/platform/configuration/common/configuration.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { IFileService } from '../../../src/vs/platform/files/common/files.js';
import { InMemoryFileSystemProvider } from '../../../src/vs/platform/files/common/inMemoryFilesystemProvider.js';
import { IInstantiationService } from '../../../src/vs/platform/instantiation/common/instantiation.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { InMemoryStorageService, IStorageService } from '../../../src/vs/platform/storage/common/storage.js';
import { sessionRuleSnapshot } from '../../../src/vs/workbench/contrib/chat/common/chatService/studioSessionRules.js';
import { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { captureQuestion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioQuestion.js';
import { showStartReview } from '../../../src/vs/workbench/contrib/aiChat/browser/studioStartReview.js';
import { discoverStudioSkills } from '../../../src/vs/workbench/contrib/chat/browser/attachments/studioSkills.js';
import { PromptFileVariableKind, toPromptFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { IChatService } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';
import { ICustomizationHarnessService } from '../../../src/vs/workbench/contrib/chat/common/customizationHarnessService.js';
import { ILanguageModelsConfigurationService } from '../../../src/vs/workbench/contrib/chat/common/languageModelsConfiguration.js';
import { LocalChatSessionUri } from '../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';
import { PromptsType } from '../../../src/vs/workbench/contrib/chat/common/promptSyntax/promptTypes.js';
import { IPromptsService, PromptsStorage } from '../../../src/vs/workbench/contrib/chat/common/promptSyntax/service/promptsService.js';
import { ChatRequestTextPart } from '../../../src/vs/workbench/contrib/chat/common/requestParser/chatParserTypes.js';
import { IEditorService } from '../../../src/vs/workbench/services/editor/common/editorService.js';
import { IWorkbenchLayoutService } from '../../../src/vs/workbench/services/layout/browser/layoutService.js';
import { IPathService } from '../../../src/vs/workbench/services/path/common/pathService.js';
import { IUserDataProfileService } from '../../../src/vs/workbench/services/userDataProfile/common/userDataProfile.js';
import { IWorkingCopyService } from '../../../src/vs/workbench/services/workingCopy/common/workingCopyService.js';

// Browser-only fixture for the actual review controller. Use an in-memory
// provider including file change notifications. Never contact a model or Git.
export async function openRuleReview(contents, { initiallyEmpty = false, personal = false, settings, withModel = false, withPolicy = false, sessionRules, primary, directory }, stage) {
	stage('preparing files');
	const lifetime = new DisposableStore();
	const root = URI.file('/fixture');
	// Only the browser bundle has this empty environment. All paths below
	// are handled by the in-memory provider, including the synthetic home.
	const home = URI.file('/PRIVATE_HOME');
	if (personal) {
		if (env.HOME || env.USERPROFILE) { throw new Error('Expected an empty web environment'); }
		env.HOME = home.fsPath;
		lifetime.add({ dispose() { delete env.HOME; } });
	}
	const rule = personal ? URI.joinPath(home, '.ai-studio/AGENT.md') : URI.joinPath(root, primary ? 'AGENT.md' : '.ai-studio/rules/PRIVATE.md');
	const files = lifetime.add(new FileService(new NullLogService()));
	const provider = lifetime.add(new InMemoryFileSystemProvider());
	lifetime.add(files.registerProvider('file', provider));
	files.realpath = async uri => uri;
	const original = '\uFEFF\r\n  PRIVATE_RULE  \n';
	const config = URI.joinPath(root, '.ai-studio/config.json');
	const originalConfig = JSON.stringify({ version: 1, preferredModelId: 'PRIVATE_MODEL', disabledTools: ['write_file'] });
	const write = async (value, target = rule) => {
		const changed = Event.toPromise(Event.filter(files.onDidFilesChange, event => event.affects(target)));
		if (value === undefined) { await files.del(target); }
		else { await files.writeFile(target, VSBuffer.fromString(value)); }
		await changed;
	};
	if (initiallyEmpty) {
		const ready = Event.toPromise(Event.filter(files.onDidFilesChange, event => event.affects(root)));
		await files.createFolder(root);
		await ready;
	}
	const emptyGlobal = personal === 'missing' || personal === 'blank';
	if (personal === 'blank') { await write(''); }
	else if (!initiallyEmpty || personal === true) { await write(original); }
	if (primary) {
		await write(original, URI.joinPath(root, 'CLAUDE.md'));
		if (primary !== 'legacy') { await write(primary === 'blank' ? '' : original); }
	}
	if (settings) { await write(originalConfig, config); }
	const hasSkills = withModel === 'skills';
	const skillUri = URI.joinPath(root, '.agents/skills/review/SKILL.md');
	const originalSkill = '---\ndescription: Review notes\n---\nPRIVATE_WORKFLOW_A\n';
	if (hasSkills) { await write(originalSkill, skillUri); }
	const baseline = {
		ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'dc0efb2bc8'.repeat(4),
		index: 'c'.repeat(64), fingerprint: 'd'.repeat(64), sourceIdentity: 'e'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0,
	};
	const file = 'src/分页/main.ts';
	const target = directory ? URI.joinPath(root, file) : undefined;
	if (directory) {
		await write('PRIVATE_TARGET', target);
		if (directory === 'legacy') { await write('PRIVATE_FALLBACK', URI.joinPath(root, 'src/分页/AGENTS.md')); }
	}
	const text = directory ? '打开“' + file + '”' : '检查这个项目';
	const blocked = { get: () => false };
	const sessionResource = LocalChatSessionUri.forSession('rules');
	const request = {
		id: 'turn', session: { sessionResource }, shouldBeBlocked: blocked, attempt: 0, variableData: { variables: [] },
		message: { text, parts: [new ChatRequestTextPart(new OffsetRange(0, text.length), new Range(1, 1, 1, text.length + 1), text)] },
	};
	const documents = [];
	if (hasSkills) { request.variableData.variables.push(toPromptFileVariableEntry(skillUri, PromptFileVariableKind.PromptFile)); }
	stage('binding the original question');
	const recorder = new InputRecorder(sessionResource.toString(), request.id, docs => documents.push(...docs));
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	const profile = 'PRIVATE_PROFILE';
	recorder.expectGitInputs(text, [], undefined, { ...await captureQuestion(request, text), profile });
	const permissions = lifetime.add(new Emitter());
	const groupChanges = lifetime.add(new Emitter());
	const connectionChanges = lifetime.add(new Emitter());
	let permitted = true, groupReads = 0;
	const endpoint = 'https://private.invalid/v1';
	const defaults = {
		'ai.apiBase': endpoint, 'ai.apiType': 'openai', 'ai.modelId': 'PRIVATE_USER', 'ai.modelName': 'Main',
		'ai.chat.maxTokens': 512, 'ai.modelContextTokens': 32000, 'ai.reasoningEffort': 'default',
	};
	const values = { ...defaults };
	if (hasSkills) { Object.assign(values, { 'chat.useAgentSkills': true, 'chat.agentSkillsLocations': {} }); }
	const configuration = {
		getValue: key => values[key],
		inspect: key => ({ userValue: values[key], userLocalValue: { ...values['ai.toolPermissions'], read_file: permitted ? 'allow' : 'deny' } }),
		onDidChangeConfiguration: permissions.event,
	};
	const saved = [{ vendor: 'ai-studio', name: 'Project', settings: { Project: { endpoint, apiType: 'openai', modelId: 'PRIVATE_MODEL' } } }];
	const selected = lifetime.add(new Emitter());
	let selectionKey;
	const teamOnly = withModel === 'members';
	const hasTeam = teamOnly || withModel === 'team';
	if (hasTeam) {
		saved.push({ vendor: 'ai-studio', name: 'Worker', settings: { Worker: { endpoint, apiType: 'anthropic', modelId: 'PRIVATE_WORKER' } } });
	}
	let groups = saved;
	const models = {
		get currentModelId() { return values['ai.modelId']; }, get currentProviderId() { return values['ai.apiType']; },
		connection: {}, connectionState: 'configured', onDidChangeConnectionState: connectionChanges.event,
	};
	let plan;
	if (settings !== undefined) {
		const loaded = await loadProjectConfiguration(files, { uri: root }, CancellationToken.None);
		await captureProjectSettings(recorder, { trusted: true, root, ...loaded }, files, () => true);
		if (loaded) {
			recorder.data.project = { root: hash(root.toString()), version: 1, model: 1, source: 'project', disabled: 1 };
		}
		if (withModel) {
			const preferred = loaded?.config.preferredModelId;
			const selection = resolveProjectModel(configuration, groups, preferred);
			plan = chatModelPlan(configuration, selection, preferred);
			if (!plan || selection.modelId !== (settings ? 'PRIVATE_MODEL' : 'PRIVATE_USER')) { throw new Error('Model selection not established'); }
			if (loaded) { recorder.data.project.model = hash(selection.modelId); }
			recorder.expectModel(plan, withPolicy ? configuration : undefined);
		}
	}
	const roster = teamCatalog(saved);
	const members = hasTeam ? roster.bind(roster.models.map(({ id }, i) => ({ role: '成员 ' + (i + 1), model: id })),
		new AbortController().signal, () => true, 'fixture', true, text) : undefined;
	if (members) { await recorder.expectTeam(members, configuration); }
	const system = { role: 'system', content: SYSTEM_PROMPT };
	stage('loading rules');
	const loadedRules = await loadAgentInstructions(files, new NullLogService(), [root], { root, target, trusted: true }, recorder, system, undefined, sessionRules);
	system.content += loadedRules.instructions;
	const summaries = [{ name: 'PRIVATE_SUMMARY', description: 'PRIVATE_DESCRIPTION', type: 'feedback' }];
	if (personal === true || personal === 'blank') {
		const block = userMemoryBlock(summaries);
		recorder.userMemory(1, block, system.content.length, system);
		system.content += block;
	}
	const user = { role: 'user', content: text };
	recorder.bindInstruction(user);
	const messages = [system, user];
	const options = { model: plan?.fields.model ?? 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };
	const skillsChanged = lifetime.add(new Emitter());
	const disabled = new ResourceSet();
	const folder = { uri: root, index: 0, name: 'Demo' };
	const dirtyChanges = lifetime.add(new Emitter());
	let dirty = false, changedProfile = false, memoryReads = 0;
	const sourceServices = new Map([
		[IFileService, files], [IConfigurationService, configuration],
		[IWorkspaceContextService, {
			getWorkspace: () => ({ id: 'fixture', folders: [folder] }), onDidChangeWorkspaceFolders: Event.None,
			getWorkspaceFolder: () => folder, isInsideWorkspace: uri => uri.path.startsWith(root.path + '/'),
		}],
		[IWorkspaceTrustManagementService, { isWorkspaceTrusted: () => true, onDidChangeTrust: Event.None }],
		[IWorkingCopyService, { dirtyWorkingCopies: [], onDidChangeDirty: dirtyChanges.event, isDirty: uri => dirty && uri.path === rule.path }],
		[IPathService, { userHome: () => home }],
		[IPromptsService, { getDisabledPromptFiles: () => disabled, onDidChangeSkills: skillsChanged.event }],
		[ICustomizationHarnessService, { onDidChangeSlashCommands: Event.None, getSlashCommands: async () => [
			{ uri: skillUri, storage: PromptsStorage.local, type: PromptsType.skill, name: 'review', description: 'Review notes', userInvocable: true },
		] }],
	]);
	if (hasSkills) {
		const catalog = await discoverStudioSkills({ get: id => sourceServices.get(id) }, sessionResource, root, CancellationToken.None);
		const skills = new TurnSkills(catalog.map(skill => ({ ...skill, selected: true })));
		if (skills.manual.length !== 1) { throw new Error('Expected one manually selected project skill'); }
		const signal = new AbortController().signal;
		await skills.invocation(skills.manual[0], 'manual', 'test', { recorder, messages, options, tools: [] }).run(signal, signal, () => true);
	}
	stage('recording the request');
	await recorder.prepareGitContext(system);
	const catalog = withPolicy === 'static' ? getBuiltInTools()
		: withPolicy ? [{ name: 'read_file', description: 'PRIVATE_READ', input_schema: { type: 'object', properties: {}, required: [] } }] : [];
	const tools = catalog.length ? catalog.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input_schema } })) : undefined;
	if (!teamOnly) {
		const trace = new ModelRequestTrace('openai', recorder.observe('chat', { messages, tools: catalog, options }));
		trace.submitted(JSON.stringify(plan ? { messages, tools, ...plan.fields, stream_options: { include_usage: true } } : { messages }), plan?.url);
		trace.response(200);
	}
	if (members) {
		for (const [i, member] of members.entries()) {
			for (const child of [undefined, 1]) {
				const participant = recorder.createDelegate(i + 1, child, member);
				const task = 'PRIVATE_RULE_' + (child ?? 'member');
				const memberSystem = 'PRIVATE_MEMBER' + loadedRules.instructions;
				const messages = [{ role: 'system', content: memberSystem }, { role: 'user', content: task }];
				const budget = { maxTokens: 8000, maxContextTokens: 128000, contextWindowSource: 'fallback' };
				const [base, system, user] = withSystemPrompt(messages);
				const offered = getBuiltInTools().filter(tool => tool.name === 'read_file'
					|| !teamOnly && (child ? tool.name === 'run_command' : tool.name === 'edit_file')).map(withoutCommandOutputFile);
				if (!child) { offered.push(memberAgentTool(teamOnly ? 'Explore' : 'general-purpose'), memberMessageTool()); }
				const body = { model: member.label.modelId, max_tokens: budget.maxTokens, stream: true,
					tools: i ? offered : offered.map(({ name, description, input_schema }) => ({ type: 'function', function: { name, description, parameters: input_schema } })),
					...i ? { system: [base, system].map(message => ({ type: 'text', text: message.content })), messages: [user] } : { messages: [base, system, user] } };
				const memberRules = loadedRules.ruleScope && { scope: loadedRules.ruleScope, system: memberSystem };
				const attempt = new ModelRequestTrace(member.label.apiType, participant.observe('chat', { messages, tools: offered, options: budget, taskWithRules: task, memberRules }));
				attempt.submitted(JSON.stringify(body), endpoint + (i ? '/messages' : '/chat/completions'));
				attempt.response(200);
			}
		}
	}
	if (teamOnly) {
		if (recorder.data.question || recorder.data.modelInput || recorder.data.attempts.length !== 4) { throw new Error('Unexpected planning request'); }
	} else if (emptyGlobal) {
		if (recorder.data.personalRule?.v !== 2 || recorder.data.personalRule.source !== null || documents.length
			|| recorder.data.sources.some(source => source.globalRule)) { throw new Error('Expected a metadata-only global rule receipt'); }
	} else if (primary) {
		const proof = recorder.data.rootRule;
		if (proof?.v !== (directory ? 4 : 3) || proof.additional?.length !== (primary === 'legacy' ? 3 : 1)
			|| directory && (proof.directory?.versions.length !== 4 || (proof.witness === null) !== (directory !== 'legacy')
				|| /PRIVATE|分页|src\//.test(JSON.stringify(recorder.data)))
			|| proof.diskBytes !== (primary === 'file' ? VSBuffer.fromString(original).byteLength : 0)
			|| (proof.version === null) !== (primary === 'legacy') || (proof.source === null) === (primary === 'file')
			|| documents.length !== (primary === 'blank' ? 0 : 1) + Number(directory === 'legacy')) { throw new Error('Unexpected project root rules'); }
	} else if (recorder.data.localRules?.v !== (initiallyEmpty ? 2 : 1) || documents.length !== (initiallyEmpty ? 0 : 1)
		|| personal && (!recorder.data.personalRule || !recorder.data.userMemory)) {
		throw new Error('Unexpected submitted rule set');
	}
	if (members && recorder.data.attempts.filter(item => item.memberTools).length !== 4) { throw new Error('Missing member tool versions'); }
	if (settings !== undefined && recorder.data.projectSettings?.present !== settings) { throw new Error('Missing submitted configuration'); }
	if (hasSkills && recorder.data.projectSkills?.versions.length !== 1) { throw new Error('Missing submitted project skill'); }
	if (!!withPolicy !== !!recorder.data.toolPolicy || (withPolicy === 'static') !== (recorder.data.toolPolicy?.v === 2)) {
		throw new Error('Unexpected tool policy receipt');
	}
	if (withModel && (!teamOnly && !recorder.data.modelInput || /PRIVATE|private\.invalid/.test(JSON.stringify(recorder.data)))) { throw new Error('Missing or unsafe model receipt'); }
	let presenceChecks = 0;
	if (emptyGlobal) {
		const stat = files.stat.bind(files);
		files.stat = (...args) => {
			if (args[0].path.startsWith(home.path + '/')) { presenceChecks++; }
			return stat(...args);
		};
	}
	let reads = 0, configReads = 0, silentChangeAt = Infinity;
	let primaryReads = 0, silentRuleAt = Infinity, additionalReads = 0;
	const readFile = files.readFile.bind(files);
	files.readFile = async (...args) => {
		if (primary && /\/(?:AISTUDIO|AGENTS|CLAUDE)\.md$/.test(args[0].path)) { additionalReads++; }
		if (primary && args[0].path === rule.path) {
			reads++;
			const read = await readFile(...args);
			return ++primaryReads === silentRuleAt ? { ...read, value: VSBuffer.fromString(original.replace('PRIVATE_RULE', 'PRIVATE_EDIT')) } : read;
		}
		if (args[0].path !== config.path) { reads++; return readFile(...args); }
		const changed = ++configReads >= silentChangeAt;
		const result = await readFile(...args);
		return changed ? { ...result, value: VSBuffer.fromString(originalConfig.replace('PRIVATE_MODEL', 'PRIVATE_OTHER')) } : result;
	};
	const list = provider.readdir.bind(provider);
	request.response = {
		requestId: request.id, isComplete: true, isCanceled: false, shouldBeBlocked: blocked,
		response: { value: [] }, ...(documents.length && { usedContext: { documents } }),
		result: { metadata: { studioInput: JSON.parse(JSON.stringify(recorder.data)) } },
	};
	const model = { sessionResource, getRequests: () => [request], onDidDispose: Event.None, onDidChange: Event.None };
	const activeContainer = document.querySelector('main');
	activeContainer.className = 'monaco-workbench vs-dark';
	activeContainer.style.padding = '0';
	const profiles = lifetime.add(new Emitter());
	const sessionStorage = lifetime.add(new InMemoryStorageService());
	const updateSessionRule = async text => sessionRuleSnapshot(sessionStorage, { id: 'fixture', folders: [folder] }, profile, sessionResource).save(text, () => {});
	if (sessionRules !== undefined) {
		if (!recorder.data.sessionRule) { throw new Error('Missing session rule receipt'); }
		await updateSessionRule(sessionRules);
	}
	const services = new Map([
		...sourceServices,
		[IStorageService, {
			get: (key, scope) => key === 'aiStudio.workspaceModels.v1.' + profile ? selectionKey : sessionStorage.get(key, scope),
			onDidChangeValue: (scope, key, store) => key?.startsWith('ai-studio.sessionRules.') ? sessionStorage.onDidChangeValue(scope, key, store) : selected.event,
		}],
		[IChatService, { getSession: () => model }],
		[IInstantiationService, { invokeFunction: (fn, ...args) => fn(accessor, ...args) }],
		[IAIModelService, models],
		[ILanguageModelsConfigurationService, {
			getLanguageModelsProviderGroups() { groupReads++; return groups; }, onDidChangeLanguageModelGroups: groupChanges.event,
		}],
		[IUserMemoryStore, {
			readSummaries: async () => { memoryReads++; return summaries; }, watchSummaries: () => ({ dispose() {} }),
		}],
		[IWorkbenchLayoutService, { activeContainer }],
		[IProjectMemoryService, {}], [IEditorService, {}], [IUserDataProfileService, {
			get currentProfile() { return { id: changedProfile ? 'other' : profile }; }, onDidChangeCurrentProfile: profiles.event,
		}],
	]);
	const accessor = { get: id => services.get(id) };
	let requests = 0;
	const previous = globalThis.vscode;
	globalThis.vscode = { ipcRenderer: { invoke: async channel => {
		if (channel !== 'vscode:ai-studio:gitBaseline') { throw new Error(channel); }
		requests++;
		return { baseline, matches: [], contents };
	} } };
	stage('opening the review');
	const closed = showStartReview(accessor, model, { id: request.id, turn: 1 }, lifetime);
	const proof = request.response.result.metadata.studioInput[primary ? 'rootRule' : settings !== undefined ? 'projectSettings' : personal ? 'personalRule' : 'localRules'];
	const originalScope = proof?.scope;
	let waiting = false;
	const gate = Promise.withResolvers();
	return {
		updateSessionRule,
		changeRuleOnRead(offset) { silentRuleAt = primaryReads + offset; },
		directoryRules: add => write(add ? 'PRIVATE_ADDED' : undefined, URI.joinPath(root, 'src/分页/AGENT.md')),
		additionalReads: () => additionalReads,
		async additionalRules(add) {
			if (!primary) { throw new Error('No root rule fixture'); }
			for (const name of primary === 'legacy' ? ['AISTUDIO.md', 'AGENTS.md'] : ['AISTUDIO.md']) {
				await write(add ? 'PRIVATE_ADDITIONAL' : undefined, URI.joinPath(root, name));
			}
		},
		blank: () => write(''),
		change: () => write(original.replace('  \n', ' \t\n')),
		remove: () => write(undefined),
		restore: () => write(original),
		writeConfig: action => write({
			add: originalConfig, change: originalConfig.replace('write_file', 'read_file'), invalid: '{', remove: undefined,
		}[action], config),
		configReads: () => configReads,
		groupReads: () => groupReads,
		changeSkill: action => write({ change: originalSkill.replace('FLOW_A', 'FLOW_B'), restore: originalSkill, remove: undefined }[action], skillUri),
		toggleSkill(enabled) {
			if (enabled) { disabled.delete(skillUri); } else { disabled.add(skillUri); }
			skillsChanged.fire();
		},
		replaceSkillAttachment() {
			request.variableData.variables = [toPromptFileVariableEntry(URI.joinPath(home, 'skills/review/SKILL.md'), PromptFileVariableKind.PromptFile)];
		},
		partialTeamHistory() {
			const members = request.response.result.metadata.studioInput.attempts.filter(item => item.memberTask);
			delete members.at(-1).memberConnection;
			delete members.at(-1).memberTools;
			for (const item of members) {
				item.sharedRules = 'unverified';
				if (item.memberRules) { item.memberRules.state = 'unverified'; }
			}
		},
		omitMemberTools() {
			const members = request.response.result.metadata.studioInput.attempts.filter(item => item.memberTask);
			delete members.at(-1).memberTools;
		},
		changeTeam(action, silent = false) {
			if (action === 'restrict' || action === 'allow') {
				selectionKey = action === 'restrict' ? JSON.stringify([roster.models[0].id]) : undefined;
				if (!silent) { selected.fire(); }
			} else {
				groups = structuredClone(saved);
				if (action === 'window') { groups[1].settings.Worker.contextWindowTokens = 64000; }
				if (action === 'missing') { groups[1].settings.Worker.modelId = 'PRIVATE_OTHER'; }
				if (action === 'extra') { groups.push({ vendor: 'ai-studio', name: 'Extra', settings: { Extra: { modelId: 'PRIVATE_EXTRA', endpoint, apiType: 'openai' } } }); }
				if (!silent) { groupChanges.fire(groups); }
			}
		},
		builtInCount: () => catalog.length,
		// Simulate an upgrade without loading another application. Only the
		// saved version stamps change, never the live prompt or definitions.
		previousVersion(kind) {
			const old = structuredClone(recorder.data.toolPolicy);
			if (kind === 'prompt' || kind === 'both') { old.builtIns.prompt = '9'.repeat(64); }
			if (kind === 'tools' || kind === 'both') { old.builtIns.definitions[0] = '8'.repeat(64); }
			if (kind === 'legacy') { delete old.builtIns; old.v = 1; }
			request.response.result.metadata.studioInput.toolPolicy = old;
		},
		updatePolicy(mode, silent = false) {
			const patch = {
				write: { 'ai.toolPermissions': { edit_file: 'confirm' } },
				sandbox: { 'ai.commandSandbox': 'off' },
				approval: { 'ai.commandApproval': 'all' },
				external: { 'ai.toolPermissions': { 'extension:PRIVATE': 'deny' } },
				invalid: { 'ai.commandApproval': 'unexpected' },
				reset: { 'ai.toolPermissions': {}, 'ai.commandSandbox': 'required', 'ai.commandApproval': 'unsafe' },
			}[mode];
			Object.assign(values, patch);
			if (!silent) { permissions.fire({ affectsConfiguration: key => Object.hasOwn(patch, key) }); }
		},
		updateModel(change, silent = false) {
			if (change === 'fallback' || change === 'project') {
				groups = change === 'fallback' ? [] : saved;
				if (!silent) { groupChanges.fire(groups); }
			} else if (change === 'disconnect' || change === 'reconnect') {
				models.connectionState = change === 'disconnect' ? 'unconfigured' : 'configured';
				models.connection = {};
				if (!silent) { connectionChanges.fire(); }
			} else {
				const params = {
					tokens: { 'ai.chat.maxTokens': 768 }, model: { 'ai.modelId': 'PRIVATE_OTHER' },
					path: { 'ai.apiBase': endpoint + '/alternate' }, query: { 'ai.apiBase': endpoint + '?key=PRIVATE' },
					both: { 'ai.apiBase': endpoint + '/alternate', 'ai.modelContextTokens': 64000 }, reset: defaults,
				}[change];
				Object.assign(values, defaults, params);
				if (!silent) { permissions.fire({ affectsConfiguration: key => Object.hasOwn(params, key) }); }
			}
		},
		changeOnRead(offset) { silentChangeAt = configReads + offset; },
		reads: () => reads,
		presenceChecks: () => presenceChecks,
		memoryReads: () => memoryReads,
		setDirty(value) { dirty = value; dirtyChanges.fire({ resource: rule }); },
		switchProfile(value) { changedProfile = value; profiles.fire(); },
		failListing(value) {
			provider.readdir = value ? async () => { throw new Error('Listing unavailable'); } : list;
		},
		switchScope(other) { proof.scope = other ? '0'.repeat(64) : originalScope; },
		delayRead() {
			const read = files.readFile.bind(files);
			files.readFile = async (...args) => {
				const result = await read(...args);
				waiting = true;
				await gate.promise;
				return result;
			};
		},
		waiting: () => waiting,
		deny() {
			permitted = false;
			permissions.fire({ affectsConfiguration: () => true });
			gate.resolve();
		},
		requests: () => requests,
		async finish() {
			try { return await closed; }
			finally { globalThis.vscode = previous; lifetime.dispose(); }
		},
	};
}
