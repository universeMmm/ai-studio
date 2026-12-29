/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

const before = process.argv.includes('--before');
const directory = path.resolve('.build', 'ai-composer-appearance' + (before ? '-before' : ''));
const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-composer-')));
const project = path.join(temp, '示例项目');
const profile = path.join(temp, 'profile');
const draft = '检查输入框菜单并保留草稿';
const report = { before, platform: process.platform, arch: process.arch, passed: false, samples: [], errors: [], requests: 0 };
const add = '.studio-composer-leading > .codicon-add';
const picker = '.studio-model-picker .model-picker-name';
const themes = [['studio-light', 'Studio Light'], ['studio-dark', 'Studio Dark'], ['hc-black', 'Default High Contrast'], ['hc-light', 'Default High Contrast Light']];
let app, page;
const press = key => page.keyboard.press(key);
const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

// Resolve theme colors after compositing the actual menu and row backgrounds.
function inspect(menu) {
	const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
	const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
	const luminance = () => {
		const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
		const linear = c => c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4;
		return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
	};
	const contrast = node => {
		const layers = [];
		for (let e = node; e; e = e.parentElement) { layers.unshift(getComputedStyle(e).backgroundColor); }
		ctx.clearRect(0, 0, 1, 1);
		layers.forEach(paint);
		if (ctx.getImageData(0, 0, 1, 1).data[3] !== 255) { throw new Error('No solid menu background'); }
		const bg = luminance();
		paint(getComputedStyle(node).color);
		const fg = luminance();
		return Math.floor(100 * ((Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05))) / 100;
	};
	const rows = [...menu.querySelectorAll('.monaco-list-row.action:not(.option-disabled)')];
	const focused = rows.find(row => row.classList.contains('focused'));
	const rect = menu.getBoundingClientRect();
	const visible = el => el.textContent.trim() && el.getClientRects().length;
	const texts = {};
	for (const selector of ['.group-header', '.action .title', '.action .description', '.focused .title', '.focused .description']) {
		const nodes = [...menu.querySelectorAll('.monaco-list-row' + selector)].filter(visible);
		if (nodes.length) { texts[selector] = Math.min(...nodes.map(contrast)); }
	}
	return {
		texts, background: getComputedStyle(menu).backgroundColor, rows: rows.length,
		bounded: rect.left >= -1 && rect.top >= -1 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1,
		checked: rows.filter(row => row.getAttribute('aria-checked') === 'true').map(row => row.getAttribute('aria-label')),
		checkmarks: rows.filter(row => row.querySelector('.codicon-check')).length,
		inside: menu.contains(document.activeElement), focused: focused?.getAttribute('aria-label'),
		outline: focused ? getComputedStyle(focused).outline : '',
	};
}

async function sample(kind, theme, width) {
	const button = kind === 'add' ? add : picker;
	await press(process.platform === 'darwin' ? 'Meta+l' : 'Control+l');
	await page.locator('.studio-thread .chat-input-container .monaco-editor[role=code]:focus-within').waitFor();
	await frame();
	await page.locator(button + ':visible').focus();
	await frame();
	await page.locator(button + ':focus').waitFor();
	await press('Enter');
	if (kind === 'model') {
		const model = page.locator('.studio-reasoning-model:visible');
		await model.waitFor();
		await model.focus();
		await frame();
		await press('Enter');
	}
	const menu = page.locator('.action-widget:visible').filter({ has: page.locator('.studio-' + kind + '-menu-item') });
	await menu.waitFor();
	await frame();
	const initial = await menu.evaluate(inspect);
	await press('ArrowDown');
	await frame();
	const next = await menu.evaluate(inspect);
	const name = kind + '-' + theme + '-' + width;
	report.samples.push({ name, kind, theme, width, initial, next });
	await page.screenshot({ path: path.join(directory, name + '.png'), scale: 'css' });
	await press('Escape');
	await menu.waitFor({ state: 'hidden' });
	await frame();
	await page.locator(button + ':focus').waitFor();
}

async function run() {
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.mkdir(project);
	const endpoint = 'http://127.0.0.1:1/v1';
	const keylessEndpoint = { endpoint, provider: 'openai' };
	const models = ['Studio A', 'Studio B'].map((name, index) => ({
		name, vendor: 'ai-studio', settings: { [name]: { modelId: index ? 'gpt-5' : 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint } },
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify(models));
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': 'gpt-5.2', 'ai.modelName': models[0].name, 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'security.workspace.trust.enabled': false, 'ai.index.enabled': false, 'telemetry.telemetryLevel': 'off', 'git.enabled': false,
		'update.mode': 'none', 'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'window.autoDetectColorScheme': false,
		'workbench.colorTheme': 'Studio Light', 'workbench.reduceMotion': 'on',
	}));
	app = await launchDesktop(project, profile, path.join(temp, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server']);
	page = await app.firstWindow();
	page.setDefaultTimeout(8000);
	page.on('pageerror', error => report.errors.push(error.message));
	await page.route('http://127.0.0.1:1/**', route => { report.requests++; return route.abort(); });
	await page.locator('.studio-basic .studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await page.locator(picker + ':visible').filter({ hasText: models[0].name }).waitFor({ timeout: 20000 });
	const win = await app.browserWindow(page);
	const editor = page.locator('.studio-thread .chat-input-container .monaco-editor[role=code]:visible').last();
	await editor.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(draft);
	await editor.locator('.view-lines').getByText(draft).waitFor();
	for (const [theme, name] of themes) {
		await page.evaluate(async name => {
			const base = location.href.split('/out/')[0] + '/out/vs/';
			const [{ WorkbenchContributionsRegistry }, { IConfigurationService }] = await Promise.all(
				['workbench/common/contributions', 'platform/configuration/common/configuration'].map(p => import(base + p + '.js')));
			await WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService).updateValue('workbench.colorTheme', name));
		}, name);
		await page.locator('.monaco-workbench.' + theme).waitFor();
		for (const size of [[1250, 800], [600, 440]]) {
			await win.evaluate((w, size) => w.setContentSize(...size), size);
			await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, size);
			await frame();
			for (const kind of ['add', 'model']) { await sample(kind, theme, size[0]); }
			await editor.locator('.view-lines').getByText(draft).waitFor();
		}
	}
	assert.equal(report.requests, 0);
	assert.deepEqual(report.errors, []);
	assert.deepEqual(await fs.readdir(project), []);
	if (!before) {
		assert.equal(report.samples.length, themes.length * 4);
		for (const { name, kind, initial, next } of report.samples) {
			assert.notEqual(initial.focused, next.focused, name);
			if (kind === 'add') { assert.ok(next.texts['.focused .description'] >= 4.5, name); }
			for (const state of [initial, next]) {
				assert.ok(state.inside && state.bounded && state.focused, name + JSON.stringify(state));
				assert.match(state.outline, /solid [1-9]/, name + JSON.stringify(state));
				assert.ok(state.texts['.group-header'] >= 4.5 && state.texts['.focused .title'] >= 4.5
					&& Object.values(state.texts).every(value => value >= 4.5), name + JSON.stringify(state));
				if (kind === 'model') {
					assert.deepEqual(state.checked, [models[0].name], name);
					assert.equal(state.checkmarks, 1, name);
				}
			}
		}
	}
	report.passed = true;
}

try {
	await fs.mkdir(directory, { recursive: true });
	await run();
} catch (error) {
	await page?.screenshot({ path: path.join(directory, 'error.png') }).catch(() => {});
	throw error;
} finally {
	await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify({ ...report, samples: report.samples.length }));
	await app?.close();
	await fs.rm(temp, { recursive: true, force: true });
}
