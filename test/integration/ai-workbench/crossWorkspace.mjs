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
import { mixedOrder, mixedTurns, verifyMixed } from './mixedSessionSources.mjs';
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-session-cross-')));
const profile = path.join(tmp, 'profile');
const local = path.join(tmp, '甲');
const foreign = path.join(tmp, '乙');
const relative = 'src/parser.ts';
const parser = root => path.join(root, relative);
const original = 'export const pageSize = 10; // local\n';
const changed = original.replace('10', '20');
const untouched = 'export const pageSize = 10; // foreign\n';
const restart = process.argv.includes('--restart');
const mixed = process.argv.includes('--mixed');
assert.ok(!mixed || !restart);
const evidence = path.resolve('.build', mixed ? 'ai-session-cross-mixed' : restart ? 'ai-session-cross-restart' : 'ai-session-cross');
const modelId = 'gpt-5.2';
const command = 'echo studio-result';
const title = '同名进度记录';
const fragment = '乙选区 MID-B-459';
const turns = {
	...mixedTurns,
	local: [title, '甲的编号 LOCAL-317。'],
	foreign: [title, '左侧 LEFT-B-684，' + fragment + '，右侧 RIGHT-B-172。'],
	whole: ['核对外部记录', '已核对引用的首轮记录。'],
	append: ['追加问题 NEXT-B-864', '新增答复 EXTRA-B-923。'],
	reuse: ['请再次核对最新记录。', '已核对两轮记录。'],
	plain: ['先回答一个无关问题。', '本轮没有引用资料。'],
	excerpt: ['只核对指定片段', '已核对所选文字。'],
	reread: ['继续核对原有选区。', '原有选区已复核。'],
	edit: ['请把当前项目 src/parser.ts 的 pageSize 从 10 修改为 20，再运行 echo studio-result。', '已结束当前项目的操作。'],
};
const markers = ['LOCAL-317', 'LEFT-B-684', 'MID-B-459', 'RIGHT-B-172', 'NEXT-B-864', 'EXTRA-B-923'];
const calls = [
	{ id: 'local_edit', name: 'edit_file', args: { path: relative, old_string: 'pageSize = 10', new_string: 'pageSize = 20' } },
	{ id: 'local_check', name: 'run_command', args: { command } },
];
const report = {
	platform: process.platform, arch: process.arch, modelId, passed: false,
	fixture: mixed ? 'Two temporary windows, nested whole and partial references, synthetic loopback replies, source deletion and restart'
		: restart ? 'Two temporary single-folder windows, persisted profile, synthetic loopback replies, source close and deletion'
		: 'Two temporary single-folder windows in one development profile, synthetic loopback replies, real workbench tools',
	requests: [], screenshots: [], checks: [], layout: [], unexpectedRequests: 0, pageErrors: 0,
};
let app, home, peer, origin, pending, failure, originalTime, peerWorkspace;

function content(message) {
	return typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('');
}

function verifyMaterial(stage, messages, input) {
	const full = stage === 'whole' || stage === 'reuse';
	const piece = stage === 'excerpt' || stage === 'edit' || stage === 'reread';
	const payload = JSON.stringify(messages);
	const counts = markers.map(marker => payload.split(marker).length - 1);
	const expected = full ? [0, 1, 1, 1, Number(stage === 'reuse'), Number(stage === 'reuse')]
		: [0, 0, Number(piece), 0, 0, 0];
	assert.deepEqual(counts, expected, 'Wrong workspace, stale data or expanded range during ' + stage);
	const ranges = [...input.matchAll(/【资料 (\d+) · 消息 (\d+) · (提问|回答) · \[(\d+),(\d+)\)】\n/g)];
	const values = full ? [...turns.foreign, ...(stage === 'reuse' ? turns.append : [])] : piece ? [fragment] : [];
	assert.equal(ranges.length, values.length);
	assert.equal((payload.match(/【资料 /g) ?? []).length, values.length, 'Old source reappeared outside this request');
	const expectedBody = ranges.map((range, index) => {
		const start = piece ? turns.foreign[1].indexOf(fragment) : 0;
		assert.equal(range[1], '1');
		assert.equal(Number(range[2]), index + 1);
		assert.equal(range[3], piece || index % 2 ? '回答' : '提问');
		assert.equal(Number(range[4]), start);
		assert.equal(Number(range[5]), start + values[index].length);
		return range[0] + values[index];
	});
	assert.ok(input.endsWith(expectedBody.join('\n\n')), 'Unexpected quoted bytes during ' + stage);
	if (!full) { assert.ok(!payload.includes(title), 'Unselected source question reached the provider'); }
	return { markerCounts: counts, intervals: ranges.map(range => [+range[2], +range[4], +range[5]]) };
}

