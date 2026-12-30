/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Core Type Definitions
 *  All AI platform types in one place for consistent use across all modules.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '../../../base/common/uri.js';
import type { AIReasoningEffort } from './aiReasoning.js';
import type { AgentRunArchive } from './agentRunResult.js';
import type { TeamModelRoute } from './modelTeam.js';
import type { ProjectModelRoute } from './projectModel.js';
import type { StudioArtifactReceipt } from './studioArtifacts.js';

/**
 * Supported LLM provider identifiers.
 */
export type AIProviderId = 'openai' | 'anthropic';

/**
 * Message roles in a chat conversation.
 */
export type AIMessageRole = 'user' | 'assistant' | 'system' | 'tool';

/**
 * Structured content blocks within a message (for tool use / results).
 */
export interface AIMessageContent {
	type: 'text' | 'tool_use' | 'tool_result' | 'image';
	text?: string;
	id?: string;
	name?: string;
	input?: Record<string, unknown>;
	tool_use_id?: string;
	content?: string | AIMessageContent[];
	is_error?: boolean;
	/** Image source data for Anthropic Messages API image content blocks. */
	source?: {
		type: 'base64';
		media_type: string;
		data: string;
	};
}

/**
 * A single message in a conversation.
 */
export interface AIMessage {
	role: AIMessageRole;
	content: string | AIMessageContent[];
	/** Provider reasoning required for tool-call continuation; never render it as answer text. */
	reasoningContent?: string;
	toolCallId?: string;
	name?: string;
}

/**
 * Tool definition following the JSON Schema / Anthropic tool-use convention.
 */
export interface AITool {
	name: string;
	description: string;
	input_schema: {
		type: 'object';
		properties: Record<string, ToolInputProperty>;
		required: string[];
	};
}

export interface ToolInputProperty {
	type: string;
	description?: string;
	enum?: string[];
	default?: unknown;
	items?: ToolInputProperty;
	properties?: Record<string, ToolInputProperty>;
	required?: string[];
}

/** Statistics for one final wire message. Byte counts measure UTF-8 content
 * after JSON decoding, excluding JSON syntax, tool inputs and hidden reasoning. */
export interface AIRequestTraceMessage {
	readonly role: AIMessageRole;
	readonly textParts: number;
	readonly textBytes: number;
	readonly imageParts: number;
	/** Bytes of image_url.url or source.data, not decoded binary image size. */
	readonly imageBytes: number;
	readonly toolCalls: number;
	readonly toolResults: number;
}

/** A local transport observation, never an acknowledgement of server-side processing.
 * submitted means fetch returned a promise. response means headers arrived, even
 * for non-2xx responses. Streaming completion is tracked separately by the caller. */
export interface AIRequestTraceEvent {
	readonly provider: AIProviderId | 'extension';
	/** Registered non-secret service identity for extension transports only. */
	readonly extensionKey?: string;
	/** One-based within a streamChat call, including compatibility retries. */
	readonly attempt: number;
	readonly stage: 'beforeSendFailed' | 'submitted' | 'response' | 'transportFailed';
	/** Ordered wire messages. Anthropic's separate system blocks form one leading system row. */
	readonly messages: readonly AIRequestTraceMessage[];
	/** Number of tool definitions, excluding names and schemas. */
	readonly toolCount: number;
	/** Present only at the response stage. */
	readonly status?: number;
	/** Set only when a failure coincided with cancellation. */
	readonly cancelled?: boolean;
}

/** Bound to an exact entry in the user's saved provider configuration. */
export interface ModelWindow {
	readonly modelId: string;
	readonly apiType: string;
	readonly endpoint: string;
	readonly contextWindowTokens: number;
}

/** Options for a streaming chat request. */
export interface AIRequestOptions {
	onRequestTrace?: (event: AIRequestTraceEvent) => void;
	/** Synthetic configuration tests do not need the coding assistant's system prompt. */
	connectionTest?: boolean;
	/** Local comparison mode. One approved text request, no compatibility resubmission. */
	singleTextComparison?: boolean;
	model: string;
	/** Host-issued override for this turn only. The model string alone cannot route requests. */
	projectModel?: ProjectModelRoute;
	/** Host-authorized team member with an independent endpoint and credential. */
	teamModel?: TeamModelRoute;
	/** Opaque host-only binding shared by a turn and its continuation requests. */
	connection?: object;
	maxTokens: number;
	temperature: number;
	thinking: boolean;
	reasoningEffort?: AIReasoningEffort;
	cacheSystemPrompt: boolean;
	maxContextTokens: number;
	/** Local accounting only. Omitted in archives created before window-source tracking. */
	contextWindowSource?: 'manual' | 'model' | 'fallback';
}

/**
 * Reasons a stream may stop.
 */
export type StopReason = 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence' | 'error' | 'aborted';

/**
 * Callbacks for streaming chat responses.
 */
