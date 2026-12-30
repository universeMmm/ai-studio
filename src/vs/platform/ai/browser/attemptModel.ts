/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import { CancellationError } from '../../../base/common/errors.js';
import { deepFreeze, equals } from '../../../base/common/objects.js';
import { generateUuid } from '../../../base/common/uuid.js';
import type { AIRequestOptions, AIRequestTraceEvent } from '../common/aiTypes.js';
import { isAttemptInputPair, type AttemptInputs, type AttemptRange, type AttemptSide } from '../common/attemptComparison.js';
import type { AttemptModelPair, AttemptModelResult } from '../common/attemptModels.js';
import { isAttemptText, maxAttemptTextLength, readAttemptSelection } from '../common/attemptSelection.js';
import type { AttemptRun } from '../common/attemptSession.js';
import { createTextPairObserver } from '../common/modelRequestTrace.js';
import { SYSTEM_PROMPT, withSystemPrompt } from '../common/systemPrompt.js';
import type { IAIModelService } from './aiModelService.js';

interface SelectionTask {
	readonly question: string;
	readonly path: string;
	readonly before: string;
	readonly permissions: string;
	readonly A: AttemptRange;
	readonly B: AttemptRange;
}

export async function attemptDigest(value: unknown): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}

/** One text replacement, no tools, history, workspace context or implicit retry.
 * The host must reauthorize the exact run before dispatch and independently
 * check the returned proposal before any file operation or test. */
export async function prepareAttemptModel(models: IAIModelService, task: SelectionTask, pair?: AttemptModelPair) {
	const { connection, currentModelId: model } = models;
	const current = () => !!model && !!connection && models.connection === connection && models.currentModelId === model
		&& models.connectionState === 'configured' && (pair ? pair.current() && pair.A.choice.modelId === model
			&& pair.A.choice.apiType === models.currentProviderId : models.currentProviderId === 'openai');
	const { question, before, path, permissions, A, B } = structuredClone(task);
	if (!current() || !isAttemptText(question) || !question.trim()) { throw new Error('Unavailable attempt inputs'); }
	const parameters = { maxTokens: 2048, temperature: 0, thinking: false, reasoningEffort: 'default', cacheSystemPrompt: false, maxContextTokens: 16000 } as const;
	const prompt = question + '\n只返回替换选区的代码，保留缩进。不要添加解释或 Markdown 围栏。\n';
	const modelPair = pair && await attemptDigest(['models', generateUuid(), pair.A.choice.id, pair.B.choice.id]);
	const common = {
		// The opaque connection itself must never cross the host boundary. A
		// different preparation, even with the same model ID, cannot be paired.
		model: await attemptDigest(['openai', model, generateUuid()]), parameters: await attemptDigest(parameters), permissions,
		fixed: await attemptDigest({ messages: withSystemPrompt([{ role: 'user', content: prompt }]), tools: [] }),
	};
	async function prepare(selection: AttemptRange, side: AttemptSide) {
		const selected = readAttemptSelection(before, path, selection);
		if (!selected) { throw new Error('Invalid selection'); }
		const { start, end, text } = selected;
		const { startLine, startColumn, endLine, endColumn } = selection;
		const range = { path, startLine, startColumn, endLine, endColumn };
		const delivered = await attemptDigest([range, text]);
		const inputs: AttemptInputs = {
			...common, ...(pair && { modelPair, model: await attemptDigest([modelPair, pair[side].choice.id]) }),
			complete: true, selections: [{ ...range, delivered }],
		};
		const instruction = prompt + JSON.stringify({ range, text });
		return { start, end, inputs, instruction, text };
	}
	const requests = { A: await prepare(A, 'A'), B: await prepare(B, 'B') };
	const inputs = deepFreeze({ A: requests.A.inputs, B: requests.B.inputs });
	if (!current() || !isAttemptInputPair(inputs.A, inputs.B)) { throw new Error('Incompatible attempt inputs'); }
	const sent = new Set<AttemptSide>();
	const observer = createTextPairObserver(model, SYSTEM_PROMPT, parameters);
	const results: Partial<Record<AttemptSide, AttemptModelResult>> = {};
	async function propose(run: AttemptRun, signal: AbortSignal): Promise<string> {
		signal.throwIfAborted();
		if (!current() || sent.has(run.side) || !equals(run.inputs, inputs[run.side])) { throw new Error('Attempt binding changed'); }
		sent.add(run.side);
		const { start, end, instruction, text } = requests[run.side];
		const target = pair?.[run.side];
		const protocol = target?.choice.apiType ?? 'openai';
		const id = target?.choice.modelId ?? model;
		const observe = target ? createTextPairObserver(id, SYSTEM_PROMPT, parameters, protocol) : observer;
		const options = { ...parameters, connection, model: id, singleTextComparison: true, ...(target && { teamModel: target.route }) };
		const time = performance.now();
		let state: AttemptModelResult['state'] = 'failed';
		let submitted = false;
		let usage: AttemptModelResult['usage'];
		try {
			const replacement = await requestReplacement(models, instruction, options, observe, current, signal, protocol, () => { submitted = true; }, value => { usage = value; });
			signal.throwIfAborted();
			if (!current()) { throw new Error('Attempt connection changed'); }
			state = 'completed';
			return before.slice(0, start) + replacement + before.slice(end);
		} finally {
			if (target) {
				const { modelId, name, apiType, contextWindowTokens } = target.choice;
				results[run.side] = { modelId, name, apiType, contextWindowTokens, usage, submitted,
					state: signal.aborted ? 'cancelled' : state, selectedBytes: new TextEncoder().encode(text).length,
					elapsedMs: Math.round(performance.now() - time) };
			}
		}
	}
	return { current, inputs, propose, question, original: await attemptDigest(['100644', before]),
		measurements: () => results.A && results.B ? { A: results.A, B: results.B } : undefined,
		preview: (side: AttemptSide) => {
			const { instruction, text } = requests[side];
			return { question, selection: text, range: inputs[side].selections[0], system: SYSTEM_PROMPT, instruction };
		} };
}