async function checkFiles(expected) {
	assert.deepEqual(await fs.readFile(parser(local)), Buffer.from(expected));
	assert.deepEqual(await fs.readFile(parser(foreign)), Buffer.from(untouched));
	assert.equal((await fs.stat(parser(foreign), { bigint: true })).mtimeNs, originalTime);
}

async function respond({ messages, tools, model, stream }) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	assert.ok(pending, 'Unexpected completion outside a send');
	const { stage } = pending;
	const lastUser = messages.findLastIndex(message => message.role === 'user');
	const input = content(messages[lastUser]);
	assert.ok(input.includes(turns[stage][0]), 'Missing expected user prompt during ' + stage);
	const results = messages.slice(lastUser).filter(message => message.role === 'tool');
	const request = { stage };
	if (mixed) {
		Object.assign(request, verifyMixed(stage, messages, input, turns, fragment));
	} else if (!['local', 'foreign', 'append'].includes(stage)) {
		Object.assign(request, verifyMaterial(stage, messages, input));
	} else {
		assert.ok(!JSON.stringify(messages).includes(stage === 'local' ? markers[1] : markers[0]));
	}
	report.requests.push(request);
	if (stage === 'edit') {
		const index = pending.step++;
		assert.ok(index <= calls.length);
		assert.deepEqual(results.map(message => message.tool_call_id), calls.slice(0, index).map(call => call.id));
		if (index) { assert.equal(results[0].content, 'File edited: ' + relative); }
		await checkFiles(index ? changed : original);
		if (index < calls.length) {
			const { id, name, args } = calls[index];
			assert.ok(tools.some(tool => tool.function.name === name));
			request.tool = name;
			return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
		}
		// A successful echo alone cannot establish the working directory.
		// The desktop command result and recorded cwd are checked below.
		request.echo = results[1].content.trim() === 'studio-result';
	} else { assert.equal(results.length, 0); }
	pending = undefined;
	return { content: turns[stage][1] };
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
		for await (const data of req) { chunks.push(data); }
		const delta = await respond(JSON.parse(Buffer.concat(chunks).toString('utf8')));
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

async function activate(page) {
	const win = await app.browserWindow(page);
	try { await win.evaluate(window => { window.show(); window.focus(); }); }
	finally { await win.dispose(); }
	await page.bringToFront();
}

async function prepareWindow(page, root, restoring) {
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { report.unexpectedRequests++; }
		return route.abort();
	});
	await page.locator(restoring ? '.studio-new-button:visible' : '.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	const win = await app.browserWindow(page);
	try { await win.evaluate(window => window.setContentSize(1260, 860)); }
	finally { await win.dispose(); }
	await page.locator('.studio-session-navigation:visible').waitFor();
	await page.locator('.monaco-workbench.studio-basic .studio-theme-button:visible').waitFor();
	await page.locator('.studio-welcome:visible, .studio-thread .interactive-response:visible').first().waitFor();
	return page.evaluate(async root => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'platform/workspace/common/workspace', 'base/common/uri'].map(name => import(base + name + '.js')));
		const { folders, id } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IWorkspaceContextService).getWorkspace());
		if (folders.length !== 1 || folders[0].uri.toString() !== URI.file(root).toString()) { throw new Error('Unexpected fixture workspace'); }
		return id;
	}, root);
}

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	for (const root of [local, foreign]) {
		await fs.mkdir(path.join(root, 'src'), { recursive: true });
		await fs.writeFile(parser(root), root === local ? original : untouched, { flag: 'wx' });
	}
	originalTime = (await fs.stat(parser(foreign), { bigint: true })).mtimeNs;
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 32768 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.commandSandbox': 'required', 'ai.commandApproval': 'all', 'ai.index.enabled': false,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false,
		'typescript.validate.enable': false, 'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on',
		...(restart && { 'window.restoreWindows': 'none' }),
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
	await launchWindows();
	report.checks.push('Two separate single-folder workspaces in the same temporary profile');
}

