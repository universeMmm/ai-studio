/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import type { InputRecord } from './inputRecord.js';
import type { ModelPlan } from './modelPlan.js';

/** The route and generation options are private to this submitted question.
 * Neither value identifies an account or authorizes a new model request. */
export interface ModelInputReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly route: string;
	readonly parameters: string;
}

export interface ModelInputBinding {
	readonly repository: string;
	readonly question: string;
	readonly route: string;
	readonly parameters: string;
	readonly images: boolean;
}

export type ModelInputState = 'same' | 'modelChanged' | 'parametersChanged' | 'bothChanged' | 'unavailable';

async function digest(parts: readonly unknown[]): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	try {
		return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
	} finally {
		bytes.fill(0);
	}
}

const version = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Use normalized POST fields, not the settings UI. Never accept a URL with
 * account information, a query (which may select a deployment) or a fragment. */
export async function prepareModelInput(repository: string, question: string, plan: ModelPlan) {
	try {
		const { provider, source, fields, cache, contextTokens, url } = plan;
		if (!version(repository) || !version(question) || (provider !== 'openai' && provider !== 'anthropic')
			|| !['user', 'project', 'fallback'].includes(source) || !Number.isSafeInteger(contextTokens) || contextTokens < 4096
			|| typeof cache !== 'boolean' || (provider === 'openai' && cache) || typeof url !== 'string' || /[?#]/.test(url)) { return; }
		const endpoint = new URL(url);
		if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.href !== url
			|| !endpoint.pathname.endsWith(provider === 'openai' ? '/chat/completions' : '/v1/messages')) { return; }
		const { model, ...generation } = fields;
		if (typeof model !== 'string' || !model.trim() || !model.isWellFormed() || generation.stream !== true
			|| Object.keys(generation).some(key => !['stream', 'max_tokens', 'max_completion_tokens', 'temperature', 'thinking', 'reasoning_effort', 'output_config'].includes(key))
			|| Object.hasOwn(generation, 'max_tokens') === Object.hasOwn(generation, 'max_completion_tokens')) { return; }
		const output = generation.max_tokens ?? generation.max_completion_tokens;
		if (typeof output !== 'number' || !Number.isSafeInteger(output) || output < 1 || output > contextTokens / 4) { return; }
		const [route, parameters] = await Promise.all([
			digest(['studio-chat-route-v1', repository, question, provider, url, model, source]),
			digest(['studio-chat-parameters-v1', repository, question, contextTokens, cache, Object.keys(generation).sort().map(key => [key, generation[key]])]),
		]);
		return { route, parameters };
	} catch { return; }
}

export async function reviewModelInput(binding: ModelInputBinding, plan: ModelPlan | undefined): Promise<ModelInputState> {
	if (!plan || !version(binding.route) || !version(binding.parameters)) { return 'unavailable'; }
	const current = await prepareModelInput(binding.repository, binding.question, plan);
	if (!current) { return 'unavailable'; }
	const sameModel = current.route === binding.route;
	const sameParameters = current.parameters === binding.parameters;
	return sameModel ? sameParameters ? 'same' : 'parametersChanged' : sameParameters ? 'modelChanged' : 'bothChanged';
}

export function validModelInput(receipt: ModelInputReceipt, record: InputRecord): boolean {
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== 4
		|| !['v', 'attempt', 'route', 'parameters'].every(key => Object.hasOwn(receipt, key))
		|| receipt.v !== 1 || !version(receipt.route) || !version(receipt.parameters)
		|| !record.question || record.question.attempt !== receipt.attempt || record.retryOf !== undefined
		|| (record.projectSettings ?? record.projectTemplate)?.attempt !== receipt.attempt) { return false; }
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	return !!attempt?.scope && !!attempt.budget && attempt.purpose === 'chat' && attempt.delegate === undefined
		&& (attempt.provider === 'openai' || attempt.provider === 'anthropic');
}
