/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-notebook-')));
const workspace = path.join(tmp, '实验记录');
const profile = path.join(tmp, 'profile');
const evidence = path.resolve('.build/ai-notebook');
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const modelId = 'notebook-fixture';
const report = {
	platform: process.platform, arch: process.arch, pass: false,
	fixture: 'Development workbench, built-in ipynb serializer, temporary notebooks and a synthetic loopback chat provider. No kernel is installed by this test.',
	checks: [], screenshots: [], requests: [], pageErrors: 0,
};

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const chart = '![图例](attachment:chart.png)';
const heading = '# 每月记录\n' + chart;
const revised = '# 每月用量\n' + chart;
const formula = 'sum([12, 15, 18])';
const note = '以工作日为单位。';
// Edits to previously single-line cells use the platform's model EOL.
// Keep the persisted fixture LF-only and compare the actual draft exactly.
const draft = '草稿校验词 NOTEBOOK_LOCAL_DRAFT' + os.EOL + note;
const correctedDraft = draft + os.EOL + '不含节假日。';
// A typed draft retains the editor's EOL until the user approves the
// proposal. NotebookEdit applies that exact LF-normalized preview.
const acceptedDraft = correctedDraft.replace(/\r\n?/g, '\n');
const inserted = 'days = [12, 15, 18]';
const lines = source => source.split(/(?<=\n)/);
const fixture = {
	nbformat: 4, nbformat_minor: 5,
	metadata: { language_info: { name: 'python' }, experiment: { label: 'DOCUMENT_METADATA_ONLY' } },
	cells: [
		{ cell_type: 'markdown', id: 'heading', source: lines(heading), metadata: { tags: ['header'] }, attachments: { 'chart.png': { 'image/png': image } } },
		{
			cell_type: 'code', id: 'total', source: [formula], metadata: { tags: ['calculation'], custom: { label: 'CELL_METADATA_ONLY' } },
			execution_count: 7, outputs: [
				{ output_type: 'stream', name: 'stdout', text: ['OUTPUT_ONLY\n'] },
				{ output_type: 'execute_result', execution_count: 7, data: { 'text/plain': ['45'] }, metadata: { format: 'days' } },
			],
		},
		{ cell_type: 'markdown', id: 'footnote', source: [note], metadata: { tags: ['note'] } },
	],
};
const original = JSON.stringify(fixture, null, 2) + '\n';
const empty = JSON.stringify({ ...fixture, cells: [] }, null, 2) + '\n';
const longSource = Array.from({ length: 100 }, (_, i) => 'day_' + (i + 1) + ' = ' + (i + 12)).join('\n');
const longBook = structuredClone(fixture);
longBook.cells[1].source = lines(longSource);
const longOriginal = JSON.stringify(longBook, null, 2) + '\n';
const files = {
	overview: '概览.ipynb', formula: '公式.ipynb', structure: '计算.ipynb', draft: '说明.ipynb',
	savedPair: '连续修改.ipynb', draftPair: '连续草稿.ipynb',
	draftDelete: '草稿删除.ipynb', recreated: '同位重建.ipynb', reordered: '重排.ipynb', conflict: '并发保存.ipynb', cancel: '取消.ipynb',
	long: '完整记录.ipynb', empty: '新笔记.ipynb',
};
const bytes = file => fs.readFile(path.join(workspace, file), 'utf8');
const titleUpdate = { operation: 'update', index: 0, before: heading, source: revised, cellKind: 'markdown' };
const formulaUpdate = { operation: 'update', index: 1, cellKind: 'code', before: formula, source: 'sum([12, 15, 18, 19])' };
const operations = { update: '更新', insert: '插入', delete: '删除' };
let app, page, driver, win, turn, failure;
let stage = 'setup';

function call(id, name, input) {
	return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] };
}

