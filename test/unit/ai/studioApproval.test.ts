/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { fileAlreadyExistsMessage } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import type { AgentStep } from '../../../src/vs/platform/ai/common/aiTypes.js';
import type { DelegationRecord } from '../../../src/vs/platform/ai/common/delegation.js';
import { approvalOutcome, studioApproval } from '../../../src/vs/workbench/contrib/aiChat/browser/studioApproval.js';
import { StudioToolProgress } from '../../../src/vs/workbench/contrib/aiChat/browser/studioToolProgress.js';
import { IChatToolInvocation, ToolConfirmKind } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';

const command = { kind: 'command', sandbox: 'required', command: 'npm test', cwd: '/project/one' } as const;

suite('Studio command approval', () => {
	test('private task approvals show the host identity without changing the operation or formatting a link', () => {
		const { confirmationMessages: card } = studioApproval({
			...command, purpose: 'test', teamRequester: { model: 'GPT [链接](command:run)', role: '测试', ordinal: 2 },
		});
		assert.match(card.message.value, /请求方.*子代理&nbsp;2 · `测试` · `GPT \[链接\]\(command:run\)`/);
		assert.match(card.message.value, /目的.*运行测试[\s\S]*命令.*npm test/);
		assert.equal(card.allowAutoConfirm, false);
		assert.ok(!card.message.isTrusted);
	});

	test('the member assignment stays separate from a worker number and untrusted display text', () => {
		const member = { model: 'GPT [链接](command:run)', role: '前端' };
		for (const [identity, label] of [
			[member, '团队成员'],
			[{ ...member, memberTask: 3 }, '成员任务&nbsp;3'],
			[{ ...member, memberTask: 3, ordinal: 2 }, '成员任务&nbsp;3&nbsp;·&nbsp;子代理&nbsp;2'],
		] as const) {
			const { confirmationMessages: card } = studioApproval({ ...command, teamRequester: identity });
			assert.ok(card.message.value.includes(label + ' · `前端` · `GPT [链接](command:run)`'), card.message.value);
			assert.equal(card.allowAutoConfirm, false);
			assert.ok(!card.message.isTrusted);
		}
	});

	test('discloses the trusted purpose, command, directory, all write roots and the skip consequence', () => {
		const { confirmationMessages: card } = studioApproval({
			...command, purpose: 'test', writeRoots: ['/project/one', '/project/two words']
		});
		assert.equal(card.allowAutoConfirm, false);
		assert.match(card.title, /沙箱中/);
		assert.match(card.message.value, /目的.*运行测试/);
		assert.match(card.message.value, /命令[\s\S]*npm test/);
		assert.match(card.disclaimer.value, /工作目录.*\/project\/one/);
		assert.match(card.disclaimer.value, /写入范围.*工作目录.*临时目录.*\/project\/two words/);
		assert.equal(card.disclaimer.value.split(command.cwd).length, 2);
		assert.match(card.disclaimer.value, /网络权限.*默认阻止联网.*沙箱不可用时不运行/);
		assert.match(card.disclaimer.value, /跳过后.*不运行这次测试/);
	});

	test('only substitutes an exact write root and never promotes a subdirectory to the whole workspace', () => {
		const { confirmationMessages: same } = studioApproval({ ...command, writeRoots: [command.cwd] });
		assert.match(same.disclaimer.value, /写入范围.*工作目录.*临时目录/);
		assert.equal(same.disclaimer.value.split(command.cwd).length, 2);
		const { confirmationMessages: parent } = studioApproval({ ...command, writeRoots: ['/project'] });
		assert.match(parent.disclaimer.value, /写入范围.*临时目录.*`\/project`/);
		assert.doesNotMatch(parent.disclaimer.value, /写入范围.*工作目录/);
	});

	test('never infers purpose or unrestricted rights from text, and distinguishes an unknown from an empty root set', () => {
		const { confirmationMessages: unknown } = studioApproval({ ...command, command: 'echo "npm test"' });
		assert.match(unknown.message.value, /目的.*未提供/);
		assert.doesNotMatch(unknown.disclaimer.value, /测试结果/);
		assert.match(unknown.disclaimer.value, /工作区写入范围未提供/);
		const { confirmationMessages: none } = studioApproval({ ...command, writeRoots: [] });
		assert.doesNotMatch(none.disclaimer.value, /工作区根目录|范围未提供/);
		assert.match(none.disclaimer.value, /写入范围.*临时目录/);
	});

	test('separates command access from the one verified output and shows whether its contents will be replaced', () => {
		for (const outputExists of [true, false]) {
			const { confirmationMessages: card } = studioApproval({
				...command, stdoutFile: '/project/one/结果 \u202e.md', outputExists, writeRoots: []
			});
			assert.match(card.title, /沙箱.*保存标准输出/);
			assert.match(card.message.value, /目的.*标准输出/);
			assert.match(card.disclaimer.value, /写入范围.*工作区只读/);
			assert.match(card.disclaimer.value, outputExists ? /替换内容.*结果/ : /新建文件.*结果/);
			assert.match(card.disclaimer.value, /\\u202e/);
			assert.match(card.disclaimer.value, /跳过后.*不运行.*不修改/);
			assert.equal(card.allowAutoConfirm, false);
		}
	});

	test('warns about system access when sandboxing is off even if stale roots are present', () => {
		const { confirmationMessages: card } = studioApproval({ ...command, sandbox: 'off', writeRoots: ['/unused'], stdoutFile: '/unused/path' });
		assert.match(card.title, /沙箱外/);
		assert.match(card.disclaimer.value, /写入范围.*当前用户权限.*工作区外/);
		assert.match(card.disclaimer.value, /网络权限.*沙箱已关闭.*系统权限/);
		assert.match(card.disclaimer.value, /跳过后.*拒绝结果/);
		assert.doesNotMatch(card.disclaimer.value, /默认阻止|临时目录|unused/);
	});

	test('a Git worktree is a separate approval, never a sandboxed test or an already successful checkout', () => {
		const worktreePath = '/project/one_wt_fixture';
		const { confirmationMessages: card } = studioApproval({
			kind: 'worktree', command: 'git worktree add --detach ' + worktreePath + ' HEAD', cwd: command.cwd, worktreePath, sandbox: 'off'
		});
		assert.match(card.title, /子智能体.*工作树/);
		assert.match(card.message.value, /git worktree add --detach/);
		assert.match(card.disclaimer.value, /写入范围.*元数据.*one_wt_fixture/);
		assert.match(card.disclaimer.value, /网络权限.*沙箱外运行/);
		assert.match(card.disclaimer.value, /跳过后.*不创建工作树/);
		assert.doesNotMatch(card.disclaimer.value, /默认阻止|已创建|测试结果/);
		assert.match(approvalOutcome('worktree', 'approved'), /已允许.*创建工作树/);
		assert.match(approvalOutcome('worktree', 'expired'), /审批已失效.*未创建工作树/);
	});

	test('renders command and directory values as literal data even with Markdown and hidden formatting', async () => {
		const input = {
			...command, command: 'display\n  ```\n[caption](https://example.invalid)\u202e',
			cwd: '/project/``[link](https://example.invalid)``', writeRoots: ['/project/<b>name</b>', '/project/\u2066hidden']
		};
		const original = structuredClone(input);
		const { confirmationMessages: { message, disclaimer } } = studioApproval(input);
		assert.deepEqual(input, original);
		assert.match(message.value, /\\u202e/);
		assert.match(disclaimer.value, /\\u2066/);
		assert.match(disclaimer.value, /JSON/);
		// The unit build emits TypeScript only. Use the same vendored JavaScript
		// parser as the workbench to verify that no new link or tag was created.
		const marked: typeof import('../../../src/vs/base/common/marked/marked.js') = await import(pathToFileURL(resolve('src/vs/base/common/marked/marked.js')).href);
		for (const part of [message, disclaimer]) {
			assert.equal(part.isTrusted, false);
			assert.equal(part.supportHtml, false);
			assert.equal(part.supportThemeIcons, false);
			assert.doesNotMatch(part.value, /[\u202e\u2066]/);
			const html = await marked.parse(part.value);
			assert.doesNotMatch(html, /<a\b|<img\b|<b>/);
			assert.match(html, /<code\b/);
		}
	});

	test('distinguishes an expired approval, a skipped command and denied permission from execution failure', () => {
		assert.match(approvalOutcome('command', 'expired'), /审批已失效.*命令未运行/);
		assert.match(approvalOutcome('command', 'skipped'), /已跳过.*命令未运行/);
		assert.match(approvalOutcome('command', 'denied'), /未获允许.*命令未运行/);
		assert.doesNotMatch(approvalOutcome('command', 'approved'), /已运行|已完成|失败/);
	});
});

