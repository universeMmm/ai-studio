/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { AIMessageContent, AIRequestTraceEvent } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { ModelRequestTrace, observeSubmittedInstruction } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

const question = 'PRIVATE_图像问题';
const text = { type: 'text', text: question } as const;
const system = SYSTEM_PROMPT + '\nPRIVATE_系统';
const images = [
	{ media_type: 'image/png', data: 'iVBORw0KGgph' },
	{ media_type: 'image/jpeg', data: '/9j/4AAQSkZJ' },
];
const anthropic = images.map(image => ({ type: 'image', source: { type: 'base64', ...image } } as const));
const openai = images.map(image => ({ type: 'image_url', image_url: { url: 'data:' + image.media_type + ';base64,' + image.data } }));

function watch(expected: typeof images | undefined) {
	const checks: unknown[][] = [];
	const events: AIRequestTraceEvent[] = [];
	const notify = (event: AIRequestTraceEvent) => events.push(event);
	observeSubmittedInstruction(notify, question, (...args) => checks.push(args), system, expected);
	return { checks, events, notify };
}

function body(provider: 'openai' | 'anthropic', content: unknown, context = system) {
	const messages: unknown[] = [
		{ role: 'user', content: [text, ...(provider === 'openai' ? openai : anthropic)] },
		{ role: 'assistant', content: 'earlier' },
		{ role: 'user', content },
	];
	if (provider === 'openai') { return JSON.stringify({ messages: [{ role: 'system', content: context }, ...messages] }); }
	return JSON.stringify({ messages, system: [{ type: 'text', text: context }] });
}

suite('Submitted image attachments', () => {
	test('the two built-in serializers preserve the exact images on initial submission and compatibility retry', async () => {
		const previous = globalThis.fetch;
		const log = new NullLogService();
		const endpoint = 'https://fixture.invalid/v1';
		const providers = [new CustomProvider(endpoint, 'fixture', 'fixture', log), new AnthropicProvider('fixture', 'fixture', endpoint, log)];
		try {
			for (const provider of providers) {
				const { checks, events, notify } = watch(images);
				const chat = provider.id === 'openai';
				let sends = 0;
				globalThis.fetch = async (_, init) => {
					const sent = JSON.parse(String(init?.body));
					assert.deepEqual(sent.messages.at(-1), { role: 'user', content: [text, ...(chat ? openai : anthropic)] });
					sends++;
					if (chat && sends === 1) { return new Response('unknown stream_options', { status: 422 }); }
					return new Response(chat
						? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
				};
				const content: AIMessageContent[] = [text, ...anthropic];
				const answer = await collectAgentTurn(provider, [
					{ role: 'system', content: system }, { role: 'user', content },
				], [], {
					model: 'fixture', maxTokens: 100, temperature: 0, thinking: false,
					cacheSystemPrompt: true, maxContextTokens: 64000, onRequestTrace: notify,
				}, new AbortController().signal);
				assert.equal(answer.text, 'OK');
				assert.equal(sends, chat ? 2 : 1);
				assert.deepEqual(checks, chat ? [[1, true, true], [2, true, true]] : [[1, true, true]]);
				assert.equal(events.length, sends * 2);
				assert.ok(events.every(event => event.messages.at(-1)?.imageParts === 2));
				assert.ok(['PRIVATE_', ...images.map(image => image.data)].every(value => !JSON.stringify(events).includes(value)));
			}
		} finally {
			globalThis.fetch = previous;
			providers.forEach(provider => provider.dispose());
			log.dispose();
		}
	});

	test('equal byte totals, matching history, extra fields and mixed provider formats cannot stand in for the images', () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			const [first, second] = provider === 'openai' ? openai : anthropic;
			const swapped = provider === 'openai' ? anthropic[0] : openai[0];
			const changed = (before: string, after: string) => JSON.parse(JSON.stringify(first).replace(before, after));
			for (const content of [
				question, [text], [text, second], [text, first, second, first], [text, second, first], [text, first, first],
				[first, text, second], [text, swapped, second], [text, { ...first, extra: true }, second],
				[text, changed(images[0].data, images[1].data), second], [text, changed('image/png', 'image/gif'), second],
				[text, { ...first, ...(provider === 'openai' ? { image_url: { ...openai[0].image_url, detail: 'low' } }
					: { source: { ...anthropic[0].source, url: 'https://fixture.invalid' } }) }, second],
				[text, changed('base64', 'binary'), second],
			]) {
				const { notify, checks } = watch(images);
				new ModelRequestTrace(provider, notify).submitted(body(provider, content));
				assert.deepEqual(checks, [[1, true, false]]);
			}
		}
	});

	test('a retry checks the original image values, independent of the system match and of later listeners', () => {
		const expected = structuredClone(images);
		const { checks, events, notify } = watch(expected);
		const trace = new ModelRequestTrace('openai', notify);
		expected[0].data = expected[1].data;
		expected.reverse();
		const original = body('openai', [text, ...openai]);
		trace.submitted(original);
		trace.response(400);
		trace.retry();
		trace.submitted(body('openai', [text, openai[1], openai[0]]));
		trace.retry();
		trace.submitted(body('openai', [text, ...openai], 'different'));
		trace.retry();
		trace.submitted(body('openai', [{ type: 'text', text: 'different' }, ...openai]));
		new ModelRequestTrace('openai', notify).submitted(original);
		assert.deepEqual(checks, [[1, true, true], [2, true, false], [3, false, true]]);
		assert.ok(images.every(image => !JSON.stringify({ events, trace, checks }).includes(image.data)));
	});

	test('an extension handoff and an absent expected sequence do not certify serialized image data', () => {
		for (const provider of ['extension', 'openai'] as const) {
			const { checks, notify } = watch(provider === 'extension' ? images : undefined);
			new ModelRequestTrace(provider, notify).submitted(body('openai', [text, ...openai]));
			assert.deepEqual(checks, [[1, provider === 'openai', false]]);
		}
	});

	test('a regular function observer receives only the attempt and booleans, with no attachment values on its receiver', () => {
		const notify = () => { };
		const seen: unknown[] = [];
		observeSubmittedInstruction(notify, question, function (this: unknown, ...args) {
			seen.push(this, ...args);
		}, system, images);
		new ModelRequestTrace('openai', notify).submitted(body('openai', [text, ...openai]));
		assert.deepEqual(seen, [undefined, 1, true, true]);
	});
});