// No fixture IDs or versions are supplied to the model. The only way to
// address the target cell is with the identity returned by the real tool.
async function complete({ model, messages, stream, tools }) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	const available = new Set(tools.map(t => t.function.name));
	assert.ok(available.has('NotebookRead') && available.has('NotebookEdit'));
	const body = JSON.stringify(messages);
	for (const hidden of [image, 'OUTPUT_ONLY', 'CELL_METADATA_ONLY', 'DOCUMENT_METADATA_ONLY']) {
		assert.ok(!body.includes(hidden), 'Notebook output, metadata or attachments leaked to the model');
	}
	assert.ok(JSON.stringify(messages.findLast(m => m.role === 'user')?.content).includes(turn.prompt));
	const results = messages.filter(m => m.role === 'tool');
	assert.equal(results.length, turn.responses++);
	report.requests.push({ stage, results: results.map(r => r.tool_call_id) });
	const index = Math.floor(results.length / 2);
	const step = turn.steps[index];
	const last = results.at(-1);
	if (results.length % 2 === 0) {
		if (last) {
			const previous = turn.steps[index - 1];
			assert.equal(last.tool_call_id, 'edit' + (index - 1));
			if (previous.conflict) {
				assert.match(last.content, /版本|冲突|变化/);
				assert.match(last.content, /NotebookRead/);
			} else if (previous.reject) {
				assert.match(last.content, /已拒绝此次单元格修改/);
			} else {
				assert.ok(last.content.includes('已' + operations[previous.operation] + '单元格'), last.content);
				assert.ok(last.content.includes(turn.file));
				assert.match(last.content, /未执行单元格/);
				if (previous.dirty) { assert.match(last.content, /尚未保存/); }
			}
		}
		if (!step) { return { content: turn.reply }; }
		return call('read' + index, 'NotebookRead', { path: turn.file, offset: step.index, limit: 1 });
	}
	assert.equal(last.tool_call_id, 'read' + index);
	const data = JSON.parse(last.content);
	assert.equal(data.total, step.count ?? fixture.cells.length);
	assert.equal(data.dirty, !!step.dirty);
	assert.ok(Number.isSafeInteger(data.documentVersion));
	step.documentVersion = data.documentVersion;
	assert.ok(typeof data.version === 'string' && data.version);
	assert.notEqual(data.version, turn.previousVersion);
	turn.previousVersion = data.version;
	if (step.position === 'start') {
		assert.equal(data.total, 0);
		assert.deepEqual(data.cells, []);
		return call('edit' + index, 'NotebookEdit', {
			path: turn.file, version: data.version, operation: step.operation, position: 'start', cellKind: step.cellKind, source: step.source,
		});
	}
	assert.equal(data.cells.length, 1);
	const [cell] = data.cells;
	assert.equal(cell.index, step.index);
	assert.equal(cell.source, step.before);
	assert.equal(cell.cellKind, step.cellKind);
	assert.ok(typeof cell.cellId === 'string' && cell.cellId);
	if (step.reorder) {
		// Move the selected cell after reading, before returning the stale edit.
		await driver.evaluate(d => d.reorder());
	}
	if (step.recreate) {
		const identity = await driver.evaluate(d => d.recreate());
		assert.equal(identity.oldId, cell.cellId);
		assert.equal(identity.newId, cell.cellId);
		assert.notEqual(identity.oldHandle, identity.newHandle);
		assert.equal(identity.oldVersion, data.documentVersion);
		assert.ok(identity.newVersion > identity.oldVersion);
		report.recreatedCell = identity;
	}
	const args = { path: turn.file, version: data.version, operation: step.operation, cellId: cell.cellId };
	if (step.operation !== 'delete') { args.source = step.source; }
	if (step.operation === 'insert') {
		Object.assign(args, { position: 'before', cellKind: 'code', language: 'python' });
	}
	return call('edit' + index, 'NotebookEdit', args);
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.url, '/v1/chat/completions');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		const delta = await complete(JSON.parse(Buffer.concat(chunks).toString('utf8')));
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		res.writeHead(400).end();
	}
});

async function setup() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	for (const file of Object.values(files)) {
		await fs.writeFile(path.join(workspace, file), file === files.empty ? empty : file === files.long ? longOriginal : original);
	}
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'files.autoSave': 'off', 'security.workspace.trust.enabled': false,
		'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.enableExperiments': false,
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
}

const thread = () => page.locator('.studio-thread:visible');
const inspector = () => page.locator('.studio-inspector:visible');
const dialog = () => page.locator('dialog.studio-edit-review[open]');

async function capture(name) {
	await page.mouse.move(0, 0);
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css', animations: 'disabled' });
	report.screenshots.push(name + '.png');
}

