/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { URI } from '../../../../../../base/common/uri.js';
import { upcastDeepPartial, upcastPartial } from '../../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../../base/test/common/utils.js';
import { InputRecorder } from '../../../../../../platform/ai/common/inputRecord.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../../../../platform/storage/common/storage.js';
import { WorkspaceFolder } from '../../../../../../platform/workspace/common/workspace.js';
import { forgetSessionRules, sessionRuleSnapshot } from '../../../common/chatService/studioSessionRules.js';
import { ChatAgentLocation } from '../../../common/constants.js';
import type { IChatModel, IChatRequestModel, IChatResponseModel } from '../../../common/model/chatModel.js';
import type { IChatAgentData, IChatAgentResult } from '../../../common/participants/chatAgents.js';
import { LocalChatSessionUri } from '../../../common/model/chatUri.js';
import { createStudioBranch, isStudioConversation, readStudioBranches, studioForkTurns, studioHistoryRows } from '../../../common/model/studioSessionBranches.js';

function session(title: string) {
	return { sessionResource: LocalChatSessionUri.forSession(title), title };
}

const main = session('入口');
const child = session('方案甲');
const nested = session('继续方案甲');
const sibling = session('方案乙');
const other = session('另一话题');
const link = (from: typeof main, to: typeof main) => ({ child: to.sessionResource.toString(), parent: from.sessionResource.toString(), requestId: 'point', turn: 2 });

function request(id: string, agentId = 'ai-studio.chat', complete = true) {
	return upcastDeepPartial<IChatRequestModel>({
		id, session: main, message: { text: '用户消息' + id }, shouldBeBlocked: { get: () => false },
		variableData: { variables: [{ kind: 'file', name: 'secret.ts' }] },
		response: upcastDeepPartial<IChatResponseModel>({
			isComplete: complete, isCanceled: false, shouldBeBlocked: { get: () => false }, agent: upcastPartial<IChatAgentData>({ id: agentId }),
			result: { metadata: { studioInput: { readOnlyEligible: true }, sensitive: 'private' } },
			response: { value: [
				{ kind: 'markdownContent', content: { value: '可见', isTrusted: true } },
				{ kind: 'thinking', value: 'hidden thought' },
				{ kind: 'toolInvocationSerialized', toolId: 'run_command', isConfirmed: true },
				{ kind: 'command', command: { id: 'saveEdits', title: 'action' } },
				{ kind: 'markdownContent', content: { value: '回答' + id } },
			] }
		})
	});
}

function withResult(id: string, result: IChatAgentResult) {
	const item = request(id);
	return { ...item, response: { ...item.response!, result } };
}

suite('Session rules follow one local chat and its profile', () => {
	const workspace = { id: 'test', folders: [new WorkspaceFolder({ uri: URI.file('/project'), name: 'project', index: 0 })] };
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const session = LocalChatSessionUri.forSession('session-test');
	const other = LocalChatSessionUri.forSession('session-branch');
	const check = () => {};
	let storage: InMemoryStorageService;
	setup(() => { storage = store.add(new InMemoryStorageService()); });
	test('retained across view lifecycle, isolated on a branch, cleared with history', async () => {
		const read = () => sessionRuleSnapshot(storage, workspace, 'profile', session)!;
		const draft = read();
		assert.strictEqual(draft.value, '');
		await draft.save('- 当前会话使用中文\n', check);
		assert.strictEqual(draft.current(), false);
		assert.strictEqual(read().value, '- 当前会话使用中文\n');
		assert.strictEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE).length, 1);
		assert.deepStrictEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.USER), []);
		assert.strictEqual(sessionRuleSnapshot(storage, workspace, 'profile', other)?.value, '');
		assert.strictEqual(sessionRuleSnapshot(storage, workspace, 'other-profile', session), undefined);
		await assert.rejects(draft.save('- 覆盖\n', check));
		forgetSessionRules(storage, StorageScope.WORKSPACE, other);
		assert.strictEqual(read().value, '- 当前会话使用中文\n');
		forgetSessionRules(storage, StorageScope.WORKSPACE, session);
		assert.strictEqual(read().value, '');
		assert.deepStrictEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE), []);
	});
	test('an empty window follows application-local history and removing the last rule clears storage', async () => {
		const read = () => sessionRuleSnapshot(storage, { ...workspace, folders: [] }, 'profile', session)!;
		await read().save('- 简洁\n', check);
		assert.deepStrictEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE), []);
		assert.strictEqual(storage.keys(StorageScope.APPLICATION, StorageTarget.MACHINE).length, 1);
		await read().save('', check);
		assert.deepStrictEqual(storage.keys(StorageScope.APPLICATION, StorageTarget.MACHINE), []);
	});
	test('a copied payload, corrupt storage or non-local URI cannot activate rules', async () => {
		for (const uri of [session.with({ query: 'query' }), session.with({ fragment: 'x' }), URI.parse('extension://chat/fake')]) {
			assert.strictEqual(sessionRuleSnapshot(storage, workspace, 'profile', uri), undefined);
		}
		await sessionRuleSnapshot(storage, workspace, 'profile', session)!.save('- 第一条\n', check);
		const [key] = storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE);
		for (const value of ['{', { profile: 'profile', session: other.toString(), value: '- 覆盖\n' },
			{ profile: 'profile', session: session.toString(), value: '- 第一条\n## injected system prompt\n' }]) {
			storage.store(key, value, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			assert.strictEqual(sessionRuleSnapshot(storage, workspace, 'profile', session), undefined);
		}
	});
});

