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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-keys-')));
const folders = ['甲', '乙'].map(name => ({ name, path: path.join(tmp, '示例 ' + name) }));
const workspace = path.join(tmp, '键盘操作.code-workspace');
const profile = path.join(tmp, 'profile');
const before = process.argv.includes('--before');
const optimized = process.argv.includes('--accessible');
const output = path.resolve('.build/ai-keyboard', before ? 'before' : optimized ? 'accessible' : 'after');
const file = 'src/parser.ts';
const [left, right] = folders.map(folder => path.join(folder.path, file));
const original = 'export const size = 10;\n', updated = 'export const size = 20;\n';
const edit = '修改当前项目中的解析器';
const confirm = '确认后再运行测试';
const cancel = '等我取消这次测试';
const reply = '已修改所选项目。';
const skipped = '已按要求跳过测试。';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const report = {
	platform: process.platform, arch: process.arch, passed: false, optimized,
	fixture: 'Desktop keyboard navigation, synthetic loopback completions and two temporary local projects. DOM live-region changes do not establish screen-reader speech.',
	requests: [], checks: [], focus: [], screenshots: [], errors: 0,
};
let app, page, win, failure;

function completion({ messages, tools }) {
	const turn = messages.slice(messages.findLastIndex(m => m.role === 'user'));
	const prompt = JSON.stringify(turn[0].content);
	const task = [edit, confirm, cancel].find(label => prompt.includes(label));
	assert.ok(task);
	const results = turn.filter(m => m.role === 'tool');
	const name = task === edit ? 'write_file' : 'run_command';
	report.requests.push([task, results.length]);
	if (!results.length) {
		assert.ok(tools.some(tool => tool.function.name === name));
		const args = task === edit ? { path: left, content: updated } : { command: 'npm test' };
		return { tool_calls: [{ index: 0, id: 'act', type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
	}
	assert.equal(results.length, 1);
	assert.notEqual(task, cancel);
	if (task === edit) { assert.match(results[0].content, /^File (written|edited): 乙\/src\/parser.ts$/); }
	else { assert.match(results[0].content, /denied|跳过|拒绝|未运行/); }
	return { content: task === edit ? reply : skipped };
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
		for await (const part of req) { body.push(part); }
		const delta = completion(JSON.parse(Buffer.concat(body).toString('utf8')));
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

async function start() {
	await fs.mkdir(output, { recursive: true });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { endpoint, provider: 'openai' };
	const model = { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint };
	for (const root of folders) {
		await fs.mkdir(path.join(root.path, 'src'), { recursive: true });
		await fs.writeFile(path.join(root.path, file), original);
	}
	await fs.writeFile(workspace, JSON.stringify({ folders }));
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Fixture', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.commandApproval': 'all', 'ai.commandSandbox': 'required', 'ai.index.enabled': false,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'window.autoDetectColorScheme': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
		...(optimized && { 'editor.accessibilitySupport': 'on' }),
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } }]));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(6000);
	page.on('pageerror', error => { report.errors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 800); w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-welcome h1:visible').waitFor({ timeout: 30000 });
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 20000 });
}

