/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { isEqualOrParent } from '../../../src/vs/base/common/resources.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { Selection } from '../../../src/vs/editor/common/core/selection.js';
import { EditorType } from '../../../src/vs/editor/common/editorCommon.js';
import type { IDiffEditor, ICodeEditor } from '../../../src/vs/editor/browser/editorBrowser.js';
import type { ITextModel } from '../../../src/vs/editor/common/model.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { ConversationMemory } from '../../../src/vs/platform/ai/common/conversationMemory.js';
import { inputDocumentIdentity, inputModelIdentity, InputRecorder } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { UserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { StudioEditorContext } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/studioEditorContext.js';
import type { IEditorService } from '../../../src/vs/workbench/services/editor/common/editorService.js';
import { createAgentDeps, MockFileService } from './helpers/testMocks.js';

suite('Desktop chat context', () => {
	function createContext(deps: ReturnType<typeof createAgentDeps>, activeTextEditorControl?: IEditorService['activeTextEditorControl']) {
		const editor = new StudioEditorContext(upcastPartial<IEditorService>({ activeTextEditorControl }));
		return new AIContextService(editor, deps.fileService, deps.logService, deps.workspaceContextService,
			new UserMemoryStore(deps.fileService, deps.logService));
	}

	test('excludes read-only agent diff snapshots when continuing a task from comparison', () => {
		const deps = createAgentDeps();
		const snapshot = upcastPartial<ITextModel>({ uri: URI.from({ scheme: 'ai-studio-change', path: '/file.ts' }) });
		const modifiedEditor = upcastPartial<ICodeEditor>({ getModel: () => snapshot });
		const diff = upcastPartial<IDiffEditor>({ getEditorType: () => EditorType.IDiffEditor, getModifiedEditor: () => modifiedEditor });
		const context = createContext(deps, diff);
		try { assert.deepEqual(context.getEditorContext(), { filePath: '', languageId: '', line: 0, column: 0, selection: '' }); }
		finally { context.dispose(); }
	});

	test('a backwards selection preserves the cursor and records only the delivered range across CRLF lines', async () => {
		const deps = createAgentDeps();
		const uri = URI.joinPath(deps.workspaceContextService.getWorkspace().folders[0].uri, 'parser.ts');
		const prefix = '甲'.repeat(194) + '\r\n😀乙丙';
		const full = prefix + 'UNSENT';
		const model = createTextModel('head\r\n  ' + full, null, {}, uri);
		const selection = new Selection(3, model.getLineMaxColumn(3), 2, 3);
		const control = upcastPartial<ICodeEditor>({
			getEditorType: () => EditorType.ICodeEditor, getModel: () => model, getSelection: () => selection,
		});
		const context = createContext(deps, control);
		try {
			assert.deepEqual(context.getEditorContext(), { filePath: uri.fsPath, languageId: model.getLanguageId(), line: 2, column: 3, selection: full });
			const inputRecorder = new InputRecorder('session', 'request');
			const messages = await context.buildContext({ instruction: 'Read this', inputRecorder, memory: new ConversationMemory(), topK: 1 });
			const prompt = String(messages[0].content);
			assert.ok(prompt.includes('Cursor: line 2, col 3\nSelection: ' + prefix + '\n'));
			assert.ok(!prompt.includes('UNSENT'));
			const source = inputRecorder.data.sources.find(item => item.kind === 'editor');
			assert.equal(source?.treatment, 'truncated');
			assert.equal(source?.version, model.getVersionId());
			assert.equal(source?.model, inputModelIdentity(model.id));
			assert.equal(source?.identity, inputDocumentIdentity(uri, {
				startLineNumber: 2, startColumn: 3, endLineNumber: 3, endColumn: 5,
			}));
		} finally {
			context.dispose();
			model.dispose();
		}
	});

	test('a clipped selection never splits CRLF or a surrogate pair at the 200-unit boundary', async () => {
		for (const boundary of ['\r\n', '🌱']) {
			const deps = createAgentDeps();
			const uri = URI.joinPath(deps.workspaceContextService.getWorkspace().folders[0].uri, 'active.ts');
			const prefix = 'a'.repeat(199);
			const model = createTextModel(prefix + boundary + 'TAIL', null, {}, uri);
			const last = model.getLineCount();
			const control = upcastPartial<ICodeEditor>({
				getEditorType: () => EditorType.ICodeEditor, getModel: () => model,
				getSelection: () => new Selection(1, 1, last, model.getLineMaxColumn(last)),
			});
			const context = createContext(deps, control);
			try {
				const inputRecorder = new InputRecorder('session', 'request');
				const messages = await context.buildContext({ instruction: 'Inspect', inputRecorder, memory: new ConversationMemory(), topK: 1 });
				const prompt = String(messages[0].content);
				assert.ok(prompt.isWellFormed() && prompt.includes('Selection: ' + prefix + '\n') && !prompt.includes('TAIL'));
				assert.equal(inputRecorder.data.sources.find(item => item.kind === 'editor')?.identity,
					inputDocumentIdentity(uri, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 200 }));
			} finally { context.dispose(); model.dispose(); }
		}
	});

	test('sensitive local selections never enter the prompt or its list of sources', async () => {
		const deps = createAgentDeps();
		const uri = URI.joinPath(deps.workspaceContextService.getWorkspace().folders[0].uri, '.env');
		const model = createTextModel('SENSITIVE_SELECTION', null, {}, uri);
		const control = upcastPartial<ICodeEditor>({
			getEditorType: () => EditorType.ICodeEditor, getModel: () => model, getSelection: () => new Selection(1, 1, 1, model.getLineMaxColumn(1)),
		});
		const context = createContext(deps, control);
		try {
			const inputRecorder = new InputRecorder('session', 'request');
			const messages = await context.buildContext({ instruction: 'Read this', inputRecorder, memory: new ConversationMemory(), topK: 1 });
			assert.ok(!String(messages[0].content).includes('SENSITIVE_SELECTION'));
			assert.ok(!inputRecorder.data.sources.some(item => item.kind === 'editor'));
		} finally {
			context.dispose();
			model.dispose();
		}
	});

	test('includes project rules without a Node process global in the renderer', async () => {
		const deps = createAgentDeps();
		const fileService = deps.fileService;
		assert.ok(fileService instanceof MockFileService);
		fileService.setFile('/tmp/test-workspace/CLAUDE.md', 'Sandbox project rule');
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process')!;
		Object.defineProperty(globalThis, 'process', { configurable: true, value: undefined });
		try {
			const context = createContext(deps);
			try {
				const messages = await context.buildContext({ instruction: 'Hello', memory: new ConversationMemory(), topK: 1 });
				assert.match(String(messages[0].content), /Sandbox project rule/);
				assert.deepEqual(messages.at(-1), { role: 'user', content: 'Hello' });
			} finally {
				context.dispose();
			}
		} finally {
			Object.defineProperty(globalThis, 'process', descriptor);
		}
	});

	test('the selected folder owns the template, rule links, editor selection and instructions inherited by delegates', async () => {
		const deps = createAgentDeps();
		const [other] = deps.workspaceContextService.getWorkspace().folders;
		const root = URI.file('/tmp/selected');
		const folder = new WorkspaceFolder({ uri: root, name: 'selected', index: 1 });
		deps.workspaceContextService.getWorkspace = () => ({ id: 'multi', folders: [other, folder] });
		const target = URI.joinPath(root, 'src/file.ts');
		const configUri = URI.joinPath(root, '.ai-studio/config.json');
		const rules = URI.joinPath(root, 'src/AGENTS.md');
		await deps.fileService.writeFile(URI.joinPath(other.uri, 'AGENTS.md'), VSBuffer.fromString('WRONG_PROJECT'));
		await deps.fileService.writeFile(rules, VSBuffer.fromString('LINE_ONE\r\nLINE_TWO\r\n'));
		const model = createTextModel('LOCAL_SELECTION', null, {}, target);
		const control = upcastPartial<ICodeEditor>({
			getEditorType: () => EditorType.ICodeEditor, getModel: () => model, getSelection: () => new Selection(1, 1, 1, model.getLineMaxColumn(1)),
		});
		const context = createContext(deps, control);
		try {
			const recorder = new InputRecorder('session', 'turn');
			const blocks: string[] = [];
			const project = { root, target, trusted: true, configUri, configDisk: 124, promptTemplate: 'SELECTED_TEMPLATE' };
			const messages = await context.buildContext({ instruction: 'MY_REQUEST', project, onInstructions: (block, scope) => { assert.equal(scope, 'project'); blocks.push(block); }, inputRecorder: recorder, memory: new ConversationMemory(), topK: 1 });
			assert.equal(blocks.length, 1);
			assert.match(blocks[0], /SELECTED_TEMPLATE[\s\S]*LINE_ONE\r\nLINE_TWO/);
			assert.doesNotMatch(blocks[0], /LOCAL_SELECTION|MY_REQUEST|WRONG_PROJECT/);
			const system = String(messages[0].content);
			assert.ok(system.includes(blocks[0]));
			assert.match(system, /LOCAL_SELECTION/);
			assert.doesNotMatch(system, /WRONG_PROJECT/);
			assert.deepEqual(recorder.data.sources.map(source => source.kind), ['rules', 'rules', 'editor']);
			assert.equal(recorder.data.sources[0].disk, 124);
			assert.equal(recorder.data.sources[1].disk, hash([rules.toString(), (await deps.fileService.stat(rules)).etag]));
			assert.equal(recorder.data.sources[0].identity, inputDocumentIdentity(configUri, { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }));
			assert.equal(recorder.data.sources[1].identity, inputDocumentIdentity(rules, { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 9 }));
			assert.doesNotMatch(JSON.stringify(recorder.data), /SELECTED_TEMPLATE|LOCAL_SELECTION|LINE_ONE|MY_REQUEST/);
		} finally {
			context.dispose();
			model.dispose();
			deps.fileService.dispose();
		}
	});

	test('an absent, changed or restricted scope omits automatic project inputs and never reads a foreign selection', async () => {
		const deps = createAgentDeps();
		await deps.configurationService.updateValue('ai.slashCommands', { injected: { prompt: 'WORKSPACE_TEMPLATE' } });
		const inspect = deps.configurationService.inspect.bind(deps.configurationService);
		deps.configurationService.inspect = <T>(key: string) => {
			const value = inspect<T>(key);
			return { ...value, workspaceValue: value.userValue, userValue: undefined, userLocalValue: undefined };
		};
		const [parent] = deps.workspaceContextService.getWorkspace().folders;
		const root = parent.uri;
		const nested = new WorkspaceFolder({ uri: URI.joinPath(root, 'nested'), name: 'nested', index: 1 });
		const configUri = URI.joinPath(root, '.ai-studio/config.json');
		const folders = [parent, nested];
		deps.workspaceContextService.getWorkspace = () => ({ id: 'multi', folders });
		deps.workspaceContextService.getWorkspaceFolder = uri => folders.findLast(folder => isEqualOrParent(uri, folder.uri)) ?? null;
		await deps.fileService.writeFile(URI.joinPath(root, 'AGENTS.md'), VSBuffer.fromString('PARENT_RULE'));
		await deps.fileService.writeFile(URI.joinPath(nested.uri, 'AGENTS.md'), VSBuffer.fromString('NESTED_RULE'));
		const model = createTextModel('PRIVATE', null, {}, URI.joinPath(nested.uri, 'other.ts'));
		const control = upcastPartial<ICodeEditor>({
			getEditorType: () => EditorType.ICodeEditor, getModel: () => model, getSelection: () => assert.fail('the other selection must not be read'),
		});
		const context = createContext(deps, control);
		try {
			const base = { instruction: 'check', memory: new ConversationMemory(), topK: 1 };
			for (const scope of [{ trusted: true }, { trusted: false, root }, { trusted: true, root: URI.file('/removed') }]) {
				const inputRecorder = new InputRecorder('session', 'turn');
				const blocks: string[] = [];
				const project = { ...scope, configUri, promptTemplate: 'OLD_TEMPLATE' };
				const messages = await context.buildContext({ ...base, project, inputRecorder, onInstructions: (block, scope) => { assert.equal(scope, undefined); blocks.push(block); } });
				assert.deepEqual(blocks, ['']);
				assert.doesNotMatch(String(messages[0].content), /PARENT_RULE|NESTED_RULE|OLD_TEMPLATE|WORKSPACE_TEMPLATE|PRIVATE/);
				assert.equal(inputRecorder.data.sources.length, 0);
			}
			const recorder = new InputRecorder('session', 'turn');
			const messages = await context.buildContext({
				...base, inputRecorder: recorder, project: { trusted: true, root, target: model.uri },
			});
			assert.match(String(messages[0].content), /PARENT_RULE/);
			assert.doesNotMatch(String(messages[0].content), /NESTED_RULE|WORKSPACE_TEMPLATE|PRIVATE/);
			assert.deepEqual(recorder.data.sources.map(source => source.kind), ['rules']);
		} finally {
			context.dispose();
			model.dispose();
			deps.fileService.dispose();
		}
	});

	test('a linked folder that owns part of the physical root excludes its editor and subdirectory instructions', async () => {
		const deps = createAgentDeps();
		const [parent] = deps.workspaceContextService.getWorkspace().folders;
		const root = parent.uri;
		const alias = new WorkspaceFolder({ uri: URI.file('/alias'), name: 'alias', index: 1 });
		deps.workspaceContextService.getWorkspace = () => ({ id: 'multi', folders: [parent, alias] });
		const child = URI.joinPath(root, 'subproject');
		const target = URI.joinPath(child, 'file.ts');
		deps.fileService.realpath = async uri => uri.path === alias.uri.path ? child : uri;
		await deps.fileService.writeFile(URI.joinPath(child, 'AGENTS.md'), VSBuffer.fromString('CHILD_RULE'));
		const model = createTextModel('OTHER_EDITOR', null, {}, target);
		const control = upcastPartial<ICodeEditor>({
			getEditorType: () => EditorType.ICodeEditor, getModel: () => model, getSelection: () => new Selection(1, 1, 1, model.getLineMaxColumn(1)),
		});
		const context = createContext(deps, control);
		try {
			const inputRecorder = new InputRecorder('session', 'turn');
			const messages = await context.buildContext({
				instruction: 'check', inputRecorder, memory: new ConversationMemory(), topK: 1, project: { trusted: true, root, target },
			});
			assert.doesNotMatch(String(messages[0].content), /CHILD_RULE|OTHER_EDITOR/);
			assert.equal(inputRecorder.data.sources.length, 0);
		} finally {
			context.dispose();
			model.dispose();
			deps.fileService.dispose();
		}
	});
});
