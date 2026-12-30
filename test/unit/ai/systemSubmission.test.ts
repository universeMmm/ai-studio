/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import type { AIRequestTraceEvent } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { ModelRequestTrace, observeSubmittedInstruction } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

const marker = 'SUBMISSION_PRIVATE_';
const question = marker + 'QUESTION';
const system = marker + '甲\r\n📎';
const changed = system.replace('甲', '乙');
const user = { role: 'user', content: question };
const head = { role: 'system', content: system };
const block = { type: 'text', text: system };

function watch(expected: string | undefined) {
	const events: AIRequestTraceEvent[] = [];
	const checks: unknown[][] = [];
	const notify = (event: AIRequestTraceEvent) => events.push(event);
	observeSubmittedInstruction(notify, question, (...args) => checks.push([events.length, ...args]), expected);
	return { events, checks, notify };
}

suite('Submitted system context', () => {
	test('matches the two built-in serializers and the OpenAI compatibility retry without exposing any text', async () => {
		const previous = globalThis.fetch;
		const log = new NullLogService();
		const endpoint = 'https://fixture.invalid/v1';
		const providers = [new CustomProvider(endpoint, 'fixture', 'fixture', log), new AnthropicProvider('fixture', 'fixture', endpoint, log)];
		try {
			for (const provider of providers) {
				const openAI = provider.id === 'openai';
				const prompt = SYSTEM_PROMPT + '\n' + system;
				const { events, checks, notify } = watch(prompt);
				let sends = 0;
				globalThis.fetch = async () => {
					sends++;
					if (openAI && sends === 1) { return new Response('unknown stream_options', { status: 400 }); }
					return new Response(openAI
						? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
				};
				const answer = await collectAgentTurn(provider, [
					{ role: 'system', content: prompt }, { role: 'user', content: 'previous' }, { role: 'assistant', content: 'answer' },
					{ role: 'user', content: [{ type: 'text', text: question }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJDRA==' } }] },
				], [], {
					model: 'fixture', maxTokens: 100, temperature: 0, thinking: false,
					cacheSystemPrompt: true, maxContextTokens: 64000, onRequestTrace: notify,
				}, new AbortController().signal);
				assert.equal(answer.text, 'OK');
				assert.equal(sends, openAI ? 2 : 1);
				assert.deepEqual(checks, openAI ? [[0, 1, true], [2, 2, true]] : [[0, 1, true]]);
				assert.ok(!JSON.stringify(events).includes(marker));
			}
		} finally {
			globalThis.fetch = previous;
			providers.forEach(provider => provider.dispose());
			log.dispose();
		}
	});

	test('a substituted system only invalidates its own proof, including on retry', () => {
		assert.equal(Buffer.byteLength(system), Buffer.byteLength(changed));
		const { checks, events, notify } = watch(system);
		const trace = new ModelRequestTrace('openai', notify);
		const payload = JSON.stringify({ messages: [head, user] });
		trace.submitted(payload);
		trace.submitted(payload);
		trace.retry();
		trace.submitted(JSON.stringify({ messages: [{ ...head, content: changed }, { role: 'assistant', content: system }, user] }));
		trace.retry();
		trace.submitted(JSON.stringify({ messages: [head, user, { ...user, content: 'follow-up' }] }));
		trace.retry();
		trace.submitted(JSON.stringify({ messages: [head, user, { role: 'tool', content: question }] }));
		new ModelRequestTrace('openai', notify).submitted(payload);
		assert.deepEqual(checks, [[0, 1, true], [2, 2, false]]);
		assert.equal(events.length, 6);
		assert.ok(!JSON.stringify({ events, trace }).includes(marker));
	});

	test('ambiguous, non-text and mixed protocols cannot certify the system', () => {
		const openAI = { messages: [head, user] };
		const anthropic = { system: [block], messages: [user] };
		const reject = (provider: AIRequestTraceEvent['provider'], wire: unknown) => {
			const { notify, checks } = watch(system);
			new ModelRequestTrace(provider, notify).submitted(JSON.stringify(wire));
			assert.deepEqual(checks, [[0, 1, false]]);
		};
		for (const wire of [
			anthropic, { ...openAI, system: null }, { ...openAI, system: [block] }, { ...openAI, instructions: system },
			{ messages: [user] }, { messages: [user, head, user] }, { messages: [head, head, user] },
			{ messages: [head, { role: 'developer', content: system }, user] },
			{ messages: [head, { role: 'assistant', content: 'answer', system: changed }, user] },
			{ messages: [{ ...head, content: [block] }, user] }, { messages: [{ ...head, name: 'other' }, user] },
		]) { reject('openai', wire); }
		for (const wire of [
			openAI, { ...anthropic, messages: [head, user] }, { ...anthropic, system: system },
			{ ...anthropic, system: [{ ...block, text: changed }] }, { ...anthropic, system: [{ ...block, extra: true }] },
			{ ...anthropic, system: [{ ...block, type: 'image' }] },
			{ ...anthropic, system: [{ type: 'text', text: marker }, { type: 'text', text: system.slice(marker.length) }] },
		]) { reject('anthropic', wire); }
		reject('extension', openAI);
	});

	test('missing, blank or malformed expectations cannot produce a system match', () => {
		for (const expected of [undefined, '', '   ', '\uD800']) {
			const { notify, checks } = watch(expected);
			new ModelRequestTrace('openai', notify).submitted(JSON.stringify({ messages: [{ ...head, content: expected ?? system }, user] }));
			assert.deepEqual(checks, [[0, 1, false]]);
		}
	});
});
