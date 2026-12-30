/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../base/common/objects.js';
import { applyAnthropicEffort, applyOpenAIReasoning } from './aiReasoning.js';
import type { AIMessageRole, AIRequestOptions, AIRequestTraceEvent, AIRequestTraceMessage, AITool } from './aiTypes.js';
import type { ModelPlan } from './modelPlan.js';
import type { MemberConnectionCheck } from './teamModelInput.js';

const encoder = new TextEncoder();
type Notify = (event: AIRequestTraceEvent) => void;
type InstructionCheck = (wire: Record<string, unknown>, attempt: number, provider: AIRequestTraceEvent['provider'], deepSeek: boolean) => void;
const pendingChecks = new WeakMap<Notify, InstructionCheck>();
type ModelCheck = (wire: Record<string, unknown>, attempt: number, provider: AIRequestTraceEvent['provider'], url: string, cache: boolean) => void;
const pendingModels = new WeakMap<Notify, ModelCheck>();
type PairCheck = (wire: Record<string, unknown>, attempt: number, provider: AIRequestTraceEvent['provider'], deepSeek: boolean) => boolean;
const pendingPairs = new WeakMap<Notify, PairCheck>();

function serializedTools(provider: AIRequestTraceEvent['provider'], catalog?: readonly AITool[]): string | undefined {
	return catalog?.length ? JSON.stringify(catalog.map(({ name, description, input_schema }) => provider === 'anthropic'
		? { name, description, input_schema } : { type: 'function', function: { name, description, parameters: input_schema } })) : undefined;
}

/** Only pass the attempt number and tool match to the recorder. An observer never receives a
 * URL, live payload, header values or provider settings. The usage extension
 * can be omitted only on the built-in compatibility retry. */
export function observeSubmittedModel(notify: Notify, plan: ModelPlan, match: (attempt: number, sameTools: boolean) => void, catalog?: readonly AITool[]): void {
	const { provider, url, fields, cache } = plan;
	// Check the complete tool definitions in transport order. A same-size
	// substitution must not borrow another catalog's settings receipt.
	const expectedTools = serializedTools(provider, catalog);
	pendingModels.set(notify, (wire, attempt, actual, endpoint, cached) => {
		if (actual !== provider || endpoint !== url || cache !== cached || attempt > 2) { return; }
		const { messages, tools, system, stream_options, ...generation } = wire;
		if (!Array.isArray(messages) || tools !== undefined && !Array.isArray(tools)
			|| (provider === 'openai' ? system !== undefined : !Array.isArray(system) || attempt !== 1)) { return; }
		if (provider === 'openai' && attempt === 1 ? !equals(stream_options, { include_usage: true }) : stream_options !== undefined) { return; }
		if (equals(fields, generation)) { match(attempt, !!expectedTools && expectedTools === JSON.stringify(tools)); }
	});
}

/** Verify the final, normalized POST destination, model and output limit.
 * No prompt, key or URL leaves the local check. */
export function observeSubmittedMember(notify: Notify, connection: MemberConnectionCheck, output: number, match: (attempt: number, sameTools: boolean) => void, catalog?: readonly AITool[]): void {
	if (pendingModels.has(notify)) { return; }
	const expectedTools = serializedTools(connection.provider, catalog);
	pendingModels.set(notify, (wire, attempt, provider, url) => {
		if (provider !== connection.provider || url !== connection.url || wire.model !== connection.model || wire.stream !== true
			|| attempt > (provider === 'openai' ? 2 : 1) || Object.hasOwn(wire, 'max_tokens') === Object.hasOwn(wire, 'max_completion_tokens')
			|| (wire.max_tokens ?? wire.max_completion_tokens) !== output || !connection.current()) { return; }
		match(attempt, !!expectedTools && expectedTools === JSON.stringify(wire.tools));
	});
}

/** An assignment is the first user message. Newly appended pause updates
 * must occupy the end of the same request, in order. A quote in a peer
 * report or an Anthropic tool result cannot substitute for either. */
