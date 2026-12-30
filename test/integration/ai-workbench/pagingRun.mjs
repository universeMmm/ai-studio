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
import { setTimeout as delay } from 'node:timers/promises';
import { pagingComparison as example } from '../../../out/vs/platform/ai/common/pagingComparison.js';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { exerciseTurn, prepareTurn, turnReply } from './turnComparison.mjs';

const models = process.argv.includes('--turn-models');
const turn = models || process.argv.includes('--turn');
const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'paging-')));
const owner = await fs.lstat(temporary);
const workspace = path.join(temporary, turn ? '项目 source' : 'untouched'), profile = path.join(temporary, 'profile'), runtime = path.join(temporary, 'tmp');
const evidence = path.resolve('.build/ai-comparison', models ? 'models' : turn ? 'turn' : 'rerun');
const report = { platform: process.platform, arch: process.arch, model: 'loopback fixture', approvals: [], requests: [], checks: [], screenshots: [], errors: [] };
const outside = 'Private text outside the paging example';
// Deliberately different bytes from the offline exhibit, with the same two outcomes.
const proposal = side => example.after[side].replace('(number - 1) * size', 'size * (number - 1)');
const selection = (text, side) => text.split('\n').slice(1, side === 'A' ? 2 : 3).join('\n');
let app, page, origin, expected, expectedSystem, fixed, failure;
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
		assert.ok(expected, 'Unexpected request without an approved preview');
		const { side, preview, scenario } = expected;
		expected = undefined;
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		const raw = Buffer.concat(chunks).toString();
		assert.ok(!raw.includes(outside));
		const body = JSON.parse(raw);
		assert.equal(body.model, models && side === 'B' ? 'fixture-b' : 'gpt-5.2');
		if (turn && side === 'initial') {
			assert.ok(body.messages.at(-1).content.includes(example.question));
			assert.ok(body.messages.at(-1).content.includes(selection(example.before, 'A')));
			assert.ok(!raw.includes('items.slice('));
			report.requests.push(side);
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: turnReply }, finish_reason: null }] }) + '\n\n');
			res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
			return;
		}
		// Ordinary chat labels an explicit file attachment with its absolute path.
		// Fresh attempts must only transmit the relative path in the approved preview.
		assert.ok(!raw.includes(temporary) && !raw.includes(path.basename(temporary)));
		assert.equal(body.tools, undefined);
		assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
		assert.equal(body.messages[0].content, expectedSystem);
		assert.equal(body.messages[1].content, preview);
		const lines = preview.split('\n');
		assert.equal(lines[0], example.question);
		const selected = models ? 'B' : side;
		const { delivered, ...range } = example.evidence[selected].inputs.selections[0];
		assert.ok(delivered);
		assert.deepEqual(JSON.parse(lines.pop()), { range, text: selection(example.before, selected) });
		if (models) {
			assert.equal(body.max_completion_tokens, side === 'A' ? 2048 : undefined);
			assert.equal(body.max_tokens, side === 'B' ? 2048 : undefined);
			assert.equal(body.temperature, side === 'B' ? 0 : undefined);
			delete body.temperature;
			assert.equal(body.stream, true);
			delete body.max_tokens;
			delete body.max_completion_tokens;
			delete body.model;
		} else { body.messages[1].content = lines.join('\n'); }
		if (fixed) { assert.deepEqual(body, fixed); }
		fixed = body;
		report.requests.push(side);
		if (scenario === 'cancel-A' && side === 'A') {
			// Leave the stream open until the operator cancels just this request.
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write(': waiting\n\n');
			res.once('close', () => { report.cancelled = true; });
			return;
		}
		if (scenario === 'fail-B' && side === 'B') {
			res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Unavailable"}}');
			return;
		}
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: selection(proposal(side), selected) }, finish_reason: null }] }) + '\n\n');
		const usage = side === 'A' ? { prompt_tokens: 117, completion_tokens: 31, cost: 0.004, currency: 'USD' } : { completion_tokens: 29 };
		res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
		if (models) { res.write('data: ' + JSON.stringify({ choices: [], usage }) + '\n\n'); }
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function launch() {
	await fs.mkdir(workspace);
	if (turn) { await prepareTurn(workspace, outside); }
	else { await fs.writeFile(path.join(workspace, 'local.txt'), outside); }
	await fs.mkdir(runtime);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1', keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false,
		'window.autoDetectColorScheme': false, 'workbench.colorTheme': 'Studio Light', 'workbench.reduceMotion': 'on',
	}));
	const catalog = [{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: { ...model, contextWindowTokens: 64000 } } }];
	if (models) {
		catalog.push({ vendor: 'ai-studio', name: 'Alternate', settings: { Alternate: { ...model, modelId: 'fixture-b', contextWindowTokens: 32000 } } });
	}
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify(catalog));
	const previous = process.env.TMPDIR;
	try {
		process.env.TMPDIR = runtime;
		app = await launchDesktop(workspace, profile, path.join(temporary, 'extensions'), [
			'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
		]);
	} finally {
		if (previous === undefined) { delete process.env.TMPDIR; } else { process.env.TMPDIR = previous; }
	}
	page = await app.firstWindow();
	page.setDefaultTimeout(30000);
	page.on('pageerror', error => report.errors.push(error.message));
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-example:visible').waitFor({ timeout: 45000 });
}