async function requestReplacement(models: IAIModelService, instruction: string, options: AIRequestOptions, observe: ReturnType<typeof createTextPairObserver>, current: () => boolean, signal: AbortSignal,
	protocol: AttemptModelResult['apiType'], submitted: () => void, usage: (value: AttemptModelResult['usage']) => void): Promise<string> {
	const trace: AIRequestTraceEvent[] = [];
	let matched = false;
	const onRequestTrace = (event: AIRequestTraceEvent) => { trace.push(event); };
	observe(onRequestTrace, instruction, () => { matched = true; submitted(); }, () => !signal.aborted && current());
	let controller: AbortController | undefined;
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const cancel = () => reject(new CancellationError());
	const fail = () => reject(new Error('Unverified attempt response'));
	const connectionListener = models.onDidChangeConnectionState(() => { if (!current()) { fail(); } });
	signal.addEventListener('abort', cancel, { once: true });
	try {
		let text = '';
		controller = models.streamChat(withSystemPrompt([{ role: 'user', content: instruction }]), [], { ...options, onRequestTrace }, {
			onToken(token) {
				if (!matched || trace.length !== 2 || typeof token !== 'string' || text.length + token.length > maxAttemptTextLength) { fail(); }
				else { text += token; }
			},
			onUsage(value) {
				if (matched && value && [value.inputTokens, value.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) { usage(value); }
			},
			onToolUse: fail, onToolResult: fail, onError: fail,
			onDone(reason) {
				if (reason !== 'end_turn' || !isAttemptText(text) || !text.trim() || !matched || trace.length !== 2
					|| trace[0].stage !== 'submitted' || trace[1].stage !== 'response' || trace[1].status !== 200
					|| trace.some(e => e.provider !== protocol || e.attempt !== 1 || e.toolCount || e.messages.length !== 2 || e.messages[0].role !== 'system')) {
					fail();
				} else { resolve(text); }
			},
		});
		if (controller.signal.aborted) { cancel(); }
		else { controller.signal.addEventListener('abort', cancel, { once: true }); }
		const replacement = await promise;
		controller.signal.throwIfAborted();
		return replacement;
	} catch (error) {
		controller?.abort();
		throw error;
	} finally {
		connectionListener.dispose();
		controller?.signal.removeEventListener('abort', cancel);
		signal.removeEventListener('abort', cancel);
	}
}
