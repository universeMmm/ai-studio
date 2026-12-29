/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-background-')));
const workspace = path.join(tmp, '后台核对');
const profile = path.join(tmp, 'profile');
const output = path.resolve('.build/ai-background-tasks');
const modelId = 'local-background';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const report = {
	platform: process.platform, arch: process.arch, pass: false, pageErrors: 0,
	fixture: 'Development desktop with an isolated profile, synthetic loopback model and temporary project.',
	checks: [], requests: [], tasks: [], screenshots: [],
};
const waitPrompt = '先等一下甲的结果，再继续对话。';
const waitReply = '甲仍在等待确认，主会话可以继续。';
const draft = '保留原来的草稿';
const target = 'reviewed.txt';
const destination = path.join(workspace, target);
let collectedDraft;
let app, page, win, driver, failure, stage = 'setup';
let streaming;
const disconnected = Promise.withResolvers();
const streamStarted = Promise.withResolvers();

function task(key, name, writer = false) {
	const file = key + '.txt';
	return {
		key, name, file, writer, marker: randomUUID(), starts: 0, reads: 0,
		prompt: '在后台' + name + '。', reply: name + '已转入后台。',
		instruction: '单独读取 ' + file + ' 并核对测试标记。' + (writer ? '确认后把核对结果写入 ' + target + '。' : ''),
		answer: name + (writer ? '完成，核对结果已保存至 ' + target + '。' : '完成，已验证对应文件的内容。'),
	};
}