export interface AIStreamCallbacks {
	onToken(token: string): void;
	/** A reasoning fragment retained for provider protocol continuity, separate from visible output. */
	onReasoning?(token: string): void;
	onToolUse(toolName: string, toolInput: Record<string, unknown>, toolCallId: string, inputError?: string): void;
	onToolResult(toolCallId: string, result: string, isError: boolean): void;
	onError(error: Error): void;
	onDone(stopReason: StopReason): void;
	onUsage?(usage: { inputTokens: number; outputTokens: number; charge?: { amount: number; currency: string } }): void;
}

/**
 * Options for inline code completion.
 */
export interface AICompletionOptions {
	maxTokens: number;
	temperature: number;
	stopSequences: string[];
}

/**
 * Callbacks for code completion.
 */
export interface AICompletionCallbacks {
	onToken(token: string): void;
	onDone(fullText: string): void;
	onError(error: Error): void;
}

/**
 * Context of the file being edited, sent with completion requests.
 */
export interface FileContext {
	filePath: string;
	languageId: string;
	content: string;
	cursorLine: number;
	cursorColumn: number;
}

/**
 * Metadata about an available model.
 */
export interface AIModel {
	id: string;
	name: string;
	maxTokens: number;
	supportsThinking: boolean;
	supportsPromptCaching: boolean;
}

/**
 * A code snippet returned from search or index.
 */
export interface CodeSnippet {
	filePath: string;
	/** Provider-backed hits carry their original URI. filePath is a display label only. */
	resource?: URI;
	startLine: number;
	endLine: number;
	content: string;
	score: number;
}

/**
 * A single step in an agent execution trace.
 */

/** Task status */
export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted';

/** A single task in the agent's task list */
export interface Task {
	readonly id: string;
	subject: string;
	description: string;
	activeForm?: string;
	status: TaskStatus;
	owner?: string;
	blocks: string[];
	blockedBy: string[];
	metadata?: Record<string, unknown>;
}

/**
 * A single conversation turn (user/assistant pair).
 * Duplicated from conversationMemory.ts to avoid circular imports.
 */
export interface ConversationTurn {
	userMessage: string;
	assistantMessage: string;
	/** Stable native-chat identity; source text excludes attachment augmentation. */
	requestId?: string;
	sourceUserMessage?: string;
	/** Hidden provider continuation data; not part of the displayed assistant message. */
	reasoningContent?: string;
	timestamp: number;
}

/** Complete session data for persistence. */
export interface AgentSession {
	/** Optional versioned references into this run's steps and conversation. */
	runArchive?: AgentRunArchive;
	/** Native workbench chat URI; older standalone runs have no chat association. */
	chatSessionId?: string;
	/** ISO timestamp when the session was created */
	sessionId: string;
	/** When the session started (epoch ms) */
	startedAt: number;
	/** When the session ended (epoch ms) */
	endedAt: number;
	/** The original user instruction */
	instruction: string;
	/** All execution steps (thoughts, tool calls, results, errors) */
	steps: AgentStep[];
	/** Task snapshot captured at session end */
	taskSnapshot: readonly Task[] | null;
	/** User/assistant message pairs (backward-compatible with existing format) */
	turns: ConversationTurn[];
	/** Final agent status */
	status: AgentStatus;
	/** Token usage totals */
	usage: { inputTokens: number; outputTokens: number } | null;
	/** Model and config used */
	meta: {
		modelId: string;
		maxSteps: number;
		maxTokens: number;
	};
}

export interface AgentStep extends StudioArtifactReceipt {
	stepNumber: number;
	/** Labels runtime text without inferring its role from the body. */
	messageKind?: 'instruction' | 'preamble' | 'answer';
	type: 'thought' | 'tool_use' | 'tool_result' | 'error' | 'plan';
	content: string;
	/** Trusted runtime status. Never derive this from model text or command output. */
	code?: 'studio.modelConnection' | 'studio.commandNotRun';
	/** Internal backoff progress is not model output or an executed action. */
	isRetry?: boolean;
	toolName?: string;
	toolCallId?: string;
	/** The exact tool_use step within the run, even when a provider reuses call IDs. */
	toolUseStep?: number;
	isError?: boolean;
	outcome?: 'success' | 'error' | 'denied' | 'cancelled';
	toolInput?: Record<string, unknown>;
	timestamp: number;
}

/**
 * Agent lifecycle states.
 */
export type AgentStatus = 'idle' | 'running' | 'waiting_for_approval' | 'stopped' | 'error';

/**
 * Built-in tool identifiers.
 */
export enum BuiltInToolName {
	ReadFile = 'read_file',
	WriteFile = 'write_file',
	EditFile = 'edit_file',
	DeleteFile = 'delete_file',
	SearchContent = 'search_content',
	SearchFiles = 'search_files',
	RunCommand = 'run_command',
	ListDirectory = 'list_directory',
	ReadLints = 'read_lints',
	SearchPattern = 'search_pattern',
	WebFetch = 'web_fetch',
	WebSearch = 'web_search',
}

/**
 * A chunk of code produced by the chunker for indexing.
 */
export interface ChunkedCode {
	id: string;
	filePath: string;
	startLine: number;
	endLine: number;
	content: string;
	kind: 'function' | 'class' | 'method' | 'module' | 'other';
	name: string;
}

