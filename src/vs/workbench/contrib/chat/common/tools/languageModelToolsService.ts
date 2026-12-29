/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Separator } from '../../../../../base/common/actions.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { raceCancellationError } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import { Event } from '../../../../../base/common/event.js';
import { IMarkdownString, MarkdownString } from '../../../../../base/common/htmlContent.js';
import { Iterable } from '../../../../../base/common/iterator.js';
import { IJSONSchema } from '../../../../../base/common/jsonSchema.js';
import { Disposable, IDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { derived, IObservable, IReader, ITransaction, ObservableSet } from '../../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { URI } from '../../../../../base/common/uri.js';
import { Location } from '../../../../../editor/common/languages.js';
import { localize } from '../../../../../nls.js';
import { getToolRule, toolPermissionsSetting } from '../../../../../platform/ai/common/toolPermissions.js';
import { studioProviderCapabilities, type ToolProviderMetadata, validateToolProviderInput } from '../../../../../platform/ai/common/toolProvider.js';
import type { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { ConfirmationOption } from '../confirmationTypes.js';
import { ContextKeyExpression, IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { ByteSize } from '../../../../../platform/files/common/files.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { IProgress } from '../../../../../platform/progress/common/progress.js';
import { ChatRequestToolReferenceEntry } from '../attachments/chatVariableEntries.js';
import { IVariableReference } from '../chatModes.js';
import { type ConfirmedReason, IChatExtensionsContent, IChatModifiedFilesConfirmationData, IChatSearchToolInvocationData, type IChatService, IChatSimpleToolInvocationData, IChatSubagentToolInvocationData, IChatTodoListContent, IChatToolInputInvocationData, IChatToolInvocation, type IChatTerminalToolInvocationData, ToolConfirmKind } from '../chatService/chatService.js';
import { ILanguageModelChatMetadata, LanguageModelPartAudience } from '../languageModels.js';
import { UserSelectedTools } from '../participants/chatAgents.js';
import { PromptElementJSON, stringifyPromptElementJSON } from './promptTsxTypes.js';

/**
 * Selector for matching language models by vendor, family, version, or id.
 * Used to filter tools to specific models or model families.
 */
export interface ILanguageModelChatSelector {
	readonly vendor?: string;
	readonly family?: string;
	readonly version?: string;
	readonly id?: string;
}

export interface IToolData {
	readonly id: string;
	readonly studioProvider?: ToolProviderMetadata;
	readonly source: ToolDataSource;
	readonly toolReferenceName?: string;
	readonly legacyToolReferenceFullNames?: readonly string[];
	readonly icon?: { dark: URI; light?: URI } | ThemeIcon;
	readonly when?: ContextKeyExpression;
	readonly tags?: readonly string[];
	readonly displayName: string;
	readonly userDescription?: string;
	readonly modelDescription: string;
	readonly inputSchema?: IJSONSchema;
	readonly canBeReferencedInPrompt?: boolean;
	/**
	 * True if the tool runs in the (possibly remote) workspace, false if it runs
	 * on the host, undefined if known.
	 */
	readonly runsInWorkspace?: boolean;
	readonly alwaysDisplayInputOutput?: boolean;
	/** True if this tool might ask for pre-approval */
	readonly canRequestPreApproval?: boolean;
	/** True if this tool might ask for post-approval */
	readonly canRequestPostApproval?: boolean;
	/**
	 * Model selectors that this tool is available for.
	 * If defined, the tool is only available when the selected model matches one of the selectors.
	 */
	readonly models?: readonly ILanguageModelChatSelector[];
}

/**
 * Check if a tool matches the given model metadata based on the tool's `models` selectors.
 * If the tool has no `models` defined, it matches all models.
 * If model is undefined, model-specific filtering is skipped (tool is included).
 */
export function toolMatchesModel(toolData: IToolData, model: ILanguageModelChatMetadata | undefined): boolean {
	// If no model selectors are defined, the tool is available for all models
	if (!toolData.models || toolData.models.length === 0) {
		return true;
	}
	// If model is undefined, skip model-specific filtering
	if (!model) {
		return true;
	}
	// Check if any selector matches the model (OR logic)
	return toolData.models.some(selector =>
		(!selector.id || selector.id === model.id) &&
		(!selector.vendor || selector.vendor === model.vendor) &&
		(!selector.family || selector.family === model.family) &&
		(!selector.version || selector.version === model.version)
	);
}

export interface IToolProgressStep {
	readonly message: string | IMarkdownString | undefined;
	/** 0-1 progress of the tool call */
	readonly progress?: number;
}

export type ToolProgress = IProgress<IToolProgressStep>;

export type ToolDataSource =
	| {
		type: 'extension';
		label: string;
		extensionId: ExtensionIdentifier;
	}
	| {
		type: 'mcp';
		label: string;
		serverLabel: string | undefined;
		instructions: string | undefined;
		collectionId: string;
		definitionId: string;
	}
	| {
		type: 'user';
		label: string;
		file: URI;
	}
	| {
		type: 'internal';
		label: string;
	} | {
		type: 'external';
		label: string;
	};

export namespace ToolDataSource {

	export const Internal: ToolDataSource = { type: 'internal', label: 'Built-In' };

	/** External tools may not be contributed or invoked, but may be invoked externally and described in an IChatToolInvocationSerialized */
	export const External: ToolDataSource = { type: 'external', label: 'External' };

	export function toKey(source: ToolDataSource): string {
		switch (source.type) {
			case 'extension': return `extension:${source.extensionId.value}`;
			case 'mcp': return `mcp:${source.collectionId}:${source.definitionId}`;
			case 'user': return `user:${source.file.toString()}`;
			case 'internal': return 'internal';
			case 'external': return 'external';
		}
	}

	export function equals(a: ToolDataSource, b: ToolDataSource): boolean {
		return toKey(a) === toKey(b);
	}

	export function classify(source: ToolDataSource): { readonly ordinal: number; readonly label: string } {
		if (source.type === 'internal') {
			return { ordinal: 1, label: localize('builtin', 'Built-In') };
		} else if (source.type === 'mcp') {
			return { ordinal: 2, label: source.label };
		} else if (source.type === 'user') {
			return { ordinal: 0, label: localize('user', 'User Defined') };
		} else {
			return { ordinal: 3, label: source.label };
		}
	}
}

/**
 * Pre-tool-use hook result passed from the extension when the hook was executed externally.
 */
export interface IExternalPreToolUseHookResult {
	permissionDecision?: 'allow' | 'deny' | 'ask';
	permissionDecisionReason?: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	updatedInput?: Record<string, any>;
}

export interface IToolInvocation {
	callId: string;
	toolId: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	parameters: Record<string, any>;
	tokenBudget?: number;
	context: IToolInvocationContext | undefined;
	chatRequestId?: string;
	chatInteractionId?: string;
	/**
	 * Optional tool call ID from the chat stream, used to correlate with pending streaming tool calls.
	 */
	chatStreamToolCallId?: string;
	/**
	 * Lets us add some nicer UI to toolcalls that came from a sub-agent, but in the long run, this should probably just be rendered in a similar way to thinking text + tool call groups
	 */
	subAgentInvocationId?: string;
	toolSpecificData?: IChatTerminalToolInvocationData | IChatToolInputInvocationData | IChatExtensionsContent | IChatTodoListContent | IChatSubagentToolInvocationData | IChatSimpleToolInvocationData | IChatSearchToolInvocationData | IChatModifiedFilesConfirmationData;
	modelId?: string;
	userSelectedTools?: UserSelectedTools;
	/** The label of the custom button selected by the user during confirmation, if custom buttons were used. */
	selectedCustomButton?: string;
	/** Pre-tool-use hook result passed from the extension, if the hook was already executed externally. */
	preToolUseResult?: IExternalPreToolUseHookResult;
	/**
	 * Optional W3C trace context `traceparent` value identifying the parent distributed
	 * tracing span for this tool invocation. Forwarded to MCP tool implementations as
	 * `_meta.traceparent` (MCP SEP-414).
	 */
	traceparent?: string;
	/** Optional W3C trace context `tracestate` value paired with {@link traceparent}. */
	tracestate?: string;
}

export interface IToolInvocationContext {
	readonly sessionResource: URI;
	/**
	 * The working directory URI associated with this session.
	 * Only set in the agents window context where each session can
	 * have its own working directory that differs from the workspace folders.
	 */
	readonly workingDirectory?: URI;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isToolInvocationContext(obj: any): obj is IToolInvocationContext {
	return obj !== null && typeof obj === 'object' && URI.isUri(obj.sessionResource);
}

export interface IToolInvocationPreparationContext {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	parameters: any;
	toolCallId: string;
	chatRequestId?: string;
	chatSessionResource: URI | undefined;
	chatInteractionId?: string;
	modelId?: string;
	/** If set, tells the tool that it should include confirmation messages. */
	forceConfirmationReason?: string;
	/**
	 * The working directory URI for the session, if set.
	 * Used by tools to resolve relative paths and check file access.
	 */
	workingDirectory?: URI;
}

export type ToolInputOutputBase = {
	/** Mimetype of the value, optional */
	mimeType?: string;
	/** URI of the resource on the MCP server. */
	uri?: URI;
	/** If true, this part came in as a resource reference rather than direct data. */
	asResource?: boolean;
	/** Audience of the data part */
	audience?: LanguageModelPartAudience[];
};

export type ToolInputOutputEmbedded = ToolInputOutputBase & {
	type: 'embed';
	value: string;
	/** If true, value is text. If false or not given, value is base64 */
	isText?: boolean;
};

export type ToolInputOutputReference = ToolInputOutputBase & { type: 'ref'; uri: URI };

export interface IToolResultInputOutputDetails {
	readonly input: string;
	/** Language identifier for syntax highlighting the input. Defaults to 'json'. */
	readonly inputLanguage?: string;
	readonly output: (ToolInputOutputEmbedded | ToolInputOutputReference)[];
	readonly isError?: boolean;
	/** Raw MCP tool result for MCP App UI rendering */
	readonly mcpOutput?: unknown;
}

export interface IToolResultOutputDetails {
	readonly output: { type: 'data'; mimeType: string; value: VSBuffer };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isToolResultInputOutputDetails(obj: any): obj is IToolResultInputOutputDetails {
	return typeof obj === 'object' && typeof obj?.input === 'string' && (typeof obj?.output === 'string' || Array.isArray(obj?.output));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isToolResultOutputDetails(obj: any): obj is IToolResultOutputDetails {
	return typeof obj === 'object' && typeof obj?.output === 'object' && typeof obj?.output?.mimeType === 'string' && obj?.output?.type === 'data';
}

export interface IToolResult {
	content: (IToolResultPromptTsxPart | IToolResultTextPart | IToolResultDataPart)[];
	toolResultMessage?: string | IMarkdownString;
	toolResultDetails?: Array<URI | Location> | IToolResultInputOutputDetails | IToolResultOutputDetails;
	toolResultError?: string | boolean;
	toolMetadata?: unknown;
	/** Whether to ask the user to confirm these tool results. Overrides {@link IToolConfirmationMessages.confirmResults}. */
	confirmResults?: boolean;
}

export function toolContentToA11yString(part: IToolResult['content']) {
	return part.map(p => {
		switch (p.kind) {
			case 'promptTsx':
				return stringifyPromptTsxPart(p);
			case 'text':
				return p.value;
			case 'data':
				return localize('toolResultDataPartA11y', "{0} of {1} binary data", ByteSize.formatSize(p.value.data.byteLength), p.value.mimeType || 'unknown');
		}
	}).join(', ');
}

export function toolResultHasBuffers(result: IToolResult): boolean {
	return result.content.some(part => part.kind === 'data');
}

export interface IToolResultPromptTsxPart {
	kind: 'promptTsx';
	value: unknown;
}

export function stringifyPromptTsxPart(part: IToolResultPromptTsxPart): string {
	return stringifyPromptElementJSON(part.value as PromptElementJSON);
}

export interface IToolResultTextPart {
	kind: 'text';
	value: string;
	audience?: LanguageModelPartAudience[];
	title?: string;
}

export interface IToolResultDataPart {
	kind: 'data';
	value: {
		mimeType: string;
		data: VSBuffer;
	};
	audience?: LanguageModelPartAudience[];
	title?: string;
}

export interface IToolConfirmationMessages {
	/** Title for the confirmation. If set, the user will be asked to confirm execution of the tool */
	title?: string | IMarkdownString;
	/** MUST be set if `title` is also set */
	message?: string | IMarkdownString;
	disclaimer?: string | IMarkdownString;
	allowAutoConfirm?: boolean;
	terminalCustomActions?: ToolConfirmationAction[];
	/** If true, confirmation will be requested after the tool executes and before results are sent to the model */
	confirmResults?: boolean;
	/** If title is not set (no confirmation needed), this reason will be shown to explain why confirmation was not needed */
	confirmationNotNeededReason?: string | IMarkdownString;
	/** Custom options to display instead of the default Allow/Skip buttons. */
	customOptions?: ConfirmationOption[];
	/** When set, shows an additional approval option to approve this particular combination of tool and arguments */
	approveCombination?: {
		/** Human-readable label for the approval option */
		label: string | IMarkdownString;
		/** Precomputed SHA-256 key for the combination (set during tool preparation) */
		key: string;
		/** String representation of the arguments for this combination */
		arguments?: string;
	};
}

export interface IToolConfirmationAction {
	label: string;
	disabled?: boolean;
	tooltip?: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	data: any;
}

export type ToolConfirmationAction = IToolConfirmationAction | Separator;

export enum ToolInvocationPresentation {
	Hidden = 'hidden',
	HiddenAfterComplete = 'hiddenAfterComplete'
}

export interface IToolInvocationStreamContext {
	toolCallId: string;
	rawInput: unknown;
	chatRequestId?: string;
	chatSessionResource?: URI;
	chatInteractionId?: string;
}

export interface IStreamedToolInvocation {
	invocationMessage?: string | IMarkdownString;
}

export interface IPreparedToolInvocation {
	invocationMessage?: string | IMarkdownString;
	pastTenseMessage?: string | IMarkdownString;
	originMessage?: string | IMarkdownString;
	confirmationMessages?: IToolConfirmationMessages;
	presentation?: ToolInvocationPresentation;
	icon?: ThemeIcon;
	toolSpecificData?: IChatTerminalToolInvocationData | IChatToolInputInvocationData | IChatExtensionsContent | IChatTodoListContent | IChatSubagentToolInvocationData | IChatSimpleToolInvocationData | IChatSearchToolInvocationData | IChatModifiedFilesConfirmationData;
}

export interface IToolImpl {
	/** Local registration identity. Never supplied by a model or forwarded as a tool argument. */
	readonly studioExtension?: { readonly extensionId: string; readonly registrationId: string };
	invoke(invocation: IToolInvocation, countTokens: CountTokensCallback, progress: ToolProgress, token: CancellationToken, studioDispatch?: () => void): Promise<IToolResult>;
	prepareToolInvocation?(context: IToolInvocationPreparationContext, token: CancellationToken, bindStudioTarget?: (isCurrent: () => boolean) => void): Promise<IPreparedToolInvocation | undefined>;
	handleToolStream?(context: IToolInvocationStreamContext, token: CancellationToken): Promise<IStreamedToolInvocation | undefined>;
}

export interface IToolSet {
	readonly id: string;
	readonly referenceName: string;
	readonly icon: ThemeIcon;
	readonly source: ToolDataSource;
	readonly description?: string;
	readonly legacyFullNames?: string[];

	getTools(r?: IReader): Iterable<IToolData>;
}

export type IToolAndToolSetEnablementMap = ReadonlyMap<IToolData | IToolSet, boolean>;

export function isToolSet(obj: IToolData | IToolSet | undefined): obj is IToolSet {
	return !!obj && (obj as IToolSet).getTools !== undefined;
}

export class ToolSet implements IToolSet {

	protected readonly _tools = new ObservableSet<IToolData>();

	protected readonly _toolSets = new ObservableSet<IToolSet>();

	/**
	 * A homogenous tool set only contains tools from the same source as the tool set itself
	 */
	readonly isHomogenous: IObservable<boolean>;

	constructor(
		readonly id: string,
		readonly referenceName: string,
		readonly icon: ThemeIcon,
		readonly source: ToolDataSource,
		readonly description: string | undefined,
		readonly legacyFullNames: string[] | undefined,
		private readonly _contextKeyService: IContextKeyService,
	) {

		this.isHomogenous = derived(r => {
			return !Iterable.some(this._tools.observable.read(r), tool => !ToolDataSource.equals(tool.source, this.source))
				&& !Iterable.some(this._toolSets.observable.read(r), toolSet => !ToolDataSource.equals(toolSet.source, this.source));
		});
	}

	addTool(data: IToolData, tx?: ITransaction): IDisposable {
		this._tools.add(data, tx);
		return toDisposable(() => {
			this._tools.delete(data);
		});
	}

	addToolSet(toolSet: IToolSet, tx?: ITransaction): IDisposable {
		if (toolSet === this) {
			return Disposable.None;
		}
		this._toolSets.add(toolSet, tx);
		return toDisposable(() => {
			this._toolSets.delete(toolSet);
		});
	}

	getTools(r?: IReader): Iterable<IToolData> {
		return Iterable.concat(
			Iterable.filter(this._tools.observable.read(r), toolData => this._contextKeyService.contextMatchesRules(toolData.when)),
			...Iterable.map(this._toolSets.observable.read(r), toolSet => toolSet.getTools(r))
		);
	}
}

export class ToolSetForModel {
	public get id() {
		return this._toolSet.id;
	}

	public get referenceName() {
		return this._toolSet.referenceName;
	}

	public get icon() {
		return this._toolSet.icon;
	}

	public get source() {
		return this._toolSet.source;
	}

	public get description() {
		return this._toolSet.description;
	}

	public get legacyFullNames() {
		return this._toolSet.legacyFullNames;
	}

	constructor(
		private readonly _toolSet: IToolSet,
		private readonly model: ILanguageModelChatMetadata | undefined,
		private readonly toolFilter?: (toolData: IToolData) => boolean,
	) { }

	public getTools(r?: IReader): Iterable<IToolData> {
		return Iterable.filter(this._toolSet.getTools(r), toolData => toolMatchesModel(toolData, this.model) && (!this.toolFilter || this.toolFilter(toolData)));
	}
}


export interface IBeginToolCallOptions {
	toolCallId: string;
	toolId: string;
	chatRequestId?: string;
	sessionResource?: URI;
	subagentInvocationId?: string;
	/**
	 * Create the streaming invocation even when the tool does not
	 * implement `handleToolStream`. Used by callers that need a
	 * `ChatToolInvocation` handle to observe state transitions (e.g.
	 * confirmation) before invoking the tool.
	 */
	force?: boolean;
}

export interface IToolInvokedEvent {
	readonly toolId: string;
	readonly sessionResource: URI | undefined;
	readonly requestId: string | undefined;
	readonly subagentInvocationId: string | undefined;
}

export const ILanguageModelToolsService = createDecorator<ILanguageModelToolsService>('ILanguageModelToolsService');

export type CountTokensCallback = (input: string, token: CancellationToken) => Promise<number>;

export interface ILanguageModelToolsService {
	_serviceBrand: undefined;
	readonly vscodeToolSet: ToolSet;
	readonly executeToolSet: ToolSet;
	readonly readToolSet: ToolSet;
	readonly agentToolSet: ToolSet;
	readonly onDidChangeTools: Event<void>;
	readonly onDidPrepareToolCallBecomeUnresponsive: Event<{ readonly sessionResource: URI; readonly toolData: IToolData }>;
	readonly onDidInvokeTool: Event<IToolInvokedEvent>;
	registerToolData(toolData: IToolData): IDisposable;
	registerToolImplementation(id: string, tool: IToolImpl): IDisposable;
	registerTool(toolData: IToolData, tool: IToolImpl): IDisposable;

	/**
	 * Get all tools currently enabled (matching `when` clauses and model).
	 * @param model The language model metadata to filter tools by. If undefined, model-specific filtering is skipped.
	 */
	getTools(model: ILanguageModelChatMetadata | undefined): Iterable<IToolData>;

	/**
	 * Creats an observable of enabled tools in the context. Note the observable
	 * should be created and reused, not created per reader, for example:
	 *
	 * ```
	 * const toolsObs = toolsService.observeTools(model);
	 * autorun(reader => {
	 *  const tools = toolsObs.read(reader);
	 *  ...
	 * });
	 * ```
	 * @param model The language model metadata to filter tools by. If undefined, model-specific filtering is skipped.
	 */
	observeTools(model: ILanguageModelChatMetadata | undefined): IObservable<readonly IToolData[]>;

	/**
	 * Get all registered tools regardless of enablement state.
	 * Use this for configuration UIs, completions, etc. where all tools should be visible.
	 */
	getAllToolsIncludingDisabled(): Iterable<IToolData>;

	/**
	 * Get a tool by its ID. Does not check when clauses.
	 */
	getTool(id: string): IToolData | undefined;

	/**
	 * Get a tool by its reference name. Does not check when clauses.
	 */
	getToolByName(name: string): IToolData | undefined;

	/**
	 * Begin a tool call in the streaming phase.
	 * Creates a ChatToolInvocation in the Streaming state and appends it to the chat.
	 * Returns the invocation so it can be looked up later when invokeTool is called.
	 */
	beginToolCall(options: IBeginToolCallOptions): IChatToolInvocation | undefined;

	/**
	 * Update the streaming state of a pending tool call.
	 * Calls the tool's handleToolStream method to get a custom invocation message.
	 */
	updateToolStream(toolCallId: string, partialInput: unknown, token: CancellationToken): Promise<void>;

	/** The optional local signal invalidates approvals only. It must never cancel a running tool. */
	invokeTool(invocation: IToolInvocation, countTokens: CountTokensCallback, token: CancellationToken, approvalSignal?: AbortSignal, studio?: IStudioToolCall): Promise<IToolResult>;
	cancelToolCallsForRequest(requestId: string): void;
	/** Flush any pending tool updates to the extension hosts. */
	flushToolUpdates(): void;

	readonly toolSets: IObservable<Iterable<IToolSet>>;
	getToolSetsForModel(model: ILanguageModelChatMetadata | undefined, reader?: IReader): Iterable<IToolSet>;
	getToolSet(id: string): IToolSet | undefined;
	getToolSetByName(name: string): IToolSet | undefined;
	createToolSet(source: ToolDataSource, id: string, referenceName: string, options?: { icon?: ThemeIcon; description?: string; legacyFullNames?: string[] }): ToolSet & IDisposable;

	// tool names in prompt and agent files ('full reference names')
	getFullReferenceNames(): Iterable<string>;
	getFullReferenceName(tool: IToolData, toolSet?: IToolSet): string;
	getToolByFullReferenceName(fullReferenceName: string): IToolData | IToolSet | undefined;
	getDeprecatedFullReferenceNames(): Map<string, Set<string>>;

	/**
	 * Gets the enablement maps based on the given set of references.
	 * @param fullReferenceNames The full reference names of the tools and tool sets to enable.
	 * @param model Optional language model metadata to filter tools by.
	 * If undefined is passed, all tools will be returned, even if normally disabled.
	 */
	toToolAndToolSetEnablementMap(fullReferenceNames: readonly string[], model: ILanguageModelChatMetadata | undefined): IToolAndToolSetEnablementMap;

	toFullReferenceNames(map: IToolAndToolSetEnablementMap): string[];
	toToolReferences(variableReferences: readonly IVariableReference[]): ChatRequestToolReferenceEntry[];
}


/** Local references only. Never attach these to a tool DTO, extension RPC or saved conversation. */
export interface IStudioToolCall {
	/** Host-only limit for one approved MCP invocation. */
	readonly mcpTimeoutMs?: number;
	readonly tool: IToolData;
	readonly isCurrent: () => boolean;
	readonly onDispatch?: () => void;
	readonly onApproval?: (decision: 'requested' | 'approved') => void;
	readonly onDidInvalidate?: Event<void>;
}

/** Only host-produced messages may cross the extension error boundary. */
export class StudioToolError extends Error {
	constructor(readonly code: 'invalidInput' | 'timeout' | 'withdrawn', message: string) { super(message); }
}

/** Never wait for an extension to cooperate with cancellation. Only the
 * invocation is timed, so reading the approval card does not use its budget. */
export async function invokeStudioTool<T>(run: (token: CancellationToken) => Promise<T>, token: CancellationToken, timeoutMs: number | undefined, isCurrent: () => boolean): Promise<T> {
	if (token.isCancellationRequested) { throw new CancellationError(); }
	const child = new CancellationTokenSource(token);
	let timedOut = false;
	const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
		timedOut = true;
		child.cancel();
	}, timeoutMs);
	try {
		const result = await raceCancellationError(run(child.token), child.token);
		if (child.token.isCancellationRequested || !isCurrent()) { throw new CancellationError(); }
		return result;
	} catch (error) {
		if (timedOut) { throw new StudioToolError('timeout', '工具调用超时，已停止等待。请先核实执行结果，避免重复操作。'); }
		throw error;
	} finally {
		clearTimeout(timer);
		child.dispose();
	}
}

/** A single, non-transferable approval. Check again after asynchronous connection setup. */
export class StudioToolApproval {
	readonly isExtension: boolean;
	private readonly registered: () => IToolImpl | undefined;
	private target?: () => boolean;
	private approved = false;
	private sent = false;
	private readonly validate: () => boolean;

	constructor(
		private readonly dto: IToolInvocation,
		private readonly call: IStudioToolCall,
		private readonly configuration: IConfigurationService,
		chat: Pick<IChatService, 'getSession'>,
		lookup: () => { data: IToolData; impl?: IToolImpl } | undefined,
		interrupted: () => boolean,
	) {
		const { context, toolId, callId, chatRequestId, modelId } = dto;
		const session = context && chat.getSession(context.sessionResource);
		const request = session?.getRequests().at(-1);
		const response = request?.response;
		const entry = lookup();
		const source = call.tool.source;
		if (!entry || (source.type !== 'extension' && source.type !== 'mcp')) { throw new CancellationError(); }
		this.isExtension = source.type === 'extension';
		const identity = { type: source.type, id: toolId };
		const rule = getToolRule(configuration, '', identity);
		if (!context || !session || !request || !response || !callId || (this.isExtension ? !rule : !entry.impl)
			|| dto.preToolUseResult || dto.chatStreamToolCallId || dto.subAgentInvocationId || rule === 'deny') {
			throw new CancellationError();
		}
		const sourceKey = ToolDataSource.toKey(source);
		const owner = source.type === 'extension' ? source.extensionId.value : undefined;
		const impl = entry.impl;
		const registration = impl?.studioExtension?.registrationId;
		this.registered = () => entry.impl;
		const matchesOwner = (candidate: IToolImpl) => !!candidate.studioExtension?.registrationId
			&& !!owner && ExtensionIdentifier.equals(owner, candidate.studioExtension.extensionId);
		const parameters = JSON.stringify(dto.parameters);
		const directory = session.workingDirectory?.toString();
		const resource = context.sessionResource.toString();
		this.validate = () => (this.sent || !interrupted()) && rule === getToolRule(configuration, '', identity)
			&& dto.context === context && dto.toolId === toolId && dto.chatRequestId === chatRequestId && dto.callId === callId
			&& JSON.stringify(dto.parameters) === parameters && modelId === request.modelId && dto.modelId === modelId
			&& session === chat.getSession(context.sessionResource) && session.sessionResource.toString() === resource && context.sessionResource.toString() === resource
			&& session.workingDirectory?.toString() === directory && context.workingDirectory?.toString() === directory
			&& request === session.getRequests().at(-1) && request.id === chatRequestId && request.session === session
			&& !request.shouldBeRemovedOnSend && !request.shouldBeBlocked.get() && request.response === response && !response.isCanceled && !response.isComplete
			&& (!response.agent || response.agent.id === 'ai-studio.chat') && request.userSelectedTools?.[toolId] !== false
			&& entry === lookup() && entry.data === call.tool && call.tool.id === toolId
			&& (!impl || (entry.impl === impl && impl.studioExtension?.registrationId === registration))
			&& (!this.isExtension || !entry.impl || matchesOwner(entry.impl))
			&& source === call.tool.source && source.type === identity.type && ToolDataSource.toKey(source) === sourceKey && call.isCurrent();
		this.check();
		if (call.tool.studioProvider) {
			if (!this.isExtension || !impl || !call.tool.inputSchema) { throw new CancellationError(); }
			const issue = validateToolProviderInput(call.tool.inputSchema, dto.parameters);
			if (issue) { throw new StudioToolError('invalidInput', issue); }
		}
	}

	watchPolicy(cancel: () => void): IDisposable {
		return this.configuration.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(toolPermissionsSetting) && (!this.sent || !this.validate())) { cancel(); }
		});
	}

	/** A completed invocation may no longer belong to this request or registration. */
	readonly acceptsResult = (): boolean => this.sent && this.validate() && !!this.target?.();

	readonly bindTarget = (isCurrent: () => boolean): void => {
		if (this.isExtension || this.target) { throw new CancellationError(); }
		this.target = isCurrent;
	};

	/** A static contribution may be activated lazily, only after host approval. */
	bindExtension(): IToolImpl {
		this.check();
		const impl = this.registered();
		const generation = impl?.studioExtension?.registrationId;
		if (!this.isExtension || !this.approved || this.target || !impl || !generation) { throw new CancellationError(); }
		this.target = () => this.registered() === impl && impl.studioExtension?.registrationId === generation;
		return impl;
	}

	private check(requireTarget = false): void {
		if (this.sent || !this.validate() || (requireTarget && !this.target?.())) { throw new CancellationError(); }
	}

	prepare(native: IPreparedToolInvocation | undefined): IPreparedToolInvocation {
		this.check(!this.isExtension);
		const { source, id } = this.call.tool;
		// Use a read-only code block. The ordinary input editor can modify the
		// approved parameters and an MCP App can initiate unrelated tool calls.
		const visible = (value: string) => value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, c =>
			c.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
		const origin = source.type === 'extension' ? source.extensionId.value : ToolDataSource.toKey(source);
		const provider = this.call.tool.studioProvider;
		const message = new MarkdownString().appendMarkdown('**').appendText(visible(provider?.name ?? source.label)).appendMarkdown('**　')
			.appendText(visible(origin));
		if (provider) { message.appendText('\n声明能力　' + studioProviderCapabilities(provider)); }
		message.appendCodeblock('json', JSON.stringify(this.dto.parameters, undefined, 2)
				.replace(/[\p{Cf}\u2028\u2029]/gu, visible));
		const disclaimer = new MarkdownString().appendText(localize('studio.external.approvalNotice', '允许后会发送以上参数。工具可能修改文件或联网，跳过则不会调用。'));
		return {
			invocationMessage: localize('studio.mcp.running', '调用 {0}', visible(id)),
			pastTenseMessage: this.isExtension ? localize('studio.extension.finished', '扩展工具 {0}', visible(id)) : localize('studio.mcp.finished', 'MCP 工具 {0}', visible(id)),
			originMessage: native?.originMessage,
			confirmationMessages: {
				title: new MarkdownString().appendText(localize('studio.mcp.approvalTitle', '允许本次调用 {0}？', visible(id))),
				message, disclaimer, allowAutoConfirm: false, confirmResults: native?.confirmationMessages?.confirmResults,
			},
		};
	}

	confirm(reason: ConfirmedReason, invocation: IChatToolInvocation): void {
		this.check(!this.isExtension);
		const state = invocation.state.get();
		if (this.approved || reason.type !== ToolConfirmKind.UserAction || reason.selectedButton || invocation.toolSpecificData
			|| state.type !== IChatToolInvocation.StateKind.Executing || state.confirmed !== reason || state.parameters !== this.dto.parameters
			|| invocation.toolId !== this.dto.toolId || invocation.toolCallId !== this.dto.callId || invocation.source !== this.call.tool.source) {
			throw new CancellationError();
		}
		this.approved = true;
		this.call.onApproval?.('approved');
	}

	readonly dispatch = (): void => {
		this.check(true);
		if (!this.approved) { throw new CancellationError(); }
		this.sent = true;
		this.call.onDispatch?.();
	};
}

/** Dismiss only this invocation's pending approval. After execution, withhold the result instead of denying the call. */
export function awaitToolApproval(invocation: IChatToolInvocation, token: CancellationToken, phase: 'execute' | 'share', signal?: AbortSignal): Promise<ConfirmedReason> {
	const wait = phase === 'execute' ? IChatToolInvocation.awaitConfirmation : IChatToolInvocation.awaitPostConfirmation;
	if (!signal) { return wait(invocation, token); }
	const interrupted: ConfirmedReason = { type: phase === 'execute' ? ToolConfirmKind.Denied : ToolConfirmKind.Skipped };
	const dismiss = () => IChatToolInvocation.confirmWith(invocation, interrupted);
	if (signal.aborted) { dismiss(); }
	else { signal.addEventListener('abort', dismiss, { once: true }); }
	return wait(invocation, token)
		.then(reason => signal.aborted && !token.isCancellationRequested ? interrupted : reason)
		.finally(() => signal.removeEventListener('abort', dismiss));
}

export function createToolInputUri(toolCallId: string): URI {
	return URI.from({ scheme: Schemas.inMemory, path: `/lm/tool/${toolCallId}/tool_input.json` });
}

export function createToolSchemaUri(toolOrId: IToolData | string): URI {
	if (typeof toolOrId !== 'string') {
		toolOrId = toolOrId.id;
	}
	return URI.from({ scheme: Schemas.vscode, authority: 'schemas', path: `/lm/tool/${toolOrId}` });
}

export namespace SpecedToolAliases {
	export const execute = 'execute';
	export const edit = 'edit';
	export const search = 'search';
	export const agent = 'agent';
	export const read = 'read';
	export const web = 'web';
	export const todo = 'todo';
}

export namespace VSCodeToolReference {
	export const runSubagent = 'runSubagent';
	export const vscode = 'vscode';

}
