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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-tree-recovery-')));
const workspace = path.join(tmp, '扩展恢复测试');
const profile = path.join(tmp, 'profile');
const extensions = path.join(tmp, 'extensions');
const evidence = path.resolve('.build/ai-extension-recovery');
const question = '确认当前任务编号';
const answer = '已确认任务编号 710。';
const draft = '保留这份未发送的说明';
const report = {
	platform: process.platform, arch: process.arch, passed: false, requests: 0, pageErrors: 0,
	fixture: 'Local test extension running in the extension host, temporary workspace, one synthetic loopback answer',
	checks: [], screenshots: [],
};
let app, page, driver, failure;

// Install through the normal extension scanner. No renderer hooks replace tree
// loading, focus handling, view lifetimes or the extension host's RPC boundary.
async function installExtension() {
	const folder = path.join(extensions, 'fixture.recovery-1.0.0');
	await fs.mkdir(folder, { recursive: true });
	await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({
		name: 'recovery', publisher: 'fixture', version: '1.0.0', engines: { vscode: '^1.90.0' }, main: './extension.js',
		activationEvents: ['onView:fixture.tasks', 'onView:fixture.notes', 'onCommand:fixture.control'],
		contributes: {
			viewsContainers: { activitybar: [{ id: 'fixture-recovery', title: '项目协作', icon: 'fixture.svg' }] },
			views: { 'fixture-recovery': [{ id: 'fixture.tasks', name: '项目任务' }, { id: 'fixture.notes', name: '项目笔记' }] },
			viewsWelcome: [{ view: 'fixture.tasks', contents: '还没有项目任务。' }],
		},
	}));
	await fs.writeFile(path.join(folder, 'fixture.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="none" stroke="white" stroke-width="2" d="M4 12l5 5L20 6"/></svg>');
	await fs.writeFile(path.join(folder, 'extension.js'), `
const vscode = require('vscode');
exports.activate = context => {
	const changed = new vscode.EventEmitter();
	let mode = 'ready', loads = 0, notes = 0, release;
	function item(text) {
		const result = new vscode.TreeItem(text);
		result.id = text;
		return result;
	}
	context.subscriptions.push(changed,
		vscode.window.registerTreeDataProvider('fixture.tasks', {
			onDidChangeTreeData: changed.event, getTreeItem: item,
			async getChildren() {
				loads++;
				if (mode === 'failed') { throw new Error('synthetic-fixture-provider-error'); }
				if (mode === 'hold') { await new Promise(resolve => { release = resolve; }); }
				return ['任务 709', '任务 710'];
			},
		}),
		vscode.window.registerTreeDataProvider('fixture.notes', {
			getTreeItem: item, getChildren() { notes++; return ['接口说明', '验收说明']; },
		}),
		vscode.commands.registerCommand('fixture.control', action => {
			if (action === 'fail') { mode = 'failed'; changed.fire(); }
			if (action === 'hold') { mode = 'hold'; }
			if (action === 'resume') { mode = 'ready'; release(); release = undefined; }
			return { loads, notes, waiting: !!release };
		})
	);
};
`);
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.url, '/v1/chat/completions');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		assert.ok(JSON.stringify(body.messages.findLast(m => m.role === 'user').content).includes(question));
		assert.equal(++report.requests, 1);
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		res.writeHead(400).end();
	}
});

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await installExtension();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = 'http://127.0.0.1:' + server.address().port;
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
	app = await launchDesktop(workspace, profile, extensions, [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-basic .studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await resize(1250, 800);
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { ICommandService }, { IConfigurationService }, { IChatWidgetService }, { IViewsService }, { IExtensionService }] = await Promise.all([
			'workbench/common/contributions', 'platform/commands/common/commands', 'platform/configuration/common/configuration',
			'workbench/contrib/chat/browser/chat', 'workbench/services/views/common/viewsService', 'workbench/services/extensions/common/extensions',
		].map(mod => import(base + mod + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const commands = accessor.get(ICommandService);
			const configuration = accessor.get(IConfigurationService);
			const widgets = accessor.get(IChatWidgetService);
			const views = accessor.get(IViewsService);
			const service = accessor.get(IExtensionService);
			return {
				installed: async () => { await service.whenInstalledExtensionsRegistered(); return !!await service.getExtension('fixture.recovery'); },
				open: async id => { await views.openView(id, true); },
				control: action => commands.executeCommand('fixture.control', action),
				update: ([id, value]) => configuration.updateValue(id, value),
				session: () => widgets.lastFocusedWidget?.viewModel?.sessionResource.toString(),
				focused: () => !!widgets.lastFocusedWidget?.inputEditor.hasTextFocus(),
			};
		});
	});
	assert.equal(await driver.evaluate(d => d.installed()), true, 'Temporary test extension was not discovered');
}