const alpha = task('alpha', '核对甲的资料');
const beta = task('beta', '检查乙的清单');
const resume = task('resume', '复核丙的记录', true);
const contents = '已核对 ' + resume.marker + '\n';
const slow = task('slow', '检查丁的进度');
const tasks = [alpha, beta, resume, slow];
const call = (id, name, args) => ({ tool_calls: [
	{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
] });

function parent(user, results, tools) {
	assert.equal(tools.get('Agent')?.parameters?.properties?.run_in_background?.type, 'boolean');
	assert.ok(tools.has('BackgroundTask'));
	if (user.includes(waitPrompt)) {
		assert.ok(alpha.owner);
		if (!results.length) { return call('poll', 'BackgroundTask', { id: alpha.owner.id, action: 'wait', timeoutMs: 100 }); }
		assert.deepEqual(results.map(r => r.tool_call_id), ['poll']);
		const receipt = JSON.parse(results[0].content);
		assert.equal(receipt.id, alpha.owner.id);
		assert.equal(receipt.status, 'waiting');
		return { content: waitReply };
	}
	const item = tasks.find(t => user.includes(t.prompt));
	assert.ok(item, 'Unexpected parent turn');
	if (!results.length) {
		assert.equal(item.id, undefined, 'Unexpected replay of the parent turn');
		// Reuse the same tool call ID in every parent. Owner identity must not depend on it.
		return call('launch', 'Agent', {
			name: item.name, subagent_type: item.writer ? 'general-purpose' : 'Explore',
			prompt: item.instruction, description: item.name, run_in_background: true,
		});
	}
	assert.deepEqual(results.map(r => r.tool_call_id), ['launch']);
	const receipt = JSON.parse(results[0].content);
	assert.match(receipt.id, /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i);
	assert.equal(receipt.name, item.name);
	assert.ok(['running', 'waiting'].includes(receipt.status), 'Parent received a terminal result instead of a live handle');
	assert.ok(tasks.every(t => t.id !== receipt.id), 'Reused background ID');
	item.id = receipt.id;
	return { content: item.reply };
}

function complete({ model, stream, messages, tools = [] }, res) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	const available = new Map(tools.map(t => [t.function.name, t.function]));
	const user = JSON.stringify(messages.findLast(m => m.role === 'user')?.content);
	const results = messages.filter(m => m.role === 'tool');
	const parentTurn = available.has('Agent');
	const item = tasks.find(t => user.includes(t.instruction));
	report.requests.push({ stage, role: parentTurn ? 'parent' : item?.key, results: results.map(r => r.tool_call_id) });
	const body = JSON.stringify(messages);
	assert.ok(!available.has('web_fetch'));
	assert.ok(!body.includes(draft), 'Unsent draft reached a model request');
	for (const other of tasks) {
		if (parentTurn || item !== other) {
			assert.ok(!body.includes(other.marker) && !body.includes(other.answer), 'Child output escaped its owner');
		}
	}
	if (parentTurn) { return parent(user, results, available); }
	assert.ok(item && available.has('read_file') && !available.has('BackgroundTask'));
	assert.equal(available.has('write_file'), item.writer);
	if (!results.length) {
		item.starts++;
		assert.ok(item.starts === 1 || (item === resume && item.starts === 2 && stage === 'restart-task'), 'Unexpected child replay');
		if (item === slow) {
			// Leave a real child stream open until Stop closes the underlying transport.
			streaming = res;
			res.on('close', () => { if (!res.writableEnded) { disconnected.resolve(); } });
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write('data: {"choices":[{"delta":{"content":"仍在处理"},"finish_reason":null}]}\n\n');
			streamStarted.resolve();
			return;
		}
		return call('read', 'read_file', { path: item.file });
	}
	assert.ok(item === alpha || (item === resume && item.starts === 2), 'A stopped or unapproved reader continued');
	assert.ok(results[0].content.includes(item.marker), 'Wrong file read');
	if (results.length === 1) {
		assert.equal(results[0].tool_call_id, 'read');
		assert.equal(++item.reads, 1);
		if (item.writer) { return call('save', 'write_file', { path: target, content: contents }); }
	} else {
		assert.ok(item.writer);
		assert.deepEqual(results.map(r => r.tool_call_id), ['read', 'save']);
		assert.equal(results[1].content, 'File written: ' + target);
	}
	return { content: item.answer };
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
		const body = [];
		for await (const chunk of req) { body.push(chunk); }
		const delta = complete(JSON.parse(Buffer.concat(body).toString('utf8')), res);
		if (!delta) { return; }
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function setup() {
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(workspace);
	for (const item of tasks) { await fs.writeFile(path.join(workspace, item.file), item.marker); }
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'ai.toolPermissions': { read_file: 'confirm', write_file: 'confirm', web_fetch: 'deny' },
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.enableExperiments': false,
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
}

const thread = () => page.locator('.studio-thread:visible');
const inspector = () => page.locator('.studio-inspector:visible');
const row = (id, status) => inspector().locator('.studio-background-task[data-task-id="' + id + '"]' + (status ? '[data-status="' + status + '"]' : ''));
const toggle = () => page.locator('.studio-background-toggle:visible');
const answer = text => thread().locator('.interactive-response').getByText(text, { exact: false }).last();

async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function capture(name) {
	await page.mouse.move(0, 0);
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css', animations: 'disabled' });
	report.screenshots.push(name + '.png');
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
	// The third launch restores the compact layout, which hides the sidebar.
	await thread().waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await resize(1250, 820);
	await page.locator('.studio-new-button:visible').waitFor();
	await win.evaluate(w => { w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 30000 });
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }, { ISubAgentManager },
			{ IWorkspaceContextService }, { IStudioBackgroundTasks }, { IChatService }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
			'platform/ai/common/subAgentManager', 'platform/workspace/common/workspace', 'platform/ai/common/backgroundTasks',
			'workbench/contrib/chat/common/chatService/chatService', 'base/common/uri',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const agent = accessor.get(IAIAgentService), workers = accessor.get(ISubAgentManager);
			const widgets = accessor.get(IChatWidgetService), background = accessor.get(IStudioBackgroundTasks);
			const chat = accessor.get(IChatService);
			const widget = () => widgets.lastFocusedWidget;
			const session = () => widget()?.viewModel?.sessionResource.toString();
			const current = () => widget()?.viewModel?.model.getRequests().at(-1);
			const histories = new Map();
			const observe = () => {
				for (const [sessionId, records] of histories) {
					for (const { id, status } of background.list(sessionId)) {
						const phases = records.get(id) ?? [];
						if (phases.at(-1) !== status) { phases.push(status); }
						records.set(id, phases);
					}
				}
			};
			const listener = background.onDidChange(observe);
			return {
				root: accessor.get(IWorkspaceContextService).getWorkspace().folders[0].uri.fsPath,
				session,
				request: () => current()?.id,
				input: () => widget()?.getInput(),
				receipts: () => current()?.response?.entireResponse.value.filter(part => part.kind === 'multiDiffData').length,
				done: id => !agent.isRunning && !!current()?.response?.isComplete && current().id !== id,
				workers: () => workers.getRunningAgents(),
				rows: id => background.list(id),
				remove: id => chat.removeHistoryEntry(URI.parse(id)),
				track: id => { histories.set(id, new Map()); observe(); },
				phases: owner => histories.get(owner.sessionId)?.get(owner.id),
				lateApproval: (owner, approvalId) => background.answer(owner, approvalId, 'allow-once'),
				dispose: () => listener.dispose(),
			};
		});
	});
	assert.equal(await driver.evaluate(d => d.root), workbenchFsPath(workspace));
}

