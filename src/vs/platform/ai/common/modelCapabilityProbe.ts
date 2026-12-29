/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../nls.js';
import { NullLogService } from '../../log/common/log.js';
import { AIKeylessEndpoint, getModelRequestKey } from './aiSecurityConfiguration.js';
import { AITool } from './aiTypes.js';
import { AnthropicProvider } from './anthropicProvider.js';
import { CustomProvider } from './customProvider.js';
import { abortable } from './indexCancellation.js';
import { type ModelCheckFailure, ModelConnectionError, modelEndpoint, modelResponseIssue } from './modelTransport.js';

export type ModelCapability = 'chat' | 'tools' | 'embeddings';

export class ModelProbeError extends ModelConnectionError {
	constructor(readonly kind: ModelCheckFailure, message: string, status?: number) { super(message, status); }
}

export interface ModelCapabilityProbe {
	readonly capability: ModelCapability;
	readonly endpoint: string;
	readonly apiType: string;
	readonly modelId: string;
	readonly credential: string | AIKeylessEndpoint;
	readonly signal: AbortSignal;
	readonly timeoutMs?: number;
}

const testTool: AITool = {
	name: 'connection_test',
	description: 'Return a test value without executing any action.',
	input_schema: { type: 'object', properties: { value: { type: 'string', enum: ['ok'] } }, required: ['value'] },
};

function probeFailure(error: unknown, capability: ModelCapability, status?: number): ModelProbeError {
	const issue = modelResponseIssue(error);
	if (error instanceof ModelConnectionError) { status = error.status; }
	if (status === 401 || status === 403 || issue === 'authentication') {
		return new ModelProbeError('authentication', localize('studio.models.probeAuth', '鉴权失败，请检查 API 密钥和模型访问权限。'), status);
	}
	if (status === 404 || issue === 'modelNotFound') {
		return new ModelProbeError('modelNotFound', localize('studio.models.probeNotFound', '未找到模型或对应的接口，请核对模型 ID 和服务地址。'), status);
	}
	if (status === 408) { return new ModelProbeError('timeout', localize('studio.models.probeTimeout', '验证超时，请检查服务后重试。'), status); }
	if (status === 429 || issue === 'rateLimit') {
		return new ModelProbeError('rateLimit', localize('studio.models.probeLimited', '已达到请求限额，请稍后重试。'), status);
	}
	if (status !== undefined && status >= 500 || issue === 'unavailable') {
		return new ModelProbeError('unavailable', localize('studio.models.probeUnavailable', '模型服务暂时不可用，请稍后重试。'), status);
	}
	if (error instanceof ModelConnectionError && status === undefined) {
		return new ModelProbeError('network', localize('studio.models.probeNetwork', '无法连接模型服务，请检查地址、网络和代理。验证请求不接受重定向。'));
	}
	return new ModelProbeError('protocol', capability === 'tools'
		? localize('studio.models.probeToolsFailed', '没有收到有效的测试工具调用，请检查协议和模型的工具支持。')
		: localize('studio.models.probeFailed', '没有收到有效响应，请核对接口协议和模型 ID。'), status);
}

/** Test just one capability against an unsaved draft. No workspace, tool executor,
 * credential writes or active model service is available to this function. */
export async function probeModelCapability(options: ModelCapabilityProbe): Promise<void> {
	const { endpoint, apiType, capability, credential, signal } = options;
	const modelId = options.modelId.trim();
	if (signal.aborted) { throw new DOMException('Aborted', 'AbortError'); }
	if (!endpoint.trim() || !modelId) { throw new ModelProbeError('invalidInput', localize('studio.models.probeIncomplete', '请填写服务地址和模型 ID。')); }
	if (apiType !== 'openai' && apiType !== 'anthropic') {
		throw new ModelProbeError('unsupported', localize('studio.models.probeProtocol', '当前接口协议不受支持。'));
	}
	try { modelEndpoint(endpoint); }
	catch { throw new ModelProbeError('invalidInput', localize('studio.models.invalidEndpoint', '请输入有效的 HTTP(S) 服务地址，不要在地址中包含账号、密码或片段。')); }
	if (capability === 'embeddings' && apiType === 'anthropic') {
		throw new ModelProbeError('unsupported', localize('studio.models.noEmbeddings', '当前 Anthropic 接口未提供向量服务。'));
	}
	try { getModelRequestKey(apiType, endpoint, credential); }
	catch { throw new ModelProbeError('invalidInput', localize('studio.models.keyRequired', '请输入 API 密钥。仅本机回环地址可勾选免密连接。')); }
	const log = new NullLogService();
	const provider = apiType === 'anthropic'
		? new AnthropicProvider(credential, modelId, endpoint, log)
		: new CustomProvider(endpoint, credential, modelId, log);
	const controller = new AbortController();
	const cancel = () => controller.abort();
	signal.addEventListener('abort', cancel, { once: true });
	const timer = setTimeout(cancel, options.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 20_000);
	let stream: AbortController | undefined;
	let status: number | undefined;
	try {
		if (capability === 'embeddings') {
			const [vector] = await abortable(provider.embed(['test'], controller.signal), controller.signal);
			if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) { throw new Error(); }
			return;
		}
		const tools = capability === 'tools';
		const content = tools ? 'Call connection_test once with value "ok".' : 'Reply with OK.';
		let hasText = false;
		let validCall = false;
		let callCount = 0;
		const result = new Promise<void>((resolve, reject) => {
			stream = provider.streamChat([{ role: 'user', content }], tools ? [testTool] : [], {
				model: modelId, connectionTest: true, maxTokens: 128, temperature: 0,
				thinking: false, cacheSystemPrompt: false, maxContextTokens: 1024,
				onRequestTrace: event => { if (event.stage === 'response') { status = event.status; } },
			}, {
				onToken: token => { hasText ||= !!token.trim(); },
				onToolUse: (name, input, id, error) => {
					callCount++;
					validCall = !error && typeof id === 'string' && !!id.trim() && name === testTool.name
						&& Object.keys(input).length === 1 && input['value'] === 'ok';
				},
				onToolResult() { },
				onError: reject,
				onDone: reason => {
					const complete = reason === 'end_turn' || reason === 'stop_sequence';
					if (tools ? reason === 'tool_use' && callCount === 1 && validCall : complete && hasText && !callCount) { resolve(); }
					else { reject(new Error()); }
				},
			});
		});
		await abortable(result, controller.signal);
	} catch (error) {
		if (signal.aborted) { throw new DOMException('Aborted', 'AbortError'); }
		if (controller.signal.aborted) { throw new ModelProbeError('timeout', localize('studio.models.probeTimeout', '验证超时，请检查服务后重试。'), status); }
		// Never forward raw transport errors, abort reasons or provider response bodies.
		throw probeFailure(error, capability, status);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', cancel);
		stream?.abort();
		provider.dispose();
		log.dispose();
	}
}
