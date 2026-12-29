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
import { reviewAppearance } from './reviewAppearance.mjs';

const before = process.argv.includes('--before');
const output = path.resolve('.build', 'ai-settings-layout' + (before ? '-before' : ''));
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-preferences-')));
const profile = path.join(tmp, 'profile');
const project = path.join(tmp, '示例项目');
const name = '本机模型';
const draft = '修正分页上限';
const reply = '已收到分页问题。';
const report = { before, passed: false, platform: process.platform, shots: [], appearance: {}, checks: [], requests: 0, errors: [] };
let app, page, win, set;
const endpointPath = '/private-route-marker/v1';
const server = http.createServer((req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
	report.requests++;
	if (req.method !== 'POST' || req.url !== endpointPath + '/chat/completions' || req.headers.authorization) {
		report.errors.push('Unexpected request');
		res.writeHead(400).end();
	} else if (report.requests === 1) {
		res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"fixture"}}');
	} else {
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta: { content: reply }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	}
});

const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const settings = () => page.locator('.studio-settings-editor:visible');
const trigger = () => page.locator('.studio-settings-button:visible');
const input = () => page.locator('.studio-thread .chat-input-container .monaco-editor[role=code]:visible').last();
const press = key => page.keyboard.press(key);
async function capture(label) {
	await paint();
	const b64 = await win.evaluate(async w => (await w.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
	await fs.writeFile(path.join(output, label + '.png'), Buffer.from(b64, 'base64'));
	report.shots.push(label);
}

async function open() {
	await trigger().focus();
	await press('Enter');
	await settings().waitFor();
	await paint();
}
async function close() {
	await press('Escape');
	await settings().waitFor({ state: 'hidden' });
	await page.locator('.studio-settings-button:focus').waitFor();
}
async function resize(w, h) {
	await win.evaluate((win, size) => win.setContentSize(...size), [w, h]);
	await page.waitForFunction(([w, h]) => Math.abs(w - innerWidth) < 2 && Math.abs(h - innerHeight) < 2, [w, h]);
	await paint();
}

async function start() {
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(project);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + endpointPath;
	const keylessEndpoint = { endpoint, provider: 'openai' };
	const model = { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': name, 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false, 'git.enabled': false,
		'window.autoDetectColorScheme': false, 'workbench.colorTheme': 'Studio Light', 'workbench.reduceMotion': 'on',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([{ vendor: 'ai-studio', name, settings: { [name]: model } }]));
	app = await launchDesktop(project, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server', '--use-inmemory-secretstorage',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(10000);
	win = await app.browserWindow(page);
	page.on('pageerror', e => report.errors.push(e.message));
	await page.locator('.studio-basic .studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await page.locator('.studio-setup:visible').waitFor({ state: 'hidden' });
	set = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService, ConfigurationTarget }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration'].map(p => import(base + p + '.js')));
		const config = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService));
		return (name, value) => config.updateValue(name, value, ConfigurationTarget.USER_LOCAL);
	});
	await input().locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(draft);
	await input().getByText(draft).waitFor();
	return origin;
}