async function resize(width, height) {
	await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(w, h), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

const open = id => driver.evaluate((d, key) => d.open(key), id);
const control = action => driver.evaluate((d, key) => d.control(key), action);
const setting = (key, value) => driver.evaluate((d, pair) => d.update(pair), [key, value]);

async function assertFocused(tree, name) {
	await page.waitForFunction(({ tree, name }) => document.activeElement?.getAttribute('role') === 'tree'
		&& document.activeElement?.getAttribute('aria-label') === tree
		&& document.getElementById(document.activeElement.getAttribute('aria-activedescendant'))?.textContent.includes(name), { tree, name });
}

async function exercise() {
	const input = page.locator('.studio-thread .interactive-input-part:visible .monaco-editor').first();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(question);
	await page.keyboard.press('Enter');
	const reply = page.locator('.studio-thread:visible .interactive-response').getByText(answer, { exact: false }).last();
	await reply.waitFor({ timeout: 30000 });
	await page.locator('.studio-execution-controls:visible').waitFor({ state: 'hidden' });
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(draft);
	await input.locator('.view-lines').getByText(draft).waitFor();
	const session = await driver.evaluate(d => d.session());
	assert.ok(session);
	await setting('aiStudio.advancedMode', true);
	await page.locator('.studio-advanced').first().waitFor();
	await open('fixture.tasks');
	const task = page.getByRole('tree', { name: '项目任务' });
	const notes = page.getByRole('tree', { name: '项目笔记' });
	await task.getByText('任务 710').waitFor();
	await notes.getByText('验收说明').waitFor();
	await open('fixture.tasks');
	await page.keyboard.press('End');
	await assertFocused('项目任务', '任务 710');
	const initial = await control('state');
	await capture('before');
	report.checks.push('An actual extension provides two tree views in advanced mode alongside an answered chat and an unsent draft');

	const error = page.locator('.tree-load-failure:visible');
	const retry = error.getByRole('button', { name: '重新加载' });
	const errorFocused = page.locator('.tree-load-failure button:focus');
	await control('fail');
	await errorFocused.waitFor();
	await error.getByRole('alert').filter({ hasText: '项目任务' }).waitFor();
	assert.equal(await retry.getAttribute('aria-describedby'), await error.getByRole('alert').getAttribute('id'));
	assert.equal(await page.getByText('还没有项目任务。').isVisible(), false);
	assert.equal(await page.getByText('synthetic-fixture-provider-error', { exact: false }).count(), 0);
	await capture('failed');
	report.checks.push('Provider rejection showed a local accessible error instead of an empty view, global toast or raw provider exception');

	await open('fixture.notes');
	await page.keyboard.press('End');
	await assertFocused('项目笔记', '验收说明');
	await open('fixture.tasks');
	await errorFocused.waitFor();
	const firstFailure = await control('state');
	assert.equal(firstFailure.loads, initial.loads + 1);
	await page.keyboard.press('Space');
	await page.waitForFunction(async ({ d, loads }) => (await d.control('state')).loads === loads, { d: driver, loads: firstFailure.loads + 1 });
	await page.locator('.tree-load-failure button:focus:not([aria-disabled])').waitFor();
	await error.getByRole('alert').filter({ hasText: '无法加载' }).waitFor();
	assert.equal((await control('state')).notes, initial.notes);
	report.checks.push('The sibling view stayed keyboard navigable and a failed Space retry kept the recovery control focused');

	await control('hold');
	await page.keyboard.press('Enter');
	await page.locator('.tree-load-failure button[aria-disabled=true]:focus').waitFor();
	await page.waitForFunction(async d => (await d.control('state')).waiting, driver);
	await page.keyboard.press('Enter');
	await page.keyboard.press('Space');
	await control('resume');
	await error.waitFor({ state: 'hidden' });
	await assertFocused('项目任务', '任务 710');
	assert.deepEqual(await control('state'), { loads: firstFailure.loads + 2, notes: initial.notes, waiting: false });
	await capture('restored');
	report.checks.push('Repeated keys while pending launched one request. The resolved tree restored keyboard focus to the previous second row');

	await setting('workbench.colorTheme', 'Studio Dark');
	await page.locator('.monaco-workbench.vs-dark').waitFor();
	await resize(600, 440);
	await open('fixture.tasks');
	await control('fail');
	await errorFocused.waitFor();
	assert.ok(await error.evaluate(el => {
		const rect = el.getBoundingClientRect();
		return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1;
	}));
	await capture('failed-dark-600');
	await control('hold');
	await page.keyboard.press('Enter');
	await page.waitForFunction(async d => (await d.control('state')).waiting, driver);
	await open('fixture.notes');
	await page.keyboard.press('End');
	await assertFocused('项目笔记', '验收说明');
	await control('resume');
	await error.waitFor({ state: 'hidden' });
	await assertFocused('项目笔记', '验收说明');
	assert.equal((await control('state')).notes, initial.notes);
	await capture('sibling-focus-dark-600');
	report.checks.push('In a dark narrow window a delayed successful retry preserved focus after the user moved to another view');

	await resize(1250, 800);
	await setting('aiStudio.advancedMode', false);
	await page.locator('.studio-basic').first().waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+l' : 'Control+l');
	await page.waitForFunction(d => d.focused(), driver);
	await reply.waitFor();
	await input.locator('.view-lines').getByText(draft).waitFor();
	assert.equal(await driver.evaluate(d => d.session()), session);
	assert.equal(report.requests, 1);
	assert.equal(report.pageErrors, 0);
	await capture('chat');
	report.checks.push('Basic mode returned to the same answer, draft and composer focus with no new completion');
}

try {
	await start();
	await exercise();
	if (failure) { throw failure; }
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
