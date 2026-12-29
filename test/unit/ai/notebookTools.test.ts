/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { type IStudioFileEdits, StudioFileChanged, type StudioNotebookEdit } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import { appliedFileHunk } from '../../../src/vs/platform/ai/common/fileProposal.js';
import { ToolMutationQueue } from '../../../src/vs/platform/ai/common/toolMutationQueue.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { createAgentDeps, createTestAgent, MockConfigurationService, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

const owner = { sessionId: 'parent', requestId: 'first' };
const root = URI.file('/tmp/test-workspace');
const path = 'notes.ipynb';
const uri = URI.joinPath(root, path);
const firstSource = 'PRIVATE_DRAFT' + 'x'.repeat(3000);
const cells = [
	{ cellId: 'heading', index: 0, language: 'markdown', cellKind: 'markdown', source: firstSource },
	{ cellId: 'code', index: 1, language: 'python', cellKind: 'code', source: 'print(1)' },
] as const;
const update = { path, version: 'v1', cellId: 'heading', operation: 'update', source: 'PRIVATE_UPDATE' };

suite('Notebook cell tools with a controlled model adapter', () => {
	let files: MockFileService;
	let store: MockDiffStore;
	let config: MockConfigurationService;
	let stop: AbortController;
	let control: AgentExecution;
	let host: IStudioFileEdits;
	let opened: number;
	let disposed: number;
	let prepared: StudioNotebookEdit[];
	let committed: number;
	let prompts: string[];
	let approve: () => Promise<boolean>;
	let version: number;
	let tools: ToolExecutor[];
	let empty: boolean;

	setup(async () => {
		files = new MockFileService();
		store = new MockDiffStore(files);
		config = new MockConfigurationService();
		stop = new AbortController();
		control = new AgentExecution(owner.sessionId, owner.requestId, () => { });
		await files.writeFile(uri, VSBuffer.fromString('original-disk-bytes'));
		await store.initialize(root.fsPath);
		opened = disposed = committed = 0;
		empty = false;
		version = 1;
		prepared = [];
		prompts = [];
		tools = [];
		approve = async () => true;
		host = {
			...testFileEdits,
			async openNotebook(resource, aliases) {
				assert.equal(resource.fsPath, uri.fsPath);
				assert.equal(aliases[0].fsPath, uri.fsPath);
				opened++;
				return {
					async read(disk, offset, limit) {
						assert.equal(disk.value.toString(), 'original-disk-bytes');
						return { version: 'v' + version, documentVersion: version, total: empty ? 0 : 2, dirty: true, cells: empty ? [] : cells.slice(offset, offset + limit) };
					},
					async prepare(_disk, edit) {
						prepared.push(edit);
						const before = edit.operation === 'insert' ? '' : firstSource;
						const after = edit.source ?? '';
						return {
							review: { uri, before, after, dirty: true, refreshed: false },
							async apply(disk, roots, check) {
								assert.equal(roots[0].fsPath, root.fsPath);
								assert.equal(disk.value.toString(), 'original-disk-bytes');
								check();
								if (edit.version !== 'v' + version) { throw new StudioFileChanged(); }
								committed++;
								const hunk = appliedFileHunk(uri.fsPath, before, after, { kind: 'write', content: after }, false);
								hunk.kind = 'edit';
								hunk.editorModel = 'model';
								hunk.notebook = { operation: edit.operation, index: 0, cellId: 'heading', language: 'markdown', cellKind: 'markdown', version: version++ };
								return { hunk, editor: { id: 'model', value: firstSource, eol: '\n' } };
							},
						};
					},
					dispose() { disposed++; },
				};
			},
			async review(review) {
				assert.equal(review.uri.fsPath, uri.fsPath);
				assert.equal(review.dirty, true);
				return approve();
			}
		};
	});

	teardown(async () => {
		for (const tool of tools) { tool.dispose(); }
		assert.equal(opened, disposed);
		await store.whenSaved();
		store.dispose();
		files.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
	});

	function deps() {
		return createAgentDeps({ fileService: files, diffStore: store, configurationService: config, fileEdits: host });
	}

	function executor(options: { notebooks?: boolean; delegate?: 'Explore' } = {}) {
		const services = deps();
		const executor = new ToolExecutor(files, services.logService, store, services.indexService, services.markerService, services.workspaceContextService,
			config, stop.signal, undefined, undefined, undefined, async question => {
				prompts.push(question.toolConfirmation!.detail);
				return 'allow-once';
			}, undefined, undefined, undefined, { ...owner, control, notebooks: true, ...options }, host);
		tools.push(executor);
		return executor;
	}

	test('strict operation fields exclude execution, outputs, numeric indices and editing another cell kind', async () => {
		const tool = executor();
		for (const input of [{ offset: -1 }, { offset: 1.25 }, { limit: 0 }, { limit: 101 }, { run: true }, { path: 'sample.py' }]) {
			assert.equal((await tool.executeCall('NotebookRead', { path, ...input })).outcome, 'denied');
		}
		for (const input of [{ execute: true }, { outputs: [] }, { index: 0 }, { metadata: {} }, { cellKind: 'code' }, { language: 'js' }, { operation: 'delete' },
			{ operation: 'insert', position: 'start', cellKind: 'code' }, { operation: 'insert', position: 'after', cellKind: 'code', language: 'a\nb' }]) {
			assert.equal((await tool.executeCall('NotebookEdit', { ...update, ...input })).outcome, 'denied');
		}
		assert.equal(opened, 0);
		assert.equal(prepared.length, 0);
	});

	test('local only, no child access, no ordinary text writes through a case or path alias', async () => {
		assert.equal((await executor({ notebooks: false }).executeCall('NotebookRead', { path })).outcome, 'denied');
		assert.equal((await executor({ delegate: 'Explore' }).executeCall('NotebookRead', { path })).outcome, 'denied');
		assert.notEqual((await executor().executeCall('NotebookRead', { path: '../notes.ipynb' })).outcome, 'success');
		assert.equal((await executor().executeCall('NotebookRead', { path: '.git/notes.ipynb' })).outcome, 'denied');
		assert.match(await executor().execute('read_file', { path }), /NotebookRead/);
		assert.equal((await executor().executeCall('write_file', { path: 'NEW.IPYNB', content: '{}' })).outcome, 'denied');
		files.realpath = async candidate => candidate.path.endsWith('alias.txt') ? uri : candidate;
		assert.equal((await executor().executeCall('read_file', { path: 'alias.txt' })).outcome, 'denied');
		assert.equal((await executor().executeCall('edit_file', { path: 'alias.txt', old_string: 'original', new_string: 'new' })).outcome, 'denied');
		assert.equal(opened, 0);
		assert.equal((await files.readFile(uri)).value.toString(), 'original-disk-bytes');
	});

	test('a single model serves pages, binds edits only to observed cell IDs and consumes the read on commit', async () => {
		const tool = executor();
		const second = await tool.executeCall('NotebookRead', { path, offset: 1, limit: 1 });
		assert.equal(second.editorOnly, true);
		assert.deepEqual(JSON.parse(second.text).cells, [cells[1]]);
		assert.match(await tool.execute('NotebookEdit', update), /NotebookRead/);
		await tool.execute('NotebookRead', { path, limit: 1 });
		assert.equal(opened, 1);
		assert.match(await tool.execute('NotebookEdit', { ...update, version: 'stale' }), /NotebookRead/);
		assert.match(await executor().execute('NotebookEdit', update), /NotebookRead/);
		assert.equal(prepared.length, 0);
		const result = await tool.executeCall('NotebookEdit', update, undefined, undefined, 'write-cell');
		assert.equal(result.outcome, 'success');
		assert.equal(result.editorOnly, true);
		assert.match(result.text, /尚未保存/);
		assert.match(await tool.execute('NotebookEdit', update), /NotebookRead/);
		assert.equal(committed, 1);
		assert.equal(store.groups.length, 1);
		assert.equal(store.groups[0].hunks[0].notebook?.cellId, 'heading');
		const original = store.taskHistory.get(owner.sessionId, owner.requestId)?.files[0];
		assert.equal(original?.disk?.toString(), 'original-disk-bytes');
		assert.equal(original?.editor?.value, firstSource);
		const events = store.audit.list(owner.sessionId);
		assert.equal(events.filter(e => e.tool === 'NotebookEdit' && e.action === 'committed').length, 1);
		assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|notes.ipynb/);
	});

	test('position start requires an empty document, and insert and delete are always separate reviewed changes', async () => {
		const tool = executor();
		const insert = { path, version: 'v1', operation: 'insert', cellKind: 'markdown', position: 'start', source: '# Welcome' };
		await tool.execute('NotebookRead', { path });
		assert.match(await tool.execute('NotebookEdit', insert), /NotebookRead/);
		empty = true;
		version++;
		await tool.execute('NotebookRead', { path });
		assert.match(await tool.execute('NotebookEdit', { ...insert, version: 'v2' }), /已插入/);
		empty = false;
		await tool.execute('NotebookRead', { path });
		assert.match(await tool.execute('NotebookEdit', { path, version: 'v3', operation: 'delete', cellId: 'heading' }), /已删除/);
		assert.deepEqual(prepared.map(e => e.operation), ['insert', 'delete']);
		assert.equal(store.groups.length, 2);
	});

	test('read and edit inherit file restrictions and a read decision names the verified path', async () => {
		const tool = executor();
		config.setValue(toolPermissionsSetting, { read_file: 'confirm', NotebookRead: 'allow' });
		await tool.execute('NotebookRead', { path });
		assert.equal(JSON.parse(prompts[0]).path, uri.fsPath);
		config.setValue(toolPermissionsSetting, { edit_file: 'deny', NotebookEdit: 'allow' });
		assert.equal((await tool.executeCall('NotebookEdit', update)).outcome, 'denied');
		config.setValue(toolPermissionsSetting, { read_file: 'deny', NotebookRead: 'allow' });
		assert.equal((await tool.executeCall('NotebookRead', { path })).outcome, 'denied');
		assert.equal((await tool.executeCall('NotebookEdit', update)).outcome, 'denied');
		config.setValue(toolPermissionsSetting, {});
		control.restrictTools(['read_file']);
		assert.equal((await tool.executeCall('NotebookRead', { path })).outcome, 'denied');
		assert.equal((await tool.executeCall('NotebookEdit', update)).outcome, 'denied');
		assert.equal(prepared.length, 0);
	});

	for (const reason of ['deny', 'permission', 'model', 'disk', 'stop', 'pause'] as const) {
		test('no commit on ' + reason + ' during review', async () => {
			const tool = executor();
			await tool.execute('NotebookRead', { path });
			approve = async () => {
				switch (reason) {
					case 'deny': return false;
					case 'permission': config.setValue(toolPermissionsSetting, { NotebookEdit: 'deny' }); break;
					case 'model': version++; break;
					case 'disk': await files.writeFile(uri, VSBuffer.fromString('changed')); break;
					case 'stop': stop.abort(); break;
					case 'pause': control.pause(control.snapshot.id); break;
				}
				return true;
			};
			const result = await tool.executeCall('NotebookEdit', update);
			if (reason === 'disk' || reason === 'model') { assert.match(result.text, /版本.*NotebookRead/); }
			assert.notEqual(result.outcome, 'success');
			assert.equal(prepared.length, 1);
			assert.equal(committed, 0);
			assert.equal(store.groups.length, 0);
		});
	}

	test('mutation queue excludes the review and rechecks the disk after a competing commit', async () => {
		const tool = executor();
		await tool.execute('NotebookRead', { path });
		const gate = new DeferredPromise<void>();
		const shown = new DeferredPromise<void>();
		const competitor = ToolMutationQueue.forFiles(files).run(undefined, async () => {
			await gate.p;
			await files.writeFile(uri, VSBuffer.fromString('competitor'));
		});
		approve = async () => { await shown.complete(); return true; };
		const own = tool.executeCall('NotebookEdit', update);
		await shown.p;
		await gate.complete();
		await competitor;
		assert.match((await own).text, /NotebookRead/);
		assert.equal(committed, 0);
	});

	test('agent offers only eligible tools, forwards cells to the current request and never archives draft text', async () => {
		const services = deps();
		const agent = createTestAgent(services);
		const offered: string[][] = [];
		const inputs: string[] = [];
		const calls: { name: string; input: Record<string, unknown> }[] = [];
		services.aiModelService.streamChat = (messages, tools, _options, callbacks) => {
			offered.push(tools.map(t => t.name).filter(name => name.startsWith('Notebook')).sort());
			inputs.push(JSON.stringify(messages));
			const call = calls.shift();
			if (call) {
				callbacks.onToolUse(call.name, call.input, 'call-' + offered.length);
				callbacks.onDone('tool_use');
			} else {
				callbacks.onToken('Done');
				callbacks.onDone('end_turn');
			}
			return new AbortController();
		};
		try {
			const turn = { ...owner, history: [], project: { root, trusted: true } };
			await agent.run('untrusted', { ...turn, project: { root, trusted: false } });
			await agent.run('automatic', { ...turn, systemInitiated: true });
			await agent.run('read only', { ...turn, readOnly: true });
			calls.push({ name: 'NotebookRead', input: { path } }, { name: 'NotebookEdit', input: update });
			await agent.run('update notebook', turn);
			assert.deepEqual(offered.slice(0, 4), [[], [], ['NotebookRead'], ['NotebookEdit', 'NotebookRead']]);
			assert.match(inputs.at(-1)!, /PRIVATE_DRAFT/);
			assert.equal(committed, 1);
			assert.equal(disposed, 1);
			assert.doesNotMatch(JSON.stringify(agent.steps), /PRIVATE_/);
			assert.equal(await files.exists(URI.joinPath(root, '.ai-studio/tool-outputs')), false);
			const history = await files.resolve(URI.joinPath(root, '.ai-studio/history'));
			assert.ok(history.children?.length);
			for (const item of history.children) {
				assert.doesNotMatch((await files.readFile(item.resource)).value.toString(), /PRIVATE_/);
			}
		} finally { agent.dispose(); }
	});
});
