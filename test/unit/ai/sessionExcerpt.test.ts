/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import type { IFileContent } from '../../../src/vs/platform/files/common/files.js';
import { prepareSessionBatches } from '../../../src/vs/platform/ai/common/sessionBatch.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { type IChatRequestSessionReferenceVariableEntry, OmittedState } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { createSessionExcerpt, createWholeSessionReference, decodePeerMessages, excerptDisplayRange, excerptRangeLabel, excerptText, exportPeerMessages, type IStudioSessionSource, isPeerSession, listExcerptSessions, peerSession, readExcerptMessages, resolveSessionExcerpt, resolveSessionSelections, reuseSessionReference, sessionWorkspaceName, type StudioPeerSessions, watchSessionExcerpt } from '../../../src/vs/workbench/contrib/chat/common/attachments/studioSessionExcerpt.js';
import { createAgentDeps, createTestAgent } from './helpers/testMocks.js';

const resource = URI.parse('vscode-chat-session://local/c291cmNl');
const current = URI.parse('vscode-chat-session://local/Y3VycmVudA');
const remote = URI.parse('other://provider/secret');
const token = CancellationToken.None;
const files = {
	realpath: async (uri: URI) => uri,
	readFile: async () => { throw new Error('Unexpected file read'); },
};

function fixture() {
	const state = { listed: true, deleted: false, user: '左标记\r\n需要引用的片段\r\n右标记', loaded: 0, disposed: 0, blocked: false, afterLoad: () => { } };
	const visible = { shouldBeBlocked: { get: () => state.blocked }, timestamp: 1 };
	const requests = () => [
		{ ...visible, id: 'first', message: { text: 'other user message' } },
		{ ...visible, id: 'system', isSystemInitiated: true, message: { text: 'automatic instruction' } },
		{ ...visible, id: 'removed', shouldBeRemovedOnSend: {}, message: { text: 'discarded' } },
		{
			...visible, id: 'selected', message: { text: state.user }, attachedContext: ['unrelated file'], response: {
				...visible, isComplete: true, entireResponse: { value: [{ kind: 'markdownContent', content: { value: 'entire old response' } }] },
				response: { value: [
					{ kind: 'thinking', content: { value: 'hidden thinking' } },
					{ kind: 'toolInvocation', invocationMessage: 'private tool output' },
					{ kind: 'markdownContent', content: { value: '开头😀答案结尾', uris: ['private metadata'] }, inlineReferences: ['private reference'] },
				] },
			}
		},
	];
	const source: IStudioSessionSource = {
		current, plainText: markdown => markdown.value,
		chat: {
			isLocalSessionDeleted: (uri: URI) => state.deleted && uri.toString() === resource.toString(),
			getLocalSessionHistory: async () => (state.listed ? [resource, current, remote] : [current, remote]).map(sessionResource => ({ sessionResource, title: 'private title' })),
			acquireOrLoadSession: async (sessionResource: URI) => {
				state.loaded++;
				state.afterLoad();
				return { object: { sessionResource, getRequests: requests }, dispose: () => state.disposed++ };
			}
		} as unknown as IStudioSessionSource['chat']
	};
	return { state, source };
}

