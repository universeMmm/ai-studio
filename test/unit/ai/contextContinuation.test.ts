/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import type { AIMessage, AIMessageContent, AIRequestOptions, AITool } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { agentInputLimit, compactAgentContext, ContextOrigins, estimateAgentInputTokens, type ContextCompactionStats } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';

const options: AIRequestOptions = {
	model: 'fixture', maxContextTokens: 16_000, maxTokens: 2000, temperature: 0, thinking: false, cacheSystemPrompt: false,
};
const tools: AITool[] = [{ name: 'read_file', description: 'Read one source file.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];
const instruction = 'Finish the pagination fix. Selected source for this request only: REFERENCE_248';
const constraint = 'Keep the public pagination API unchanged.';
const changed = 'src/page.ts';
const estimate = (messages: AIMessage[]) => estimateAgentInputTokens(withSystemPrompt(messages), tools);

function pair(id: string, name: string, input: Record<string, unknown>, text: string, failed = false): AIMessage[] {
	return [
		{ role: 'assistant', content: [{ type: 'tool_use', id, name, input }], reasoningContent: 'PRIVATE_REASONING' },
		{ role: 'tool', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: failed }] },
	];
}

function logs(prefix: string, count: number): AIMessage[] {
	return Array.from({ length: count }, (_, i) => pair(prefix + i, 'read_file', { path: 'notes.txt' }, 'verbose log line\n'.repeat(500))).flat();
}

function fixture() {
	const task: AIMessage = { role: 'user', content: [{ type: 'text', text: instruction }] };
	const requirement: AIMessage = { role: 'user', content: constraint };
	const edit = pair('change', 'edit_file', { path: changed }, 'Updated the clamp.');
	const open = pair('working', 'TaskUpdate', { id: 'T-7', status: 'in_progress' }, 'Checking the upper bound.');
	const failed = pair('failed', 'run_command', { taskId: 'T-7' }, 'Expected 100 but got 150.', true);
	const recent: AIMessage[] = [
		{ role: 'assistant', content: [
			{ type: 'tool_use', id: 'left', name: 'read_file', input: { path: 'left.ts' } },
			{ type: 'tool_use', id: 'right', name: 'read_file', input: { path: 'right.ts' } },
		] },
		{ role: 'tool', content: [
			{ type: 'tool_result', tool_use_id: 'right', content: 'limit 100', is_error: false },
			{ type: 'tool_result', tool_use_id: 'left', content: 'requested 150', is_error: false },
		] },
	];
	const messages: AIMessage[] = [
		{ role: 'system', content: 'Project rule: preserve the public contract.' }, requirement,
		...pair('was-open', 'TaskUpdate', { id: 'T-1', status: 'pending' }, 'Pending.'),
		...pair('finished', 'TaskUpdate', { id: 'T-1', status: 'completed' }, 'Done.'),
		task, ...edit, ...open,
		// A rejected attempt to mark a task complete must not supersede the live status.
		...pair('rejected', 'TaskUpdate', { id: 'T-7', status: 'completed' }, 'Task "T-7" updated — status: completed', true),
		...logs('history-', 8), ...failed, ...recent,
		{ role: 'user', content: 'Continue from the failed check.' },
	];
	return { messages, requirement, task, edit, open, failed, recent };
}

function assertPaired(messages: readonly AIMessage[]): void {
	const pending = new Set<string>();
	for (const message of messages) {
		if (!Array.isArray(message.content)) { continue; }
		for (const block of message.content) {
			if (block.type === 'tool_use') { assert.ok(block.id && !pending.has(block.id)); pending.add(block.id); }
			if (block.type === 'tool_result') { assert.ok(block.tool_use_id && pending.delete(block.tool_use_id)); }
		}
	}
	assert.equal(pending.size, 0);
}

function summary(request: AIMessage[], maxTokens: number, sizes: number[]): string {
	const size = estimateAgentInputTokens(withSystemPrompt(request), []);
	sizes.push(size);
	assert.ok(size <= agentInputLimit({ ...options, maxTokens }, 'summary'));
	const history = request[1].content as string;
	assertPaired(JSON.parse(history));
	assert.doesNotMatch(history, /PRIVATE_REASONING|REFERENCE_248|Project rule/);
	// A deterministic summarizer can repeat a fact only if this pass received it.
	return history.includes(constraint) ? constraint : 'Older logs reviewed.';
}

