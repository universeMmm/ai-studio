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
import { pagingComparison as example } from '../../../out/vs/platform/ai/common/pagingComparison.js';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { createPagingHost } from './pagingHost.mjs';

const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-live-comparison-')));
const profile = path.join(temporary, 'profile'), workspace = path.join(temporary, 'unrelated');
const evidence = path.resolve('.build/ai-comparison/live');
const report = { platform: process.platform, arch: process.arch, transport: 'loopback fixture', checks: [], requests: [], tests: 0, writes: 0, restores: 0, screenshots: [], errors: [] };
let app, page, host, origin, failure, previous;
const ranges = Object.fromEntries(['A', 'B'].map(side => {
	const endLine = side === 'A' ? 2 : 3;
	return [side, { path: example.file, startLine: 2, startColumn: 1, endLine, endColumn: example.before.split('\n')[endLine - 1].length + 1 }];
}));
const selected = (source, side) => source.split('\n').slice(1, ranges[side].endLine).join('\n');

// Verify what crossed the wire, including the otherwise fixed system prompt,
// generation options and tools. The server only returns the edited selection.
function reply(body, res) {
	const side = report.requests.length % 2 === 0 ? 'A' : 'B';
	assert.equal(body.model, 'gpt-5.2');
	assert.equal(body.stream, true);
	assert.equal(body.temperature, undefined);
	assert.equal(body.max_completion_tokens, 2048);
	assert.equal(body.tools, undefined);
	assert.deepEqual(body.messages.map(item => item.role), ['system', 'user']);
	const parts = body.messages[1].content.split('\n');
	assert.equal(parts[0], example.question);
	assert.deepEqual(JSON.parse(parts.pop()), { range: ranges[side], text: selected(example.before, side) });
	body.messages[1].content = parts.join('\n');
	if (previous) { assert.deepEqual(body, previous); }
	previous = body;
	report.requests.push(side);
	res.writeHead(200, { 'Content-Type': 'text/event-stream' });
	const text = selected(example.after[side], side);
	for (const content of [text.slice(0, 8), text.slice(8)]) {
		res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n');
	}
	res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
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
		reply(JSON.parse(Buffer.concat(chunks).toString()), res);
	} catch (error) {
		failure ??= error;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function start() {
	await fs.mkdir(workspace);
	await fs.writeFile(path.join(workspace, 'local.txt'), 'outside either attempt');
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false,
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
	app = await launchDesktop(workspace, profile, path.join(temporary, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => report.errors.push(error.message));
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	// Only the Playwright process owns the disposable repositories. There
	// is no command or product IPC capable of invoking this test host.
	await page.exposeBinding('pagingFixture', async ({ frame }, operation, data, proposal) => {
		try {
			assert.equal(frame, page.mainFrame());
			switch (operation) {
				case 'authorize': return await host.authorize(data);
				case 'run': return await host.run(data, proposal);
				case 'inspect': return await host.inspect(data);
				case 'apply': report.writes++; return await host.apply(data);
				case 'undo': {
					const status = await host.undo(data);
					if (status === 'undone') { report.restores++; }
					return status;
				}
				default: throw new Error('Unexpected test operation');
			}
		} catch (error) { failure ??= error; throw error; }
	});
}

async function resize(width, height) {
	await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(w, h), [width, height]);
	await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
}
async function theme(value) {
	const toggle = page.locator('.studio-theme-button[data-target-theme=' + value + ']');
	if (await toggle.count()) { await toggle.click(); }
	await page.locator('.monaco-workbench.studio-' + value).waitFor();
}
async function capture(name) {
	await page.mouse.move(0, 0);
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function openPair(scenario) {
	const driver = await page.evaluateHandle(async task => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIAgentService }, { IAIModelService }, { prepareAttemptModel, attemptDigest },
			{ StudioAttemptComparison }, { ComparisonInput }, { IEditorService }, { ICodeEditorService }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiAgentService', 'platform/ai/browser/aiModelService', 'platform/ai/browser/attemptModel',
			'workbench/contrib/studioShell/browser/studioAttemptComparison', 'workbench/contrib/studioShell/browser/studioComparison.contribution',
			'workbench/services/editor/common/editorService', 'editor/browser/services/codeEditorService',
		].map(name => import(base + name + '.js')));
		const { agent, models, editors, code } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			agent: a.get(IAIAgentService), models: a.get(IAIModelService), editors: a.get(IEditorService), code: a.get(ICodeEditorService),
		}));
		const permissions = await attemptDigest({ isolated: true, patch: task.path, tools: [], checks: [task.command] });
		const model = await prepareAttemptModel(models, { ...task, permissions });
		let session, input;
		const chat = editors.activeEditor;
		return {
			inputs: model.inputs,
			async run(plan) {
				session = new StudioAttemptComparison(agent, plan, model, {
					authorize: run => window.pagingFixture('authorize', run),
					checkReplacement: (run, after) => window.pagingFixture('run', run, after),
					inspect: runs => window.pagingFixture('inspect', runs),
					apply: proposal => window.pagingFixture('apply', proposal),
					undo: proposal => window.pagingFixture('undo', proposal),
				});
				const results = [await session.run('B')];
				const first = session.run('A');
				results.push(agent.isBusy, agent.isRunning, await session.run('B'), await first, await session.run('B'), agent.isBusy);
				return results;
			},
			async open(checked) {
				const result = { title: '修复分页边界', caption: '本地复验 · 两个独立目录',
					description: '临时仓库演练。模型由本地回环服务模拟，检查使用本机 Node.js。采纳与撤销只影响临时原目录。',
					question: task.question, command: task.command, cases: task.cases, ...checked };
				const wrong = structuredClone(result);
				wrong.snapshots[0].after.B = 'different bytes';
				let rejected = false;
				try { await session.document(wrong); } catch { rejected = true; }
				if (!rejected) { throw new Error('Unverified preview'); }
				input = new ComparisonInput(await session.document(result));
				await editors.openEditor(input, { pinned: true });
			},
			async show(toChat) { await editors.openEditor(toChat ? chat : input, { pinned: true }); },
			snapshot() {
				const diff = code.listDiffEditors().find(d => d.getContainerDomNode().closest('.compare-editor'));
				return [diff.getOriginalEditor().getValue(), diff.getModifiedEditor().getValue()];
			},
			disposed: () => input.isDisposed(),
		};
	}, { ...ranges, path: example.file, before: example.before, question: example.question, command: example.command, cases: example.cases });
	host = await createPagingHost(await driver.evaluate(d => d.inputs));
	if (scenario === 'weakened') { await host.tamper('tests'); }
	const run = await driver.evaluate((d, plan) => d.run(plan), host.plan);
	assert.ifError(failure);
	assert.deepEqual(run, ['blocked', true, false, 'blocked', 'completed', 'completed', false]);
	await driver.evaluate((d, results) => d.open(results), await host.snapshots());
	return driver;
}

