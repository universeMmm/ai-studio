/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio - Context Service
 *  Assemblies the full agent context: editor snapshot, index search results,
 *  conversation history, and active plan.  Centralizes prompt construction
 *  so Agent doesn't assemble its own strings.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../base/common/lifecycle.js';
import { env } from '../../../base/common/process.js';
import { dirname, isEqual, relativePath } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { createDecorator } from '../../../platform/instantiation/common/instantiation.js';
import { editorContextHeader, editorSelectionPrefix, IStudioEditorContext } from './studioEditorContext.js';
import type { AIMessage, CodeSnippet } from '../common/aiTypes.js';
import { SYSTEM_PROMPT } from '../common/systemPrompt.js';
import { ConversationMemory } from '../common/conversationMemory.js';
import { inspectGlobalRulePresence } from './personalRulePresence.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../platform/workspace/common/workspace.js';
import { inProject, ProjectRules, rulePriority, sameProjectFile } from '../common/projectRules.js';
import { projectConfigPath } from '../common/projectConfiguration.js';
import { projectTemplateBlock } from '../common/projectTemplateInput.js';
import { inspectAdditionalRootRules } from '../common/rootRuleInput.js';
import { captureDirectoryRules } from '../common/directoryRuleInput.js';
import type { RuleScope } from '../common/ruleFiles.js';
import { sessionRuleBlock } from '../common/sessionRuleInput.js';
import { inputModelIdentity, type InputRecorder } from '../common/inputRecord.js';
import { localRuleRange } from '../common/localRuleInput.js';
import { inspectLocalRuleDirectory } from '../common/localRuleDirectory.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { userMemoryBlock } from '../common/userMemoryInput.js';
import { IUserMemoryStore } from '../common/userMemoryStore.js';

export const IAIContextService = createDecorator<IAIContextService>('aiContextService');
const editorSelectionLimit = 200;

export interface BuildContextInput {
	inputRecorder?: InputRecorder;
	/** Also applies to callers without a selected project. */
	personalRule?: { allowed(): boolean; included?(): void };
	sessionRules?: string;
	onInstructions?: (block: string, scope: RuleScope | undefined) => void;
	/** Policy can change while the local memory directory is being read. */
	canIncludeUserMemory?: () => boolean;
	onUserMemoryIncluded?: () => void;
	/** A missing root in an explicit scope must never fall back to the first folder. */
	project?: {
		readonly root?: URI;
		readonly target?: URI;
		readonly trusted: boolean;
		readonly promptTemplate?: string;
		readonly configUri?: URI;
		readonly configDisk?: number;
		readonly configDigest?: string;
		readonly canVerifyLocalRules?: () => boolean;
	};
	/** A source comparison must not import a new editor selection from the current window. */
	excludeActiveEditor?: boolean;
	instruction: string;
	memory: ConversationMemory;
	topK: number;
}

