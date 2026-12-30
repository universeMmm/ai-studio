/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — OpenAI / Custom Provider
 *  Uses native fetch() to call any OpenAI-compatible API — no npm SDK needed.
 *--------------------------------------------------------------------------------------------*/

import { decodeToolArguments, ModelTurnError } from './toolRuntime.js';
import { providerEvents } from './providerEvents.js';
import { AIKeylessEndpoint, getModelRequestKey } from './aiSecurityConfiguration.js';
import { attemptCharge, describeUnexpectedModelStop, modelEndpoint, parseModelEvent, postModelRequest, UnsupportedStreamOptionsError } from './modelTransport.js';
import { ModelRequestTrace } from './modelRequestTrace.js';
import { localize } from '../../../nls.js';
import { applyOpenAIReasoning, isDeepSeekReasoningModel } from './aiReasoning.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { ILogService } from '../../../platform/log/common/log.js';
import type { IAIProvider } from './aiProvider.js';
import type { IndexEmbeddingRoute } from './indexEmbedding.js';
import type {
	AIMessage, AIMessageContent, StopReason, AITool, AIRequestOptions, AIStreamCallbacks,
	AICompletionOptions, AICompletionCallbacks, FileContext, AIModel,
} from './aiTypes.js';
import { withSystemPrompt, COMPLETION_SYSTEM_PROMPT } from './systemPrompt.js';

// Trailing usage is allowed. A second choice or a later stop must never
// turn e.g. a token limit into a successfully completed text replacement.
function isComparisonChunk(choices: unknown, finished: boolean): boolean {
	if (choices === undefined) { return true; }
	if (!Array.isArray(choices)) { return false; }
	if (!choices.length) { return true; }
	const choice = choices[0];
	if (finished || choices.length !== 1 || !choice || typeof choice !== 'object' || Array.isArray(choice)) { return false; }
	const { index = 0, delta } = choice;
	if (index !== 0 || delta?.refusal || delta?.function_call) { return false; }
	return delta?.content === undefined || delta.content === null || typeof delta.content === 'string';
}

export class CustomProvider extends Disposable implements IAIProvider {
	declare readonly _serviceBrand: undefined;
	readonly id = 'openai';
	readonly label = 'OpenAI';
	private readonly apiKey: string;

	constructor(
		private readonly apiBase: string,
		credential: string | AIKeylessEndpoint,
		private readonly modelId: string,
		@ILogService private readonly logService: ILogService,
	) {
		super();
		this.apiKey = getModelRequestKey(this.id, apiBase, credential);
	}

	// ── Streaming Chat ───────────────────────────────────────

	matchesChatTarget(model: string, base: string): boolean {
		return this.modelId === model && this.apiBase === base;
	}

	streamChat(messages: AIMessage[], tools: AITool[], options: AIRequestOptions, callbacks: AIStreamCallbacks): AbortController {
		const ctl = new AbortController();
		this._streamChat(messages, tools, options, callbacks, ctl.signal);
		return ctl;
	}

