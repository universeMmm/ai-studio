/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Test Mock Factory
 *  Typed mock implementations of all AI service interfaces.
 *  Use these instead of hand-written `as any` mocks — constructor signature
 *  changes will cause compile-time errors here, not silent test failures.
 *--------------------------------------------------------------------------------------------*/

import type { IStudioFileEdits } from '../../../../src/vs/platform/ai/browser/studioFileEdits.js';
import type { IAIModelService } from '../../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IAIIndexService } from '../../../../src/vs/platform/ai/browser/aiIndexService.js';
import type { IAIContextService, BuildContextInput } from '../../../../src/vs/platform/ai/browser/aiContextService.js';
import type { IStudioAgentMiddlewareService } from '../../../../src/vs/platform/ai/common/agentMiddleware.js';
import type { AIMessage, AITool, AIRequestOptions, AIStreamCallbacks, AICompletionOptions, AICompletionCallbacks, FileContext, AIModel, CodeSnippet } from '../../../../src/vs/platform/ai/common/aiTypes.js';
import type { IFileContent, IFileService } from '../../../../src/vs/platform/files/common/files.js';
import { FileService } from '../../../../src/vs/platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../../src/vs/platform/files/common/inMemoryFilesystemProvider.js';
import { type ILogService, NullLogService } from '../../../../src/vs/platform/log/common/log.js';
import type { IConfigurationService } from '../../../../src/vs/platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { DiffStore, type IDiffStore } from '../../../../src/vs/workbench/contrib/aiDiffApply/browser/diffStore.js';
import type { IMarkerService } from '../../../../src/vs/platform/markers/common/markers.js';
import { type IWorkspaceContextService, type IWorkspace, WorkspaceFolder } from '../../../../src/vs/platform/workspace/common/workspace.js';
import { AIAgentService } from '../../../../src/vs/platform/ai/browser/aiAgentService.js';
import { TaskManager } from '../../../../src/vs/platform/ai/common/taskManager.js';
import { UserMemoryStore } from '../../../../src/vs/platform/ai/common/userMemoryStore.js';
import { SubAgentManager } from '../../../../src/vs/platform/ai/browser/subAgentManager.js';
import { VSBuffer } from '../../../../src/vs/base/common/buffer.js';
import { Emitter, Event } from '../../../../src/vs/base/common/event.js';
import { isEqualOrParent } from '../../../../src/vs/base/common/resources.js';
import { URI } from '../../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../../src/vs/base/test/common/mock.js';

// ── AI Model Service ──────────────────────────────────────────

export class MockAIModelService implements IAIModelService {
	declare readonly _serviceBrand: undefined;
	currentProviderId: 'openai' = 'openai';
	currentModelId = 'mock-model';
	currentModelName = 'Mock Model';
	readonly connectionState = 'configured' as const;
	readonly onDidChangeConnectionState = Event.None;
	readonly hasChatResponse = false;
	readonly onDidReceiveFirstChatResponse = Event.None;

	private _script: Array<{ type: string; toolName?: string; toolInput?: Record<string, unknown>; text?: string }> = [];
	private _turn = 0;

	setScript(script: Array<{ type: string; toolName?: string; toolInput?: Record<string, unknown>; text?: string }>): void {
		this._script = script;
		this._turn = 0;
	}

	streamChat(_messages: AIMessage[], _tools: AITool[], _options: AIRequestOptions, callbacks: AIStreamCallbacks): AbortController {
		const action = this._script[this._turn++] || { type: 'end_turn' as const };
		if (action.type === 'end_turn') {
			setTimeout(() => callbacks.onDone('end_turn'), 1);
		} else if (action.type === 'tool_use') {
			setTimeout(() => {
				callbacks.onToolUse(action.toolName || 'read_file', action.toolInput || {}, 'call_1');
				callbacks.onDone('tool_use');
			}, 1);
		} else if (action.type === 'error') {
			setTimeout(() => callbacks.onError(new Error('mock error')), 1);
		} else if (action.type === 'text') {
			setTimeout(() => {
				callbacks.onToken(action.text || '');
				callbacks.onDone('end_turn');
			}, 1);
		}
		return new AbortController();
	}

	streamCompletion(_prefix: string, _suffix: string, _fc: FileContext, _opts: AICompletionOptions, callbacks: AICompletionCallbacks): AbortController {
		setTimeout(() => callbacks.onDone(''), 1);
		return new AbortController();
	}

	async embed(_texts: string[]): Promise<number[][]> { return [[0.1, 0.2, 0.3]]; }
	async listModels(): Promise<AIModel[]> { return [{ id: 'mock', name: 'Mock', maxTokens: 1000, supportsThinking: false, supportsPromptCaching: false }]; }
}

// ── Index Service ─────────────────────────────────────────────

export class MockAIIndexService implements IAIIndexService {
	declare readonly _serviceBrand: undefined;
	isReady = false;
	private readonly _onDidBecomeReady = new Emitter<void>();
	onDidBecomeReady = this._onDidBecomeReady.event;
	onDidChangeStats = this._onDidBecomeReady.event;
	stats = { totalFiles: 0, totalChunks: 0, lastIndexedAt: 0, isReady: false, enabled: true, state: 'idle' as const, processed: 0, total: 0, limited: false, memoryBytes: 0, memoryLimitBytes: 0, memoryLimited: false };
	cancel(): void { }