async function verify(origin) {
	await resize(1250, 800);
	await open();
	const manage = settings().getByRole('button', { name: '管理模型', exact: true });
	await manage.waitFor();
	assert.equal(await manage.evaluate(n => n === document.activeElement), true);
	const status = state => settings().locator('.studio-settings-connection[data-state=' + state + ']');
	await status('configured').waitFor();
	assert.ok((await settings().locator('[data-section=models]').innerText()).includes(origin));
	assert.equal((await settings().innerHTML()).includes('private-route-marker'), false);
	const jump = async id => {
		const link = settings().locator('[data-group=' + id + ']');
		await link.press('Enter');
		await settings().locator('.studio-settings-group h1:focus').waitFor();
		await paint();
		assert.equal(await link.getAttribute('aria-current'), 'location');
	};
	await jump('appearance');
	await settings().locator('[data-theme=light]').press('Enter');
	await page.locator('.studio-light').first().waitFor();
	await settings().locator('[data-theme=light][aria-pressed=true]').waitFor();
	await jump('permissions');
	await jump('project');
	const paths = settings().locator('.studio-settings-paths');
	const toggle = settings().locator('.studio-settings-path-toggle');
	assert.equal(await paths.textContent(), '');
	assert.equal(await settings().locator('.studio-settings-project-name').textContent(), path.basename(project));
	await toggle.press('Enter');
	assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
	assert.ok((await paths.innerText()).includes(project));
	await toggle.press('Space');
	assert.equal(await paths.textContent(), '');
	await toggle.press('Enter');
	await close();
	await open();
	assert.equal(await paths.textContent(), '');
	assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
	await manage.press('Enter');
	await page.locator('.model-configuration-editor:visible').waitFor();
	await press('Escape');
	await page.locator('.model-configuration-editor:visible').waitFor({ state: 'hidden' });
	await page.locator('.studio-settings-button:focus').waitFor();
	await page.locator('.studio-composer-approval:visible').first().press('Enter');
	await settings().locator('[data-section=approval]:focus').waitFor();
	await press('Escape');
	await settings().waitFor({ state: 'hidden' });
	await input().getByText(draft).waitFor();
	assert.equal(report.requests, 0);
	report.checks.push('Keyboard navigation, theme, path disclosure and reset, model and approval entry, Escape and draft preservation without network traffic');
	assert.deepEqual(await fs.readdir(project), []);
	const submit = async () => {
		await input().locator('textarea:visible, .native-edit-context:visible').first().focus();
		await press('Enter');
	};
	await submit();
	await page.getByText('检查连接', { exact: true }).first().waitFor();
	await input().getByText(draft).waitFor();
	await open();
	await status('failed').waitFor();
	report.appearance.failure = await reviewAppearance(settings(), ['.studio-settings-connection']);
	await capture('connection-failed');
	await settings().locator('[data-theme=dark]').press('Enter');
	await page.locator('.studio-dark').first().waitFor();
	await paint();
	report.appearance.failureDark = await reviewAppearance(settings(), ['.studio-settings-connection']);
	await capture('connection-failed-dark');
	await settings().locator('[data-theme=light]').press('Enter');
	await page.locator('.studio-light').first().waitFor();
	await close();
	assert.equal(report.requests, 1);
	await submit();
	await page.getByText(reply, { exact: false }).last().waitFor();
	await open();
	await status('responded').waitFor();
	await capture('connection-responded');
	await set.evaluate(update => update('ai.modelId', 'gpt-5.2-alt'));
	await status('configured').waitFor();
	await set.evaluate(update => update('ai.modelId', ''));
	await status('unconfigured').waitFor();
	await capture('connection-empty');
	assert.equal(await settings().locator('.studio-settings-endpoint').textContent(), '');
	await close();
	assert.equal(report.requests, 2);
	report.checks.push('Only the service origin is shown. Local 401 and successful retry update status. Changing and clearing the model resets response evidence.');
}

async function exercise() {
	const origin = await start();
	await open();
	for (const theme of ['light', 'dark']) {
		await set.evaluate((update, theme) => update('workbench.colorTheme', theme), 'Studio ' + (theme === 'light' ? 'Light' : 'Dark'));
		await page.locator('.studio-' + theme).first().waitFor();
		for (const [width, height] of [[1250, 800], [600, 440]]) {
			await resize(width, height);
			await settings().evaluate(n => n.scrollTo(0, 0));
			if (!before) {
				assert.equal(await settings().locator('.studio-settings-nav').isVisible(), width > 600);
				const overflow = await settings().evaluate(el => [el, ...el.querySelectorAll('.studio-settings-row, .studio-settings-actions, .studio-settings-section')]
					.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
				assert.deepEqual(overflow, []);
				report.appearance[theme + '-' + width] = await reviewAppearance(settings(), [
					'.studio-settings-group h1', '.studio-settings-copy h2', '.studio-settings-copy p:not(:empty)', '.studio-settings-action',
					'.studio-settings-themes button', '.studio-settings-path-toggle', '.studio-settings-connection', '.studio-settings-system-badge',
					...(width > 600 ? ['.studio-settings-nav button'] : []),
				]);
			}
			await capture('model-' + theme + '-' + width);
			await settings().locator('[data-section="project"]').evaluate(n => n.scrollIntoView({ block: 'center' }));
			await capture('project-' + theme + '-' + width);
		}
	}
	await close();
	await input().getByText(draft).waitFor();
	assert.equal(report.requests, 0);
	assert.deepEqual(await fs.readdir(project), []);
	if (!before) {
		await verify(origin);
		// Sending a message may create the local session journal.
		assert.deepEqual((await fs.readdir(project)).filter(entry => entry !== '.ai-studio'), []);
		assert.equal((await fs.readdir(project, { recursive: true })).includes(path.join('.ai-studio', 'config.json')), false);
	}
	assert.deepEqual(report.errors, []);
	report.passed = true;
}

try {
	await exercise();
} catch (error) {
	if (win) { await capture('failed').catch(() => {}); }
	throw error;
} finally {
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
	await set?.dispose().catch(() => {});
	await app?.close();
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
}
