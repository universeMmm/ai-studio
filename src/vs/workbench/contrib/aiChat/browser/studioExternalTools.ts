/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeBase64 } from '../../../../base/common/buffer.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Event } from '../../../../base/common/event.js';
import { hash } from '../../../../base/common/hash.js';
import { localize } from '../../../../nls.js';
import type { AgentExternalTool } from '../../../../platform/ai/browser/aiAgentService.js';
import type { AIMessageContent, AITool } from '../../../../platform/ai/common/aiTypes.js';
import type { StudioArtifactReference, StudioArtifactTurn } from '../../../../platform/ai/common/studioArtifacts.js';
import { auditKey } from '../../../../platform/ai/common/toolAudit.js';
import { getToolRule } from '../../../../platform/ai/common/toolPermissions.js';
import { studioProviderCapabilities } from '../../../../platform/ai/common/toolProvider.js';
import type { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import type { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import type { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { ChatConfiguration } from '../../chat/common/constants.js';
import type { IChatAgentRequest } from '../../chat/common/participants/chatAgents.js';
import { ILanguageModelsService, LanguageModelPartAudience } from '../../chat/common/languageModels.js';
import { ILanguageModelToolsService, isToolResultInputOutputDetails, stringifyPromptTsxPart, StudioToolError } from '../../chat/common/tools/languageModelToolsService.js';
import type { StudioMcpCatalog } from './studioMcp.js';

interface ExtensionContext {
	readonly mcp?: StudioMcpCatalog;
	readonly artifacts?: StudioArtifactTurn;
	readonly configuration: IConfigurationService;
	readonly workspace: IWorkspaceContextService;
	readonly trust: IWorkspaceTrustManagementService;
	readonly onProviderIssue?: (message: string) => void;
}

/** Only adapt the catalog. The native tool service owns execution and approvals. */
export function createStudioExternalTools(request: IChatAgentRequest, tools: ILanguageModelToolsService, models: ILanguageModelsService, host?: ExtensionContext): AgentExternalTool[] {
	const { requestId, sessionResource, workingDirectory, userSelectedModelId } = request;
	const model = userSelectedModelId ? models.lookupLanguageModel(userSelectedModelId) : undefined;
	const calls = new Set<string>();
	const project = host?.workspace.getWorkspace();
	const workspaceId = project?.id;
	const folders = project?.folders.map(folder => folder.uri.toString());
	const trusted = () => {
		const current = host?.workspace.getWorkspace();
		return !!current && !!folders?.length && current.id === workspaceId && current.folders.length === folders.length
			&& current.folders.every((folder, i) => folder.uri.toString() === folders[i]) && !!host?.trust.isWorkspaceTrusted();
	};
	const onDidInvalidate = host && Event.any(
		Event.signal(host.trust.onDidChangeTrust), Event.signal(host.workspace.onDidChangeWorkspaceFolders),
		Event.signal(host.workspace.onDidChangeWorkbenchState),
		Event.signal(Event.filter(host.configuration.onDidChangeConfiguration, e => e.affectsConfiguration(ChatConfiguration.ExtensionToolsEnabled))),
	);
	const result: AgentExternalTool[] = [];
	for (const tool of tools.getTools(model)) {
		const { id, source } = tool;
		if ((source.type !== 'mcp' && source.type !== 'extension') || request.userSelectedTools?.[id] === false) { continue; }
		const mcp = source.type === 'mcp' ? host?.mcp?.bind(source.collectionId, source.definitionId, id) : undefined;
		if (source.type === 'mcp' && host && !mcp) { continue; }
		const identity = { type: source.type, id };
		const rule = () => host && getToolRule(host.configuration, '', identity);
		const extensionRule = source.type === 'extension' ? rule() : undefined;
		if (source.type === 'extension' && (!source.extensionId?.value || !trusted() || !extensionRule || extensionRule === 'deny')) { continue; }
		const provider = source.type === 'extension' && tool.studioProvider ? { extensionId: source.extensionId.value, ...tool.studioProvider } : undefined;
		const name = provider ? 'extension_' + provider.name.slice(0, 33) + '_' + auditKey(id).slice(0, 20)
			: source.type + '_' + (tool.toolReferenceName || tool.displayName).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 42) + '_' + (hash(id) >>> 0).toString(16);
		const isCurrent = () => request.requestId === requestId && request.sessionResource === sessionResource && request.workingDirectory === workingDirectory
			&& request.userSelectedModelId === userSelectedModelId && request.userSelectedTools?.[id] !== false
			&& tool.id === id && tool.source === source && source.type === identity.type
			&& (!mcp || mcp.current())
			&& (source.type !== 'extension' || (trusted() && rule() === extensionRule))
			&& Array.from(tools.getTools(model)).includes(tool);
		result.push({
			identity, provider, isCurrent, reportsDispatch: true,
			definition: {
				name,
				description: provider ? `${provider.extensionId} · ${studioProviderCapabilities(provider)} · ${tool.modelDescription}`
					: `${tool.source.label}: ${tool.modelDescription}`,
				// Preserve full external JSON Schema verbatim. The core's built-in-only
				// schema validator is deliberately not applied to external tools.
				input_schema: (tool.inputSchema ?? { type: 'object', properties: {}, required: [] }) as AITool['input_schema'],
			},
			async invoke(call, signal, approvalSignal, onDispatch, onApproval) {
				if (signal.aborted) { return { text: 'Tool cancelled.', outcome: 'cancelled' }; }
				const interrupted = () => ({ text: localize('studio.external.approvalInterrupted', '任务暂停，工具审批已失效。请勿自动重试。'), outcome: 'denied' as const });
				if (approvalSignal?.aborted) { return interrupted(); }
				if (!call.id || calls.has(call.id) || call.name !== name || !isCurrent()) {
					return { text: localize('studio.external.unavailable', '工具已变化或调用已失效，本次未执行。'), outcome: 'denied' };
				}
				calls.add(call.id);
				const cancellation = new CancellationTokenSource();
				const cancel = () => cancellation.cancel();
				signal.addEventListener('abort', cancel, { once: true });
				try {
					const result = await tools.invokeTool({
						callId: call.id, toolId: id, parameters: call.input,
						context: { sessionResource, workingDirectory },
						chatRequestId: requestId, modelId: userSelectedModelId, userSelectedTools: request.userSelectedTools,
					}, async text => Math.ceil(text.length / 3), cancellation.token, approvalSignal, {
						tool, isCurrent, onDispatch, onApproval, mcpTimeoutMs: mcp?.timeoutMs, onDidInvalidate: source.type === 'extension' ? onDidInvalidate : undefined,
					});
					if (signal.aborted) { return { text: 'Tool cancelled.', outcome: 'cancelled' }; }
					if (!isCurrent()) { return { text: '工具已变化，结果未采用。请先核实执行状态。', outcome: 'denied' }; }
					const text: string[] = [];
					const images: AIMessageContent[] = [];
					const failed = !!result.toolResultError || (isToolResultInputOutputDetails(result.toolResultDetails) && result.toolResultDetails.isError === true);
					const artifacts: StudioArtifactReference[] = [];
					let artifactIssue: string | undefined;
					let imageCount = 0;
					for (const part of result.content) {
						// Only explicit user deliveries qualify. Model-only images (including
						// ordinary file reads) and failed invocations never create a version.
						if (!failed && host?.artifacts && source.type === 'extension' && part.kind === 'data'
							&& part.audience?.includes(LanguageModelPartAudience.User) && /^image\/(png|jpeg|gif|webp)$/.test(part.value.mimeType)) {
							if (++imageCount <= 4 && isCurrent() && !signal.aborted) {
								const stem = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) + '-' + auditKey(id).slice(0, 8);
								const file = stem + (imageCount > 1 ? '-' + imageCount : '') + '.' + part.value.mimeType.slice(6);
								try {
									const receipt = await host.artifacts.image(call.id, file, part.value.mimeType, part.value.data);
									if (receipt.artifacts) { artifacts.push(...receipt.artifacts); }
									artifactIssue ??= receipt.artifactIssue;
								} catch { artifactIssue ??= '图片已生成，未能保存产物版本。'; }
							} else if (imageCount > 4) { artifactIssue ??= '每次工具调用最多保留 4 张图片。'; }
						}
						if (part.kind !== 'promptTsx' && part.audience?.length && !part.audience.includes(LanguageModelPartAudience.Assistant)) { continue; }
						if (part.kind === 'text') { text.push(part.value); }
						else if (part.kind === 'promptTsx') { text.push(stringifyPromptTsxPart(part)); }
						else if (/^image\/(png|jpeg|gif|webp)$/.test(part.value.mimeType) && part.value.data.byteLength <= 5 * 1024 * 1024 && images.length < 4) {
							images.push({ type: 'image', source: { type: 'base64', media_type: part.value.mimeType, data: encodeBase64(part.value.data) } });
						} else if (part.value.mimeType === 'application/json' || part.value.mimeType.startsWith('text/')) {
							text.push(part.value.data.toString());
						} else { text.push(`[${part.value.mimeType} output is available in the tool result.]`); }
					}
					mcp?.record(failed ? 'failed' : undefined);
					return { text: text.join('\n') || (typeof result.toolResultError === 'string' ? result.toolResultError : failed ? 'External tool failed.' : 'External tool completed.'),
						images, outcome: failed ? 'error' : 'success', ...(artifacts.length && { artifacts }), ...(artifactIssue && { artifactIssue }) };
				} catch (error) {
					if (mcp) {
						if (error instanceof StudioToolError && error.code === 'timeout' && !signal.aborted) {
							mcp.record('callTimeout');
							const message = 'MCP 调用超时，已请求取消。服务端可能仍在执行，请核对结果后再决定是否重试。';
							host?.onProviderIssue?.(message);
							return { text: message, outcome: 'error' };
						}
						mcp.record(signal.aborted ? 'cancelled' : isCancellationError(error) ? 'denied' : 'failed');
					}
					if (!signal.aborted && approvalSignal?.aborted && isCancellationError(error)) { return interrupted(); }
					if (signal.aborted) { return { text: 'Tool cancelled.', outcome: 'cancelled' }; }
					if (provider && error instanceof StudioToolError) {
						host?.onProviderIssue?.(provider.name + ' · ' + provider.extensionId + '\n' + error.message);
						return { text: error.message, outcome: error.code === 'withdrawn' ? 'cancelled' : 'error' };
					}
					if (isCancellationError(error)) { return { text: localize('studio.external.denied', '工具调用已跳过或确认已失效。请勿自动重试。'), outcome: 'denied' }; }
					return { text: source.type === 'extension' ? localize('studio.extension.error', '扩展工具调用失败，请检查扩展状态。') : error instanceof Error ? error.message : String(error), outcome: 'error' };
				} finally {
					signal.removeEventListener('abort', cancel);
					cancellation.dispose();
				}
			},
		});
	}
	return result;
}