async function resize(width, height) {
	await win.evaluate((window, size) => window.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
}

async function start() {
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	const origin = 'http://127.0.0.1:' + server.address().port;
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await thread().waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await resize(1250, 820);
	await win.evaluate(w => { w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 30000 });
	driver = await connect();
	assert.equal(await driver.evaluate(d => d.root), workbenchFsPath(workspace));
}

async function connect() {
	return page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [
			{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }, { IDiffStore },
			{ INotebookEditorModelResolverService }, { INotebookExecutionStateService }, { INotebookService },
			{ ICodeEditorService }, { EditorOptions }, { ITextModelService }, { IWorkspaceContextService }, { URI },
		] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
			'workbench/contrib/aiDiffApply/browser/diffStore', 'workbench/contrib/notebook/common/notebookEditorModelResolverService',
			'workbench/contrib/notebook/common/notebookExecutionStateService', 'workbench/contrib/notebook/common/notebookService',
			'editor/browser/services/codeEditorService', 'editor/common/config/editorOptions', 'editor/common/services/resolverService',
			'platform/workspace/common/workspace', 'base/common/uri',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const root = accessor.get(IWorkspaceContextService).getWorkspace().folders[0].uri;
			const agent = accessor.get(IAIAgentService), widgets = accessor.get(IChatWidgetService);
			const notebooks = accessor.get(INotebookEditorModelResolverService), service = accessor.get(INotebookService);
			const execution = accessor.get(INotebookExecutionStateService);
			const text = accessor.get(ITextModelService), editors = accessor.get(ICodeEditorService);
			const diffs = accessor.get(IDiffStore);
			const current = () => widgets.lastFocusedWidget?.viewModel?.model.getRequests().at(-1);
			const events = [];
			const listener = execution.onDidChangeExecution(event => events.push(event.type));
			const previews = [];
			const observer = new MutationObserver(records => {
				for (const record of records) {
					for (const node of record.addedNodes) {
						if (node instanceof Element && node.matches('dialog.studio-edit-review')) { previews.push(node.dataset.operation); }
					}
				}
			});
			observer.observe(window.document.body, { childList: true, subtree: true });
			let reference;
			const document = () => reference.object.notebook;
			return {
				root: root.fsPath,
				serializer: () => service.tryGetDataProviderSync('jupyter-notebook')?.extensionData.id.value,
				executions: () => events.length,
				previews: () => previews,
				input: () => widgets.lastFocusedWidget.getInput(),
				done: () => !agent.isRunning && !!current()?.response?.isComplete,
				changes: () => diffs.groups.filter(g => g.chatMessageId === current()?.id).flatMap(g => g.hunks.map(h => h.status)),
				journal: () => JSON.stringify({ steps: agent.steps, metadata: current()?.response?.result?.metadata }),
				saved: () => diffs.whenSaved(),
				visibleLines() {
					const editor = editors.listDiffEditors().find(d => d.getContainerDomNode().closest('dialog.studio-edit-review[open]')).getModifiedEditor();
					return { last: editor.getVisibleRanges().at(-1)?.endLineNumber, top: editor.getScrollTop() };
				},
				preview() {
					const diff = editors.listDiffEditors().find(d => d.getContainerDomNode().closest('dialog.studio-edit-review[open]'));
					return [diff.getOriginalEditor(), diff.getModifiedEditor()].map(e => ({
						source: e.getModel().getValue(), readOnly: e.getOption(EditorOptions.readOnly.id),
					}));
				},
				async resolve(file) {
					if (reference) { throw new Error('Previous notebook still held'); }
					reference = await notebooks.resolve(URI.joinPath(root, file), 'jupyter-notebook');
				},
				async type({ index, value }) {
					const ref = await text.createModelReference(document().cells[index].uri);
					try {
						const model = ref.object.textEditorModel;
						model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: value }], () => null);
						model.pushStackElement();
					} finally { ref.dispose(); }
				},
				reorder() {
					// CellEditType.Move is a TypeScript const enum.
					document().applyEdits([{ editType: 6, index: 0, length: 1, newIdx: 2 }], true, undefined, () => undefined, undefined, true);
				},
				recreate() {
					// Two distinct CellEditType.Replace operations, so even identical
					// source and persistent ID refer to a different live cell.
					const model = document();
					const cell = model.cells[0];
					const oldVersion = model.versionId, oldHandle = cell.handle, oldId = cell.metadata.id;
					const replacement = {
						cellKind: cell.cellKind, language: cell.language, mime: cell.mime, source: cell.getValue(),
						metadata: structuredClone(cell.metadata), outputs: [],
					};
					const replace = (count, cells) => model.applyEdits([{ editType: 1, index: 0, count, cells }], true, undefined, () => undefined, undefined, true);
					replace(1, []);
					if (model.cells.includes(cell)) { throw new Error('The original cell was not removed'); }
					replace(0, [replacement]);
					if (document() !== model || model.cells[0] === cell) { throw new Error('Expected one live notebook but two distinct cells'); }
					return { oldVersion, oldHandle, oldId, newVersion: model.versionId, newHandle: model.cells[0].handle, newId: model.cells[0].metadata.id };
				},
				state: () => ({
					dirty: reference.object.isDirty(),
					metadata: document().metadata,
					cells: document().cells.map(cell => ({
						id: cell.metadata.id, source: cell.getValue(), tags: cell.metadata.metadata.tags, attachments: cell.metadata.attachments,
						kind: cell.cellKind, language: cell.language, metadata: cell.metadata,
						count: cell.metadata.execution_count, executionOrder: cell.internalMetadata.executionOrder,
						outputs: cell.outputs.map(o => o.outputs.map(item => item.data.toString())),
						outputMetadata: cell.outputs.map(o => o.metadata), mimes: cell.outputs.map(o => o.outputs.map(item => item.mime)),
					})),
				}),
				save: () => reference.object.save(),
				async release() {
					if (reference?.object.isDirty()) { await reference.object.revert(); }
					reference?.dispose();
					reference = undefined;
				},
				async dispose() { listener.dispose(); observer.disconnect(); await this.release(); },
			};
		});
	});
}

