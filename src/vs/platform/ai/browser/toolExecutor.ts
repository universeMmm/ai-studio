/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio - Tool Executor
 *  Runtime implementation of the built-in tools. All subprocess calls are
 *  async (spawn-based) to avoid blocking the Electron render thread.
 *  run_command includes a safe-command whitelist to prevent automatic
 *  execution of potentially destructive shell commands.
 *
 *  NOTE: This code runs in Electron's sandboxed renderer process where
 *  Node.js built-in modules (child_process, path, fs) are NOT available.
 *  We use VS Code's browser-compatible path utilities and IPC for subprocess execution.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../base/common/uri.js';
import { timeout as wait } from '../../../base/common/async.js';
import { VSBuffer, encodeBase64 } from '../../../base/common/buffer.js';
import { extUri, extUriIgnorePathCase } from '../../../base/common/resources.js';
import { isAbsolute, resolve } from '../../../base/common/path.js';
import { isWindows } from '../../../base/common/platform.js';
import { hasKey } from '../../../base/common/types.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { localize } from '../../../nls.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../../platform/files/common/files.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { MarkerSeverity, IMarkerService } from '../../../platform/markers/common/markers.js';
import { IWorkspaceContextService } from '../../../platform/workspace/common/workspace.js';
import { getUserAIConfiguration } from '../common/aiSecurityConfiguration.js';
import { BuiltInToolName, type AIMessageContent, type AskUserQuestionInput, type DiffHunk, type SubAgentConfig, type SubAgentResult } from '../common/aiTypes.js';
import { IAIIndexService } from './aiIndexService.js';
import { IDiffRecorder } from '../common/diffRecorder.js';
import { hasPendingDependencies, ITaskManager, taskCommandBlock } from '../common/taskManager.js';
import { ISubAgentManager, type SubAgentExecutionContext } from '../common/subAgentManager.js';
import type { CommandApprovalHandler, ToolOutcome } from '../common/toolRuntime.js';
import type { ToolProgressValue } from '../common/agentRunResult.js';
import type { StudioReadRedirect } from '../common/agentMiddleware.js';
import type { DelegationRun } from '../common/delegation.js';
import { currentTeamBinding, type ModelTeam } from '../common/modelTeam.js';
import type { TeamRequester } from '../common/teamSubagents.js';
import type { BackgroundTask, BackgroundTaskTools } from '../common/backgroundTasks.js';
import { isDirectTestCommand, startsWithTestCommand, type ToolCheck } from '../common/toolCheck.js';
import { artifactDigest } from '../common/artifactVersions.js';
import { ToolMutationQueue } from '../common/toolMutationQueue.js';
import type { StudioArtifactReceipt } from '../common/studioArtifacts.js';
import { type AuditCall, isAuditedTool } from '../common/toolAudit.js';
import { classifyTool } from '../common/toolPolicy.js';
import { getToolRule, resolveConfiguredToolPolicy } from '../common/toolPermissions.js';
import { isSourceTarget, namedDeletionTargets } from '../common/fileDeletion.js';
import { nativeFileLimit } from '../common/nativeFileRequest.js';
import type { NativeFileRevision } from '../common/nativeFileTypes.js';
import { IUserMemoryStore } from '../common/userMemoryStore.js';
import type { SkillInvocation } from '../common/agentSkills.js';
import { ExpectedError, isCancellationError } from '../../../base/common/errors.js';
import { type AIStudioCommandResult, getAIStudioIpcRenderer } from '../common/desktopIpc.js';
import { isSensitiveFile, SENSITIVE_FILE_GLOBS } from '../common/sensitiveFiles.js';
import { isWindowsFileRelative, isWindowsFileRoot } from '../common/windowsFilePath.js';
import { rebaseEdit } from '../common/rebaseEdit.js';
import { appliedFileHunk, type FileProposal, proposeFileText } from '../common/fileProposal.js';
import { fileAlreadyExistsMessage, type IStudioFileEdits, nativeFileOperation, type StudioEditorSnapshot, StudioFileChanged, type StudioFileData, StudioFileDenied, normalizeFileRealpath } from './studioFileEdits.js';
import { WorkspaceFilePicker } from './workspaceFilePicker.js';
import { isNotebookPath, notebookRequest, NotebookTurn } from './notebookTools.js';
import { maxNotebookBytes } from '../common/notebookDocument.js';
import { externalFileOperation, externalText } from './externalFileOperation.js';
import { changeRootLabel } from '../common/changeRootLabel.js';
import { workspaceFileRequest, type WorkspaceTargetFolder } from '../common/workspaceTargets.js';
import { CommandSandboxUnavailableError, withAICommandSandbox } from './commandSandbox.js';
import type { WorkflowInvocation } from './workflowTools.js';

type RecordAudit = AuditCall['record'] & { readonly toolCallId?: string; delivery?: StudioArtifactReceipt };
type RecordCheck = (check: ToolCheck) => void;

/** The model gets the receipt, never the stored prompt, workspace path, or pending decisions. */
function backgroundReceipt({ id, name, status, toolCalls, edits, text }: BackgroundTask): string {
	return JSON.stringify({ id, name, status, toolCalls, edits, text });
}

/** One invocation, including any refreshed proposals or a captured command output.
 * Observation must never trigger a rollback after a successful write. */
function recordInvocation(call: AuditCall | undefined, toolCallId: string | undefined, name: string, progress?: (value: ToolProgressValue) => void): RecordAudit {
	let started = false;
	const record: AuditCall['record'] = (action, approval, filePath, hunkId) => {
		if (action === 'started') {
			if (started) { return; }
			started = true;
		}
		try {
			if (action === 'started') { progress?.({ phase: name === 'read_file' ? 'reading' : 'running' }); }
			if (action === 'committed' && hunkId) { progress?.({ phase: 'committed' }); }
		} catch { /* Progress is optional. */ }
		try { call?.record(action, approval, filePath, hunkId); }
		catch { /* Keep a failed observer out of the execution path. */ }
	};
	return Object.assign(record, { toolCallId });
}

interface EditBase {
	disk?: StudioFileData;
	editor?: StudioEditorSnapshot;
	parentIdentity?: string;
}

const commandOutputLimit = 1024 * 1024;

interface CommandOutput {
	readonly selected: { path: string; uri: URI; label: string; exists?: boolean };
	readonly initial: EditBase;
	readonly cwd: string;
}

type FileAccess = 'read' | 'write' | 'existing';

function sameFileVersion(a: EditBase, b: EditBase): boolean {
	return a.parentIdentity === b.parentIdentity && a.disk?.native?.identity === b.disk?.native?.identity && a.editor?.id === b.editor?.id && a.editor?.version === b.editor?.version
		&& a.disk?.native?.version === b.disk?.native?.version && a.disk?.mtime === b.disk?.mtime && a.disk?.etag === b.disk?.etag
		&& (a.disk ? !!b.disk && a.disk.value.equals(b.disk.value) : !b.disk);
}

/** Scoped to one request and shared only by agents editing the same workspace.
 * Dropping old text must not drop the obligation to verify identity or review. */
class TurnFileHistory {
	picker?: WorkspaceFilePicker;
	pickerRevision?: number;
	singleFileName?: string;
	confirm?: (input: AskUserQuestionInput) => Promise<string>;
	workspace?: {
		readonly roots: readonly URI[];
		readonly folders: readonly WorkspaceTargetFolder[];
		readonly all: readonly { uri: URI; name: string }[];
	};
	canonicalRoots?: Promise<URI[]>;
	readonly snapshots = new Map<string, EditBase>();
	readonly identities = new Map<string, string | undefined>();
	readonly review = new Set<string>();
	readonly targets = new Map<string, string>();
	/** An observed absence pins subsequent writes to exclusive creation. */
	readonly missing = new Set<string>();
	readonly namedDeletions = new Map<string, NativeFileRevision>();
	readonly requestedDeletions = new Set<string>();
	private size = 0;

	// Worktree executors have distinct snapshots. Share only draft receipts
	// across the team, then match them against the command's canonical root.
	constructor(readonly teamDrafts = new Map<string, { uri: URI; aliases: readonly URI[]; digest: string }>()) { }

	rememberMissing(uri: URI): void {
		// A late read failure must not invalidate our own committed file.
		if (!this.identities.has(uri.toString())) { this.missing.add(fileKey(uri)); }
	}

	forget(key: string): void {
		const previous = this.snapshots.get(key);
		if (previous) {
			this.size -= this.byteLength(previous);
			this.snapshots.delete(key);
		}
	}

	store(key: string, snapshot: EditBase): void {
		this.forget(key);
		this.identities.set(key, snapshot.disk?.native?.identity);
		this.snapshots.set(key, snapshot);
		this.size += this.byteLength(snapshot);
		while (this.size > 32 * 1024 * 1024 || this.snapshots.size > 128) {
			const oldest = this.snapshots.keys().next().value!;
			this.forget(oldest);
			this.review.add(oldest);
		}
	}

	private byteLength(snapshot: EditBase): number {
		return (snapshot.disk?.value.byteLength ?? 0) + 2 * (snapshot.editor?.value.length ?? 0);
	}
}

function fileKey(uri: URI): string {
	return (isWindows ? extUriIgnorePathCase : extUri).getComparisonKey(uri);
}

interface EditorToolResult {
	text: string;
	editorOnly: true;
}

class ToolFailure extends Error {
	constructor(message: string, readonly outcome: ToolOutcome = 'error', readonly code?: 'studio.commandNotRun') { super(message); }
}

function delegatedOutput(result: SubAgentResult): string {
	if (result.status === 'aborted') { throw new ToolFailure('Tool execution cancelled', 'cancelled'); }
	if (result.status === 'error') { throw new ToolFailure(`Sub-agent "${result.name}" error: ${result.error}`); }
	return `Sub-agent "${result.name}" completed. Tool calls: ${result.toolCalls}\n\n${result.text}`;
}

// Correlate retries without copying commands or arguments into task snapshots.
async function commandFingerprint(cwd: string, command: string, output?: string): Promise<string> {
	const data = new TextEncoder().encode(JSON.stringify(output ? [cwd, command, output] : [cwd, command]));
	const digest = await crypto.subtle.digest('SHA-256', data);
	return encodeBase64(VSBuffer.wrap(new Uint8Array(digest)));
}

// Only fixed shell builtins can auto-run. External executables, repository config,
// filters and credential-bearing configuration output require explicit approval.
const SAFE_COMMAND_PATTERNS = [
	/^pwd$/u,
	/^echo(?: [\w./@-]+)*$/u,
];

export function isCommandSafe(command: string): boolean {
	if (/[\r\n]/.test(command)) {
		return false;
	}
	const normalized = command.trim().replace(/[ \t]+/g, ' ');
	const args = normalized.split(' ').slice(1);
	if (args.some(arg => arg.startsWith('/') || arg.startsWith('~') || arg.split('/').includes('..') || isSensitiveFile(arg))) {
		return false;
	}
	return SAFE_COMMAND_PATTERNS.some(pattern => pattern.test(normalized));
}

const RG_SHORT_OPTIONS: Record<string, string> = {
	'-e': '--regexp', '-g': '--glob', '-t': '--type', '-T': '--type-not', '-m': '--max-count',
	'-C': '--context', '-A': '--after-context', '-B': '--before-context',
};

type ImageSource = NonNullable<AIMessageContent['source']>;

// Use the same basename globs for direct access and recursive ripgrep searches.
const RG_SENSITIVE_EXCLUDES = SENSITIVE_FILE_GLOBS.map(pattern => '--iglob=!' + pattern);

const BINARY_EXTENSIONS = new Set([
	'.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.zip',
	'.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.mp3', '.mp4',
	'.avi', '.mov', '.wmv', '.flv', '.doc', '.docx', '.xls',
	'.xlsx', '.ppt', '.pptx', '.wasm', '.o', '.obj', '.class',
	'.pyc', '.pyo', '.woff', '.woff2', '.ttf', '.eot', '.otf',
]);

const IMAGE_EXTENSIONS = new Set([
	'.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg',
]);

const PDF_EXTENSION = '.pdf';

function isFileNotFound(error: unknown): boolean {
	if (!(error instanceof Error)) { return false; }
	if (toFileOperationResult(error) === FileOperationResult.FILE_NOT_FOUND) { return true; }
	const code = (error as Error & { code?: string }).code;
	// The native filesystem IPC channel preserves message/name/stack, but not Node's code.
	// Only recover its exact missing-path errno; permissions and unknown failures stay closed.
	return code === 'ENOENT' || code === undefined && error.message.startsWith('ENOENT: ');
}

function isBinaryFile(filePath: string): boolean {
	const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase();
	return BINARY_EXTENSIONS.has(ext);
}

function isImageFile(filePath: string): boolean {
	const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase();
	return IMAGE_EXTENSIONS.has(ext);
}

function isPdfFile(filePath: string): boolean {
	const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase();
	return ext === PDF_EXTENSION;
}

const IMAGE_MIME_TYPES: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.bmp': 'image/bmp',
	'.ico': 'image/x-icon',
	'.webp': 'image/webp',
	'.svg': 'image/svg+xml',
};

function getImageMimeType(filePath: string): string {
	const ext = filePath.substring(filePath.lastIndexOf('.')).toLowerCase();
	return IMAGE_MIME_TYPES[ext] || 'application/octet-stream';
}

const DANGEROUS_SHELL_PATTERNS = [
	/\$\{/,
	/\$\(/,
	/`[^`]+`/,
	/\|.*\b(?:sh|bash|zsh|cmd|powershell)\b/i,
	/&&.*\b(?:rm|dd|mkfs|format|shutdown)\b/i,
	/;\s*(?:rm|dd|mkfs|shutdown)\b/i,
];

function hasShellInjection(command: string): boolean {
	return DANGEROUS_SHELL_PATTERNS.some(p => p.test(command));
}

/**
 * Simple shell-argument parser. Splits on whitespace while respecting
 * single- and double-quoted strings.
 *
 * @returns Array of arguments, or null if input contains unsafe shell
 *          metacharacters (;, |, &, <, >, backtick, $).
 */
function parseSimpleArgs(input: string): string[] | null {
	const args: string[] = [];
	let current = '';
	let quote: '"' | '\'' | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (quote) {
			if (ch === quote) { quote = null; }
			else { current += ch; }
			continue;
		}
		if (ch === '"' || ch === '\'') { quote = ch; continue; }
		if (/\s/.test(ch)) {
			if (current) { args.push(current); current = ''; }
			continue;
		}
		if (/[;&|<>`$]/.test(ch)) { return null; }
		current += ch;
	}
	if (quote) { return null; }
	if (current) { args.push(current); }
	return args;
}

// ---------------------------------------------------------------------------
// Tool Executor
// ---------------------------------------------------------------------------

/** Rule files can affect future turns and other providers. An ordinary file
 * tool or a delegated task cannot replace a foreground rule request. */
function protectRuleFile(path: unknown): void {
	if (typeof path === 'string' && /(?:^|[\\/])(?:(?:AGENTS?|CLAUDE|AISTUDIO)\.md|\.ai-studio[\\/]rules[\\/][^\\/]+\.md)[. ]*$/iu.test(path)) {
		throw new StudioFileDenied('规则文件请通过对话明确增加、修改或删除一条规则，例如“增加项目规则：用 pnpm 运行测试”。');
	}
}

