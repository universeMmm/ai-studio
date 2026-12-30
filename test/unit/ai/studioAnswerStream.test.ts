/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import * as sinon from 'sinon';
import { CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { MarkdownString } from '../../../src/vs/base/common/htmlContent.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { StudioAnswerStream } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAnswerStream.js';
import { StudioToolProgress } from '../../../src/vs/workbench/contrib/aiChat/browser/studioToolProgress.js';
import { Response, toChatHistoryContent } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { createAgentDeps, createTestAgent } from './helpers/testMocks.js';

suite('Studio streamed answers in native chat', () => {
	let store: DisposableStore;
	let source: CancellationTokenSource;
	let response: Response;
	let answer: StudioAnswerStream;

	setup(() => {
		store = new DisposableStore();
		source = store.add(new CancellationTokenSource());
		response = store.add(new Response([]));
		answer = store.add(new StudioAnswerStream(source.token, parts => {
			for (const part of parts) { response.updateContent(part); }
		}));
	});

	teardown(() => store.dispose());

	test('shows each reply live but only keeps the final text with both persistent tool cards', async () => {
		const deps = createAgentDeps();
		const agent = store.add(createTestAgent(deps));
		const tools = store.add(new StudioToolProgress('request', parts => {
			for (const part of parts) {
				if (part.kind === 'toolInvocation' || part.kind === 'warning') { response.updateContent(part); }
			}
		}));
		store.add(agent.onDidAddStep(step => {
			if (step.type === 'thought' && !answer.finish() && step.content !== 'question') {
				response.updateContent({ kind: 'markdownContent', content: new MarkdownString(step.content) });
			} else if (step.type === 'tool_use') {
				tools.start(step);
			} else if (step.type === 'tool_result') {
				tools.finish(step);
			}
		}));

		let call = 0;
		const visible: string[] = [];
		deps.aiModelService.streamChat = (_messages, _tools, _options, callbacks) => {
			const current = ++call;
			const useTool = current <= 2;
			callbacks.onReasoning?.('private reasoning');
			callbacks.onToken(useTool ? '查' + current : '答');
			visible.push(response.getMarkdown());
			callbacks.onToken('。');
			if (useTool) { callbacks.onToolUse('TaskList', {}, 'list-' + current); }
			callbacks.onDone(useTool ? 'tool_use' : 'end_turn');
			return new AbortController();
		};
		await agent.run('question', {
			onBeginAnswer: answer.onBeginAnswer, onTextDelta: answer.onTextDelta, onToolPreamble: answer.onToolPreamble,
		});
		assert.deepEqual(visible, ['查1', '查2', '答']);
		assert.deepEqual(agent.steps.filter(step => step.type === 'thought').map(step => step.content), ['question', '查1。', '查2。', '答。']);
		assert.deepEqual(agent.memory.turns.map(turn => turn.assistantMessage), ['答。']);
		assert.equal(response.getFinalResponse(), '答。');
		assert.deepEqual(response.value.map(part => part.kind), ['toolInvocation', 'toolInvocation', 'markdownContent']);
		assert.deepEqual(toChatHistoryContent(response.value).map(part => part.kind === 'markdownContent' && part.content.value), ['答。']);
		// ChatModel stores only the markdown content, alongside the serialized cards.
		const saved = response.value.map(part => {
			if (part.kind === 'markdownContent') { return part.content; }
			assert.equal(part.kind, 'toolInvocation');
			return part.toJSON();
		});
		const restored = store.add(new Response(saved));
		assert.equal(restored.getMarkdown(), '答。');
		assert.deepEqual(restored.value.map(part => part.kind), ['toolInvocationSerialized', 'toolInvocationSerialized', 'markdownContent']);
		assert.doesNotMatch(JSON.stringify(saved), /markdownStreamId|discardStreamingMarkdown|private reasoning|查[12]/);
	});

	test('retains previous answers across supplements and tool-only replies, even with identical text', () => {
		answer.onBeginAnswer();
		answer.onTextDelta('独立回答');
		assert.equal(answer.finish(), true);
		answer.onBeginAnswer();
		answer.onToolPreamble();
		assert.equal(response.getMarkdown(), '独立回答');
		answer.onBeginAnswer();
		answer.onTextDelta('独立回答');
		assert.equal(response.value.length, 2);
		assert.equal(answer.finish(), true);
		answer.onToolPreamble();
		answer.onToolPreamble();
		assert.equal(response.getMarkdown(), '独立回答');
		assert.equal(response.value.length, 1);
	});

	test('only removes the matching fragments, preserving unrelated markdown, warnings and cached history', () => {
		const markdown = (value: string) => response.updateContent({ kind: 'markdownContent', content: new MarkdownString(value) });
		markdown('计划');
		answer.onBeginAnswer();
		answer.onTextDelta('查');
		response.updateContent({ kind: 'warning', content: new MarkdownString('附件不可用') });
		answer.onTextDelta('看');
		answer.finish();
		markdown('附注');
		assert.equal(response.getMarkdown(), '计划查看附注');
		assert.match(response.toString(), /查/);
		let changes = 0;
		store.add(response.onDidChangeValue(() => changes++));
		answer.onToolPreamble();
		assert.equal(response.getMarkdown(), '计划附注');
		assert.doesNotMatch(response.toString(), /查|看/);
		assert.deepEqual(response.value.map(part => part.kind), ['markdownContent', 'warning', 'markdownContent']);
		for (const id of [0, 1, 99, NaN]) {
			response.updateContent({ kind: 'discardStreamingMarkdown', markdownStreamId: id });
		}
		assert.equal(changes, 1);
	});

	test('publishes immediately, batches follow-up deltas and flushes exactly once at a step or error', () => {
		const clock = sinon.useFakeTimers();
		try {
			answer.onBeginAnswer();
			assert.equal(answer.hasText, false);
			answer.onTextDelta('一');
			assert.equal(answer.hasText, true);
			answer.onTextDelta('二');
			clock.tick(31);
			assert.equal(response.getMarkdown(), '一');
			clock.tick(1);
			assert.equal(response.getMarkdown(), '一二');
			answer.onTextDelta('三');
			assert.equal(answer.finish(), true);
			assert.equal(answer.finish(), false);
			clock.tick(100);
			assert.equal(response.getMarkdown(), '一二三');
			assert.equal(response.value.length, 1);
		} finally { clock.restore(); }
	});

	test('cancel and disposal preserve published text without appending buffered or late provider data', () => {
		const clock = sinon.useFakeTimers();
		try {
			answer.onBeginAnswer();
			answer.onTextDelta('可见部分');
			answer.onTextDelta('未发布');
			source.cancel();
			answer.onToolPreamble();
			answer.onTextDelta('迟到片段');
			clock.tick(100);
			answer.dispose();
			answer.onTextDelta('已释放');
			assert.equal(response.getMarkdown(), '可见部分');
			assert.equal(response.getFinalResponse(), '可见部分');
		} finally { clock.restore(); }
	});
});