	private async _streamChat(messages: AIMessage[], tools: AITool[], options: AIRequestOptions, callbacks: AIStreamCallbacks, signal: AbortSignal): Promise<void> {
		const comparison = options.singleTextComparison;
		const trace = options.onRequestTrace && new ModelRequestTrace(this.id, options.onRequestTrace, undefined,
			comparison && isDeepSeekReasoningModel(this.modelId, this.apiBase));
		try {
			if (!!comparison !== !!trace?.isTextPair || comparison && options.model !== this.modelId) { throw new Error('Comparison request changed.'); }
			const body: Record<string, unknown> = {
				model: this.modelId,
				max_tokens: options.maxTokens || 16000,
				temperature: options.temperature ?? 0,
				messages: this._convertMessages(options.connectionTest ? messages : withSystemPrompt(messages)),
				// A user-triggered probe sends exactly one minimal request, including
				// to servers that reject the optional usage extension.
				...(options.connectionTest ? {} : { stream_options: { include_usage: true } }),
				stream: true,
			};
			applyOpenAIReasoning(body, this.modelId, this.apiBase, options.reasoningEffort);
			if (tools.length) { body.tools = tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })); }

			let res: Response;
			try {
				res = await this._fetch('/chat/completions', body, signal, trace);
			} catch (err) {
				// Some compatible endpoints explicitly reject this optional OpenAI field.
				if (comparison || !(err instanceof UnsupportedStreamOptionsError)) { throw err; }
				delete body.stream_options;
				trace?.retry();
				res = await this._fetch('/chat/completions', body, signal, trace);
			}
			const calls = new Map<number, { id: string; name: string; args: string }>();
			let reason: StopReason = 'end_turn';
			let finished = false;
			for await (const data of providerEvents(res)) {
				if (data.trim() === '[DONE]') { finished = true; break; }
				const event = parseModelEvent(data);
				if (comparison && !isComparisonChunk(event.choices, finished)) { throw new Error('Invalid comparison response.'); }
				if (event.usage) {
					const { prompt_tokens, completion_tokens } = event.usage;
					if (!comparison) { callbacks.onUsage?.({ inputTokens: prompt_tokens ?? 0, outputTokens: completion_tokens ?? 0 }); }
					else if (Number.isSafeInteger(prompt_tokens) && Number.isSafeInteger(completion_tokens)) {
						callbacks.onUsage?.({ inputTokens: prompt_tokens, outputTokens: completion_tokens, charge: attemptCharge(event.usage) });
					}
				}
				const choice = event.choices?.[0];
				if (typeof choice?.delta?.reasoning_content === 'string') { callbacks.onReasoning?.(choice.delta.reasoning_content); }
				if (choice?.delta?.content) { callbacks.onToken(choice.delta.content); }
				for (const fragment of choice?.delta?.tool_calls ?? []) {
					const index = fragment.index ?? 0;
					const call = calls.get(index) ?? { id: '', name: '', args: '' };
					if (fragment.id) { call.id = fragment.id; }
					call.name += fragment.function?.name ?? '';
					call.args += fragment.function?.arguments ?? '';
					calls.set(index, call);
				}
				if (choice?.finish_reason) {
					finished = true;
					switch (choice.finish_reason) {
						case 'stop': reason = 'end_turn'; break;
						case 'tool_calls': reason = 'tool_use'; break;
						case 'length': reason = 'max_tokens'; break;
						default: throw new ModelTurnError('error', describeUnexpectedModelStop(choice.finish_reason));
					}
				}
			}
			signal.throwIfAborted();
			if (!finished) { throw new Error('Incomplete model stream: missing completion event.'); }
			if (calls.size && reason === 'max_tokens') { throw new ModelTurnError('max_tokens', 'Incomplete model tool call batch: output token limit reached.'); }
			for (const [, call] of [...calls].sort(([left], [right]) => left - right)) {
				const { input, error } = decodeToolArguments(call.args);
				callbacks.onToolUse(call.name, input, call.id, error);
			}
			callbacks.onDone(reason === 'max_tokens' ? reason : calls.size ? 'tool_use' : reason);
		} catch (err: unknown) {
			trace?.failed(signal.aborted);
			if (err instanceof Error && err.name === 'AbortError') {
				if (comparison && !signal.aborted) { callbacks.onError(new Error('Comparison stream interrupted.')); }
			} else {
				this.logService.error('[CustomProvider]', err);
				callbacks.onError(err instanceof Error ? err : new Error(String(err)));
			}
		}
	}

	// ── Streaming Completion ─────────────────────────────────

	streamCompletion(prefix: string, suffix: string, fc: FileContext, options: AICompletionOptions, callbacks: AICompletionCallbacks): AbortController {
		const ctl = new AbortController();
		this._streamCompletion(prefix, suffix, fc, options, callbacks, ctl.signal);
		return ctl;
	}

	private async _streamCompletion(prefix: string, suffix: string, fc: FileContext, options: AICompletionOptions, callbacks: AICompletionCallbacks, signal: AbortSignal): Promise<void> {
		try {
			const body = { model: this.modelId, max_tokens: options.maxTokens || 4096, temperature: options.temperature ?? 0, messages: [{ role: 'system', content: COMPLETION_SYSTEM_PROMPT(fc.languageId, fc.filePath) }, { role: 'user', content: `<code_before>\n${prefix}\n</code_before>\n<code_after>\n${suffix}\n</code_after>` }], stream: true };
			const res = await this._fetch('/chat/completions', body, signal);
			let full = '';
			for await (const data of providerEvents(res)) {
				if (data.trim() === '[DONE]') { break; }
				const token = parseModelEvent(data).choices?.[0]?.delta?.content;
				if (typeof token === 'string' && token) { full += token; callbacks.onToken(token); }
			}
			signal.throwIfAborted();
			callbacks.onDone(full);
		} catch (err: unknown) { if (!(err instanceof Error && err.name === 'AbortError')) { callbacks.onError(err instanceof Error ? err : new Error(String(err))); } }
	}

	// ── Embeddings + Models ──────────────────────────────────

	async embed(texts: string[], signal: AbortSignal = new AbortController().signal, route?: IndexEmbeddingRoute): Promise<number[][]> {
		// Reuse this connection's credential only at its original, exact base.
		if (route && (route.provider !== this.id || route.endpoint !== this.apiBase)) {
			throw new Error(localize('studio.models.embeddingConnection', '向量服务与当前连接不匹配。'));
		}
		const res = await this._fetch('/embeddings', { model: route?.model ?? 'text-embedding-3-small', input: texts, dimensions: route?.dimensions }, signal);
		const json: { data?: { index?: number; embedding: number[] }[] } = await res.json().catch(() => {
			signal.throwIfAborted();
			throw new Error(localize('studio.models.invalidEmbedding', '向量服务返回的数据格式无效。'));
		});
		if (!Array.isArray(json?.data) || json.data.length !== texts.length) { throw new Error('Invalid embedding response length'); }
		if (json.data.some(item => item.index !== undefined)) {
			json.data.sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
			if (json.data.some((item, index) => item.index !== index)) { throw new Error('Invalid embedding response order'); }
		}
		return json.data.map(d => d.embedding);
	}

	async listModels(): Promise<AIModel[]> {
		return [
			{ id: 'gpt-5', name: 'GPT-5', maxTokens: 128000, supportsThinking: true, supportsPromptCaching: false },
			{ id: 'gpt-4o', name: 'GPT-4o', maxTokens: 128000, supportsThinking: false, supportsPromptCaching: false },
			{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', maxTokens: 384000, supportsThinking: true, supportsPromptCaching: false },
			{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', maxTokens: 384000, supportsThinking: true, supportsPromptCaching: false },
		];
	}

	// ── Helpers ──────────────────────────────────────────────

	private async _fetch(path: string, body: unknown, signal: AbortSignal, trace?: ModelRequestTrace): Promise<Response> {
		const url = modelEndpoint(this.apiBase);
		url.pathname = url.pathname.replace(/\/+$/, '') + path;
		return postModelRequest(url.href, {
			...(this.apiKey ? { Authorization: 'Bearer ' + this.apiKey } : {}),
			'HTTP-Referer': 'ai-studio', 'X-Title': 'AI Studio',
		}, body, signal, trace);
	}

	private _convertMessages(messages: AIMessage[]): unknown[] {
		const result: unknown[] = [];
		const requiresReasoning = isDeepSeekReasoningModel(this.modelId, this.apiBase);
		let pendingImages: ReturnType<typeof imagePart>[] = [];
		const flushImages = () => {
			if (pendingImages.length) {
				result.push({ role: 'user', content: pendingImages });
				pendingImages = [];
			}
		};
		for (const msg of messages) {
			// DeepSeek requires this field on every assistant turn when tools are present,
			// including older text-only history that predates reasoning preservation.
			const reasoning = msg.role === 'assistant' && requiresReasoning
				? { reasoning_content: msg.reasoningContent ?? '' } : {};
			if (msg.role !== 'tool') {
				flushImages();
			}
			if (typeof msg.content === 'string') {
				result.push({ role: msg.role, content: msg.content, ...reasoning, ...(msg.toolCallId ? { tool_call_id: msg.toolCallId } : {}) });
				continue;
			}
			if (msg.role === 'tool') {
				const results = msg.content.filter(block => block.type === 'tool_result');
				if (!results.length) {
					results.push({ type: 'tool_result', tool_use_id: msg.toolCallId, content: msg.content });
				}
				for (const block of results) {
					const parts = block.content;
					let text = '';
					if (typeof parts === 'string') {
						text = parts;
					} else if (parts) {
						for (const part of parts) {
							if (part.type === 'text') { text += part.text ?? ''; }
							if (part.type === 'image' && part.source) { pendingImages.push(imagePart(part.source)); }
						}
					}
					// Chat Completions accepts images on user messages, while tool messages carry text and the call ID.
					result.push({ role: 'tool', tool_call_id: block.tool_use_id ?? msg.toolCallId, content: text });
				}
				continue;
			}
			const toolCalls = msg.content.filter(block => block.type === 'tool_use').map(block => ({
				id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
			}));
			const parts: ({ type: 'text'; text: string } | ReturnType<typeof imagePart>)[] = [];
			for (const block of msg.content) {
				if (block.type === 'text') { parts.push({ type: 'text', text: block.text ?? '' }); }
				if (block.type === 'image' && block.source) { parts.push(imagePart(block.source)); }
			}
			const content = parts.every(part => part.type === 'text') ? parts.map(part => part.text).join('') : parts;
			result.push({ role: msg.role, content: content || null, ...reasoning, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
		}
		flushImages();
		return result;
	}
}

function imagePart(source: NonNullable<AIMessageContent['source']>) {
	return { type: 'image_url' as const, image_url: { url: `data:${source.media_type};base64,${source.data}` } };
}
