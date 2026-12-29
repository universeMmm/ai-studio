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
const output = path.resolve('.build', 'ai-model-layout' + (before ? '-before' : ''));
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-model-layout-')));
const profile = path.join(tmp, 'profile');
const project = path.join(tmp, '示例项目');
const name = '本机分页助手';
const modelId = 'studio-test-01';
const draft = '修正分页上限';
const report = { before, platform: process.platform, arch: process.arch, passed: false, checks: [], shots: [], requests: 0, errors: [], appearance: {} };
let app, page, win, set;
const server = http.createServer((req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
	report.requests++;
	if (req.method !== 'GET' || req.url !== '/v1/models' || req.headers.authorization) {
		report.errors.push('Unexpected request');
		res.writeHead(400).end();
	}
});

const form = () => page.locator('.model-configuration-editor:visible');
const field = label => form().getByLabel(label, { exact: true });
const setup = () => page.locator('.studio-setup:visible');
const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const input = () => page.locator('.studio-thread .chat-input-container .monaco-editor[role=code]:visible').last();
const press = key => page.keyboard.press(key);
async function capture(label) {
	await paint();
	const b64 = await win.evaluate(async w => (await w.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
	await fs.writeFile(path.join(output, label + '.png'), Buffer.from(b64, 'base64'));
	report.shots.push(label);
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
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false, 'git.enabled': false,
		'window.autoDetectColorScheme': false, 'workbench.colorTheme': 'Studio Light', 'workbench.reduceMotion': 'on',
	}));
	app = await launchDesktop(project, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server', '--use-inmemory-secretstorage',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(10000);
	win = await app.browserWindow(page);
	page.on('pageerror', e => report.errors.push(e.message));
	await page.locator('.studio-basic .studio-welcome h1:visible').waitFor({ timeout: 45000 });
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
	await setup().press('Enter');
	await form().waitFor();
	return origin + '/v1';
}

async function samples(stage) {
	for (const theme of ['light', 'dark']) {
		await set.evaluate((update, theme) => update('workbench.colorTheme', theme), 'Studio ' + (theme === 'light' ? 'Light' : 'Dark'));
		await page.locator('.studio-' + theme).first().waitFor();
		for (const [width, height] of [[1250, 800], [600, 440]]) {
			await resize(width, height);
			await field('配置名称').focus();
			await form().locator('.model-configuration-form-body').evaluate(n => n.scrollTo(0, 0));
			const label = stage + '-' + theme + '-' + width;
			await capture(label);
			if (!before) { await verifyLayout(stage, label); }
		}
	}
}