async function begin(name, file, prompt, reply, ...steps) {
	stage = name;
	if (await inspector().isVisible()) {
		await inspector().locator('.studio-inspector-close').click();
		await inspector().waitFor({ state: 'hidden' });
	}
	if (turn) {
		await page.locator('.studio-new-button:visible').click();
		await thread().locator('.studio-welcome:visible').waitFor();
	}
	turn = { file, prompt, reply, steps, responses: 0 };
	await page.keyboard.press(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await page.keyboard.press(mod + '+a');
	await page.keyboard.insertText(prompt);
	await page.waitForFunction(([d, value]) => d.input() === value, [driver, prompt]);
	await page.keyboard.press('Enter');
}

async function finish() {
	await thread().locator('.interactive-response').getByText(turn.reply, { exact: false }).last().waitFor({ timeout: 30000 });
	await page.waitForFunction(d => d.done(), driver);
	if (failure) { throw failure; }
	assert.equal(turn.responses, 2 * turn.steps.length + 1);
	assert.equal(await dialog().count(), 0);
	assert.equal(await driver.evaluate(d => d.executions()), 0);
	const count = turn.steps.filter(s => !s.reject && !s.conflict).length;
	assert.deepEqual(await driver.evaluate(d => d.changes()), Array(count).fill('applied'));
	assert.doesNotMatch(await driver.evaluate(d => d.journal()), /NOTEBOOK_LOCAL_DRAFT|OUTPUT_ONLY|CELL_METADATA_ONLY/);
	if (!count) { assert.equal(await thread().locator('.studio-file-changes').count(), 0); }
}

const cellTitle = step => operations[step.operation] + '第 ' + (step.index + 1) + ' 格 · ' + (step.cellKind === 'markdown' ? 'Markdown' : '代码');
const cellChange = (changes, step) => changes.filter({ has: page.locator('.studio-inspector-cell').filter({ hasText: cellTitle(step) }) });

async function review(step, screenshot) {
	const box = dialog();
	await box.locator('.studio-edit-review-accept:enabled').waitFor({ timeout: 30000 });
	await box.locator('.studio-edit-review-reject:focus').waitFor();
	assert.equal(await box.getAttribute('data-operation'), step.operation);
	assert.equal(await box.getAttribute('data-dirty'), String(!!step.dirty));
	assert.equal(await box.locator('.studio-edit-review-name').innerText(), turn.file);
	assert.equal(await box.locator('.studio-edit-review-path').getAttribute('title'), workbenchFsPath(path.join(workspace, turn.file)));
	const label = box.locator('.studio-edit-review-cell');
	assert.ok((await label.innerText()).includes(cellTitle(step)));
	assert.ok((await label.innerText()).includes('文档版本 ' + step.documentVersion));
	assert.equal(await box.locator('.studio-edit-review-inline').count(), 0);
	if (step.position === 'start' && !step.source) {
		assert.equal(await box.locator('.monaco-diff-editor').count(), 0);
		await box.locator('.studio-edit-review-empty').filter({ hasText: '插入空白单元格' }).waitFor();
		assert.equal(await box.locator('.studio-edit-review-navigation').isVisible(), false);
	} else {
		assert.deepEqual(await driver.evaluate(d => d.preview()), [
			{ source: step.operation === 'insert' ? '' : step.before, readOnly: true },
			// The left model preserves the live cell's EOL. NotebookEdit
			// normalizes the proposed source to LF before diffing.
			{ source: step.operation === 'delete' ? '' : step.source.replace(/\r\n?/g, '\n'), readOnly: true },
		]);
	}
	assert.ok(await box.evaluate(node => [...node.querySelectorAll('button:not([hidden])')].every(button => {
		if (button.closest('.studio-edit-review-navigation[hidden]')) { return true; }
		const r = button.getBoundingClientRect();
		return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
	})), 'Clipped review buttons');
	if (!step.long) { assert.ok((await box.boundingBox()).height < 400, 'Short cell diff uses excessive height'); }
	if (screenshot) { await capture(screenshot); }
}

async function decide(accept) {
	const element = await dialog().elementHandle();
	if (accept) {
		await page.keyboard.press('Tab');
		await dialog().locator('.studio-edit-review-accept:focus').waitFor();
		await page.keyboard.press('Enter');
	} else { await page.keyboard.press('Escape'); }
	await element.waitForElementState('hidden');
	await element.dispose();
}

async function inspect(counts) {
	const summary = thread().locator('.studio-file-changes');
	await summary.locator('.studio-files-name').filter({ hasText: turn.file }).waitFor();
	assert.equal(await summary.locator('.studio-files-name').count(), 1);
	if (counts) {
		const diff = summary.locator('.studio-files-body .studio-files-diff');
		assert.deepEqual(await diff.locator('.studio-files-added, .studio-files-removed').allInnerTexts(), counts);
		assert.deepEqual(await summary.locator('.studio-files-total span').allTextContents(), counts);
		assert.match(await diff.getAttribute('aria-label'), /增加 1 行，删除 1 行/);
	}
	await summary.locator('.studio-files-review').press('Enter');
	await inspector().waitFor();
	const changes = inspector().locator('.studio-inspector-change');
	for (const step of turn.steps) {
		const change = cellChange(changes, step);
		await change.waitFor();
		assert.equal(await change.getAttribute('data-operation'), step.operation);
		assert.ok((await change.innerText()).includes('文档版本 ' + step.documentVersion));
	}
	assert.equal(await changes.count(), turn.steps.length);
	return changes;
}

async function undoTask(name) {
	const undo = inspector().locator('button.studio-inspector-undo-task:enabled');
	await undo.press('Enter');
	const warning = page.locator('.monaco-dialog-box:visible');
	await warning.getByText('覆盖并撤销', { exact: true }).waitFor();
	assert.ok((await warning.innerText()).includes(turn.file));
	assert.equal(await warning.locator(':focus').innerText(), '取消');
	if (turn.steps.some(s => s.dirty)) { assert.match(await warning.innerText(), /草稿/); }
	await capture(name);
	await warning.getByText('覆盖并撤销', { exact: true }).click();
	await warning.getByText('本次任务已撤销', { exact: true }).waitFor();
	await warning.getByText('好', { exact: true }).click();
	await undo.waitFor({ state: 'hidden' });
	assert.equal(await bytes(turn.file), original);
}

async function cleanUpdate() {
	await begin('markdown', files.overview, '把概览.ipynb 第一格的标题改成「每月用量」，保留图例。', '已更新第一格的标题。', titleUpdate);
	await review(titleUpdate, 'markdown-approval');
	assert.equal(await bytes(turn.file), original);
	await decide(true);
	await finish();
	report.serializer = await driver.evaluate(d => d.serializer());
	assert.equal(report.serializer, 'vscode.ipynb');
	const expected = structuredClone(fixture);
	expected.cells[0].source = lines(revised);
	assert.deepEqual(JSON.parse(await bytes(turn.file)), expected);
	const item = await inspect(['+1', '−1']);
	await capture('markdown-summary');
	const requests = report.requests.length;
	await item.getByRole('button', { name: '撤销', exact: true }).press('Enter');
	await item.getByText('已撤销', { exact: true }).waitFor();
	assert.deepEqual(JSON.parse(await bytes(turn.file)), fixture);
	assert.equal(report.requests.length, requests);
	report.checks.push('The built-in serializer resolved a notebook on demand. A one-cell, read-only Markdown preview was approved by keyboard. Only its source changed. Individual undo restored the notebook without another model request');
}

async function updateCode() {
	const step = { ...formulaUpdate };
	await begin('code', files.formula, '为公式.ipynb 的计算格加入第四个月用量，保留原有输出。', '已更新公式，未运行代码。', step);
	await review(step, 'update-code');
	assert.match(await dialog().locator('.studio-edit-review-description').innerText(), /保留原有输出，不运行代码/);
	assert.equal(await bytes(turn.file), original);
	await decide(true);
	await finish();
	const expected = structuredClone(fixture);
	expected.cells[1].source = [step.source];
	assert.deepEqual(JSON.parse(await bytes(turn.file)), expected);
	report.checks.push('Updating a code cell retained that cell’s old outputs, execution count, ID and metadata without executing the new formula');
}

async function structure() {
	const add = { operation: 'insert', index: 1, cellKind: 'code', before: formula, source: inserted };
	const remove = { operation: 'delete', index: 2, cellKind: 'code', before: formula, count: 4 };
	await begin('structure', files.structure, '在计算.ipynb 原代码格上方加入工作日列表，再移除原代码格。', '已插入列表并移除旧的计算格。', add, remove);
	await review(add, 'insert-code');
	assert.equal(await bytes(turn.file), original);
	await decide(true);
	await review(remove, 'delete-code');
	const middle = JSON.parse(await bytes(turn.file));
	assert.equal(middle.cells.length, 4);
	const [created] = middle.cells.splice(1, 1);
	assert.deepEqual(middle, fixture);
	assert.equal(created.cell_type, 'code');
	assert.deepEqual(created.source, [inserted]);
	assert.ok(created.id && !fixture.cells.some(cell => cell.id === created.id));
	assert.deepEqual(created.outputs, []);
	assert.equal(created.execution_count, null);
	await decide(true);
	await finish();
	const expected = structuredClone(fixture);
	expected.cells[1] = created;
	assert.deepEqual(JSON.parse(await bytes(turn.file)), expected);
	await inspect(['+1', '−1']);
	await capture('structure-summary');
	report.checks.push('Markdown update and separate insert/delete operations each showed +1 and −1 for the notebook in the file row, combined total and accessible label');
	await undoTask('structure-undo');
	report.checks.push('Inserting a new code cell retained old IDs, custom metadata, execution count, attachments and outputs. A fresh read addressed the shifted original. Deleting that one cell left its notebook intact. Whole-task undo restored the initial bytes');
}

async function expectDraft(value) {
	const state = await driver.evaluate(d => d.state());
	assert.equal(state.dirty, true);
	assert.deepEqual(state.cells.map(c => c.source), [heading, formula, value]);
	assert.deepEqual(state.cells.map(c => c.id), fixture.cells.map(c => c.id));
	assert.deepEqual(state.cells.map(c => c.tags), fixture.cells.map(c => c.metadata.tags));
	assert.deepEqual(state.cells[0].attachments, fixture.cells[0].attachments);
	assert.equal(state.cells[1].count, 7);
	assert.deepEqual(state.cells[1].outputs, [['OUTPUT_ONLY\n'], ['45']]);
}

async function dirtyUpdate() {
	await driver.evaluate((d, file) => d.resolve(file), files.draft);
	const type = value => driver.evaluate((d, input) => d.type(input), { index: 2, value });
	await type(draft);
	await expectDraft(draft);
	const step = { operation: 'update', index: 2, cellKind: 'markdown', before: draft, source: correctedDraft, dirty: true };
	await begin('draft', files.draft, '为说明.ipynb 的最后一格补充节假日说明，先不要保存。', '已更新编辑器中的说明。', step);
	await review(step, 'draft-approval');
	assert.equal(await dialog().locator('.studio-edit-review-accept').innerText(), '仅应用到编辑器');
	await expectDraft(draft);
	await decide(true);
	await finish();
	await expectDraft(acceptedDraft);
	assert.equal(await bytes(turn.file), original);
	const item = await inspect();
	await capture('draft-summary');
	await driver.evaluate(d => d.saved());
	const archive = await fs.readFile(path.join(workspace, '.ai-studio', 'diffs.json'), 'utf8');
	assert.doesNotMatch(archive, /NOTEBOOK_LOCAL_DRAFT|OUTPUT_ONLY|CELL_METADATA_ONLY/);
	assert.equal(await driver.evaluate(d => d.save()), true);
	const saved = structuredClone(fixture);
	saved.cells[2].source = lines(acceptedDraft);
	assert.deepEqual(JSON.parse(await bytes(turn.file)), saved);
	const persisted = await driver.evaluate(d => d.state());
	assert.equal(persisted.dirty, false);
	const unchanged = await watchNotebook(turn.file, await bytes(turn.file));
	const requests = report.requests.length;
	await item.getByRole('button', { name: '撤销', exact: true }).press('Enter');
	const notice = item.getByRole('alert');
	await notice.waitFor();
	assert.match(await notice.innerText(), /草稿已保存或关闭，无法单独撤销/);
	assert.deepEqual(await driver.evaluate(d => d.changes()), ['applied']);
	assert.deepEqual(await driver.evaluate(d => d.state()), persisted);
	assert.equal(report.requests.length, requests);
	await unchanged();
	await capture('draft-saved-conflict');
	report.checks.push('Manual save invalidated the draft-only undo. The inspector reported a version conflict and preserved the saved model, file bytes, timestamps and applied action');
	await type('用户后来输入的内容');
	await expectDraft('用户后来输入的内容');
	await undoTask('draft-undo');
	await expectDraft(draft);
	await driver.evaluate(d => d.release());
	report.checks.push('A dirty Markdown cell preview compared the unsaved source. Approval left disk unchanged and the review archive omitted draft text. Following a manual save and a newer draft, task undo recovered original bytes and original unsaved cells separately');
}

async function watchNotebook(file, expected = original) {
	const stat = async () => {
		const { ino, mtimeNs, ctimeNs } = await fs.stat(path.join(workspace, file), { bigint: true });
		return { ino, mtimeNs, ctimeNs };
	};
	const initial = await stat();
	return async () => {
		assert.equal(await bytes(file), expected);
		assert.deepEqual(await stat(), initial, 'A draft action modified the notebook on disk');
	};
}

async function dirtyDelete() {
	const file = files.draftDelete;
	const codeDraft = '# NOTEBOOK_LOCAL_DRAFT' + os.EOL + formula;
	const unchanged = await watchNotebook(file);
	await driver.evaluate((d, name) => d.resolve(name), file);
	const saved = await driver.evaluate(d => d.state());
	assert.equal(saved.cells[1].count, 7);
	assert.equal(saved.cells[1].executionOrder, 7);
	await driver.evaluate((d, value) => d.type({ index: 2, value }), draft);
	await driver.evaluate((d, value) => d.type({ index: 1, value }), codeDraft);
	// The bundled ipynb extension clears its execution_count metadata after
	// manual source edits. Capture the actual draft after that event settles.
	await page.waitForFunction(d => d.state().cells[1].count === null, driver);
	const before = await driver.evaluate(d => d.state());
	assert.equal(before.dirty, true);
	const [title, code, footnote] = before.cells;
	assert.equal(code.kind, 2); // CellKind.Code
	assert.equal(code.id, 'total');
	assert.equal(code.source, codeDraft);
	assert.equal(code.count, null);
	assert.equal(code.executionOrder, 7);
	assert.deepEqual(code.metadata.metadata, fixture.cells[1].metadata);
	assert.deepEqual(code.outputs, [['OUTPUT_ONLY\n'], ['45']]);
	assert.equal(footnote.source, draft);
	assert.deepEqual(title.attachments, fixture.cells[0].attachments);
	const step = { operation: 'delete', index: 1, cellKind: 'code', before: codeDraft, dirty: true };
	await begin('draft-delete', file, '从草稿删除.ipynb 中移除第二格，保留其他未保存修改。', '已在编辑器中移除第二格。', step);
	await review(step, 'draft-delete');
	assert.equal(await dialog().locator('.studio-edit-review-accept').innerText(), '仅应用到编辑器');
	assert.match(await dialog().locator('.studio-edit-review-description').innerText(), /输出和元数据/);
	assert.deepEqual(await driver.evaluate(d => d.state()), before);
	await unchanged();
	await decide(true);
	await finish();
	assert.deepEqual(await driver.evaluate(d => d.state()), { ...before, cells: [title, footnote] });
	await unchanged();
	const item = await inspect();
	const requests = report.requests.length;
	await item.getByRole('button', { name: '撤销', exact: true }).press('Enter');
	await item.getByText('已撤销', { exact: true }).waitFor();
	assert.deepEqual(await driver.evaluate(d => d.state()), before);
	assert.equal(report.requests.length, requests);
	await unchanged();
	await capture('draft-delete-undone');
	await driver.evaluate(d => d.release());
	await unchanged();
	report.checks.push('Individual undo of an unsaved code-cell deletion restored the cell type, language, original draft source, ID, output data and metadata, execution count and adjacent drafts. Disk bytes, identity and modification times stayed unchanged');
}

async function undoPair(dirty) {
	const file = dirty ? files.draftPair : files.savedPair;
	const name = dirty ? 'draft-pair' : 'saved-pair';
	const unchanged = dirty ? await watchNotebook(file) : undefined;
	await driver.evaluate((d, input) => d.resolve(input), file);
	if (dirty) {
		await driver.evaluate((d, value) => d.type({ index: 2, value }), draft);
		await expectDraft(draft);
	}
	const baseline = await driver.evaluate(d => d.state());
	assert.equal(baseline.dirty, dirty);
	assert.equal(baseline.cells[1].count, 7);
	assert.equal(baseline.cells[1].executionOrder, 7);
	assert.deepEqual(baseline.cells[1].outputs, [['OUTPUT_ONLY\n'], ['45']]);
	assert.deepEqual(baseline.cells.map(c => c.source), [heading, formula, dirty ? draft : note]);
	const code = { ...formulaUpdate, dirty };
	const title = { ...titleUpdate, dirty };
	const check = async (expectedCode, expectedTitle) => {
		const model = structuredClone(baseline);
		model.cells[0].source = expectedTitle;
		model.cells[1].source = expectedCode;
		assert.deepEqual(await driver.evaluate(d => d.state()), model);
		if (unchanged) {
			await unchanged();
		} else {
			const disk = structuredClone(fixture);
			disk.cells[0].source = lines(expectedTitle);
			disk.cells[1].source = lines(expectedCode);
			assert.deepEqual(JSON.parse(await bytes(file)), disk);
		}
	};
	await begin(name, file, '先为' + file + ' 的公式加入第四个月用量，再把首格标题改为「每月用量」。', '公式和标题均已修改。', code, title);
	await review(code);
	await check(formula, heading);
	await decide(true);
	await review(title);
	await check(code.source, heading);
	const firstBytes = await bytes(file);
	await decide(true);
	await finish();
	await check(code.source, revised);
	const changes = await inspect();
	const requests = report.requests.length;
	const undo = async step => {
		const item = cellChange(changes, step);
		await item.getByRole('button', { name: '撤销', exact: true }).press('Enter');
		await item.getByText('已撤销', { exact: true }).waitFor();
		assert.equal(report.requests.length, requests);
	};
	await undo(title);
	assert.deepEqual(await driver.evaluate(d => d.changes()), ['applied', 'rejected']);
	await check(code.source, heading);
	assert.equal(await bytes(file), firstBytes);
	await capture(name + '-one-undone');
	await undo(code);
	assert.deepEqual(await driver.evaluate(d => d.changes()), ['rejected', 'rejected']);
	await check(formula, heading);
	assert.equal(await bytes(file), original);
	await capture(name + '-both-undone');
	await driver.evaluate(d => d.release());
	if (unchanged) { await unchanged(); }
	report.checks.push(dirty
		? 'Two consecutive editor-only updates and two individual undos retained the original unsaved footnote, dirty state, outputs, execution count and execution order. Disk bytes and file timestamps never changed'
		: 'Undoing the second and then first saved cell updates restored both prior file versions byte for byte. The live notebook kept the original output data, execution count, cell metadata and attachments throughout');
}

async function staleRequests() {
	await driver.evaluate((d, file) => d.resolve(file), files.reordered);
	await begin('reordered', files.reordered, '核对重排.ipynb 的标题并修改。', '单元格顺序已变化，请重新读取。', { ...titleUpdate, reorder: true, conflict: true });
	await finish();
	const state = await driver.evaluate(d => d.state());
	assert.equal(state.dirty, true);
	assert.deepEqual(state.cells.map(c => c.id), ['total', 'footnote', 'heading']);
	assert.deepEqual(state.cells.map(c => c.source), [formula, note, heading]);
	assert.equal(await bytes(turn.file), original);
	await driver.evaluate(d => d.release());
	report.checks.push('A live notebook move after NotebookRead invalidated the old edit. The original cell, the new occupant and the saved notebook were untouched');

	await driver.evaluate((d, file) => d.resolve(file), files.recreated);
	await driver.evaluate((d, value) => d.type({ index: 2, value }), draft);
	const before = await driver.evaluate(d => d.state());
	assert.equal(before.dirty, true);
	const previews = await driver.evaluate(d => d.previews());
	assert.ok(previews.includes('update'), 'Expected the observer to see prior review dialogs');
	await begin('recreated', files.recreated, '核对同位重建.ipynb 第一格的标题并修改。', '目标单元格已被替换，请重新读取。',
		{ ...titleUpdate, recreate: true, conflict: true, dirty: true });
	await finish();
	assert.deepEqual(await driver.evaluate(d => d.previews()), previews, 'A stale edit opened a new approval');
	assert.deepEqual(await driver.evaluate(d => d.state()), before);
	assert.equal(await bytes(turn.file), original);
	await driver.evaluate(d => d.release());
	report.checks.push('Deleting and recreating a cell at its old index with identical source and persistent ID in one dirty notebook changed the live handle and document version. No approval opened for the stale edit');

	const step = { ...titleUpdate, conflict: true };
	await begin('concurrent-save', files.conflict, '更新并发保存.ipynb 的标题。', '文件已被其他编辑器保存，请重新读取。', step);
	await review(step);
	const changed = original.replace(note, '其他编辑器刚刚保存的内容');
	await fs.writeFile(path.join(workspace, turn.file), changed);
	await decide(true);
	await finish();
	assert.equal(await bytes(turn.file), changed);
	report.checks.push('Another save during preview invalidated approval and the new disk version survived with no applied hunk');
}

async function cancel() {
	await page.locator('.studio-theme-button[data-target-theme=dark]:not([aria-busy])').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	const step = { ...formulaUpdate, reject: true };
	await begin('cancel', files.cancel, '预览取消.ipynb 中求和公式的修改。', '已取消修改。', step);
	await dialog().waitFor();
	await resize(600, 530);
	await page.locator('dialog.studio-edit-review[data-layout=inline]').waitFor();
	await review(step, 'dark-600');
	await decide(false);
	await finish();
	assert.equal(await bytes(turn.file), original);
	report.checks.push('A narrow, dark code preview kept controls on screen. Escape rejected the edit without changing file bytes or creating a change receipt');
}

async function longCell() {
	// Change both ends so the initial reveal is at the top. The last change
	// must be reachable through an actual wheel gesture inside the diff.
	const source = longSource.replace('day_1 = 12', 'day_1 = 14').replace('day_100 = 111', 'day_100 = 120');
	const step = { operation: 'update', index: 1, cellKind: 'code', before: longSource, source, long: true, reject: true };
	await begin('long', files.long, '预览完整记录.ipynb 的首尾两处用量调整。', '已拒绝本次修改。', step);
	await review(step);
	const before = await driver.evaluate(d => d.visibleLines());
	assert.ok(before.last < 100);
	const diff = dialog().locator('.studio-edit-review-diff');
	const bounds = await diff.boundingBox();
	await page.mouse.move(bounds.x + bounds.width * 0.75, bounds.y + bounds.height / 2);
	// On macOS Monaco can normalize a single large wheel event to one tick.
	for (let tick = 0; tick < 60 && (await driver.evaluate(d => d.visibleLines())).last < 100; tick++) {
		await page.mouse.wheel(0, 480);
	}
	await page.waitForFunction(d => d.visibleLines().last === 100, driver);
	const after = await driver.evaluate(d => d.visibleLines());
	assert.ok(after.top > before.top);
	await diff.locator('.view-line').filter({ hasText: /day_100\s*=\s*120/ }).first().waitFor();
	await review(step, 'long-last-line');
	await dialog().locator('.studio-edit-review-reject').click();
	await finish();
	assert.equal(await bytes(turn.file), longOriginal);
	report.scroll = { before, after };
	report.checks.push('Wheel scrolling reached the last change in a 100-line code diff. Approval controls remained visible and rejecting the proposal preserved every byte');
}

async function emptyNotebook() {
	const step = { operation: 'insert', position: 'start', index: 0, count: 0, cellKind: 'markdown', source: '' };
	await begin('empty', files.empty, '为新笔记.ipynb 插入一个空白 Markdown 单元格。', '已插入首个空白单元格。', step);
	await review(step, 'empty-first-cell');
	assert.equal(await bytes(turn.file), empty);
	await decide(true);
	await finish();
	const saved = JSON.parse(await bytes(turn.file));
	assert.equal(saved.cells.length, 1);
	assert.ok(saved.cells[0].id);
	assert.deepEqual(saved, { ...fixture, cells: [{ id: saved.cells[0].id, cell_type: 'markdown', metadata: {}, source: [] }] });
	const item = await inspect();
	await item.locator('.studio-inspector-fragment').filter({ hasText: '空白单元格' }).waitFor();
	await capture('empty-structure');
	const requests = report.requests.length;
	await item.getByRole('button', { name: '撤销', exact: true }).press('Enter');
	await item.getByText('已撤销', { exact: true }).waitFor();
	assert.equal(await bytes(turn.file), empty);
	assert.equal(report.requests.length, requests);
	report.checks.push('An empty notebook accepted a blank Markdown cell at start without a fabricated text diff or an anchor ID. Individual undo restored the original zero-cell notebook byte for byte');
}

try {
	await setup();
	await start();
	await cleanUpdate();
	await updateCode();
	await structure();
	await dirtyUpdate();
	await dirtyDelete();
	await undoPair(false);
	await undoPair(true);
	await staleRequests();
	await longCell();
	await emptyNotebook();
	await cancel();
	if (failure) { throw failure; }
	report.executionEvents = await driver.evaluate(d => d.executions());
	assert.equal(report.executionEvents, 0);
	report.checks.push('No notebook or cell execution event fired during reads, reviews, edits, saves, reordering, cancellation or undo');
	assert.equal(report.pageErrors, 0);
	report.pass = true;
	console.log(JSON.stringify(report));
} catch (error) {
	report.failure = stage;
	if (page && !page.isClosed()) { await capture('failure').catch(() => {}); }
	throw failure ?? error;
} finally {
	await driver?.evaluate(d => d.dispose()).catch(() => {});
	await driver?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true });
}