/**
 * Runtime execution engine for AI tools.
 *
 * Each tool method receives plain input values parsed from the AI's JSON
 * tool-call and returns a human-readable result string.
 *
 * **Security model for run_command:**
 * 1. Shell-injection check blocks commands with $(...), backticks, |sh, etc.
 * 2. Safe-command whitelist — when ai.commandApproval is "unsafe" (default),
 *    only commands matching SAFE_COMMAND_PATTERNS auto-approve.
 * 3. Full-auto mode — set ai.commandApproval to "none" to skip approval.
 *
 * **subprocess execution** delegates to the VS Code main process via
 * `vscode.ipcRenderer.invoke`. In the sandboxed renderer there is no
 * direct access to child_process.
 */

export class ToolExecutor {
	private rootUris: readonly URI[] | undefined;
	private readonly notebooks?: NotebookTurn;
	private readonly history: TurnFileHistory;
	private readonly mutations: ToolMutationQueue;
	private otherProjects: readonly URI[] = [];
	constructor(
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@IDiffRecorder private readonly diffStore: IDiffRecorder,
		@IAIIndexService private readonly indexService: IAIIndexService,
		@IMarkerService private readonly markerService: IMarkerService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		private readonly abortSignal?: AbortSignal,
		// Phase 2: new dependencies
		private readonly taskManager?: ITaskManager,
		private readonly subAgentManager?: ISubAgentManager,
		private readonly userMemoryStore?: IUserMemoryStore,
		// Phase 3: interactive callbacks
		private readonly onAskUserQuestion?: (input: AskUserQuestionInput) => Promise<string>,
		private readonly onEnterPlanMode?: () => void,
		private readonly onExitPlanMode?: (planFile: string, content: string) => void,
		private readonly cwdOverride?: string,
		private readonly turn?: Pick<SubAgentExecutionContext, 'sessionId' | 'requestId' | 'delegate' | 'fileScope' | 'inputRecorder' | 'control' | 'approveDelete' | 'confirmTool' | 'onCommittedEdit' | 'modelWindow' | 'projectModel' | 'connection'> & {
			artifacts?: SubAgentExecutionContext['artifacts'];
			sourceUserMessage?: string;
			onUserMemoryRecalled?: (confirmed: boolean) => void;
			onExternalApproval?: () => () => void;
			delegations?: DelegationRun;
			team?: ModelTeam;
			memberSender?: { id: string; name: string };
			teamRequester?: TeamRequester;
			privateTeamTask?: boolean;
			launchTeamChild?: (callId: string, input: Record<string, unknown>) => Promise<SubAgentResult>;
			onMemberFileChange?: () => void;
			backgroundTasks?: BackgroundTaskTools;
			background?: SubAgentExecutionContext['background'];
			notebooks?: boolean;
		},
		private readonly fileEdits?: IStudioFileEdits,
		private readonly proposeProjectMemory?: (text: string) => Promise<boolean>,
	) {
		this.mutations = ToolMutationQueue.forFiles(fileService);
		if (turn?.notebooks && !turn.delegate && !turn.background && !cwdOverride && fileEdits?.openNotebook) {
			this.notebooks = new NotebookTurn();
		}
		const shared = turn?.fileScope instanceof TurnFileHistory ? turn.fileScope : undefined;
		this.history = !cwdOverride && shared ? shared : new TurnFileHistory(shared?.teamDrafts);
		this.history.confirm ??= onAskUserQuestion ?? turn?.confirmTool;
		if (turn) { this._roots(); }
	}

	get hasReadNotebook(): boolean { return !!this.notebooks?.active; }

	dispose(): void { this.notebooks?.dispose(); }

	/**
	 * Entry point for tool dispatch. Routes `toolName` to the matching
	 * private method and returns the tool's string result.
	 */
	async execute(toolName: string, input: Record<string, unknown>, onImage?: (source: ImageSource) => void): Promise<string> {
		return (await this.executeCall(toolName, input, onImage)).text;
	}

	async executeCall(toolName: string, input: Record<string, unknown>, onImage?: (source: ImageSource) => void, approve?: CommandApprovalHandler, toolCallId?: string, onCheck?: RecordCheck, skill?: SkillInvocation, redirect?: StudioReadRedirect, workflow?: WorkflowInvocation, progress?: (value: ToolProgressValue) => void): Promise<StudioArtifactReceipt & { text: string; outcome: ToolOutcome; code?: 'studio.commandNotRun'; exitCode?: number; editorOnly?: true; externalRead?: true }> {
		const outside = (toolName === 'read_file' || toolName === 'edit_file' || toolName === 'write_file')
			&& typeof input.path === 'string' && isAbsolute(input.path) && !this._roots().some(root => this._contains(root, resolve(input.path as string)));
		const audit = isAuditedTool(toolName) ? recordInvocation(this.diffStore.audit?.begin(
			this.turn?.sessionId, this.turn?.requestId, toolCallId, toolName, this.cwdOverride ? 'isolated' : outside ? 'external' : 'workspace', !!this.turn?.delegate,
		), toolCallId, toolName, progress) : undefined;
		const fileMutation = toolName === BuiltInToolName.WriteFile || toolName === BuiltInToolName.EditFile || toolName === BuiltInToolName.DeleteFile || toolName === 'NotebookEdit'
			|| toolName === BuiltInToolName.RunCommand && Object.hasOwn(input, 'stdoutFile');
		// Parallel calls can reuse a tool ID. Keep evidence local until the
		// cancellation check has settled, including a command's non-zero exit.
		let evidence: ToolCheck | undefined;
		// Give the member loop this invocation's exit status only. Its command
		// and cwd must not become evidence for the coordinator's own checks.
		const memberCommand: { exitCode?: number } | undefined = this.turn?.memberSender && toolName === 'run_command' ? {} : undefined;
		const record: RecordCheck | undefined = memberCommand
			? check => { if (check.kind === 'command') { memberCommand.exitCode = check.exitCode; } }
			: onCheck && !fileMutation && !this.turn?.delegate && !this.cwdOverride ? check => { evidence = check; } : undefined;
		try {
			this.abortSignal?.throwIfAborted();
			const control = this.turn?.control;
			const denial = control?.denial(toolName, control.revision);
			if (denial) { throw new StudioFileDenied(denial); }
			if (classifyTool(toolName).scope === 'unknown') { throw new ToolFailure('Error: unknown tool "' + toolName + '"'); }
			const rule = getToolRule(this.configurationService, toolName);
			if (rule === 'deny') { throw new StudioFileDenied('本机设置禁止使用此工具。'); }
			if (fileMutation) { protectRuleFile(toolName === 'run_command' ? input.stdoutFile : input.path); }
			if (workflow) {
				const project = control?.projectRoot;
				if (!this.abortSignal || !control || !project || project.scheme !== 'file' || project.authority || !this.fileEdits
					|| this.cwdOverride || this.turn?.delegate || this.turn?.background || outside || redirect || control.interruptSignal.aborted
					|| !['read_file', 'edit_file', 'write_file', 'run_command'].includes(toolName)) {
					throw new StudioFileDenied('无法核对工作流的项目范围。');
				}
				if (toolName !== 'run_command') {
					// Resolve a literal project-relative target. Never let basename
					// selection, an external file grant or a link redirect this step.
					const path = input.path;
					if (typeof path !== 'string' || isAbsolute(path) || /[\\:\0]/.test(path)
						|| path.split('/').some(part => !part || part === '.' || part === '..')
						|| isImageFile(path) || isPdfFile(path) || isBinaryFile(path) || isNotebookPath(path)) {
						throw new StudioFileDenied('工作流只支持项目内的普通文本文件。');
					}
					const target = await this._resolvePath(path, toolName === 'write_file');
					const [root] = await this._verifiedRoots();
					if (!extUri.isEqual(URI.file(target), URI.joinPath(root, path))) { throw new StudioFileDenied('文件目标已变化。'); }
					input = { ...input, path: URI.joinPath(project, path).fsPath };
				}
			}
			if ((toolName === 'write_file' || toolName === 'edit_file') && typeof input.path === 'string' && isNotebookPath(input.path)) {
				if (outside) { throw new StudioFileDenied('不支持在工作区外修改笔记本，请在可信项目中打开该文件。'); }
				throw new StudioFileDenied('请通过 NotebookRead 和 NotebookEdit 编辑笔记本单元格。');
			}
			if (toolName === 'Skill') {
				const signal = this.abortSignal;
				if (!skill || !control || !signal || this.turn?.delegate || Object.keys(input).length !== 1 || typeof input.id !== 'string') {
					throw new StudioFileDenied('技能不在本轮可用清单中。');
				}
				const interrupt = control.interruptSignal;
				const permitted = () => control.permits(toolName) && getToolRule(this.configurationService, toolName) === rule;
				if (rule === 'confirm') { await this._confirmTool(toolName, { ...skill.receipt }, audit); }
				if (!permitted() || interrupt.aborted) { throw new StudioFileDenied('技能权限已变化。'); }
				audit?.('started');
				const text = await skill.run(signal, interrupt, permitted).catch(error => {
					if (signal.aborted || interrupt.aborted || isCancellationError(error)) { throw new ToolFailure('技能加载已停止。', 'cancelled'); }
					throw new ToolFailure(error instanceof ExpectedError ? error.message : '无法加载技能，请核对来源后重试。');
				});
				audit?.('completed');
				return { text, outcome: 'success' };
			}
			// Edits, deletion and commands have purpose-built confirmations that
			// include the verified target. Other tools use a one-call decision.
			if (rule === 'confirm' && !fileMutation && toolName !== BuiltInToolName.RunCommand && toolName !== BuiltInToolName.ReadFile && toolName !== 'NotebookRead' && toolName !== 'ProposeProjectMemory') {
				await this._confirmTool(toolName, input);
			}
			if (control && !control.permits(toolName)) { throw new StudioFileDenied('工具权限已变化，调用未执行。'); }
			if (!audit) {
				try { progress?.({ phase: 'running' }); } catch { /* Optional observer. */ }
			}
			const text = toolName === 'LocalMemoryRecall' ? await this._recallUserMemory(input, rule === 'confirm')
				: outside ? await this._externalFile(toolName, { ...input }, toolCallId, audit, onImage)
				: toolName === BuiltInToolName.ReadFile ? await this._readFile({ ...input }, onImage, audit, redirect, workflow, progress)
				: await this._dispatch(toolName, input, approve, toolCallId, audit, record, workflow);
			if (redirect && !redirect.isCurrent()) { throw new StudioFileDenied('扩展已停用或授权已变化，未返回文件内容。'); }
			// Once the write and its review record exist, report the committed change even if the turn was stopped.
			if (!fileMutation) { this.abortSignal?.throwIfAborted(); }
			audit?.('completed');
			return typeof text === 'string' ? { text, outcome: 'success', ...audit?.delivery, ...memberCommand } : { ...text, outcome: 'success', ...memberCommand };
		} catch (err) {
			if (this.abortSignal?.aborted && (!fileMutation || err === this.abortSignal.reason)) {
				audit?.('cancelled');
				return { text: 'Tool execution cancelled', outcome: 'cancelled' };
			}
			if (err instanceof StudioFileDenied) {
				if (workflow && err.message === fileAlreadyExistsMessage) { workflow.message = fileAlreadyExistsMessage; }
				audit?.('denied');
				return { text: err.message, outcome: 'denied', ...memberCommand };
			}
			if (err instanceof ToolFailure) {
				audit?.(err.outcome === 'denied' || err.outcome === 'cancelled' ? err.outcome : err.code === 'studio.commandNotRun' ? 'notRun' : 'failed');
				return { text: err.message, outcome: err.outcome, ...(err.code ? { code: err.code } : {}), ...memberCommand };
			}
			audit?.('failed');
			this.logService.error('[ToolExecutor] Tool execution failed');
			return { text: 'Error executing ' + toolName + ': ' + (err instanceof Error ? err.message : String(err)), outcome: 'error' };
		} finally {
			if (evidence && onCheck && !this.abortSignal?.aborted) {
				try { onCheck(evidence); } catch { /* Observation cannot change the tool outcome. */ }
			}
		}
	}

	private async _confirmTool(name: string, input: Record<string, unknown>, audit?: RecordAudit, target?: string, redirect?: StudioReadRedirect): Promise<void> {
		const ask = this.history.confirm;
		const interrupt = this.turn?.control?.interruptSignal;
		if (!ask || interrupt?.aborted) { throw new StudioFileDenied('无法确认本次工具请求。'); }
		const detail = JSON.stringify(input, undefined, 2);
		// Do not ask for consent to a truncated operation.
		if (detail.length > 8192) { throw new StudioFileDenied('工具参数过长，无法完整展示，请缩小请求。'); }
		audit?.('requested', 'user');
		const answer = await ask({ question: '是否允许本次调用？', options: [], toolConfirmation: {
			name, detail, ...(redirect ? { redirect: { original: redirect.original, changedBy: redirect.changedBy } } : {}),
		} });
		if (answer === 'allow-once') { audit?.('approved', 'user', target); }
		this.abortSignal?.throwIfAborted();
		if (answer !== 'allow-once' || interrupt?.aborted || detail !== JSON.stringify(input, undefined, 2)
			|| getToolRule(this.configurationService, name) !== 'confirm') {
			throw new StudioFileDenied('未获允许或确认已失效，未执行本次调用。');
		}
	}

	private async _recallUserMemory(input: Record<string, unknown>, confirmed: boolean): Promise<string> {
		if (!this.userMemoryStore) { throw new ToolFailure('Error: UserMemoryStore not available'); }
		const check = () => {
			this.abortSignal?.throwIfAborted();
			const policy = resolveConfiguredToolPolicy(this.configurationService, 'LocalMemoryRecall');
			if (this.turn?.control?.permits('LocalMemoryRecall') === false || policy === 'deny' || policy === 'confirm' && !confirmed) {
				throw new StudioFileDenied('用户记忆权限已变化，未返回记忆内容。');
			}
		};
		check();
		const query = (input.query as string || '').toLowerCase();
		const entries = await this.userMemoryStore.list();
		check();
		if (!entries.length) { return 'No memories found.'; }
		const matched = entries.filter(e => e.name.toLowerCase().includes(query) || e.description.toLowerCase().includes(query));
		if (!matched.length) { return `No memories matching "${input.query}".`; }
		this.turn?.onUserMemoryRecalled?.(confirmed);
		return matched.map(e => `## ${e.name} (${e.type})\n${e.description}\n\n${e.content}`).join('\n\n---\n\n');
	}

	private async _dispatch(toolName: string, input: Record<string, unknown>, approve?: CommandApprovalHandler, toolCallId?: string, audit?: RecordAudit, record?: RecordCheck, workflow?: WorkflowInvocation): Promise<string | EditorToolResult> {
		switch (toolName) {
			case BuiltInToolName.WriteFile: return await this._writeFile(input, audit, workflow);
			case BuiltInToolName.EditFile: return await this._editFile(input, audit, workflow);
			case 'NotebookRead':
			case 'NotebookEdit': return this._notebook(toolName, input, audit);
			case BuiltInToolName.DeleteFile:
				if (!Object.hasOwn(input, 'path') || Object.keys(input).length !== 1) { throw new StudioFileDenied('删除请求只能包含一个文件路径。'); }
				return this._deleteFile(input.path, toolCallId, audit);
			case BuiltInToolName.SearchContent: return await this._searchContent(input);
			case BuiltInToolName.SearchFiles: return await this._searchFiles(input);
			case BuiltInToolName.RunCommand: return this._runCommand(input, approve, audit, record, workflow);
			case BuiltInToolName.ListDirectory: return await this._listDirectory(input);
			case BuiltInToolName.ReadLints: return await this._readLints(input, record);
			case BuiltInToolName.SearchPattern: return await this._searchPattern(input);
			case BuiltInToolName.WebFetch: return await this._webFetch(input);
			case BuiltInToolName.WebSearch: return await this._webSearch(input);
			case 'TaskCreate':
			case 'TaskUpdate':
			case 'TaskList':
			case 'TaskGet':
			case 'Agent':
			case 'BackgroundTask':
			case 'SendMessage':
			case 'ProposeProjectMemory':
			case 'AskUserQuestion':
			case 'EnterPlanMode':
			case 'ExitPlanMode':
				return this._executeAgentTool(toolName, input, approve, toolCallId);
			default: throw new ToolFailure('Error: unknown tool "' + toolName + '"');
		}
	}

