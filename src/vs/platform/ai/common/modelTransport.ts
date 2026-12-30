/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { localize } from '../../../nls.js';
import type { ModelRequestTrace } from './modelRequestTrace.js';

/** Keep request validation errors and user cancellation out of connection health. */
export class ModelConnectionError extends Error {
	constructor(message: string, readonly status?: number) { super(message); }
}

/** Only explicitly denominated, provider-reported amounts can be shown.
 * Never infer a price from a model name or an incomplete token count. */
export function attemptCharge(value: unknown) {
	if (!value || typeof value !== 'object') { return; }
	const { cost, currency } = value as Record<string, unknown>;
	return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)
		? { amount: cost, currency } : undefined;
}

/** Append provider routes to pathname, never to the endpoint's query string.
 * Invalid URL errors can carry the full input, including credentials. */
export function modelEndpoint(endpoint: string): URL {
	try {
		const url = new URL(endpoint);
		if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !endpoint.includes('#')) { return url; }
	} catch { /* Only expose the fixed diagnostic below. */ }
	throw new ExpectedError(localize('studio.models.invalidEndpoint', '请输入有效的 HTTP(S) 服务地址，不要在地址中包含账号、密码或片段。'));
}

export type ModelResponseIssue = 'authentication' | 'modelNotFound' | 'rateLimit' | 'unavailable';
export type ModelCheckFailure = ModelResponseIssue | 'timeout' | 'network' | 'protocol' | 'unsupported' | 'invalidInput';
// A stream may carry a provider error after HTTP 200. Keep only a fixed
// classification and preserve the original Error/ExpectedError retry policy.
const responseIssues = new WeakMap<Error, ModelResponseIssue>();
export function modelResponseIssue(error: unknown): ModelResponseIssue | undefined {
	return error instanceof Error ? responseIssues.get(error) : undefined;
}

function classified(error: Error, issue: ModelResponseIssue): Error {
	responseIssues.set(error, issue);
	return error;
}

/** The OpenAI client can retry once without its optional usage field. */
export class UnsupportedStreamOptionsError extends ExpectedError { }

const contextLimit = localize('studio.models.contextLimit', '请求超出模型的上下文窗口。请缩短输入、减少附件或降低回复词元上限。');
const invalidResponse = localize('studio.models.invalidResponse', '模型服务返回的数据格式无效。');

function exceedsContextLimit(value: unknown): boolean {
	return typeof value === 'string' && /context_length_exceeded|(?:model_)?context_window_exceeded|maximum context length|exceeds? (?:the )?(?:maximum )?context (?:length|window)|prompt is too long|input is too long/i.test(value);
}

/** Only inspect a bounded prefix for compatibility and context-limit hints. Never
 * put remote text into errors, causes, logs or the persisted conversation. */
async function readErrorPrefix(response: Response, signal: AbortSignal): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) { return ''; }
	const decoder = new TextDecoder();
	let text = '';
	let remaining = 8192;
	try {
		while (remaining > 0) {
			const { value, done } = await reader.read();
			if (done) { break; }
			text += decoder.decode(value.subarray(0, remaining), { stream: true });
			remaining -= value.length;
		}
		return text + decoder.decode();
	} catch {
		signal.throwIfAborted();
		return '';
	} finally {
		void reader.cancel().catch(() => { });
		reader.releaseLock();
	}
}

function streamError(error: unknown): Error {
	const fields = error as { code?: unknown; type?: unknown; message?: unknown } | null;
	const code = fields?.code ?? fields?.type;
	if (exceedsContextLimit(code) || exceedsContextLimit(fields?.message)) { return new ExpectedError(contextLimit); }
	switch (code) {
		case 'invalid_api_key':
		case 'authentication_error':
		case 'permission_error':
			return classified(new ExpectedError(localize('studio.models.streamAuth', '模型服务拒绝访问，请检查 API 密钥和权限。')), 'authentication');
		case 'model_not_found':
		case 'not_found_error':
			return classified(new Error(localize('studio.models.streamError', '模型服务中断了响应，请稍后重试。')), 'modelNotFound');
		case 'invalid_request_error':
			return new ExpectedError(localize('studio.models.streamInvalid', '模型服务拒绝了请求，请检查模型 ID 和输入内容。'));
		case 'rate_limit_error':
		case 'rate_limit_exceeded':
			return classified(new Error(localize('studio.models.streamLimited', '模型服务已达到请求限额，请稍后重试。')), 'rateLimit');
		case 'overloaded_error':
		case 'server_error':
			return classified(new Error(localize('studio.models.streamOverloaded', '模型服务繁忙，请稍后重试。')), 'unavailable');
		default:
			return new Error(localize('studio.models.streamError', '模型服务中断了响应，请稍后重试。'));
	}
}

