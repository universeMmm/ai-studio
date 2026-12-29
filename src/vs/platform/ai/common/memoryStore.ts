/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Memory Store
 *  Two-tier conversation memory: in-memory ConversationMemory + disk JSONL archive.
 *  Sessions auto-save on stop/error and auto-load on next run.
 *  Extended to persist full AgentSession data (steps, plan, usage, meta).
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { isEqual } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { ILogService } from '../../../platform/log/common/log.js';
import type { ConversationTurn, AgentSession, AgentStatus, AgentStep, Task } from './aiTypes.js';
import { readAgentRun, type AgentRunEvent, type AgentRunResult } from './agentRunResult.js';
import { readArtifactReference } from './artifactVersions.js';

export const MAX_HISTORY_FILES = 10;

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const natural = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const identifier = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !/[\p{Cc}]/u.test(value);
const optionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string';
const fileId = (value: unknown): value is string => identifier(value) && !/[/\\]/.test(value);
const filenameFor = (id: string) => 'session-' + id.replace(/[:.]/g, '-') + '.jsonl';

function member<T extends string>(value: unknown, values: readonly T[]): value is T {
	return typeof value === 'string' && values.some(item => item === value);
}

// Tool arguments are pretty-printed by the workbench, and task metadata may
// be serialized for a later tool call. Avoid unbounded recursive structures.
function safeRecord(value: unknown): value is Record<string, unknown> {
	if (!record(value)) { return false; }
	const safe = (item: unknown, depth: number): boolean => {
		if (depth > 64) { return false; }
		if (Array.isArray(item)) { return item.every(child => safe(child, depth + 1)); }
		if (record(item)) { return !Object.hasOwn(item, '__proto__') && Object.values(item).every(child => safe(child, depth + 1)); }
		return typeof item !== 'number' || Number.isFinite(item);
	};
	return safe(value, 0);
}

function readTurn(value: unknown): ConversationTurn | undefined {
	if (!record(value) || ['role', 'sessionId', 'chatSessionId', 'turns', 'runArchive', 'version'].some(key => Object.hasOwn(value, key))) { return undefined; }
	const { userMessage, assistantMessage, sourceUserMessage, reasoningContent, requestId, timestamp = 0 } = value;
	if (typeof userMessage !== 'string' || typeof assistantMessage !== 'string' || !natural(timestamp)
		|| !optionalString(reasoningContent) || !optionalString(sourceUserMessage)
		|| requestId !== undefined && !identifier(requestId)) { return undefined; }
	// The native user text must anchor any attachment augmentation. Never
	// attach a different user message using only a matching request id.
	if (sourceUserMessage !== undefined && userMessage !== sourceUserMessage && !userMessage.startsWith(sourceUserMessage + '\n')) { return undefined; }
	return {
		userMessage, assistantMessage, timestamp,
		...(requestId && { requestId }),
		...(sourceUserMessage !== undefined && { sourceUserMessage }),
		...(reasoningContent !== undefined && { reasoningContent }),
	};
}

function readTurns(values: unknown): ConversationTurn[] | undefined {
	if (!Array.isArray(values)) { return undefined; }
	const result: ConversationTurn[] = [];
	const ids = new Set<string>();
	for (const value of values) {
		const turn = readTurn(value);
		// Filtering a broken element would shift every later stored turn index.
		if (!turn || turn.requestId && ids.has(turn.requestId)) { return undefined; }
		if (turn.requestId) { ids.add(turn.requestId); }
		result.push(turn);
	}
	return result;
}