	// -- Path helpers ---------------------------------------------------------

	/** The project list is bound at turn start. A standalone host binds it at first use. */
	private _roots(): readonly URI[] {
		const project = this.turn?.control?.projectRoot;
		if (this.cwdOverride && !project) { return this.rootUris ??= [URI.file(this.cwdOverride)]; }
		if (!this.history.workspace) {
			const all = this.workspaceContextService.getWorkspace().folders.map(({ uri, name }) => ({ uri, name: name || extUri.basename(uri) }));
			const folders = project ? all.filter(folder => extUri.isEqual(folder.uri, project)) : all;
			if (project && (folders.length !== 1 || project.scheme !== 'file' || project.authority)) {
				throw new StudioFileDenied('本轮项目已不可用，请重新选择项目。');
			}
			this.history.workspace = {
				all,
				roots: folders.map(folder => folder.uri),
				folders: folders.map(f => ({ name: f.name, root: f.uri.fsPath })),
			};
		}
		if (this.cwdOverride) { return this.rootUris ??= [URI.file(this.cwdOverride)]; }
		// A supplement replaces the shared project choice, never the authorized
		// roots or any file identity, version or snapshot observed before pausing.
		const revision = this.turn?.control?.revision ?? 0;
		if (this.history.pickerRevision !== revision) {
			const { folders } = this.history.workspace;
			const instruction = revision ? this.turn?.control?.latestSupplement : this.turn?.sourceUserMessage;
			const name = this.history.workspace.all.length === 1 && instruction && !namedDeletionTargets(instruction).length ? workspaceFileRequest(instruction) : undefined;
			this.history.singleFileName = name && !name.includes('/') ? name : undefined;
			this.history.picker = this.history.workspace.all.length > 1 || this.history.singleFileName
				? new WorkspaceFilePicker(this.fileService, folders, this.history.confirm, instruction) : undefined;
			this.history.pickerRevision = revision;
		}
		return this.history.workspace.roots;
	}

	private _contains(root: URI, filePath: string): boolean {
		return (isWindows ? extUriIgnorePathCase : extUri).isEqualOrParent(URI.file(filePath), root);
	}

	private _workspaceCurrent(): boolean {
		const all = this.history.workspace?.all;
		if (!all) { return !!this.cwdOverride; }
		const folders = this.workspaceContextService.getWorkspace().folders;
		return folders.length === all.length && all.every((folder, i) => extUri.isEqual(folder.uri, folders[i].uri)
			&& (!this.turn?.control?.projectRoot || folder.name === (folders[i].name || extUri.basename(folders[i].uri))));
	}

	/** A qualified sibling path must never turn into a relative path in the
	 * selected project, even after a supplement or in a delegated worktree. */
	private _checkQualifier(path: string): void {
		const project = this.turn?.control?.projectRoot;
		if (!project || !path || isAbsolute(path)) { return; }
		const first = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').split('/')[0];
		const matches = (name: string) => isWindows ? first.toLowerCase() === name.toLowerCase() : first === name;
		if (this.history.workspace?.all.some(({ uri, name }) => !extUri.isEqual(uri, project) && (matches(name) || matches(extUri.basename(uri))))) {
			throw new StudioFileDenied('目标属于另一项目，请另选项目后重新发起请求。');
		}
	}

	private async _canonicalPath(resource: URI, allowMissing = false): Promise<URI> {
		const windows = isWindows && this.fileEdits?.useNative;
		if (windows && (resource.authority || resource.query || resource.fragment || !isWindowsFileRoot(resource.fsPath))) {
			throw new StudioFileDenied('仅支持本地盘符下的普通路径。');
		}
		let ancestor = resource;
		const missing: string[] = [];
		while (true) {
			this.abortSignal?.throwIfAborted();
			try {
				const resolved = await this.fileService.realpath(ancestor);
				const canonical = windows ? normalizeFileRealpath(resolved) : resolved;
				if (!canonical || canonical.scheme !== 'file') {
					throw new ToolFailure('Error: cannot verify the real filesystem path: ' + ancestor.fsPath, 'denied');
				}
				// Resolve letter case for existing names, but never turn an
				// alias into a new authorized address before invoking the helper.
				if (windows && !extUriIgnorePathCase.isEqual(canonical, ancestor)) {
					throw new StudioFileDenied('路径指向其他位置，请指定文件的真实路径。');
				}
				return URI.joinPath(canonical, ...missing);
			} catch (error) {
				if (!allowMissing || !isFileNotFound(error)) { throw error; }
				// A dangling symlink can fail realpath but still exist according to stat.
				// It must not be mistaken for a new path under a permitted parent.
				let exists = true;
				try { await this.fileService.stat(ancestor); }
				catch (statError) {
					if (!isFileNotFound(statError)) { throw statError; }
					exists = false;
				}
				if (exists) { throw error; }
				const parent = extUri.dirname(ancestor);
				if (extUri.isEqual(parent, ancestor)) { throw error; }
				missing.unshift(extUri.basename(ancestor));
				ancestor = parent;
			}
		}
	}

	private async _resolvePath(filePath: string, allowMissing = false): Promise<string> {
		const roots = this._roots();
		this._checkQualifier(filePath);
		if (!roots.length) { throw new Error('No workspace folder is open.'); }
		if (roots.some(root => root.scheme !== 'file')) { throw new StudioFileDenied('当前文件工具仅支持本地工作区。'); }
		const resolved = resolve(roots[0].fsPath, filePath);
		if (!roots.some(root => this._contains(root, resolved))) {
			if (this.turn?.control?.projectRoot) { throw new StudioFileDenied('路径不在本轮项目内。'); }
			throw new Error('Path is outside the workspace: ' + filePath);
		}
		if (isSensitiveFile(resolved)) { throw new ToolFailure('Error: cannot access sensitive file: ' + filePath, 'denied'); }
		const canonicalRoots = await this._verifiedRoots();
		const canonical = await this._canonicalPath(URI.file(resolved), allowMissing);
		if (!canonicalRoots.some(root => this._contains(root, canonical.fsPath))) {
			throw new ToolFailure('Error: real path is outside the workspace: ' + filePath, 'denied');
		}
		this._checkNestedProject(canonicalRoots, canonical);
		if (isSensitiveFile(canonical.fsPath)) { throw new ToolFailure('Error: cannot access sensitive file: ' + filePath, 'denied'); }
		const previous = this.history.targets.get(resolved);
		if (previous && previous !== canonical.fsPath) { throw new StudioFileDenied('文件指向的目标已变化，本次操作已停止。'); }
		this.history.targets.set(resolved, canonical.fsPath);
		return canonical.fsPath;
	}

	private async _assertCurrentPath(uri: URI, allowMissing = false): Promise<void> {
		const roots = await this._verifiedRoots();
		const current = await this._canonicalPath(uri, allowMissing);
		this._checkNestedProject(roots, current);
		if (!extUri.isEqual(current, uri) || !roots.some(root => this._contains(root, current.fsPath)) || isSensitiveFile(current.fsPath)) {
			throw new ToolFailure('Error: file path changed during this operation.', 'denied');
		}
	}

	private async _verifiedRoots(): Promise<URI[]> {
		const roots = this._roots();
		if (!this._workspaceCurrent()) { throw new StudioFileDenied('工作区目录已变化，请重新发起请求。'); }
		const others = this.turn?.control?.projectRoot ? this.history.workspace!.all
			.filter(({ uri }) => uri.scheme === 'file' && !uri.authority && !extUri.isEqual(roots[0], uri)).map(({ uri }) => uri) : [];
		const verify = () => Promise.all([...roots, ...others].map(root => this._canonicalPath(root)));
		const expected = await (this.history.canonicalRoots ??= verify());
		const current = await verify();
		if (current.some((root, index) => !extUri.isEqual(root, expected[index]))) {
			throw new ToolFailure('Error: workspace root changed during this turn.', 'denied');
		}
		this.otherProjects = expected.slice(roots.length);
		return expected.slice(0, roots.length);
	}

	private _checkNestedProject(roots: readonly URI[], file?: URI): void {
		if (this.otherProjects.some(other => this._contains(roots[0], other.fsPath) && (!file || this._contains(other, file.fsPath)))) {
			throw new StudioFileDenied('此操作涉及嵌套的其他项目，请单独打开目标项目。');
		}
	}

	private async _readChecked(uri: URI, trackMissing = false, audit?: RecordAudit): Promise<StudioFileData> {
		await this._assertCurrentPath(uri, trackMissing);
		let result: StudioFileData | undefined;
		if (this.fileEdits?.useNative) {
			const roots = await this._verifiedRoots();
			result = await nativeFileOperation(roots, uri, this.abortSignal, undefined, () => audit?.('started', undefined, uri.fsPath));
		} else {
			this.abortSignal?.throwIfAborted();
			audit?.('started', undefined, uri.fsPath);
			try { result = await this.fileService.readFile(uri, isNotebookPath(uri.path) ? { limits: { size: maxNotebookBytes } } : undefined); }
			catch (error) {
				// Never infer absence from realpath, authorization or transport failures.
				if (!trackMissing || toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) { throw error; }
			}
		}
		this.abortSignal?.throwIfAborted();
		if (!result) {
			if (trackMissing) { this.history.rememberMissing(uri); }
			throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
		}
		await this._assertCurrentPath(uri);
		this.abortSignal?.throwIfAborted();
		const previous = this.history.identities.get(uri.toString());
		if (previous && previous !== result.native?.identity) {
			throw new StudioFileDenied('文件身份已变化，已停止访问。');
		}
		return result;
	}

	private async _aliases(uri: URI): Promise<URI[]> {
		const canonical = await this._verifiedRoots();
		const identity = isWindows ? extUriIgnorePathCase : extUri;
		return this._roots().flatMap((root, index) => {
			if (!identity.isEqualOrParent(uri, canonical[index])) { return []; }
			const relative = identity.relativePath(canonical[index], uri);
			return relative === undefined ? [] : [URI.joinPath(root, relative)];
		});
	}

	private async _snapshot(uri: URI, aliases: readonly URI[], access: FileAccess, audit?: RecordAudit, createOnly = false): Promise<EditBase> {
		while (true) {
			this.abortSignal?.throwIfAborted();
			let disk: StudioFileData | undefined;
			// Once creation is pinned the native parent probe can reject a new
			// occupant without retrieving its contents from the main process.
			const exclusive = access === 'write' && this.fileEdits?.useNative
				&& this.history.missing.has(fileKey(uri)) && !this.history.identities.has(uri.toString());
			if (createOnly) {
				// A workflow write grants creation only. Do not read the bytes
				// of an occupant that arrived while the review was open.
				await this._assertCurrentPath(uri, true);
				try {
					await this.fileService.stat(uri);
					throw new StudioFileDenied(fileAlreadyExistsMessage);
				} catch (error) {
					if (!isFileNotFound(error)) { throw error; }
				}
			} else if (!exclusive) {
				try { disk = await this._readChecked(uri, access !== 'existing', audit); }
				catch (err) {
					if (access !== 'write' || !isFileNotFound(err)) { throw err; }
					if (this.history.identities.has(uri.toString())) { throw new StudioFileDenied('之前读到的文件已不存在，未重新创建。'); }
				}
			}
			const parentIdentity = !disk && this.fileEdits?.useNative
				? await nativeFileOperation(await this._verifiedRoots(), uri, this.abortSignal, 'probeParent') : undefined;
			try {
				const editor = await this.fileEdits?.dirtyDocument(uri, aliases);
				this.abortSignal?.throwIfAborted();
				if (editor && !editor.isCurrent()) { continue; }
				return { disk, editor, parentIdentity };
			} catch (error) {
				// Waiting for an editor save invalidated the preceding disk read.
				if (!(error instanceof StudioFileChanged)) { throw error; }
			}
		}
	}

	private _remember(uri: URI, snapshot: EditBase): void {
		const key = uri.toString();
		const previous = this.history.snapshots.get(key);
		if (previous && !sameFileVersion(previous, snapshot)) { this.history.review.add(key); }
		this.history.store(key, snapshot);
	}

	private _getCwd(): string {
		return this._roots()[0]?.fsPath || '.';
	}

	// -- Tool implementations -------------------------------------------------

	/** Only explicit absolute file operands use this path. Never retry a
	 * failed workspace lookup, a relative escape or a command through it. */
	private async _externalFile(tool: 'read_file' | 'write_file' | 'edit_file', input: Record<string, unknown>, toolCallId?: string, audit?: RecordAudit, onImage?: (source: ImageSource) => void): Promise<string | { text: string; externalRead: true }> {
		const { sessionId, requestId, control } = this.turn ?? {};
		const roots = this._roots();
		const path = input.path as string;
		const host = this.fileEdits;
		if (control?.projectRoot) {
			await this._verifiedRoots();
			if (this.history.workspace!.all.some(({ uri }) => this._contains(uri, resolve(path)))
				|| this.otherProjects.some(root => this._contains(root, resolve(path)))) {
				throw new StudioFileDenied('当前任务不能通过外部文件授权访问其他项目。');
			}
		}
		if (!host?.useNative || this.cwdOverride || this.turn?.delegate || !toolCallId || !sessionId || !requestId
			|| !roots.length || roots.some(root => root.scheme !== 'file' || root.authority) || isSensitiveFile(path)) {
			throw new StudioFileDenied('当前调用不能访问工作区外的文件。');
		}
		const image = isImageFile(path);
		if (image ? tool !== 'read_file' || !onImage : isBinaryFile(path) || isPdfFile(path)) {
			throw new StudioFileDenied('外部文件仅支持 UTF-8 文本及可读取的图片。');
		}
		const operation: FileProposal | undefined = tool === 'read_file' ? undefined
			: tool === 'write_file' && typeof input.content === 'string' ? { kind: 'write', content: input.content }
				: tool === 'edit_file' && typeof input.old_string === 'string' && input.old_string && typeof input.new_string === 'string'
					? { kind: 'edit', oldText: input.old_string, replacement: input.new_string, all: input.replace_all === true } : undefined;
		if (tool !== 'read_file' && !operation) { throw new StudioFileDenied('缺少完整的外部文件修改内容。'); }
		const rule = getToolRule(this.configurationService, tool);
		const interrupt = control?.interruptSignal;
		const signal = interrupt && this.abortSignal ? AbortSignal.any([interrupt, this.abortSignal]) : interrupt ?? this.abortSignal;
		const check = () => {
			if (rule === 'deny' || getToolRule(this.configurationService, tool) !== rule || control && !control.permits(tool)
				|| !this._workspaceCurrent()) {
				throw new StudioFileDenied('权限或工作区已变化，外部文件授权已失效。');
			}
		};
		let finish: (() => void) | undefined;
		const result = await externalFileOperation(host, { sessionId, requestId, toolCallId, path, tool }, {
			signal, check, audit: action => {
				if (action === 'requested') { finish = this.turn?.onExternalApproval?.(); }
				audit?.(action, action === 'started' ? undefined : 'user', path);
			},
			update: operation && (before => {
				if (operation.kind === 'edit' && !operation.all && before.indexOf(operation.oldText) !== before.lastIndexOf(operation.oldText)) {
					throw new StudioFileDenied('原文在文件中多次出现，请明确修改范围。');
				}
				const after = proposeFileText(before, operation);
				if (after === undefined) { throw new StudioFileDenied('未找到要替换的原文，未修改外部文件。'); }
				return after;
			}),
		}).finally(() => finish?.());
		if (operation) {
			if (result.after === undefined) { return '外部文件内容未变化。'; }
			const hunk = appliedFileHunk(path, externalText(result.before), result.after, operation, false);
			hunk.external = true;
			hunk.fileIdentity = result.identity;
			this._registerChange(hunk, { disk: { value: result.before } }, audit);
			return (tool === 'edit_file' ? 'File edited: ' : 'File written: ') + path;
		}
		if (image && onImage) {
			const mimeType = getImageMimeType(path);
			onImage({ type: 'base64', media_type: mimeType, data: encodeBase64(result.before) });
			return { text: '[IMAGE: ' + path + ' | ' + mimeType + ' | ' + result.before.byteLength + ' bytes]', externalRead: true };
		}
		const start = typeof input.offset === 'number' && input.offset > 0 ? input.offset - 1 : 0;
		const limit = typeof input.limit === 'number' && input.limit > 0 ? input.limit : undefined;
		const lines = externalText(result.before).split('\n').slice(start, limit ? start + limit : undefined);
		return { text: lines.map((line, index) => String(start + index + 1).padStart(4, ' ') + '| ' + line).join('\n'), externalRead: true };
	}