/**
 * Statistics about the code index.
 */
export interface IndexSourceStats {
	readonly root: URI;
	readonly state: 'indexing' | 'ready' | 'offline' | 'unsupported' | 'differentHost' | 'cancelled';
	readonly readOnly: boolean;
	readonly receivedChanges: boolean;
	readonly lastIndexedAt: number;
	readonly totalFiles: number;
	readonly memoryBytes: number;
	readonly memoryLimitBytes: number;
	readonly limited: boolean;
	readonly memoryLimited: boolean;
}

export interface IndexStats {
	/** Only these languages are currently falling back to keyword search. */
	readonly unavailableLanguages?: readonly string[];
	readonly sources?: readonly IndexSourceStats[];
	totalFiles: number;
	totalChunks: number;
	lastIndexedAt: number;
	isReady: boolean;
	enabled: boolean;
	state: 'disabled' | 'idle' | 'indexing' | 'cancelled' | 'error';
	processed: number;
	total: number;
	limited: boolean;
	memoryBytes: number;
	memoryLimitBytes: number;
	memoryLimited: boolean;
}

/**
 * Status of a diff edit.
 */
export type DiffEditStatus = 'applied' | 'accepted' | 'rejected';

/**
 * A cell identity and its presentation at the time of the proposal.
 */
export interface NotebookCellChange {
	readonly operation: 'insert' | 'update' | 'delete';
	readonly cellId: string;
	readonly persistentId?: string;
	/** Zero-based position for display only. */
	readonly index: number;
	readonly cellKind: 'markdown' | 'code';
	readonly language: string;
	readonly version: number;
}

export interface DiffHunk {
	id: string;
	filePath: string;
	notebook?: NotebookCellChange;
	/** The component that actually applied this change, independent of model arguments. */
	origin?: 'tool' | 'delegate' | 'command';
	/** Verified workspace folder and path, independent of the active editor. */
	workspaceRoot?: string;
	relativePath?: string;
	/** An editor-only change remains in memory and is never written to the workspace review archive. */
	editorModel?: string;
	/** An explicitly approved external edit. Window-local, never a workspace root or persisted grant. */
	external?: true;
	fileIdentity?: string;
	/** Parent and exact missing filename observed immediately after removal. */
	restoreParent?: string;
	originalStartLine: number;
	originalEndLine: number;
	modifiedStartLine: number;
	modifiedStartColumn?: number;
	kind?: 'edit' | 'write' | 'create' | 'delete';
	/** Neighbouring text bounds the recorded edit when later changes shift the file. */
	beforeAnchor?: string;
	afterAnchor?: string;
	modifiedEndLine: number;
	originalText: string;
	modifiedText: string;
	status: DiffEditStatus;
}

/**
 * A group of diff hunks belonging to one AI message.
 */
export interface DiffGroup {
	id: string;
	chatMessageId: string;
	sessionId?: string;
	hunks: DiffHunk[];
	createdAt: number;
}

/**
 * Sub-agent type determines available tools.
 */
export type SubAgentType = 'general-purpose' | 'Explore' | 'Plan' | 'verification';

/**
 * Configuration for spawning a sub-agent.
 */
export interface SubAgentConfig {
	/** Unique per execution. Assigned by the parent, never by the model. */
	readonly delegationId?: string;
	subagent_type: SubAgentType;
	description: string;
	prompt?: string;
	name?: string;
	run_in_background: boolean;
	mode: 'acceptEdits' | 'bypassPermissions' | 'default' | 'dontAsk' | 'auto';
	cwd?: string;
	isolation?: 'worktree';
}

/**
 * Result from a completed sub-agent.
 */
export interface SubAgentResult {
	name: string;
	status: 'completed' | 'error' | 'aborted';
	text: string;
	error?: string;
	/** Host-only eligibility for a user-initiated retry after a failed model request. */
	readonly teamRetryable?: true;
	/** Host-generated status only. Never include the tool arguments or model response. */
	readonly teamToolFailure?: string;
	/** Only set for an unresolved command that the host did not dispatch. */
	readonly teamCommandNotRun?: 'test' | 'command';
	/** A verification report had no independently observed check behind it. */
	readonly teamVerificationUnconfirmed?: true;
	toolCalls: number;
	usage?: { inputTokens: number; outputTokens: number };
}

/**
 * Input for the AskUserQuestion tool.
 */
export interface AskUserQuestionInput {
	/** Host-generated file or repository picker. Never copied from a tool argument. */
	workspaceTarget?: true | 'worktree';
	/** Set by the host's effective policy only. Do not accept from model payloads. */
	toolConfirmation?: { name: string; detail: string; redirect?: { readonly original: string; readonly changedBy: readonly string[] } };
	question: string;
	header?: string;
	options: { label: string; description: string }[];
	multiSelect?: boolean;
}

/**
 * Memory type.
 */
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference';

/**
 * Parsed user memory entry from ~/.ai-studio/memory/.
 */
export interface MemoryEntry {
	name: string;
	description: string;
	type: MemoryType;
	content: string;
}