async function close() {
	await driver.evaluate(d => d.dispose());
	await app.close();
	app = undefined;
}

async function fill(text) {
	await page.keyboard.press(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await page.keyboard.press(mod + '+a');
	await page.keyboard.insertText(text);
	await page.waitForFunction(([d, value]) => d.input() === value, [driver, text]);
}

async function send(prompt, reply) {
	const previous = await driver.evaluate(d => d.request());
	await fill(prompt);
	await page.keyboard.press('Enter');
	await answer(reply).waitFor({ timeout: 30000 });
	await page.waitForFunction(([d, id]) => d.done(id), [driver, previous]);
	if (failure) { throw failure; }
}

async function hide() {
	if (await inspector().isVisible()) {
		await inspector().locator('.studio-inspector-close').click();
		await inspector().waitFor({ state: 'hidden' });
	}
}

async function show(item, status) {
	if (!await row(item.id, status).isVisible()) { await toggle().press('Enter'); }
	await row(item.id, status).waitFor();
	assert.deepEqual(await inspector().locator('.studio-background-task').evaluateAll(rows => rows.map(r => r.dataset.taskId)), [item.id]);
}

async function read(item, status) {
	await page.waitForFunction(([d, owner, phase]) => d.rows(owner.sessionId).some(r => r.id === owner.id && r.status === phase), [driver, item.owner, status]);
	const found = await driver.evaluate((d, owner) => d.rows(owner.sessionId).filter(r => r.id === owner.id), item.owner);
	assert.equal(found.length, 1, 'Duplicate background task');
	const [record] = found;
	assert.equal(record.requestId, item.owner.requestId);
	assert.equal(record.sessionId, item.owner.sessionId);
	assert.equal(record.status, status);
	assert.equal(record.name, item.name);
	if (status === 'waiting') {
		assert.equal(record.approvals.length, 1);
		assert.ok(record.approvals[0].id);
	} else {
		assert.equal(record.approvals.length, 0);
	}
	return record;
}

async function launch(item, status = 'waiting') {
	stage = item.key;
	await hide();
	if (!await thread().locator('.studio-welcome:visible').isVisible()) {
		await page.locator('.studio-new-button:visible').click();
		await thread().locator('.studio-welcome:visible').waitFor();
	}
	await toggle().waitFor({ state: 'hidden' });
	await send(item.prompt, item.reply);
	assert.ok(item.id);
	item.owner = await driver.evaluate((d, id) => ({ id, sessionId: d.session(), requestId: d.request() }), item.id);
	assert.ok(item.owner.sessionId && item.owner.requestId);
	await driver.evaluate((d, id) => d.track(id), item.owner.sessionId);
	const record = await read(item, status);
	item.approval = record.approvals[0]?.id;
	await toggle().waitFor();
	await page.waitForFunction(([d, name]) => d.workers().includes(name), [driver, item.name]);
}

async function reopen(item) {
	await hide();
	await page.locator('.studio-session-row:visible').filter({ hasText: item.prompt }).click({ timeout: 45000 });
	await page.waitForFunction(([d, id]) => d.session() === id, [driver, item.owner.sessionId]);
	await toggle().waitFor();
}

async function terminal(item, status) {
	const record = await read(item, status);
	await page.waitForFunction(([d, name]) => !d.workers().includes(name), [driver, item.name]);
	const phases = await driver.evaluate((d, owner) => d.phases(owner), item.owner);
	assert.deepEqual(phases.filter(phase => ['completed', 'failed', 'cancelled', 'interrupted'].includes(phase)), [status]);
	assert.ok(record.finishedAt >= record.startedAt);
	if (status === 'completed') { assert.equal(record.text, item.answer); }
	assert.equal(record.edits, item.writer && status === 'completed' ? 1 : 0);
	report.tasks.push({ key: item.key, id: item.id, phases, toolCalls: record.toolCalls, edits: record.edits });
	await row(item.id, status).waitFor();
}

async function approveWrite(item) {
	await page.waitForFunction(([d, owner]) => d.rows(owner.sessionId).some(task =>
		task.id === owner.id && task.approvals.some(a => a.kind === 'review')), [driver, item.owner]);
	const task = await read(item, 'waiting');
	assert.equal(task.edits, 0);
	assert.equal(task.approvals[0].path, workbenchFsPath(destination));
	assert.notEqual(task.approvals[0].id, item.approval);
	await row(item.id, 'waiting').locator('.studio-background-review').press('Enter');
	const dialog = page.locator('dialog.studio-edit-review[open]');
	await dialog.locator('.studio-edit-review-diff .monaco-diff-editor:visible').waitFor();
	const accept = dialog.locator('.studio-edit-review-accept:enabled');
	await accept.waitFor();
	assert.equal(await dialog.locator('.studio-edit-review-name').textContent(), target);
	assert.equal(await dialog.locator('.studio-edit-review-path').getAttribute('title'), workbenchFsPath(destination));
	await assert.rejects(fs.stat(destination), { code: 'ENOENT' });
	await capture('resume-write-confirm');
	await accept.click();
	await dialog.waitFor({ state: 'hidden' });
}

async function approve(item) {
	const fixture = tasks.find(t => t.key === item.key);
	const pending = row(item.id, 'waiting');
	await pending.locator('.studio-background-review').press('Enter');
	const dialog = page.locator('.monaco-dialog-box:visible').filter({ hasText: item.name });
	await dialog.waitFor();
	assert.ok((await dialog.innerText()).includes(item.file));
	if (item === alpha) {
		if (process.platform === 'darwin') {
			await page.keyboard.press('Meta+d');
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
			assert.ok(await dialog.isVisible());
			assert.equal((await read(item, 'waiting')).approvals[0].id, item.approval);
		}
		await dialog.getByText('稍后决定', { exact: true }).click();
		await dialog.waitFor({ state: 'hidden' });
		assert.equal((await read(item, 'waiting')).approvals[0].id, item.approval);
		await pending.locator('.studio-background-review:enabled').press('Enter');
		await dialog.waitFor();
	}
	assert.equal(fixture.reads, 0);
	await capture(item.key + '-approval');
	await dialog.getByText('仅允许一次', { exact: true }).click();
	await dialog.waitFor({ state: 'hidden' });
	if (item.writer) { await approveWrite(item); }
	await terminal(item, 'completed');
	assert.equal(fixture.reads, 1);
	const done = row(item.id, 'completed');
	if (!await done.locator('.studio-background-output:visible').count()) { await done.locator('details > summary').press('Enter'); }
	await done.locator('.studio-background-output').filter({ hasText: item.answer }).waitFor();
}

async function approvals() {
	await launch(alpha);
	await send(waitPrompt, waitReply);
	assert.equal((await read(alpha, 'waiting')).approvals[0].id, alpha.approval);
	assert.equal(alpha.reads, 0);
	report.checks.push('A foreground follow-up waited 100 ms for the child. The model received a waiting receipt and the same approval remained pending');

	await launch(beta);
	assert.notEqual(alpha.owner.sessionId, beta.owner.sessionId);
	assert.notEqual(alpha.approval, beta.approval);
	await show(beta, 'waiting');
	assert.equal((await read(alpha, 'waiting')).approvals[0].id, alpha.approval);
	// Deliberately use the wrong generation. A valid approval only goes through the UI.
	assert.equal(await driver.evaluate((d, [owner, id]) => d.lateApproval(owner, id), [beta.owner, alpha.approval]), false);
	assert.equal((await read(beta, 'waiting')).approvals[0].id, beta.approval);
	assert.equal(alpha.reads + beta.reads, 0);
	await capture('beta-waiting');
	report.checks.push('Two independent conversations with the same provider tool IDs retained separate background IDs and rejected a mismatched approval');

	stage = 'approve-first';
	await reopen(alpha);
	await fill(draft);
	await show(alpha, 'waiting');
	await approve(alpha);
	assert.equal((await read(beta, 'waiting')).approvals[0].id, beta.approval);
	await capture('alpha-completed');
	const count = report.requests.length;
	await row(alpha.id).locator('.studio-background-collect').press('Enter');
	await page.waitForFunction(([d, draft, result]) => d.input().includes(draft) && d.input().includes(result), [driver, draft, alpha.answer]);
	collectedDraft = await driver.evaluate(d => d.input());
	assert.equal(collectedDraft.split(alpha.answer).length, 2);
	assert.equal((await read(alpha, 'completed')).collected, true);
	await row(alpha.id).locator('.studio-background-collect').waitFor({ state: 'detached' });
	assert.equal(report.requests.length, count, 'Collect should never submit a draft');
	await capture('alpha-collected');
	report.checks.push('The approval for A read only A. Collect appended the exact result once, kept the original draft and sent no model request');

	stage = 'stop-second';
	await reopen(beta);
	assert.ok(!(await driver.evaluate(d => d.input())).includes(alpha.answer));
	await show(beta, 'waiting');
	await row(beta.id).locator('.studio-background-stop').press('Enter');
	await terminal(beta, 'cancelled');
	assert.equal(await driver.evaluate((d, [owner, id]) => d.lateApproval(owner, id), [beta.owner, beta.approval]), false);
	await read(beta, 'cancelled');
	assert.equal(report.requests.length, count);
	await capture('beta-cancelled');
	report.checks.push('Stopping B invalidated its pending approval. A late decision was rejected without resuming B or changing the original result');
}

async function deadline(promise, reason) {
	let timer;
	try {
		await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(reason)), 10000);
		})]);
	} finally { clearTimeout(timer); }
}