async function verifyLayout(stage, label) {
	assert.equal(await form().locator('.model-configuration-list').isVisible(), stage === 'edit');
	const issues = await form().evaluate(root => [root, ...root.querySelectorAll('.model-configuration-form, .model-configuration-form-body, .model-configuration-form-field, .model-configuration-check, .model-configuration-form-actions, .model-configuration-model-id-row, .model-configuration-select')]
		.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
	assert.deepEqual(issues, []);
	report.appearance[label] = await reviewAppearance(form(), [
		'.model-configuration-form-title', '.model-configuration-form-field label', '.model-configuration-form-section-title',
		'.model-configuration-check span', '.model-configuration-check-hint', '.model-configuration-save-btn', '.model-configuration-fetch-models',
		...(stage === 'edit' ? ['.model-configuration-list-item-name', '.model-configuration-list-item-model', '.model-configuration-keyless'] : []),
	]);
}

async function verifyErrors(save) {
	const nameField = field('配置名称');
	const provider = form().locator('.model-configuration-provider-trigger');
	const endpoint = field('服务地址');
	const key = form().locator('input[type=password]');
	const id = field('模型 ID');
	await nameField.focus();
	for (const control of [provider, endpoint, key, id]) {
		await press('Tab');
		assert.equal(await control.evaluate(el => el === document.activeElement), true);
	}
	const invalid = async (control, text) => {
		await save.press('Enter');
		await form().locator('.model-configuration-error').filter({ hasText: text }).waitFor();
		assert.ok(await control.evaluate(el => el === document.activeElement && el.getAttribute('aria-invalid') === 'true'
			&& document.getElementById(el.getAttribute('aria-errormessage'))?.closest('.model-configuration-form-field') === el.closest('.model-configuration-form-field')));
	};
	await invalid(nameField, '名称');
	await nameField.fill(name);
	await invalid(id, '模型 ID');
	await id.fill(modelId);
	await endpoint.fill('invalid');
	await invalid(endpoint, 'HTTP');
	await capture('address-error');
	await endpoint.fill('https://model.invalid/v1');
	await invalid(key, '密钥');
	await key.fill('synthetic-non-secret');
	await endpoint.fill('http://127.0.0.1');
	await endpoint.fill('http://127.0.0.1:1');
	const hint = form().locator('.model-configuration-key-hint');
	assert.match(await hint.innerText(), /已清空/);
	assert.equal(await hint.getAttribute('id'), await key.getAttribute('aria-describedby'));
	assert.ok(await hint.evaluate(n => Math.abs(n.getBoundingClientRect().left - n.previousElementSibling.getBoundingClientRect().left) < 1));
	await capture('credential-change');
	assert.equal(await key.inputValue(), '');
	assert.equal(await form().locator('[aria-invalid=true]').count(), 0);
	assert.equal(report.requests, 0);
	assert.equal(await form().locator('.model-configuration-list-item').count(), 0);
	report.checks.push('Tab reaches provider and address before credentials and model ID. Errors identify and focus the field without publishing the form.');
}

async function verifyList() {
	const fetch = form().locator('.model-configuration-fetch-models');
	const begin = async () => {
		const arrival = once(server, 'request', { signal: AbortSignal.timeout(10000) });
		await fetch.press('Enter');
		const [req, res] = await arrival;
		assert.equal(req.method, 'GET');
		assert.equal(await fetch.innerText(), '取消获取');
		assert.ok(await fetch.evaluate(n => document.activeElement === n));
		return res;
	};
	const first = await begin();
	const closed = once(first, 'close', { signal: AbortSignal.timeout(10000) });
	await press('Enter');
	await closed;
	await form().locator('.model-configuration-model-list-status').filter({ hasText: '已取消' }).waitFor();
	assert.equal(await field('模型 ID').inputValue(), modelId);
	const second = await begin();
	await field('配置名称').focus();
	second.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: modelId }, { id: 'studio-test-02' }] }));
	await form().locator('.model-configuration-model-id-trigger:visible').waitFor();
	assert.ok(await field('配置名称').evaluate(n => n === document.activeElement));
	await capture('list-verified');
	await reviewAppearance(form(), ['.model-configuration-check[data-state=verified] span', '.model-configuration-model-list-status', '.model-configuration-manual-model']);
	assert.equal(report.requests, 2);
	report.checks.push('Enter cancels a pending list request. A late result does not move focus away from the name field. Both requests used an explicitly authorized local service.');
}

async function verifyDuplicateAtZoom() {
	await set.evaluate(update => update('workbench.colorTheme', 'Default High Contrast'));
	await page.locator('.monaco-workbench.hc-black').waitFor();
	const zoom = factor => win.evaluate((w, factor) => w.webContents.setZoomFactor(factor), factor);
	try {
		await zoom(2);
		await page.waitForFunction(() => Math.abs(innerWidth - 300) < 2);
		await form().locator('.model-configuration-save-btn').press('Enter');
		await form().locator('.model-configuration-error').filter({ hasText: '已存在' }).waitFor();
		await capture('duplicate-hc-200');
		assert.ok(await field('配置名称').evaluate(el => {
			const root = el.closest('.model-configuration-editor');
			const box = root.getBoundingClientRect();
			const error = document.getElementById(el.getAttribute('aria-errormessage'));
			return el.matches(':focus-visible') && root.scrollWidth <= root.clientWidth + 1 && [el, error].every(n => {
				const rect = n.getBoundingClientRect();
				return rect.top >= box.top && rect.bottom <= box.bottom && rect.left >= box.left && rect.right <= box.right;
			});
		}), 'The focused field and its error must both fit in the model editor at 200%');
		report.appearance['duplicate-hc-200'] = await reviewAppearance(form(), ['.model-configuration-error', '.model-configuration-form-field label']);
	} finally {
		await zoom(1);
		await page.waitForFunction(() => Math.abs(innerWidth - 600) < 2);
		await set.evaluate(update => update('workbench.colorTheme', 'Studio Dark'));
		await page.locator('.studio-dark').first().waitFor();
	}
}

