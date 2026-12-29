/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { startUserMemoryReview } from '../../../src/vs/platform/ai/browser/userMemoryReview.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { ConversationMemory } from '../../../src/vs/platform/ai/common/conversationMemory.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { appendProjectMemory } from '../../../src/vs/platform/ai/common/projectMemoryContext.js';
import { reviewInputCoverage, reviewUserMemory, userMemoryBinding } from '../../../src/vs/platform/ai/common/startReview.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { userMemoryBlock } from '../../../src/vs/platform/ai/common/userMemoryInput.js';
import type { IUserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import type { IConfigurationChangeEvent } from '../../../src/vs/platform/configuration/common/configuration.js';
import { createAgentDeps, MockConfigurationService, MockFileService, MockWorkspaceContextService } from './helpers/testMocks.js';

const entries = [
	{ name: 'PRIVATE_NAME', type: 'feedback' as const, description: '简明 🦋', content: 'BODY_NOT_SUBMITTED' },
	{ name: 'PRIVATE_TWO', type: 'reference' as const, description: '保留原文', content: 'NEVER_INCLUDED' },
];
const profile = 'test-profile-private';
const instruction = 'PRIVATE_USER 甲';
const options = { model: 'fixture', maxTokens: 100, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 64000 };

async function prepare(mode: 'standard' | 'moved' | 'untrusted' | 'denied' | 'revoked' | 'legacy' = 'standard') {
	const recorder = new InputRecorder('session', 'turn');
	recorder.data.baseline = { ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'b'.repeat(40), index: 'c'.repeat(64),
		fingerprint: 'd'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0 };
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.expectGitInputs(instruction, [], undefined, { text: instruction, version: 'f'.repeat(64), profile: mode === 'legacy' ? undefined : profile });
	const deps = createAgentDeps();
	let permitted = mode !== 'denied';
	let reads = 0, added = 0;
	const store = upcastPartial<IUserMemoryStore>({ list: async () => {
		reads++;
		if (mode === 'revoked') { permitted = false; }
		return entries;
	} });
	const service = new AIContextService(upcastPartial({}), deps.fileService, deps.logService, deps.workspaceContextService, store);
	const messages = await service.buildContext({
		memory: new ConversationMemory(), topK: 1, excludeActiveEditor: true, project: { trusted: mode !== 'untrusted' },
		inputRecorder: recorder, instruction, canIncludeUserMemory: () => permitted, onUserMemoryIncluded: () => added++,
	});
	service.dispose();
	const block = userMemoryBlock(entries);
	const system = messages[0];
	if (mode === 'moved') { system.content = String(system.content).replace(block, '') + 'different offset' + block; }
	// Subsequent source additions are allowed without certifying their contents.
	system.content += '\n## Relevant Code\n\nfixture';
	assert.ok(appendProjectMemory({
		projectId: '1'.repeat(64), storeId: '2'.repeat(64), revision: '3'.repeat(64),
		entries: [{ id: '59092dae-06c9-4c08-9e30-123456789012', updatedAt: 123, text: 'PRIVATE_CONVENTION' }],
	}, URI.file('/private-project'), messages, [], options, recorder));
	await recorder.prepareGitContext(system);
	const observe = () => recorder.observe('chat', { messages, tools: [], options });
	const reload = () => {
		const saved = JSON.stringify(recorder.data);
		assert.doesNotMatch(saved, /PRIVATE|BODY_NOT_SUBMITTED|test-profile|简明|保留原文|User Memory|NEVER_INCLUDED|private-project/);
		const restored = readInputRecord(JSON.parse(saved), 'session', 'turn');
		assert.ok(restored);
		return restored;
	};
	const send = () => {
		const trace = new ModelRequestTrace('openai', observe());
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		return reload();
	};
	return { added, reads, recorder, send, observe, reload, messages, log: deps.logService, block };
}

suite('User memory summaries in the original request', () => {
	test('both serializers submit the original listing without file bodies, together with a separate project memory block', async () => {
		const saved = globalThis.fetch;
		try {
			for (const openAI of [true, false]) {
				const { reads, added, log, messages, observe, reload, block } = await prepare();
				assert.equal(reads, 1);
				assert.equal(added, 1);
				assert.ok(block.includes('- **PRIVATE_NAME** (feedback): 简明 🦋\n- **PRIVATE_TWO** (reference): 保留原文\n'));
				const endpoint = 'https://fixture.invalid/v1';
				const provider = openAI ? new CustomProvider(endpoint, 'fixture', 'fixture', log) : new AnthropicProvider('fixture', 'fixture', endpoint, log);
				let sent = 0;
				globalThis.fetch = async (_, init) => {
					const raw = String(init?.body);
					assert.doesNotMatch(raw, /BODY_NOT_SUBMITTED|NEVER_INCLUDED|test-profile|userMemory|private-project/);
					const wire = JSON.parse(raw);
					assert.ok((openAI ? wire.messages[0].content : wire.system[0].text).includes(block));
					if (++sent === 1 && openAI) { return new Response('unknown stream_options', { status: 422 }); }
					return new Response(openAI
						? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
				};
				try { await collectAgentTurn(provider, messages, [], { ...options, onRequestTrace: observe() }, new AbortController().signal); }
				finally { provider.dispose(); }
				const restored = reload();
				const binding = userMemoryBinding(restored);
				assert.ok(binding);
				assert.equal(binding.attempt, openAI ? 2 : 1);
				assert.equal(binding.attempt, restored.projectMemory?.attempt);
				assert.equal(binding.count, 2);
				assert.equal(binding.bytes, Buffer.byteLength(block));
				assert.equal(reviewInputCoverage(restored, restored.baseline, []).automatic.partial, 0);
			}
		} finally { globalThis.fetch = saved; }
	});

	test('denied or untrusted contexts never read the directory and permission loss during listing drops all summaries', async () => {
		for (const mode of ['untrusted', 'denied', 'revoked'] as const) {
			const { reads, added, messages, send } = await prepare(mode);
			assert.equal(reads, mode === 'revoked' ? 1 : 0);
			assert.equal(added, 0);
			assert.doesNotMatch(String(messages[0].content), /User Memory|PRIVATE_NAME/);
			assert.equal(send().sources.some(item => item.kind === 'memory'), false);
		}
	});

	test('only ordered visible summary text participates in the comparison', async () => {
		const binding = userMemoryBinding((await prepare()).send())!;
		const compare = (values: typeof entries) => reviewUserMemory(binding, profile, () => true, async () => true, async () => values);
		assert.equal(await compare(entries.map(value => ({ ...value, content: 'different body' }))), 'same');
		assert.equal(await compare([...entries].reverse()), 'different');
		assert.equal(await compare([{ ...entries[0], description: '简短 🦋' }, entries[1]]), 'different');
		assert.equal(await compare(entries.slice(0, 1)), 'different');
		assert.equal(await compare([]), 'unavailable');
	});

	test('checks the profile, repository, question and active permissions before any personal read and again after awaits', async () => {
		const binding = userMemoryBinding((await prepare()).send())!;
		let reads = 0;
		const read = async () => { reads++; return entries; };
		for (const [proof, account] of [[binding, 'other-profile'], [{ ...binding, question: '0'.repeat(64) }, profile],
			[{ ...binding, repository: '0'.repeat(64) }, profile]] as const) {
			assert.equal(await reviewUserMemory(proof, account, () => true, async () => true, read), 'unavailable');
		}
		assert.equal(await reviewUserMemory(binding, profile, () => true, async () => false, read), 'unavailable');
		assert.equal(await reviewUserMemory(binding, profile, () => false, async () => true, read), 'unavailable');
		assert.equal(reads, 0);
		assert.equal(await reviewUserMemory(binding, profile, () => reads === 0, async () => true, read), 'unavailable');
		assert.equal(await reviewUserMemory(binding, profile, () => true, async () => reads === 1, read), 'unavailable');
		assert.equal(reads, 2);
	});

	test('opening a review and checking a different profile, restricted project or revoked policy never touch the personal store', async () => {
		const binding = userMemoryBinding((await prepare()).send())!;
		const folder = new MockWorkspaceContextService().getWorkspace().folders[0];
		for (const mode of ['cancel', 'profile', 'trust', 'deny', 'confirm', 'read_file', 'project', 'project_read', 'invalid']) {
			const files = new MockFileService();
			const configuration = new MockConfigurationService();
			if (mode === 'project' || mode === 'project_read' || mode === 'invalid') {
				const value = mode === 'invalid' ? '{}' : JSON.stringify({ version: 1, disabledTools: [mode === 'project_read' ? 'read_file' : 'LocalMemoryRecall'] });
				await files.writeFile(folder.toResource(projectConfigPath), VSBuffer.fromString(value));
			}
			if (mode === 'read_file') { configuration.setValue(toolPermissionsSetting, { read_file: 'deny' }); }
			if (mode === 'deny' || mode === 'confirm') { configuration.setValue(toolPermissionsSetting, { LocalMemoryRecall: mode }); }
			let opened = 0;
			const review = startUserMemoryReview({
				binding, folder, files, configuration, profile: mode === 'profile' ? 'changed' : profile,
				current: () => mode !== 'trust', invalidate: () => assert.fail(), store: () => { opened++; throw new Error(); },
			});
			try {
				assert.equal(opened, 0);
				assert.equal(await review.compare(mode === 'cancel' ? CancellationToken.Cancelled : CancellationToken.None), 'unavailable', mode);
				assert.equal(opened, 0, mode);
			} finally {
				review.dispose();
				configuration.onDidChangeConfigurationEmitter.dispose();
				files.dispose();
			}
		}
	});

	test('one local watch spans explicit rechecks and closes on policy, profile, file or project changes', async () => {
		const binding = userMemoryBinding((await prepare()).send())!;
		const folder = new MockWorkspaceContextService().getWorkspace().folders[0];
		for (const mode of ['policy', 'profile', 'file', 'disable', 'cancel', 'close']) {
			const files = new MockFileService();
			const configuration = new MockConfigurationService();
			const token = new CancellationTokenSource();
			let active = true;
			let reads = 0, watches = 0, stale = 0;
			let readPermitted: boolean | undefined;
			let updated: (() => void) | undefined;
			const review = startUserMemoryReview({
				binding, folder, files, configuration, profile, current: () => active, invalidate: () => stale++,
				store: () => ({
					watchSummaries: event => {
						updated = event;
						watches++;
						return { dispose: () => { updated = undefined; } };
					},
					readSummaries: async (_, allowed) => {
						reads++;
						if (reads === 2) {
							switch (mode) {
								case 'policy':
									configuration.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === toolPermissionsSetting }));
									break;
								case 'profile': active = false; break;
								case 'file': updated!(); break;
								case 'cancel': token.cancel(); break;
								case 'disable': await files.writeFile(folder.toResource(projectConfigPath), VSBuffer.fromString('{"version":1,"disabledTools":["LocalMemoryRecall"]}')); break;
								case 'close': review.dispose(); break;
							}
							readPermitted = allowed();
						}
						return entries;
					},
				}),
			});
			try {
				assert.equal(watches, 0);
				assert.equal(await review.compare(token.token), 'same', mode);
				assert.equal(await review.compare(token.token), 'unavailable', mode);
				assert.equal(reads, 2);
				assert.equal(readPermitted, mode === 'disable', mode);
				assert.equal(watches, 1);
				assert.equal(stale, ['policy', 'file'].includes(mode) ? 1 : 0);
				review.dispose();
				assert.equal(updated, undefined);
				assert.equal(configuration.onDidChangeConfigurationEmitter.hasListeners(), false);
				assert.equal(await review.compare(CancellationToken.None), 'unavailable');
				assert.equal(reads, 2);
			} finally {
				review.dispose();
				configuration.onDidChangeConfigurationEmitter.dispose();
				token.dispose();
				files.dispose();
			}
		}
	});

	test('a displaced block, missing profile, edited wire or failed response cannot confer an exact match', async () => {
		for (const mode of ['legacy', 'moved'] as const) {
			const record = (await prepare(mode)).send();
			assert.equal(record.userMemory, undefined);
			assert.equal(reviewInputCoverage(record, record.baseline, []).automatic.partial, 1);
		}
		for (const mode of ['rewrite', 'failure', 'cancel', 'retry']) {
			const { recorder, messages, observe, reload } = await prepare();
			const trace = new ModelRequestTrace('openai', observe());
			const wire = JSON.stringify({ messages });
			if (mode === 'retry') {
				trace.submitted(wire);
				assert.ok(recorder.data.userMemory);
				trace.response(422);
				trace.retry();
			}
			trace.submitted(mode === 'rewrite' || mode === 'retry' ? wire.replace('简明', '简短') : wire);
			trace.response(mode === 'failure' ? 401 : 200);
			if (mode === 'cancel') { recorder.cancel(); }
			assert.equal(userMemoryBinding(reload()), undefined, mode);
		}
	});

	test('metadata cannot move the proof onto a second source, another attempt, a body, or a larger byte budget', async () => {
		const record = (await prepare()).send();
		const proof = record.userMemory!;
		assert.ok(proof);
		const reload = (data: unknown) => readInputRecord(data, 'session', 'turn');
		for (const patch of [{ v: 2 }, { attempt: 7 }, { source: 0 }, { scope: 'corrupt' }, { version: undefined }, { body: 'unexpected' }]) {
			assert.equal(reload({ ...record, userMemory: { ...proof, ...patch } }), undefined);
		}
		for (const patch of [{ treatment: 'included' }, { count: 129 }, { bytes: record.attempts[0].textBytes }, { content: 'unexpected' }]) {
			const data = structuredClone(record);
			Object.assign(data.sources[proof.source], patch);
			assert.equal(reload(data), undefined);
		}
		const more = structuredClone(record);
		more.sources.push({ ...more.sources[proof.source] });
		more.attempts[0].scope!.sources.push('summary');
		assert.equal(reload(more), undefined);
		const old = { ...record, userMemory: undefined };
		assert.ok(reload(old));
		assert.equal(userMemoryBinding(old), undefined);
	});
});