function readStep(value: unknown): AgentStep | undefined {
	if (!record(value)) { return undefined; }
	const { stepNumber, type, timestamp, content, code, toolName, toolInput, toolCallId, toolUseStep, isRetry, isError, outcome } = value;
	if (!natural(stepNumber) || !natural(timestamp) || typeof content !== 'string'
		|| !member<AgentStep['type']>(type, ['thought', 'tool_use', 'tool_result', 'error', 'plan'])
		|| toolName !== undefined && (!identifier(toolName) || Object.hasOwn(Object.prototype, toolName))
		|| toolCallId !== undefined && !identifier(toolCallId)
		|| toolUseStep !== undefined && (type !== 'tool_result' || !natural(toolUseStep) || toolUseStep >= stepNumber)
		|| toolInput !== undefined && !safeRecord(toolInput)
		|| code !== undefined && !member(code, ['studio.commandNotRun', 'studio.modelConnection'])
		|| outcome !== undefined && !member(outcome, ['success', 'error', 'denied', 'cancelled'])
		|| isRetry !== undefined && typeof isRetry !== 'boolean'
		|| isError !== undefined && typeof isError !== 'boolean') { return undefined; }
	const receipt = type === 'tool_result' && outcome === 'success' && !!toolCallId;
	const artifacts = receipt && Array.isArray(value.artifacts) && value.artifacts.length <= 4
		? value.artifacts.map(readArtifactReference).filter(item => item !== undefined) : [];
	const issue = receipt && identifier(value.artifactIssue) && value.artifactIssue.length <= 256 ? value.artifactIssue : undefined;
	return {
		stepNumber, type, timestamp, content, ...(code && { code }), ...(outcome && { outcome }),
		...(artifacts.length > 0 && { artifacts }), ...(issue && { artifactIssue: issue }),
		...(toolUseStep !== undefined && { toolUseStep }), ...(toolName && { toolName }), ...(toolCallId && { toolCallId }), ...(toolInput && { toolInput }),
		...(isError !== undefined && { isError }), ...(isRetry !== undefined && { isRetry }),
	};
}

function readTasks(values: unknown): Task[] | null {
	if (!Array.isArray(values)) { return null; }
	const tasks: Task[] = [];
	const ids = new Set<string>();
	for (const value of values) {
		if (!record(value)) { return null; }
		const { id, subject, description, status, activeForm, owner, blocks, blockedBy, metadata } = value;
		if (!identifier(id) || ids.has(id) || typeof subject !== 'string' || typeof description !== 'string'
			|| !member<Task['status']>(status, ['pending', 'in_progress', 'completed', 'deleted'])
			|| !optionalString(activeForm) || !optionalString(owner)
			|| !Array.isArray(blocks) || !blocks.every(identifier) || !Array.isArray(blockedBy) || !blockedBy.every(identifier)
			|| metadata !== undefined && !safeRecord(metadata)) { return null; }
		const block = metadata?.commandNotRun;
		if (block !== undefined && (!record(block) || typeof block.message !== 'string' || !identifier(block.fingerprint))) { return null; }
		ids.add(id);
		tasks.push({
			id, subject, description, status, blocks, blockedBy,
			...(activeForm !== undefined && { activeForm }), ...(owner !== undefined && { owner }), ...(metadata && { metadata }),
		});
	}
	return tasks;
}

// Check every envelope, even after a terminal event. readAgentRun validates
// the ordered prefix and its references without dispatching any tool.
function eventList(events: unknown): events is AgentRunEvent[] {
	return Array.isArray(events) && events.every(event => record(event) && natural(event.seq) && event.seq > 0
		&& member<AgentRunEvent['type']>(event.type, ['step', 'toolProgress', 'attempt', 'usage', 'change', 'control', 'answerDelta', 'cancelRequested', 'finished']));
}

