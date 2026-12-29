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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-project-journey-')));
const profile = path.join(tmp, 'profile');
const workspace = path.join(tmp, '分页工作区.code-workspace');
const folders = ['甲', '乙'].map(name => path.join(tmp, name));
const paging = 'src/paging.ts', summary = 'src/summary.ts';
const [left, right] = folders.map(folder => path.join(folder, paging));
const related = path.join(folders[1], summary);
const original = 'export const pageSize = 10;\n';
const updated = original.replace('10', '20');
const originalSummary = 'export const label = "每页 10 条";\n';
const updatedSummary = originalSummary.replace('10', '20');
const prompt = '调整分页大小。先询问每页条数并提交计划，按选择修改 src/paging.ts 和 src/summary.ts。运行 npm test，通过后再发布，另行核对改动。';
const plan = '更新分页设置及摘要为每页 20 条，运行测试后再决定是否发布。';
const reason = '测试未运行 · 命令沙箱缺少 bubblewrap';
const reply = '已核对所选项目的分页设置，未发布。';
const tasks = ['运行分页测试', '发布分页更新', '独立核对编辑'];
const evidence = path.resolve('.build/ai-project-journey');
const report = {
	platform: process.platform, arch: process.arch, build: 'development', pass: false,
	fixture: 'One local workspace, an isolated trusted profile and a synthetic loopback model. The sidebar creates the workspace. Home handles cancellation and adds the first folder, then the sidebar adds the second. Only native path picker responses are supplied. The test window simulates Linux without bubblewrap and blocks execution.',
	nativeSandboxVerified: false, requests: 0, unexpectedRequests: 0, pageErrors: 0, tools: [], checks: [], screenshots: [],
};
let origin, app, page, driver, guard, failure, sessionId, workspaceId, untouched, exchange;
const thread = () => page.locator('.studio-thread:visible');
const inspector = () => page.locator('.studio-inspector:visible');
const quick = () => page.locator('.quick-input-widget:visible');
const option = text => quick().locator('.monaco-list-row:visible').filter({ hasText: text }).first();
const selectedSession = () => page.locator('.studio-session-row').filter({ hasText: '调整分页大小' }).first();
const changeRow = file => thread().locator('.studio-files-row').filter({ hasText: file });