	async search(_query: string, _topK: number): Promise<CodeSnippet[]> { return []; }
	async reindex(): Promise<void> { }
	async indexFile(_fp: string): Promise<void> { }
	async removeFile(_fp: string): Promise<void> { }
}

// ── Context Service ───────────────────────────────────────────

export class MockAIContextService implements IAIContextService {
	declare readonly _serviceBrand: undefined;

	async buildContext(_input: BuildContextInput): Promise<AIMessage[]> {
		return [{ role: 'system', content: 'You are a test coding agent.' }];
	}

	getEditorContext(): { filePath: string; languageId: string; line: number; column: number; selection: string } {
		return { filePath: '/test.ts', languageId: 'typescript', line: 1, column: 1, selection: '' };
	}

	async searchRelevant(_query: string, _topK: number): Promise<CodeSnippet[]> { return []; }
}

// ── Log Service ───────────────────────────────────────────────

export { NullLogService as MockLogService };

// ── Configuration Service ─────────────────────────────────────

export class MockConfigurationService extends TestConfigurationService {
	setValue(key: string, value: unknown): void { void this.setUserConfiguration(key, value); }
	override updateValue(key: string, value: unknown): Promise<void> { return this.setUserConfiguration(key, value); }
}

// ── File Service ──────────────────────────────────────────────

export class MockFileService extends FileService {
	private seeded = Promise.resolve();

	constructor(log: ILogService = new NullLogService()) {
		super(log);
		this._register(this.registerProvider('file', this._register(new InMemoryFileSystemProvider())));
	}

	// Callers seed a fixture synchronously. Finish those writes before reading it.
	setFile(path: string, content: string): void {
		this.seeded = this.seeded.then(async () => { await this.writeFile(URI.file(path), VSBuffer.fromString(content)); });
	}

	override async readFile(...args: Parameters<IFileService['readFile']>): Promise<IFileContent> {
		await this.seeded;
		return super.readFile(...args);
	}

	// This fixture has no symbolic links; its virtual resources are already canonical.
	override async realpath(uri: URI): Promise<URI> { return uri; }
}

// ── Diff Store ────────────────────────────────────────────────

export class MockDiffStore extends DiffStore {
	constructor(files: IFileService = new MockFileService(), log: ILogService = new NullLogService()) {
		super(files, log);
	}
}

// ── Marker Service ────────────────────────────────────────────

export class MockMarkerService implements Partial<IMarkerService> {
	_serviceBrand: undefined;
	read: IMarkerService['read'] = () => [];
}

// ── Workspace Context Service ─────────────────────────────────

export class MockWorkspaceContextService implements Partial<IWorkspaceContextService> {
	_serviceBrand: undefined;
	getWorkspaceFolder = (uri: URI) => this.getWorkspace().folders.find(folder => isEqualOrParent(uri, folder.uri)) ?? null;
	getWorkspace = (): IWorkspace => ({
		id: 'test-workspace',
		folders: [new WorkspaceFolder({ uri: URI.file('/tmp/test-workspace'), name: 'test-workspace', index: 0 })],
	});
}

// ── Agent Deps Factory ────────────────────────────────────────

export const testFileEdits: IStudioFileEdits = {
	_serviceBrand: undefined, useNative: false, dirtyDocument: async () => undefined, isDirty: () => false, review: async () => false
};

export interface AgentTestDeps {
	middlewareService: IStudioAgentMiddlewareService;
	fileEdits: IStudioFileEdits;
	aiModelService: IAIModelService;
	indexService: IAIIndexService;
	contextService: IAIContextService;
	fileService: IFileService;
	logService: ILogService;
	configurationService: IConfigurationService;
	diffStore: IDiffStore;
	markerService: IMarkerService;
	workspaceContextService: IWorkspaceContextService;
}

export function createAgentDeps(overrides?: Partial<AgentTestDeps>): AgentTestDeps {
	const logService = overrides?.logService ?? new NullLogService();
	const fileService = overrides?.fileService ?? new MockFileService(logService);
	const defaults: AgentTestDeps = {
		middlewareService: upcastPartial<IStudioAgentMiddlewareService>({ active: false }),
		fileEdits: testFileEdits,
		aiModelService: new MockAIModelService(),
		indexService: new MockAIIndexService(),
		contextService: new MockAIContextService(),
		fileService,
		logService,
		configurationService: new MockConfigurationService(),
		diffStore: overrides?.diffStore ?? new MockDiffStore(fileService, logService),
		markerService: upcastPartial<IMarkerService>(new MockMarkerService()),
		workspaceContextService: upcastPartial<IWorkspaceContextService>(new MockWorkspaceContextService()),
	};
	return { ...defaults, ...overrides };
}

export function createTestAgent(overrides?: Partial<AgentTestDeps>): AIAgentService {
	const deps = createAgentDeps(overrides);
	const subAgents = new SubAgentManager(
		deps.aiModelService, deps.logService, deps.fileService, deps.workspaceContextService,
		deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService,
	);
	return new AIAgentService(
		deps.aiModelService, deps.indexService, deps.contextService, deps.fileService, deps.logService,
		deps.configurationService, deps.diffStore, deps.markerService, deps.workspaceContextService,
		new TaskManager(), subAgents, new UserMemoryStore(deps.fileService, deps.logService), deps.fileEdits, deps.middlewareService,
	);
}
