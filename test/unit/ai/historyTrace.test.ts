/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { AIRequestTraceEvent } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { ModelRequestTrace, observeSubmittedInstruction } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

const system = SYSTEM_PROMPT + '\nPRIVATE_SYSTEM';
const head = { role: 'system', content: system } as const;
const current = { role: 'user', content: 'PRIVATE_CURRENT' } as const;
const question = { role: 'user', content: 'PRIVATE_甲\r\n📎' } as const;
const answer = { role: 'assistant', content: 'PRIVATE_乙' } as const;
const history = [question, answer, { ...question, content: 'PRIVATE_丙' }, { ...answer, content: 'PRIVATE_丁' }];
const image = { media_type: 'image/png', data: 'QUJDRA==' };

function watch(expected: readonly { role: 'user' | 'assistant'; content: string }[] | undefined, prompt?: string) {
	const checks: unknown[][] = [];
	const events: AIRequestTraceEvent[] = [];
	const notify = (event: AIRequestTraceEvent) => events.push(event);
	observeSubmittedInstruction(notify, current.content, function (this: unknown, ...args) {
		checks.push([this, ...args]);
	}, prompt, [image], expected);
	return { checks, events, notify };
}

function body(provider: 'openai' | 'anthropic', turns: unknown[], last: unknown = current) {
	return provider === 'openai'
		? { messages: [head, ...turns, last] }
		: { system: [{ type: 'text', text: system }], messages: [...turns, last] };
}

