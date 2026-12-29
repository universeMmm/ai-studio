/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { hasKey } from '../../../src/vs/base/common/types.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IAIKeychainService } from '../../../src/vs/platform/ai/browser/credentialService.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import { openRuleFile, runRuleChange, type RuleReview } from '../../../src/vs/platform/ai/browser/ruleChange.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ruleIntent } from '../../../src/vs/platform/ai/common/ruleRequest.js';
import { nativeFilePlatform, type NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { operateGlobalRule, operateWorkspaceFile } from '../../../src/vs/platform/ai/node/workspaceFile.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { WorkspaceFolder, type IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { createTeamLoopback, loopbackUserPrompts } from './helpers/teamLoopback.js';
import { createTestAgent, MockFileService } from './helpers/testMocks.js';

suite('Native conversational rules in an isolated temporary root', () => {
	const executable = resolve('.build', 'ai-file', 'ai-file-' + process.platform + '-' + process.arch);
	const original = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
	const files = { realpath: async (uri: URI) => URI.file(await realpath(uri.fsPath)) };
	const check = () => {};
	let home: URI, project: URI, signal: AbortSignal, dirty: boolean;
	const open = (global = false) => openRuleFile(files, { useNative: true, isDirty: () => dirty }, global ? { home } : { home, project }, signal, check);
	setup(async function () {
		if (!nativeFilePlatform) { this.skip(); }
		home = URI.file(await realpath(await mkdtemp(join(tmpdir(), 'studio-rules-'))));
		project = URI.joinPath(home, '项目');
		await mkdir(project.fsPath);
		signal = new AbortController().signal;
		dirty = false;
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
			async invoke(channel: string, request: NativeFileRequest) {
				if (channel === 'vscode:ai-studio:globalRule') { return operateGlobalRule(home, request, executable, signal); }
				assert.equal(channel, 'vscode:ai-studio:workspaceFile');
				return operateWorkspaceFile([project], request, executable, signal);
			}
		} } });
	});
	teardown(async () => {
		if (original) { Object.defineProperty(globalThis, 'vscode', original); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		if (home) { await rm(home.fsPath, { recursive: true, force: true }); }
	});

	test('does not create even the global directory before approval, then adds, edits and removes one line', async () => {
		const path = join(home.fsPath, '.ai-studio', 'AGENT.md');
		const change = async (action: 'add' | 'edit' | 'remove', input: Record<string, unknown>, confirm: (review: RuleReview) => boolean) => runRuleChange({
			request: { action, scope: 'global', body: '中文' }, current: () => true, open: () => open(true), confirm: async review => confirm(review)
		}, signal, () => true, async (_, tool) => [{ id: '1', name: tool.name, input }]);
		assert.match(await change('add', { after: '中文' }, () => false), /已取消/);
		assert.deepEqual(await readdir(home.fsPath), ['项目']);
		assert.match(await change('add', { after: '中文' }, review => {
			assert.equal(review.location, path);
			assert.equal(review.after, '中文');
			return true;
		}), /已增加/);
		assert.equal(await readFile(path, 'utf8'), '- 中文\n');
		await change('edit', { before: '中文', after: '英文' }, review => review.before === '中文' && review.after === '英文');
		assert.equal(await readFile(path, 'utf8'), '- 英文\n');
		await change('remove', { before: '英文' }, review => review.before === '英文' && review.after === undefined);
		assert.equal(await readFile(path, 'utf8'), '');
		assert.deepEqual(await readdir(project.fsPath), []);
	});

	test('canonical project file carries forward both legacy files only once without changing them', async () => {
		const file = (name: string) => join(project.fsPath, name);
		await writeFile(file('CLAUDE.md'), 'legacy1');
		await writeFile(file('AGENTS.md'), 'legacy2');
		const snapshot = await open();
		assert.deepEqual(snapshot.legacy, ['CLAUDE.md', 'AGENTS.md']);
		assert.equal(snapshot.value, 'legacy1\n\nlegacy2');
		await snapshot.save(snapshot.value + '\n- 追加\n', check);
		assert.equal(await readFile(file('CLAUDE.md'), 'utf8'), 'legacy1');
		assert.equal(await readFile(file('AGENTS.md'), 'utf8'), 'legacy2');
		const next = await open();
		assert.deepEqual(next.legacy, []);
		assert.equal(next.value, 'legacy1\n\nlegacy2\n- 追加\n');
		await assert.rejects(snapshot.save('overwrite', check));
	});

	test('imports legacy documents with separate BOMs and different line endings into a usable file', async () => {
		const file = (name: string) => join(project.fsPath, name);
		const one = '\uFEFF- 第一条\r\n- 第二条';
		const two = '\uFEFF- 第三条\n- 第四条';
		await writeFile(file('CLAUDE.md'), one);
		await writeFile(file('AGENTS.md'), two);
		await runRuleChange({
			request: { action: 'edit', scope: 'project', body: '更新第三条' }, current: () => true, open: () => open(),
			confirm: async review => review.before === '第三条' && review.after === '第三条已更新'
		}, signal, () => true, async (_, tool) => [{ id: '1', name: tool.name, input: { before: '第三条', after: '第三条已更新' } }]);
		assert.equal(await readFile(file('AGENT.md'), 'utf8'), one + '\r\n\r\n- 第三条已更新\r\n- 第四条');
		assert.equal(await readFile(file('CLAUDE.md'), 'utf8'), one);
		assert.equal(await readFile(file('AGENTS.md'), 'utf8'), two);
	});

	test('a project request cannot select the global file through a workspace or linked root', async function () {
		const directory = URI.joinPath(home, '.ai-studio');
		await mkdir(directory.fsPath);
		const edit = (root: URI) => openRuleFile(files, { useNative: true, isDirty: () => false }, { home, project: root }, signal, check);
		await assert.rejects(edit(directory), /全局规则/);
		if (process.platform !== 'win32') {
			const alias = URI.joinPath(project, 'alias');
			await symlink(directory.fsPath, alias.fsPath, 'dir');
			await assert.rejects(edit(alias), /全局规则/);
		}
		assert.deepEqual(await readdir(directory.fsPath), []);
	});

	test('prevents writes to a stale, concurrently edited, newly created or dirty target', async () => {
		const file = join(project.fsPath, 'AGENT.md');
		const absent = await open();
		await writeFile(file, 'A');
		await assert.rejects(absent.save('X', check));
		const first = await open();
		await writeFile(file, 'B');
		await assert.rejects(first.save('X', check));
		const second = await open();
		await rename(file, file + '.old');
		await writeFile(file, 'B');
		await assert.rejects(second.save('X', check));
		const third = await open();
		dirty = true;
		await assert.rejects(third.save('X', check));
		await assert.rejects(open());
		assert.equal(await readFile(file, 'utf8'), 'B');
	});

	test('legacy content must still match the preview and malformed UTF-8 cannot be rewritten', async () => {
		await mkdir(join(home.fsPath, '.ai-studio'));
		const old = join(home.fsPath, '.ai-studio', 'CLAUDE.md');
		await writeFile(old, '旧规则');
		const global = await open(true);
		assert.equal(global.value, '旧规则');
		await writeFile(old, '有变动');
		await assert.rejects(global.save('X', check));
		assert.deepEqual(await readdir(join(home.fsPath, '.ai-studio')), ['CLAUDE.md']);
		await writeFile(old, Buffer.from([0xff, 0x41]));
		await assert.rejects(open(true));
	});

	test('refuses links both at the legacy file and at the global directory', async function () {
		if (process.platform === 'win32') { this.skip(); }
		await writeFile(join(home.fsPath, 'other'), 'KEEP');
		await symlink(join(home.fsPath, 'other'), join(project.fsPath, 'AGENTS.md'));
		await assert.rejects(open());
		await symlink(project.fsPath, join(home.fsPath, '.ai-studio'));
		await assert.rejects(open(true));
		assert.equal(await readFile(join(home.fsPath, 'other'), 'utf8'), 'KEEP');
	});

	for (const protocol of ['openai', 'anthropic'] as const) {
		test(protocol + ' wire proposal uses the active connection and commits only the confirmed change', async () => {
			const loop = await createTeamLoopback();
			const previous = globalThis.fetch;
			const store = new DisposableStore();
			const model = 'active-' + protocol;
			const global = protocol === 'anthropic';
			const scope = global ? '全局' : '项目';
			const path = global ? join(home.fsPath, '.ai-studio', 'AGENT.md') : join(project.fsPath, 'AGENT.md');
			const tool = 'ProposeRuleChange';
			try {
				globalThis.fetch = loop.fetch;
				const config = new TestConfigurationService({ 'ai.apiBase': loop[protocol], 'ai.apiType': protocol,
					'ai.modelId': model, 'ai.modelName': '当前模型', 'ai.commandApproval': 'none' });
				store.add(config.onDidChangeConfigurationEmitter);
				const service = store.add(new AIModelService(config, new NullLogService(), upcastPartial<IAIKeychainService>({
					onDidChangeApiKey: Event.None, apiKeyChanges: () => Event.None,
					getApiKey: async target => target?.provider === protocol && target.origin === new URL(loop[protocol]).origin ? 'demo-' + protocol : undefined,
				}), store.add(new StudioLLMProviderService())));
				await Event.toPromise(service.onDidChangeConnectionState);
				const folder = new WorkspaceFolder({ uri: project, name: '工作区', index: 0 });
				const workspace = upcastPartial<IWorkspaceContextService>({ getWorkspace: () => ({ id: 'local', folders: [folder] }) });
				const agent = store.add(createTestAgent({ aiModelService: service, workspaceContextService: workspace,
					configurationService: config, fileService: store.add(new MockFileService()) }));
				const approvals: RuleReview[] = [];
				const run = async (text: string, approve: boolean) => {
					const request = ruleIntent(text);
					assert.ok(request && hasKey(request, { action: true }));
					const requestId = 'request-' + loop.requests.length;
					const inputRecorder = new InputRecorder('chat', requestId);
					inputRecorder.source({ kind: 'instruction', treatment: 'included' });
					await agent.run(text, {
						inputRecorder, sessionId: 'chat', requestId, sourceUserMessage: text, project: { trusted: true, root: project },
						ruleChange: { request, current: () => true, open: () => open(global),
							confirm: async review => { approvals.push(review); return approve; } },
						history: [{ userMessage: 'PRIVATE_HISTORY', assistantMessage: 'PRIVATE_ASSISTANT' }],
					});
					const sent = loop.requests.at(-1)!;
					assert.ok(sent?.authorized && sent.provider === protocol && sent.model === model, JSON.stringify(agent.steps));
					assert.deepEqual(loopbackUserPrompts(sent), [request.body]);
					assert.doesNotMatch(JSON.stringify(sent.body), /PRIVATE_HISTORY|PRIVATE_ASSISTANT|studio-rules-/);
					assert.ok(Array.isArray(sent.body.tools));
					assert.deepEqual(sent.body.tools.map(entry => entry.function?.name ?? entry.name), [tool]);
					const stored = JSON.stringify(inputRecorder.data);
					assert.doesNotMatch(stored, /PRIVATE_|studio-rules-|中文回答|英语回答/);
					const input = readInputRecord(JSON.parse(stored), 'chat', requestId);
					assert.equal(input?.attempts.length, 1);
					assert.equal(input.attempts[0].stage, 'response');
					return agent.lastResult?.status;
				};
				const old = '中文回答';
				const next = '英语回答';
				loop.enqueue(model, { tool, input: { after: old } }, { tool, input: { before: old, after: next } },
					{ tool, input: { before: next } }, { tools: [{ tool, input: { before: next } }, { tool, input: { before: next } }] },
					{ text: '已经删除' }, { tool, input: { before: next } });
				assert.equal(await run('增加' + scope + '规则：' + old, true), 'success');
				assert.equal(await readFile(path, 'utf8'), '- ' + old + '\n');
				assert.equal(await run('修改' + scope + '规则：把中文回答改成英语回答', true), 'success');
				assert.deepEqual(approvals.map(({ before, after }) => [before, after]), [[undefined, old], [old, next]]);
				const remove = '删除' + scope + '规则：' + next;
				assert.equal(await run(remove, false), 'success');
				assert.equal(await run(remove, true), 'failed');
				assert.equal(await run(remove, true), 'failed');
				assert.equal(approvals.length, 3);
				assert.equal(await readFile(path, 'utf8'), '- ' + next + '\n');
				assert.equal(await run(remove, true), 'success');
				assert.equal(await readFile(path, 'utf8'), '');
				assert.equal(loop.requests.length, 6);
				assert.equal(approvals.length, 4);
			} finally {
				globalThis.fetch = previous;
				store.dispose();
				await loop.close();
			}
		});
	}

	test('home IPC cannot select another path, modify a legacy file, remove a file or spoof the root', async () => {
		const request: NativeFileRequest = { operation: 'read', path: '.ai-studio/AGENT.md', root: home.fsPath, requestId: '1' };
		const invalid: NativeFileRequest[] = [
			{ ...request, path: 'AGENT.md' }, { ...request, root: project.fsPath }, { ...request, path: '.ai-studio/../AGENT.md' },
			{ ...request, operation: 'remove', expected: { identity: '', version: '' } },
			{ ...request, operation: 'write', path: '.ai-studio/CLAUDE.md', expected: { create: true }, bytes: Buffer.from('X') },
			{ ...request, operation: 'write', expected: { create: true }, bytes: Buffer.alloc(256 * 1024 + 1) },
		];
		for (const bad of invalid) { assert.deepEqual(await operateGlobalRule(home, bad, executable, signal), { ok: false, reason: 'invalidTarget' }); }
	});
});