async function stopStream() {
	await launch(slow, 'running');
	await show(slow, 'running');
	await deadline(streamStarted.promise, 'No child stream started');
	assert.ok(streaming && !streaming.destroyed);
	await row(slow.id).locator('.studio-background-stop').click();
	await terminal(slow, 'cancelled');
	await deadline(disconnected.promise, 'The stopped stream never disconnected');
	assert.ok(streaming.destroyed);
	assert.equal((await read(slow, 'cancelled')).text?.includes('仍在处理') ?? false, false);
	report.checks.push('Stop during a partial child response closed the loopback transport, released its worker and recorded only one cancellation');
}

async function reviewBackgroundChange() {
	stage = 'background-change';
	const summary = thread().locator('.studio-file-changes');
	await summary.locator('.studio-files-body').waitFor();
	assert.equal(await summary.count(), 1);
	assert.equal(await summary.locator('.studio-files-title').innerText(), '已新增 1 个文件');
	const file = summary.locator('.studio-files-row');
	assert.equal(await file.count(), 1);
	assert.equal(await file.locator('.studio-files-name').innerText(), target);
	assert.equal(await file.locator('.studio-files-file').getAttribute('title'), workbenchFsPath(destination));
	await summary.locator('.studio-files-review').click();
	const task = inspector().locator('.studio-inspector-change-task');
	await task.locator('.studio-inspector-change').filter({ hasText: target }).waitFor();
	assert.equal(await task.locator('.studio-inspector-change').count(), 1);
	assert.equal(await task.getAttribute('data-focus'), 'review:' + JSON.stringify([resume.owner.sessionId, resume.owner.requestId]));
	assert.equal(await summary.count(), 1);
	await capture('background-change');
	report.checks.push('The late write added one new-file summary to the original reply. Review opened the exact file under the original session and turn');
}

