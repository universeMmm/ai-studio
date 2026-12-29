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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-external-access-')));
const profile = path.join(tmp, 'profile');
const roots = ['甲', '乙'].map(name => path.join(tmp, name));
const project = path.join(tmp, '本机示例.code-workspace');
const outside = path.join(tmp, '共享资料');
const file = path.join(outside, 'paging.ts');
const neighbor = path.join(outside, 'sibling.ts');
const original = 'export const pageSize = 10; // OUTSIDE-843\n';
const changed = original.replace('10;', '25;');
const adjacent = 'NEIGHBOR-314\n';
const modelId = 'gpt-5.2';
const expiry = process.argv.includes('--expiry');
const evidence = path.resolve('.build', expiry ? 'ai-external-file-expiry' : 'ai-external-file');
const report = { platform: process.platform, arch: process.arch, passed: false, expiry,
	fixture: 'Development desktop, two project roots and synthetic external files, loopback tool calls and native file helper',
	checks: [], requests: [], screenshots: [], pageErrors: 0, unexpectedRequests: 0 };
let app, page, origin, pending, failure;

function respond({ messages, model, stream, tools }) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	assert.ok(pending);
	const { stage, tool, args, expected, question, reply } = pending;
	const last = messages.findLastIndex(m => m.role === 'user');
	assert.ok(JSON.stringify(messages[last]).includes(question));
	const results = messages.slice(last).filter(m => m.role === 'tool');
	const payload = JSON.stringify(messages);
	assert.ok(!payload.includes('NEIGHBOR-314') && !payload.includes('SWAPPED-197'));
	assert.equal(payload.split('OUTSIDE-843').length - 1, Number(expected === 'read' && results.length > 0), 'Unapproved or repeated external file contents during ' + stage);
	report.requests.push({ stage, tool, received: results.length });
	if (!pending.sent) {
		assert.equal(results.length, 0);
		assert.ok(tools.some(t => t.function.name === tool));
		pending.sent = true;
		return { tool_calls: [{ index: 0, id: 'access_' + stage, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] };
	}
	assert.equal(results.length, 1);
	assert.equal(results[0].tool_call_id, 'access_' + stage);
	const result = results[0].content;
	if (expected === 'read') { assert.ok(result.includes(original.trim())); }
	else if (expected === 'edited') { assert.equal(result, 'File edited: ' + file); }
	else if (expected === 'written') { assert.equal(result, 'File written: ' + file); }
	else { assert.match(result, expected, stage + ' returned ' + result); }
	pending = undefined;
	return { content: reply };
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


const card = () => page.locator('.studio-inspector .studio-external-access:visible');
const dialog = () => page.locator('dialog.studio-edit-review[open]');
const current = () => fs.readFile(file, 'utf8');

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	for (const root of roots) {
		await fs.mkdir(root);
		await fs.writeFile(path.join(root, 'paging.ts'), 'local ' + path.basename(root));
	}
	await fs.writeFile(project, JSON.stringify({ folders: roots.map(path => ({ path })) }));
	await fs.mkdir(outside);
	await fs.writeFile(file, original);
	await fs.writeFile(neighbor, adjacent);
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

	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));

	app = await launchDesktop(project, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(14000);
	page.on('pageerror', () => report.pageErrors++);
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await app.evaluate(({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
		win.setContentSize(1260, 840);
		win.focus();
	});
	await page.bringToFront();
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function send(stage, question, tool, args, expected) {
	assert.equal(pending, undefined);
	const reply = '本轮核对结束（' + stage + '）。';
	pending = { stage, question, tool, args, expected, reply };
	const input = page.locator('.studio-thread .interactive-input-part .monaco-editor[role="code"]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(question);
	await page.keyboard.press('Enter');
	return async () => {
		await page.locator('.studio-thread:visible .interactive-response').getByText(reply, { exact: false }).waitFor();
		assert.equal(pending, undefined);
		assert.equal(await card().count(), 0);
	};
}

async function checkCard(tool = 'read_file', target = file) {
	await card().waitFor();
	assert.equal(await card().getAttribute('role'), 'alertdialog');
	assert.equal(await card().locator('.studio-external-access-path').textContent(), target);
	assert.ok((await card().innerText()).includes(tool));
	assert.match(await card().innerText(), /有效至/);
	assert.match(await card().innerText(), tool === 'read_file' ? /当前模型/ : /本机预览/);
	assert.equal(await card().locator('.studio-external-deny:focus').count(), 1);
	assert.ok(await card().evaluate(node => {
		const box = node.getBoundingClientRect();
		return [...node.querySelectorAll('button')].every(button => {
			const b = button.getBoundingClientRect();
			return b.top >= box.top && b.bottom <= box.bottom && b.left >= box.left && b.right <= box.right
				&& b.height >= 28 && button.contains(document.elementFromPoint(b.x + b.width / 2, b.bottom - 2));
		});
	}), 'Unreachable authorization action');
}

async function preview(name, before, accept) {
	await dialog().locator('.studio-edit-review-accept:enabled').waitFor();
	assert.equal(await dialog().locator('.studio-edit-review-name').textContent(), 'paging.ts');
	assert.equal(await current(), before);
	await capture(name);
	await dialog().locator(accept ? '.studio-edit-review-accept' : '.studio-edit-review-reject').click();
	await dialog().waitFor({ state: 'hidden' });
}

async function verifyArchives() {
	const storage = path.join(profile, 'User', 'workspaceStorage');
	const archives = (await fs.readdir(storage, { recursive: true })).filter(name => /^studio-review-.*\.json$/.test(path.basename(name)));
	assert.ok(archives.length > 0);
	for (const archive of archives) {
		const saved = await fs.readFile(path.join(storage, archive), 'utf8');
		assert.ok(!saved.includes('OUTSIDE-843') && !saved.includes('paging.ts'), 'External edit entered the project review archive');
	}
	for (const root of roots) {
		const names = await fs.readdir(root, { recursive: true, withFileTypes: true });
		for (const entry of names.filter(entry => entry.isFile())) {
			const bytes = await fs.readFile(path.join(entry.parentPath, entry.name));
			assert.ok(!bytes.includes('OUTSIDE-843'), 'Workspace received external contents');
		}
	}
}

async function exercise() {
	if (expiry) {
		const done = await send('expiry', '核对文件，等待本次请求到期。', 'read_file', { path: file }, /过期/);
		await checkCard();
		await capture('expiry-pending');
		const stale = await card().locator('.studio-external-allow').elementHandle();
		const start = Date.now();
		await card().waitFor({ state: 'hidden', timeout: 135000 });
		report.waitMs = Date.now() - start;
		assert.ok(report.waitMs >= 110000 && report.waitMs < 135000);
		await stale.evaluate(button => button.click());
		await stale.dispose();
		await done();
		await capture('expired');
		report.checks.push('A real two-minute deadline expired without user input. The model received no file body');
		return;
	}
	const read = await send('read', '读取共享的分页文件。', 'read_file', { path: file }, 'read');
	await checkCard();
	await capture('read');
	await card().locator('.studio-external-allow').click();
	await read();
	report.checks.push('An explicit approval delivered only the chosen file to one model request');

	const sibling = await send('sibling', '检查相邻文件。', 'read_file', { path: neighbor }, /未获允许/);
	await checkCard('read_file', neighbor);
	await capture('neighbor');
	await card().locator('.studio-external-revoke').click();
	await sibling();
	const replace = { path: file, content: 'export const pageSize = 32;\n' };
	const deny = await send('deny', '试着重写分页文件。', 'write_file', replace, /未获允许/);
	await checkCard('write_file');
	await card().locator('.studio-external-deny').press('Enter');
	await deny();
	assert.equal(await current(), original);
	report.checks.push('Neither a neighbor nor a write reused the earlier read approval. Revoking and declining left both files untouched');

	await page.locator('.studio-inspector-close').click();
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(600, 520));
	await page.waitForFunction(() => innerWidth <= 601);
	const another = await send('another', '在新会话中重新读取。', 'read_file', { path: file }, /未获允许/);
	await checkCard();
	await capture('dark-narrow');
	await page.keyboard.press('Escape');
	await another();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(1260, 840));
	await page.waitForFunction(() => innerWidth >= 1259);
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	const closed = await send('close', '再次检查分页文件。', 'read_file', { path: file }, /未获允许/);
	await checkCard();
	const late = await card().locator('.studio-external-allow').elementHandle();
	await page.locator('.studio-inspector-close').click();
	await card().waitFor({ state: 'hidden' });
	await late.evaluate(button => button.click());
	await late.dispose();
	await closed();
	report.checks.push('A different chat asked again. Escape and closing task details denied access even with a late event');

	const swapped = await send('swapped', '确认文件身份后读取。', 'read_file', { path: file }, /已变化/);
	await checkCard();
	const backup = path.join(outside, 'saved.ts');
	await fs.rename(file, backup);
	await fs.writeFile(file, 'SWAPPED-197', { flag: 'wx' });
	await card().locator('.studio-external-allow').click();
	await swapped();
	assert.equal(await current(), 'SWAPPED-197');
	await fs.rename(file, path.join(outside, 'replacement.ts'));
	await fs.rename(backup, file);
	report.checks.push('Replacing the named file while waiting invalidated approval before any replacement bytes reached the model');

	const args = { path: file, old_string: 'pageSize = 10', new_string: 'pageSize = 25' };
	const decline = await send('decline', '预览调整分页大小。', 'edit_file', args, /已取消差异/);
	await checkCard('edit_file');
	await capture('edit');
	await card().locator('.studio-external-allow').click();
	await preview('decline', original, false);
	await decline();
	assert.equal(await current(), original);
	const conflict = await send('conflict', '在文件最新版本上修改。', 'edit_file', args, /已变化/);
	await checkCard('edit_file');
	await card().locator('.studio-external-allow').click();
	await dialog().locator('.studio-edit-review-accept:enabled').waitFor();
	const concurrent = original + '// user edit\n';
	await fs.writeFile(file, concurrent);
	await dialog().locator('.studio-edit-review-accept').click();
	await conflict();
	assert.equal(await current(), concurrent);
	await fs.writeFile(file, original);
	report.checks.push('Rejecting the local diff made no change. A later concurrent save survived an outdated write confirmation');

	const edit = await send('edit', '把分页大小调整为 25。', 'edit_file', args, 'edited');
	await checkCard('edit_file');
	await card().locator('.studio-external-allow').click();
	await preview('apply', original, true);
	await edit();
	assert.equal(await current(), changed);
	await page.locator('.studio-file-changes .studio-files-dir').filter({ hasText: '工作区外 · 共享资料' }).waitFor();
	const count = report.requests.length;
	const change = page.locator('.studio-inspector-change').filter({ hasText: 'paging.ts' });
	await change.getByRole('button', { name: '撤销', exact: true }).click();
	await checkCard('undo');
	await capture('undo');
	await card().locator('.studio-external-allow').click();
	await preview('undo-preview', changed, true);
	await change.getByText('已撤销', { exact: true }).waitFor();
	assert.equal(report.requests.length, count);
	assert.equal(await current(), original);
	report.checks.push('Confirmed edit and individual undo each required a fresh grant and exact diff. Undo did not send any model request');

	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	const write = await send('rewrite', '更新外部文件的全文。', 'write_file', replace, 'written');
	await checkCard('write_file');
	await card().locator('.studio-external-allow').click();
	await preview('rewrite', original, true);
	await write();
	assert.equal(await current(), replace.content);
	await page.locator('.studio-inspector-undo-task:enabled').click();
	const confirm = page.locator('.monaco-dialog-box:visible');
	await confirm.getByText('覆盖并撤销', { exact: true }).click();
	await checkCard('undo');
	await card().locator('.studio-external-allow').click();
	await preview('restore', replace.content, true);
	await confirm.getByText('本次任务已撤销', { exact: true }).waitFor();
	await confirm.getByText('好', { exact: true }).click();
	await verifyArchives();
	report.checks.push('Whole-file replacement and task undo restored the original file. No external body was saved in project files or the persisted review');

	await send('shutdown', '关闭窗口前再核对一次。', 'read_file', { path: file }, /未获允许|取消|中断|失效/);
	await checkCard();
	await capture('before-close');
	const win = await app.browserWindow(page);
	try {
		await Promise.all([page.waitForEvent('close', { timeout: 30000 }), win.evaluate(window => window.close())]);
	} finally { await win.dispose(); }
	assert.ok(page.isClosed());
	await app.close();
	app = undefined;
	assert.equal(report.requests.filter(item => item.stage === 'shutdown' && !item.received).length, 1);
	report.checks.push('Closing the actual window with a pending read delivered no file content and changed no files');
}

try {
	await start();
	await exercise();
	for (const root of roots) { assert.equal(await fs.readFile(path.join(root, 'paging.ts'), 'utf8'), 'local ' + path.basename(root)); }
	assert.equal(await current(), original);
	assert.equal(await fs.readFile(neighbor, 'utf8'), adjacent);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	report.passed = true;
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