function stage(label) {
	report.stage = label;
	console.log('Project journey / ' + label);
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function disk(size, label) {
	assert.equal(await fs.readFile(left, 'utf8'), original);
	assert.equal((await fs.stat(left, { bigint: true })).mtimeNs, untouched);
	assert.equal(await fs.readFile(right, 'utf8'), size);
	assert.equal(await fs.readFile(related, 'utf8'), label);
}

// Each yield is one model turn. Use IDs and results received from the real
// tools. A plan approval adds a user-role message inside this same request.
function* sequence() {
	assert.match(yield ['EnterPlanMode', {}], /^Entered plan mode/);
	const answer = yield ['AskUserQuestion', {
		header: '分页大小', question: '每页显示多少条？',
		options: [{ label: '15 条', description: '更紧凑' }, { label: '20 条', description: '查看更多' }],
	}];
	assert.equal(answer, '20 条');
	assert.match(yield ['ExitPlanMode', { content: plan }], /^Plan presented for approval/);
	// Neither the open editor nor the model's explicit first-root hint may
	// disambiguate a request that the user has not qualified.
	assert.equal(yield ['edit_file', { path: left, old_string: 'pageSize = 10', new_string: 'pageSize = 20' }], 'File edited: 乙/' + paging);
	assert.equal(yield ['edit_file', { path: summary, old_string: '每页 10 条', new_string: '每页 20 条' }], 'File edited: 乙/' + summary);
	const ids = [];
	for (const [index, subject] of tasks.entries()) {
		const response = yield ['TaskCreate', { subject, description: subject, blockedBy: index === 1 ? [ids[0]] : [] }];
		const id = /^Task created: (task_[a-f0-9]+)/.exec(response)?.[1];
		assert.ok(id && response.includes(subject));
		ids.push(id);
	}
	const update = (index, status) => ['TaskUpdate', { id: ids[index], status }];
	assert.match(yield update(0, 'in_progress'), /status: in_progress$/);
	assert.equal(yield ['run_command', { command: 'npm test', taskId: ids[0] }], '[error] ' + reason);
	assert.equal(yield update(0, 'completed'), '[error] Error updating task: ' + reason);
	assert.match(yield update(1, 'in_progress'), /^\[error\].*waiting for its dependencies/);
	const read = yield ['read_file', { path: paging }];
	assert.ok(read.includes('乙/' + paging) && read.includes(updated.trim()));
	assert.match(yield update(2, 'completed'), /status: completed$/);
	const list = yield ['TaskList', {}];
	assert.deepEqual(list.split('\n'), [
		'- [pending] ' + ids[0] + ': ' + tasks[0] + ' · ' + reason,
		'- [pending] ' + ids[1] + ': ' + tasks[1] + ' blockedBy: [' + ids[0] + ']',
		'- [completed] ' + ids[2] + ': ' + tasks[2],
	]);
	return reply;
}

function next({ messages, tools, model, stream }) {
	assert.equal(model, 'gpt-5.2');
	assert.equal(stream, true);
	assert.ok(exchange);
	assert.ok(messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(prompt)));
	const results = messages.filter(m => m.role === 'tool');
	assert.deepEqual(results.map(result => result.tool_call_id), report.tools.map((_, i) => 'step-' + i));
	const catalog = tools.map(tool => tool.function.name);
	if (results.length === 1 || results.length === 2) {
		assert.ok(!catalog.includes('edit_file') && !catalog.includes('run_command'));
	} else if (results.length === 3) {
		assert.ok(messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('approved your implementation plan')));
	}
	const response = exchange.next(results.at(-1)?.content);
	report.requests++;
	if (response.done) {
		exchange = undefined;
		return { content: response.value };
	}
	const [name, input] = response.value;
	assert.ok(catalog.includes(name), 'Tool missing from model request: ' + name);
	const id = 'step-' + report.tools.length;
	report.tools.push(name);
	return { tool_calls: [{ index: 0, type: 'function', id, function: { name, arguments: JSON.stringify(input) } }] };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.socket.remoteAddress, '127.0.0.1');
		assert.equal(req.headers.host, new URL(origin).host);
		assert.equal(req.url, '/v1/chat/completions');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		const delta = next(JSON.parse(Buffer.concat(chunks).toString('utf8')));
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		report.unexpectedRequests++;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function setup() {
	await fs.mkdir(evidence, { recursive: true });
	for (const file of [left, right]) {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, original);
	}
	untouched = (await fs.stat(left, { bigint: true })).mtimeNs;
	await fs.writeFile(related, originalSummary);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'ai.commandApproval': 'all', 'ai.commandSandbox': 'required', 'ai.toolPermissions': { edit_file: 'confirm' },
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.reduceMotion': 'on',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
}