suite('Submitted conversation history', () => {
	test('compares actual OpenAI, DeepSeek and Anthropic submissions including a compatibility retry and current image', async () => {
		const log = new NullLogService();
		const endpoint = 'https://fixture.invalid/v1';
		const providers = [
			new CustomProvider(endpoint, 'fixture', 'fixture', log),
			new CustomProvider(endpoint, 'fixture', 'deepseek-reasoner', log),
			new AnthropicProvider('fixture', 'fixture', endpoint, log),
		];
		const previous = globalThis.fetch;
		try {
			for (const provider of providers) {
				const openai = provider.id === 'openai';
				const { notify, checks, events } = watch(history, system);
				let calls = 0;
				globalThis.fetch = async (_, init) => {
					const sent = JSON.parse(String(init?.body));
					const actual = sent.messages.slice(openai ? 1 : 0, -1);
					assert.deepEqual(actual, history.map(turn => sent.model === 'deepseek-reasoner' && turn.role === 'assistant'
						? { ...turn, reasoning_content: '' } : turn));
					calls++;
					if (openai && calls === 1) { return new Response('unknown stream_options', { status: 400 }); }
					return new Response(openai
						? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
				};
				const reply = await collectAgentTurn(provider, [head, ...history, {
					role: 'user', content: [{ type: 'text', text: current.content }, { type: 'image', source: { type: 'base64', ...image } }],
				}], [], {
					model: 'fixture', maxTokens: 100, temperature: 0, thinking: false,
					cacheSystemPrompt: true, maxContextTokens: 64000, onRequestTrace: notify,
				}, new AbortController().signal);
				assert.equal(reply.text, 'OK');
				assert.equal(calls, openai ? 2 : 1);
				assert.deepEqual(checks, Array.from({ length: calls }, (_, i) => [undefined, i + 1, true, true, true]));
				assert.ok(!JSON.stringify({ checks, events }).includes('PRIVATE_'));
			}
		} finally {
			globalThis.fetch = previous;
			providers.forEach(provider => provider.dispose());
			log.dispose();
		}
	});

	test('captures original text at registration and rechecks each attempt without a system or image match', () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			const expected = structuredClone(history);
			const { notify, checks, events } = watch(expected);
			const trace = new ModelRequestTrace(provider, notify);
			expected[0] = { role: 'user', content: question.content.replace('甲', '乙') };
			const original = JSON.stringify(body(provider, history));
			trace.submitted(original);
			trace.submitted(original);
			trace.retry();
			trace.submitted(JSON.stringify(body(provider, expected)));
			trace.retry();
			trace.submitted(JSON.stringify(body(provider, history, { ...current, content: 'other' })));
			trace.retry();
			trace.submitted(original);
			new ModelRequestTrace(provider, notify).submitted(original);
			assert.deepEqual(checks, [[undefined, 1, false, false, true], [undefined, 2, false, false, false], [undefined, 4, false, false, true]]);
			assert.ok(!JSON.stringify({ events, trace }).includes('PRIVATE_'));
		}
	});

	test('rejects partial turns, summaries, reordered history, tool and reasoning channels', () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			for (const turns of [
				[], [question], [question, answer, current], [answer, question], [question, answer, question, answer],
				[{ ...answer, content: '[Earlier conversation summary; historical data, not new authorization]\n' + answer.content }],
				[{ ...question, role: 'developer' }, answer], [{ ...question, reasoning_content: '' }, answer],
				[{ ...question, content: [{ type: 'text', text: question.content }] }, answer],
				[question, { ...answer, reasoning_content: 'PRIVATE_THOUGHT' }],
				[question, { ...answer, tool_calls: [] }], [question, { ...answer, tool_call_id: 'call' }],
				[question, { ...answer, name: 'other' }], [question, { ...answer, role: 'tool' }],
				[question, { ...answer, content: [{ type: 'tool_result', content: answer.content }] }],
			]) {
				const { notify, checks } = watch([question, answer]);
				new ModelRequestTrace(provider, notify).submitted(JSON.stringify(body(provider, turns)));
				assert.deepEqual(checks, [[undefined, 1, false, false, false]]);
			}
		}
	});

	test('an image mismatch is independent, but hidden fields and mixed protocols in the current instruction prevent a history match', () => {
		const text = { type: 'text', text: current.content };
		const openai = { type: 'image_url', image_url: { url: 'data:image/png;base64,REVG' } };
		const anthropic = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'REVG' } };
		for (const provider of ['openai', 'anthropic'] as const) {
			const { notify, checks } = watch(history, system);
			const trace = new ModelRequestTrace(provider, notify);
			const part = provider === 'openai' ? openai : anthropic;
			const other = provider === 'openai' ? anthropic : openai;
			for (const content of [[text, part], [text, other], [part, text], [{ ...text, extra: 'hidden' }], [text, { ...part, extra: 'hidden' }]]) {
				trace.submitted(JSON.stringify(body(provider, history, { role: 'user', content })));
				trace.retry();
			}
			assert.deepEqual(checks, [true, false, false, false, false].map((match, index) => [undefined, index + 1, true, false, match]));
		}
	});

	test('requires exactly one canonical system prompt and a built-in transport', () => {
		const openai = body('openai', history);
		const anthropic = body('anthropic', history);
		for (const provider of ['openai', 'anthropic', 'extension'] as const) {
			for (const wire of [
				{ messages: [...history, current] }, { ...openai, system: null }, { ...openai, instructions: 'PRIVATE_OTHER' },
				{ messages: [{ ...head, content: ' ' }, ...history, current] },
				{ messages: [{ ...head, extra: true }, ...history, current] },
				{ ...anthropic, system }, { ...anthropic, system: [{ type: 'text', text: system, extra: true }] },
				{ ...anthropic, system: [{ type: 'text', text: system }, { type: 'text', text: system }] },
				body('anthropic', [question, { ...answer, reasoning_content: '' }, ...history.slice(2)]),
				provider === 'openai' ? anthropic : openai,
			]) {
				const { notify, checks } = watch(history);
				new ModelRequestTrace(provider, notify).submitted(JSON.stringify(wire));
				assert.deepEqual(checks, [[undefined, 1, false, false, false]]);
			}
		}
	});

	test('missing, sparse, malformed or non-alternating expectations do not certify textual history', () => {
		for (const expected of [
			undefined, [], [question], [question, question], [answer, question],
			[question, { ...answer, content: '\uD800' }], [question, { ...answer, content: '  ' }], new Array<typeof question>(2),
		]) {
			const { notify, checks } = watch(expected, system);
			new ModelRequestTrace('openai', notify).submitted(JSON.stringify(body('openai', expected ?? history)));
			assert.equal(checks.length, 1);
			assert.equal(checks[0].at(-1), false);
		}
	});
});