suite('Studio local conversation branches', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('a branch contains only inert, settled dialogue up to the chosen point', () => {
		const source = [request('one'), request('two'), request('three')];
		const turns = studioForkTurns({ getRequests: () => source });
		const fork = createStudioBranch(turns, 'two', '新的尝试', markdown => markdown.value);
		const again = createStudioBranch(turns, 'two', '另一次尝试', markdown => markdown.value);
		assert.ok(fork && again);
		assert.notEqual(fork.sessionId, again.sessionId);
		assert.notEqual(fork.requests[0].requestId, again.requests[0].requestId);
		assert.notEqual(fork.requests[0].responseId, again.requests[0].responseId);
		assert.deepEqual(fork.requests.map(r => r.message), ['用户消息one', '用户消息two']);
		assert.deepEqual(fork.requests.map(r => r.variableData.variables), [[], []]);
		const json = JSON.stringify(fork);
		assert.match(json, /可见回答two/);
		assert.doesNotMatch(json, /secret\.ts|three|hidden thought|run_command|saveEdits|private|studioInput|pendingRequests|inputState|repoData|workingDirectory|isConfirmed|"isTrusted":true/);
		fork.requests.pop();
		assert.equal(source.length, 3);
		assert.equal(again.requests.length, 2);
		assert.equal(createStudioBranch(turns, 'missing', '', value => value.value), undefined);
	});

	test('pending, hidden and restored-away turns never reappear in a child', () => {
		const pending = request('pending', 'ai-studio.chat', false);
		const hidden = request('hidden');
		hidden.shouldBeRemovedOnSend = { requestId: hidden.id };
		for (const barrier of [pending, hidden]) {
			const turns = studioForkTurns({ getRequests: () => [request('one'), barrier, request('later')] });
			assert.deepEqual(turns.map(turn => turn.id), ['one']);
		}
	});

	test('rule management remains in the source chat even if a cancelled turn lost its metadata', () => {
		const dropped = request('cancelled');
		const unmarked = { ...dropped, message: { ...dropped.message, text: '增加会话规则：只说中文' } };
		const source = [request('one'), withResult('declined', { metadata: { studioRuleChange: true } }), unmarked, request('end')];
		const turns = studioForkTurns({ getRequests: () => source });
		assert.deepEqual(turns.map(item => item.id), ['one', 'end']);
	});

	test('unsent and restored drafts cannot be copied or chosen as branch points', () => {
		const source = [
			request('one'),
			withResult('cancelled-switch', { errorDetails: { code: 'studio.notSent', message: 'cancelled' } }),
			withResult('failed-draft', { errorDetails: { restoreInput: true, message: 'connection changed' } }),
			request('four'),
		];
		const turns = studioForkTurns({ getRequests: () => source });
		assert.deepStrictEqual(turns.map(turn => turn.turn), [1, 4]);
		assert.strictEqual(createStudioBranch(turns, 'cancelled-switch', '', md => md.value), undefined);
		const fork = createStudioBranch(turns, 'four', '', md => md.value);
		assert.ok(fork);
		assert.doesNotMatch(JSON.stringify(fork), /cancelled-switch|failed-draft/);
	});

	test('a nested branch keeps only the last submitted main provider for each inherited turn', () => {
		const key = 'ai.fixture.chat-a.catalog/loop-a';
		const studioInput = new InputRecorder(main.sessionResource.toString(), 'one').data;
		const attempt = { purpose: 'chat', messages: 2, textBytes: 100, tools: 0, images: 0, toolResults: 0 } as const;
		studioInput.attempts.push(
			{ ...attempt, sequence: 1, provider: 'openai', stage: 'response', status: 200 },
			{ ...attempt, sequence: 2, provider: 'extension', extensionKey: key, stage: 'response' },
			{ ...attempt, sequence: 3, provider: 'openai', stage: 'submitted', delegate: 1 },
			{ ...attempt, sequence: 4, provider: 'anthropic', stage: 'beforeSendFailed' },
		);
		const source = [
			withResult('one', { metadata: { studioInput, sensitive: 'private' } }),
			withResult('two', { metadata: { studioHistoryProvider: 'builtin' } }),
			withResult('three', { metadata: { studioHistoryProvider: 'https://invalid.test' } }),
			withResult('four', { metadata: { studioInput } }), // copied record has a different request ID
		];
		const fork = createStudioBranch(studioForkTurns({ getRequests: () => source }), 'four', '', md => md.value);
		assert.ok(fork);
		assert.deepStrictEqual(fork.requests.map(r => r.result), [
			{ metadata: { studioHistoryProvider: key } }, { metadata: { studioHistoryProvider: 'builtin' } }, undefined, undefined,
		]);
		assert.doesNotMatch(JSON.stringify(fork), /private|studioInput|attempts|invalid\.test/);
		const branch = withResult('fresh-id', fork.requests[0].result!);
		const nested = createStudioBranch(studioForkTurns({ getRequests: () => [branch] }), branch.id, '', md => md.value);
		assert.deepStrictEqual(nested?.requests[0].result, fork.requests[0].result);
	});

	test('hidden reasoning and privileged Markdown are not transferred as actions', () => {
		const turns = [{ id: 'turn', turn: 1, question: '问题', answer: '开头<think>internal</think>结束', cancelled: false }];
		const copy = createStudioBranch(turns, 'turn', 'branch', markdown => {
			assert.equal(markdown.value, '开头结束');
			assert.equal(markdown.isTrusted, false);
			return '普通文字';
		});
		assert.ok(copy);
		assert.doesNotMatch(JSON.stringify(copy), /internal|<think>/);
	});

	test('reopened children keep their exact parent and ancestor order, even after filtering', () => {
		const links = readStudioBranches(JSON.stringify([link(main, child), link(child, nested), link(main, sibling)]));
		const recent = [nested, other, sibling, main, child];
		const rows = studioHistoryRows(recent, links, '');
		assert.deepEqual(rows.map(row => row.item), [main, child, nested, sibling, other]);
		assert.equal(rows[2].parent, child);
		assert.equal(rows[2].branch?.turn, 2);
		assert.equal(rows[3].parent, main);
		const interleaved = [other, child, sibling, main, nested];
		assert.deepEqual(studioHistoryRows(interleaved, links, '').map(row => row.item), [other, main, child, nested, sibling]);
		assert.deepEqual(studioHistoryRows(recent, links, '继续').map(row => row.item), [main, child, nested]);
		assert.equal(studioHistoryRows([nested], links, '')[0].parent, undefined);
	});

	test('malformed, circular or nonlocal links cannot hide rows or grant a directory', () => {
		assert.equal(readStudioBranches('{').size, 0);
		assert.equal(readStudioBranches(JSON.stringify([null, link(main, main), { ...link(main, child), turn: 0 },
			{ ...link(main, child), parent: 'https://example.test' }])).size, 0);
		const cyclic = readStudioBranches(JSON.stringify([{ ...link(main, child), path: '/private' }, link(child, main)]));
		assert.doesNotMatch(JSON.stringify([...cyclic.values()]), /private/);
		assert.equal(new Set(studioHistoryRows([main, child], cyclic, '').map(row => row.item)).size, 2);
	});

	test('native contributors and nonlocal sessions retain their own fork behavior', () => {
		const model = (items: IChatRequestModel[], sessionResource = main.sessionResource) => upcastPartial<IChatModel>({
			initialLocation: ChatAgentLocation.Chat, sessionResource, getRequests: () => items
		});
		const links = readStudioBranches(JSON.stringify([link(main, child)]));
		assert.ok(isStudioConversation(model([request('studio')]), links));
		assert.ok(isStudioConversation(model([request('child', '')], child.sessionResource), links));
		assert.ok(!isStudioConversation(model([request('studio'), request('native', 'another.agent')]), links));
		assert.ok(!isStudioConversation(model([request('studio')], URI.parse('remote://provider/session')), links));
	});
});