async function checkLayout(page, stage) {
	const state = await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService }, { IWorkbenchLayoutService }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration', 'workbench/services/layout/browser/layoutService'].map(name => import(base + name + '.js')));
		const { config, layout } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			config: a.get(IConfigurationService), layout: a.get(IWorkbenchLayoutService),
		}));
		await layout.whenRestored;
		const rendered = selector => !!document.querySelector(selector)?.getBoundingClientRect().width;
		const options = ['workbench.activityBar.location', 'workbench.statusBar.visible', 'window.commandCenter', 'workbench.layoutControl.enabled'];
		return {
			basic: !!document.querySelector('.monaco-workbench.studio-basic'), advanced: config.getValue('aiStudio.advancedMode'),
			values: options.map(k => config.getValue(k)), memory: options.map(k => config.inspect(k).memoryValue ?? null),
			activity: rendered('.part.activitybar'), status: rendered('.part.statusbar'), center: rendered('.command-center'),
		};
	});
	report.layout.push({ stage, ...state });
	assert.equal(state.basic, true);
	assert.equal(state.advanced, false);
	assert.deepEqual(state.values, ['hidden', false, false, false]);
	assert.deepEqual(state.memory, state.values);
	assert.deepEqual([state.activity, state.status, state.center], [false, false, false]);
}

async function launchWindows(restoring = false, withPeer = true) {
	app = await launchDesktop(local, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	home = await app.firstWindow();
	const homeWorkspace = await prepareWindow(home, local, restoring);
	await checkLayout(home, 'original');
	if (!withPeer) {
		assert.equal(app.windows().length, 1);
		return;
	}
	await openPeer(restoring);
	assert.notEqual(homeWorkspace, peerWorkspace);
}

async function openPeer(restoring) {
	[peer] = await Promise.all([app.waitForEvent('window', { timeout: 45000 }), home.evaluate(async root => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IHostService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/host/browser/host', 'base/common/uri'].map(name => import(base + name + '.js')));
		const host = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IHostService));
		await host.openWindow([{ folderUri: URI.file(root) }], { forceNewWindow: true });
	}, foreign)]);
	assert.notEqual(peer, home);
	const previous = peerWorkspace;
	peerWorkspace = await prepareWindow(peer, foreign, restoring);
	await checkLayout(home, 'after-open');
	await checkLayout(peer, 'new-window');
	if (restoring) { assert.equal(peerWorkspace, previous); }
}

const thread = page => page.locator('.studio-thread:visible');
const session = (page, stage) => page.locator('.studio-session-row').filter({ hasText: turns[stage][0] });
const attached = () => home.locator('.studio-thread .interactive-input-part:visible .chat-attached-context-attachment');
const inspector = () => home.locator('.studio-inspector:visible');
const answer = (page, stage) => thread(page).locator('.interactive-response').getByText(turns[stage][1], { exact: false }).last();
const sourceRow = whole => inspector().locator('.studio-input-source').filter({ hasText: whole ? '整个会话' : '会话片段' });