	/** Determine a concrete project before reading any content or preparing a write. */
	private async _selectFile(path: string, access: FileAccess, interactive = true) {
		if (isWindows && this.fileEdits?.useNative && (typeof path !== 'string' || !(isAbsolute(path)
			? isWindowsFileRoot(path.replace(/\//g, '\\')) : isWindowsFileRelative(path.replace(/\\/g, '/'))))) {
			throw new StudioFileDenied('请指定本地文件的完整盘符路径或项目相对路径。');
		}
		const roots = this._roots();
		this._checkQualifier(path);
		const name = path.split(isWindows ? /[\\/]/ : '/').pop();
		const single = this.history.singleFileName;
		const picker = !single || (isWindows ? name?.toLowerCase() === single.toLowerCase() : name === single) ? this.history.picker : undefined;
		if (!picker) { return { path, label: path, relativePath: undefined, exists: undefined, uri: URI.file(await this._resolvePath(path, access !== 'existing')) }; }
		if (roots.some(root => root.scheme !== 'file')) { throw new StudioFileDenied('当前文件工具仅支持本地工作区。'); }
		if (isSensitiveFile(path)) { throw new ToolFailure('Error: cannot access sensitive file: ' + path, 'denied'); }
		const interrupt = this.turn?.control?.interruptSignal;
		const signal = interrupt && this.abortSignal ? AbortSignal.any([interrupt, this.abortSignal]) : interrupt ?? this.abortSignal;
		const verifiedRoots = await this._verifiedRoots();
		if (this.turn?.control?.projectRoot) {
			const instruction = this.turn.control.revision ? this.turn.control.latestSupplement : this.turn.sourceUserMessage;
			const hint = instruction && workspaceFileRequest(instruction);
			if (hint) { this._checkQualifier(hint); }
			if (!/[\\/]/.test(path) || hint && !/[\\/]/.test(hint)) { this._checkNestedProject(verifiedRoots); }
		}
		const target = await picker.pick(path, access === 'write', absolute => this._resolvePath(absolute, true), signal, interactive, access === 'read' ? absolute => {
			const verified = this.history.targets.get(resolve(absolute));
			if (verified) { this.history.rememberMissing(URI.file(verified)); }
		} : undefined);
		const uri = URI.file(await this._resolvePath(target.path, access !== 'existing'));
		const rootIndex = this._roots().findIndex(root => root.fsPath === target.root);
		const root = (await this._verifiedRoots())[rootIndex];
		const identity = isWindows ? extUriIgnorePathCase : extUri;
		if (!root || signal?.aborted) { throw new StudioFileDenied('文件指向或授权已变化，请重新选择。'); }
		if (!identity.isEqual(uri, URI.joinPath(root, target.relativePath))) {
			// Keep aliases usable between authorized roots. A live task must never
			// silently redirect a chosen project to its sibling.
			if (this.turn) { throw new StudioFileDenied('所选路径指向其他位置，请按真实目录重新指定文件。'); }
			return { ...target, label: uri.fsPath, uri };
		}
		return { ...target, uri };
	}

	private async _readFile(input: Record<string, unknown>, onImage?: (source: ImageSource) => void, audit?: RecordAudit, redirect?: StudioReadRedirect, workflow?: WorkflowInvocation, progress?: (value: ToolProgressValue) => void): Promise<string | EditorToolResult> {
		const rule = getToolRule(this.configurationService, 'read_file');
		const selected = await this._selectFile(input.path as string, 'read');
		const fp = selected.uri.fsPath;
		if (isNotebookPath(fp)) { throw new StudioFileDenied('请在主会话用 NotebookRead 读取单元格源码，避免将输出或附件传给模型。'); }
		if (redirect && !redirect.isCurrent()) { throw new StudioFileDenied('扩展已停用或授权已变化，未读取文件。'); }
		if (rule === 'confirm') { await this._confirmTool('read_file', { ...input, path: fp }, audit, fp, redirect); }
		if (getToolRule(this.configurationService, 'read_file') !== rule || this.turn?.control && !this.turn.control.permits('read_file') || redirect && !redirect.isCurrent()) {
			throw new StudioFileDenied('读取权限已变化。');
		}
		if (rule !== 'confirm') { audit?.('approved', 'policy', fp); }

		// Handle image files — read as binary, base64-encode, return structured result
		if (isImageFile(fp)) {
			const content = await this._readChecked(URI.file(fp), true, audit);
			const mimeType = getImageMimeType(fp);
			const base64Data = encodeBase64(content.value);
			const size = content.value.byteLength;
			const summary = `[IMAGE: ${input.path} | ${mimeType} | ${size} bytes]`;
			if (onImage) {
				onImage({ type: 'base64', media_type: mimeType, data: base64Data });
				return summary;
			}
			return `${summary} data:${mimeType};base64,${base64Data}`;
		}

		// Only the composer can request text from explicitly selected pages.
		if (isPdfFile(fp)) {
			const content = await this._readChecked(URI.file(fp), true, audit);
			const size = content.value.byteLength;
			return `[PDF: ${input.path} | ${size} bytes | 仅文件信息。请在附件卡片上选择要读取的页码。]`;
		}

		if (isBinaryFile(fp)) { throw new ToolFailure('Error: cannot read binary file: ' + (input.path as string)); }
		const offset = (input.offset as number) || 0;
		const limit = (input.limit as number) || undefined;
		const uri = URI.file(fp);
		const snapshot = await this._snapshot(uri, await this._aliases(uri), 'read', audit);
		if (workflow) {
			const bytes = snapshot.disk?.value;
			if (snapshot.editor || !bytes || bytes.byteLength > nativeFileLimit || bytes.buffer.includes(0) || !VSBuffer.fromString(bytes.toString()).equals(bytes)) {
				throw new StudioFileDenied(workflow.message = '请使用已保存的 UTF-8 文本文件。');
			}
			if (getToolRule(this.configurationService, 'read_file') !== rule || !this.turn?.control?.permits('read_file')) {
				throw new StudioFileDenied('读取权限已变化。');
			}
			this._remember(uri, snapshot);
			workflow.read = bytes;
			workflow.readRule = rule;
			return '已核对工作流文件。';
		}
		this._remember(uri, snapshot);
		const lines = (snapshot.editor?.value ?? snapshot.disk!.value.toString()).split('\n');
		const start = offset > 0 ? offset - 1 : 0;
		const end = limit ? start + limit : lines.length;
		const selectedLines = lines.slice(start, end);
		if (!snapshot.editor && !redirect) {
			try { progress?.({ phase: 'lines', count: selectedLines.length }); } catch { /* Optional observer. */ }
		}
		const text = (this._roots().length > 1 ? selected.label + '\n' : '') + selectedLines.map((line: string, i: number) => String(start + i + 1).padStart(4, ' ') + '| ' + line).join('\n');
		return snapshot.editor ? { text, editorOnly: true } : text;
	}

	private async _writeFile(input: Record<string, unknown>, audit?: RecordAudit, workflow?: WorkflowInvocation): Promise<string | EditorToolResult> {
		return this._changeFile(input.path as string, { kind: 'write', content: input.content as string }, audit, undefined, workflow);
	}

	private async _notebook(tool: 'NotebookRead' | 'NotebookEdit', input: Record<string, unknown>, audit?: RecordAudit): Promise<string | EditorToolResult> {
		const host = this.fileEdits;
		const control = this.turn?.control;
		const notebooks = this.notebooks;
		if (!host?.openNotebook || !notebooks || !control || !this.turn?.sessionId || !this.turn.requestId || !this._roots().length
			|| this._roots().some(root => root.scheme !== 'file' || root.authority)) {
			throw new StudioFileDenied('仅受信任本地项目的主会话可以处理笔记本。');
		}
		const request = notebookRequest(tool, { ...input });
		const rule = getToolRule(this.configurationService, tool);
		const readRule = getToolRule(this.configurationService, 'NotebookRead');
		const revision = control.revision;
		const interrupt = control.interruptSignal;
		const signal = this.abortSignal ? AbortSignal.any([this.abortSignal, interrupt]) : interrupt;
		const check = () => {
			this.abortSignal?.throwIfAborted();
			if (interrupt.aborted || !this._workspaceCurrent() || control.denial(tool, revision)
				|| rule !== getToolRule(this.configurationService, tool) || readRule !== getToolRule(this.configurationService, 'NotebookRead')) {
				throw new StudioFileDenied('任务、工作区或笔记本权限已变化，请重新核对。');
			}
		};
		check();
		const selected = await this._selectFile(request.path, 'existing');
		const { uri } = selected;
		const key = fileKey(uri);
		if (!isNotebookPath(uri.fsPath)) { throw new StudioFileDenied('目标不是 .ipynb 文件。'); }
		const read = async () => {
			check();
			if (await this._resolvePath(selected.path) !== uri.fsPath) { throw new StudioFileChanged(); }
			check();
			const disk = await this._readChecked(uri, false, tool === 'NotebookRead' ? audit : undefined);
			check();
			return disk;
		};
		try {
			check();
			if (hasKey(request, { offset: true })) {
				if (rule === 'confirm') { await this._confirmTool(tool, { ...request, path: uri.fsPath }, audit, uri.fsPath); }
				else { audit?.('approved', 'policy', uri.fsPath); }
				const disk = await read();
				const aliases = await this._aliases(uri);
				check();
				const page = await notebooks.read(key, () => host.openNotebook!(uri, aliases, disk, signal), disk, request, revision, check);
				const text = JSON.stringify(page);
				return page.dirty ? { text, editorOnly: true } : text;
			}
			const { edit } = request;
			const { disk, proposal } = await notebooks.prepare(key, read, edit, revision);
			check();
			audit?.('requested', 'review');
			const approved = await host.review(proposal.review, signal);
			check();
			if (!approved) { throw new StudioFileDenied('已拒绝此次单元格修改，笔记本保持原样。'); }
			audit?.('approved', 'review', uri.fsPath);
			return await this.mutations.run(signal, async () => {
				const latest = await read();
				if (!sameFileVersion({ disk }, { disk: latest })) { throw new StudioFileChanged(); }
				const roots = await this._verifiedRoots();
				check();
				audit?.('started', undefined, uri.fsPath);
				const { hunk, editor } = await proposal.apply(latest, roots, check, signal);
				notebooks.committed(key);
				this._registerChange(hunk, { disk, editor }, audit);
				this.history.forget(uri.toString());
				this.history.identities.set(uri.toString(), hunk.fileIdentity);
				const action = edit.operation === 'delete' ? '已删除单元格' : edit.operation === 'insert' ? '已插入单元格' : '已更新单元格';
				const text = action + ' · ' + selected.label + '。未执行单元格。';
				return hunk.editorModel ? { text: text + '已应用到编辑器，尚未保存。', editorOnly: true as const } : text;
			});
		} catch (error) {
			if (error instanceof StudioFileChanged || toFileOperationResult(error) === FileOperationResult.FILE_MODIFIED_SINCE) {
				throw new ToolFailure('笔记本版本或单元格身份已变化，请先用 NotebookRead 重新读取目标。');
			}
			if (error instanceof StudioFileDenied || error instanceof ToolFailure || error instanceof ExpectedError || this.abortSignal?.aborted) { throw error; }
			if (interrupt.aborted || isCancellationError(error)) { throw new ToolFailure('笔记本操作已取消。', 'cancelled'); }
			// A serializer failure can contain arbitrary notebook source or output.
			throw new ToolFailure('无法处理笔记本，请检查文件格式和编辑器状态。');
		}
	}

	/** Bind named instructions before sending anything to the model. Do not
	 * derive permission from a model prompt, attachment, tool input or history. */
	async prepareNamedDeletions(text: string): Promise<void> {
		if (this.cwdOverride || !this.fileEdits?.useNative || !this._roots().length || getToolRule(this.configurationService, 'delete_file') === 'deny'
			|| this.turn?.control && !this.turn.control.permits('delete_file')) { return; }
		for (const path of namedDeletionTargets(text)) {
			if (this.turn?.control?.interruptSignal.aborted) { break; }
			try {
				const { uri, file } = await this._deletionTarget(path, false);
				this.history.namedDeletions.set(uri.toString(), file.native);
			} catch {
				this.abortSignal?.throwIfAborted();
				// No verified version means no implicit approval.
			}
		}
	}

	private async _deletionTarget(path: string, interactive = true) {
		if (!this.fileEdits?.useNative || this.cwdOverride || !isSourceTarget(path)) { throw new StudioFileDenied('仅支持按工作区相对路径删除明确的普通源文件。'); }
		const roots = await this._verifiedRoots();
		const selected = await this._selectFile(path, 'existing', interactive);
		protectRuleFile(selected.uri.fsPath);
		const { uri } = selected;
		if (selected.relativePath && path !== selected.relativePath && path !== selected.label) {
			throw new StudioFileDenied('删除路径与核对的项目文件不一致，请提供明确路径。');
		}
		const root = roots.find(root => extUri.isEqualOrParent(uri, root));
		if (!root || !extUri.isEqual(uri, URI.joinPath(root, selected.relativePath ?? path))) { throw new StudioFileDenied('删除目标包含链接或别名，未删除文件。'); }
		const aliases = await this._aliases(uri);
		const snapshot = await this._snapshot(uri, aliases, 'existing');
		if (snapshot.editor || this.fileEdits.isDirty(uri, aliases)) { throw new StudioFileDenied('文件有未保存编辑，未删除文件。'); }
		const file = snapshot.disk;
		if (!file?.native || file.value.toString().includes('\0') || !VSBuffer.fromString(file.value.toString()).equals(file.value)) {
			throw new StudioFileDenied('无法验证文件版本或安全保留原文，未删除文件。');
		}
		return { roots, root, uri, aliases, label: selected.label, file: { value: file.value, native: file.native } };
	}

	private async _deleteFile(path: unknown, toolCallId?: string, audit?: RecordAudit): Promise<string> {
		const control = this.turn?.control;
		const { abortSignal, fileEdits } = this;
		if (!toolCallId || !control || typeof path !== 'string' || !abortSignal || !fileEdits?.useNative) {
			throw new StudioFileDenied('当前环境无法验证删除请求。');
		}
		const interrupt = control.interruptSignal;
		const rule = getToolRule(this.configurationService, 'delete_file');
		const { root, uri, file } = await this._deletionTarget(path);
		const key = uri.toString();
		if (this.history.requestedDeletions.has(key)) { throw new StudioFileDenied('本轮已经处理过此文件的删除请求。'); }
		this.history.requestedDeletions.add(key);
		const named = this.history.namedDeletions.get(key);
		const expected = named ?? this.history.snapshots.get(key)?.disk?.native;
		if (expected && (expected.identity !== file.native.identity || expected.version !== file.native.version)) {
			throw new StudioFileDenied('删除目标自上次核对后已变化，请重新确认。');
		}
		const decision = resolveConfiguredToolPolicy(this.configurationService, 'delete_file', {
			readOnly: control.snapshot.readOnly, verifiedExistence: 'present',
			required: named && !control.revision && !this.turn?.privateTeamTask ? 'allow' : 'confirm',
		});
		if (decision === 'deny' || interrupt.aborted) { throw new StudioFileDenied('当前任务不允许删除文件。'); }
		if (decision === 'confirm') {
			if (!this.turn?.approveDelete) { throw new StudioFileDenied('删除未获确认，文件保持原样。'); }
			audit?.('requested', 'user');
			const approved = await this.turn.approveDelete(toolCallId, { path: uri.fsPath, root: root.fsPath, bytes: file.value.byteLength,
				...(this.turn.teamRequester && { teamRequester: this.turn.teamRequester }) },
				AbortSignal.any([abortSignal, interrupt]));
			if (approved) { audit?.('approved', 'user', uri.fsPath); }
			abortSignal.throwIfAborted();
			if (interrupt.aborted) { throw new StudioFileDenied('原确认已失效，未删除文件。'); }
			if (!approved) { throw new StudioFileDenied('删除未获确认，文件保持原样。'); }
		} else {
			audit?.('approved', 'explicit', uri.fsPath);
		}
		const label = await this.mutations.run(abortSignal, async () => {
			const latest = await this._deletionTarget(path, false);
			abortSignal.throwIfAborted();
			if (!control.permits('delete_file') || rule !== getToolRule(this.configurationService, 'delete_file') || interrupt.aborted || !extUri.isEqual(latest.uri, uri) || !sameFileVersion({ disk: file }, { disk: latest.file })
				|| fileEdits.isDirty(uri, latest.aliases)) {
				throw new StudioFileDenied('确认已失效或文件已变化，未删除文件。');
			}
			const hunk = appliedFileHunk(uri.fsPath, file.value.toString(), '', { kind: 'write', content: '' }, false);
			hunk.kind = 'delete';
			const removed = await nativeFileOperation(latest.roots, uri, abortSignal, { remove: file.native },
				() => audit?.('started', undefined, uri.fsPath));
			if (!removed?.value.equals(file.value)) { throw new Error('移除结果与已核对版本不一致，请检查 ' + path); }
			// Only allow undo back into this same missing name under the observed parent.
			try { hunk.restoreParent = await nativeFileOperation(latest.roots, uri, undefined, 'probeParent'); }
			catch { /* Keep the review record even when another file already occupies the name. */ }
			this.history.forget(key);
			this.history.identities.set(key, file.native.identity);
			try { this._registerChange(hunk, { disk: file }, audit); }
			catch (error) {
				if (!hunk.restoreParent) { throw new Error('已删除文件但未能登记恢复记录，请检查 ' + uri.fsPath); }
				await nativeFileOperation(latest.roots, uri, undefined, { expected: { create: true, parentIdentity: hunk.restoreParent }, bytes: file.value.buffer });
				throw error;
			}
			this.history.teamDrafts.delete(fileKey(uri));
			return latest.label;
		});
		try { await this.indexService.removeFile(uri.fsPath); }
		catch { this.logService.warn('[ToolExecutor] Failed to remove file from index'); }
		return '已删除 ' + label;
	}

	private async _editFile(input: Record<string, unknown>, audit?: RecordAudit, workflow?: WorkflowInvocation): Promise<string | EditorToolResult> {
		if (!input.old_string) { throw new ToolFailure('Error: old_string must not be empty'); }
		return this._changeFile(input.path as string, { kind: 'edit', oldText: input.old_string as string, replacement: input.new_string as string, all: !!input.replace_all }, audit, undefined, workflow);
	}

	private async _changeFile(path: string, operation: FileProposal, audit?: RecordAudit, output?: CommandOutput & { check: () => void }, workflow?: WorkflowInvocation): Promise<string | EditorToolResult> {
		const create = operation.kind === 'write';
		const tool = create ? 'write_file' : 'edit_file';
		const rule = getToolRule(this.configurationService, tool);
		const interrupt = this.turn?.control?.interruptSignal;
		const check = () => {
			this.abortSignal?.throwIfAborted();
			if (interrupt?.aborted) { throw new StudioFileDenied('任务已暂停，原差异确认已失效，未修改文件。'); }
			if (rule !== getToolRule(this.configurationService, tool) || this.turn?.control && !this.turn.control.permits(tool)) {
				throw new StudioFileDenied('文件权限已变化，未修改文件。');
			}
			if (workflow && !create && (workflow.readRule !== getToolRule(this.configurationService, 'read_file') || !this.turn?.control?.permits('read_file'))) {
				throw new StudioFileDenied('读取权限已变化，未修改文件。');
			}
			output?.check();
		};
		const access = create ? 'write' : 'existing';
		const selected = output?.selected ?? await this._selectFile(path, access);
		protectRuleFile(selected.uri.fsPath);
		const { uri } = selected;
		if (isNotebookPath(uri.fsPath)) { throw new StudioFileDenied('请通过 NotebookRead 和 NotebookEdit 编辑笔记本单元格。'); }
		path = selected.path;
		const key = uri.toString();
		const aliases = await this._aliases(uri);
		const observed = this.mutations.revision;
		const snapshot = async () => {
			const state = await this._snapshot(uri, aliases, access, undefined, !!workflow && create);
			if (workflow && state.editor) { throw new StudioFileDenied(workflow.message = '请先保存编辑器中的修改。'); }
			if (output) {
				output.check();
				if (!sameFileVersion(output.initial, state)) { throw new StudioFileDenied('目标文件已变化，未保存命令输出。'); }
			}
			if (state.disk && (selected.exists === false || this.history.missing.has(fileKey(uri)))) {
				throw new StudioFileDenied(fileAlreadyExistsMessage);
			}
			return state;
		};
		let current = await snapshot();
		if (selected.exists !== undefined && selected.exists !== !!current.disk) {
			throw new StudioFileDenied('选定路径的存在状态已经变化，请重新选择。');
		}
		const seen = this.history.snapshots.get(key);
		if (workflow && !create && (!seen || !workflow.read || seen.disk?.value !== workflow.read || !sameFileVersion(seen, current))) {
			throw new StudioFileDenied(workflow.message = '文件与前置读取记录不一致，未修改文件。');
		}
		// Output is an exact capture, never merge it into an older read.
		const source = output?.initial ?? seen;
		const base = source?.editor?.value ?? source?.disk?.value.toString()
			?? (!create ? current.editor?.value : undefined) ?? current.disk?.value.toString() ?? '';
		const proposed = proposeFileText(base, operation);
		if (proposed === undefined) { throw new ToolFailure('Error: old_string not found in ' + path); }
		if (workflow && VSBuffer.fromString(proposed).byteLength > nativeFileLimit) {
			throw new StudioFileDenied(workflow.message = '修改后的文件过大，无法在恢复时核对。');
		}
		let refresh = !!seen && !sameFileVersion(seen, current);
		if (refresh || current.editor) { this.history.review.add(key); }
		const identity = current.disk?.native?.identity ?? current.parentIdentity;
		const existed = !!current.disk;
		while (true) {
			check();
			if ((current.disk?.native?.identity ?? current.parentIdentity) !== identity || !!current.disk !== existed || await this._resolvePath(path, create) !== uri.fsPath) {
				throw new StudioFileDenied('目标文件已被替换或移除，请重新核对。');
			}
			const before = current.editor?.value ?? current.disk?.value.toString() ?? '';
			let after = rebaseEdit(base, proposed, before);
			if (after === undefined) {
				this.history.review.add(key);
				throw new ToolFailure('文件已有其他修改，无法安全合并。请重新读取 ' + path + '，保留用户改动后重新提交建议，等待差异确认。');
			}
			if (current.editor) { after = after.replace(/\r\n|\r|\n/g, current.editor.eol); }
			if (current.disk && after === before) { return '文件内容已一致，未修改 ' + path; }
			const decision = resolveConfiguredToolPolicy(this.configurationService, tool, {
				readOnly: this.turn?.control?.snapshot.readOnly,
				verifiedExistence: current.disk || current.editor ? 'present' : 'absent',
				required: workflow || this.turn?.privateTeamTask || this.history.review.has(key) ? 'confirm' : 'allow',
			});
			if (decision === 'deny') { throw new StudioFileDenied('当前策略不允许修改此文件。'); }
			if (decision === 'confirm') {
				if (!this.fileEdits) { throw new StudioFileDenied('文件已有新版本，当前环境无法确认差异，未写入。'); }
				const reviewSignal = interrupt && this.abortSignal ? AbortSignal.any([interrupt, this.abortSignal]) : interrupt ?? this.abortSignal;
				audit?.('requested', 'review');
				const reviewed = current;
				const review = { uri: current.editor?.uri ?? uri, before, after, dirty: !!current.editor, refreshed: refresh,
					...(this.turn?.teamRequester && { teamRequester: this.turn.teamRequester }),
					// Workflow and command-output approvals bind to the original input only.
					source: workflow || output ? undefined : {
						resources: [uri, ...aliases, ...(current.editor ? [current.editor.uri] : [])],
						validate: async () => {
							check();
							const latest = await snapshot();
							check();
							if (!sameFileVersion(reviewed, latest)) { throw new StudioFileChanged(); }
						},
					},
				};
				let expired = false;
				const show = async () => {
					try { return await this.fileEdits!.review(review, reviewSignal); }
					catch (error) {
						if (!review.source || !(error instanceof StudioFileChanged)) { throw error; }
						expired = true;
						return false;
					}
				};
				const approved = this.turn?.background ? await this.turn.background.onReview(review.uri.fsPath, show, reviewSignal) : await show();
				this.abortSignal?.throwIfAborted();
				if (interrupt?.aborted) { throw new StudioFileDenied('任务已暂停，原差异确认已失效，未修改文件。'); }
				if (expired) {
					check();
					this.history.review.add(key);
					current = await snapshot();
					refresh = true;
					continue;
				}
				if (!approved) { throw new StudioFileDenied('用户拒绝了此次修改，文件保持原样。'); }
				audit?.('approved', 'review', uri.fsPath);
			} else if (!output) {
				audit?.('approved', 'policy', uri.fsPath);
			}
			try {
				const result = await this.mutations.run<string | EditorToolResult | undefined>(this.abortSignal, async () => {
					// An earlier commit may have landed during review or while this
					// proposal was waiting. Rebase and ask outside the queue.
					if (decision === 'confirm' || observed !== this.mutations.revision) {
						check();
						const latest = await snapshot();
						if (!sameFileVersion(current, latest)) {
							if (workflow) { throw new StudioFileDenied(workflow.message = '审批期间文件已变化，未应用修改。'); }
							this.history.review.add(key);
							current = latest;
							refresh = true;
							return undefined;
						}
						current = latest;
					}
					if (await this._resolvePath(path, create) !== uri.fsPath) { throw new StudioFileDenied('文件指向已变化，未应用修改。'); }
					const hunk = appliedFileHunk(uri.fsPath, before, after, operation, !current.disk);
					if (output) { hunk.origin = 'command'; }
					const draft = current.editor && (this.turn?.memberSender || this.turn?.team?.length)
						? { uri, aliases: [...aliases, current.editor.uri], digest: await artifactDigest(VSBuffer.fromString(after)) } : undefined;
					await this._assertCurrentPath(uri, !current.disk);
					check();
					if (current.editor) {
						if (!current.editor.isCurrent()) { throw new StudioFileChanged(); }
						hunk.editorModel = current.editor.id;
						hunk.fileIdentity = current.disk?.native?.identity;
						audit?.('started', undefined, uri.fsPath);
						const restore = current.editor.apply(after);
						try { this._registerChange(hunk, current, audit); }
						catch (error) { restore?.(); throw error; }
						this.history.identities.set(key, current.disk?.native?.identity);
						this.history.forget(key);
						if (draft) { this.history.teamDrafts.set(fileKey(uri), draft); }
						this.history.missing.delete(fileKey(uri));
						return { text: '已应用到编辑器，尚未保存到磁盘：' + selected.label, editorOnly: true };
					}
					if (this.fileEdits?.isDirty(uri, aliases)) { throw new StudioFileChanged(); }
					if (workflow) {
						await workflow.intent(after);
						check();
						if (!sameFileVersion(current, await snapshot())) { throw new StudioFileDenied(workflow.message = '文件已变化，未应用修改。'); }
						await this._assertCurrentPath(uri, !current.disk);
						check();
						if (this.fileEdits?.isDirty(uri, aliases)) { throw new StudioFileDenied(workflow.message = '编辑器中已有新的修改。'); }
					}
					const committed = await this._applyFileChange(uri, current, after, hunk, aliases, audit, check, workflow);
					if (workflow) { workflow.committed = { hunkId: hunk.id, bytes: committed.value }; }
					this.history.review.delete(key);
					this.history.store(key, { disk: committed });
					this.history.teamDrafts.delete(fileKey(uri));
					// Capture the committed bytes inside the mutation queue. A re-read can already
					// point at a later version. An unavailable archive must not undo this write.
					if (!this.cwdOverride && audit?.toolCallId && this.turn?.artifacts) {
						try {
							audit.delivery = await this.turn.artifacts.file(audit.toolCallId, hunk, output ? 'command' : create ? 'write' : 'edit', committed.value);
						} catch { audit.delivery = { artifactIssue: '文件已写入，未能保存产物版本。' }; }
					}
					this.history.missing.delete(fileKey(uri));
					return (output ? '已将命令标准输出写入 ' : create ? 'File written: ' : 'File edited: ') + selected.label;
				});
				if (result === undefined) { continue; }
				if (!this.cwdOverride && typeof result === 'string') {
					try { await this.indexService.indexFile(uri.fsPath); }
					catch { this.logService.warn('[ToolExecutor] Incremental indexing failed'); }
				}
				return result;
			} catch (error) {
				if (workflow || !(error instanceof StudioFileChanged) && toFileOperationResult(error) !== FileOperationResult.FILE_MODIFIED_SINCE) { throw error; }
				this.history.review.add(key);
				current = await snapshot();
				refresh = true;
			}
		}
	}

	private _registerChange(hunk: DiffHunk, before: { disk?: StudioFileData; editor?: Pick<StudioEditorSnapshot, 'id' | 'value' | 'eol'> }, audit?: RecordAudit): void {
		// A member can repair its own failed write even in an isolated checkout.
		// This local observation does not forward the hunk to the parent.
		this.turn?.onMemberFileChange?.();
		// A checkout owned by a delegate is outside the parent review scope.
		// The manager reports its location if it survives the delegate.
		if (this.cwdOverride) { return; }
		hunk.origin ??= this.turn?.delegate ? 'delegate' : 'tool';
		const uri = URI.file(hunk.filePath);
		const identity = isWindows ? extUriIgnorePathCase : extUri;
		const root = this._roots().filter(root => identity.isEqualOrParent(uri, root)).sort((a, b) => b.path.length - a.path.length)[0];
		if (root) {
			hunk.workspaceRoot = root.fsPath;
			hunk.relativePath = identity.relativePath(root, uri);
		}
		this.diffStore.addGroup({ id: generateUuid(), chatMessageId: this.turn?.requestId ?? '', sessionId: this.turn?.sessionId, hunks: [hunk], createdAt: Date.now() });
		this.diffStore.taskHistory.record(this.turn?.sessionId, this.turn?.requestId, hunk, before.disk?.value, before.editor);
		audit?.('committed', undefined, hunk.filePath, hunk.id);
		this.turn?.onCommittedEdit?.(hunk, audit?.toolCallId);
	}

	private async _applyFileChange(uri: URI, { disk: original, parentIdentity }: EditBase, text: string, hunk: DiffHunk, aliases: readonly URI[], audit?: RecordAudit, check?: () => void, workflow?: WorkflowInvocation): Promise<StudioFileData> {
		const updated = VSBuffer.fromString(text);
		const start = () => {
			if (workflow) { workflow.dispatched = true; }
			audit?.('started', undefined, uri.fsPath);
		};
		if (this.fileEdits?.useNative) {
			const roots = await this._verifiedRoots();
			if (original ? !original.native : !parentIdentity) { throw new StudioFileDenied('文件或父目录缺少已核对的版本，未写入。'); }
			if (this.fileEdits.isDirty(uri, aliases)) { throw new StudioFileChanged(); }
			check?.();
			const committed = await nativeFileOperation(roots, uri, this.abortSignal,
				{ expected: original?.native ?? { create: true, parentIdentity }, bytes: updated.buffer }, start).catch(error => {
					if (workflow && (error instanceof StudioFileChanged || error instanceof StudioFileDenied)) { workflow.dispatched = false; }
					throw error;
				});
			if (!committed?.native) { throw new Error('无法确认文件写入结果。'); }
			hunk.fileIdentity = committed.native.identity;
			try { this._registerChange(hunk, { disk: original }, audit); }
			catch (error) {
				if (original) {
					await nativeFileOperation(roots, uri, undefined, { expected: committed.native, bytes: original.value.buffer });
				} else { throw new Error('已创建文件但未能登记审查记录，请核对 ' + uri.fsPath); }
				throw error;
			}
			return committed;
		}
		start();
		const saved = original
			? await this.fileService.writeFile(uri, updated, { etag: original.etag, mtime: original.mtime }).catch(error => {
				if (workflow && toFileOperationResult(error) === FileOperationResult.FILE_MODIFIED_SINCE) { workflow.dispatched = false; }
				throw error;
			})
			: await this.fileService.createFile(uri, updated, { overwrite: false }).catch(error => {
				const code = toFileOperationResult(error);
				if (code === FileOperationResult.FILE_MODIFIED_SINCE || code === FileOperationResult.FILE_MOVE_CONFLICT) {
					if (workflow) { workflow.dispatched = false; }
					throw new StudioFileDenied(fileAlreadyExistsMessage);
				}
				throw error;
			});
		try {
			this.abortSignal?.throwIfAborted();
			this._registerChange(hunk, { disk: original }, audit);
			return { value: updated, etag: saved.etag, mtime: saved.mtime };
		} catch (err) {
			// Move first: pending writes to the public path must not be overwritten
			// just because they have the same length as the agent's last write.
			const recovery = URI.joinPath(uri, '..', '.ai-studio-rollback-' + generateUuid());
			await this.fileService.move(uri, recovery, false);
			try {
				const captured = await this.fileService.readFile(recovery);
				const isOurWrite = captured.value.equals(updated);
				if (isOurWrite && !original) {
					await this.fileService.del(recovery);
				} else {
					if (isOurWrite && original) {
						// Updating the captured inode preserves executable bits and ownership.
						await this.fileService.writeFile(recovery, original.value);
					}
					const ipc = getAIStudioIpcRenderer();
					if (ipc) {
						await ipc.invoke('vscode:ai-studio:restoreRollback', recovery.fsPath, uri.fsPath);
						await this.fileService.del(recovery);
					} else {
						await this.fileService.move(recovery, uri, false);
					}
				}
			} catch (recoveryError) {
				throw new Error('Recovery file: ' + recovery.fsPath + '. Could not restore: ' + recoveryError + '. Original error: ' + err);
			}
			throw err;
		}
	}

	private async _searchContent(input: Record<string, unknown>): Promise<string> {
		const pattern = input.pattern as string;
		if (this.cwdOverride || this.turn?.control?.snapshot.readOnly || this.turn?.control?.projectRoot) {
			// Keep scoped searches local. A workspace-wide semantic index can
			// include entries from another project with identical relative paths.
			const cwd = await this._resolvePath(this.cwdOverride ?? this._getCwd());
			this._checkNestedProject([URI.file(cwd)]);
			const result = await this._spawn('rg', ['--no-config', '--no-follow', '--line-number', '--fixed-strings', ...RG_SENSITIVE_EXCLUDES, '--', pattern, '.'], cwd, 15000, 5 * 1024 * 1024);
			if (result.exitCode === 1) { return 'No matches.'; }
			if (result.exitCode !== 0) { throw new ToolFailure('Search error: ' + result.stderr); }
			return result.stdout;
		}
		try {
			const results = await this.indexService.search(pattern, 10, this.abortSignal, undefined, 'local');
			const safeResults: typeof results = [];
			for (const result of results) {
				if (result.resource && result.resource.scheme !== 'file') { continue; }
				try { await this._resolvePath(result.filePath); safeResults.push(result); }
				catch (error) { if (this.abortSignal?.aborted) { throw error; } }
			}
			if (!safeResults.length) { return 'No results for "' + pattern + '".'; }
			return safeResults.map(r => r.filePath + ':' + r.startLine + '\n' + r.content).join('\n---\n');
		} catch (err) { throw new ToolFailure('Search error: ' + (err instanceof Error ? err.message : String(err))); }
	}

	private async _searchPattern(input: Record<string, unknown>): Promise<string> {
		const words = parseSimpleArgs(input.rg_args as string);
		if (!words) { throw new ToolFailure('Error: ripgrep arguments contain unsupported shell syntax.'); }
		const options = ['--no-config'];
		const operands: string[] = [];
		let explicitPattern = false;
		let endOfOptions = false;
		for (let i = 0; i < words.length; i++) {
			const word = words[i];
			if (endOfOptions || !word.startsWith('-')) { operands.push(word); continue; }
			if (word === '--') { endOfOptions = true; continue; }
			if (/^-[ilnsSHvFwxoc]+$/.test(word) || /^--(?:line-number|files-with-matches|count|count-matches|fixed-strings|ignore-case|smart-case|case-sensitive|word-regexp|line-regexp|hidden|multiline|no-heading|with-filename|only-matching|invert-match)$/.test(word)) {
				options.push(word);
				continue;
			}
			// Accept only options that describe a search. Flags such as --file and --pre
			// would read arbitrary files or execute an external program.
			const option = /^(--(?:regexp|glob|iglob|type|type-not|max-count|context|before-context|after-context)|-[egtTmCAB])(?:=(.*))?$/.exec(word);
			if (!option) { throw new ToolFailure('Error: unsupported ripgrep option: ' + word); }
			const value = option[2] ?? words[++i];
			if (value === undefined) { throw new ToolFailure('Error: missing value for ' + option[1]); }
			options.push((RG_SHORT_OPTIONS[option[1]] ?? option[1]) + '=' + value);
			if (option[1] === '-e' || option[1] === '--regexp') { explicitPattern = true; }
		}
		if (!explicitPattern) {
			const pattern = operands.shift();
			if (pattern === undefined) { throw new ToolFailure('Error: a search pattern is required.'); }
			options.push('--regexp=' + pattern);
		}
		const roots = this._roots();
		if (!roots.length) { throw new ToolFailure('Error: no workspace folder is open.'); }
		const output: string[] = [];
		for (const root of roots) {
			const cwd = await this._resolvePath(root.fsPath);
			this._checkNestedProject([URI.file(cwd)]);
			const paths: string[] = [];
			for (const operand of operands) {
				this._checkQualifier(operand);
				const path = resolve(root.fsPath, operand);
				if (this._contains(root, path)) { paths.push(await this._resolvePath(path)); }
				else if (!isAbsolute(operand) || !roots.some(other => this._contains(other, path))) {
					throw new ToolFailure('Error: path is outside the workspace: ' + operand);
				}
			}
			if (operands.length && !paths.length) { continue; }
			// Put exclusions after caller globs so a positive glob cannot override them.
			const result = await this._spawn('rg', [...options, '--no-follow', ...RG_SENSITIVE_EXCLUDES, '--', ...(paths.length ? paths : ['.'])], cwd, 15_000, 5 * 1024 * 1024);
			if (result.exitCode !== 0 && result.exitCode !== 1) { throw new ToolFailure('Search error: ' + result.stderr); }
			const text = result.stdout.trim();
			if (text) { output.push(roots.length > 1 ? root.fsPath + ':\n' + text : text); }
		}
		return output.join('\n').split('\n').slice(0, 100).join('\n') || 'No matches found.';
	}

	private async _searchFiles(input: Record<string, unknown>): Promise<string> {
		const pattern = input.pattern as string;
		const roots = this._roots();
		if (!roots.length) { throw new ToolFailure('Error: no workspace folder is open.'); }
		const files: string[] = [];
		for (const root of roots) {
			const canonicalRoot = URI.file(await this._resolvePath(root.fsPath));
			this._checkNestedProject([canonicalRoot]);
			let paths: string[];
			try {
				const result = await this._spawn('rg', ['--no-config', '--no-follow', '--files', '--glob=' + pattern, ...RG_SENSITIVE_EXCLUDES], canonicalRoot.fsPath, 10_000, 5 * 1024 * 1024);
				if (result.exitCode < 0) { throw new Error(result.stderr); }
				paths = result.stdout.trim().split('\n').filter(Boolean);
			} catch (err) {
				if (this.abortSignal?.aborted) { throw err; }
				paths = await this._walkFiles(canonicalRoot, pattern);
			}
			for (const path of paths) {
				files.push(roots.length === 1 ? path : resolve(root.fsPath, path));
				if (files.length === 50) { return files.join('\n'); }
			}
		}
		return files.length ? files.join('\n') : 'No files matching "' + pattern + '".';
	}

	private async _walkFiles(root: URI, pattern: string): Promise<string[]> {
		const files: string[] = [];
		const excluded = new Set(['.git', 'node_modules', '.ai-studio', 'out', 'dist', '.build']);
		const pending = [root];
		const match = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
		while (pending.length && files.length < 50) {
			this.abortSignal?.throwIfAborted();
			const dir = pending.pop()!;
			const children = (await this.fileService.resolve(dir)).children;
			for (const child of children ?? []) {
				if (child.isSymbolicLink || isSensitiveFile(child.resource.fsPath)) { continue; }
				if (child.isDirectory) {
					if (!excluded.has(child.name)) { pending.push(child.resource); }
				} else if (match.test(child.name)) { files.push(child.resource.fsPath); }
			}
		}
		return files;
	}

	/**
	 * Watcher events are hints only. They can include user edits or miss writes,
	 * and must never create a snapshot or authorize reverting a path.
	 */
	private async _unverifiedCommand(run: () => Promise<AIStudioCommandResult>): Promise<AIStudioCommandResult> {
		const { sessionId, requestId } = this.turn ?? {};
		// A separate cwd alone cannot confine an unsandboxed process. Observe
		// changes in the original workspace without assigning them to the task.
		if (!requestId || this.cwdOverride && getUserAIConfiguration<string>(this.configurationService, 'ai.commandSandbox', 'required') !== 'off') { return run(); }
		const note = (message: string) => this.diffStore.taskHistory.markUnverified(sessionId, requestId, message);
		note(this.cwdOverride ? '隔离子任务在沙箱外运行了命令，无法逐项核实原工作区的变化。' : '命令可能写入其他文件，无法逐项核实归属。');
		const identity = isWindows ? extUriIgnorePathCase : extUri;
		const project = this.turn?.control?.projectRoot;
		const roots = this.workspaceContextService.getWorkspace().folders;
		const folders = roots.filter(f => !project || extUri.isEqual(f.uri, project)).sort((a, b) => b.uri.path.length - a.uri.path.length);
		const names = new Map(folders.map(folder => [folder, changeRootLabel(folder, roots)]));
		const observed = new Set<string>();
		const listener = this.fileService.onDidFilesChange(event => {
			for (const paths of [event.rawAdded, event.rawDeleted, event.rawUpdated]) {
				for (const uri of paths) {
					if (observed.size >= 12) { return; }
					if (uri.scheme !== 'file' || isSensitiveFile(uri.fsPath)) { continue; }
					const folder = folders.find(f => identity.isEqualOrParent(uri, f.uri));
					if (!folder) { continue; }
					const path = identity.relativePath(folder.uri, uri);
					if (!path || path.split('/').some(part => /^(?:\.git|\.ai-studio|node_modules|\.\.)$/i.test(part))) { continue; }
					const label = names.get(folder) + ' / ' + path;
					if (label.length <= 448 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(label)) { observed.add(label); }
				}
			}
		});
		try {
			return await run();
		} finally {
			// The desktop watcher batches rapid changes. Bound the wait even if it
			// never reports an event, and never keep observing during the next tool.
			if (!this.abortSignal?.aborted && observed.size < 12) { await wait(250); }
			listener.dispose();
			for (const path of observed) { note('命令期间观察到变化，归属待核实 · ' + path); }
		}
	}

	private async _prepareCommandOutput(path: unknown): Promise<CommandOutput> {
		const invalid = (name: string) => !name || name !== name.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)
			|| name.split(/[\\/]/).some(part => /^(?:\.\.|\.git|\.ai-studio)$/i.test(part))
			|| isSensitiveFile(name) || isBinaryFile(name) || isImageFile(name) || isPdfFile(name) || isNotebookPath(name);
		if (typeof path !== 'string' || invalid(path)) { throw new StudioFileDenied('请指定工作区内的普通文本文件。'); }
		const selected = await this._selectFile(path, 'write');
		protectRuleFile(selected.uri.fsPath);
		const { uri } = selected;
		const roots = await this._verifiedRoots();
		const root = roots.filter(r => this._contains(r, uri.fsPath)).sort((a, b) => b.path.length - a.path.length)[0];
		if (!root || extUri.isEqual(root, uri) || invalid(uri.fsPath)) { throw new StudioFileDenied('标准输出的目标文件不可用。'); }
		const initial = await this._snapshot(uri, await this._aliases(uri), 'write');
		if (selected.exists !== undefined && selected.exists !== !!initial.disk || initial.disk && this.history.missing.has(fileKey(uri))) {
			throw new StudioFileDenied('目标文件已变化，命令未运行。');
		}
		if (initial.disk) {
			const bytes = initial.disk.value.buffer;
			try {
				if (bytes.includes(0)) { throw new Error(); }
				new TextDecoder('utf-8', { fatal: true }).decode(bytes);
			} catch { throw new StudioFileDenied('目标文件不是 UTF-8 文本，命令未运行。'); }
		}
		return { selected, initial, cwd: root.fsPath };
	}

	/** A test reads disk, even when the last approved change only reached
	 * the editor. A clean editor alone may also mean "discard changes". */
	private async _checkTeamDrafts(cwd: string): Promise<void> {
		const root = URI.file(cwd);
		const drafts = [...this.history.teamDrafts.values()].filter(item => this._contains(root, item.uri.fsPath));
		if (!drafts.length) { return; }
		const checkPermissions = () => {
			this.abortSignal?.throwIfAborted();
			if (this.turn?.control && !this.turn.control.permits('read_file') || resolveConfiguredToolPolicy(this.configurationService, 'read_file') !== 'allow') {
				throw new ToolFailure('测试未运行 · 读取权限不足，无法核对本轮改动的磁盘版本。', 'denied', 'studio.commandNotRun');
			}
		};
		const checkEditors = () => {
			if (drafts.some(item => this.fileEdits?.isDirty(item.uri, item.aliases))) {
				throw new ToolFailure('测试未运行 · 本轮有未保存的团队改动，请保存后再验证。', 'error', 'studio.commandNotRun');
			}
		};
		checkEditors();
		for (const item of drafts) {
			checkPermissions();
			const actual = await this._readChecked(item.uri).then(file => artifactDigest(file.value), () => undefined);
			if (actual !== item.digest) {
				throw new ToolFailure('测试未运行 · 无法确认磁盘版本与本轮编辑一致，请核对后再验证。', 'error', 'studio.commandNotRun');
			}
		}
		checkPermissions();
		checkEditors();
	}

	private async _runCommand(input: Record<string, unknown>, approve?: CommandApprovalHandler, audit?: RecordAudit, record?: RecordCheck, workflow?: WorkflowInvocation): Promise<string | EditorToolResult> {
		const cmd = input.command as string;
		if (hasShellInjection(cmd)) {
			throw new ToolFailure('[BLOCKED] Command contains potentially unsafe shell constructs: ' + cmd.slice(0, 80), 'denied');
		}
		const timeout = (input.timeout as number) || 120_000;
		const sandbox = getUserAIConfiguration<string>(this.configurationService, 'ai.commandSandbox', 'required');
		if (workflow && (sandbox !== 'required' || Object.keys(input).some(key => key !== 'command'))) {
			throw new StudioFileDenied(workflow.message = '工作流命令需要启用命令沙箱。');
		}
		if (this.turn?.control?.projectRoot) {
			const roots = await this._verifiedRoots();
			this._checkNestedProject(roots);
			if (this.otherProjects.some(other => this._contains(other, roots[0].fsPath)) || this.otherProjects.length && sandbox === 'off') {
				throw new StudioFileDenied('无法将命令限定在所选项目中，未运行命令。');
			}
		}
		const interrupt = this.turn?.control?.interruptSignal;
		const capture = Object.hasOwn(input, 'stdoutFile');
		const writeRule = capture ? getToolRule(this.configurationService, 'write_file') : undefined;
		if (capture && (sandbox !== 'required' || this.cwdOverride || this.turn?.delegate && this.turn.delegate !== 'general-purpose'
			|| writeRule === 'deny' || this.turn?.control && !this.turn.control.permits('write_file'))) {
			throw new StudioFileDenied('保存标准输出需要命令沙箱和工作区文件写入权限。');
		}
		const manager = this.taskManager;
		const task = typeof input.taskId === 'string' ? manager?.get(input.taskId) : undefined;
		const active = () => task && manager?.get(task.id) === task && (task.status === 'pending' || task.status === 'in_progress');
		const checkTask = () => {
			if (input.taskId !== undefined && (!task || !manager || !active() || hasPendingDependencies(task, manager.tasks))) {
				throw new ToolFailure('Command task is missing, closed or waiting for dependencies.', 'denied');
			}
		};
		checkTask();
		const output = capture ? await this._prepareCommandOutput(input.stdoutFile) : undefined;
		const cwd = output?.cwd ?? await this._resolvePath(this._getCwd());
		// A working directory is command scope, not evidence of a target file.
		const target = output?.selected.uri.fsPath;
		const start = () => {
			if (workflow) { workflow.dispatched = true; }
			audit?.('started', undefined, target);
		};
		const fingerprint = task ? await commandFingerprint(cwd, cmd, output?.selected.uri.fsPath) : undefined;

		// Check approval policy
		const approval = getUserAIConfiguration<string>(this.configurationService, 'ai.commandApproval', 'unsafe');
		const rule = getToolRule(this.configurationService, 'run_command');
		const testCommand = isDirectTestCommand(cmd);
		const verifyDrafts = this.turn?.delegate === 'verification' || startsWithTestCommand(cmd);
		const reportExit = (exitCode: number) => {
			// The desktop runner returns -1 when no process exit code is available.
			if ((!capture || this.turn?.memberSender) && Number.isSafeInteger(exitCode) && exitCode >= 0) {
				if (workflow) { workflow.exitCode = exitCode; }
				record?.({ kind: 'command', cwd, sandbox: sandbox === 'off' ? 'off' : 'required', command: cmd, exitCode, test: testCommand, ...(task && { taskId: task.id }) });
			}
		};
		let dispatched = false;
		const checkInterrupted = () => {
			this.abortSignal?.throwIfAborted();
			if (output && (interrupt?.aborted || writeRule !== getToolRule(this.configurationService, 'write_file')
				|| this.turn?.control && !this.turn.control.permits('write_file'))) {
				throw new StudioFileDenied(dispatched ? '授权已变化，未保存命令输出。' : '授权已变化，命令未运行。');
			}
			if (interrupt?.aborted) { throw new ToolFailure('命令未运行，任务已暂停，原审批已失效。', 'denied', 'studio.commandNotRun'); }
			if (this.turn?.control && !this.turn.control.permits('run_command')
				|| rule !== getToolRule(this.configurationService, 'run_command') || approval !== getUserAIConfiguration<string>(this.configurationService, 'ai.commandApproval', 'unsafe')
				|| sandbox !== getUserAIConfiguration<string>(this.configurationService, 'ai.commandSandbox', 'required')
				|| !this._workspaceCurrent()) {
				if (dispatched) { throw new StudioFileDenied('审批设置或工作区已变化，未保存命令输出。'); }
				throw new ToolFailure('命令未运行，审批设置或工作区已变化，请重新提交。', 'denied', 'studio.commandNotRun');
			}
		};
		let approved = false;
		const checkApproval = async () => {
			if (approved) { return; }
			if (!approve) { throw new ToolFailure('[REQUIRES_APPROVAL] Command: ' + cmd, 'denied'); }
			const writeRoots = sandbox === 'off' ? undefined : output ? [] : (await this._verifiedRoots()).map(root => root.fsPath);
			if (verifyDrafts && this.history.teamDrafts.size) { await this._checkTeamDrafts(cwd); }
			checkInterrupted();
			audit?.('requested', 'user');
			const allowed = await approve(cmd, cwd, this.abortSignal, {
				kind: 'command', sandbox: sandbox === 'off' ? 'off' : 'required',
				...(this.turn?.teamRequester && { teamRequester: this.turn.teamRequester }),
				purpose: testCommand ? 'test' : undefined, writeRoots,
				...(output && { stdoutFile: output.selected.uri.fsPath, outputExists: !!(output.initial.disk || output.initial.editor) }),
			});
			if (allowed) { audit?.('approved', 'user', target); }
			checkInterrupted();
			if (!allowed && this.turn?.memberSender) {
				throw new ToolFailure(capture ? '命令未获允许，未生成输出。' : '命令未获允许，未执行。', 'denied', 'studio.commandNotRun');
			}
			if (!allowed) { throw new ToolFailure('Command declined by user.', 'denied'); }
			approved = true;
		};
		const safe = isCommandSafe(cmd);
		const decision = resolveConfiguredToolPolicy(this.configurationService, 'run_command', {
			readOnly: this.turn?.control?.snapshot.readOnly,
			required: workflow || this.turn?.privateTeamTask || output || sandbox === 'off' || approval !== 'none' && (approval !== 'unsafe' || !safe) ? 'confirm' : 'allow',
		});
		if (decision === 'deny') { throw new ToolFailure('当前策略不允许运行命令。', 'denied', 'studio.commandNotRun'); }
		if (decision === 'confirm') { await checkApproval(); }
		else { audit?.('approved', 'policy', target); }
		const clearBlock = () => {
			if (task && active() && taskCommandBlock(task)?.fingerprint === fingerprint) {
				manager?.update(task.id, { metadata: { commandNotRun: undefined } });
			}
		};

		try {
			const result = await this.mutations.run(this.abortSignal, async () => {
				// Approval and queued commands can both outlive the original target.
				if (await this._resolvePath(output?.cwd ?? this._getCwd()) !== cwd) { throw new ToolFailure('Command directory changed while awaiting approval.', 'denied'); }
				checkInterrupted();
				checkTask();
				if (sandbox === 'off') {
					if (verifyDrafts && this.history.teamDrafts.size) {
						await this._checkTeamDrafts(cwd);
						checkInterrupted();
						checkTask();
					}
					dispatched = true;
					return this._unverifiedCommand(() => this._spawn(cmd, [], cwd, timeout, 10 * 1024 * 1024, true, undefined, false, start));
				}
				const roots = await Promise.all(this._roots().map(async root => URI.file(await this._resolvePath(root.fsPath))));
				return withAICommandSandbox(cmd, cwd, roots, this.fileService, this.logService, this.abortSignal, !!output || approval === 'unsafe' && safe,
					async (executable, args, sandboxConfig) => {
						if (output) {
							const { uri, path } = output.selected;
							if (await this._resolvePath(path, true) !== uri.fsPath || !sameFileVersion(output.initial, await this._snapshot(uri, await this._aliases(uri), 'write'))) {
								throw new StudioFileDenied('审批期间目标文件已变化，命令未运行。');
							}
						}
						if (verifyDrafts && this.history.teamDrafts.size) { await this._checkTeamDrafts(cwd); }
						checkInterrupted();
						checkTask();
						if (workflow) {
							await workflow.intent();
							if (await this._resolvePath(this._getCwd()) !== cwd) { throw new StudioFileDenied('命令目录已变化。'); }
							checkInterrupted();
						}
						dispatched = true;
						const run = () => this._spawn(executable, args, cwd, timeout, output ? commandOutputLimit : 10 * 1024 * 1024, false, sandboxConfig, !!output, start);
						return !safe && !output ? this._unverifiedCommand(run) : run();
					}, this.otherProjects);
			});
			clearBlock();
			reportExit(result.exitCode);
			// Saving stdout has a separate review and a separate commit.
			if (output) {
				const check = () => { checkInterrupted(); checkTask(); };
				check();
				if (result.exitCode !== 0) { throw new ToolFailure('命令未成功完成，未保存标准输出（退出码 ' + result.exitCode + '）。'); }
				const bytes = VSBuffer.fromString(result.stdout);
				if (!result.stdout || result.stdoutTruncated || bytes.byteLength > commandOutputLimit || result.stdout.includes('\0') || /[\ud800-\udfff]/u.test(result.stdout)) {
					throw new ToolFailure('标准输出为空、已截断或不是完整文本。只能保存不超过 1 MiB 的 UTF-8 文本，目标未修改。');
				}
				return await this._changeFile(output.selected.path, { kind: 'write', content: result.stdout }, audit, { ...output, check });
			}
			if (result.exitCode === 0) { return result.stdout || '(no output)'; }
			const label = sandbox === 'off' ? 'Command' : 'Sandboxed command';
			throw new ToolFailure(label + ' failed (exit ' + result.exitCode + '): ' + (result.stderr || result.stdout || 'unknown error'));
		} catch (err) {
			this.abortSignal?.throwIfAborted();
			if (err instanceof ToolFailure || err instanceof StudioFileDenied) { throw err; }
			if (err instanceof CommandSandboxUnavailableError && !this.abortSignal?.aborted) {
				const message = testCommand
					? localize('studio.testNotRun', '测试未运行 · {0}', err.message)
					: localize('studio.commandNotRun', '命令未运行 · {0}', err.message);
				const previous = task && taskCommandBlock(task);
				if (task && active() && (!previous || previous.fingerprint === fingerprint)) {
					manager?.update(task.id, { status: 'pending', metadata: { commandNotRun: { message, fingerprint } } });
				}
				throw new ToolFailure(message, 'error', 'studio.commandNotRun');
			}
			throw new ToolFailure('Command error: ' + (err instanceof Error ? err.message : String(err)));
		}
	}

	private async _listDirectory(input: Record<string, unknown>): Promise<string> {
		const fp = await this._resolvePath(input.path as string);
		const stat = await this.fileService.resolve(URI.file(fp));
		await this._assertCurrentPath(URI.file(fp));
		if (!stat.children) { return '(empty) ' + (input.path as string); }
		return stat.children.filter(child => !this.otherProjects.some(other => extUri.isEqual(other, child.resource)))
			.map(c => (c.isDirectory ? '[DIR] ' : '[FILE] ') + c.name).join('\n');
	}

	private async _readLints(input: Record<string, unknown>, record?: RecordCheck): Promise<string> {
		const fp = input.path as string | undefined;
		const resource = fp ? URI.file(await this._resolvePath(fp)) : undefined;
		const local = (uri: URI) => uri.scheme === 'file' && !uri.authority && !uri.query && !uri.fragment
			&& !uri.path.startsWith('//') && isAbsolute(uri.fsPath);
		if (resource && !local(resource)) { throw new StudioFileDenied('当前文件工具仅支持本地工作区。'); }
		const markers = resource ? this.markerService.read({ resource }) : this.markerService.read();
		const lines: string[] = [];
		const items: Extract<ToolCheck, { kind: 'diagnostics' }>['items'][number][] = [];
		let truncated = false;
		for (const marker of markers) {
			// A remote marker can share the exact fsPath of a local file.
			if (!local(marker.resource) || resource && fileKey(resource) !== fileKey(marker.resource)) { continue; }
			let path: string;
			try { path = resource?.fsPath ?? await this._resolvePath(marker.resource.fsPath); }
			catch (error) { if (this.abortSignal?.aborted) { throw error; } continue; }
			if (!local(URI.file(path))) { continue; }
			// Keep the original unabridged single-file tool text. Only the
			// evidence is bounded, and filtered markers do not affect its count.
			if (!resource && lines.length === 50) { truncated = true; break; }
			const severity = marker.severity === MarkerSeverity.Error ? 'error' : marker.severity === MarkerSeverity.Warning ? 'warning' : 'info';
			const label = severity === 'error' ? 'ERROR' : severity === 'warning' ? 'WARN' : 'INFO';
			const location = fp ? fp + ':' + marker.startLineNumber + ':' + marker.startColumn : marker.resource.fsPath + ':' + marker.startLineNumber;
			lines.push('[' + label + '] ' + location + ' ' + marker.message);
			if (record) {
				if (items.length === 50) { truncated = true; continue; }
				if (marker.message.length > 512) { truncated = true; }
				items.push({
					path, line: marker.startLineNumber, column: marker.startColumn, severity,
					message: marker.message.slice(0, 512).toWellFormed(),
					...(marker.source && { source: marker.source }),
				});
			} else if (!resource && lines.length === 50) { break; }
		}
		record?.({ kind: 'diagnostics', ...(resource && { path: resource.fsPath }), items, truncated });
		return lines.length ? lines.join('\n') : fp ? 'No issues for ' + fp : 'No issues workspace-wide.';
	}

	// -- Web tools --------------------------------------------------------------

	private async _webFetch(input: Record<string, unknown>): Promise<string> {
		const url = input.url as string;
		if (!url) { throw new ToolFailure('Error: url is required'); }
		// Basic URL validation
		try { new URL(url); } catch { throw new ToolFailure('Error: invalid URL: ' + url); }
		// Only allow http/https
		if (!url.startsWith('http://') && !url.startsWith('https://')) {
			throw new ToolFailure('Error: only http/https URLs are supported');
		}
		const prompt = (input.prompt as string) || 'Summarize the content';
		try {
			const html = await this._invokeCancellable<string>('vscode:ai-studio:webFetch', { url });
			// Strip HTML tags and return text
			const text = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
				.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
				.replace(/<[^>]+>/g, ' ')
				.replace(/&nbsp;/g, ' ')
				.replace(/&amp;/g, '&')
				.replace(/&lt;/g, '<')
				.replace(/&gt;/g, '>')
				.replace(/&quot;/g, '"')
				.replace(/&#\d+;/g, ' ')
				.replace(/\s+/g, ' ')
				.trim()
				.slice(0, 8000);
			return `## Web Content from ${url}\n\nExtraction prompt: ${prompt}\n\n${text}`;
		} catch (err) {
			throw new ToolFailure('Error fetching URL: ' + (err instanceof Error ? err.message : String(err)));
		}
	}

	private async _webSearch(input: Record<string, unknown>): Promise<string> {
		const text = await this._invokeCancellable<string>('vscode:ai-studio:webSearch', { query: input.query, num_results: input.num_results });
		if (text.startsWith('Error searching:')) { throw new ToolFailure(text); }
		return text;
	}

	// -- Subprocess execution (IPC via vscode sandbox globals) -----------------

	private async _spawn(command: string, args: string[], cwd: string, timeout: number, maxBuffer: number, shell = false, sandboxConfig?: string, requireUtf8 = false, onDispatch?: () => void): Promise<AIStudioCommandResult> {
		return this._invokeCancellable('vscode:ai-studio:exec', { command, args, cwd, timeout, maxBuffer, shell, sandboxConfig, ...(requireUtf8 && { requireUtf8 }) }, onDispatch);
	}

	private async _invokeCancellable<T>(channel: string, options: Record<string, unknown>, onDispatch?: () => void): Promise<T> {
		if (this.abortSignal?.aborted) {
			throw new Error('Tool execution cancelled');
		}
		const ipc = getAIStudioIpcRenderer();
		if (!ipc?.invoke) {
			throw new Error('This tool requires the AI Studio desktop process.');
		}
		const requestId = generateUuid();
		const onAbort = () => {
			void ipc.invoke('vscode:ai-studio:cancelExec', requestId).catch(() => this.logService.warn('[ToolExecutor] Command cancellation failed'));
		};
		this.abortSignal?.addEventListener('abort', onAbort, { once: true });
		try {
			onDispatch?.();
			return await ipc.invoke<T>(channel, { ...options, requestId });
		} finally {
			this.abortSignal?.removeEventListener('abort', onAbort);
		}
	}

	// -- Agent orchestration tools (Phase 2) ----------------------------------

	private async _executeAgentTool(toolName: string, input: Record<string, unknown>, approve?: CommandApprovalHandler, toolCallId?: string): Promise<string> {
		switch (toolName) {
			case 'TaskCreate': {
				if (!this.taskManager) { throw new ToolFailure('Error: TaskManager not available'); }
				try {
					const task = this.taskManager.create(
						input.subject as string,
						input.description as string,
						input.activeForm as string | undefined,
						input.blocks as string[] | undefined,
						input.blockedBy as string[] | undefined,
						input.metadata as Record<string, unknown> | undefined,
					);
					return `Task created: ${task.id} \u2014 "${task.subject}"`;
				} catch (err) {
					throw new ToolFailure(`Error creating task: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			case 'TaskUpdate': {
				if (!this.taskManager) { throw new ToolFailure('Error: TaskManager not available'); }
				try {
					const patch: Parameters<ITaskManager['update']>[1] = {};
					if (input.status !== undefined) { patch.status = input.status as NonNullable<typeof patch.status>; }
					if (input.owner !== undefined) { patch.owner = input.owner as string; }
					if (input.subject !== undefined) { patch.subject = input.subject as string; }
					if (input.description !== undefined) { patch.description = input.description as string; }
					if (input.activeForm !== undefined) { patch.activeForm = input.activeForm as string; }
					if (input.addBlocks !== undefined) { patch.addBlocks = input.addBlocks as string[]; }
					if (input.addBlockedBy !== undefined) { patch.addBlockedBy = input.addBlockedBy as string[]; }
					const updated = this.taskManager.update(input.id as string, patch);
					if (!updated) { throw new ToolFailure(`Error: Task "${input.id}" not found`); }
					return `Task "${updated.id}" updated \u2014 status: ${updated.status}`;
				} catch (err) {
					throw new ToolFailure(`Error updating task: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			case 'TaskList': {
				if (!this.taskManager) { throw new ToolFailure('Error: TaskManager not available'); }
				const tasks = this.taskManager.list();
				if (!tasks.length) { return 'No tasks.'; }
				return tasks.map(t => {
					const block = taskCommandBlock(t);
					return `- [${t.status}] ${t.id}: ${t.subject}` +
						(block ? ' · ' + block.message : '') +
						(t.owner ? ` (owner: ${t.owner})` : '') +
						(t.blockedBy.length ? ` blockedBy: [${t.blockedBy.join(', ')}]` : '') +
						(t.blocks.length ? ` blocks: [${t.blocks.join(', ')}]` : '');
				}).join('\n');
			}

			case 'TaskGet': {
				if (!this.taskManager) { throw new ToolFailure('Error: TaskManager not available'); }
				const task = this.taskManager.get(input.id as string);
				if (!task) { throw new ToolFailure(`Task "${input.id}" not found`); }
				return JSON.stringify(task, null, 2);
			}

			case 'BackgroundTask': {
				const { backgroundTasks, sessionId, delegate, control } = this.turn ?? {};
				if (!backgroundTasks || !sessionId || delegate) { throw new StudioFileDenied('本轮不能访问后台任务。'); }
				const { id, action, timeoutMs } = input;
				if (typeof id !== 'string' || !id.trim() || (action !== 'get' && action !== 'stop' && action !== 'wait')
					|| Object.keys(input).some(key => key !== 'id' && key !== 'action' && key !== 'timeoutMs')
					|| timeoutMs !== undefined && (action !== 'wait' || typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
					throw new ToolFailure('请提供后台任务 ID 和 get、wait 或 stop。只有 wait 可以设置非负整数 timeoutMs。');
				}
				const rule = getToolRule(this.configurationService, toolName);
				const revision = control?.revision ?? 0;
				const task = await backgroundTasks.query(id, action, timeoutMs);
				if (task.id !== id || task.sessionId !== sessionId || getToolRule(this.configurationService, toolName) !== rule
					|| control?.denial(toolName, revision) || control?.interruptSignal.aborted) {
					throw new StudioFileDenied('后台任务或当前权限已变化，请重新核对。');
				}
				return backgroundReceipt(task);
			}

			case 'Agent': {
				if (Object.hasOwn(input, 'run_in_background') && typeof input.run_in_background !== 'boolean') {
					throw new ToolFailure('run_in_background 必须为布尔值。');
				}
				const background = input.run_in_background === true;
				const { delegations, backgroundTasks, team, ...parent } = this.turn ?? {};
				const job = delegations?.identity(toolCallId);
				const teamMember = team?.find(item => item.label.role === input.member);
				if (team || Object.hasOwn(input, 'member')) {
					if (!teamMember || !job || !toolCallId || !parent.sessionId || !parent.requestId || parent.delegate || background
						|| !currentTeamBinding(teamMember.route)) {
						throw new StudioFileDenied('本轮无法委派给该团队成员，请核对角色和模型配置。');
					}
				}
				if (!job && !parent.launchTeamChild && (input.dependsOn !== undefined || input.taskId !== undefined)) {
					throw new ToolFailure('依赖必须由父任务核对。');
				}
				const rule = getToolRule(this.configurationService, toolName);
				const revision = parent.control?.revision ?? 0;
				if (this.turn?.control?.projectRoot) {
					const roots = await this._verifiedRoots();
					if (input.isolation === 'worktree') {
						this._checkNestedProject(roots);
						if (this.otherProjects.some(other => this._contains(other, roots[0].fsPath))) {
							throw new StudioFileDenied('无法在嵌套项目范围内创建独立工作树。');
						}
					}
				}
				this.abortSignal?.throwIfAborted();
				if (getToolRule(this.configurationService, toolName) !== rule || parent.control?.denial(toolName, revision) || parent.control?.interruptSignal.aborted) {
					throw new StudioFileDenied('委派范围或权限已变化，请重新发起任务。');
				}
				if (parent.delegate) {
					if (!parent.launchTeamChild || !toolCallId) { throw new StudioFileDenied('当前任务不允许继续委派。'); }
					return delegatedOutput(await parent.launchTeamChild(toolCallId, input));
				}
				const handoff = teamMember && toolCallId && delegations ? delegations.assign(toolCallId, teamMember) : '';
				const config: SubAgentConfig = {
					delegationId: job?.id,
					subagent_type: (input.subagent_type as SubAgentConfig['subagent_type'] | undefined) || 'general-purpose',
					description: (input.description as string) || 'No description',
					prompt: handoff ? String(input.prompt) + handoff : input.prompt as string,
					name: job?.name ?? input.name as string | undefined,
					run_in_background: background,
					mode: background ? 'default' : (input.mode as SubAgentConfig['mode'] | undefined) || 'default',
					isolation: input.isolation as 'worktree' | undefined,
				};
				if (background) {
					if (!backgroundTasks || !delegations || !job || !toolCallId || parent.delegate || !parent.sessionId || !parent.requestId
						|| job.sessionId !== parent.sessionId || job.requestId !== parent.requestId || job.status !== 'pending') {
						throw new StudioFileDenied('本轮不能启动后台任务。');
					}
					if (Object.hasOwn(input, 'taskId')) { throw new ToolFailure('后台子任务不能绑定前台任务，请移除 taskId。'); }
					const task = backgroundTasks.start(config);
					if (task.id !== job.id || task.sessionId !== job.sessionId || task.requestId !== job.requestId) {
						throw new StudioFileDenied('后台任务回执与当前委派不符，请核对任务状态。');
					}
					delegations.detach(toolCallId, job.id);
					return backgroundReceipt(task);
				}
				if (!this.subAgentManager) { throw new ToolFailure('Error: SubAgentManager not available'); }
				try {
					const results = await this.subAgentManager.execute([config], {
						...parent, fileScope: this.history, signal: this.abortSignal, approve, confirmTool: this.history.confirm,
						teamMember,
						memberTask: teamMember && job?.memberTask,
						sharedRules: teamMember && delegations?.hasSharedRules,
						memberTasks: teamMember && toolCallId ? delegations?.memberTasks(toolCallId, teamMember) : undefined,
						onDelegateStarted: toolCallId && delegations ? (id, name, cwd) => delegations.start(toolCallId, id, name, cwd) : undefined,
						onDelegateCommand: toolCallId && delegations && teamMember && job?.memberTask !== undefined
							? (id, receipt) => delegations.memberCommand(toolCallId, id, receipt) : undefined,
						onDelegateWorktree: toolCallId && delegations && job && config.isolation === 'worktree' && !parent.background && !parent.delegate
							? (id, receipt, originalText) => delegations.worktree(toolCallId, id, receipt, originalText) : undefined,
						onDelegateMessage: delegations ? (id, content) => delegations.delivered(id, content) : undefined,
					});
					const r = results[0];
					if (toolCallId) { delegations?.result(toolCallId, r); }
					return delegatedOutput(r);
				} catch (err) {
					if (err instanceof ToolFailure) { throw err; }
					throw new ToolFailure(`Sub-agent error: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			case 'SendMessage': {
				if (!this.subAgentManager) { throw new ToolFailure('Error: SubAgentManager not available'); }
				const to = input.to as string;
				const summary = (input.summary as string) || '';
				const message = input.message as string;
				const sender = this.turn?.memberSender;
				if (this.turn?.delegate && (!sender || to === '*' || to === sender.id || to === sender.name || typeof message !== 'string' || !message.trim())) {
					throw new StudioFileDenied('团队成员只能向本轮另一项正在执行的任务发送文本。');
				}
				const messageId = typeof input.messageId === 'string' ? input.messageId : toolCallId;
				const receipt = this.subAgentManager.sendMessage(sender?.name ?? 'parent', to, summary, message, {
					sessionId: this.turn?.sessionId, requestId: this.turn?.requestId,
					messageId: sender ? JSON.stringify([sender.id, messageId]) : messageId,
				});
				if (receipt.duplicate) { return 'Message already sent to ' + to; }
				if (!receipt.delivered) { throw new ToolFailure(receipt.reason ?? '未找到正在运行的收件人。'); }
				return `Message sent to ${to}`;
			}

			case 'ProposeProjectMemory': {
				if (!this.proposeProjectMemory || this.turn?.delegate || this.turn?.control?.revision || this.turn?.control?.interruptSignal.aborted
					|| typeof input.text !== 'string' || Object.keys(input).length !== 1 || !await this.proposeProjectMemory(input.text)) {
					throw new ToolFailure('未保存项目记忆。请勿重试。', 'denied');
				}
				return '已保存项目记忆。';
			}

			case 'AskUserQuestion': {
				if (!this.onAskUserQuestion) { throw new ToolFailure('Error: AskUserQuestion not available'); }
				const qInput: AskUserQuestionInput = {
					question: input.question as string,
					header: input.header as string | undefined,
					options: (input.options as AskUserQuestionInput['options'] | undefined) || [],
					multiSelect: !!(input.multiSelect as boolean),
				};
				try {
					const answer = await this.onAskUserQuestion(qInput);
					if (this.turn?.control?.interruptSignal.aborted) { throw new ToolFailure('任务已暂停，请根据最新要求重新提问。', 'denied'); }
					return answer;
				} catch (err) {
					if (err instanceof ToolFailure) { throw err; }
					throw new ToolFailure(`Error: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			case 'EnterPlanMode': {
				this.onEnterPlanMode?.();
				return 'Entered plan mode. Explore using read-only tools, then submit the plan text with ExitPlanMode.';
			}

			case 'ExitPlanMode': {
				const planFile = typeof input.planFile === 'string' ? input.planFile : undefined;
				let content = typeof input.content === 'string' ? input.content.trim() : '';
				if (!content && planFile) {
					if (this.turn?.control && !this.turn.control.permits('read_file')) { throw new StudioFileDenied('本轮不能读取计划文件，请直接提交计划正文。'); }
					const path = await this._resolvePath(planFile);
					content = (await this._readChecked(URI.file(path))).value.toString();
				}
				if (!content) { throw new ToolFailure('Error: a nonempty plan is required'); }
				this.onExitPlanMode?.(planFile ?? '', content);
				return 'Plan presented for approval. Waiting for user decision.';
			}

			default:
				throw new ToolFailure(`Error: unknown agent tool "${toolName}"`);
		}
	}
}
