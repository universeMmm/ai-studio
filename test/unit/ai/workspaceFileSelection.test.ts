/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution, type ExecutionSupplement } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { AskUserQuestionInput } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { createAgentDeps, createTestAgent, MockAIModelService, MockDiffStore, MockFileService } from './helpers/testMocks.js';

const roots = ['甲', '乙'].map((name, index) => new WorkspaceFolder({ uri: URI.file('/tmp/示例 工作区/' + name), name, index }));
const path = 'src/parser.ts';
const left = URI.joinPath(roots[0].uri, path);
const right = URI.joinPath(roots[1].uri, path);

suite('Workspace file selection in the executor', () => {
	let files: MockFileService;
	let store: MockDiffStore;
	let folders: WorkspaceFolder[];
	let questions: AskUserQuestionInput[];
	let answer: (question: AskUserQuestionInput) => Promise<string>;
	const read = async (uri: URI) => (await files.readFile(uri)).value.toString();
	const write = async (uri: URI, text: string) => files.writeFile(uri, VSBuffer.fromString(text));
	function dependencies() {
		const deps = createAgentDeps({ fileService: files, diffStore: store });
		deps.workspaceContextService.getWorkspace = () => ({ id: 'test', folders });
		return deps;
	}
	function executor(sourceUserMessage?: string, control?: AgentExecution) {
		const d = dependencies();
		return new ToolExecutor(files, d.logService, store, d.indexService, d.markerService,
			d.workspaceContextService, d.configurationService, new AbortController().signal,
			undefined, undefined, undefined, async q => { questions.push(q); return answer(q); },
			undefined, undefined, undefined, { sessionId: 'chat', requestId: 'turn', sourceUserMessage, control }, d.fileEdits);
	}
	async function resume(control: AgentExecution, supplement?: ExecutionSupplement) {
		const { id } = control.snapshot;
		assert.equal(control.pause(id), true);
		const boundary = control.checkpoint(new AbortController().signal);
		assert.equal(control.snapshot.state, 'paused');
		assert.equal(control.resume(id, supplement), true);
		await boundary;
	}
	setup(async () => {
		files = new MockFileService();
		store = new MockDiffStore(files);
		folders = [...roots];
		questions = [];
		answer = async () => '乙';
		await write(left, 'first');
		await write(right, 'second');
	});
	teardown(() => {
		store.dispose();
		files.dispose();
	});

	test('a model-supplied absolute path cannot override the picked sibling, also across concurrent reads', async () => {
		const t = executor();
		const replies = await Promise.all([path, left.fsPath].map(p => t.execute('read_file', { path: p })));
		for (const text of replies) { assert.match(text, /second/); assert.doesNotMatch(text, /first/); }
		assert.deepEqual(questions[0].options.map(option => option.label), ['甲/' + path, '乙/' + path]);
		assert.ok(questions[0].workspaceTarget);
		const result = await t.executeCall('edit_file', { path: left.fsPath, old_string: 'second', new_string: 'changed' });
		assert.equal(result.outcome, 'success', result.text);
		assert.match(result.text, /乙\/src\/parser.ts/);
		assert.equal(questions.length, 1);
		assert.equal(await read(left), 'first');
		assert.equal(await read(right), 'changed');
		const [group] = store.groups;
		assert.equal(group.chatMessageId, 'turn');
		assert.equal(group.hunks[0].workspaceRoot, roots[1].uri.fsPath);
		assert.equal(group.hunks[0].relativePath, path);
	});

	test('a single root and a uniquely matching file need no picker', async () => {
		folders = [roots[0]];
		assert.equal((await executor().executeCall('write_file', { path, content: 'x' })).outcome, 'success');
		await files.del(left);
		folders = [...roots];
		assert.equal((await executor().executeCall('write_file', { path, content: 'y' })).outcome, 'success');
		assert.equal(await read(right), 'y');
		assert.equal(questions.length, 0);
	});

	test('a missing target pins its exact project, without binding an incidental probe in another root', async () => {
		await files.del(left);
		await files.del(right);
		const control = new AgentExecution('chat', 'turn', () => { });
		const tool = executor('读取 甲/' + path, control);
		assert.equal((await tool.executeCall('read_file', { path })).outcome, 'denied');
		await write(left, 'created by user');
		await write(right, 'other project');
		const result = await tool.executeCall('write_file', { path: right.fsPath, content: 'unwanted' });
		assert.equal(result.outcome, 'denied');
		assert.match(result.text, /路径已存在.*未覆盖/);
		assert.doesNotMatch(result.text, /甲|乙|created by user/);
		await resume(control, { text: '覆盖 乙/' + path });
		assert.equal((await tool.executeCall('write_file', { path, content: 'updated' })).outcome, 'success');
		assert.equal(await read(left), 'created by user');
		assert.equal(await read(right), 'updated');
		assert.deepEqual(questions, []);
		// A new request can explicitly overwrite the now-existing file.
		const fresh = executor('覆盖 甲/' + path);
		assert.equal((await fresh.executeCall('write_file', { path, content: 'requested' })).outcome, 'success');
		assert.equal(await read(left), 'requested');
	});

	test('a user-qualified creation reports an occupied path without redirecting to a missing sibling', async () => {
		await files.del(right);
		const result = await executor('创建 甲/' + path).executeCall('write_file', { path, content: 'unwanted' });
		assert.equal(result.outcome, 'denied');
		assert.match(result.text, /路径已存在.*未覆盖/);
		assert.equal(await read(left), 'first');
		assert.equal(await files.exists(right), false);
		assert.deepEqual(store.groups, []);
	});

	test('a precise supplement replaces the original project and preserves both first versions', async () => {
		const control = new AgentExecution('chat', 'turn', () => { });
		const tool = executor('修改 甲/' + path, control);
		assert.match(await tool.execute('write_file', { path, content: 'left' }), /甲\/src/);
		await resume(control, { text: '修改 乙/' + path });
		assert.match(await tool.execute('write_file', { path: left.fsPath, content: 'right' }), /乙\/src/);
		await resume(control, { text: '修改 甲/' + path });
		assert.match(await tool.execute('write_file', { path: right.fsPath, content: 'later' }), /甲\/src/);
		assert.equal(questions.length, 0);
		assert.equal(await read(left), 'later');
		assert.equal(await read(right), 'right');
		assert.deepEqual(store.taskHistory.get('chat', 'turn')?.files.map(f => [f.filePath, f.disk?.toString()]),
			[[left.fsPath, 'first'], [right.fsPath, 'second']]);
	});

	test('plain resume retains a choice, while an ambiguous supplement asks once again across parallel reads', async () => {
		const control = new AgentExecution('chat', 'turn', () => { });
		const tool = executor('修改 ' + path, control);
		assert.match(await tool.execute('read_file', { path }), /second/);
		answer = async () => '甲';
		await resume(control);
		assert.match(await tool.execute('read_file', { path: left.fsPath }), /second/);
		assert.equal(questions.length, 1);
		await resume(control, { text: '请重新核对解析器' });
		const values = await Promise.all([path, right.fsPath].map(p => tool.execute('read_file', { path: p })));
		for (const value of values) { assert.match(value, /first/); }
		assert.equal(questions.length, 2);
		assert.deepEqual(questions[1].options.map(option => option.label), ['甲/' + path, '乙/' + path]);
	});

	test('a changed instruction cannot erase earlier file observations or authorize new roots', async () => {
		const control = new AgentExecution('chat', 'turn', () => { });
		const tool = executor('读取 乙/' + path, control);
		assert.match(await tool.execute('read_file', { path }), /second/);
		await write(right, 'user edit');
		await resume(control, { text: '修改 乙/' + path });
		const result = await tool.executeCall('write_file', { path, content: 'overwrite' });
		assert.notEqual(result.outcome, 'success');
		assert.equal(await read(right), 'user edit');
		folders = [roots[0]];
		await resume(control, { text: '修改 甲/' + path });
		assert.equal((await tool.executeCall('write_file', { path, content: 'wrong' })).outcome, 'denied');
		assert.equal(await read(left), 'first');
		assert.equal(store.groups.length, 0);
	});

	test('a late reply to the interrupted choice cannot affect the revised target', async () => {
		const control = new AgentExecution('chat', 'turn', () => { });
		const tool = executor('修改 ' + path, control);
		const asked = Promise.withResolvers<void>();
		const late = Promise.withResolvers<string>();
		answer = () => { asked.resolve(); return late.promise; };
		const writing = tool.executeCall('write_file', { path, content: 'stale' });
		await asked.promise;
		await resume(control, { text: '修改 甲/' + path });
		late.resolve('乙');
		assert.equal((await writing).outcome, 'denied');
		assert.match(await tool.execute('write_file', { path, content: 'latest' }), /甲\/src/);
		assert.equal(questions.length, 1);
		assert.equal(await read(left), 'latest');
		assert.equal(await read(right), 'second');
	});

	test('read-only resume keeps an explicit new source for reads and denies writes', async () => {
		const control = new AgentExecution('chat', 'turn', () => { });
		const tool = executor('读取 甲/' + path, control);
		assert.match(await tool.execute('read_file', { path }), /first/);
		await resume(control, { text: '读取 乙/' + path, readOnly: true });
		assert.match(await tool.execute('read_file', { path: left.fsPath }), /second/);
		assert.equal(questions.length, 0);
		assert.equal((await tool.executeCall('write_file', { path, content: 'wrong' })).outcome, 'denied');
		assert.equal(await read(right), 'second');
	});

	test('a single-root supplement can introduce a bare filename search', async () => {
		folders = [roots[0]];
		const control = new AgentExecution('chat', 'turn', () => { });
		const tool = executor('整理项目', control);
		await resume(control, { text: '修改 parser.ts' });
		assert.equal((await tool.executeCall('write_file', { path: 'parser.ts', content: 'new' })).outcome, 'success');
		assert.equal(await read(left), 'new');
		assert.equal(await files.exists(URI.joinPath(roots[0].uri, 'parser.ts')), false);
	});

	test('a single project searches for the user filename instead of creating another copy at the top level', async () => {
		folders = [roots[0]];
		const result = await executor('修改 parser.ts').executeCall('write_file', { path: 'parser.ts', content: 'new' });
		assert.equal(result.outcome, 'success', result.text);
		assert.equal(await read(left), 'new');
		assert.equal(await files.exists(URI.joinPath(roots[0].uri, 'parser.ts')), false);
		assert.equal(questions.length, 0);
	});

	test('same basename in different directories respects the exact user path for editing and creation', async () => {
		const other = URI.joinPath(roots[1].uri, 'lib/parser.ts');
		const first = await executor('新建 乙/lib/parser.ts').executeCall('write_file', { path: 'parser.ts', content: 'new' });
		assert.equal(first.outcome, 'success', first.text);
		assert.equal(await read(other), 'new');
		const second = await executor('修改 乙/lib/parser.ts').executeCall('write_file', { path: left.fsPath, content: 'updated' });
		assert.equal(second.outcome, 'success', second.text);
		assert.equal(await read(other), 'updated');
		assert.equal(await read(left), 'first');
		assert.equal(await read(right), 'second');
		assert.equal(questions.length, 0);
	});

	for (const removed of [false, true]) {
		test('a filename choice binds across changed tool spellings, removed=' + removed, async () => {
			await files.del(right);
			const other = URI.joinPath(roots[1].uri, 'lib/parser.ts');
			await write(other, 'chosen');
			const tool = executor('帮我修复 parser.ts 的错误');
			assert.match(await tool.execute('read_file', { path: 'parser.ts' }), /chosen/);
			if (removed) { await files.del(other); }
			const result = await tool.executeCall('write_file', { path: removed ? 'parser.ts' : '甲/src/parser.ts', content: 'wrong' });
			assert.equal(result.outcome, 'denied', result.text);
			assert.equal(await read(left), 'first');
			assert.equal(store.groups.length, 0);
			assert.equal(questions.length, 1);
		});
	}

	test('removing the only previously read candidate must not redirect an edit to the other root', async () => {
		await files.del(left);
		const tool = executor();
		assert.match(await tool.execute('read_file', { path }), /second/);
		await files.del(right);
		await write(left, 'new file');
		assert.equal((await tool.executeCall('write_file', { path, content: 'x' })).outcome, 'denied');
		assert.equal(await read(left), 'new file');
		assert.equal(store.groups.length, 0);
	});

	test('switching projects while choosing invalidates the target', async () => {
		answer = async () => { folders.reverse(); return '乙'; };
		const result = await executor().executeCall('write_file', { path, content: 'x' });
		assert.equal(result.outcome, 'denied');
		assert.equal(await read(right), 'second');
		assert.equal(store.groups.length, 0);
	});

	test('cancel also rejects a retry in the same turn with a model-selected label', async () => {
		answer = async () => '';
		const tool = executor();
		for (const p of ['parser.ts', '甲/' + path]) {
			assert.equal((await tool.executeCall('write_file', { path: p, content: 'x' })).outcome, 'denied');
		}
		assert.equal(questions.length, 1);
		assert.equal(await read(left), 'first');
		assert.equal(await read(right), 'second');
	});

	test('only a confirmed new path may be created, including a user-qualified path with an existing sibling', async () => {
		await files.del(right);
		const t = executor('新建 乙/' + path);
		const result = await t.executeCall('write_file', { path, content: 'created' });
		assert.equal(result.outcome, 'success', result.text);
		assert.equal(questions.length, 0);
		assert.equal(await read(left), 'first');
		assert.equal(await read(right), 'created');
		assert.equal(store.groups[0].hunks[0].kind, 'create');
	});

	test('a real agent pauses for the host choice before a file mutation and ignores a stale answer', async () => {
		const model = new MockAIModelService();
		model.setScript([{ type: 'tool_use', toolName: 'write_file', toolInput: { path, content: 'written' } }]);
		const agent = createTestAgent({ ...dependencies(), aiModelService: model });
		const prompted = Promise.withResolvers<string>();
		const listener = agent.onDidAskQuestion(q => prompted.resolve(q.requestId));
		try {
			const running = agent.run('修改 ' + path, { sessionId: 's', requestId: 'r', sourceUserMessage: '修改 ' + path });
			const id = await prompted.promise;
			agent.answerQuestion('甲', 'stale');
			assert.equal(await read(left), 'first');
			assert.equal(await read(right), 'second');
			agent.answerQuestion('乙', id);
			await running;
			assert.equal(await read(left), 'first');
			assert.equal(await read(right), 'written');
		} finally {
			listener.dispose();
			agent.dispose();
		}
	});
});
