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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-delegation-peer-')));
const local = path.join(tmp, '甲'), remote = path.join(tmp, '乙');
const profile = path.join(tmp, 'profile');
const mockFocus = process.argv.includes('--mock-native-focus');
const evidence = path.resolve(mockFocus ? '.build/ai-delegation-peer-mock-focus' : '.build/ai-delegation-peer');
const modelId = 'local-delegation';
const note = '请核对第 713 行的边界条件。';
const refused = '请再核对第 829 行。';
const obsolete = '过期消息 482。';
const names = ['alpha', 'beta'];
const report = {
	platform: process.platform, arch: process.arch, passed: false, pageErrors: 0,
	nativeFocus: mockFocus ? 'simulated for both fixture windows' : 'required',
	fixture: 'Two local workspaces in an isolated desktop profile with a synthetic loopback model and real cross-window IPC.',
	requests: [], checks: [], screenshots: [],
};
let app, home, peer, sender, receiver, origin, failure, round;
const thread = () => peer.locator('.studio-thread:visible');
const dialog = page => page.locator('.monaco-dialog-box:visible');
const childPrompt = name => '核对报告 ' + round.number + ' · 子任务 ' + name;
const childAnswer = name => name + ' 已完成报告 ' + round.number;

async function deadline(promise, reason, timeout = 30000) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(reason)), timeout);
		})]);
	} finally { clearTimeout(timer); }
}

async function complete({ messages, model, stream, tools = [] }) {
	assert.ok(round);
	assert.equal(model, modelId);
	assert.equal(stream, true);
	const available = tools.map(t => t.function.name);
	const input = JSON.stringify(messages.filter(m => m.role === 'user'));
	const results = messages.filter(m => m.role === 'tool');
	const name = available.includes('Agent') ? 'parent' : names.find(n => input.includes(childPrompt(n)));
	const copies = input.split(note).length - 1;
	report.requests.push({ round: round.number, name, copies, results: results.length });
	assert.ok(name);
	assert.ok(!input.includes(refused) && !input.includes(obsolete));
	if (name === 'parent') {
		assert.ok(input.includes(round.prompt));
		assert.equal(copies, 0);
		if (!results.length) {
			return { tool_calls: names.map((n, index) => ({
				index, id: n, type: 'function', function: { name: 'Agent', arguments: JSON.stringify({
					name: n, description: index ? '核对兼容性' : '核对边界条件', prompt: childPrompt(n), subagent_type: index ? 'Plan' : 'Explore',
				}) },
			})) };
		}
		assert.deepEqual(results.map(r => r.tool_call_id), names);
		for (const item of results) { assert.ok(item.content.includes(childAnswer(item.tool_call_id))); }
		return { content: round.answer };
	}
	assert.ok(!available.includes('write_file') && !available.includes('run_command'));
	if (!round.started.has(name)) {
		assert.equal(copies, 0);
		round.started.add(name);
		if (round.started.size === 2) { round.ready.resolve(); }
		// Keep both streams pending while the sender chooses an exact recipient.
		// The message must be processed even if this response would end the child.
		await deadline(round.release.promise, 'waiting for message decisions', 70000);
		if (name === 'alpha' && round.number === 1) { return { content: '初步结论已就绪。' }; }
	} else {
		assert.equal(name, 'alpha');
		assert.equal(round.number, 1);
		assert.equal(copies, 1);
	}
	return { content: childAnswer(name) };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.socket.remoteAddress, '127.0.0.1');
		assert.equal(req.headers.host, new URL(origin).host);
		assert.equal(req.url, '/v1/chat/completions');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		const body = [];
		for await (const part of req) { body.push(part); }
		const delta = await complete(JSON.parse(Buffer.concat(body).toString('utf8')));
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