async function exercise(scenario) {
	const driver = await openPair(scenario);
	const view = page.locator('.compare-page:visible');
	const preview = view.locator('.compare-preview'), adopt = view.locator('.compare-adopt'), status = view.locator('.compare-status');
	const warning = view.locator('.compare-warning');
	const side = id => view.getByRole('button', { name: '查看方案 ' + id });
	const before = { ...example.after, source: example.before, checks: 4 };
	const writes = report.writes, restores = report.restores;
	await view.locator('.compare-refresh').waitFor();
	assert.equal(await view.locator('.compare-conditions, .compare-case').count(), 0);
	assert.deepEqual(await host.verify(), before);
	if (scenario === 'weakened') {
		assert.match(await warning.innerText(), /测试已被修改/);
		assert.equal(await view.locator('.compare-verdict').count(), 0);
		await capture('weakened');
		report.checks.push('Modified test definitions block a passing verification before preview');
	} else {
		await preview.waitFor();
		assert.equal(await view.locator('[data-state="已修复"]').count(), 3);
		assert.equal(await view.locator('[data-state="仍失败"]').count(), 1);
		if (scenario === 'edited') {
			await host.tamper('tests');
			await view.locator('.compare-refresh').click();
			await warning.waitFor();
			assert.match(await warning.innerText(), /复验后又有编辑/);
			report.checks.push('Edits after verification revoke both previews');
		} else if (scenario === 'undoConflict') {
			await preview.click();
			await adopt.click();
			await status.filter({ hasText: '已采纳方案 B' }).waitFor();
			await host.tamper('target');
			await view.locator('.compare-undo').click();
			await status.filter({ hasText: '文件或权限已变化，未撤销' }).waitFor();
			await capture('undo-conflict');
			report.checks.push('Replacing the adopted file blocks undo and preserves the replacement');
		} else if (scenario === 'replaced') {
			await preview.click();
			await adopt.waitFor();
			await host.tamper('target');
			await adopt.click();
			await warning.waitFor();
			assert.match(await warning.innerText(), /原文件或授权已变化/);
			await capture('replaced');
			report.checks.push('Same bytes at a different target identity block adoption even after preview');
		} else {
			await capture('checks-light');
			await side('A').click();
			assert.equal(await preview.count(), 0);
			await side('B').click();
			await preview.focus();
			await page.keyboard.press('Enter');
			await adopt.waitFor();
			assert.deepEqual(await driver.evaluate(d => d.snapshot()), [example.before, example.after.B]);
			assert.equal(await view.locator('.compare-side').count(), 0);
			await capture('preview-light');
			await page.keyboard.press('Escape');
			await preview.waitFor();
			assert.equal(await adopt.count(), 0);
			await preview.click();
			await adopt.waitFor();
			await driver.evaluate(d => d.show(true));
			await view.waitFor({ state: 'hidden' });
			await driver.evaluate(d => d.show(false));
			await preview.waitFor();
			assert.equal(await adopt.count(), 0);
			assert.deepEqual(await host.verify(), before);
			report.checks.push('Escape and editor switches discard preview authority without writing');
			await theme('dark');
			await resize(600, 555);
			await preview.click();
			await adopt.waitFor();
			assert.deepEqual(await view.locator('.compare-counts span').allInnerTexts(), ['+2', '−2']);
			assert.ok(await view.locator('.compare-path').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
			await capture('preview-narrow-dark');
			await adopt.evaluate(button => { button.click(); button.click(); });
			await status.filter({ hasText: '已采纳方案 B' }).waitFor();
			assert.deepEqual(await host.verify(), { ...before, source: example.after.B, checks: 5 });
			assert.equal(await preview.count(), 0);
			await capture('applied-narrow-dark');
			await resize(1250, 800);
			await view.locator('.compare-undo').click();
			await status.filter({ hasText: '已撤销方案 B' }).waitFor();
			await side('A').click();
			await view.getByRole('tab', { name: '代码差异' }).click();
			assert.deepEqual(await driver.evaluate(d => d.snapshot()), [example.before, example.after.A]);
			assert.deepEqual(await view.locator('.compare-counts span').allInnerTexts(), ['+1', '−1']);
			await capture('undone-dark');
			await theme('light');
			report.checks.push('Only B qualifies. Double-click applies once, undo restores both failures and A remains readable');
		}
	}
	const normal = scenario === 'normal', changed = scenario === 'undoConflict';
	assert.equal(await view.locator('.compare-adopt, .compare-preview').count(), 0);
	assert.equal(await view.locator('.compare-undo').count(), Number(changed));
	assert.equal(report.writes, writes + Number(normal || changed));
	assert.equal(report.restores, restores + Number(normal));
	const final = await host.verify();
	assert.deepEqual(final, { ...before, source: changed ? example.after.B : before.source, checks: normal ? 6 : changed ? 5 : 4 });
	report.tests += final.checks;
	await view.locator('.compare-close').click();
	await view.waitFor({ state: 'hidden' });
	assert.equal(await driver.evaluate(d => d.disposed()), true);
	await driver.dispose();
	await host.dispose();
	host = undefined;
}

await fs.mkdir(evidence, { recursive: true });
try {
	await start();
	await resize(1250, 800);
	await theme('light');
	for (const scenario of ['normal', 'weakened', 'replaced', 'edited', 'undoConflict']) { await exercise(scenario); }
	assert.ifError(failure);
	assert.deepEqual(report.errors, []);
	assert.equal(report.requests.join(''), 'ABABABABAB');
	assert.equal(report.tests, 23);
	assert.deepEqual(await fs.readdir(workspace), ['local.txt']);
	assert.equal(await fs.readFile(path.join(workspace, 'local.txt'), 'utf8'), 'outside either attempt');
	assert.equal(await page.locator('.studio-session-row').count(), 0);
	report.checks.push('Five serial pairs, exact inputs on the wire, isolated grants, task lock and unrelated workspace unchanged');
	report.passed = true;
	console.log(JSON.stringify(report, null, 2));
} catch (error) {
	if (page) { await capture('error').catch(() => {}); }
	throw failure ?? error;
} finally {
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n');
	await app?.close().catch(() => {});
	server.closeAllConnections();
	server.close();
	await host?.dispose();
	await fs.rm(temporary, { recursive: true, force: true });
}