suite('Session excerpt attachments', () => {
	test('repeat a whole-session pointer without opening the source or carrying an old label', async () => {
		const { source, state } = fixture();
		const whole = await createWholeSessionReference(resource);
		const stale = { ...whole, name: 'PRIVATE_OLD_NAME', cachedText: 'PRIVATE_TEXT', range: { start: 0, endExclusive: 9 } };
		assert.deepEqual(await reuseSessionReference(source, stale, token), whole);
		for (const bad of [{ ...whole, id: 'wrong' }, { ...whole, value: remote }, { ...whole, value: current }, { ...whole, whole: undefined }]) {
			assert.equal(await reuseSessionReference(source, bad, token), undefined);
		}
		state.listed = false;
		assert.equal(await reuseSessionReference(source, whole, token), undefined);
		state.listed = true;
		state.deleted = true;
		assert.equal(await reuseSessionReference(source, whole, token), undefined);
		assert.equal(state.loaded, 0);
	});

	test('excerpt reuse rejects modified text, mixed scopes, cancellation and removal during validation', async () => {
		const { source, state } = fixture();
		const [, user] = await readExcerptMessages(source, resource, token);
		const original = await createSessionExcerpt(resource, user, 4, 8);
		assert.ok(original);
		assert.deepEqual(await reuseSessionReference(source, { ...original, name: 'old' }, token), original);
		assert.equal(await reuseSessionReference(source, { ...original, whole: true }, token), undefined);
		assert.equal(await reuseSessionReference(source, original, CancellationToken.Cancelled), undefined);
		const previous = state.user;
		state.user = '已改动的正文与原文本不符';
		assert.equal(await reuseSessionReference(source, original, token), undefined);
		state.user = previous;
		state.afterLoad = () => { state.deleted = true; };
		assert.equal(await reuseSessionReference(source, original, token), undefined);
		assert.equal(state.loaded, state.disposed);
	});

	test('lists only other local sessions and previews only displayed text fields', async () => {
		const { source, state } = fixture();
		assert.deepStrictEqual((await listExcerptSessions(source)).map(item => item.sessionResource), [resource]);
		const messages = await readExcerptMessages(source, resource, token);
		assert.deepStrictEqual(messages.map(message => message.text), ['other user message', '左标记\n需要引用的片段\n右标记', '开头😀答案结尾']);
		assert.strictEqual(state.disposed, 1);
	});

	test('distinguishes disjoint selections by one-based code points without changing the UTF-16 pointers', async () => {
		const { source } = fixture();
		const [, user, answer] = await readExcerptMessages(source, resource, token);
		const first = await createSessionExcerpt(resource, answer, 0, 4);
		const second = await createSessionExcerpt(resource, answer, 6, 8);
		const emoji = await createSessionExcerpt(resource, answer, 2, 4);
		const question = await createSessionExcerpt(resource, user, 4, 8);
		assert.ok(first?.excerpt && second?.excerpt && emoji?.excerpt && question?.excerpt);
		assert.equal(first.name, '会话片段 · 第 4 轮 · 回答 · 第 1 至 3 个字符');
		assert.equal(second.name, '会话片段 · 第 4 轮 · 回答 · 第 6 至 7 个字符');
		assert.equal(emoji.name, '会话片段 · 第 4 轮 · 回答 · 第 3 个字符');
		assert.equal(question.name, '会话片段 · 第 4 轮 · 提问 · 第 5 至 8 个字符');
		assert.notEqual(first.id, second.id);
		for (const entry of [first, second, emoji, question]) {
			const { start, end, role } = entry.excerpt!;
			const message = role === 'user' ? user : answer;
			assert.ok(entry.name.endsWith(excerptRangeLabel(message.text, start, end)));
			assert.equal(excerptDisplayRange(entry.name), entry.name.slice('会话片段 · '.length));
		}
		const { roots } = await resolveSessionSelections(source, [first, second], token);
		assert.deepEqual(roots.map(root => !root.whole && [root.start, root.end]), [[0, 4], [6, 8]]);
	});

	test('only recognises canonical excerpt locations when showing untrusted history labels', () => {
		const name = '会话片段 · 第 2 轮 · 回答 · 第 8 至 15 个字符';
		assert.equal(excerptDisplayRange(name), '第 2 轮 · 回答 · 第 8 至 15 个字符');
		assert.equal(excerptDisplayRange(name, true), '第 2 轮回答 · 8–15 字');
		for (const invalid of [
			'', '会话片段 · 2026/1/1 12:00:00 · 第 2 轮 · 回答', name.slice('会话片段 · '.length),
			'private ' + name, name + '\n/private/file.ts', name + '\n', name.replace('回答', '隐私'),
			name.replace('2 轮', '0 轮'), name.replace('2 轮', '02 轮'), name.replace('8 至', '0 至'),
			name.replace('15', '8'), name.replace('15', '7'), name.replace('15', '12345678'),
			name.replace('8 至 15', '08'), name.replace('8 至 15', '０'), name.replace('8 至 15', '-1'),
		]) {
			assert.equal(excerptDisplayRange(invalid), undefined);
		}
	});

	test('draft stores only a pointer, and both roles send exactly the chosen UTF-16 range', async () => {
		const { source, state } = fixture();
		const [, user, assistant] = await readExcerptMessages(source, resource, token);
		for (const [message, expected] of [[user, '需要引用的片段'], [assistant, '答案']] as const) {
			const start = message.text.indexOf(expected);
			const entry = await createSessionExcerpt(resource, message, start, start + expected.length);
			assert.ok(entry);
			assert.ok(!JSON.stringify(entry).includes(expected));
			const result = await resolveStudioAttachments([entry, entry], files, token, undefined, source);
			assert.deepStrictEqual(result.warnings, []);
			assert.strictEqual(result.text, '');
			assert.ok(result.sessionExcerpt);
			assert.strictEqual(result.excerptSource?.toString(), resource.toString());
			assert.strictEqual(result.sessionExcerpt.split('\n').at(-1), expected);
			assert.doesNotMatch(result.sessionExcerpt, /左标记|右标记|开头|结尾|private|hidden|automatic|discarded|other user|unrelated|entire old|vscode-chat-session/);
		}
		assert.strictEqual(state.loaded, 3);
		assert.strictEqual(state.disposed, 3);
	});

	test('explicit deletion takes precedence over a stale listing or a model acquired during deletion', async () => {
		const { source, state } = fixture();
		const [, user] = await readExcerptMessages(source, resource, token);
		const entry = await createSessionExcerpt(resource, user, 4, 8);
		assert.ok(entry);
		const omitted = async (deleted: boolean) => {
			const result = await resolveStudioAttachments([entry], files, token, undefined, source);
			assert.strictEqual(result.excerptSource, undefined);
			assert.strictEqual(result.sessionExcerpt, undefined);
			assert.strictEqual(result.warnings[0].includes('来源已删除'), deleted);
			assert.doesNotMatch(JSON.stringify(result), /需要引用|private title|vscode-chat-session/);
		};
		state.listed = false;
		await omitted(false);
		state.listed = true;
		state.afterLoad = () => { state.deleted = true; };
		await omitted(true);
		assert.deepStrictEqual(await listExcerptSessions(source), []);
		await omitted(true);
		assert.strictEqual(state.loaded, 2);
		assert.strictEqual(state.disposed, 2);
	});

	test('a prepared excerpt is revoked exactly once on deletion, never on ordinary release or sibling removal', () => {
		const { source, state } = fixture();
		const event = new Emitter<{ sessionResources: URI[]; reason: 'cleared' }>();
		const chat = { ...source.chat, onDidDisposeSession: event.event };
		let stopped = 0;
		const run = watchSessionExcerpt(chat, resource, () => stopped++);
		try {
			event.fire({ sessionResources: [resource], reason: 'cleared' });
			state.deleted = true;
			event.fire({ sessionResources: [current], reason: 'cleared' });
			assert.equal(stopped, 0);
			event.fire({ sessionResources: [current, resource], reason: 'cleared' });
			event.fire({ sessionResources: [resource], reason: 'cleared' });
			assert.equal(stopped, 1);
			// A source deleted while waiting for tool discovery cancels before first use.
			watchSessionExcerpt(chat, resource, () => stopped++).dispose();
			assert.equal(stopped, 2);
		} finally { run.dispose(); event.dispose(); }
	});

	test('changed, blocked, removed, foreign or forged references never fall back to a whole message', async () => {
		const { source, state } = fixture();
		const [, user] = await readExcerptMessages(source, resource, token);
		const entry = await createSessionExcerpt(resource, user, 4, 8);
		assert.ok(entry?.excerpt);
		const reject = async (attachment: typeof entry) => {
			const result = await resolveStudioAttachments([attachment], files, token, undefined, source);
			assert.strictEqual(result.text, '');
			assert.strictEqual(result.sessionExcerpt, undefined);
			assert.match(result.warnings[0], /未加入.*重新选择/);
		};
		await reject({ ...entry, excerpt: { ...entry.excerpt, end: 9 } });
		await reject({ ...entry, excerpt: { ...entry.excerpt, role: 'assistant' } });
		state.blocked = true;
		await reject(entry);
		state.blocked = false;
		state.user = '左标记\n变化后的消息\n右标记';
		await reject(entry);
		const loads = state.loaded;
		state.listed = false;
		await reject(entry);
		await reject({ ...entry, value: remote });
		await reject({ ...entry, value: current });
		assert.strictEqual(state.loaded, loads);
		assert.strictEqual(state.disposed, loads);
	});

	test('does not split an emoji or truncate an explicit excerpt to fit the remaining budget', async () => {
		const { source } = fixture();
		const [, user] = await readExcerptMessages(source, resource, token);
		assert.strictEqual(excerptText('😀1', 0, 1), undefined);
		assert.strictEqual(excerptText('😀1', 1, 2), undefined);
		assert.strictEqual(excerptText('123', 0, 0), undefined);
		assert.strictEqual(await createSessionExcerpt(resource, { ...user, text: '字'.repeat(8193) }, 0, 8193), undefined);
		const entry = await createSessionExcerpt(resource, user, 4, 8);
		assert.ok(entry);
		const result = await resolveStudioAttachments([
			{ kind: 'file', value: URI.file('/one'), name: 'one', id: 'one' },
			{ kind: 'file', value: URI.file('/two'), name: 'two', id: 'two' }, entry
		], { ...files, readFile: async uri => ({ value: VSBuffer.fromString('x'.repeat(24 * 1024 - (uri.path === '/two' ? 5 : 0))) }) as IFileContent }, token, undefined, source);
		assert.doesNotMatch(result.text, /需要|引用/);
		assert.strictEqual(result.sessionExcerpt, undefined);
		assert.strictEqual(result.warnings.length, 1);
		assert.match(result.warnings[0], /未加入.*上限.*缩短/);
	});

	test('the current turn retains the excerpt through tools but does not archive or reuse it', async () => {
		const { source } = fixture();
		const [, user] = await readExcerptMessages(source, resource, token);
		const entry = await createSessionExcerpt(resource, user, 4, 11);
		assert.ok(entry);
		const { sessionExcerpt } = await resolveStudioAttachments([entry], files, token, undefined, source);
		const deps = createAgentDeps();
		const saved: string[] = [];
		const requests: string[] = [];
		deps.fileService.writeFile = async (_resource, data) => {
			saved.push(data.toString());
			return {} as Awaited<ReturnType<typeof deps.fileService.writeFile>>;
		};
		deps.contextService.buildContext = async input => [...input.memory.toMessages(), { role: 'user', content: input.instruction }];
		deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
			requests.push(JSON.stringify(messages));
			if (requests.length === 1) {
				callbacks.onReasoning?.('tool continuation: 需要引用的片段');
				callbacks.onToolUse('TaskList', {}, 'tasks');
				callbacks.onDone('tool_use');
			} else {
				if (requests.length === 2) { callbacks.onReasoning?.('final reasoning: 需要引用的片段'); }
				callbacks.onToken('done');
				callbacks.onDone('end_turn');
			}
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			await agent.run('question\nordinary attachment', { sessionId: 'test', requestId: 'one', sourceUserMessage: 'question', sessionExcerpt });
			assert.strictEqual(requests.length, 2);
			assert.ok(requests.every(request => request.includes('需要引用的片段') && !/左标记|右标记|private|automatic/.test(request)));
			assert.match(requests[1], /tool continuation: 需要引用的片段/);
			assert.strictEqual(saved.length, 1);
			assert.doesNotMatch(saved[0], /需要引用的片段|tool continuation|final reasoning/);
			assert.strictEqual(agent.memory.turns[0].reasoningContent, undefined);
			assert.strictEqual(agent.memory.turns[0].userMessage, 'question\nordinary attachment');
			assert.strictEqual(agent.memory.turns[0].sourceUserMessage, 'question');
			await agent.run('next', { sessionId: 'test', history: [{ requestId: 'one', userMessage: 'question', assistantMessage: 'done', hasSessionExcerpt: true }] });
			assert.doesNotMatch(requests[2], /需要引用的片段/);
		} finally { agent.dispose(); }
	});

	test('a restarted agent skips old archive enrichment only for turns with a session excerpt', async () => {
		const deps = createAgentDeps();
		const directory = URI.joinPath(deps.workspaceContextService.getWorkspace().folders[0].uri, '.ai-studio', 'history');
		await deps.fileService.createFolder(directory);
		const legacy = URI.joinPath(directory, 'session-legacy.jsonl');
		await deps.fileService.writeFile(legacy, VSBuffer.fromString(JSON.stringify({
			sessionId: 'legacy', chatSessionId: 'test',
			turns: [
				{ requestId: 'one', sourceUserMessage: 'question', userMessage: 'question\nold augmentation', assistantMessage: 'done', reasoningContent: 'deleted excerpt' },
				{ requestId: 'two', sourceUserMessage: 'other', userMessage: 'other\nordinary file', assistantMessage: 'ok', reasoningContent: 'ordinary reasoning' },
			],
		})));
		const requests: string[] = [];
		deps.contextService.buildContext = async input => [...input.memory.toMessages(), { role: 'user', content: input.instruction }];
		deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
			requests.push(JSON.stringify(messages));
			callbacks.onToken('next answer');
			callbacks.onDone('end_turn');
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			await agent.run('next', { sessionId: 'test', requestId: 'three', history: [
				{ requestId: 'one', userMessage: 'question', assistantMessage: 'visible answer', hasSessionExcerpt: true },
				{ requestId: 'two', userMessage: 'other', assistantMessage: 'ok' },
			] });
			assert.strictEqual(requests.length, 1);
			const written = (await deps.fileService.resolve(directory)).children?.filter(file => file.name !== 'session-legacy.jsonl');
			assert.ok(written && written.length === 1);
			for (const content of [requests[0], (await deps.fileService.readFile(written[0].resource)).value.toString()]) {
				assert.doesNotMatch(content, /deleted excerpt|old augmentation/);
				assert.match(content, /visible answer/);
				assert.match(content, /ordinary file/);
				assert.match(content, /ordinary reasoning/);
			}
		} finally { agent.dispose(); }
	});

	test('releases a session acquired after cancellation', async () => {
		const { source, state } = fixture();
		const cancellation = new CancellationTokenSource();
		state.afterLoad = () => cancellation.cancel();
		try {
			await assert.rejects(readExcerptMessages(source, resource, cancellation.token), /Canceled/);
			assert.strictEqual(state.disposed, 1);
		} finally { cancellation.dispose(); }
	});
});