async function activate(page) {
	const win = await app.browserWindow(page);
	try {
		await page.bringToFront();
		if (mockFocus) {
			// This variant only exercises the delivery protocol and UI. Confine
			// the focus double to these two disposable test BrowserWindows.
			const selected = await win.evaluate(w => w.id);
			await app.evaluate(({ app, BrowserWindow }, { profile, selected, count }) => {
				const windows = BrowserWindow.getAllWindows();
				if (app.getPath('userData') !== profile || windows.length !== count || !windows.some(w => w.id === selected)) {
					throw new Error('Expected only the isolated fixture windows');
				}
				for (const w of windows) { w.isFocused = () => w.id === selected; }
			}, { profile, selected, count: peer.isClosed() ? 1 : 2 });
		}
		await win.evaluate(w => { w.show(); w.focus(); });
		if (!mockFocus) {
			await deadline(win.evaluate(w => w.isFocused() ? true : new Promise(resolve => w.once('focus', () => resolve(true)))), 'the selected native window did not gain focus', 5000);
		}
	}
	finally { await win.dispose(); }
	await page.waitForFunction(() => document.hasFocus());
}

async function prepare(page, folder) {
	page.setDefaultTimeout(15000);
	page.on('pageerror', error => { report.pageErrors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	const win = await app.browserWindow(page);
	try { await win.evaluate(w => w.setContentSize(1250, 800)); }
	finally { await win.dispose(); }
	await page.locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 20000 });
	const driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }, { IHostService }, { URI }, { ICommandService },
			{ IAIAgentService }, { getAIStudioEventIpc }] = await Promise.all([
			'workbench/common/contributions', 'platform/workspace/common/workspace', 'workbench/services/host/browser/host', 'base/common/uri',
			'platform/commands/common/commands', 'platform/ai/browser/aiAgentService', 'platform/ai/common/desktopIpc',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const workspace = a.get(IWorkspaceContextService).getWorkspace();
			const commands = a.get(ICommandService), host = a.get(IHostService), agent = a.get(IAIAgentService);
			const ipc = getAIStudioEventIpc();
			// Observe the IDs of this fixture's incoming messages. Leave the actual
			// receiver, its dialogs and acknowledgements entirely in charge.
			const deliveries = [];
			const observe = (_event, _nonce, operation) => {
				if (operation?.kind === 'delegationMessage') { deliveries.push({ id: operation.id, messageId: operation.messageId }); }
			};
			ipc.on('vscode:ai-studio:sessionQuery', observe);
			return {
				id: workspace.id, roots: workspace.folders.map(f => f.uri.fsPath), deliveries,
				unsubscribe: () => ipc.removeListener('vscode:ai-studio:sessionQuery', observe),
				open: root => host.openWindow([{ folderUri: URI.file(root) }], { forceNewWindow: true }),
				send: () => commands.executeCommand('aiStudio.messagePeerDelegation'),
				relay: query => ipc.invoke('vscode:ai-studio:sessions', query),
				running: () => agent.isRunning,
				rows: () => agent.delegations.map(({ id, name, status, messages }) => ({ id, name, status, messages })),
			};
		});
	});
	assert.deepEqual(await driver.evaluate(d => d.roots), [workbenchFsPath(folder)]);
	return driver;
}