/** Shared by new turns and explicitly restarted delegates. Never import the active editor during a restart. */
export async function loadAgentInstructions(files: IFileService, log: ILogService, folders: URI[], project: BuildContextInput['project'],
	inputRecorder?: InputRecorder, system: AIMessage = { role: 'system', content: '' }, personalRule?: BuildContextInput['personalRule'], sessionRules?: string) {
	const root = project
		? folders.find(folder => project.trusted && isEqual(folder, project.root) && inProject(folder, folder, folders))
		: folders[0];
	const homeDir = env.HOME || env.USERPROFILE;
	const rules = new ProjectRules(root?.fsPath ?? '.', files, log, homeDir);
	let instructions = '';
	const config = project?.configUri;
	if (root && project?.promptTemplate && (!config || (isEqual(config, URI.joinPath(root, projectConfigPath)) && inProject(config, root, folders)))) {
		instructions = projectTemplateBlock(project.promptTemplate);
		if (config) {
			inputRecorder?.projectTemplate(config, root, project.configDisk, project.configDigest, instructions, system);
		} else {
			inputRecorder?.source({ kind: 'rules', treatment: 'included' }, system);
		}
	}
	const rulesStart = (typeof system.content === 'string' ? system.content.length : 0) + instructions.length;
	let candidates = false;
	let globalRule = false;
	let projectRules = !!instructions;
	const canVerify = () => {
		try { return project?.canVerifyLocalRules?.() ?? true; }
		catch { return false; }
	};
	const canIncludePersonalRule = () => {
		try { return (!project || project.trusted && (!project.root || !!root)) && (personalRule?.allowed() ?? canVerify()); }
		catch { return false; }
	};
	let rootFiles: ReturnType<typeof inspectAdditionalRootRules> | undefined;
	let directoryFiles: ReturnType<typeof captureDirectoryRules> | undefined;
	let witness: { uri: URI; source: number } | undefined;
	const target = project?.target;
	instructions += await rules.load({
		folders, target,
		onLocalCandidates: () => { candidates = true; },
		onRootRule: (value, offset) => {
			if (inputRecorder && project?.trusted && root && folders.length === 1 && canVerify()) {
				inputRecorder.rootRule(root, value, system, offset === undefined ? undefined : rulesStart + offset);
			}
		},
		canIncludePersonalRule,
		onRootFiles: inputRecorder && root && project?.trusted && folders.length === 1 ? (physical, legacy, loaded) => {
			const current = () => inputRecorder.canObserveRootFiles && canVerify();
			if (current()) {
				rootFiles = inspectAdditionalRootRules(files, root, physical, legacy, current, { phase: 'capture', loaded });
				// The submitted rule is a native reference to the same directory.
				// Otherwise the original explicit target must be available at review.
				directoryFiles = captureDirectoryRules(files, root, physical, witness?.uri ?? target, current, loaded);
			}
		} : undefined,
		onRule: (uri, folder, raw, disk, offset, local, personal) => {
			if (personal) {
				globalRule = true;
				personalRule?.included?.();
			} else {
				projectRules = true;
			}
			if (!inputRecorder) { return; }
			// The prompt contains the trimmed rule, not its heading, BOM or padding.
			const source = inputRecorder.data.sources.length;
			if (personal) {
				inputRecorder.source({ kind: 'rules', treatment: 'included', globalRule: true }, system);
			} else {
				inputRecorder.document({ kind: 'rules', treatment: 'included', disk }, uri, folder, localRuleRange(raw),
					system, { offset: rulesStart + offset, length: raw.trim().length });
				if (target && folder && !local && !isEqual(dirname(uri), folder) && isEqual(dirname(uri), dirname(target))) {
					witness = { uri, source };
				}
			}
			if (local && project?.trusted && root && folders.length === 1) {
				inputRecorder.localRule(source, local.value, local.count, rulesStart + offset);
			}
			if (personal && project?.trusted && root && folders.length === 1 && canVerify()) {
				inputRecorder.personalRule(source, root, personal.home, personal.name, personal.label, personal.value, rulesStart + offset);
			}
		},
	});
	if (rootFiles && inputRecorder) {
		const [files, directory] = await Promise.all([rootFiles, directoryFiles]);
		inputRecorder.completeRootRules(system, instructions, files, canVerify(), directory, witness?.source);
	}
	// A skipped file and a failed directory listing both yield an empty
	// prompt. Only an independently confirmed absence can be compared later.
	if (!candidates && inputRecorder?.canObserveEmptyRules && root && folders.length === 1 && project?.trusted) {
		const current = () => inputRecorder.canObserveEmptyRules && canVerify();
		if (await inspectLocalRuleDirectory(files, root, current) === 'empty' && current()) {
			inputRecorder.emptyLocalRules(root, system, instructions);
		}
	}
	if (!globalRule && homeDir && root && project?.trusted && folders.length === 1 && inputRecorder?.canObserveEmptyGlobalRule) {
		const current = () => canVerify() && canIncludePersonalRule() && inputRecorder.canObserveEmptyGlobalRule
			&& (env.HOME || env.USERPROFILE) === homeDir;
		const home = URI.file(homeDir);
		const observed = await inspectGlobalRulePresence(files, root, home, current);
		if (observed && observed !== 'present' && current()) {
			inputRecorder.emptyGlobalRule(root, home, observed, system, instructions);
		}
	}
	let ruleScope: RuleScope | undefined = globalRule ? projectRules ? 'both' : 'global' : projectRules ? 'project' : undefined;
	if (sessionRules !== undefined && project?.trusted) {
		if (sessionRules.trim() && !instructions.includes(rulePriority)) { instructions += rulePriority; }
		inputRecorder?.sessionRule(sessionRules, system, instructions, folders.length === 1 ? root : undefined);
		if (sessionRules.trim()) {
			instructions += sessionRuleBlock(sessionRules);
			ruleScope = globalRule ? projectRules ? 'all' : 'globalSession' : projectRules ? 'projectSession' : 'session';
		}
	}
	return { root, instructions, ruleScope };
}

export interface IAIContextService {
	readonly _serviceBrand: undefined;
	buildContext(input: BuildContextInput): Promise<AIMessage[]>;
	getEditorContext(): { filePath: string; languageId: string; line: number; column: number; selection: string };
	searchRelevant(query: string, topK: number): Promise<CodeSnippet[]>;
}

export class AIContextService extends Disposable implements IAIContextService {
	declare readonly _serviceBrand: undefined;

	constructor(
		@IStudioEditorContext private readonly editorContext: IStudioEditorContext,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IUserMemoryStore private readonly userMemoryStore: IUserMemoryStore,
	) { super(); }

	// ---- Public API ---------------------------------------------------------

