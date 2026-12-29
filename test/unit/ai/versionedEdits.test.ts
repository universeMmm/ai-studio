/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { type IStudioFileEdits, type StudioEditReview, StudioFileChanged } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { FileOperationError, FileOperationResult } from '../../../src/vs/platform/files/common/files.js';
import { createAgentDeps, MockAIModelService, MockDiffStore, MockFileService } from './helpers/testMocks.js';

suite('Agent file versions and approval', () => {
	const path = 'sample.txt';
	const root = URI.file('/tmp/test-workspace');
	const target = URI.joinPath(root, path);
	const turn = { sessionId: 'chat', requestId: 'turn' };
	const edit = { path, old_string: 'old', new_string: 'new' };
	let files: MockFileService;
	let store: MockDiffStore;
	let fileEdits: IStudioFileEdits;
	let model: MockAIModelService;
	let indexed: string[];
	let tool: ToolExecutor;
	let abort: AbortController;
	let save: (value: string, uri?: URI) => Promise<void>;
	let reviews: StudioEditReview[];
	let decide: IStudioFileEdits['review'];
	let editor: { id: string; version: number; value: string; eol: string } | undefined;
	let applied: string[];
	let writes: string[];

	setup(async () => {
		files = new MockFileService();
		store = new MockDiffStore(files);
		abort = new AbortController();
		await files.createFolder(root);
		await store.initialize(root.fsPath);
		const write = files.writeFile.bind(files);
		save = async (value, uri = target) => { await write(uri, VSBuffer.fromString(value)); };
		writes = [];
		files.writeFile = async (uri, input, options) => {
			if (uri.toString() === target.toString() && input instanceof VSBuffer) { writes.push(input.toString()); }
			return write(uri, input, options);
		};

		reviews = [];
		decide = async () => false;
		applied = [];
		editor = undefined;
		fileEdits = {
			_serviceBrand: undefined,
			useNative: false,
			isDirty: uri => !!editor && uri.toString() === target.toString(),
			dirtyDocument: async uri => {
				const snapshot = editor;
				if (!snapshot || uri.toString() !== target.toString()) { return undefined; }
				return {
					...snapshot, uri,
					isCurrent: () => editor === snapshot,
					apply: value => {
						if (editor !== snapshot) { throw new StudioFileChanged(); }
						applied.push(value);
						const updated = editor = { ...snapshot, version: snapshot.version + 1, value };
						return () => { if (editor === updated) { editor = snapshot; } };
					}
				};
			},
			review: async (request, signal) => {
				reviews.push({ ...request });
				if (reviews.length > 3) { throw new Error('Unbounded review loop'); }
				return decide(request, signal);
			},
		};
		model = new MockAIModelService();
		const deps = createAgentDeps({ fileService: files, diffStore: store, fileEdits, aiModelService: model });
		indexed = [];
		deps.indexService.indexFile = async file => { indexed.push(file); };
		const children = new SubAgentManager(model, deps.logService, files, deps.workspaceContextService,
			deps.configurationService, deps.indexService, store, deps.markerService, fileEdits, deps.middlewareService);
		tool = new ToolExecutor(files, deps.logService, store, deps.indexService, deps.markerService,
			deps.workspaceContextService, deps.configurationService, abort.signal,
			undefined, children, undefined, undefined, undefined, undefined, undefined, turn, fileEdits);
	});

	teardown(async () => {
		await store.whenSaved();
		store.dispose();
		files.dispose();
	});

	async function disk(uri = target): Promise<string> {
		return (await files.readFile(uri)).value.toString();
	}

	async function read(file = path): Promise<string> {
		const result = await tool.executeCall('read_file', { path: file });
		assert.equal(result.outcome, 'success', result.text);
		assert.equal(result.editorOnly, editor ? true : undefined);
		return result.text;
	}

	async function delegate(toolName: string, toolInput: Record<string, unknown>): Promise<void> {
		model.setScript([{ type: 'tool_use', toolName, toolInput }, { type: 'text', text: 'done' }]);
		const result = await tool.executeCall('Agent', { description: 'Work on sample', prompt: 'Use the file tool' });
		assert.equal(result.outcome, 'success', result.text);
		assert.match(result.text, /Tool calls: 1/);
	}

	test('creates, edits and rewrites the unchanged target directly with the correct task association', async () => {
		assert.equal((await tool.executeCall('write_file', { path, content: 'old' })).outcome, 'success');
		assert.match(await read(), /old/);
		assert.equal((await tool.executeCall('edit_file', edit)).outcome, 'success');
		assert.equal((await tool.executeCall('write_file', { path, content: 'final' })).outcome, 'success');
		assert.deepEqual(writes, ['old', 'new', 'final']);
		assert.equal(await disk(), 'final');
		assert.deepEqual(reviews, []);
		assert.deepEqual(store.getAllAppliedHunks().map(h => h.kind), ['create', 'edit', 'write']);
		assert.ok(store.groups.every(g => g.sessionId === turn.sessionId && g.chatMessageId === turn.requestId));
	});

	test('a confirmed missing read cannot become an overwrite after another writer creates that file', async () => {
		assert.equal((await tool.executeCall('read_file', { path: './' + path })).outcome, 'error');
		await save('independent old contents');
		const first = await tool.executeCall('write_file', { path: target.fsPath, content: 'incorrect' });
		assert.equal(first.outcome, 'denied');
		assert.match(first.text, /路径已存在.*未覆盖/);
		assert.ok(!first.text.includes(root.fsPath));
		assert.ok(!first.text.includes('independent'));
		// A new model read cannot turn a prior creation attempt into an edit.
		assert.match(await read(), /independent/);
		assert.equal((await tool.executeCall('edit_file', edit)).outcome, 'denied');
		await delegate('write_file', { path, content: 'child overwrite' });
		assert.equal(await disk(), 'independent old contents');
		assert.deepEqual([writes, reviews, indexed, store.groups], [[], [], [], []]);
	});

	test('a delegated missing read protects the parent, but an exclusive creation can be edited normally', async () => {
		await delegate('read_file', { path });
		await save('first');
		assert.equal((await tool.executeCall('write_file', { path, content: 'replacement' })).outcome, 'denied');
		assert.equal(await disk(), 'first');
		const own = 'created.ts';
		assert.equal((await tool.executeCall('read_file', { path: own })).outcome, 'error');
		assert.equal((await tool.executeCall('write_file', { path: own, content: 'old' })).outcome, 'success');
		assert.equal((await tool.executeCall('edit_file', { ...edit, path: own })).outcome, 'success');
		assert.equal(await disk(URI.joinPath(root, own)), 'new');
		assert.deepEqual(store.getAllAppliedHunks().map(hunk => hunk.kind), ['create', 'edit']);
		assert.deepEqual(reviews, []);
	});

	test('a read error or a missing-looking message cannot record absence of a saved file', async () => {
		await save('old');
		const actualRead = files.readFile.bind(files);
		for (const failure of [new FileOperationError('denied', FileOperationResult.FILE_PERMISSION_DENIED), new Error('ENOENT: transport unavailable')]) {
			files.readFile = async () => { throw failure; };
			assert.equal((await tool.executeCall('read_file', { path })).outcome, 'error');
		}
		files.readFile = actualRead;
		assert.equal((await tool.executeCall('write_file', { path, content: 'approved replacement' })).outcome, 'success');
		assert.equal(await disk(), 'approved replacement');
		assert.deepEqual(reviews, []);
	});

	test('an exclusive-create conflict is reported without an overwrite review, including a retry', async () => {
		const create = files.createFile.bind(files);
		files.createFile = async (uri, ...args) => {
			if (uri.toString() === target.toString()) { await save('user'); }
			return create(uri, ...args);
		};
		for (let i = 0; i < 2; i++) {
			const result = await tool.executeCall('write_file', { path, content: 'agent' });
			assert.equal(result.outcome, 'denied');
			assert.match(result.text, /路径已存在.*未覆盖/);
		}
		assert.equal(await disk(), 'user');
		assert.deepEqual([writes, reviews, indexed, store.groups], [[], [], [], []]);
	});

	test('a second save invalidates approval and only the latest merged rewrite reaches disk', async () => {
		await save('A\nold\nB');
		await read();
		await save('A1\nold\nB');
		decide = async () => {
			if (reviews.length === 1) { await save('A1\nold\nB2'); }
			return true;
		};
		const result = await tool.executeCall('write_file', { path, content: 'A\nnew\nB' });
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(reviews.map(r => [r.before, r.after, r.dirty, r.refreshed]), [
			['A1\nold\nB', 'A1\nnew\nB', false, true],
			['A1\nold\nB2', 'A1\nnew\nB2', false, true],
		]);
		assert.deepEqual(writes, ['A1\nnew\nB2']);
		assert.equal(await disk(), 'A1\nnew\nB2');
		assert.deepEqual(store.getAllAppliedHunks().map(h => [h.originalText, h.modifiedText]), [['A1\nold\nB2', 'A1\nnew\nB2']]);
	});

	test('live revalidation ignores unchanged notifications and retires both saved and draft previews without approvals', async () => {
		await save('old');
		await read();
		await save('first\nold');
		decide = async ({ source }) => {
			assert.ok(source);
			assert.ok(source.resources.some(uri => uri.toString() === target.toString()));
			await source.validate();
			if (reviews.length === 1) {
				await save('second\nold');
			} else if (reviews.length === 2) {
				editor = { id: 'draft', version: 1, value: 'second\nold\ntyped', eol: '\n' };
			} else {
				return false;
			}
			await source.validate();
			assert.fail('The old dialog should have expired without an approval');
		};
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'denied', result.text);
		assert.deepEqual(reviews.map(r => [r.after, r.dirty, r.refreshed]), [
			['first\nnew', false, true], ['second\nnew', false, true], ['second\nnew\ntyped', true, true],
		]);
		assert.equal(await disk(), 'second\nold');
		assert.equal(editor?.value, 'second\nold\ntyped');
		assert.deepEqual([writes, applied, store.groups], [[], [], []]);
	});

	test('saving the same displayed draft still replaces the editor-only action with an explicit disk confirmation', async () => {
		await save('old');
		editor = { id: 'draft', version: 1, value: 'my changes\nold', eol: '\n' };
		await read();
		decide = async ({ source, dirty }) => {
			assert.ok(source);
			if (dirty) {
				await save('my changes\nold');
				editor = undefined;
				await source.validate();
				assert.fail('Saving the draft invalidates editor-only approval');
			}
			assert.deepEqual(writes, []);
			return true;
		};
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(reviews.map(r => [r.before, r.dirty, r.refreshed]), [
			['my changes\nold', true, false], ['my changes\nold', false, true],
		]);
		assert.deepEqual(applied, []);
		assert.deepEqual(writes, ['my changes\nnew']);
		assert.equal(await disk(), 'my changes\nnew');
	});

	test('an overlapping change during live review cannot approve a partial merge or silently accept the next proposal', async () => {
		await save('old');
		await read();
		await save('user\nold');
		decide = async ({ source }) => {
			assert.ok(source);
			await save('user\nchanged');
			await source.validate();
			assert.fail('The conflict should have retired the preview');
		};
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'error', result.text);
		assert.match(result.text, /无法安全合并/);
		assert.equal(reviews.length, 1);
		await read();
		decide = async () => false;
		assert.equal((await tool.executeCall('edit_file', { ...edit, old_string: 'changed' })).outcome, 'denied');
		assert.equal(reviews.length, 2);
		assert.equal(await disk(), 'user\nchanged');
		assert.deepEqual([writes, applied, store.groups], [[], [], []]);
	});

	test('cancelling during a live source check never asks again or applies the edit', async () => {
		await save('old');
		await read();
		await save('draft\nold');
		decide = async ({ source }) => {
			assert.ok(source);
			const updating = source.validate();
			abort.abort();
			await updating;
			return true;
		};
		assert.equal((await tool.executeCall('edit_file', edit)).outcome, 'cancelled');
		assert.equal(reviews.length, 1);
		assert.equal(await disk(), 'draft\nold');
		assert.deepEqual([writes, applied, store.groups], [[], [], []]);
	});

	test('a new duplicate before the original occurrence never redirects edit_file to the first match', async () => {
		await save('start\nold\nend');
		const partial = await tool.executeCall('read_file', { path, offset: 2, limit: 1 });
		assert.equal(partial.outcome, 'success', partial.text);
		assert.match(partial.text, /old/);
		assert.doesNotMatch(partial.text, /start|end/);
		await save('old\nstart\nold\nend');
		decide = async () => true;
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(reviews.map(r => r.after), ['old\nstart\nnew\nend']);
		assert.deepEqual(writes, ['old\nstart\nnew\nend']);
	});

	test('a version conflict at the write boundary regenerates the proposal and requires approval', async () => {
		await save('old');
		await read();
		let collided = false;
		const write = files.writeFile.bind(files);
		files.writeFile = async (uri, input, options) => {
			if (uri.toString() === target.toString() && !collided) {
				collided = true;
				await save('latest\nold');
				throw new FileOperationError('Saved concurrently', FileOperationResult.FILE_MODIFIED_SINCE);
			}
			return write(uri, input, options);
		};
		decide = async () => true;
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(reviews.map(r => [r.before, r.after]), [['latest\nold', 'latest\nnew']]);
		assert.deepEqual(writes, ['latest\nnew']);
		assert.equal(store.groups.length, 1);
	});

	test('a pending editor save invalidates the disk read that preceded it', async () => {
		await save('before');
		let waiting = true;
		fileEdits.dirtyDocument = async () => {
			if (waiting) {
				waiting = false;
				await save('after');
				throw new StudioFileChanged();
			}
			return undefined;
		};
		assert.match(await read(), /after/);
		assert.deepEqual(writes, []);
	});

	test('even an identical-byte save with a new version invalidates an approval', async () => {
		await save('old');
		await read();
		await save('latest\nold');
		const load = files.readFile.bind(files);
		let generation = 1;
		files.readFile = async (...args) => ({ ...await load(...args), mtime: generation });
		decide = async () => {
			if (reviews.length > 1) { return false; }
			generation++;
			return true;
		};
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'denied', result.text);
		assert.deepEqual(reviews.map(r => r.before), ['latest\nold', 'latest\nold']);
		assert.deepEqual(writes, []);
		assert.equal(await disk(), 'latest\nold');
		assert.equal(store.groups.length, 0);
	});

	test('a conflict writes nothing and requires approval even after the model reads the new version', async () => {
		await save('n = 1');
		await read();
		await save('n = 10');
		const conflict = await tool.executeCall('edit_file', { path, old_string: '1', new_string: '2' });
		assert.notEqual(conflict.outcome, 'success');
		assert.equal(reviews.length, 0);
		assert.equal(store.groups.length, 0);
		assert.deepEqual(writes, []);
		assert.match(await read(), /n = 10/);
		decide = async () => true;
		const retry = await tool.executeCall('edit_file', { path, old_string: '10', new_string: '11' });
		assert.equal(retry.outcome, 'success', retry.text);
		assert.deepEqual(reviews.map(r => [r.before, r.after]), [['n = 10', 'n = 11']]);
		assert.deepEqual(writes, ['n = 11']);
	});

	test('a delegated rewrite inherits the parent read even when the child has never opened the file', async () => {
		await save('old');
		await read();
		await save('user\nold');
		await delegate('write_file', { path, content: 'new' });
		assert.deepEqual(reviews.map(r => [r.before, r.after]), [['user\nold', 'user\nnew']]);
		assert.deepEqual(writes, []);
		assert.equal(await disk(), 'user\nold');
		assert.equal(store.groups.length, 0);
	});

	test('the parent inherits a child read and a subsequent child cannot bypass a declined review', async () => {
		await save('old');
		await delegate('read_file', { path });
		await save('user\nold');
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'denied', result.text);
		await delegate('read_file', { path });
		await delegate('edit_file', edit);
		assert.deepEqual(reviews.map(r => r.after), ['user\nnew', 'user\nnew']);
		assert.deepEqual(writes, []);
		assert.deepEqual(indexed, []);
		assert.equal(await disk(), 'user\nold');
	});

	for (const cancel of [false, true]) {
		test(cancel ? 'cancellation beats a late approval' : 'declining a refreshed proposal leaves the saved file intact', async () => {
			await save('old');
			await read();
			await save('user\nold');
			decide = async (_request, signal) => {
				assert.equal(signal, abort.signal);
				if (cancel) { abort.abort(); }
				return cancel;
			};
			const result = await tool.executeCall('edit_file', edit);
			assert.equal(result.outcome, cancel ? 'cancelled' : 'denied', result.text);
			assert.equal(reviews.length, 1);
			assert.deepEqual(writes, []);
			assert.equal(await disk(), 'user\nold');
			assert.equal(store.groups.length, 0);
		});
	}

	test('a new dirty version requires another preview, remains unsaved and has only in-memory undo data', async () => {
		const saved = await tool.executeCall('write_file', { path: 'saved.txt', content: 'persisted' });
		assert.equal(saved.outcome, 'success', saved.text);
		await save('old\r\n');
		editor = { id: 'model-1', version: 1, value: '未保存1\r\nold\r\n', eol: '\r\n' };
		assert.match(await read(), /未保存1/);
		decide = async () => {
			if (reviews.length === 1) { editor = { id: 'model-1', version: 2, value: '未保存2\r\nold\r\n', eol: '\r\n' }; }
			return true;
		};
		const result = await tool.executeCall('edit_file', { ...edit, new_string: 'new\nline' });
		assert.equal(result.outcome, 'success', result.text);
		assert.equal(result.editorOnly, true);
		assert.deepEqual(reviews.map(r => [r.before, r.after, r.dirty]), [
			['未保存1\r\nold\r\n', '未保存1\r\nnew\r\nline\r\n', true],
			['未保存2\r\nold\r\n', '未保存2\r\nnew\r\nline\r\n', true],
		]);
		assert.deepEqual(applied, ['未保存2\r\nnew\r\nline\r\n']);
		assert.equal(editor.value, applied[0]);
		assert.deepEqual(writes, []);
		assert.equal(await disk(), 'old\r\n');
		assert.deepEqual(store.getAppliedHunksForFile(target.fsPath).map(h => h.editorModel), ['model-1']);
		await store.whenSaved();
		const serialized = await disk(URI.joinPath(root, '.ai-studio', 'diffs.json'));
		assert.doesNotMatch(serialized, /未保存|model-1|sample\.txt/);
		const restored = new MockDiffStore(files);
		try {
			await restored.initialize(root.fsPath);
			assert.deepEqual(restored.getAllAppliedHunks().map(h => h.modifiedText), ['persisted']);
		} finally { restored.dispose(); }
	});

	test('a child can edit only the approved working copy without reindexing the disk version', async () => {
		await save('old');
		editor = { id: 'child-editor', version: 1, value: 'draft\nold', eol: '\n' };
		decide = async () => true;
		await delegate('edit_file', edit);
		assert.deepEqual(reviews.map(r => [r.dirty, r.after]), [[true, 'draft\nnew']]);
		assert.deepEqual(applied, ['draft\nnew']);
		assert.equal(editor.value, 'draft\nnew');
		assert.deepEqual(writes, []);
		assert.equal(await disk(), 'old');
		assert.deepEqual(indexed, []);
		assert.equal(store.groups[0].chatMessageId, turn.requestId);
		assert.equal(store.groups[0].sessionId, turn.sessionId);
	});

	test('failure to register the approved change restores the preceding dirty snapshot', async () => {
		await save('old');
		editor = { id: 'restore', version: 1, value: 'draft\nold', eol: '\n' };
		decide = async () => true;
		store.addGroup = () => { throw new Error('Cannot register undo'); };
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'error', result.text);
		assert.deepEqual(applied, ['draft\nnew']);
		assert.equal(editor.value, 'draft\nold');
		assert.deepEqual(writes, []);
		assert.equal(await disk(), 'old');
	});

	test('reopening identical dirty text in a different model invalidates the prior decision', async () => {
		await save('old');
		editor = { id: 'first', version: 1, value: 'user\nold', eol: '\n' };
		decide = async () => {
			if (reviews.length > 1) { return false; }
			editor = { id: 'second', version: 1, value: 'user\nold', eol: '\n' };
			return true;
		};
		const result = await tool.executeCall('write_file', { path, content: 'new' });
		assert.equal(result.outcome, 'denied', result.text);
		assert.deepEqual(reviews.map(r => r.after), ['user\nnew', 'user\nnew']);
		assert.deepEqual(applied, []);
		assert.deepEqual(writes, []);
		assert.equal(editor.value, 'user\nold');
		assert.equal(await disk(), 'old');
		assert.equal(store.groups.length, 0);
	});

	test('typing during a disk review redirects only the newly approved proposal to the editor', async () => {
		await save('old');
		await read();
		await save('saved\nold');
		decide = async () => {
			if (reviews.length === 1) { editor = { id: 'opened', version: 1, value: 'saved\nold\ntyped', eol: '\n' }; }
			return true;
		};
		const result = await tool.executeCall('edit_file', edit);
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(reviews.map(r => [r.dirty, r.after]), [[false, 'saved\nnew'], [true, 'saved\nnew\ntyped']]);
		assert.deepEqual(applied, ['saved\nnew\ntyped']);
		assert.deepEqual(writes, []);
		assert.equal(await disk(), 'saved\nold');
	});

	test('retargeting the requested symlink during review denies the operation even if both files are authorized', async () => {
		const alias = URI.joinPath(root, 'alias.txt');
		const other = URI.joinPath(root, 'other.txt');
		let resolved = target;
		files.realpath = async uri => uri.toString() === alias.toString() ? resolved : uri;
		await save('old');
		await save('other', other);
		await read('alias.txt');
		await save('user\nold');
		decide = async () => { resolved = other; return true; };
		const result = await tool.executeCall('edit_file', { ...edit, path: 'alias.txt' });
		assert.equal(result.outcome, 'denied', result.text);
		assert.equal(reviews.length, 1);
		assert.equal(await disk(), 'user\nold');
		assert.equal(await disk(other), 'other');
		assert.deepEqual(writes, []);
		assert.equal(store.groups.length, 0);
	});
});