function readFullSession(value: Record<string, unknown>, filename: string): AgentSession | null {
	const { sessionId, chatSessionId, startedAt, endedAt, instruction, status, meta, usage, runArchive } = value;
	if (!fileId(sessionId) || filenameFor(sessionId) !== filename || chatSessionId !== undefined && !identifier(chatSessionId)) { return null; }
	const steps: AgentStep[] = [];
	const ids = new Set<number>();
	if (Array.isArray(value.steps)) {
		for (const item of value.steps) {
			const step = readStep(item);
			if (!step || ids.has(step.stepNumber)) { continue; }
			ids.add(step.stepNumber);
			steps.push(step);
		}
	}
	const session: AgentSession = {
		sessionId, ...(chatSessionId && { chatSessionId }),
		startedAt: natural(startedAt) ? startedAt : 0,
		endedAt: natural(endedAt) ? endedAt : 0,
		instruction: typeof instruction === 'string' ? instruction : '',
		steps, taskSnapshot: readTasks(value.taskSnapshot), turns: readTurns(value.turns) ?? [],
		status: member<AgentStatus>(status, ['idle', 'running', 'waiting_for_approval', 'stopped', 'error']) ? status : 'idle',
		usage: record(usage) && natural(usage.inputTokens) && natural(usage.outputTokens)
			? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : null,
		meta: {
			modelId: record(meta) && typeof meta.modelId === 'string' ? meta.modelId : '',
			maxSteps: record(meta) && natural(meta.maxSteps) ? meta.maxSteps : 0,
			maxTokens: record(meta) && natural(meta.maxTokens) ? meta.maxTokens : 0,
		},
	};
	if (runArchive === undefined && (value.version === undefined || value.version === 1)) { return session; }
	// A future format can still provide safe display data. Do not interpret
	// its turns as pre-versioned history or resume an unknown task graph.
	if (value.version !== undefined && value.version !== 1 || !record(runArchive) || runArchive.version !== 1 || !eventList(runArchive.events)) {
		return { ...session, turns: [], taskSnapshot: null, status: 'idle' };
	}
	if (runArchive.runId !== sessionId || runArchive.chatSessionId !== chatSessionId
		|| runArchive.requestId !== undefined && !identifier(runArchive.requestId)) { return null; }
	const { requestId, events } = runArchive;
	const archive = { version: 1 as const, runId: sessionId, ...(chatSessionId && { chatSessionId }), ...(requestId && { requestId }), events };
	const result = readAgentRun({ ...session, runArchive: archive });
	if (!result.ended) { return { ...session, turns: [], taskSnapshot: null, status: 'idle' }; }
	session.runArchive = archive;
	// Only enrich context if the current turn matches both the saved
	// instruction (including attachments) and the archived final answer.
	const terminal = events.find(event => event.type === 'finished');
	const current = requestId ? session.turns.find(turn => turn.requestId === requestId)
		: terminal?.turnIndex !== undefined ? session.turns[terminal.turnIndex] : undefined;
	if (terminal?.answerKey && (!current || result.finalMessage === null || current.userMessage !== session.instruction)
		|| current?.assistantMessage.trim() && current.assistantMessage !== result.finalMessage) {
		session.turns = [];
	}
	return session;
}

export class MemoryStore {
	constructor(
		private readonly workspaceRoot: string,
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
	) { }

	private get _historyDir(): string {
		return this.workspaceRoot + '/.ai-studio/history';
	}

	/**
	 * @deprecated Use {@link saveSessionFull} to persist complete AgentSession data.
	 * Legacy save that writes one ConversationTurn per line.
	 */
	async saveSession(turns: readonly ConversationTurn[]): Promise<void> {
		if (!turns.length) { return; }
		try {
			const dirUri = URI.file(this._historyDir);
			await this._ensureDir(dirUri);
			const ts = new Date().toISOString().replace(/[:.]/g, '-');
			const lines = turns.map(t => JSON.stringify(t));
			const content = VSBuffer.fromString(lines.join('\n') + '\n');
			const uri = URI.file(this._historyDir + '/session-' + ts + '.jsonl');
			await this.fileService.writeFile(uri, content);
			await this._pruneOldSessions(dirUri);
		} catch {
			this.logService.warn('[MemoryStore] Failed to save session.');
		}
	}

	/** Persist the full AgentSession as a single JSONL line. */
	async saveSessionFull(session: AgentSession): Promise<void> {
		if (!fileId(session.sessionId)) { return; }
		try {
			const dirUri = URI.file(this._historyDir);
			await this._ensureDir(dirUri);
			const content = VSBuffer.fromString(JSON.stringify(session) + '\n');
			const uri = URI.joinPath(dirUri, filenameFor(session.sessionId));
			await this.fileService.writeFile(uri, content);
			await this._pruneOldSessions(dirUri);
			this.logService.info('[MemoryStore] Full session saved.');
		} catch {
			this.logService.warn('[MemoryStore] Failed to save full session.');
		}
	}

	private async _historyFiles(): Promise<string[]> {
		try {
			const directory = await this.fileService.resolve(URI.file(this._historyDir));
			return (directory.children ?? [])
				.filter(file => !file.isDirectory && !file.isSymbolicLink && fileId(file.name) && /^session-.+\.jsonl$/.test(file.name))
				.map(file => file.name).sort((a, b) => b.localeCompare(a));
		} catch { return []; }
	}