async function restart() {
	await launch(resume);
	await show(resume, 'waiting');
	await capture('before-restart');
	const count = report.requests.length;
	stage = 'cold-start';
	await close();
	await start();
	await reopen(resume);
	await show(resume, 'interrupted');
	const interrupted = await read(resume, 'interrupted');
	assert.equal(interrupted.prompt, resume.instruction);
	assert.equal(await driver.evaluate((d, [owner, id]) => d.lateApproval(owner, id), [resume.owner, resume.approval]), false);
	assert.deepEqual(await driver.evaluate(d => d.workers()), []);
	assert.equal(report.requests.length, count, 'A cold start must not replay any task');
	for (const item of [alpha, beta, slow]) {
		await read(item, item === alpha ? 'completed' : 'cancelled');
	}
	await capture('interrupted');
	report.checks.push('On a second desktop launch the live handles were gone. Three terminal tasks retained their state. Only the unfinished reader was marked interrupted');

	stage = 'restart-task';
	await driver.evaluate((d, id) => d.track(id), resume.owner.sessionId);
	await row(resume.id).locator('.studio-background-restart').press('Enter');
	const dialog = page.locator('.monaco-dialog-box:visible').filter({ hasText: resume.instruction });
	await dialog.waitFor();
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
	assert.deepEqual(await driver.evaluate((d, owner) => d.rows(owner.sessionId), resume.owner), [interrupted]);
	await row(resume.id).locator('.studio-background-restart:enabled').press('Enter');
	await dialog.waitFor();
	await capture('restart-confirm');
	assert.equal(report.requests.length, count);
	await dialog.getByText('重新发起', { exact: true }).click();
	await dialog.waitFor({ state: 'hidden' });
	await page.waitForFunction(([d, owner]) => d.rows(owner.sessionId).some(r => r.retryOf === owner.id && r.status === 'waiting'), [driver, resume.owner]);
	const records = await driver.evaluate((d, owner) => d.rows(owner.sessionId), resume.owner);
	assert.equal(records.length, 2);
	const next = records.find(r => r.retryOf === resume.id);
	assert.ok(next?.id && !tasks.some(other => other.id === next.id));
	assert.equal(next.prompt, resume.instruction);
	assert.notEqual(next.approvals[0].id, resume.approval);
	assert.equal(report.requests.length, count + 1);
	const retry = { ...resume, id: next.id, approval: next.approvals[0].id, owner: { ...resume.owner, id: next.id, requestId: next.requestId } };
	await row(next.id, 'waiting').waitFor();
	assert.equal(await thread().locator('.studio-file-changes').count(), 0, 'No file committed before approval');
	await approve(retry);
	assert.equal(resume.reads, 1);
	assert.equal(await fs.readFile(destination, 'utf8'), contents);
	assert.equal(await fs.readFile(path.join(workspace, resume.file), 'utf8'), resume.marker);
	assert.deepEqual(await read(resume, 'interrupted'), interrupted);
	assert.equal(report.requests.length, count + 3, 'Restart replayed the parent or another sibling');
	const edits = row(next.id, 'completed').locator('.studio-background-meta').filter({ hasText: '1 处修改' });
	await edits.scrollIntoViewIfNeeded();
	await capture('restarted');
	report.checks.push('Explicit restart submitted the original child input under a new ID and required a new user approval. The interrupted task remained unchanged');
	report.checks.push('A separate diff approval created the exact new file. The original file remained untouched and the restarted task displayed a single edit');
	await reviewBackgroundChange();
	assert.equal(await driver.evaluate(d => d.receipts()), 1);

	stage = 'restored-history';
	await reopen(alpha);
	await show(alpha, 'completed');
	assert.equal(await thread().locator('.studio-file-changes').count(), 0, 'Background summary leaked to another session');
	const done = row(alpha.id);
	assert.equal((await read(alpha, 'completed')).collected, true);
	assert.equal(await driver.evaluate(d => d.input()), collectedDraft);
	assert.equal(await done.locator('.studio-background-collect').count(), 0);
	await done.locator('.studio-delegation-status').filter({ hasText: '已收取' }).waitFor();
	report.checks.push('The original unsent draft and collected result survived restart together. The original task remained collected with no second Collect action');
	if (!await done.locator('.studio-background-output:visible').count()) { await done.locator('details > summary').press('Enter'); }
	await done.locator('.studio-background-output').filter({ hasText: alpha.answer }).waitFor();
	await page.locator('.studio-theme-button[data-target-theme=dark]:not([aria-busy])').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await resize(600, 680);
	await done.scrollIntoViewIfNeeded();
	await capture('restored-dark-600');
	assert.ok(await done.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Task overflow in a 600 px dark window');
	assert.deepEqual(await driver.evaluate(d => d.workers()), []);
	assert.equal(report.requests.length, count + 3);
	report.checks.push('A completed answer reopened from its original session after restart and fit in the 600 px dark window');

	stage = 'deleted-history';
	// Remove only the synthetic Beta conversation in this temporary profile.
	await driver.evaluate((d, id) => d.remove(id), beta.owner.sessionId);
	assert.deepEqual(await driver.evaluate((d, id) => d.rows(id), beta.owner.sessionId), []);
	await close();
	const storage = path.join(profile, 'User', 'workspaceStorage');
	const transcripts = (await fs.readdir(storage, { recursive: true })).filter(file =>
		path.basename(path.dirname(file)) === 'chatSessions' && /\.jsonl?$/.test(file));
	const saved = await Promise.all(transcripts.map(file => fs.readFile(path.join(storage, file), 'utf8')));
	assert.ok(saved.some(text => text.includes(resume.owner.requestId) && text.includes('studioTurnSummary')),
		'No persisted late change summary for the owner request');
	await start();
	assert.deepEqual(await driver.evaluate((d, id) => d.rows(id), beta.owner.sessionId), []);
	await reopen(resume);
	assert.equal(await driver.evaluate(d => d.receipts()), 1, 'The saved conversation lost its background receipt on restore');
	const summary = thread().locator('.studio-file-changes');
	await summary.locator('.studio-files-name').filter({ hasText: target }).waitFor();
	assert.equal(await summary.count(), 1);
	assert.equal((await read(retry, 'completed')).edits, 1);
	assert.equal((await read(alpha, 'completed')).collected, true);
	assert.deepEqual(await driver.evaluate(d => d.workers()), []);
	assert.equal(report.requests.length, count + 3);
	await capture('restored-background-change');
	report.checks.push('Deleting the synthetic Beta conversation removed its records after relaunch. The late change summary survived exactly once without rerunning the model');
	for (const button of ['.studio-nav-brand', '.studio-new-button']) {
		const label = page.locator(button + ':visible > span:not(.codicon)');
		await label.waitFor();
		assert.ok(await label.evaluate(node => node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1),
			'Truncated navigation label after restoring a compact window: ' + button);
	}
	report.checks.push('After reopening at 600 px and returning to 1250 px, the brand and New Chat labels fit without ellipses');
}

try {
	await setup();
	await start();
	await approvals();
	await stopStream();
	await restart();
	assert.equal(new Set(tasks.map(item => item.owner.sessionId)).size, tasks.length);
	assert.deepEqual(tasks.map(t => [t.starts, t.reads]), [[1, 1], [1, 0], [2, 1], [1, 0]]);
	if (failure) { throw failure; }
	assert.equal(report.pageErrors, 0);
	await close();
	report.pass = true;
	console.log(JSON.stringify(report));
} catch (error) {
	report.failure = stage;
	if (page && !page.isClosed()) { await capture('failure').catch(() => {}); }
	throw failure ?? error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
}