async function size(width, height, theme) {
	const window = await app.browserWindow(page);
	await window.evaluate((win, [w, h]) => win.setContentSize(w, h), [width, height]);
	await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
	const toggle = page.locator('.studio-theme-button[data-target-theme=' + theme + ']');
	if (await toggle.count()) { await toggle.click(); }
	await page.locator('.monaco-workbench.studio-' + theme + ' .studio-theme-button[data-theme=' + theme + ']:not([aria-busy])').waitFor();
}
async function capture(name) {
	await page.mouse.move(0, 0);
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

const directories = async () => (await fs.readdir(runtime)).filter(name => name.startsWith('ai-studio-paging-'));
async function verify(directory, source, A, B) {
	for (const [key, expectedCode] of Object.entries({ source, A, B })) {
		const root = path.join(runtime, directory, key);
		assert.equal(await fs.readFile(path.join(root, example.file), 'utf8'), expectedCode);
		assert.equal(await fs.readFile(path.join(root, example.testChange.file), 'utf8'), example.testChange.before);
	}
}

async function exercise() {
	await size(1250, 800, 'light');
	await page.locator('.studio-example:visible').press('Enter');
	const welcome = page.getByRole('dialog', { name: '修正分页上限' });
	await welcome.getByRole('button', { name: '补上选区，比较结果' }).click();
	await welcome.getByRole('button', { name: '下一例 · 对比分页边界' }).click();
	const view = page.locator('.compare-page:visible');
	const trigger = view.locator('.compare-rerun'), dialog = view.locator('dialog.paging-run');
	const begin = dialog.locator('.paging-start'), preview = dialog.locator('.paging-preview');
	const open = async (existing = [], requests = []) => {
		await trigger.press('Enter');
		await dialog.locator('.paging-model:focus').waitFor();
		assert.equal(await begin.isDisabled(), true);
		assert.match(await dialog.innerText(), /Fixture[\s\S]*gpt-5\.2/);
		await dialog.locator('.paging-model').press('Space');
		assert.equal(await begin.isDisabled(), true);
		await dialog.locator('.paging-directory').check();
		assert.equal(await begin.isEnabled(), true);
		const name = await dialog.locator('.paging-options code').innerText();
		assert.match(name, /^ai-studio-paging-[\da-f-]{36}$/);
		assert.deepEqual((await directories()).sort(), [...existing].sort());
		assert.deepEqual(report.requests, requests);
		return name;
	};
	const stage = async (side, kind) => {
		await dialog.locator('.paging-approval[data-side=' + side + '][data-kind=' + kind + '] .paging-preview:focus').waitFor();
		assert.equal(await dialog.locator('.paging-command code').innerText(), 'node --version && ' + example.command);
		assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
		const messages = dialog.locator('.paging-messages');
		assert.equal(await messages.isVisible(), kind === 'send');
		if (kind === 'send') {
			assert.equal(await preview.textContent(), selection(example.before, side));
			assert.equal(await dialog.locator('.paging-question').innerText(), example.question);
			assert.equal(await dialog.locator('.paging-file').innerText(), example.file + (side === 'A' ? ' · 第 2 行' : ' · 第 2–3 行'));
			assert.equal(await messages.locator('.paging-full').isVisible(), false);
			expectedSystem = await messages.locator('.paging-system').textContent();
			return messages.locator('.paging-full').textContent();
		}
		return preview.textContent();
	};
	await open();
	await capture('setup-light');
	await page.keyboard.press('Escape');
	await view.locator('.compare-rerun:focus').waitFor();
	assert.deepEqual(await directories(), []);
	report.checks.push('Selecting both opt-ins and escaping creates no directory, sends no request and restores keyboard focus');

	await size(600, 440, 'dark');
	const cancelled = await open();
	await capture('setup-dark-narrow');
	await begin.click();
	await stage('A', 'send');
	await verify(cancelled, example.before, example.before, example.before);
	await capture('send-dark-narrow');
	await dialog.locator('.paging-messages summary').press('Enter');
	await dialog.locator('.paging-full:visible').waitFor();
	assert.equal(await dialog.locator('.paging-system').isVisible(), true);
	await dialog.locator('.paging-messages summary').press('Enter');
	await dialog.locator('.paging-cancel').click();
	await view.locator('.compare-rerun:focus').waitFor();
	// The host rechecks every file asynchronously before removing clean directories.
	for (let i = 0; i < 150 && (await directories()).length; i++) { await delay(100); }
	assert.deepEqual(await directories(), []);
	assert.deepEqual(report.requests, []);
	report.checks.push('Declining the first request leaves no model call and the clean temporary copies are released');

	await size(1250, 800, 'light');
	const partial = await open();
	await begin.click();
	expected = { side: 'A', preview: await stage('A', 'send') };
	await dialog.locator('.paging-allow').click();
	assert.equal(await stage('A', 'check'), proposal('A'));
	await dialog.locator('.paging-allow').click();
	await stage('B', 'send');
	await capture('send-B-light');
	await dialog.locator('.paging-cancel').click();
	await view.locator('.compare-rerun:focus').waitFor();
	const notice = view.locator('.paging-notice:visible').filter({ hasText: '已写入的方案保留在系统临时目录中' });
	await notice.getByText('查看目录').waitFor({ timeout: 5000 });
	await capture('retained-light');
	await notice.getByRole('button', { name: '关闭提示，保留临时目录' }).click();
	await view.locator('.compare-rerun:focus').waitFor();
	await verify(partial, example.before, proposal('A'), example.before);
	assert.deepEqual(report.requests, ['A']);
	report.checks.push('Stopping before B sends nothing further and offers the retained A folder without writing the temporary source');
	const directory = await open([partial], ['A']);
	assert.notEqual(directory, cancelled);
	await begin.click();
	for (const side of ['A', 'B']) {
		const first = side === 'A' ? example.before : proposal('A');
		expected = { side, preview: await stage(side, 'send') };
		await verify(directory, example.before, first, example.before);
		assert.deepEqual(report.requests, side === 'A' ? ['A'] : ['A', 'A']);
		await dialog.locator('.paging-allow').click();
		report.approvals.push('send-' + side);
		assert.equal(await stage(side, 'check'), proposal(side));
		await verify(directory, example.before, first, example.before);
		assert.deepEqual(report.requests, side === 'A' ? ['A', 'A'] : ['A', 'A', 'B']);
		await capture('check-' + side);
		await dialog.locator('.paging-allow').click();
		report.approvals.push('check-' + side);
	}
	await view.locator('.compare-refresh').waitFor();
	await view.locator('.compare-reveal').waitFor();
	await view.locator('.compare-preview').waitFor();
	assert.equal(await view.locator('.compare-rerun, .compare-conditions').count(), 0);
	assert.deepEqual(await view.locator('.compare-result').allInnerTexts(), ['仍失败', '已修复', '已修复', '已修复']);
	const logs = await view.locator('.compare-output details pre').allTextContents();
	assert.ok(logs.every(text => /^v\d+\.\d+\.\d+\n/.test(text)));
	assert.equal(new Set(logs.map(text => text.split('\n')[0])).size, 1);
	assert.deepEqual(logs.map(text => text.match(/^# fail (\d+)$/m)?.[1]), ['2', '1', '2', '0']);
	await verify(directory, example.before, proposal('A'), proposal('B'));
	await capture('result-light');
	report.checks.push('Four separate approvals bind the actual model requests, displayed proposals, isolated writes and sandbox check outcomes');

	await size(600, 440, 'dark');
	await view.locator('.compare-preview').click();
	await view.locator('.compare-adopt').waitFor();
	assert.match(await view.locator('.compare-code-title').innerText(), /仅更新临时副本 source/);
	await verify(directory, example.before, proposal('A'), proposal('B'));
	await capture('preview-dark-narrow');
	await view.locator('.compare-adopt').click();
	await view.locator('.compare-status').filter({ hasText: '已采纳方案 B' }).waitFor();
	await verify(directory, proposal('B'), proposal('A'), proposal('B'));
	await view.locator('.compare-undo').click();
	await view.locator('.compare-status').filter({ hasText: '已撤销方案 B' }).waitFor();
	await view.locator('.compare-close').click();
	await view.locator('.compare-reveal').waitFor({ state: 'hidden' });
	await verify(directory, example.before, proposal('A'), proposal('B'));
	assert.deepEqual(report.requests, ['A', 'A', 'B']);
	const retained = [partial, directory];
	const requests = [...report.requests];

	// Keep the production host intact. Change the fixture on disk only
	// after the editor has received both verified proposals.
	await size(1250, 800, 'light');
	for (const scenario of ['replaced', 'weakened']) {
		const name = await open(retained, requests);
		assert.ok(!retained.includes(name));
		retained.push(name);
		await begin.click();
		for (const side of ['A', 'B']) {
			expected = { side, preview: await stage(side, 'send') };
			await dialog.locator('.paging-allow').click();
			assert.equal(await stage(side, 'check'), proposal(side));
			requests.push(side);
			assert.deepEqual(report.requests, requests);
			await dialog.locator('.paging-allow').click();
		}
		await view.locator('.compare-refresh').waitFor();
		await view.locator('.compare-preview').waitFor();
		await verify(name, example.before, proposal('A'), proposal('B'));
		const source = path.join(runtime, name, 'source', example.file);
		const tests = path.join(runtime, name, 'B', example.testChange.file);
		if (scenario === 'replaced') {
			await view.locator('.compare-preview').click();
			await view.locator('.compare-adopt').waitFor();
			const before = await fs.stat(source);
			await fs.writeFile(source + '.tmp', example.before, { flag: 'wx' });
			await fs.rename(source + '.tmp', source);
			const replaced = await fs.stat(source);
			assert.notEqual(replaced.ino, before.ino);
			await view.locator('.compare-adopt').click();
			await view.locator('.compare-status').filter({ hasText: '未采纳' }).waitFor();
			assert.equal((await fs.stat(source)).ino, replaced.ino);
		} else {
			await fs.writeFile(tests, example.testChange.after);
			await view.locator('.compare-refresh').click();
		}
		await view.locator('.compare-warning').filter({ hasText: '已停用方案预览' }).waitFor();
		assert.equal(await view.locator('.compare-adopt, .compare-preview, .compare-verdict, .compare-undo').count(), 0);
		assert.equal(await fs.readFile(source, 'utf8'), example.before);
		assert.equal(await fs.readFile(tests, 'utf8'), scenario === 'replaced' ? example.testChange.before : example.testChange.after);
		await capture(scenario + '-light');
		await view.locator('.compare-close').click();
		await view.locator('.compare-reveal').waitFor({ state: 'hidden' });
		report.checks.push(scenario === 'replaced'
			? 'Same-byte source replacement after preview blocks adoption and preserves the replacement'
			: 'Changing B tests after verification hides recommendations and preview without rewriting any file');
	}

	const revoked = await open(retained, requests);
	await begin.click();
	await stage('A', 'send');
	const settingsFile = path.join(profile, 'User/settings.json');
	const settings = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
	await fs.writeFile(settingsFile, JSON.stringify({ ...settings, 'ai.toolPermissions': { run_command: 'deny' } }));
	await dialog.locator('.paging-status').filter({ hasText: '权限已变化' }).waitFor({ timeout: 10000 });
	assert.equal(await dialog.locator('.paging-allow').isVisible(), false);
	assert.equal(await begin.isDisabled(), true);
	await dialog.locator('.paging-model').check();
	await dialog.locator('.paging-directory').check();
	await begin.click();
	await dialog.locator('.paging-status').filter({ hasText: '需要受信任的本地窗口' }).waitFor();
	await page.keyboard.press('Escape');
	await view.locator('.compare-rerun:focus').waitFor();
	for (let i = 0; i < 150 && (await directories()).includes(revoked); i++) { await delay(100); }
	assert.deepEqual((await directories()).sort(), retained.sort());
	assert.deepEqual(report.requests, requests);
	report.checks.push('Revoking local command permission dismisses a pending request and blocks retry without a new directory or a model call');

	await app.close();
	app = undefined;
	assert.deepEqual((await directories()).sort(), retained.sort());
	await verify(partial, example.before, proposal('A'), example.before);
	await verify(directory, example.before, proposal('A'), proposal('B'));
	assert.deepEqual(await fs.readdir(workspace), ['local.txt']);
	assert.equal(await fs.readFile(path.join(workspace, 'local.txt'), 'utf8'), outside);
	assert.deepEqual(report.requests, requests);
	report.checks.push('Adoption and undo only change the temporary source. Both results survive window close and the real workspace stays untouched');
}

await fs.mkdir(evidence, { recursive: true });
try {
	await launch();
	if (turn) {
		await exerciseTurn({ page, workspace, report, proposal, selection, size, capture, models, expect: (side, preview, system, scenario) => {
			assert.equal(expected, undefined);
			expected = { side, preview, scenario };
			expectedSystem = system;
		} });
	} else { await exercise(); }
	assert.ifError(failure);
	assert.deepEqual(report.errors, []);
	report.passed = true;
	console.log(JSON.stringify(report, null, 2));
} catch (error) {
	if (page && !page.isClosed()) {
		report.status = await page.locator('.paging-status:visible, .compare-status:visible, .compare-warning:visible, .studio-start-stale:visible, .studio-selection-difference:visible').allTextContents().catch(() => []);
		console.error(report.status);
		await capture('error').catch(() => {});
	}
	throw failure ?? error;
} finally {
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n');
	await app?.close().catch(() => {});
	server.closeAllConnections();
	server.close();
	// Never delete a path received from the app. Clean only this invocation's mkdtemp root.
	const current = await fs.lstat(temporary);
	if (current.dev === owner.dev && current.ino === owner.ino && current.isDirectory()) {
		await fs.rm(temporary, { recursive: true, force: true });
	}
}