	async buildContext(input: BuildContextInput): Promise<AIMessage[]> {
		const messages: AIMessage[] = [];
		let systemPrompt = SYSTEM_PROMPT + '\n';
		const system: AIMessage = { role: 'system', content: systemPrompt };
		const { project, inputRecorder } = input;
		const { id, folders: workspaceFolders } = this.workspaceContextService.getWorkspace();
		const folders = workspaceFolders.map(folder => folder.uri);
		const sameWorkspace = () => {
			const live = this.workspaceContextService.getWorkspace();
			return live.id === id && live.folders.length === folders.length && live.folders.every((f, i) => isEqual(f.uri, folders[i]));
		};
		const scoped = project && { ...project, canVerifyLocalRules: () => sameWorkspace() && (project.canVerifyLocalRules?.() ?? true) };
		const { root, instructions, ruleScope } = await loadAgentInstructions(this.fileService, this.logService, folders, scoped, inputRecorder, system, {
			allowed: () => sameWorkspace() && (input.personalRule?.allowed() ?? project?.canVerifyLocalRules?.() ?? true),
			included: () => input.personalRule?.included?.(),
		}, input.sessionRules);
		input.onInstructions?.(instructions, ruleScope);
		systemPrompt += instructions;

		// 1. Editor context
		const editor = input.excludeActiveEditor ? undefined : project
			? root && await this.projectEditor(root, folders)
			: this.editorContext.readActiveEditor(editorSelectionLimit);
		if (editor && editor.uri.scheme === 'file' && !isSensitiveFile(editor.uri.fsPath)) {
			const { uri, languageId, line, column, selection } = editor;
			const prefix = editorSelectionPrefix(selection, editorSelectionLimit);
			const header = editorContextHeader(uri, languageId, line, column);
			systemPrompt += header;
			if (prefix) { systemPrompt += '\nSelection: ' + prefix; }
			inputRecorder?.document({
				kind: 'editor', treatment: !prefix ? 'path' : prefix.length < selection.length ? 'truncated' : 'included',
				model: inputModelIdentity(editor.modelId), version: editor.version,
			}, uri, this.workspaceContextService.getWorkspaceFolder(uri)?.uri, editor.range, system,
			prefix ? { offset: systemPrompt.length - prefix.length, length: prefix.length }
				: { offset: systemPrompt.length - header.length, length: header.length });
			systemPrompt += '\n';
		}

		// 2. User memory context. The body is only available via an explicit tool call.
		const mayRead = () => project?.trusted !== false && (input.canIncludeUserMemory?.() ?? true);
		try {
			if (this.userMemoryStore && mayRead()) {
				const entries = await this.userMemoryStore.list();
				if (entries.length && mayRead()) {
					const block = userMemoryBlock(entries);
					input.onUserMemoryIncluded?.();
					inputRecorder?.userMemory(entries.length, block, systemPrompt.length, system);
					systemPrompt += block;
				}
			}
		} catch { /* memory unavailable */ }

		system.content = systemPrompt;
		messages.push(system);

		// 3. Conversation history
		const historyMsgs = input.memory.toMessages();
		input.inputRecorder?.bindHistory(historyMsgs, input.memory.turns);
		for (const m of historyMsgs) { messages.push(m); }

		// 4. Current instruction
		const user: AIMessage = { role: 'user', content: input.instruction };
		input.inputRecorder?.bindInstruction(user);
		messages.push(user);

		return messages;
	}

	getEditorContext(): { filePath: string; languageId: string; line: number; column: number; selection: string } {
		const editor = this.editorContext.readActiveEditor(editorSelectionLimit);
		if (!editor || editor.uri.scheme !== 'file') { return { filePath: '', languageId: '', line: 0, column: 0, selection: '' }; }
		const { uri, languageId, line, column, selection } = editor;
		return { filePath: uri.fsPath, languageId, line, column, selection };
	}

	private async projectEditor(root: URI, folders: readonly URI[]) {
		const include = (uri: URI) => inProject(uri, root, folders);
		const editor = this.editorContext.readActiveEditor(editorSelectionLimit, include);
		if (!editor || !include(editor.uri)) { return undefined; }
		// Allow the workspace itself to be a link, but never attach a selection
		// through a path that resolves to another project or sensitive file.
		try {
			const [physical, file, ...others] = await Promise.all([
				this.fileService.realpath(root), this.fileService.realpath(editor.uri),
				...folders.filter(folder => folder.scheme === 'file' && !isEqual(folder, root)).map(folder => this.fileService.realpath(folder).catch(() => undefined)),
			]);
			const path = relativePath(root, editor.uri);
			const physicalFolders = others.filter((uri): uri is URI => !!uri);
			if (!path || !physical || !file || !inProject(file, physical, physicalFolders) || !sameProjectFile(file, URI.joinPath(physical, path))) { return undefined; }
		} catch { return undefined; }
		if (!isEqual(this.workspaceContextService.getWorkspaceFolder(editor.uri)?.uri, root)) { return undefined; }
		return editor;
	}

	async searchRelevant(query: string, topK: number): Promise<CodeSnippet[]> {
		// Delegate to IndexService at call site — this stub is kept for DI interface compatibility
		return [];
	}
}