async function verifySaved() {
	const selected = form().locator('.model-configuration-select[aria-current=true]');
	await selected.waitFor();
	assert.match(await selected.innerText(), /本机分页助手/);
	await form().locator('.model-configuration-add-btn').press('Enter');
	await field('配置名称').fill(name);
	await field('模型 ID').fill('studio-test-02');
	await verifyDuplicateAtZoom();
	assert.equal(await form().locator('.model-configuration-list-item').count(), 1);
	await form().locator('.model-configuration-select').press('Enter');
	await selected.waitFor();
	assert.ok(await field('配置名称').evaluate(el => document.activeElement === el), 'Selecting the saved model should restore keyboard focus');
	assert.equal(await field('模型 ID').inputValue(), modelId);
	assert.ok(await form().locator('.model-configuration-keyless input').isChecked());
	report.checks.push('Saved selection is accessible. Duplicate name rejected and reopening the saved group preserves the model and local approval.');
}

async function verifyPendingSave(endpoint) {
	// Hold a single update in this renderer, then let the real service persist it.
	const gate = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/workbench/';
		const [{ WorkbenchContributionsRegistry }, { ILanguageModelsConfigurationService }] = await Promise.all(
			['common/contributions', 'contrib/chat/common/languageModelsConfiguration'].map(p => import(base + p + '.js')));
		const service = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(ILanguageModelsConfigurationService));
		const update = service.updateLanguageModelsProviderGroup;
		const wait = Promise.withResolvers();
		service.updateLanguageModelsProviderGroup = async function (...args) {
			service.updateLanguageModelsProviderGroup = update;
			await wait.promise;
			return update.apply(this, args);
		};
		return wait.resolve;
	});
	const save = form().locator('.model-configuration-save-btn');
	const alternate = '备用本机助手';
	const nextId = 'studio-test-02';
	try {
		await field('配置名称').fill(alternate);
		await save.press('Enter');
		assert.equal(await save.getAttribute('aria-busy'), 'true');
		await form().locator('.model-configuration-add-btn').press('Enter');
		await field('配置名称').fill('还在编辑');
		await field('服务地址').fill(endpoint);
		await form().locator('.model-configuration-keyless input').check();
		await field('模型 ID').fill(nextId);
	} finally {
		await gate.evaluate(release => release());
		await gate.dispose();
	}
	const remove = form().getByRole('button', { name: '删除配置「' + alternate + '」' });
	await remove.waitFor();
	assert.equal(await field('配置名称').inputValue(), '还在编辑', 'Late save discarded the newer form');
	assert.ok(await field('模型 ID').evaluate(el => el === document.activeElement));
	await remove.press('Enter');
	await form().locator('.model-configuration-list').waitFor({ state: 'hidden' });
	assert.equal(await field('配置名称').inputValue(), '还在编辑', 'Deleting another configuration discarded the new draft');
	assert.equal(await field('服务地址').inputValue(), endpoint);
	assert.equal(await field('模型 ID').inputValue(), nextId);
	assert.ok(await form().locator('.model-configuration-keyless input').isChecked());
	report.checks.push('A delayed update and deletion of another model preserve all fields in the new unsaved form.');
}

async function exercise() {
	const endpoint = await start();
	await samples('new');
	await resize(1250, 800);
	const save = form().locator('.model-configuration-save-btn');
	if (!before) { await verifyErrors(save); }
	await field('配置名称').fill(name);
	await field('服务地址').fill(endpoint);
	await form().locator('.model-configuration-keyless input').check();
	if (!before) { assert.equal(await form().locator('.model-configuration-key-hint').textContent(), ''); }
	await field('模型 ID').fill(modelId);
	if (!before) { await verifyList(); }
	await save.click();
	await form().locator('.model-configuration-list-item.selected').filter({ hasText: name }).waitFor();
	await samples('edit');
	if (!before) {
		await verifySaved();
		await verifyPendingSave(endpoint);
	}
	await press('Escape');
	await form().waitFor({ state: 'hidden' });
	await input().getByText(draft).waitFor();
	if (!before) { assert.ok(await input().evaluate(el => el.contains(document.activeElement)), 'Closing model management must return to the unsent draft'); }
	assert.deepEqual(await fs.readdir(project), []);
	assert.deepEqual(report.errors, []);
	assert.equal(report.requests, before ? 0 : 2);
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
