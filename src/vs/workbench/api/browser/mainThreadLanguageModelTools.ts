/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Disposable, DisposableMap, DisposableStore } from '../../../base/common/lifecycle.js';
import { revive } from '../../../base/common/marshalling.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { isUriComponents, URI, UriComponents } from '../../../base/common/uri.js';
import { generateUuid, isUUID } from '../../../base/common/uuid.js';
import { isToolProviderId, parseToolProviderDefinition } from '../../../platform/ai/common/toolProvider.js';
import { ExtensionIdentifier } from '../../../platform/extensions/common/extensions.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { IProductService } from '../../../platform/product/common/productService.js';
import { toToolSetKey } from '../../contrib/chat/common/tools/languageModelToolsContribution.js';
import { CountTokensCallback, ILanguageModelToolsService, IToolData, IToolImpl, IToolInvocation, IToolProgressStep, IToolResult, ToolDataSource, ToolProgress, toolResultHasBuffers, ToolSet } from '../../contrib/chat/common/tools/languageModelToolsService.js';
import { extHostNamedCustomer, IExtHostContext } from '../../services/extensions/common/extHostCustomers.js';
import { IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../services/extensionManagement/common/extensionManagement.js';
import { Dto, SerializableObjectWithBuffers } from '../../services/extensions/common/proxyIdentifier.js';
import { ExtHostContext, ExtHostLanguageModelToolsShape, IToolDataDto, IToolDefinitionDto, MainContext, MainThreadLanguageModelToolsShape } from '../common/extHost.protocol.js';
import { onDidWithdrawStudioExtension } from './studioExtensionLifecycle.js';

@extHostNamedCustomer(MainContext.MainThreadLanguageModelTools)
export class MainThreadLanguageModelTools extends Disposable implements MainThreadLanguageModelToolsShape {

	private readonly _proxy: ExtHostLanguageModelToolsShape;
	private readonly _tools = this._register(new DisposableMap<string>());
	private readonly _providerOwners = new Map<string, string>();
	private readonly _revokedOwners = new Set<string>();
	private readonly _runningToolCalls = new Map</* call ID */string, {
		countTokens: CountTokensCallback;
		progress: ToolProgress;
	}>();

	constructor(
		extHostContext: IExtHostContext,
		@ILanguageModelToolsService private readonly _languageModelToolsService: ILanguageModelToolsService,
		@ILogService private readonly _logService: ILogService,
		@IProductService private readonly _productService: IProductService,
		@IWorkbenchExtensionEnablementService enablement: IWorkbenchExtensionEnablementService,
		@IWorkbenchExtensionManagementService management: IWorkbenchExtensionManagementService,
	) {
		super();
		this._proxy = extHostContext.getProxy(ExtHostContext.ExtHostLanguageModelTools);

		this._register(onDidWithdrawStudioExtension(enablement, management, key => {
			this._revokedOwners.add(key);
			for (const [registration, owner] of this._providerOwners) {
				if (owner === key) { this.$unregisterTool(registration); }
			}
		}));

		this._register(this._languageModelToolsService.onDidChangeTools(e => this._proxy.$onDidChangeTools(this.getToolDtos())));
	}

	private getToolDtos(): IToolDataDto[] {
		return Array.from(this._languageModelToolsService.getAllToolsIncludingDisabled())
			// Studio-only providers cannot be invoked through vscode.lm.invokeTool.
			.filter(tool => !tool.studioProvider)
			.map(tool => ({
				id: tool.id,
				displayName: tool.displayName,
				toolReferenceName: tool.toolReferenceName,
				legacyToolReferenceFullNames: tool.legacyToolReferenceFullNames,
				fullReferenceName: tool.source.type === 'mcp' ? this._languageModelToolsService.getFullReferenceName(tool) : undefined,
				tags: tool.tags,
				userDescription: tool.userDescription,
				modelDescription: tool.modelDescription,
				inputSchema: tool.inputSchema,
				source: tool.source,
			} satisfies IToolDataDto));
	}

	async $getTools(): Promise<IToolDataDto[]> {
		return this.getToolDtos();
	}

	async $invokeTool(dto: Dto<IToolInvocation>, token?: CancellationToken): Promise<Dto<IToolResult> | SerializableObjectWithBuffers<Dto<IToolResult>>> {
		if (isToolProviderId(dto.toolId)) { throw new Error('AI Studio tool providers require an approved Studio call.'); }
		const result = await this._languageModelToolsService.invokeTool(
			revive<IToolInvocation>(dto),
			(input, token) => this._proxy.$countTokensForInvocation(dto.callId, input, token),
			token ?? CancellationToken.None,
		);

		// Only return content and metadata to EH
		const out: Dto<IToolResult> = {
			content: result.content,
			toolMetadata: result.toolMetadata,
			toolResultError: result.toolResultError,
		};
		return toolResultHasBuffers(result) ? new SerializableObjectWithBuffers(out) : out;
	}

	$acceptToolProgress(callId: string, progress: IToolProgressStep): void {
		this._runningToolCalls.get(callId)?.progress.report(progress);
	}

	$countTokensForInvocation(callId: string, input: string, token: CancellationToken): Promise<number> {
		const fn = this._runningToolCalls.get(callId);
		if (!fn) {
			throw new Error(`Tool invocation call ${callId} not found`);
		}

		return fn.countTokens(input, token);
	}

	private toolImplementation(extensionId: ExtensionIdentifier, id: string, registrationId: string, hasHandleToolStream: boolean, studioProvider = false): IToolImpl {
		if (!extensionId.value || !isUUID(registrationId) || this._tools.has(registrationId)) {
			throw new Error('Invalid tool registration');
		}
		const check = (token: CancellationToken) => {
			if (token.isCancellationRequested || !this._tools.has(registrationId)) { throw new CancellationError(); }
		};
		return {
			studioExtension: Object.freeze({ extensionId: extensionId.value, registrationId }),
			invoke: async (dto, countTokens, progress, token, studioDispatch) => {
				check(token);
				if (studioProvider && (!studioDispatch || dto.toolId !== id)) { throw new CancellationError(); }
				// The Studio approval covers only the input. Neither the provider's
				// call ID nor a transferable chat token belongs on this RPC.
				const request = studioDispatch ? { toolId: id, callId: generateUuid(), parameters: dto.parameters, context: undefined } : dto;
				try {
					if (!studioProvider) { this._runningToolCalls.set(request.callId, { countTokens, progress }); }
					studioDispatch?.();
					const result = await this._proxy.$invokeTool(request, registrationId, token);
					if (studioProvider) { check(token); }
					return revive<IToolResult>(result instanceof SerializableObjectWithBuffers ? result.value : result);
				} finally {
					if (!studioProvider) { this._runningToolCalls.delete(request.callId); }
				}
			},
			prepareToolInvocation: studioProvider ? undefined : async (context, token, bindStudioTarget) => {
				check(token);
				const request = bindStudioTarget ? { toolCallId: generateUuid(), parameters: context.parameters, chatSessionResource: undefined } : context;
				return this._proxy.$prepareToolInvocation(id, registrationId, request, token);
			},
			handleToolStream: hasHandleToolStream ? (context, token) => this._proxy.$handleToolStream(id, registrationId, context, token) : undefined,
		};
	}

	$registerTool(extensionId: ExtensionIdentifier, id: string, registrationId: string, hasHandleToolStream: boolean): void {
		if (isToolProviderId(id)) { throw new Error(`Tool "${id}" is reserved for ai.registerToolProvider.`); }
		const source = this._languageModelToolsService.getTool(id)?.source;
		if (!source || (source.type !== 'internal' && (source.type !== 'extension' || !ExtensionIdentifier.equals(source.extensionId, extensionId.value)))) {
			throw new Error(`Tool "${id}" was not contributed by ${extensionId.value}.`);
		}
		const impl = this.toolImplementation(extensionId, id, registrationId, hasHandleToolStream);
		this._tools.set(registrationId, this._languageModelToolsService.registerToolImplementation(id, impl));
	}

	$registerToolWithDefinition(extensionId: ExtensionIdentifier, definition: IToolDefinitionDto, registrationId: string, hasHandleToolStream: boolean): void {
		if (definition.source.type !== 'extension' || !ExtensionIdentifier.equals(definition.source.extensionId, extensionId.value)) {
			throw new Error(`Invalid source for tool "${definition.id}".`);
		}
		if (definition.studioProvider) {
			const owner = ExtensionIdentifier.toKey(extensionId);
			if (this._revokedOwners.has(owner)) { throw new CancellationError(); }
			// Revalidate after transport. Neither display/source claims nor optional
			// legacy registration fields can grant providers additional behavior.
			const { id, name, description, inputSchema, capabilities, timeoutMs } = parseToolProviderDefinition(extensionId.value, {
				...definition.studioProvider, description: definition.modelDescription, inputSchema: definition.inputSchema,
			});
			if (definition.id !== id || hasHandleToolStream || definition.toolSet || definition.models) {
				throw new Error('Invalid AI Studio tool provider registration.');
			}
			const impl = this.toolImplementation(extensionId, id, registrationId, false, true);
			this._tools.set(registrationId, this._languageModelToolsService.registerTool({
				id, displayName: name + ' · ' + extensionId.value, toolReferenceName: name, modelDescription: description, inputSchema,
				source: { type: 'extension', extensionId, label: extensionId.value },
				studioProvider: Object.freeze({ name, capabilities, timeoutMs }),
				canBeReferencedInPrompt: false,
			}, impl));
			this._providerOwners.set(registrationId, owner);
			return;
		}
		if (isToolProviderId(definition.id)) { throw new Error(`Tool "${definition.id}" is reserved for ai.registerToolProvider.`); }
		const impl = this.toolImplementation(extensionId, definition.id, registrationId, hasHandleToolStream);
		let icon: IToolData['icon'] | undefined;
		if (definition.icon) {
			if (ThemeIcon.isThemeIcon(definition.icon)) {
				icon = definition.icon;
			} else if (typeof definition.icon === 'object' && definition.icon !== null && isUriComponents(definition.icon)) {
				icon = { dark: URI.revive(definition.icon as UriComponents) };
			} else {
				const iconObj = definition.icon as { light?: UriComponents; dark: UriComponents };
				icon = { dark: URI.revive(iconObj.dark), light: iconObj.light ? URI.revive(iconObj.light) : undefined };
			}
		}

		// Convert source from DTO, matching the isBuiltinTool logic from languageModelToolsContribution
		const isBuiltinTool = this._productService.defaultChatAgent?.chatExtensionId
			? ExtensionIdentifier.equals(extensionId, this._productService.defaultChatAgent.chatExtensionId)
			: false;
		const source: ToolDataSource = isBuiltinTool
			? ToolDataSource.Internal
			: { type: 'extension', label: definition.source.label, extensionId };

		// Create the tool data
		const toolData: IToolData = {
			id: definition.id,
			displayName: definition.displayName,
			toolReferenceName: definition.toolReferenceName,
			legacyToolReferenceFullNames: definition.legacyToolReferenceFullNames,
			tags: definition.tags,
			userDescription: definition.userDescription,
			modelDescription: definition.modelDescription,
			inputSchema: definition.inputSchema,
			source,
			icon,
			models: definition.models,
			canBeReferencedInPrompt: !!definition.userDescription && !definition.toolSet,
		};

		// Register both tool data and implementation
		const registration = this._languageModelToolsService.registerTool(toolData, impl);
		const store = new DisposableStore();
		store.add(registration);

		if (definition.toolSet) {
			const ts = this._languageModelToolsService.getToolSet(toToolSetKey(extensionId, definition.toolSet)) || this._languageModelToolsService.getToolSet(definition.toolSet);
			if (!ts || !(ts instanceof ToolSet)) {
				this._logService.warn(`ToolSet ${definition.toolSet} not found for tool ${definition.id} from extension ${extensionId.value}`);
			} else {
				store.add(ts.addTool(toolData));
			}
		}

		this._tools.set(registrationId, store);
	}

	$unregisterTool(registrationId: string): void {
		this._providerOwners.delete(registrationId);
		this._tools.deleteAndDispose(registrationId);
	}
}