async function capture(name) {
	if (['whole-input', 'whole-draft', 'excerpt-input'].includes(name)) { await checkLayout(home, name); }
	await home.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function send(page, stage) {
	const input = thread(page).locator('.interactive-input-part .monaco-editor[role="code"]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(turns[stage][0]);
	await input.locator('.view-lines').getByText(turns[stage][0]).waitFor();
	if (page === home) {
		const withSource = ['whole', 'reuse', 'excerpt', 'edit', 'reread', 'full', 'limited', 'latest', 'same', 'pruned', 'surviving'];
		assert.equal(await attached().count(), withSource.includes(stage) ? 1 : 0);
	}
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(pending, undefined);
	pending = { stage, step: 0 };
	await page.keyboard.press('Enter');
	if (stage === 'edit') { await approveCheck(); }
	await answer(page, stage).waitFor({ timeout: 45000 });
	await thread(page).locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().waitFor({ state: 'hidden' });
	assert.equal(pending, undefined);
}

async function startChat(page = home) {
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
}

async function chooseWorkspace(page = home) {
	await page.locator('.studio-composer-leading > .codicon-add:visible').click();
	await page.getByRole('menuitem', { name: '引入旧会话', exact: true }).waitFor();
	await page.keyboard.press('Home');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	const rows = page.locator('.quick-input-widget .monaco-list-row:visible');
	await rows.filter({ hasText: '切换来源工作区' }).waitFor();
	await rows.filter({ hasText: title }).waitFor();
	assert.equal(await rows.filter({ hasText: title }).count(), 1);
	return rows;
}

async function preview(rows, stage) {
	await rows.filter({ hasText: title }).click();
	await rows.filter({ hasText: '第 1 轮 · 回答' }).click();
	const area = home.locator('.studio-session-excerpt textarea');
	assert.equal(await area.inputValue(), turns[stage][1]);
	return area;
}

async function checkDefault() {
	const rows = await chooseWorkspace();
	await capture('default-local');
	const area = await preview(rows, 'local');
	await capture('local-preview');
	await home.keyboard.press('Escape');
	await area.waitFor({ state: 'hidden' });
	assert.equal(await attached().count(), 0);
	report.checks.push('Default picker showed a single matching title and previewed only the current workspace answer');
}

async function checkChip(whole) {
	await attached().waitFor();
	const label = (await attached().innerText()).replace(/[\s·]/g, '');
	assert.ok(label.includes(whole ? '乙整个会话' : mixed ? '乙第2轮提问' : '乙第1轮回答'), 'Missing source workspace or selection in attachment');
}

async function selectForeign(whole) {
	const rows = await chooseWorkspace();
	await rows.filter({ hasText: '切换来源工作区' }).click();
	const workspace = rows.filter({ hasText: '乙' });
	await workspace.waitFor();
	if (whole) { await capture('workspace-switch'); }
	await workspace.click();
	await rows.filter({ hasText: title }).waitFor();
	assert.equal(await rows.filter({ hasText: title }).count(), 1);
	if (whole) {
		await capture('foreign-picker');
		await rows.filter({ hasText: title }).click();
		await rows.filter({ hasText: '引用整个会话' }).click();
	} else {
		const area = await preview(rows, 'foreign');
		const start = turns.foreign[1].indexOf(fragment);
		await area.evaluate((node, [start, end]) => node.setSelectionRange(start, end), [start, start + fragment.length]);
		await home.locator('.studio-session-excerpt [aria-live]').filter({ hasText: '已选' }).waitFor();
		await capture('foreign-selection');
		await home.getByText('加入本轮', { exact: true }).click();
	}
	await checkChip(whole);
	await capture(whole ? 'whole-draft' : 'excerpt-draft');
	assert.equal(await attached().getAttribute('role'), 'group');
	assert.match(await attached().getAttribute('aria-label'), /乙.*本轮资料/);
	await home.locator('.studio-draft-sources').click();
	const source = home.locator('.quick-input-widget .monaco-list-row:visible').filter({ hasText: '乙 · ' });
	await source.waitFor();
	assert.match(await source.innerText(), whole ? /整个会话/ : /第 1 轮/);
	await capture(whole ? 'whole-sources' : 'excerpt-sources');
	await home.keyboard.press('Escape');
	await source.waitFor({ state: 'hidden' });
}

async function inputs() {
	if (!await inspector().isVisible()) { await home.locator('.studio-review:visible').click(); }
	await inspector().locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
}

async function closeInputs() {
	await inspector().locator('.studio-inspector-close').click();
	await inspector().waitFor({ state: 'hidden' });
}

async function reuse(whole) {
	const before = report.requests.length;
	await inputs();
	const row = sourceRow(whole);
	await row.filter({ hasText: '乙' }).waitFor();
	await capture(whole ? 'whole-input' : 'excerpt-input');
	await row.locator('button.studio-source-reuse').filter({ hasText: '再次使用' }).click();
	await checkChip(whole);
	await closeInputs();
	assert.equal(report.requests.length, before);
}

async function approveCheck() {
	const card = thread(home).locator('.chat-confirmation-widget2:visible');
	const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
	await allow.waitFor({ timeout: 30000 });
	const body = (await card.innerText()).replaceAll('\u00a0', ' ');
	assert.ok(body.includes(command) && body.includes('沙箱') && body.includes('网络权限'));
	assert.ok(body.includes('工作目录') && body.includes(workbenchFsPath(local)) && !body.includes(workbenchFsPath(foreign)));
	await checkFiles(changed);
	await capture('command-approval');
	await allow.click();
}

async function checkExecution() {
	await checkFiles(changed);
	const summary = thread(home).locator('.studio-files-file').filter({ hasText: 'parser.ts' });
	await summary.waitFor();
	assert.equal(await summary.getAttribute('title'), workbenchFsPath(parser(local)));
	const execution = await thread(home).evaluate(async container => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const model = a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode))?.viewModel?.model;
			const agent = a.get(IAIAgentService);
			const run = agent.lastResult;
			if (!run || model?.sessionResource.toString() !== run.chatSessionId || model.getRequests().at(-1)?.id !== run.requestId) {
				throw new Error('Wrong command task');
			}
			const results = agent.steps.filter(step => step.type === 'tool_result' && step.toolName === 'run_command' && step.toolCallId === 'local_check');
			if (results.length !== 1) { throw new Error('Missing command result'); }
			return { outcome: results[0].outcome, code: results[0].code, checks: agent.lastChecks?.rows(run, []).map(row => row.check) };
		});
	});
	report.checks.push('Real edit_file updated only the current parser, leaving the other file bytes and modification time unchanged');
	if (execution.code === 'studio.commandNotRun') {
		assert.equal(execution.outcome, 'error');
		assert.equal(report.requests.at(-1).echo, false);
		report.command = { status: 'blocked', reason: execution.code };
	} else {
		assert.equal(execution.outcome, 'success');
		assert.equal(report.requests.at(-1).echo, true);
		assert.equal(execution.checks.length, 1);
		const [check] = execution.checks;
		assert.equal(check.kind, 'command');
		assert.equal(check.command, command);
		assert.equal(check.cwd, workbenchFsPath(local));
		assert.equal(check.sandbox, 'required');
		assert.equal(check.exitCode, 0);
		report.command = { status: 'completed', cwd: '甲', sandbox: check.sandbox, exitCode: check.exitCode };
		report.checks.push('Single-use approval, echo output and the completed sandbox check all matched the current workspace');
	}
	await capture('local-edit');
}