	private async _read(filename: string, limit?: number): Promise<AgentSession | null> {
		try {
			const bytes = (await this.fileService.readFile(URI.joinPath(URI.file(this._historyDir), filename), limit ? { limits: { size: limit } } : undefined)).value;
			const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes.buffer).split('\n').filter(line => line.trim());
			if (!lines.length) { return null; }
			const first: unknown = JSON.parse(lines[0]);
			if (!record(first)) { return null; }
			if (['sessionId', 'turns', 'runArchive'].some(key => Object.hasOwn(first, key))) {
				return lines.length === 1 ? readFullSession(first, filename) : null;
			}
			// The original format was one ConversationTurn per JSONL line.
			const turns = readTurns([first, ...lines.slice(1).map(line => JSON.parse(line))]);
			if (!turns?.length) { return null; }
			return {
				sessionId: filename.slice('session-'.length, -'.jsonl'.length), instruction: turns[0].userMessage,
				startedAt: 0, endedAt: 0, steps: [], taskSnapshot: null, turns, status: 'stopped', usage: null,
				meta: { modelId: '', maxSteps: 0, maxTokens: 0 },
			};
		} catch { return null; } // Files may be corrupt or pruned during enumeration.
	}

	async loadLastSession(): Promise<AgentSession | null> {
		const [latest] = await this._historyFiles();
		return latest ? this._read(latest) : null;
	}

	async loadLatestForChat(chatSessionId: string): Promise<AgentSession | null> {
		if (!identifier(chatSessionId)) { return null; }
		for (const filename of await this._historyFiles()) {
			const session = await this._read(filename);
			if (session?.chatSessionId === chatSessionId) { return session; }
		}
		return null;
	}

	/** Read only verified run projections. Export must not expose the agent's
	 * original instructions, prior conversations or unfiltered step content. */
	async runsForChat(chatSessionId: string, requests: ReadonlySet<string>, token: CancellationToken): Promise<AgentRunResult[]> {
		const runs: AgentRunResult[] = [];
		const folder = URI.file(this._historyDir);
		try {
			if (!identifier(chatSessionId) || !isEqual(await this.fileService.realpath(folder), folder)) { return []; }
			for (const filename of (await this._historyFiles()).slice(0, MAX_HISTORY_FILES)) {
				if (token.isCancellationRequested) { break; }
				const path = URI.joinPath(folder, filename);
				if (!isEqual(await this.fileService.realpath(path), path)) { continue; }
				const session = await this._read(filename, 8 * 1024 * 1024);
				if (!session?.runArchive || session.chatSessionId !== chatSessionId) { continue; }
				const run = readAgentRun(session);
				if (run.ended && run.chatSessionId === chatSessionId && run.requestId && requests.has(run.requestId)) { runs.push(run); }
			}
		} catch { /* The rotating history may have been pruned. Native chat remains available. */ }
		return runs;
	}

	async loadSession(sessionId: string): Promise<AgentSession | null> {
		if (!fileId(sessionId)) { return null; }
		const filename = filenameFor(sessionId);
		if (!(await this._historyFiles()).includes(filename)) { return null; }
		const session = await this._read(filename);
		return session?.sessionId === sessionId ? session : null;
	}

	async listSessions(): Promise<{ sessionId: string; startedAt: number; instruction: string }[]> {
		const result: { sessionId: string; startedAt: number; instruction: string }[] = [];
		for (const filename of await this._historyFiles()) {
			const session = await this._read(filename);
			if (session) { result.push({ sessionId: session.sessionId, startedAt: session.startedAt, instruction: session.instruction }); }
		}
		return result.sort((a, b) => b.startedAt - a.startedAt);
	}

	private async _ensureDir(dirUri: URI): Promise<void> {
		try { await this.fileService.createFolder(dirUri); } catch { /* exists */ }
	}

	private async _pruneOldSessions(dirUri: URI): Promise<void> {
		// Use exactly the same candidates as the reader. Unrelated JSONL files
		// and symbolic links in this workspace must not count or be removed.
		for (const filename of (await this._historyFiles()).slice(MAX_HISTORY_FILES)) {
			await this.fileService.del(URI.joinPath(dirUri, filename)).catch(() => { });
		}
	}
}