/** Parse provider events here because even a JSON SyntaxError can quote sensitive input. */
export function parseModelEvent(data: string) {
	let event;
	try { event = JSON.parse(data); }
	catch { throw new Error(invalidResponse); }
	if (!event || typeof event !== 'object' || Array.isArray(event)) { throw new Error(invalidResponse); }
	if (event.error || event.type === 'error') { throw streamError(event.error); }
	return event;
}

export function describeUnexpectedModelStop(reason: unknown): string {
	if (exceedsContextLimit(reason)) { return contextLimit; }
	if (reason === 'content_filter' || reason === 'refusal') {
		return localize('studio.models.filtered', '模型服务已停止生成，请调整请求内容。');
	}
	return localize('studio.models.incomplete', '模型提前停止生成，本次回复未完成。');
}

export async function postModelRequest(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal, trace?: ModelRequestTrace): Promise<Response> {
	signal.throwIfAborted();
	const payload = JSON.stringify(body);
	if (trace?.isTextPair && !trace.allowsTextPair(payload)) {
		throw new ExpectedError(localize('studio.models.comparisonChanged', '比较请求与确认的内容不同，已停止发送。'));
	}
	let response: Response;
	try {
		// Neither ambient credentials nor redirect targets are part of the approved endpoint.
		const pending = fetch(url, {
			method: 'POST', redirect: 'error', credentials: 'omit',
			headers: { 'Content-Type': 'application/json', ...headers }, body: payload, signal,
		});
		trace?.submitted(payload, url, headers['anthropic-beta'] === 'prompt-caching-2024-07-31');
		response = await pending;
		trace?.response(response.status);
	} catch (error) {
		if (signal.aborted || error instanceof Error && error.name === 'AbortError') { throw error; }
		throw new ModelConnectionError(localize('studio.models.unreachable', '无法连接模型服务，请检查地址、网络和代理。'));
	}
	if (response.ok) { return response; }
	const status = response.status;
	if (status === 400 || status === 422) {
		const hint = await readErrorPrefix(response, signal);
		if (exceedsContextLimit(hint)) { throw new ExpectedError(contextLimit); }
		if (body && typeof body === 'object' && Object.hasOwn(body, 'stream_options') && /stream_options|include_usage/i.test(hint)) {
			throw new UnsupportedStreamOptionsError(localize('studio.models.noUsage', '模型服务不支持流式用量统计（HTTP {0}）。', status));
		}
	} else {
		void response.body?.cancel().catch(() => { });
	}
	if (status === 401 || status === 403 || status === 404 || status === 408 || status >= 500) {
		throw new ModelConnectionError(status === 401 || status === 403
			? localize('studio.models.unauthorized', '模型服务拒绝访问（HTTP {0}），请检查密钥和权限。', status)
			: localize('studio.models.unavailable', '模型服务不可用（HTTP {0}），请检查地址和模型 ID。', status), status);
	}
	if (status === 429) { throw classified(new Error(localize('studio.models.rateLimit', '模型服务已达到请求限额（HTTP 429），请稍后重试。')), 'rateLimit'); }
	if (status === 413) { throw new ExpectedError(localize('studio.models.requestTooLarge', '请求过大（HTTP 413），请缩短输入或减少附件。')); }
	throw new ExpectedError(localize('studio.models.rejected', '模型请求失败（HTTP {0}），请检查输入和模型设置。', status));
}