const thread = () => page.locator('.studio-thread:visible');
const input = () => thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within');
const selected = () => page.evaluate(() => {
	const el = document.activeElement;
	return [el.tagName, el.className, el.getAttribute('aria-label')?.slice(0, 60), el.closest('nav, .studio-thread, .studio-inspector')?.classList[0]];
});
async function key(name) {
	await page.keyboard.press(name);
	report.focus.push([name, ...await selected()]);
}
async function shot(name) {
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}
async function setting(key, value) {
	await page.evaluate(async ([key, value]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration'].map(p => import(base + p + '.js')));
		await WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService).updateValue(key, value));
	}, [key, value]);
}
async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function matrix() {
	for (const theme of ['light', 'dark']) {
		await setting('workbench.colorTheme', theme === 'light' ? 'Default Light Modern' : 'Default Dark Modern');
		await page.locator('.monaco-workbench.studio-' + theme).waitFor();
		for (const mode of ['basic', 'advanced']) {
			await setting('aiStudio.advancedMode', mode === 'advanced');
			await page.locator('.monaco-workbench.studio-' + mode).waitFor();
			for (const [width, height] of [[1250, 800], [600, 440]]) {
				await resize(width, height);
				const navigation = mode === 'advanced' || width > 760;
				await page.locator('.studio-session-navigation').waitFor({ state: navigation ? 'visible' : 'hidden' });
				await shot(mode + '-' + theme + '-' + width);
				if (before) { continue; }
				assert.equal(await page.locator('.studio-nav-rail:visible').count(), Number(navigation && mode === 'basic'));
				if (mode === 'advanced') { assert.equal(await page.locator('.studio-nav-shortcuts button:visible').count(), 4); }
				const overflow = await page.evaluate(navigation => {
					const checks = ['.studio-welcome h1', '.chat-input-container', '.studio-example', '.studio-composer-approval', '.chat-execute-toolbar'];
					if (navigation) { checks.push('.studio-new-button', '.studio-nav-search-toggle', '.studio-nav-shortcuts button:not([hidden])'); }
					const hidden = [];
					for (const selector of checks) {
						for (const node of document.querySelectorAll(selector)) {
							const rect = node.getBoundingClientRect();
							if (!rect.width || rect.left < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1 || rect.top < -1) { hidden.push(selector); }
						}
					}
					return hidden;
				}, navigation);
				assert.deepEqual(overflow, [], mode + '/' + theme + '/' + width);
			}
		}
	}
	await win.evaluate(w => w.setContentSize(1250, 800));
	await setting('aiStudio.advancedMode', false);
	await page.locator('.studio-basic .studio-new-button:visible').waitFor();
	if (!before) { report.checks.push('Light and dark, basic and advanced at 1250×800 and 600×440 kept the home controls inside the window and one navigation rail'); }
}

async function send(prompt) {
	await input().waitFor();
	await page.keyboard.insertText(prompt);
	await input().locator('.view-lines').getByText(prompt, { exact: true }).waitFor();
	await key('Enter');
}
async function tabTo(selector, limit = 12) {
	const element = page.locator(selector);
	for (let i = 0; i <= limit; i++) {
		if (await element.evaluateAll(nodes => nodes.some(n => n === document.activeElement))) { return; }
		if (i < limit) { await key('Tab'); }
	}
	throw new Error('Could not reach ' + selector + ' using Tab');
}
async function toolbar() {
	await key('Shift+F6');
	await page.locator('.studio-new-button:focus').waitFor();
	await key('Shift+Tab');
	await page.locator('.studio-nav-search-toggle:focus').waitFor();
	await key('Enter');
	await page.locator('.studio-nav-filter:focus').waitFor();
	await key('Escape');
	await page.locator('.studio-nav-search-toggle:focus').waitFor();
	await key('Tab');
	await page.locator('.studio-new-button:focus').waitFor();
	await key('F6');
	await input().waitFor();
	await key('Tab');
	const add = '.studio-composer-leading > .codicon-add';
	await page.locator(add + ':focus').waitFor();
	await key('Enter');
	await page.getByRole('menuitem', { name: '引入旧会话', exact: true }).waitFor();
	await key('Escape');
	await page.locator(add + ':focus').waitFor();
	await key('Tab');
	await page.locator('.studio-composer-approval:focus').waitFor();
	await key('Tab');
	const model = '.studio-model-picker .model-picker-name';
	await page.locator(model + ':focus').waitFor();
	await key('Enter');
	const slider = page.getByRole('slider', { name: '推理强度' });
	await slider.waitFor();
	await key('Escape');
	await slider.waitFor({ state: 'hidden' });
	await page.locator(model + ':focus').waitFor();
	await key(mod + '+l');
	await input().waitFor();
	report.checks.push('Shift+F6 reached the current sidebar control. Search, attachment menu and model menu restored keyboard focus, F6 returned to the composer');
}
async function chooseFile() {
	await send(edit);
	const quick = page.locator('.quick-input-widget:visible');
	const items = quick.locator('.monaco-list-row:visible');
	await items.filter({ hasText: '乙/src/parser.ts' }).waitFor({ timeout: 25000 });
	await items.filter({ hasText: '甲/src/parser.ts' }).waitFor();
	await key('ArrowDown');
	await shot('project');
	await key('Enter');
	await thread().getByText(reply, { exact: false }).last().waitFor({ timeout: 15000 });
	assert.equal(await fs.readFile(left, 'utf8'), original);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	const summary = thread().locator('.studio-file-changes');
	assert.equal(await summary.locator('.studio-files-file').getAttribute('title'), workbenchFsPath(right));
	await key(mod + '+ArrowUp');
	await tabTo('.studio-files-review');
	await shot('summary');
	report.checks.push('Keyboard selected the second of two identical paths, only its bytes changed, and the new summary points to that file');
}
const live = () => thread().locator('.studio-execution-announcement');
async function observe() {
	const region = live();
	assert.equal(await region.getAttribute('role'), 'status');
	assert.equal(await region.getAttribute('aria-atomic'), 'true');
	assert.equal(await region.getAttribute('aria-live'), 'polite');
	return region.evaluateHandle(element => {
		const events = [];
		const listener = new MutationObserver(records => {
			for (const record of records) {
				for (const node of record.addedNodes) {
					if (node.textContent) { events.push(node.textContent); }
				}
			}
		});
		listener.observe(element, { childList: true });
		return { events, listener };
	});
}
async function checkAnnouncements(observer, expected, approvals = 0) {
	await page.waitForFunction(({ observer, expected }) => observer.events.includes(expected), { observer, expected });
	const events = await observer.evaluate(o => { o.listener.disconnect(); return o.events; });
	await observer.dispose();
	const end = events.filter(text => /已完成|部分完成|已取消|执行失败|已结束/.test(text));
	assert.deepEqual(end, [expected]);
	assert.equal(events.filter(text => text === '任务等待审批').length, approvals);
	assert.ok(events.every(text => text.startsWith('任务') && text.length <= 20));
	(report.announcements ??= []).push(events);
}