export function observeSubmittedTaskInput(notify: Notify, systems: readonly string[], task: string | undefined, updates: readonly string[],
	match: (attempt: number, rules: boolean, supplements: boolean) => void): void {
	if (!systems.length || pendingChecks.has(notify)) { return; }
	pendingChecks.set(notify, (wire, attempt, provider) => {
		const messages = wire['messages'];
		if (!Array.isArray(messages) || Object.keys(wire).some(key => !requestFields.has(key))) { return; }
		if (provider === 'openai') {
			if (Object.hasOwn(wire, 'system') || !systems.every((content, index) => equals(messages[index], { role: 'system', content }))) { return; }
		} else if (provider === 'anthropic') {
			if (!equals(wire['system'], systems.map(text => ({ type: 'text', text })))) { return; }
		} else { return; }
		const first = provider === 'openai' ? systems.length : 0;
		// A second, unexpected instruction channel invalidates the check even
		// when the expected system prefix is still present.
		if (!isRecord(messages[first]) || messages[first]['role'] !== 'user'
			|| messages.some((item, index) => index >= first && isRecord(item) && (item['role'] === 'system' || item['role'] === 'developer'))) { return; }
		const start = messages.length - updates.length;
		const rules = !!task && task.isWellFormed() && equals(messages[first], { role: 'user', content: task });
		const supplements = updates.length > 0 && start > first && updates.every((content, index) =>
			content.length > 0 && content.isWellFormed() && equals(messages[start + index], { role: 'user', content }));
		match(attempt, rules, supplements);
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function matchesInstruction(message: unknown, expected: string): boolean {
	// These providers put only role and content on ordinary user messages.
	// Tool metadata, trailing tool results and image-only follow-ups must not
	// cause us to look back at a matching instruction from an earlier turn.
	if (!isRecord(message) || message['role'] !== 'user' || Object.keys(message).some(key => key !== 'role' && key !== 'content')) { return false; }
	const content = message['content'];
	if (typeof content === 'string') { return content === expected; }
	if (!Array.isArray(content)) { return false; }
	let found = false;
	for (const part of content) {
		if (!isRecord(part)) { return false; }
		if (part['type'] === 'image' && isRecord(part['source']) && typeof part['source']['data'] === 'string') { continue; }
		if (part['type'] === 'image_url' && isRecord(part['image_url']) && typeof part['image_url']['url'] === 'string') { continue; }
		if (found || part['type'] !== 'text' || typeof part['text'] !== 'string' || part['text'] !== expected) { return false; }
		found = true;
	}
	return found;
}

type ExpectedImage = { readonly media_type: string; readonly data: string };
type ExpectedHistory = readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];

// History only requires a canonical current instruction. The stronger image
// claim also compares the exact data in the order used by the agent.
function matchesImages(message: unknown, provider: AIRequestTraceEvent['provider'], text: string, images: readonly ExpectedImage[] | 'shape' | undefined): boolean {
	if (!images || !isRecord(message) || (provider !== 'openai' && provider !== 'anthropic')) { return false; }
	const content = message['content'];
	if (typeof content === 'string') { return images === 'shape' || images.length === 0; }
	if (!Array.isArray(content) || (images !== 'shape' && content.length !== images.length + 1) || !equals(content[0], { type: 'text', text })) { return false; }
	for (let index = 1; index < content.length; index++) {
		const image = images === 'shape' ? undefined : images[index - 1];
		if (images !== 'shape' && (!image?.data || !image.media_type)) { return false; }
		const part = content[index];
		if (!isRecord(part) || Object.keys(part).length !== 2) { return false; }
		if (provider === 'anthropic') {
			const source = part['source'];
			if (part['type'] !== 'image' || !isRecord(source) || Object.keys(source).length !== 3 || source['type'] !== 'base64'
				|| typeof source['media_type'] !== 'string' || typeof source['data'] !== 'string') { return false; }
			if (image && (source['media_type'] !== image.media_type || source['data'] !== image.data)) { return false; }
		} else {
			const source = part['image_url'];
			if (part['type'] !== 'image_url' || !isRecord(source) || Object.keys(source).length !== 1) { return false; }
			const url = source['url'];
			if (typeof url !== 'string' || !url.startsWith('data:') || url.indexOf(';base64,') <= 5) { return false; }
			if (!image) { continue; }
			// Compare in place without building another multi-megabyte data URL.
			const prefix = 'data:' + image.media_type + ';base64,';
			if (url.length !== prefix.length + image.data.length || !url.startsWith(prefix) || !url.endsWith(image.data)) { return false; }
		}
	}
	return true;
}

// Accept only the fields emitted by the built-in transports. Unknown prompt
// channels must not be mistaken for a single, unambiguous system prompt.
const requestFields = new Set([
	'model', 'messages', 'system', 'tools', 'stream', 'stream_options', 'temperature',
	'max_tokens', 'max_completion_tokens', 'thinking', 'reasoning_effort', 'output_config',
]);
const chatFields = new Set(['role', 'content', 'tool_calls', 'tool_call_id', 'reasoning_content']);

function systemText(wire: Record<string, unknown>, messages: readonly unknown[], provider: AIRequestTraceEvent['provider']): string | undefined {
	if (Object.keys(wire).some(key => !requestFields.has(key))) { return undefined; }
	let text: unknown;
	if (provider === 'openai') {
		const first = messages[0];
		if (Object.hasOwn(wire, 'system') || !isRecord(first) || first['role'] !== 'system' || Object.keys(first).length !== 2) { return undefined; }
		text = first['content'];
	} else if (provider === 'anthropic') {
		const system = wire['system'];
		if (!Array.isArray(system) || system.length !== 1 || !isRecord(system[0]) || system[0]['type'] !== 'text' || Object.keys(system[0]).length !== 2) { return undefined; }
		text = system[0]['text'];
	} else {
		// An extension's handoff is not a serialized provider request.
		return undefined;
	}
	for (let i = provider === 'openai' ? 1 : 0; i < messages.length; i++) {
		const message = messages[i];
		if (!isRecord(message) || Object.keys(message).some(key => !chatFields.has(key))) { return undefined; }
		const role = message['role'];
		if (role !== 'user' && role !== 'assistant' && !(provider === 'openai' && role === 'tool')) { return undefined; }
	}
	return typeof text === 'string' && text.trim() && text.isWellFormed() ? text : undefined;
}

// The first user turn follows the sole system prompt. Only complete pairs
// before the current instruction qualify, with no tools or hidden reasoning.
function matchesHistory(messages: readonly unknown[], provider: AIRequestTraceEvent['provider'], history: ExpectedHistory | undefined): boolean {
	const start = provider === 'openai' ? 1 : 0;
	if (!history?.length || history.length % 2 || messages.length !== start + history.length + 1) { return false; }
	for (let i = 0; i < history.length; i++) {
		const expected = history[i];
		const role = i % 2 ? 'assistant' : 'user';
		const message = messages[start + i];
		if (expected?.role !== role || typeof expected.content !== 'string' || !expected.content.trim() || !expected.content.isWellFormed()
			|| !isRecord(message) || message['role'] !== role || message['content'] !== expected.content) { return false; }
		// DeepSeek serializes an empty placeholder on ordinary assistant replies.
		const placeholder = provider === 'openai' && role === 'assistant' && message['reasoning_content'] === '';
		if (Object.keys(message).length !== (placeholder ? 3 : 2)) { return false; }
	}
	return true;
}

/** Register against a fresh listener before dispatch. Only the next trace using
 * this listener can check the instruction, including its compatibility retries.
 * Further arguments opt in to separate system, image and history checks.
 * Neither the callbacks nor trace events receive any request contents. */
export function observeSubmittedInstruction(notify: Notify, expected: string, match: (attempt: number) => void): void;
export function observeSubmittedInstruction(notify: Notify, expected: string, match: (attempt: number, systemMatches: boolean) => void, expectedSystem: string | undefined): void;
export function observeSubmittedInstruction(notify: Notify, expected: string, match: (attempt: number, systemMatches: boolean, imagesMatch: boolean) => void, expectedSystem: string | undefined, expectedImages: readonly ExpectedImage[] | undefined): void;
export function observeSubmittedInstruction(notify: Notify, expected: string, match: (attempt: number, systemMatches: boolean, imagesMatch: boolean, historyMatches: boolean) => void, expectedSystem: string | undefined, expectedImages: readonly ExpectedImage[] | undefined, expectedHistory: ExpectedHistory | undefined): void;
export function observeSubmittedInstruction(notify: Notify, expected: string, ...check:
	[match: (attempt: number) => void]
	| [match: (attempt: number, systemMatches: boolean) => void, expectedSystem: string | undefined]
	| [match: (attempt: number, systemMatches: boolean, imagesMatch: boolean) => void, expectedSystem: string | undefined, expectedImages: readonly ExpectedImage[] | undefined]
	| [match: (attempt: number, systemMatches: boolean, imagesMatch: boolean, historyMatches: boolean) => void, expectedSystem: string | undefined, expectedImages: readonly ExpectedImage[] | undefined, expectedHistory: ExpectedHistory | undefined]): void {
	// Capture string values before dispatch, independently of mutable source objects.
	if (check.length === 3 || check.length === 4) {
		check[2] = check[2]?.map(image => ({ media_type: image?.media_type, data: image?.data }));
	}
	if (check.length === 4) {
		check[3] = check[3]?.map(message => ({ role: message?.role, content: message?.content }));
	}
	pendingChecks.set(notify, (wire, attempt, provider) => {
		if (!Array.isArray(wire['messages']) || !matchesInstruction(wire['messages'].at(-1), expected)) { return; }
		try {
			// Invoke bare callbacks: a method call on the tuple would expose the
			// expected system, image and history values through the receiver.
			const system = check.length === 1 ? undefined : systemText(wire, wire['messages'], provider);
			const sameSystem = system !== undefined && system === check[1];
			let result: void;
			if (check.length === 1) {
				const [match] = check;
				result = match(attempt);
			} else if (check.length === 2) {
				const [match] = check;
				result = match(attempt, sameSystem);
			} else {
				const current = wire['messages'].at(-1);
				const sameImages = matchesImages(current, provider, expected, check[2]);
				if (check.length === 3) {
					const [match] = check;
					result = match(attempt, sameSystem, sameImages);
				} else {
					const [match, , , history] = check;
					const sameHistory = system !== undefined && matchesHistory(wire['messages'], provider, history)
						&& (sameImages || matchesImages(current, provider, expected, 'shape'));
					result = match(attempt, sameSystem, sameImages, sameHistory);
				}
			}
			void Promise.resolve(result).catch(() => { });
		} catch {
			// A local observer failure must not change the request or its trace.
		}
	});
}

/** Compare the actual serialized generation options after provider-specific
 * normalization. Never return the payload or add prompt text to trace events. */
export function createTextPairObserver(model: string, system: string, { maxTokens, temperature }: Pick<AIRequestOptions, 'maxTokens' | 'temperature'>,
	protocol: 'openai' | 'anthropic' = 'openai') {
	let first: Record<string, unknown> | undefined;
	return (notify: Notify, instruction: string, match: () => void, current: () => boolean): void => {
		const approved: PairCheck = (wire, attempt, provider, deepSeek) => {
			const { messages, ...parameters } = wire;
			if (attempt !== 1 || provider !== protocol) { return false; }
			if (protocol === 'anthropic') {
				const expected = { model, stream: true, max_tokens: maxTokens, temperature, system: [{ type: 'text', text: system }], thinking: { type: 'disabled' } };
				applyAnthropicEffort(expected, model, '', 'default');
				return equals(messages, [{ role: 'user', content: instruction }]) && equals(expected, parameters) && current();
			}
			if (!equals(messages, [{ role: 'system', content: system }, { role: 'user', content: instruction }])) { return false; }
			// Two identical deviations would pass a pair-only comparison. Rebuild
			// the approved limits independently, including endpoint-based aliases.
			const expected: Record<string, unknown> = { model, stream: true, stream_options: { include_usage: true }, max_tokens: maxTokens, temperature };
			if (deepSeek) { delete expected.temperature; }
			else { applyOpenAIReasoning(expected, model, '', 'default'); }
			return equals(expected, parameters) && (!first || equals(first, parameters)) && current();
		};
		pendingPairs.set(notify, approved);
		pendingChecks.set(notify, (wire, attempt, provider, deepSeek) => {
			if (!approved(wire, attempt, provider, deepSeek)) { return; }
			const { messages: _messages, ...parameters } = wire;
			first ??= parameters;
			match();
		});
	};
}

function summarizeMessage(role: AIMessageRole, content: unknown, calls?: unknown): AIRequestTraceMessage {
	const row = {
		role, textParts: 0, textBytes: 0, imageParts: 0, imageBytes: 0,
		toolCalls: Array.isArray(calls) ? calls.length : 0, toolResults: role === 'tool' && (typeof content === 'string' || !Array.isArray(content) || !content.some(p => p?.type === 'tool_result')) ? 1 : 0,
	};
	const text = (value: unknown) => {
		if (typeof value === 'string') {
			row.textParts++;
			row.textBytes += encoder.encode(value).byteLength;
		}
	};
	const image = (value: unknown) => {
		if (typeof value === 'string') {
			row.imageParts++;
			row.imageBytes += encoder.encode(value).byteLength;
		}
	};
	// Inspect only wire content fields. Do not traverse arguments, IDs, tool
	// definitions, thought blocks or other opaque provider extensions.
	const inspect = (value: unknown, inResult: boolean): void => {
		if (typeof value === 'string') { text(value); return; }
		if (!Array.isArray(value)) { return; }
		for (const part of value) {
			if (!isRecord(part)) { continue; }
			switch (part['type']) {
				case 'text': text(part['text']); break;
				case 'image_url': if (isRecord(part['image_url'])) { image(part['image_url']['url']); } break;
				case 'image': if (isRecord(part['source'])) { image(part['source']['data']); } break;
				case 'tool_use': if (!inResult) { row.toolCalls++; } break;
				case 'tool_result':
					if (!inResult) {
						row.toolResults++;
						inspect(part['content'], true);
					}
					break;
			}
		}
	};
	inspect(content, role === 'tool' && row.toolResults === 1);
	return Object.freeze(row);
}

function summarizePayload(wire: unknown): Pick<AIRequestTraceEvent, 'messages' | 'toolCount'> {
	const messages: AIRequestTraceMessage[] = [];
	if (!isRecord(wire)) { return { messages, toolCount: 0 }; }
	const system = wire['system'];
	if (typeof system === 'string' || Array.isArray(system) && system.length) {
		messages.push(summarizeMessage('system', system));
	}
	if (Array.isArray(wire['messages'])) {
		for (const message of wire['messages']) {
			if (!isRecord(message)) { continue; }
			const role = message['role'];
			if (role === 'user' || role === 'system' || role === 'assistant' || role === 'tool') {
				messages.push(summarizeMessage(role, message['content'], message['tool_calls']));
			}
		}
	}
	return { messages: Object.freeze(messages), toolCount: Array.isArray(wire['tools']) ? wire['tools'].length : 0 };
}

/** One instance per observed streamChat invocation. Decoded payloads never
 * escape submission. The optional local check lasts for this invocation only. */
export class ModelRequestTrace {
	private attempt = 1;
	private summary: Pick<AIRequestTraceEvent, 'messages' | 'toolCount'> | undefined;
	private received = false;
	private readonly checkInstruction: InstructionCheck | undefined;
	private readonly checkModel: ModelCheck | undefined;
	private readonly checkPair: PairCheck | undefined;

	constructor(private readonly provider: AIRequestTraceEvent['provider'], private readonly notify: Notify, private readonly extensionKey?: string, private readonly deepSeek = false) {
		this.checkInstruction = pendingChecks.get(notify);
		pendingChecks.delete(notify);
		this.checkModel = pendingModels.get(notify);
		pendingModels.delete(notify);
		this.checkPair = pendingPairs.get(notify);
		pendingPairs.delete(notify);
	}

	get isTextPair(): boolean { return !!this.checkPair; }

	/** Check the exact immutable POST body before dispatch. This does not
	 * issue a submission receipt or permit a retry on the same trace. */
	allowsTextPair(payload: string): boolean {
		try {
			const wire: unknown = JSON.parse(payload);
			return !this.summary && isRecord(wire) && this.checkPair?.(wire, this.attempt, this.provider, this.deepSeek) === true;
		} catch { return false; }
	}

	retry(): void {
		this.attempt++;
		this.summary = undefined;
		this.received = false;
	}

	submitted(payload: string, url?: string, cache = false): void {
		const check = this.summary ? undefined : this.checkInstruction;
		const model = this.summary ? undefined : this.checkModel;
		try {
			const wire: unknown = JSON.parse(payload);
			this.summary = summarizePayload(wire);
			if ((check || model) && isRecord(wire) && Array.isArray(wire['messages'])) {
				check?.(wire, this.attempt, this.provider, this.deepSeek);
				if (url) { model?.(wire, this.attempt, this.provider, url, cache); }
			}
		} catch {
			// Observation must never disrupt an already dispatched request.
			this.summary = { messages: [], toolCount: 0 };
		}
		this.emit('submitted');
	}

	response(status?: number): void {
		this.received = true;
		this.emit('response', status);
	}

	failed(cancelled: boolean): void {
		// A rejected HTTP status or a malformed stream still received a response.
		if (!this.received) { this.emit(this.summary ? 'transportFailed' : 'beforeSendFailed', undefined, cancelled); }
	}

	private emit(stage: AIRequestTraceEvent['stage'], status?: number, cancelled?: boolean): void {
		try {
			const event: AIRequestTraceEvent = Object.freeze({
				provider: this.provider, attempt: this.attempt, stage,
				...(this.extensionKey ? { extensionKey: this.extensionKey } : {}),
				messages: this.summary?.messages ?? [], toolCount: this.summary?.toolCount ?? 0,
				...(status !== undefined ? { status } : {}), ...(cancelled ? { cancelled } : {}),
			});
			void Promise.resolve(this.notify(event)).catch(() => { });
		} catch {
			// The observer may be disposed or throw. Never log callback errors or request data.
		}
	}
}
