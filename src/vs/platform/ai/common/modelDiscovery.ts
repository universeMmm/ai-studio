/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../nls.js';
import { getLocalModelEndpoint, getModelRequestKey } from './aiSecurityConfiguration.js';
import { isModelContextWindow } from './contextCompaction.js';
import { abortable } from './indexCancellation.js';
import { type ModelCheckFailure, modelEndpoint } from './modelTransport.js';

export interface DiscoveredModel {
	readonly id: string;
	readonly name?: string;
	/** Total context window declared by this provider for this exact model. */
	readonly contextWindowTokens?: number;
}

function declaredWindow(row: Record<string, unknown>): number | undefined {
	const values = ['context_window', 'context_length'].filter(key => Object.hasOwn(row, key)).map(key => row[key]);
	const [first] = values;
	return isModelContextWindow(first) && values.every(value => value === first) ? first : undefined;
}

export interface ModelDiscoveryOptions {
	readonly endpoint: string;
	readonly apiType: string;
	readonly apiKey?: string;
	readonly allowKeyless?: boolean;
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 10_000;
const MAX_PAGES = 20;

export class ModelDiscoveryError extends Error {
	constructor(message: string, readonly kind: ModelCheckFailure = 'protocol', readonly status?: number) { super(message); }
}

function httpFailure(status: number): ModelDiscoveryError {
	if (status === 401 || status === 403) {
		return new ModelDiscoveryError(localize('studio.models.authenticationFailed', '获取模型列表失败（HTTP {0}），请检查 API 密钥和访问权限。', status), 'authentication', status);
	}
	if (status === 404 || status === 405) {
		return new ModelDiscoveryError(localize('studio.models.notSupported', '服务未提供模型列表接口（HTTP {0}），可继续手动输入模型 ID。', status), 'unsupported', status);
	}
	const issue = status === 408 ? 'timeout' : status === 429 ? 'rateLimit' : status >= 500 ? 'unavailable' : 'protocol';
	return new ModelDiscoveryError(localize('studio.models.httpFailed', '获取模型列表失败（HTTP {0}），请稍后重试。', status), issue, status);
}

/** Fetch through the same Chromium session/system proxy as the model providers. */
export async function discoverModels(options: ModelDiscoveryOptions): Promise<readonly DiscoveredModel[]> {
	if (options.signal?.aborted) { throw new DOMException('Aborted', 'AbortError'); }
	let url: URL;
	try {
		if (options.apiType !== 'openai' && options.apiType !== 'anthropic') { throw new Error(); }
		url = modelEndpoint(options.endpoint.trim() || (options.apiType === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'));
	} catch {
		throw new ModelDiscoveryError(localize('studio.models.invalidEndpoint', '请输入有效的 HTTP(S) 服务地址，不要在地址中包含账号、密码或片段。'), 'invalidInput');
	}
	const path = url.pathname.replace(/\/+$/, '');
	if (!path.endsWith('/models')) {
		url.pathname = path + (options.apiType === 'anthropic' && !path.endsWith('/v1') ? '/v1/models' : '/models');
	} else {
		url.pathname = path;
	}
	const headers: Record<string, string> = { Accept: 'application/json' };
	const endpoint = options.endpoint.trim();
	let apiKey: string;
	try {
		apiKey = getModelRequestKey(options.apiType, endpoint, options.allowKeyless === true
			? getLocalModelEndpoint(options.apiType, endpoint) ?? ''
			: options.apiKey ?? '');
	} catch { throw new ModelDiscoveryError(localize('studio.models.keyRequired', '请输入 API 密钥。仅本机回环地址可勾选免密连接。'), 'invalidInput'); }
	if (options.apiType === 'anthropic') {
		// Keep the existing provider's protocol version for compatible endpoints.
		headers['anthropic-version'] = '2023-06-01';
		if (apiKey) { headers['x-api-key'] = apiKey; }
		url.searchParams.set('limit', '1000');
	} else if (apiKey) {
		headers['Authorization'] = 'Bearer ' + apiKey;
	}
	const controller = new AbortController();
	const cancel = () => controller.abort();
	options.signal?.addEventListener('abort', cancel, { once: true });
	let timedOut = false;
	const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15_000;
	const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
	const models = new Map<string, DiscoveredModel>();
	const cursors = new Set<string>();
	const budget = { remaining: MAX_RESPONSE_BYTES };
	try {
		for (let page = 0; page < MAX_PAGES; page++) {
			controller.signal.throwIfAborted();
			// Do not follow server-provided links or redirects with credentials. All
			// pagination URLs are derived from the user-selected origin and path.
			const response = await abortable(fetch(url.toString(), { method: 'GET', headers, signal: controller.signal, redirect: 'error', credentials: 'omit', cache: 'no-store' }), controller.signal);
			if (!response.ok) {
				void response.body?.cancel().catch(() => { });
				throw httpFailure(response.status);
			}
			const data = await readJson(response, controller.signal, budget);
			if (!isObject(data) || !Array.isArray(data.data)) { throw invalidResponse(); }
			let validRows = 0;
			for (const row of data.data) {
				if (!isObject(row) || !validString(row.id)) { continue; }
				validRows++;
				const id = row.id.trim();
				const name = validString(row.display_name) ? row.display_name.trim() : validString(row.name) ? row.name.trim() : undefined;
				const contextWindowTokens = declaredWindow(row);
				const previous = models.get(id);
				if (!previous) {
					models.set(id, { id, ...(name && name !== id ? { name } : {}), ...(contextWindowTokens && { contextWindowTokens }) });
				} else if (previous.contextWindowTokens !== undefined && previous.contextWindowTokens !== contextWindowTokens) {
					// Duplicate rows (including later pages) must agree. Keep the first
					// display name but never choose between conflicting declarations.
					models.set(id, { id, ...(previous.name && { name: previous.name }) });
				}
				if (models.size > MAX_MODELS) { throw responseTooLarge(); }
			}
			if (data.data.length && !validRows) { throw invalidResponse(); }
			controller.signal.throwIfAborted();
			if (options.apiType !== 'anthropic' || data.has_more !== true) { return [...models.values()]; }
			if (!validRows || !validString(data.last_id) || cursors.has(data.last_id)) { throw invalidResponse(); }
			cursors.add(data.last_id);
			url.searchParams.set('after_id', data.last_id);
			url.searchParams.delete('before_id');
		}
		throw responseTooLarge();
	} catch (error) {
		if (options.signal?.aborted) { throw new DOMException('Aborted', 'AbortError'); }
		if (timedOut) { throw new ModelDiscoveryError(localize('studio.models.timeout', '获取模型列表超时，请检查服务地址或系统代理后重试。'), 'timeout'); }
		if (error instanceof ModelDiscoveryError) { throw error; }
		// Provider errors can echo request headers. Never display their body or the
		// raw transport error, which may contain secrets from the configured URL.
		throw new ModelDiscoveryError(localize('studio.models.networkError', '无法获取模型列表，请检查服务地址、网络和系统代理。为保护密钥，模型列表请求不接受重定向。'), 'network');
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener('abort', cancel);
		controller.abort();
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value);
}

function invalidResponse(): ModelDiscoveryError {
	return new ModelDiscoveryError(localize('studio.models.invalidResponse', '服务返回的模型列表格式无效，可继续手动输入模型 ID。'));
}

function responseTooLarge(): ModelDiscoveryError {
	return new ModelDiscoveryError(localize('studio.models.responseTooLarge', '服务返回的模型列表过大，可继续手动输入模型 ID。'));
}

async function readJson(response: Response, signal: AbortSignal, budget: { remaining: number }): Promise<unknown> {
	const declaredLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(declaredLength) && declaredLength > budget.remaining) {
		void response.body?.cancel().catch(() => { });
		throw responseTooLarge();
	}
	if (!response.body) { throw invalidResponse(); }
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	try {
		while (true) {
			signal.throwIfAborted();
			const { done, value } = await abortable(reader.read(), signal);
			if (done) { break; }
			budget.remaining -= value.byteLength;
			if (budget.remaining < 0) { throw responseTooLarge(); }
			chunks.push(decoder.decode(value, { stream: true }));
		}
		chunks.push(decoder.decode());
		signal.throwIfAborted();
		try { return JSON.parse(chunks.join('')); } catch { throw invalidResponse(); }
	} finally {
		void reader.cancel().catch(() => { });
		reader.releaseLock();
	}
}