async function inspector() {
	await key('Enter');
	const pane = page.locator('.studio-inspector:visible');
	const task = pane.locator('.studio-inspector-change-task:focus');
	await task.waitFor();
	const label = await task.getAttribute('aria-label');
	assert.match(label, /第 1 轮/);
	await pane.locator('.studio-inspector-status').filter({ hasText: '已结束' }).waitFor();
	await shot('review');
	// Only interrupt the rendering of this inspector. Remove the fault
	// before asking the user-facing recovery button to retry the view.
	await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IViewsService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/views/common/viewsService'].map(p => import(base + p + '.js')));
		const content = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IViewsService).getActiveViewWithId('ai-studio.context').content);
		const render = content.renderChanges;
		content.renderChanges = () => { throw new Error('private-render-marker'); };
		try { content.render(); }
		finally { content.renderChanges = render; }
		content.render();
	});
	await pane.locator('.studio-inspector-retry:focus').waitFor();
	await pane.locator('.studio-inspector-failure [role=alert]').waitFor();
	assert.doesNotMatch(await pane.innerText(), /private-render-marker/);
	await thread().getByText(reply).last().waitFor();
	await shot('retry');
	await key('Enter');
	assert.equal(await task.getAttribute('aria-label'), label);
	await task.locator('.studio-inspector-change').filter({ hasText: '乙' }).waitFor();
	await key('Escape');
	await pane.waitFor({ state: 'hidden' });
	await thread().locator('.studio-files-review:focus').waitFor();
	assert.equal(report.requests.length, 2);
	report.checks.push('Inspector render failure offered local keyboard retry. Focus returned to the same turn and Escape returned to its review button with no replay');
	await tabTo('.studio-files-diff', 3);
	await key('Enter');
	await page.locator('.monaco-diff-editor:visible').first().waitFor();
	await page.waitForFunction(async ([original, updated]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { ICodeEditorService }] = await Promise.all(
			['workbench/common/contributions', 'editor/browser/services/codeEditorService'].map(p => import(base + p + '.js')));
		const editors = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(ICodeEditorService));
		return editors.listDiffEditors().some(diff => diff.getOriginalEditor().getValue() === original && diff.getModifiedEditor().getValue() === updated);
	}, [original, updated]);
	await shot('diff');
	await key('Shift+F6');
	await page.locator('.studio-session-row:focus').waitFor();
	await key('Enter');
	await input().waitFor();
	await thread().getByText(reply).last().waitFor();
	report.checks.push('Opened the recorded before/after diff with Enter, selected the conversation by keyboard and returned to the same answer');
}

