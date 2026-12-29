/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { MarkdownString } from '../../../src/vs/base/common/htmlContent.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { observableValue } from '../../../src/vs/base/common/observable.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { ConversationMemory, mergeArchivedReasoning } from '../../../src/vs/platform/ai/common/conversationMemory.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { historySnapshot } from '../../../src/vs/platform/ai/common/historyInput.js';
import { InputRecorder, readInputRecord, type InputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { historyInputBinding, reviewInputCoverage } from '../../../src/vs/platform/ai/common/startReview.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { UserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { checkHistoryInput, watchHistoryInput } from '../../../src/vs/workbench/contrib/aiChat/browser/studioHistoryInput.js';
import { captureQuestion, checkQuestion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioQuestion.js';
import { StudioEditorContext } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/studioEditorContext.js';
import type { IChatModel, IChatRequestModel, IChatResponseModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';
import { createAgentDeps } from './helpers/testMocks.js';

const sessionResource = LocalChatSessionUri.forSession('history');
const options = { model: 'fixture', maxTokens: 100, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 64000 };
const prompt = '还需要修改什么？';
const prior = [
	{ requestId: 'private-id-one', userMessage: 'PRIVATE 甲', assistantMessage: '第一段\r\n🦋\n第二段' },
	{ requestId: 'private-id-two', userMessage: 'PRIVATE 乙', assistantMessage: '两个字' },
];

function transcript() {
	const requests: IChatRequestModel[] = [];
	const session = upcastPartial<IChatModel>({ sessionResource, getRequests: () => requests });
	const shouldBeBlocked = observableValue('blocked', false);
	const append = (id: string, text: string, answer: string, result: IChatResponseModel['result'] = {}) => {
		const response = upcastPartial<IChatResponseModel>({
			requestId: id, session, isComplete: true, shouldBeBlocked, result, onDidChange: Event.None,
			response: upcastPartial<IChatResponseModel['response']>({ value: answer.split('\n第二').map((value, i) =>
				({ kind: 'markdownContent', content: new MarkdownString((i ? '第二' : '') + value) })) }),
		});
		const request = upcastPartial<IChatRequestModel>({
			id, session, shouldBeBlocked, response, attempt: 0,
			message: { text, parts: [upcastPartial<IChatRequestModel['message']['parts'][number]>({ kind: 'text', text, promptText: text })] },
		});
		requests.push(request);
		return request;
	};
	append(prior[0].requestId, prior[0].userMessage, prior[0].assistantMessage);
	append('not-sent', '未发送', '', { errorDetails: { code: 'studio.notSent', message: '取消' } });
	append('rejected', '恢复输入', '', { errorDetails: { restoreInput: true, message: '取消' } });
	append(prior[1].requestId, prior[1].userMessage, prior[1].assistantMessage);
	const current = append('current', prompt, '最后一轮');
	return { current, requests, append };
}

async function setup(archive = false) {
	const chat = transcript();
	const memory = new ConversationMemory();
	const archived = archive ? [{ ...prior[0], sourceUserMessage: prior[0].userMessage, userMessage: prior[0].userMessage + ' PRIVATE attachment', timestamp: 1 }] : [];
	for (const t of mergeArchivedReasoning(prior, archived)) { memory.addTurn(t.userMessage, t.assistantMessage, t.reasoningContent, t); }
	const deps = createAgentDeps();
	const context = new AIContextService(new StudioEditorContext(upcastPartial({})), deps.fileService, deps.logService, deps.workspaceContextService,
		new UserMemoryStore(deps.fileService, deps.logService));
	const recorder = new InputRecorder(sessionResource.toString(), chat.current.id);
	recorder.data.baseline = { ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
		fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0 };
	recorder.source({ kind: 'instruction', treatment: 'included' });
	const question = await captureQuestion(chat.current, prompt);
	assert.ok(question);
	recorder.expectGitInputs(prompt, [], undefined, question);
	const messages = await context.buildContext({ inputRecorder: recorder, instruction: prompt, memory, topK: 1, excludeActiveEditor: true });
	context.dispose();
	await recorder.prepareGitContext(messages[0]);
	const observe = () => recorder.observe('chat', { messages, tools: [], options });
	const reload = (value: unknown = recorder.data) => {
		const text = JSON.stringify(value);
		assert.doesNotMatch(text, /PRIVATE|private-id|第一段|第二段|两个字|最后一轮|还需要修改/);
		const record = readInputRecord(JSON.parse(text), sessionResource.toString(), chat.current.id);
		assert.ok(record);
		Object.assign(chat.current.response!.result!, { metadata: { studioInput: record } });
		return record;
	};
	return { ...chat, messages, recorder, observe, reload, log: deps.logService };
}

async function submitted() {
	const prepared = await setup();
	const trace = new ModelRequestTrace('openai', prepared.observe());
	trace.submitted(JSON.stringify({ messages: prepared.messages }));
	trace.response(200);
	const record = prepared.reload();
	assert.ok(record.historyInput);
	return { ...prepared, record };
}

suite('Conversation history submitted with a versioned question', () => {
	test('both serializers bind the complete ordered text to one successful submission, including a compatibility retry', async () => {
		const previous = globalThis.fetch;
		try {
			for (const openAI of [true, false]) {
				const { current, messages, observe, reload, log } = await setup();
				const endpoint = 'https://fixture.invalid/v1';
				const provider = openAI ? new CustomProvider(endpoint, 'fixture', 'fixture', log) : new AnthropicProvider('fixture', 'fixture', endpoint, log);
				let sent = 0;
				globalThis.fetch = async (_, init) => {
					assert.ok(String(init?.body).includes('PRIVATE'));
					if (++sent === 1 && openAI) { return new Response('unknown stream_options', { status: 422 }); }
					return new Response(openAI
						? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
				};
				try {
					const reply = await collectAgentTurn(provider, messages, [], { ...options, onRequestTrace: observe() }, new AbortController().signal);
					assert.equal(reply.text, 'OK');
				} finally { provider.dispose(); }
				const saved = reload();
				assert.equal(sent, openAI ? 2 : 1);
				assert.equal(saved.historyInput?.attempt, sent);
				assert.equal(historyInputBinding(saved)?.turns, 2);
				assert.equal((await checkQuestion(current, saved))?.(), 'same');
				const result = await checkHistoryInput(current, saved);
				assert.equal(result?.state, 'same');
				assert.equal(result?.current(), true);
				assert.equal(reviewInputCoverage(saved, saved.baseline, []).automatic.included, 0);
			}
		} finally { globalThis.fetch = previous; }
	});

	test('later messages are irrelevant, but an edited answer, shifted id or removed earlier request cannot match', async () => {
		const { current, record, requests, append } = await submitted();
		const check = () => checkHistoryInput(current, record);
		const verified = await check();
		append('later', '后续', '回答');
		assert.equal(verified?.current(), true);
		const part = requests[3].response!.response.value[0];
		assert.ok(part.kind === 'markdownContent');
		Object.assign(part.content, { value: '三个字' });
		assert.equal(verified?.current(), false);
		assert.equal((await check())?.state, 'different');
		Object.assign(part.content, { value: prior[1].assistantMessage });
		Object.assign(requests[3], { id: 'renamed' });
		Object.assign(requests[3].response!, { requestId: 'renamed' });
		assert.equal((await check())?.state, 'different');
		requests.shift();
		assert.equal((await check())?.state, 'unavailable');
	});

	test('a change during hashing invalidates the answer before it can be shown, and a filtered turn is never read', async () => {
		const { current, record, requests } = await submitted();
		const pending = checkHistoryInput(current, record);
		const reply = requests[0].response!;
		Object.assign(reply.result!, { errorDetails: { responseIsFiltered: true, message: 'withheld' } });
		let reads = 0;
		Object.defineProperty(reply, 'response', { get: () => { reads++; throw new Error('unavailable'); } });
		assert.equal((await pending)?.current(), false);
		assert.equal((await checkHistoryInput(current, record))?.state, 'unavailable');
		assert.equal(reads, 0);
	});

	test('a live check observes earlier answer edits and blocked messages only until the dialog closes', async () => {
		const { current, record, requests } = await submitted();
		const lifetime = new DisposableStore();
		const changed = new Emitter<void>();
		const blocked = observableValue('earlier', false);
		const reply = requests[0].response!;
		Object.assign(reply, { onDidChange: changed.event, shouldBeBlocked: blocked });
		const verified = await checkHistoryInput(current, record);
		const states: boolean[] = [];
		try {
			watchHistoryInput(current, lifetime, () => states.push(!!verified?.current()));
			assert.deepEqual(states, []);
			blocked.set(true, undefined);
			blocked.set(false, undefined);
			Object.assign(requests[0].message, { text: 'different display' });
			changed.fire();
			lifetime.dispose();
			blocked.set(true, undefined);
			changed.fire();
			assert.deepEqual(states, [false, true, false]);
		} finally { lifetime.dispose(); changed.dispose(); }
	});

	test('an expanded archive, an equal-byte rewrite and a rejected attempt have no usable version', async () => {
		for (const mode of ['archive', 'rewrite', 'rejected', 'cancelled', 'retry']) {
			const { observe, messages, recorder, reload } = await setup(mode === 'archive');
			const trace = new ModelRequestTrace('openai', observe());
			if (mode === 'retry') {
				trace.submitted(JSON.stringify({ messages }));
				assert.ok(recorder.data.historyInput);
				trace.response(422);
				trace.retry();
			}
			if (mode === 'rewrite' || mode === 'retry') { messages[2].content = String(messages[2].content).replace('第一', '第壹'); }
			trace.submitted(JSON.stringify({ messages }));
			trace.response(mode === 'rejected' ? 401 : 200);
			if (mode === 'cancelled') { recorder.cancel(); }
			const saved = reload();
			assert.equal(historyInputBinding(saved), undefined, mode);
			if (mode !== 'rejected' && mode !== 'cancelled') {
				assert.ok(saved.question);
				assert.equal(saved.historyInput, undefined);
				assert.equal(reviewInputCoverage(saved, saved.baseline, []).automatic.included, 1);
			}
		}
	});

	test('malformed, duplicate, mixed-attempt or inconsistent receipts are rejected on reload, old records remain unverified', async () => {
		const { record, current } = await submitted();
		const proof = record.historyInput!;
		const invalid = (value: InputRecord) => assert.equal(readInputRecord(value, sessionResource.toString(), current.id), undefined);
		for (const edit of [{ source: 0 }, { bytes: 0 }, { bytes: record.attempts[0].textBytes }, { version: 'bad' }, { attempt: 3 }, { extra: true }]) {
			invalid({ ...record, historyInput: { ...proof, ...edit } });
		}
		const mixed = structuredClone(record);
		mixed.attempts[0].scope!.history = { original: 2, summary: 2, omitted: 0 };
		mixed.attempts[0].scope!.sources[proof.source] = 'mixed';
		invalid(mixed);
		const duplicate = structuredClone(record);
		duplicate.sources.push({ ...record.sources[proof.source] });
		duplicate.attempts[0].scope!.sources.push('included');
		invalid(duplicate);
		const older = { ...record, historyInput: undefined };
		assert.ok(readInputRecord(older, sessionResource.toString(), current.id));
		assert.equal(await checkHistoryInput(current, older), undefined);
		assert.equal(reviewInputCoverage(older, older.baseline, []).automatic.included, 1);
		assert.equal(historySnapshot([...prior, prior[0]]), undefined);
		assert.equal(historySnapshot([{ ...prior[0], userMessage: '\ud800' }]), undefined);
	});
});