// Verify the stored identity and visible answer without relying on whether
// the chat list happens to render older rows at the current scroll position.
async function verifyReference(index, stage, sourceId) {
	const record = await thread(home).evaluate(async (container, { index, workspace, sourceId, markers }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'base/common/uri'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		const request = widget.viewModel.model.getRequests()[index];
		const references = request.variableData.variables.filter(entry => entry.kind === 'sessionReference');
		const ref = references[0];
		if (references.length !== 1 || ref.studioWorkspaceName !== '乙' || ref.value.scheme !== 'ai-studio-session'
			|| ref.value.authority !== workspace || ref.value.path !== URI.parse(sourceId).path) {
			throw new Error('Wrong saved workspace or session');
		}
		const saved = JSON.stringify([ref, request.response.result?.metadata?.studioInput]);
		if (markers.some(marker => saved.includes(marker))) { throw new Error('Source body persisted in the saved input'); }
		const response = widget.viewModel.getItems().find(item => item.requestId === request.id && item.response);
		if (!response?.isComplete || response.isCanceled) { throw new Error('Missing completed target response'); }
		widget.reveal(response);
		return { whole: ref.whole === true, range: ref.excerpt && [ref.excerpt.role, ref.excerpt.start, ref.excerpt.end],
			turn: [request.message.text, response.response.getMarkdown().trim()] };
	}, { index, workspace: peerWorkspace, sourceId, markers });
	const whole = ['whole', 'reuse', 'full', 'latest', 'surviving'].includes(stage);
	const start = turns.foreign[1].indexOf(fragment);
	assert.equal(record.whole, whole);
	assert.deepEqual(record.range, whole ? undefined : ['assistant', start, start + fragment.length]);
	assert.deepEqual(record.turn, turns[stage]);
	await answer(home, stage).waitFor();
}

// As in run.mjs, invoke the real history deletion service only after checking
// the temporary workspace, exact synthetic session and both source turns.
async function deleteForeign(sourceId) {
	await activate(peer);
	await thread(peer).evaluate(async (container, { root, sourceId, expected }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IChatService }, { IWorkspaceContextService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/chatService/chatService',
				'platform/workspace/common/workspace', 'base/common/uri'].map(name => import(base + name + '.js')));
		const { model, chat, folders } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			model: a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode))?.viewModel?.model,
			chat: a.get(IChatService), folders: a.get(IWorkspaceContextService).getWorkspace().folders,
		}));
		if (folders.length !== 1 || folders[0].uri.toString() !== URI.file(root).toString()
			|| model?.sessionResource.toString() !== sourceId) { throw new Error('Unexpected source workspace or session'); }
		const turns = model.getRequests().map(request => [request.message.text, request.response?.response.getMarkdown().trim()]);
		if (JSON.stringify(turns) !== JSON.stringify(expected)) { throw new Error('Unexpected source history'); }
		const targets = (await chat.getLocalSessionHistory()).filter(item => item.sessionResource.toString() === sourceId);
		if (targets.length !== 1) { throw new Error('Expected one known fixture source'); }
		await chat.removeHistoryEntry(targets[0].sessionResource);
		if (!chat.isLocalSessionDeleted(targets[0].sessionResource)) { throw new Error('Missing source deletion marker'); }
	}, { root: foreign, sourceId, expected: [turns.foreign, turns.append] });
	await session(peer, 'foreign').waitFor({ state: 'detached' });
	await activate(home);
}

async function firstInput(count) {
	await inputs();
	for (let i = count; i > 1; i--) {
		await inspector().getByText('第 ' + i + ' / ' + count + ' 轮', { exact: true }).waitFor();
		await inspector().getByRole('button', { name: '上一轮' }).click();
	}
	await inspector().getByText('第 1 / ' + count + ' 轮', { exact: true }).waitFor();
}