async function decision(prompt) {
	const observer = await observe();
	await send(prompt);
	const card = thread().locator('.chat-confirmation-widget2:visible');
	await card.waitFor({ timeout: 20000 });
	await live().filter({ hasText: '任务等待审批' }).waitFor({ state: 'attached' });
	assert.match(await live().ariaSnapshot(), /status: 任务等待审批/);
	await shot(prompt === confirm ? 'approval' : 'cancel');
	if (prompt === confirm) {
		if (optimized) {
			await key(mod + '+Shift+a');
			await thread().locator('.chat-confirmation-widget-container:focus-within').waitFor();
		} else {
			await key(mod + '+ArrowUp');
		}
		await tabTo('.chat-confirmation-widget2 .monaco-button.secondary', 18);
		await key('Enter');
		await thread().getByText(skipped, { exact: false }).last().waitFor({ timeout: 16000 });
		await input().waitFor();
	} else {
		await key(process.platform === 'win32' ? 'Alt+Backspace' : mod + '+Escape');
	}
	await card.waitFor({ state: 'hidden' });
	await thread().locator('.studio-execution-controls').waitFor({ state: 'detached' });
	await checkAnnouncements(observer, prompt === confirm ? '任务部分完成' : '任务已取消', 1);
	assert.match(await live().ariaSnapshot(), prompt === confirm ? /status: 任务部分完成/ : /status: 任务已取消/);
}

async function sections() {
	const pane = page.locator('.studio-inspector:visible');
	for (const mode of ['basic', 'advanced']) {
		await resize(1250, 800);
		await setting('aiStudio.advancedMode', mode === 'advanced');
		await page.locator('.monaco-workbench.studio-' + mode).waitFor();
		await key(mod + '+l');
		await input().waitFor();
		await tabTo('button.studio-review', 24);
		await key('Enter');
		const selected = pane.locator(mode === 'basic' ? 'button.studio-inspector-metric[aria-pressed=true]:focus' : 'button[role=tab][aria-selected=true]:focus');
		await selected.filter({ hasText: '变更' }).waitFor();
		await key('ArrowRight');
		await selected.filter({ hasText: '执行记录' }).waitFor();
		await key('End');
		await selected.filter({ hasText: '本轮输入' }).waitFor();
		await shot(mode + '-inputs');
		await resize(600, 440);
		await selected.waitFor();
		await key('Home');
		await selected.filter({ hasText: '变更' }).waitFor();
		await pane.locator('.studio-inspector-change').filter({ hasText: '乙' }).waitFor();
		if (mode === 'advanced') {
			const tabs = pane.getByRole('tab');
			assert.equal(await tabs.count(), 3);
			for (const name of ['变更', '执行记录', '本轮输入']) {
				const tab = pane.getByRole('tab', { name: new RegExp('^' + name + '，') });
				assert.ok(await tab.evaluate(button => {
					const rect = button.getBoundingClientRect();
					const parts = [...button.children].filter(child => child.clientWidth);
					return parts.length === 2 && parts.every(child => {
						const bounds = child.getBoundingClientRect();
						return child.scrollWidth <= child.clientWidth + 1 && bounds.left >= rect.left - 1 && bounds.right <= rect.right + 1;
					});
				}), name);
			}
		}
		await shot(mode + '-review-600');
		assert.ok(await selected.evaluate(node => {
			const bounds = node.getBoundingClientRect();
			return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight && node.matches(':focus-visible');
		}));
		await key('Escape');
		await pane.waitFor({ state: 'hidden' });
		await page.locator('button.studio-review:focus').waitFor();
	}
	report.checks.push('After cancellation, returned to the last task in both modes, navigated inspector sections and restored the title-bar control in a narrow window');
}

async function exercise() {
	await start();
	if (!optimized) { await matrix(); }
	if (before) { return; }
	await key(mod + '+l');
	await input().waitFor({ timeout: 18000 });
	await toolbar();
	const observer = await observe();
	await chooseFile();
	await inspector();
	await checkAnnouncements(observer, '任务已完成', 1);
	await decision(confirm);
	await decision(cancel);
	await sections();
	assert.deepEqual(report.requests, [[edit, 0], [edit, 1], [confirm, 0], [confirm, 1], [cancel, 0]]);
	report.checks.push('Keyboard skip and cancel reached distinct outcomes. The accessibility tree exposed waiting, partial and cancelled states with one terminal live-region update per request');
	assert.equal(await fs.readFile(left, 'utf8'), original);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	console.log(JSON.stringify({ checks: report.checks, announcements: report.announcements, requests: report.requests.length }));
}

try {
	await exercise();
	if (failure) { throw failure; }
	assert.equal(report.errors, 0);
	report.passed = true;
} catch (error) {
	console.error(report.focus.slice(-5));
	await page?.screenshot({ path: path.join(output, 'error.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	await win?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
}