suite('Long task continuation', () => {
	test('multiple rounds preserve the initial constraint, changed file, unfinished task and recent paired evidence after supplements', async () => {
		const { messages, requirement, task, edit, open, failed, recent } = fixture();
		const origins = new ContextOrigins();
		const sizes: number[] = [];
		const windows: { before: number; after: number }[] = [];
		const reports: ContextCompactionStats[] = [];
		const compact = async (source: AIMessage[]) => {
			const before = estimate(source);
			const original = JSON.stringify(source);
			const candidate = await compactAgentContext({
				messages: source, options, tools, instruction, origins, includeDefaultPrompt: true, signal: new AbortController().signal,
				summarize: async (request, limit) => summary(request, limit, sizes),
				onCompacted: stats => reports.push(stats),
			});
			const after = estimate(candidate);
			windows.push({ before, after });
			assert.ok(before > agentInputLimit(options, 'chat') && after <= agentInputLimit(options, 'chat'));
			assert.strictEqual(JSON.stringify(source), original);
			assertPaired(candidate);
			assert.equal(candidate.at(-1), source.at(-1));
			assert.ok(!candidate.includes(requirement));
			assert.ok(candidate.some(message => message.role === 'assistant' && typeof message.content === 'string' && message.content.includes(constraint)));
			const coverage = origins.coverage(candidate);
			assert.ok(coverage.summary.has(origins.id(requirement)));
			for (const message of [task, ...edit, ...open, ...failed]) {
				assert.ok(candidate.includes(message));
				assert.ok(coverage.original.has(origins.id(message)) && !coverage.summary.has(origins.id(message)));
			}
			return candidate;
		};
		const first = await compact(messages);
		assert.ok(recent.every(message => first.includes(message)));
		assert.ok(!first.includes(messages[2]), 'a completed task must not pin its earlier pending update');
		const more = logs('next-', 8);
		const second = await compact([...first, ...more, { role: 'user', content: 'What remains before the change can be accepted?' }]);
		assert.deepEqual(second.slice(-3, -1), more.slice(-2));
		const blocks = second.flatMap(message => Array.isArray(message.content) ? message.content : []);
		const call = (name: string) => blocks.find(block => block.type === 'tool_use' && block.name === name)?.input;
		assert.equal(call('edit_file')?.path, changed);
		assert.equal(call('TaskUpdate')?.status, 'in_progress');
		assert.equal(call('TaskUpdate')?.id, call('run_command')?.taskId);
		assert.ok(blocks.some(block => block.type === 'tool_result' && block.is_error && block.content === 'Expected 100 but got 150.'));
		assert.equal(reports.length, 2);
		assert.equal(sizes.length, reports.reduce((total, stats) => total + stats.summaryPasses, 0));
		assert.ok(reports.every(stats => stats.summaryPasses >= 2 && stats.retainedToolMessages >= 8), JSON.stringify({ reports, windows, sizes }));
	});

	test('a failed or cancelled later pass discards provisional summaries and can retry the same original history', async () => {
		for (const cancel of [true, false]) {
			const { messages, task, failed } = fixture();
			const before = JSON.stringify(messages);
			const origins = new ContextOrigins();
			const controller = new AbortController();
			const second = new DeferredPromise<void>();
			const late = new DeferredPromise<string>();
			let reports = 0;
			const sizes: number[] = [];
			const common = { messages, options, tools, origins, instruction, includeDefaultPrompt: true, onCompacted: () => { reports++; } };
			const first = compactAgentContext({
				...common, signal: controller.signal,
				summarize: async (request, limit) => {
					const text = summary(request, limit, sizes);
					if (sizes.length === 1) { return text; }
					await second.complete();
					if (!cancel) { throw new Error('failed pass'); }
					return late.p;
				},
			});
			const rejected = assert.rejects(first, cancel ? { name: 'AbortError' } : /failed pass/);
			await second.p;
			if (cancel) { controller.abort(); }
			await rejected;
			await late.complete('LATE_SUMMARY');
			assert.equal(sizes.length, 2);
			assert.equal(reports, 0);
			assert.equal(JSON.stringify(messages), before);
			assert.equal(origins.coverage(messages).summary.size, 0);
			const retried = await compactAgentContext({
				...common, signal: new AbortController().signal, summarize: async (request, limit) => summary(request, limit, sizes),
			});
			assert.equal(reports, 1);
			assert.ok(retried.includes(task) && failed.every(message => retried.includes(message)));
			assert.ok(estimate(retried) <= agentInputLimit(options, 'chat'));
			assert.doesNotMatch(JSON.stringify(retried), /LATE_SUMMARY/);
			assert.equal(JSON.stringify(messages), before);
		}
	});

	test('a large edit may be summarized when retaining every tool would crowd out the budget', async () => {
		const edit = pair('large', 'write_file', { path: changed, content: 'x'.repeat(21_000) }, 'Saved.');
		const recent = pair('recent', 'read_file', { path: 'check.ts' }, 'line '.repeat(1450));
		const messages: AIMessage[] = [...edit, ...recent, { role: 'user', content: instruction }];
		const small = { ...options, maxContextTokens: 8000, maxTokens: 1000 };
		const result = await compactAgentContext({
			messages, tools: [], instruction, options: small, signal: new AbortController().signal,
			summarize: async (request, maxTokens) => {
				assert.ok(estimateAgentInputTokens(request, []) <= agentInputLimit({ ...small, maxTokens }, 'summary'));
				assert.ok(String(request[1].content).includes(changed));
				return 'Saved ' + changed;
			},
		});
		assert.ok(estimateAgentInputTokens(result, []) <= agentInputLimit(small, 'chat'));
		assert.ok(!result.includes(edit[0]) && recent.every(message => result.includes(message)));
		assertPaired(result);
	});

	test('ambiguous tool identifiers never enter a summary', async () => {
		const call: AIMessageContent = { type: 'tool_use', id: 'duplicate', name: 'read_file', input: {} };
		for (const blocks of [[call, call], [{ ...call, id: undefined }]]) {
			const messages = fixture().messages;
			messages[2] = { role: 'assistant', content: blocks };
			await assert.rejects(compactAgentContext({
				messages, options, tools, instruction, signal: new AbortController().signal,
				summarize: async () => assert.fail('ambiguous batch was submitted'),
			}), /工具调用标识/);
		}
	});
});