async function checkDeleted(stage, sourceId, suffix = '') {
	const row = sourceRow(stage === 'whole');
	await row.filter({ hasText: '来源已删除' }).waitFor();
	assert.equal(await row.locator('button, a').count(), 0);
	await verifyReference(0, stage, sourceId);
	const visible = await inspector().innerText();
	assert.ok(markers.every(marker => !visible.includes(marker)));
	if (restart) {
		assert.ok(!visible.includes('来源工作区不可用'));
		await checkClearedPreview();
	}
	await capture(stage + '-deleted' + suffix);
	await closeInputs();
}

async function closePeer() {
	// Close the actual source window normally. Keep the referencing window and
	// its open inspector in place so the invalidation must arrive there.
	const win = await app.browserWindow(peer);
	try {
		await Promise.all([peer.waitForEvent('close', { timeout: 30000 }), win.evaluate(window => window.close())]);
	} finally { await win.dispose(); }
	peer = undefined;
	assert.ok(!home.isClosed());
	await activate(home);
}

async function openHistory(page, stage, id, latest = stage) {
	await activate(page);
	const row = session(page, stage);
	assert.equal(await row.getAttribute('data-session'), id);
	await row.click({ timeout: 45000 });
	await answer(page, latest).waitFor();
}

function assertNoRequests(before) {
	assert.equal(report.requests.length, before);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(pending, undefined);
}

async function showPreview(name) {
	const row = sourceRow(false);
	await row.locator('button').filter({ hasText: '查看片段' }).click();
	const preview = row.locator('pre.studio-peer-preview:visible');
	await preview.waitFor();
	assert.equal(await preview.textContent(), fragment);
	assert.ok(!(await row.innerText()).includes('来源工作区不可用'));
	await capture(name);
}

async function checkClearedPreview() {
	const preview = inspector().locator('pre.studio-peer-preview');
	await preview.waitFor({ state: 'hidden' });
	assert.ok((await preview.allTextContents()).every(text => text === ''), 'Hidden preview retained foreign text');
	for (const node of [inspector(), thread(home)]) {
		const html = await node.innerHTML();
		assert.ok(markers.every(marker => !html.includes(marker)), 'Source text remained in the target DOM');
	}
}

async function checkUnavailable(stage, sourceId) {
	await sourceRow(stage === 'whole').filter({ hasText: '来源工作区不可用' }).waitFor();
	assert.ok(!(await inspector().innerText()).includes('来源已删除'));
	await verifyReference(0, stage, sourceId);
	await checkClearedPreview();
	await capture(stage + '-unavailable');
	await closeInputs();
}

async function checkLifecycle(sourceId, localId) {
	const wholeId = await session(home, 'whole').getAttribute('data-session');
	await startChat();
	await selectForeign(false);
	await send(home, 'excerpt');
	await verifyReference(0, 'excerpt', sourceId);
	const excerptId = await session(home, 'excerpt').getAttribute('data-session');
	assert.ok(wholeId && excerptId && wholeId !== excerptId);
	const beforeClose = report.requests.length;
	await inputs();
	await showPreview('preview-before-close');
	await closePeer();
	const id = Buffer.from(new URL(sourceId).pathname.slice(1), 'base64url').toString('utf8');
	assert.match(id, /^[a-z0-9-]+$/i);
	const folder = path.join(profile, 'User', 'workspaceStorage', peerWorkspace, 'chatSessions');
	const entry = (await fs.readdir(folder).catch(() => [])).find(f => f === id + '.jsonl' || f === id + '.json');
	const bytes = entry ? await fs.readFile(path.join(folder, entry), 'utf8') : '';
	report.savedSource = { format: entry ? path.extname(entry) : null, hasMarker: bytes.includes('MID-B-459'), bytes: Buffer.byteLength(bytes) };
	assert.ok(report.savedSource.hasMarker, 'Missing conversation body after closing the source window');
	await checkUnavailable('excerpt', sourceId);
	await openHistory(home, 'whole', wholeId);
	await inputs();
	await checkUnavailable('whole', sourceId);
	assertNoRequests(beforeClose);
	report.checks.push('Closing only the source cleared the open preview, marked both references unavailable and preserved both target answers without model requests');

	// Reopen only the originating workspace. Retrying a preview must remove
	// stale unavailability notices without switching or restarting the target.
	await openHistory(home, 'excerpt', excerptId);
	await inputs();
	await sourceRow(false).filter({ hasText: '来源工作区不可用' }).waitFor();
	await openPeer(true);
	await openHistory(peer, 'foreign', sourceId);
	await activate(home);
	await showPreview('preview-reconnected');
	await closePeer();
	await checkUnavailable('excerpt', sourceId);
	assertNoRequests(beforeClose);
	report.checks.push('Reopening the source alone restored the selected text on demand and cleared its warning without a model request');

	// Restart the whole development app, reusing the same model endpoint,
	// profile, workspace roots and persisted requests. Never reselect a source.
	await app.close();
	await launchWindows(true);
	await openHistory(peer, 'foreign', sourceId);
	assertNoRequests(beforeClose);
	await send(peer, 'append');
	await openHistory(home, 'whole', wholeId);
	await verifyReference(0, 'whole', sourceId);
	await reuse(true);
	await send(home, 'reuse');
	await verifyReference(1, 'reuse', sourceId);
	await openHistory(home, 'excerpt', excerptId);
	await verifyReference(0, 'excerpt', sourceId);
	await reuse(false);
	await send(home, 'reread');
	await verifyReference(1, 'reread', sourceId);
	report.checks.push('After restarting both windows, the restored whole pointer read the appended turn and the restored excerpt sent only its original interval');

	const beforeDelete = report.requests.length;
	await firstInput(2);
	await showPreview('preview-before-delete');
	await deleteForeign(sourceId);
	await checkDeleted('excerpt', sourceId);
	await openHistory(home, 'whole', wholeId, 'reuse');
	await firstInput(2);
	await checkDeleted('whole', sourceId);
	assertNoRequests(beforeDelete);
	report.checks.push('Permanent deletion cleared a live excerpt preview and revoked both restored pointers without deleting their original answers');

	// Open only the target. The deleted state must survive independently of
	// the source window and must not degrade to temporary unavailability.
	await closePeer();
	await app.close();
	await launchWindows(true, false);
	await openHistory(home, 'whole', wholeId, 'reuse');
	await firstInput(2);
	await checkDeleted('whole', sourceId, '-restart');
	await openHistory(home, 'excerpt', excerptId, 'reread');
	await firstInput(2);
	await checkDeleted('excerpt', sourceId, '-restart');
	await openHistory(home, 'local', localId);
	assertNoRequests(beforeDelete);
	await checkFiles(original);
	report.checks.push('Target-only restart retained both deletion notices with no source text, no reuse action, no model requests and no file changes');
}