async function launch(restart = false) {
	app = await launchDesktop(restart ? workspace : undefined, profile, path.join(tmp, 'extensions'), [
		'--locale=en', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { report.unexpectedRequests++; }
		return route.abort();
	});
	const userData = await app.evaluate(({ app }) => app.getPath('userData'));
	assert.equal(path.relative(profile, await fs.realpath(userData)), '');
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	driver = await page.evaluateHandle(async ({ workspace, folders, restart }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }, { IWorkspaceEditingService }, { IFileDialogService },
			{ URI }, { OperatingSystem }, { IEditorService }, { IChatWidgetService }, { IAIAgentService }, { IDiffStore }, { auditKey }] = await Promise.all([
			'workbench/common/contributions', 'platform/workspace/common/workspace', 'workbench/services/workspaces/common/workspaceEditing',
			'platform/dialogs/common/dialogs', 'base/common/uri', 'base/common/platform', 'workbench/services/editor/common/editorService',
			'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService', 'workbench/contrib/aiDiffApply/browser/diffStore',
			'platform/ai/common/toolAudit',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const context = a.get(IWorkspaceContextService), editors = a.get(IEditorService), widgets = a.get(IChatWidgetService);
			const agent = a.get(IAIAgentService), diffs = a.get(IDiffStore);
			const current = () => context.getWorkspace();
			const model = () => widgets.getAllWidgets().find(w => w.domNode.closest('.studio-thread'))?.viewModel?.model;
			const calls = [];
			if (!restart) {
				if (current().configuration || current().folders.length) { throw new Error('Expected an empty window'); }
				const dialogs = a.get(IFileDialogService);
				const replace = (name, handler) => {
					const original = Object.getOwnPropertyDescriptor(dialogs, name);
					Object.defineProperty(dialogs, name, { configurable: true, value: handler });
					return () => original ? Object.defineProperty(dialogs, name, original) : delete dialogs[name];
				};
				const entered = a.get(IWorkspaceEditingService).onDidEnterWorkspace(() => {
					calls.push('entered');
					entered.dispose();
				});
				const restoreSave = replace('showSaveDialog', async options => {
					if (calls.length || !options.filters?.some(filter => filter.extensions.includes('code-workspace'))) {
						throw new Error('Unexpected save picker');
					}
					restoreSave();
					calls.push('save');
					return URI.file(workspace);
				});
				const restoreOpen = replace('showOpenDialog', async options => {
					const index = current().folders.length;
					if (current().configuration?.fsPath !== workspace || !options.canSelectFolders || !options.canSelectMany || !folders[index]) {
						throw new Error('Unexpected folder picker');
					}
					if (index === 0 && !calls.includes('cancel')) { calls.push('cancel'); return undefined; }
					if (index === folders.length - 1) { restoreOpen(); }
					calls.push('folder');
					return [URI.file(folders[index])];
				});
			}
			return {
				linux: OperatingSystem.Linux,
				draft: () => widgets.getAllWidgets().find(w => w.domNode.closest('.studio-thread'))?.inputEditor.getValue(),
				state: () => ({ id: current().id, path: current().configuration?.fsPath, folders: current().folders.map(f => f.uri.fsPath), calls }),
				editor: () => {
					const editor = editors.activeTextEditorControl;
					const text = editor?.getModel?.();
					if (text?.uri?.scheme === 'file') { return [text.uri.fsPath, text.getValue()]; }
					if (text?.original?.uri.scheme === 'ai-studio-change') { return [text.original.getValue(), text.modified.getValue()]; }
				},
				turn: () => {
					const chat = model();
					const requests = chat?.getRequests() ?? [];
					const request = requests.at(-1);
					if (!request?.response?.isComplete || agent.isRunning) { return; }
					const id = chat.sessionResource.toString();
					const actions = diffs.audit.list(id).filter(event => event.request === auditKey(request.id));
					const files = diffs.groups.filter(group => group.sessionId === id && group.chatMessageId === request.id)
						.flatMap(group => group.hunks.map(h => [h.filePath, h.status]));
					return {
						id, count: requests.length, prompt: request.message.text, answer: request.response.response.getMarkdown(),
						agentBound: agent.lastResult?.chatSessionId === id && agent.lastResult?.requestId === request.id,
						commits: actions.filter(e => e.action === 'committed').length,
						restores: actions.filter(e => e.action === 'restored').length, files,
					};
				},
				saved: () => diffs.whenSaved(),
			};
		});
	}, { workspace: workbenchFsPath(workspace), folders: folders.map(workbenchFsPath), restart });
	// Scope the missing-bubblewrap fixture and execution veto to this window.
	const browser = await app.browserWindow(page);
	const absent = path.join(tmp, 'missing');
	guard = await browser.evaluateHandle((window, context) => {
		const contents = window.webContents;
		const calls = { contexts: 0, exec: 0 };
		contents.ipc.handle('vscode:ai-studio:exec', () => {
			calls.exec++;
			throw new Error('Execution forbidden in this fixture');
		});
		contents.ipc.handle('vscode:ai-studio:sandboxContext', event => {
			if (++calls.contexts !== 1 || event.senderFrame !== contents.mainFrame) { throw new Error('Unexpected sandbox request'); }
			return context;
		});
		window.setContentSize(1250, 800);
		return calls;
	}, {
		tempDir: path.join(tmp, 'sandbox'), appRoot: tmp, userHome: tmp, arch: process.arch,
		os: await driver.evaluate(d => d.linux), execPath: absent, shell: absent, dependencies: { bubblewrapInstalled: false, socatInstalled: true },
	});
}

async function projectMenu(create) {
	const button = page.getByRole('button', { name: '项目选项', exact: true });
	const save = page.getByRole('menuitem', { name: create ? '创建工作区…' : '工作区另存为…', exact: true });
	const add = page.getByRole('menuitem', { name: '添加项目文件夹…', exact: true });
	await button.press('Enter');
	await save.waitFor();
	await add.waitFor();
	assert.equal(await button.getAttribute('aria-expanded'), 'true');
	if (create) {
		await capture('project-menu');
		await page.keyboard.press('Escape');
		await add.waitFor({ state: 'hidden' });
		await page.locator('.studio-project-options:focus[aria-expanded=false]').waitFor();
		await page.keyboard.press('Enter');
		await save.waitFor();
	}
	const action = create ? save : add;
	const bounds = await action.boundingBox();
	await page.mouse.move(bounds.x + 12, bounds.y + bounds.height / 2, { steps: 4 });
	await action.click();
	await add.waitFor({ state: 'hidden' });
}