suite('Local selection snapshots for session batches', () => {
	type Reference = IChatRequestSessionReferenceVariableEntry;
	const other = URI.parse('vscode-chat-session://local/b3RoZXI');
	const last = URI.parse('vscode-chat-session://local/bGFzdA');
	const visible = { shouldBeBlocked: { get: () => false }, timestamp: 1 };
	const question = (text: string, variables: Reference[] = [], id = 'question', answer = '') => ({
		...visible, id, message: { text }, variableData: { variables },
		response: { ...visible, isComplete: true, response: { value: [
			{ kind: 'thinking', content: { value: 'hidden thought' } },
			{ kind: 'toolInvocation', content: { value: 'private command' } },
			{ kind: 'markdownContent', content: { value: answer } },
		] } },
	});
	async function fragment(uri: URI, text: string, piece: string, role: 'user' | 'assistant' = 'user') {
		const start = text.indexOf(piece);
		const entry = await createSessionExcerpt(uri, { requestId: 'question', role, text, timestamp: 1, turn: 1 }, start, start + piece.length, true);
		assert.ok(entry);
		return entry;
	}
	function sessions() {
		const requests = new Map<URI, ReturnType<typeof question>[]>();
		const deleted = new Set<URI>();
		const opened: URI[] = [];
		const released: URI[] = [];
		const state = { beforeLoad: async (_resource: URI) => { } };
		const source: IStudioSessionSource = {
			current,
			plainText: value => value.value,
			chat: {
				isLocalSessionDeleted: (uri: URI) => deleted.has(uri),
				getLocalSessionHistory: async () => [...requests.keys(), current, remote].map(sessionResource => ({ sessionResource, lastMessageDate: 1 })),
				acquireOrLoadSession: async (sessionResource: URI) => {
					opened.push(sessionResource);
					await state.beforeLoad(sessionResource);
					return { object: { sessionResource, getRequests: () => requests.get(sessionResource) }, dispose: () => released.push(sessionResource) };
				},
			} as unknown as IStudioSessionSource['chat'],
		};
		const resolve = async (entries: Reference[]) => {
			const snapshot = await resolveSessionSelections(source, entries, token);
			const plan = prepareSessionBatches(snapshot.roots, snapshot.snapshots, {
				fits: () => true, isDeleted: id => deleted.has(snapshot.resources.get(id)!),
			});
			return { snapshot, plan, text: plan.batches.map(batch => batch.text).join('') };
		};
		return { source, requests, opened, released, deleted, state, resolve };
	}

	function peerFixtures() {
		const client = sessions();
		const owner = sessions();
		const b = 'b'.repeat(32);
		const seen: string[] = [];
		const allowed = new Set<string>();
		const identity = (uri: URI, id: string) => uri.toString() + '#' + id;
		const provider: StudioPeerSessions = {
			onDidInvalidate: Event.None, workspaces: async () => [], list: async () => [],
			allow: (uri, id) => allowed.add(identity(uri, id)),
			includes: (uri, id) => allowed.has(identity(uri, id)),
			isDeleted: () => false, isUnavailable: () => false,
			sourceDigest: () => undefined, hasDeletedSource: () => false,
			read: async (uri, cancellation) => {
				seen.push(uri.toString());
				const selected = [...owner.requests.keys()].find(local => local.path === uri.path);
				if (!selected || b !== uri.authority) { return undefined; }
				const result = await exportPeerMessages(owner.source, selected, cancellation);
				return result && decodePeerMessages(b, JSON.parse(JSON.stringify(result)));
			},
		};
		Object.assign(client.source.chat, { studioPeers: provider });
		return { owner, client, seen, provider, b, scope: (uri: URI) => peerSession(b, uri.path.slice(1))! };
	}

	test('a forged workspace, same local ID or widened selection cannot read a peer session', async () => {
		const { owner, client, seen, provider, scope } = peerFixtures();
		owner.requests.set(resource, [question('peer question', [], 'question', 'left MIDDLE right')]);
		client.requests.set(resource, [question('same identifier in the current workspace')]);
		const uri = scope(resource);
		const part = await fragment(uri, 'left MIDDLE right', 'MIDDLE', 'assistant');
		const all = await createWholeSessionReference(uri);
		const other = uri.with({ authority: 'c'.repeat(32) });
		assert.ok(isPeerSession(uri));
		assert.equal(sessionWorkspaceName({ ...part, studioWorkspaceName: '../private' }), '其他工作区');
		assert.equal(isPeerSession(uri.with({ query: 'x' })), false);
		assert.equal(isPeerSession(uri.with({ path: '/oops/extra' })), false);
		assert.equal(isPeerSession(uri.with({ scheme: 'file' })), false);
		assert.equal(peerSession('other', 'a'), undefined);
		assert.equal(peerSession(uri.authority, 'b'.repeat(257)), undefined);
		assert.equal(await reuseSessionReference(client.source, part, token), undefined);
		assert.equal(await resolveSessionExcerpt(client.source, part, token, 100), undefined);
		provider.allow(uri, part.id);
		const denied = await resolveSessionSelections(client.source, [all, { ...part, value: other }], token);
		assert.deepEqual(denied.roots, []);
		assert.deepEqual(seen, []);
		const { text } = await client.resolve([part]);
		assert.match(text, /MIDDLE/);
		assert.doesNotMatch(text, /left|right|peer question|current workspace/);
		const widened = { ...part, excerpt: { ...part.excerpt!, start: 0 } };
		const frozen = await resolveSessionSelections(client.source, [widened], token);
		assert.deepEqual(frozen.snapshots, []);
		assert.deepEqual(client.opened, []);
		assert.deepEqual(owner.opened, owner.released);
	});

	test('a nested local peer pointer stays in its workspace, keeps its old range digest and cannot expand a cycle', async () => {
		const { owner, client, provider, seen, scope } = peerFixtures();
		const part = await fragment(other, 'outside INSIDE outside', 'INSIDE', 'assistant');
		owner.requests.set(resource, [question('only this', [part, await createWholeSessionReference(last)], 'question', 'PARENT-ANSWER')]);
		owner.requests.set(other, [question('ignored question', [], 'question', 'outside INSIDE outside')]);
		owner.requests.set(last, [question('nested', [await createWholeSessionReference(resource)])]);
		client.requests.set(other, [question('wrong project')]);
		const selection = await fragment(scope(resource), 'only this', 'only this');
		provider.allow(selection.value, selection.id);
		const { text, snapshot } = await client.resolve([selection]);
		assert.match(text, /only this/);
		assert.match(text, /INSIDE/);
		assert.match(text, /nested/);
		assert.doesNotMatch(text, /outside|wrong project|PARENT-ANSWER|ignored question|hidden thought|private command/);
		assert.deepEqual([...snapshot.resources.values()].map(uri => uri.toString()), seen);
		assert.deepEqual(seen, [resource, other, last].map(uri => scope(uri).toString()));
		assert.deepEqual(client.opened, []);
		assert.deepEqual(owner.opened, owner.released);
	});

	test('a peer response contains no hidden parts, cannot carry a command, and malformed edges invalidate it', async () => {
		const { owner, b } = peerFixtures();
		owner.requests.set(resource, [question('shown', [await createWholeSessionReference(other)], 'question', 'answer')]);
		const exported = await exportPeerMessages(owner.source, resource, token);
		assert.ok(exported);
		assert.doesNotMatch(JSON.stringify(exported), /private command|hidden thought/);
		const [{ visible, children }] = exported;
		const copy = decodePeerMessages(b, [{ visible: { ...visible, private: 'no' }, children, command: 'no' }]);
		assert.doesNotMatch(JSON.stringify(copy), /private|command/);
		const edge = children[0];
		for (const bad of [
			{ visible, children: [{ ...edge, entry: { ...edge.entry, value: 'file:///bad' } }] },
			{ visible, children: [{ ...edge, end: 200 }] },
			{ visible: { ...visible, role: 'assistant' }, children },
			{ visible: { ...visible, text: 'invalid\r\nline' }, children },
			{ visible: { ...visible, role: 'system' }, children: [] },
		]) { assert.throws(() => decodePeerMessages(b, [bad])); }
	});

	test('an inline marker must be fully selected in LF coordinates; unanchored attachments require the entire question', async () => {
		const { requests, opened, released, resolve } = sessions();
		const body = 'BEFORE\r\nMIDDLE\r\nAFTER';
		const normalized = body.replaceAll('\r\n', '\n');
		const otherText = 'hidden-left NESTED hidden-right';
		const nested = await fragment(other, otherText, 'NESTED');
		const middle = await fragment(resource, normalized, 'MIDDLE');
		const answer = await fragment(resource, 'visible answer', 'visible answer', 'assistant');
		const start = body.indexOf('MIDDLE');
		requests.set(resource, [question(body, [
			{ ...nested, range: { start, endExclusive: start + 6 } },
			await createWholeSessionReference(last),
		], 'question', 'visible answer')]);
		requests.set(other, [question(otherText, [{ ...middle, range: { start: 12, endExclusive: 18 } }])]);
		requests.set(last, [question('UNANCHORED')]);
		const { text, snapshot } = await resolve([middle, middle]);
		assert.match(text, /MIDDLE[\s\S]*NESTED/);
		assert.doesNotMatch(text, /BEFORE|AFTER|hidden|private|UNANCHORED|visible answer/);
		assert.doesNotMatch(JSON.stringify(snapshot), /MIDDLE|NESTED|hidden|private/);
		assert.deepEqual(opened, [resource, other]);
		assert.deepEqual(released, opened);
		assert.deepEqual(snapshot.rootIndices, [0, 1]);
		const partial = await resolve([await fragment(resource, normalized, 'MID')]);
		assert.doesNotMatch(partial.text, /NESTED|UNANCHORED/);
		const assistant = await resolve([answer]);
		assert.match(assistant.text, /visible answer/);
		assert.doesNotMatch(assistant.text, /NESTED|UNANCHORED|BEFORE/);
		assert.deepEqual(opened, [resource, other, resource, resource]);
		const wholeQuestion = await resolve([await fragment(resource, normalized, normalized)]);
		assert.match(wholeQuestion.text, /MIDDLE[\s\S]*NESTED[\s\S]*UNANCHORED/);
		assert.doesNotMatch(wholeQuestion.text, /visible answer/);
		assert.deepEqual(released, opened);
	});

	test('a whole-session back reference cannot widen a selected question or open sources on other turns', async () => {
		const { requests, opened, released, resolve } = sessions();
		const back = await createWholeSessionReference(resource);
		const nested = await createWholeSessionReference(other);
		const outside = await createWholeSessionReference(last);
		const middle = await fragment(resource, 'middle', 'middle');
		const separate = await fragment(resource, 'before KEEP after', 'KEEP', 'assistant');
		requests.set(resource, [
			question('unselected head', [outside], 'head'),
			question('middle', [nested], 'question', 'before KEEP after'),
			question('unselected tail', [], 'tail'),
		]);
		requests.set(other, [question('nested', [back])]);
		requests.set(last, [question('secret')]);
		const { text, plan, snapshot } = await resolve([middle, separate]);
		assert.match(text, /middle[\s\S]*KEEP[\s\S]*nested/);
		assert.doesNotMatch(text, /unselected|before|after|secret/);
		assert.deepEqual(opened, [resource, other]);
		assert.deepEqual(released, opened);
		assert.deepEqual(snapshot.snapshots.map(s => s.messages.length), [2, 1]);
		assert.deepEqual(plan.ranges.map(range => range.end - range.start), [6, 4, 6]);
	});

	test('an independent path through a shared child may authorize a whole source until that path is deleted', async () => {
		const { requests, resolve, opened } = sessions();
		const shared = await createWholeSessionReference(other);
		const root = await fragment(resource, 'middle', 'middle');
		const independent = await createWholeSessionReference(last);
		requests.set(resource, [question('middle', [shared]), question('outside', [], 'tail')]);
		requests.set(other, [question('shared', [await createWholeSessionReference(resource)])]);
		requests.set(last, [question('independent', [shared])]);
		// The first path via the excerpt blocks the return edge. A second,
		// non-cyclic path to the same attachment still needs that edge.
		const { snapshot, text } = await resolve([root, independent]);
		assert.match(text, /middle[\s\S]*outside[\s\S]*independent[\s\S]*shared/);
		assert.deepEqual(opened, [resource, last, other]);
		const remaining = prepareSessionBatches(snapshot.roots, snapshot.snapshots, {
			fits: () => true, isDeleted: id => snapshot.resources.get(id) === last,
		});
		assert.match(remaining.batches[0].text, /middle[\s\S]*shared/);
		assert.doesNotMatch(remaining.batches[0].text, /outside|independent/);
		assert.equal(remaining.deleted.length, 1);
	});

	test('a whole-session pointer includes newly appended messages on the next use and skips hidden, failed and unapproved branches', async () => {
		const { requests, opened, resolve } = sessions();
		const root = await createWholeSessionReference(resource);
		const sibling = await createWholeSessionReference(other);
		const omitted = await createWholeSessionReference(last);
		const turns = [question('prompt', [sibling, { ...omitted, omittedState: OmittedState.Full }], 'question', 'reply')];
		turns.push(Object.assign(question('automatic', [omitted], 'system'), { isSystemInitiated: true }));
		turns.push(question('second', [], 'other', '<think>private</think>'));
		const failed = question('third', [], 'failed', 'failed body');
		Object.assign(failed.response, { result: { errorDetails: { message: 'hidden' } } });
		turns.push(failed);
		requests.set(resource, turns);
		requests.set(other, [question('child', [root])]);
		requests.set(last, [question('excluded')]);
		const first = await resolve([root]);
		assert.deepEqual(opened, [resource, other]);
		assert.match(first.text, /prompt[\s\S]*reply[\s\S]*child/);
		assert.doesNotMatch(first.text, /automatic|private|hidden|excluded|failed body/);
		turns.push(question('appended parent', [], 'new'));
		requests.get(other)!.push(question('appended child', [], 'new'));
		assert.doesNotMatch(first.text, /appended/);
		assert.match((await resolve([root])).text, /appended parent[\s\S]*appended child/);
	});

	test('never upgrades bare, ambiguous, omitted, malformed or foreign entries to a whole read', async () => {
		const { requests, opened, resolve } = sessions();
		requests.set(resource, [question('never')]);
		const valid = await createWholeSessionReference(resource);
		const selected = await fragment(resource, 'never', 'never');
		const { snapshot, text } = await resolve([
			{ ...valid, whole: undefined }, { ...valid, id: 'legacy' }, { ...valid, value: remote },
			{ ...valid, value: other }, { ...valid, excerpt: selected.excerpt }, { ...valid, omittedState: OmittedState.Partial },
			{ ...selected, id: 'fake' }, await createWholeSessionReference(current),
		]);
		assert.deepEqual(opened, []);
		assert.deepEqual(snapshot.roots, []);
		assert.equal(text, '');
		await assert.rejects(createWholeSessionReference(remote), { kind: 'invalidSelection' });
	});

	test('mutating the original attachment while opening history cannot broaden a selected range', async () => {
		const { requests, state, resolve, opened } = sessions();
		const body = 'PRE SELECT POST';
		const selected = await fragment(resource, body, 'SELECT');
		const appended = await createWholeSessionReference(other);
		requests.set(resource, [question(body, [appended])]);
		requests.set(other, [question('never')]);
		const whole = await createWholeSessionReference(resource);
		state.beforeLoad = async () => {
			Object.assign(selected.excerpt!, { start: 0, end: body.length });
			Object.assign(selected, whole, { excerpt: undefined });
		};
		const { text } = await resolve([selected]);
		assert.match(text, /SELECT/);
		assert.doesNotMatch(text, /PRE|POST|never/);
		assert.deepEqual(opened, [resource]);
	});

	test('stale and unavailable references remain missing, independently selected ranges survive source removal', async () => {
		const { requests, opened, deleted, resolve } = sessions();
		const stale = await fragment(resource, 'stale-middle-tail', 'stale');
		const body = 'dirty-middle-tail';
		requests.set(resource, [question(body)]);
		requests.set(other, [question('deleted secret')]);
		deleted.add(other);
		const { plan, snapshot, text } = await resolve([
			{ ...stale, id: 'forged' }, stale, await fragment(resource, body, 'middle'), await createWholeSessionReference(other),
			await fragment(resource, body, 'tail'), await createWholeSessionReference(last),
		]);
		assert.deepEqual(snapshot.rootIndices, [1, 2, 3, 4, 5]);
		assert.deepEqual(opened, [resource]);
		assert.equal(plan.ranges.length, 2);
		assert.match(text, /middle[\s\S]*tail/);
		assert.doesNotMatch(text, /stale|dirty|deleted secret/);
		assert.deepEqual(plan.missing.map(id => snapshot.resources.get(id)), [resource, last]);
		assert.deepEqual(plan.deleted.map(id => snapshot.resources.get(id)), [other]);
	});

	test('deletion during loading revokes the acquired source before following nested references', async () => {
		const { requests, opened, released, deleted, state, resolve } = sessions();
		requests.set(resource, [question('secret', [await createWholeSessionReference(last)])]);
		requests.set(other, [question('still live')]);
		requests.set(last, [question('never')]);
		state.beforeLoad = async uri => { if (uri === resource) { deleted.add(uri); } };
		const { plan, text } = await resolve([await createWholeSessionReference(resource), await createWholeSessionReference(other)]);
		assert.deepEqual(opened, [resource, other]);
		assert.deepEqual(released, opened);
		assert.equal(plan.deleted.length, 1);
		assert.match(text, /still live/);
		assert.doesNotMatch(text, /secret|never/);
	});

	test('a shared descendant remains authorized through its other parent when the first path disappears mid-load', async () => {
		const { requests, opened, released, deleted, state, resolve } = sessions();
		const sibling = URI.parse('vscode-chat-session://local/c2libGluZw');
		const leaf = URI.parse('vscode-chat-session://local/bGVhZg');
		const child = await createWholeSessionReference(last);
		requests.set(resource, [question('withdrawn', [child])]);
		requests.set(other, [question('retained', [child, await createWholeSessionReference(sibling)])]);
		requests.set(last, [question('shared', [await createWholeSessionReference(leaf)])]);
		requests.set(sibling, [question('sibling')]);
		requests.set(leaf, [question('descendant')]);
		state.beforeLoad = async uri => {
			if (uri === sibling) {
				deleted.add(resource);
				requests.set(last, [question('changed after loading')]);
			}
		};
		const { plan, text } = await resolve([await createWholeSessionReference(resource), await createWholeSessionReference(other)]);
		assert.deepEqual(opened, [resource, other, last, sibling, leaf]);
		assert.deepEqual(released, opened);
		assert.equal(plan.deleted.length, 1);
		assert.match(text, /retained[\s\S]*shared[\s\S]*descendant/);
		assert.doesNotMatch(text, /withdrawn|changed after loading/);
	});

	test('cancellation returns before the underlying load and releases its eventual reference exactly once', async () => {
		const { source, requests, opened, released, state } = sessions();
		requests.set(resource, [question('secret')]);
		const wait = new DeferredPromise<void>();
		const started = new DeferredPromise<void>();
		state.beforeLoad = async () => { await started.complete(); await wait.p; };
		const cancellation = new CancellationTokenSource();
		try {
			const run = resolveSessionSelections(source, [await createWholeSessionReference(resource)], cancellation.token);
			await started.p;
			cancellation.cancel();
			await assert.rejects(run, /Canceled/);
			assert.equal(released.length, 0);
			await wait.complete();
			await new Promise(resolve => setTimeout(resolve, 0));
			assert.deepEqual(opened, [resource]);
			assert.deepEqual(released, opened);
		} finally { cancellation.dispose(); }
	});

	test('long assistant prose survives the renderer limit and unsafe cross-boundary markup fails explicitly', async () => {
		const { requests, resolve, source } = sessions();
		const answer = 'a'.repeat(99999) + '😀  \nTAIL';
		const draft = await fragment(resource, answer, answer, 'assistant');
		const whole = await createWholeSessionReference(resource);
		const lengths: number[] = [];
		Object.assign(source, { plainText: ({ value }: { value: string }) => {
			assert.ok(value.isWellFormed());
			lengths.push(value.length);
			return value.slice(0, 100000).trim();
		} });
		requests.set(resource, [question('user', [], 'question', answer)]);
		assert.ok((await resolve([draft])).text.endsWith(answer));
		assert.deepEqual(lengths, [99999, answer.length - 99999]);
		const markup = 'a'.repeat(99997) + '[x](https://private.invalid)';
		requests.set(resource, [question('user', [], 'question', markup)]);
		await assert.rejects(resolve([whole]), { kind: 'size' });
		const user = await resolve([await fragment(resource, 'user', 'user')]);
		assert.doesNotMatch(user.text, /private/);
	});
});