async function addMixedSource(page, stage, selection) {
	const rows = await chooseWorkspace(page);
	if (page === home) {
		await rows.filter({ hasText: '切换来源工作区' }).click();
		await rows.filter({ hasText: '乙' }).click();
	}
	await rows.filter({ hasText: turns[stage][0] }).click();
	if (!selection) {
		await rows.filter({ hasText: '引用整个会话' }).click();
	} else {
		const [label, message, text] = selection;
		await rows.filter({ hasText: label }).click();
		const area = page.locator('.studio-session-excerpt textarea');
		assert.equal(await area.inputValue(), message);
		const start = message.indexOf(text);
		assert.ok(start >= 0);
		await area.evaluate((node, [start, end]) => node.setSelectionRange(start, end), [start, start + text.length]);
		await page.locator('.studio-session-excerpt [aria-live]').filter({ hasText: '已选' }).waitFor();
		await page.getByText('加入本轮', { exact: true }).click();
	}
	await thread(page).locator('.interactive-input-part:visible .studio-session-chip').waitFor();
}

async function checkMixed(sourceId) {
	await startChat(peer);
	await send(peer, 'sibling');
	const siblingId = await session(peer, 'sibling').getAttribute('data-session');
	await startChat(peer);
	await send(peer, 'parent');
	const parentId = await session(peer, 'parent').getAttribute('data-session');
	await addMixedSource(peer, 'foreign', ['第 1 轮 · 回答', turns.foreign[1], fragment]);
	await send(peer, 'middle');
	await addMixedSource(peer, 'sibling');
	await send(peer, 'tail');
	report.checks.push('In the source window the middle question references only a selection, the final question references a different whole session');

	await activate(home);
	await startChat();
	await send(home, 'plain');
	const limitedId = await session(home, 'plain').getAttribute('data-session');
	await addMixedSource(home, 'parent', ['第 2 轮 · 提问', turns.middle[0], turns.middle[0]]);
	await send(home, 'limited');
	await inputs();
	await capture('middle-only');
	await closeInputs();
	await startChat();
	await addMixedSource(home, 'parent');
	await send(home, 'full');
	const fullId = await session(home, 'full').getAttribute('data-session');
	assert.ok(siblingId && parentId && limitedId && fullId);
	report.checks.push('The middle selection reached only its one nested excerpt. The full read included all six parent messages and both branches');

	await openHistory(peer, 'parent', parentId, 'tail');
	await send(peer, 'newParent');
	await openHistory(peer, 'sibling', siblingId);
	await send(peer, 'newSibling');
	await openHistory(peer, 'foreign', sourceId);
	await send(peer, 'append');
	await activate(home);
	await reuse(true);
	await send(home, 'latest');
	await openHistory(home, 'plain', limitedId, 'limited');
	await reuse(false);
	await send(home, 'same');
	report.checks.push('After appends to all three source sessions the whole read grew in both whole branches, the selected question and its excerpt did not');

	await openHistory(home, 'full', fullId, 'latest');
	await inputs();
	const warning = () => inspector().locator('.studio-nested-deleted').filter({ hasText: '嵌套来源已删除' });
	assert.equal(await warning().count(), 0);
	const count = report.requests.length;
	await deleteForeign(sourceId);
	await warning().waitFor();
	await capture('mixed-deleted');
	await closeInputs();
	await openHistory(home, 'plain', limitedId, 'same');
	await inputs();
	await warning().waitFor();
	assertNoRequests(count);
	await reuse(false);
	await send(home, 'pruned');
	await inputs();
	await inspector().locator('.studio-session-coverage summary').filter({ hasText: '来源已删除' }).waitFor();
	await capture('mixed-pruned');
	report.checks.push('Immediately after deletion the middle selection delivered the selected question alone and reported the missing branch');
	await closePeer();
	await app.close();
	await launchWindows(true);
	await openHistory(home, 'full', fullId, 'latest');
	await inputs();
	await warning().waitFor();
	await verifyReference(0, 'full', parentId);
	await verifyReference(1, 'latest', parentId);
	await capture('mixed-restored');
	assertNoRequests(count + 1);
	await reuse(true);
	await send(home, 'surviving');
	await verifyReference(2, 'surviving', parentId);
	await inputs();
	await inspector().locator('.studio-session-coverage summary').filter({ hasText: '来源已删除' }).waitFor();
	await capture('mixed-surviving');
	await checkFiles(original);
	report.checks.push('Deletion persisted through restart. The preserved reply and valid sibling remained, while all text from the removed source was absent from the next request');
}