suite('Studio approval lifecycle', () => {
	const request = { ...command, requestId: 'approval', executionId: 'execution', toolCallId: 'tool', purpose: 'test' } as const;
	const step: AgentStep = { type: 'tool_use', toolName: 'run_command', toolCallId: request.toolCallId, toolInput: { command: request.command }, content: '', timestamp: 1, stepNumber: 1 };
	function fixture(delegation?: (id: string) => DelegationRecord | undefined) {
		const cards: IChatToolInvocation[] = [];
		const progress = new StudioToolProgress('chat', parts => {
			for (const part of parts) { if (part.kind === 'toolInvocation') { cards.push(part); } }
		}, delegation);
		const token = new CancellationTokenSource();
		progress.start(step);
		return { cards, progress, token, dispose() { progress.dispose(); token.dispose(true); } };
	}

	test('team activity follows the local assignment across provider ID reuse, retaining real failure and blocked states', () => {
		const member = { role: '测试', model: '模型 C', apiType: 'openai', modelId: 'hidden-id' } as const;
		let job: DelegationRecord = {
			id: 'one', toolCallId: 'same', type: 'general-purpose', name: 'test', description: 'test', messages: 0, retryable: false,
			dependsOn: [], plannedMember: member, status: 'pending',
		};
		const { cards, progress, dispose } = fixture(id => id === job.toolCallId ? job : undefined);
		try {
			const start: AgentStep = { ...step, toolName: 'Agent', toolCallId: 'same', toolInput: { member: 'spoof' }, stepNumber: 2 };
			progress.start(start);
			assert.equal(cards[1].invocationMessage, '测试 · 模型 C');
			progress.update({ type: 'toolProgress', stepNumber: 2, toolCallId: 'same', phase: 'running' });
			const current = cards[1].state.get();
			assert.ok(current.type === IChatToolInvocation.StateKind.Executing);
			assert.equal(current.progress.get().message, '测试 · 模型 C · 进行中');
			Object.assign(job, { status: 'error', teamToolFailure: '测试失败（退出码 1）。' });
			job = { ...job, id: 'two', plannedMember: { ...member, role: '文档', model: '模型 D' }, status: 'blocked', blockedByRole: '测试', teamToolFailure: undefined };
			progress.start({ ...start, stepNumber: 3 });
			const end: AgentStep = { ...start, type: 'tool_result', isError: true, content: 'private stdout', stepNumber: 4 };
			progress.finish({ ...end, toolUseStep: 3, outcome: 'denied' });
			progress.finish({ ...end, toolUseStep: 2, outcome: 'error' });
			assert.equal(cards[1].toJSON().pastTenseMessage, '测试 · 模型 C · 测试失败（退出码 1）。');
			assert.equal(cards[2].toJSON().pastTenseMessage, '文档 · 模型 D · 未启动，「测试」未完成');
		} finally { dispose(); }
	});

	test('a team member with a reused tool ID gets its own approval without confirming the coordinator', async () => {
		const { cards, progress, token, dispose } = fixture();
		try {
			const delegated = { ...request, requestId: 'member-test', teamRequester: { model: '模型B', role: '测试', memberTask: 3 } };
			const approval = progress.approve(delegated, token.token);
			assert.equal(cards.length, 2);
			assert.equal(cards[0].state.get().type, IChatToolInvocation.StateKind.Streaming);
			assert.equal(cards[1].toolCallId, 'member-test');
			assert.equal(IChatToolInvocation.confirmWith(cards[1], { type: ToolConfirmKind.UserAction }), true);
			assert.equal(await approval, true);
			const original = progress.approve(request, token.token);
			assert.equal(IChatToolInvocation.confirmWith(cards[0], { type: ToolConfirmKind.Denied }), true);
			assert.equal(await original, false);
		} finally { dispose(); }
	});

	test('a private test never consumes the coordinator’s command with the same provider ID', async () => {
		const { cards, progress, token, dispose } = fixture();
		try {
			for (const ordinal of [1, 2]) {
				const child = { model: 'A', role: '测试', ordinal };
				const approval = progress.approve({ ...request, teamRequester: child, requestId: 'child-' + ordinal, command: 'npm test ' + ordinal }, token.token);
				assert.equal(cards.length, ordinal + 1);
				assert.equal(cards[0].state.get().type, IChatToolInvocation.StateKind.Streaming);
				assert.equal(cards[ordinal].state.get().type, IChatToolInvocation.StateKind.WaitingForConfirmation);
				assert.equal(cards[ordinal].toolCallId, 'child-' + ordinal);
				if (ordinal === 2) {
					assert.equal(IChatToolInvocation.confirmWith(cards[1], { type: ToolConfirmKind.UserAction }), false);
					assert.equal(cards[2].state.get().type, IChatToolInvocation.StateKind.WaitingForConfirmation);
				}
				assert.equal(IChatToolInvocation.confirmWith(cards[ordinal], { type: ordinal === 1 ? ToolConfirmKind.UserAction : ToolConfirmKind.Denied }), true);
				assert.equal(await approval, ordinal === 1);
			}
			const original = progress.approve(request, token.token);
			assert.equal(cards.length, 3);
			assert.equal(IChatToolInvocation.confirmWith(cards[0], { type: ToolConfirmKind.UserAction }), true);
			assert.equal(await original, true);
		} finally { dispose(); }
	});

	test('a reused provider ID never routes the second result to the first chat row', () => {
		const { cards, progress, dispose } = fixture();
		try {
			const read: AgentStep = { ...step, toolName: 'read_file', stepNumber: 2, toolInput: { path: 'first.ts' } };
			progress.start(read);
			progress.start({ ...read, stepNumber: 3, toolInput: { path: 'second.ts' } });
			progress.update({ type: 'toolProgress', stepNumber: 3, toolCallId: request.toolCallId, phase: 'lines', count: 4 });
			const first = cards[1].state.get(), second = cards[2].state.get();
			assert.ok(first.type === IChatToolInvocation.StateKind.Executing && second.type === IChatToolInvocation.StateKind.Executing);
			assert.equal(first.progress.get().message, undefined);
			assert.equal(second.progress.get().message, '读取文件 · second.ts · 已读取 4 行');
			const end: AgentStep = { ...read, type: 'tool_result', outcome: 'error', isError: true, stepNumber: 4, toolUseStep: 3 };
			progress.finish(end);
			progress.finish(end);
			assert.equal(cards[0].state.get().type, IChatToolInvocation.StateKind.Streaming);
			assert.equal(cards[1].state.get().type, IChatToolInvocation.StateKind.Executing);
			assert.match(String(cards[2].toJSON().pastTenseMessage), /second\.ts/);
			progress.finish({ ...end, stepNumber: 5, toolUseStep: 2 });
			assert.match(String(cards[1].toJSON().pastTenseMessage), /first\.ts/);
		} finally { dispose(); }
	});

	test('a creation conflict reports the occupied name without implying a permission denial or revealing an absolute path', () => {
		const { cards, progress, dispose } = fixture();
		try {
			const start: AgentStep = { ...step, stepNumber: 2, toolCallId: 'create', toolName: 'write_file', toolInput: { path: '/private/fixture/src/parser.ts' } };
			progress.start(start);
			progress.finish({ ...start, type: 'tool_result', outcome: 'denied', isError: true, content: fileAlreadyExistsMessage });
			const label = String(cards[1].toJSON().pastTenseMessage);
			assert.match(label, /parser\.ts.*路径已存在.*未覆盖/);
			assert.doesNotMatch(label, /未获允许|private|fixture/);
		} finally { dispose(); }
	});

	for (const type of [ToolConfirmKind.Denied, ToolConfirmKind.Skipped] as const) {
		test(type === ToolConfirmKind.Denied ? 'denial is distinct from a failed command' : 'skipping a command keeps its actual outcome on reload', async () => {
			const { cards, progress, token, dispose } = fixture();
			try {
				const approval = progress.approve(request, token.token);
				assert.equal(cards.length, 1);
				assert.equal(cards[0].state.get().type, IChatToolInvocation.StateKind.WaitingForConfirmation);
				assert.equal(IChatToolInvocation.confirmWith(cards[0], { type }), true);
				assert.equal(await approval, false);
				progress.finish({ ...step, type: 'tool_result', isError: true, outcome: 'denied' });
				assert.equal(cards[0].state.get().type, IChatToolInvocation.StateKind.Cancelled);
				const saved = cards[0].toJSON();
				assert.equal(saved.invocationMessage, saved.pastTenseMessage);
				assert.match(String(saved.invocationMessage), type === ToolConfirmKind.Denied ? /未获允许.*未运行/ : /已跳过.*未运行/);
			} finally { dispose(); }
		});
	}

	test('pausing immediately removes a pending approval and rejects a late confirmation', async () => {
		const { cards, progress, token, dispose } = fixture();
		try {
			const approval = progress.approve(request, token.token);
			token.cancel();
			assert.equal(IChatToolInvocation.confirmWith(cards[0], { type: ToolConfirmKind.UserAction }), false);
			assert.equal(await approval, false);
			assert.match(String(cards[0].toJSON().invocationMessage), /审批已失效.*未运行/);
		} finally { dispose(); }
	});

	test('cancellation before the decision is returned wins over a simultaneous click', async () => {
		const { cards, progress, token, dispose } = fixture();
		try {
			const approval = progress.approve(request, token.token);
			assert.equal(IChatToolInvocation.confirmWith(cards[0], { type: ToolConfirmKind.UserAction }), true);
			token.cancel();
			assert.equal(await approval, false);
			assert.match(String(cards[0].toJSON().pastTenseMessage), /审批已失效.*未运行/);
		} finally { dispose(); }
	});

	test('a runtime denial before prompting is never labelled as a failed execution', () => {
		const { cards, progress, dispose } = fixture();
		try {
			progress.finish({ ...step, type: 'tool_result', outcome: 'denied', isError: true, content: '只读模式' });
			assert.match(String(cards[0].toJSON().pastTenseMessage), /未获允许/);
			assert.doesNotMatch(String(cards[0].toJSON().pastTenseMessage), /失败/);
		} finally { dispose(); }
	});

	test('an approval is only permission until the runtime reports a result', async () => {
		const { cards, progress, token, dispose } = fixture();
		try {
			const approval = progress.approve(request, token.token);
			assert.equal(IChatToolInvocation.confirmWith(cards[0], { type: ToolConfirmKind.UserAction }), true);
			assert.equal(await approval, true);
			assert.equal(cards[0].state.get().type, IChatToolInvocation.StateKind.Executing);
			const failure: AgentStep = { ...step, type: 'tool_result', code: 'studio.commandNotRun', outcome: 'error', isError: true, content: '测试未运行 · 沙箱不可用' };
			progress.finish(failure);
			assert.equal(cards[0].toJSON().pastTenseMessage, failure.content);
		} finally { dispose(); }
	});

	test('delegated worktree permission does not claim completion or finish the parent call', async () => {
		const { cards, progress, token, dispose } = fixture();
		try {
			progress.start({ ...step, toolName: 'Agent', toolCallId: 'parent' });
			const pending = progress.approve({ ...request, kind: 'worktree', sandbox: 'off', toolCallId: 'parent', command: 'git worktree add --detach fixture HEAD', worktreePath: 'fixture' }, token.token);
			const child = cards.at(-1)!;
			assert.equal(child.toolCallId, request.requestId);
			assert.equal(IChatToolInvocation.confirmWith(child, { type: ToolConfirmKind.UserAction }), true);
			assert.equal(await pending, true);
			assert.match(String(child.toJSON().pastTenseMessage), /已允许.*创建工作树/);
			assert.equal(cards[1].state.get().type, IChatToolInvocation.StateKind.Executing);
		} finally { dispose(); }
	});
});