async function start() {
	for (const dir of [evidence, local, remote, path.join(profile, 'User')]) { await fs.mkdir(dir, { recursive: true }); }
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'window.autoDetectColorScheme': false,
		'window.restoreWindows': 'none', 'workbench.reduceMotion': 'on',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
	app = await launchDesktop(local, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	home = await app.firstWindow();
	sender = await prepare(home, local);
	[peer] = await Promise.all([app.waitForEvent('window', { timeout: 45000 }), sender.evaluate((d, folder) => d.open(folder), remote)]);
	receiver = await prepare(peer, remote);
	assert.notEqual(await sender.evaluate(d => d.id), await receiver.evaluate(d => d.id));
	assert.equal(app.windows().length, 2);
}

async function capture(page, name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function begin(number) {
	await activate(peer);
	round = {
		number, prompt: '并行核对第 ' + number + ' 份报告。', answer: '第 ' + number + ' 份报告核对完毕。',
		started: new Set(), ready: Promise.withResolvers(), release: Promise.withResolvers(),
	};
	const input = thread().locator('.interactive-input-part .monaco-editor[role="code"]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await peer.keyboard.insertText(round.prompt);
	await input.locator('.view-lines').getByText(round.prompt, { exact: true }).waitFor();
	await peer.keyboard.press('Enter');
	await deadline(round.ready.promise, 'the two read-only tasks did not start together');
	const rows = await receiver.evaluate(d => d.rows());
	assert.deepEqual(rows.map(r => [r.name, r.status, r.messages]), names.map(n => [n, 'running', 0]));
	await activate(home);
	return rows[0].id;
}

async function end() {
	round.release.resolve();
	await activate(peer);
	await thread().locator('.interactive-response').getByText(round.answer, { exact: false }).last().waitFor({ timeout: 30000 });
	await peer.waitForFunction(d => !d.running(), receiver);
	if (failure) { throw failure; }
	const requests = report.requests.filter(r => r.round === round.number);
	const first = round.number === 1;
	assert.deepEqual(requests.map(r => r.name).sort(), first ? ['alpha', 'alpha', 'beta', 'parent', 'parent'] : ['alpha', 'beta', 'parent', 'parent']);
	assert.deepEqual(requests.filter(r => r.copies).map(r => r.name), first ? ['alpha'] : []);
}

const relay = query => sender.evaluate((d, q) => d.relay(q), query);
const inboxCounts = () => receiver.evaluate(d => d.rows().map(r => r.messages));
const title = text => home.locator('.quick-input-widget:visible .quick-input-title').filter({ hasText: text });
const choices = () => home.locator('.quick-input-widget:visible .monaco-list-row:visible');

async function deliver(workspace, id) {
	const live = await receiver.evaluate(d => d.rows().map(row => ({ id: row.id, name: row.name })));
	await activate(home);
	const peers = await relay({ kind: 'workspaces' });
	assert.ok(peers.some(item => item.id === workspace));
	const choicesFromPeer = await relay({ kind: 'delegations', workspace });
	assert.deepEqual(choicesFromPeer, live.map((item, i) => ({ ...item, type: i ? 'Plan' : 'Explore' })));
	const sent = sender.evaluate(d => d.send()).catch(error => { failure ??= error; return false; });
	await title('选择目标项目').waitFor();
	await choices().filter({ hasText: '乙' }).click();
	await title('选择正在运行的子任务').waitFor();
	await choices().filter({ hasText: 'beta' }).waitFor();
	assert.equal(await choices().count(), 2);
	await capture(home, 'recipients');
	await choices().filter({ hasText: 'alpha' }).click();
	await title('向「alpha」发消息').waitFor();
	const input = home.locator('.quick-input-widget input:visible').first();
	await input.fill(note);
	await input.press('Enter');
	await dialog(peer).getByText('允许「甲」向「alpha」发送消息？').waitFor();
	assert.ok((await dialog(peer).innerText()).includes(note));
	await capture(peer, 'consent');
	assert.deepEqual(await inboxCounts(), [0, 0]);
	report.checks.push('The sender selected 乙 and alpha by name. Both children were active and neither received anything before approval');

	// Let the real relay request expire without touching the recipient's
	// dialog. The sender retry must use the exact same delivery identity.
	await activate(home);
	await dialog(home).getByText('未收到发送回执').waitFor({ timeout: 25000 });
	await capture(home, 'retry');
	await dialog(home).getByText('重新发送', { exact: true }).click();
	await peer.waitForFunction(d => d.deliveries.length >= 2, receiver, { polling: 75 });
	const [original, repeated] = await receiver.evaluate(d => d.deliveries);
	assert.equal(original.id, id);
	assert.match(original.messageId, /^[a-f0-9-]{36}$/i);
	assert.deepEqual(repeated, original);
	await activate(peer);
	await dialog(peer).getByText('允许发送', { exact: true }).click();
	assert.equal(await deadline(sent, 'missing acknowledgement for the retried message'), true);
	assert.deepEqual(await inboxCounts(), [1, 0]);
	await dialog(peer).waitFor({ state: 'hidden' });
	report.checks.push('After an actual IPC timeout the UI retried with the same recipient and message ID. A single confirmation delivered once');

	await activate(home);
	const delivery = { kind: 'delegationMessage', workspace, ...original, text: note };
	assert.equal(await relay(delivery), 'delivered');
	assert.equal(await relay({ ...delivery, text: refused }), 'unavailable');
	assert.equal(await relay({ ...delivery, id: live[1].id }), 'unavailable');
	assert.deepEqual(await inboxCounts(), [1, 0]);
	assert.ok(!await dialog(peer).isVisible());
	const decline = relay({ ...delivery, messageId: randomUUID(), text: refused }).catch(error => { failure ??= error; });
	await dialog(peer).getByText(refused).waitFor();
	await activate(peer);
	await dialog(peer).getByText('拒绝', { exact: true }).click();
	assert.equal(await deadline(decline, 'missing decline acknowledgement'), 'declined');
	assert.deepEqual(await inboxCounts(), [1, 0]);
	report.checks.push('The original acknowledgement was reused only for the same text and recipient. A fresh request declined in 乙 did not enter either inbox');
	await end();
	const pane = peer.locator('.studio-inspector:visible');
	if (!await pane.isVisible()) { await peer.locator('.studio-review:visible').click(); }
	await pane.locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
	await pane.getByRole('button', { name: '执行过程', exact: true }).click();
	const rows = pane.locator('.studio-delegation[data-status="completed"]');
	await rows.filter({ hasText: 'alpha' }).locator('.studio-delegation-meta').filter({ hasText: '1 条消息' }).waitFor();
	assert.ok(!(await rows.filter({ hasText: 'beta' }).innerText()).includes('条消息'));
	await rows.filter({ hasText: 'alpha' }).scrollIntoViewIfNeeded();
	await capture(peer, 'delivered');
	await pane.locator('.studio-inspector-close').click();
	report.checks.push('Only the selected child received the accepted text in a follow-up model request. Its sibling and the parent never received the message text');
}

async function exercise() {
	const workspace = await receiver.evaluate(d => d.id);
	const originalId = await begin(1);
	await deliver(workspace, originalId);
	const replacementId = await begin(2);
	assert.notEqual(originalId, replacementId);
	const stale = { kind: 'delegationMessage', workspace, id: originalId, messageId: randomUUID(), text: obsolete };
	assert.equal(await relay(stale), 'unavailable');
	assert.ok(!await dialog(peer).isVisible());
	assert.deepEqual(await inboxCounts(), [0, 0]);
	await end();
	report.checks.push('New children bearing the same names had different host IDs. The stale delivery was unavailable and did not move to a namesake');
	await receiver.evaluate(d => d.unsubscribe());
	const win = await app.browserWindow(peer);
	try {
		await Promise.all([peer.waitForEvent('close', { timeout: 30000 }), win.evaluate(w => w.close())]);
	} finally { await win.dispose(); }
	await activate(home);
	assert.equal(await relay({ ...stale, id: replacementId, messageId: randomUUID() }), undefined);
	assert.equal(await sender.evaluate(d => d.running()), false);
	assert.deepEqual(await sender.evaluate(d => d.rows()), []);
	await sender.evaluate(d => d.unsubscribe());
	report.checks.push('Closing 乙 left no relay destination and did not fall back to a task in 甲');
}

try {
	await start();
	await exercise();
	if (failure) { throw failure; }
	assert.equal(report.pageErrors, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	await home?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	await peer?.screenshot({ path: path.join(evidence, 'error-peer.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	round?.release.resolve();
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