async function exercise() {
	await activate(home);
	await send(home, 'local');
	const localId = await session(home, 'local').getAttribute('data-session');
	await activate(peer);
	await send(peer, 'foreign');
	const sourceId = await session(peer, 'foreign').getAttribute('data-session');
	assert.ok(localId && sourceId && localId !== sourceId);
	if (mixed) { return checkMixed(sourceId); }
	await activate(home);
	await startChat();
	await checkDefault();
	await selectForeign(true);
	await send(home, 'whole');
	await verifyReference(0, 'whole', sourceId);
	report.checks.push('Manual switch selected only the foreign whole session and saved a workspace-scoped pointer');
	if (restart) { return checkLifecycle(sourceId, localId); }

	await activate(peer);
	await send(peer, 'append');
	await activate(home);
	await reuse(true);
	await send(home, 'reuse');
	await verifyReference(1, 'reuse', sourceId);
	await send(home, 'plain');
	report.checks.push('Explicit reuse fetched both new messages exactly once, and an ordinary follow-up inherited no source material');

	await startChat();
	await selectForeign(false);
	await send(home, 'excerpt');
	await verifyReference(0, 'excerpt', sourceId);
	await reuse(false);
	await send(home, 'edit');
	report.checks.push('Only the selected UTF-16 range arrived on the first read and every tool round after excerpt reuse');
	await checkExecution();

	const before = report.requests.length;
	await firstInput(2);
	await sourceRow(false).locator('.studio-source-reuse').waitFor();
	await deleteForeign(sourceId);
	await checkDeleted('excerpt', sourceId);
	await session(home, 'whole').click();
	await answer(home, 'plain').waitFor();
	await firstInput(3);
	await checkDeleted('whole', sourceId);
	await session(home, 'local').click();
	await answer(home, 'local').waitFor();
	assert.equal(await session(home, 'local').getAttribute('data-session'), localId);
	assert.equal(report.requests.length, before);
	await checkFiles(changed);
	report.checks.push('Deleting the verified foreign fixture via IChatService revoked both references, preserved original answers and left the local namesake intact');
}

try {
	await start();
	await exercise();
	assert.deepEqual(report.requests.map(item => item.stage), mixed ? mixedOrder : restart
		? ['local', 'foreign', 'whole', 'excerpt', 'append', 'reuse', 'reread']
		: ['local', 'foreign', 'whole', 'append', 'reuse', 'plain', 'excerpt', 'edit', 'edit', 'edit']);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	if (!restart && !mixed && report.command.status === 'blocked') { throw new Error('Real sandbox unavailable. Command cwd not verified.'); }
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	await home?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	await peer?.screenshot({ path: path.join(evidence, 'error-peer.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