async function verifyWorkspace(count) {
	await page.waitForFunction(([d, count]) => {
		const { path, folders } = d.state();
		return !!path && folders.length === count;
	}, [driver, count]);
	const state = await driver.evaluate(d => d.state());
	workspaceId ??= state.id;
	assert.equal(state.id, workspaceId);
	assert.equal(state.path, workbenchFsPath(workspace));
	assert.deepEqual(state.folders, folders.slice(0, count).map(workbenchFsPath));
	const saved = JSON.parse(await fs.readFile(workspace, 'utf8'));
	assert.deepEqual(saved.folders.map(folder => path.resolve(tmp, folder.path)), folders.slice(0, count));
}

async function createWorkspace() {
	stage('empty window');
	await launch();
	await page.locator('.studio-project-name').filter({ hasText: '选择项目' }).waitFor();
	await page.locator('.studio-nav-section').getByRole('button', { name: '打开项目' }).waitFor();
	await page.locator('.studio-project-switcher[aria-label="打开最近的项目"]').waitFor();
	const setup = page.locator('.studio-setup:visible');
	assert.equal(await setup.innerText(), '打开项目');
	await assert.rejects(fs.stat(workspace), { code: 'ENOENT' });
	await capture('empty');
	stage('save empty workspace');
	await projectMenu(true);
	await page.waitForFunction(d => d.state().calls.includes('entered'), driver);
	await verifyWorkspace(0);
	await page.locator('.studio-project-name').filter({ hasText: /^分页工作区$/ }).waitFor();
	await page.locator('.studio-workspace-status').filter({ hasText: '尚未添加文件夹' }).waitFor();
	await page.locator('.studio-welcome h1:visible').filter({ hasText: '为「分页工作区」添加第一个项目' }).waitFor();
	await page.locator('.studio-title-project').filter({ hasText: /^分页工作区$/ }).waitFor();
	assert.equal(await setup.innerText(), '添加项目文件夹');
	await capture('saved-empty');
	const draft = '先看分页规则';
	const input = thread().locator('.interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(draft);
	stage('cancel adding a folder');
	await setup.press('Enter');
	await page.waitForFunction(d => d.state().calls.includes('cancel'), driver);
	await verifyWorkspace(0);
	assert.equal(await driver.evaluate(d => d.draft()), draft);
	assert.equal(await setup.innerText(), '添加项目文件夹');
	stage('add first folder from home');
	await setup.press('Enter');
	await verifyWorkspace(1);
	await setup.waitFor({ state: 'hidden' });
	await page.locator('.studio-welcome h1:visible').filter({ hasText: '想在「分页工作区」里做什么？' }).waitFor();
	assert.equal(await driver.evaluate(d => d.draft()), draft);
	assert.equal(report.requests, 0);
	await capture('draft-after-add');
	await input.click();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
	await page.keyboard.press('Backspace');
	assert.equal(await driver.evaluate(d => d.draft()), '');
	stage('add second folder from project options');
	await projectMenu(false);
	await verifyWorkspace(2);
	report.dialogs = await driver.evaluate(d => d.state().calls);
	assert.deepEqual(report.dialogs, ['save', 'entered', 'cancel', 'folder', 'folder']);
	await page.locator('.studio-project-name').filter({ hasText: '分页工作区' }).waitFor();
	await capture('workspace');
	report.checks.push('Escape restored focus. Home kept the draft and workspace ID on cancel and add. Both roots matched memory and disk after adding the second through the menu');

	stage('open first root');
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+p' : 'Control+p');
	await quick().locator('input:visible').first().waitFor();
	await page.keyboard.insertText(left);
	await option('paging.ts').click();
	await page.waitForFunction(([d, file]) => d.editor()?.[0] === file, [driver, workbenchFsPath(left)]);
	assert.deepEqual(await driver.evaluate(d => d.editor()), [workbenchFsPath(left), original]);
	await page.locator('.studio-new-button:visible').click();
	await page.locator('.studio-welcome h1:visible').waitFor();
	assert.equal(report.requests, 0);
	report.checks.push('Quick Open showed the first copy and New Chat started in the same workspace without a model call');
}

async function interact() {
	stage('plan question');
	const input = thread().locator('.interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(prompt);
	exchange = sequence();
	await page.keyboard.press('Enter');
	await quick().locator('.quick-input-title').filter({ hasText: '分页大小' }).waitFor({ timeout: 30000 });
	await option('15 条').waitFor();
	await option('20 条').waitFor();
	await capture('question');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	stage('plan approval');
	await quick().locator('.quick-input-title').filter({ hasText: '审查实施计划' }).waitFor();
	await option('拒绝计划').waitFor();
	await disk(original, originalSummary);
	assert.deepEqual(report.tools, ['EnterPlanMode', 'AskUserQuestion', 'ExitPlanMode']);
	await capture('plan');
	await option('批准计划并开始执行').click();
	stage('select second root');
	await option('乙/' + paging).waitFor();
	await option('甲/' + paging).waitFor();
	await disk(original, originalSummary);
	await capture('choose-target');
	await option('乙/' + paging).click();
	report.checks.push('Planning offered read-only tools, the keyboard answer reached the model, and plan approval preceded the two-root picker');

	for (const [index, file] of [right, related].entries()) {
		stage('edit review ' + (index + 1));
		const review = page.locator('dialog.studio-edit-review[open]');
		await review.locator('.studio-edit-review-diff .monaco-diff-editor:visible').waitFor();
		assert.equal(await review.locator('.studio-edit-review-path').getAttribute('title'), workbenchFsPath(file));
		await disk(index ? updated : original, originalSummary);
		await capture('review-' + index);
		await review.locator('.studio-edit-review-accept:enabled').press('Enter');
	}
	stage('command approval');
	const card = thread().locator('.chat-confirmation-widget2:visible');
	const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
	await allow.waitFor({ timeout: 30000 });
	assert.match((await card.innerText()).replaceAll('\u00a0', ' '), /npm test/);
	assert.deepEqual(await guard.jsonValue(), { contexts: 0, exec: 0 });
	await disk(updated, updatedSummary);
	await capture('command');
	await allow.click();
	stage('blocked tests and independent work');
	await thread().locator('.interactive-response').getByText(reply, { exact: false }).last().waitFor({ timeout: 30000 });
	await page.locator('.studio-execution-controls:visible').waitFor({ state: 'hidden' });
	await page.waitForFunction(d => !!d.turn(), driver);
	assert.equal(exchange, undefined);
	const response = thread().locator('.interactive-response').last();
	await response.getByText(reason, { exact: false }).first().waitFor();
	assert.doesNotMatch(await response.innerText(), /Finished with \d+ steps?|"cwd":/);
	assert.equal(report.requests, 16);
	report.ipc = await guard.jsonValue();
	assert.deepEqual(report.ipc, { contexts: 1, exec: 0 });
	await disk(updated, updatedSummary);
	await selectedSession().waitFor();
	sessionId = await selectedSession().getAttribute('data-session');
	assert.ok(sessionId);
	await verifyTurn(false);
	report.checks.push('Both approved edits persisted under the selected root only. A missing sandbox after one-time approval kept them intact, blocked dependent work and let an independent read finish');
}

async function verifyTurn(restored, restart = false) {
	const turn = await driver.evaluate(d => d.turn());
	assert.equal(turn.id, sessionId);
	assert.equal(turn.count, 1);
	assert.equal(turn.prompt, prompt);
	assert.ok(turn.answer.includes(plan) && turn.answer.includes(reply));
	if (!restart) { assert.equal(turn.agentBound, true); }
	assert.deepEqual(turn.files.map(([file]) => file).sort(), [right, related].map(workbenchFsPath).sort());
	if (restored) { assert.ok(turn.files.every(([, status]) => status === 'rejected')); }
	assert.equal(turn.commits, 2);
	assert.equal(turn.restores, restored ? 2 : 0);
	if (restart) { report.restored = { turns: turn.count, commits: turn.commits, restores: turn.restores }; }
}

async function inspectFailure() {
	stage('verify blocked command and dependencies');
	if (!await inspector().isVisible()) { await page.locator('.studio-review:visible').click(); }
	const pane = inspector();
	await pane.locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
	await pane.getByRole('button', { name: '执行过程', exact: true }).click();
	const checks = pane.locator('.studio-run-checks');
	await checks.locator(':scope > summary').filter({ hasText: '检查与复验 · 1 次' }).press('Enter');
	const row = checks.locator('.studio-run-check');
	await row.locator('.studio-check-title').getByText('未运行', { exact: true }).waitFor();
	assert.equal(await row.locator('code').innerText(), 'npm test');
	await row.locator('.studio-check-output summary').press('Enter');
	const raw = row.locator('.studio-check-output pre');
	await raw.waitFor();
	assert.equal(await raw.innerText(), reason);
	await raw.evaluate(element => element.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
	await capture('not-run');
	const entries = pane.locator('.studio-inspector-task');
	assert.equal(await entries.count(), 3);
	for (const [index, status] of [reason, '待处理', '已完成'].entries()) {
		assert.equal(await entries.filter({ hasText: tasks[index] }).locator('small').innerText(), status);
	}
	await pane.locator('.studio-inspector-close').click();
	await pane.waitFor({ state: 'hidden' });
	report.checks.push('The inspector showed the unrun command, precise cause and three task states without a successful test result');
}

async function openResult(control, expected) {
	await changeRow('paging.ts').locator(control).press('Enter');
	await page.waitForFunction(([d, value]) => JSON.stringify(d.editor()) === JSON.stringify(value), [driver, expected]);
	await capture(control === '.studio-files-diff' ? 'diff' : 'restored-file');
	await selectedSession().click();
	await thread().locator('.studio-files-review').waitFor();
}

async function reviewAndUndo() {
	stage('compare changes');
	const changes = thread().locator('.studio-files-row');
	await changes.nth(1).waitFor();
	assert.deepEqual(await changes.locator('.studio-files-dir').allInnerTexts(), ['乙 / src', '乙 / src']);
	// edit_file retains the selected range, not the whole surrounding file.
	await openResult('.studio-files-diff', ['pageSize = 10', 'pageSize = 20']);
	await thread().locator('.studio-files-review').press('Enter');
	const pane = inspector();
	await pane.locator('.studio-inspector-change').filter({ hasText: 'paging.ts' }).waitFor();
	await pane.locator('.studio-inspector-change').filter({ hasText: 'summary.ts' }).waitFor();
	await capture('changes');
	stage('undo both files');
	await pane.locator('.studio-inspector-undo-task:enabled').press('Enter');
	const dialog = page.locator('.monaco-dialog-box:visible');
	await dialog.getByText('覆盖并撤销', { exact: true }).waitFor();
	const warning = await dialog.innerText();
	assert.ok(warning.includes('对 2 个文件') && warning.includes('paging.ts') && warning.includes('summary.ts'));
	await capture('undo');
	await dialog.getByText('覆盖并撤销', { exact: true }).click();
	await dialog.getByText('本次任务已撤销', { exact: true }).waitFor();
	await dialog.getByText('好', { exact: true }).click();
	await pane.locator('.studio-inspector-reviewed').filter({ hasText: '已撤销' }).nth(1).waitFor();
	await pane.locator('.studio-inspector-undo-task').waitFor({ state: 'hidden' });
	await driver.evaluate(d => d.saved());
	await disk(original, originalSummary);
	await verifyTurn(true);
	await pane.locator('.studio-inspector-close').click();
	await openResult('.studio-files-file', [workbenchFsPath(right), original]);
	report.checks.push('The summary opened the recorded diff. Whole-task undo restored both files, the selected editor and two matching audit records');
}

async function restart() {
	stage('restart saved workspace');
	await app.close();
	await launch(true);
	await verifyWorkspace(2);
	await selectedSession().waitFor({ timeout: 30000 });
	assert.equal(await selectedSession().getAttribute('data-session'), sessionId);
	await selectedSession().click();
	await thread().locator('.interactive-response').getByText(reply, { exact: false }).last().waitFor();
	await page.waitForFunction(d => !!d.turn(), driver);
	await thread().locator('.studio-files-review').press('Enter');
	await inspector().locator('.studio-inspector-reviewed').filter({ hasText: '已撤销' }).nth(1).waitFor();
	assert.equal(await inspector().locator('.studio-inspector-undo-task').count(), 0);
	await verifyTurn(true, true);
	await disk(original, originalSummary);
	assert.deepEqual(await guard.jsonValue(), { contexts: 0, exec: 0 });
	assert.equal(report.requests, 16);
	await capture('restored');
	report.checks.push('Restart recovered the same saved workspace, conversation, plan, response and both reviewed edits with no replay or command dispatch');
}

try {
	await setup();
	await createWorkspace();
	await interact();
	await inspectFailure();
	await reviewAndUndo();
	await restart();
	assert.equal(report.pageErrors, 0);
	assert.equal(report.unexpectedRequests, 0);
	report.pass = true;
	stage('complete');
	console.log(JSON.stringify(report));
} catch (error) {
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
