/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { reviewAppearance } from './reviewAppearance.mjs';

const before = process.argv.includes('--before');
const background = process.env.VSCODE_TEST_BACKGROUND === '1';
const directory = path.resolve('.build', 'ai-home-layout' + (background ? '-background' : '') + (before ? '-before' : ''));
const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-home-layout-')));
const project = path.join(temp, '示例项目-' + 'long-name-'.repeat(6) + '客户端');
const profile = path.join(temp, 'profile');
const report = { platform: process.platform, arch: process.arch, background, passed: false, screens: {}, errors: [], checks: [] };
const sizes = [[1250, 800], [1512, 859], [901, 650], [900, 650], [899, 650], [761, 560], [760, 560], [759, 560], [600, 440]];
let app, page, settings, win;
const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const set = (name, value) => settings.evaluate((update, data) => update(...data), [name, value]);

async function shot(name) {
	await frame();
	const png = await win.evaluate(async w => (await w.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
	await fs.writeFile(path.join(directory, name + '.png'), Buffer.from(png, 'base64'));
}

async function resize(width, height, scale = 1) {
	await win.evaluate((w, [a, b]) => w.setContentSize(a, b), [width, height]);
	await page.waitForFunction(([w, h, scale]) => Math.abs(innerWidth * scale - w) <= 2 && Math.abs(innerHeight * scale - h) <= 2, [width, height, scale]);
	await frame();
}

async function observe(name) {
	await shot(name);
	const result = await page.evaluate(() => {
		const nodes = {
			back: '.studio-window-button:first-child', forward: '.studio-window-button:nth-child(2)',
			nav: '.studio-window-navigation', toggle: '.studio-window-button[aria-pressed]', home: '.studio-home',
			project: '.studio-title-project', title: '.studio-title-text', theme: '.studio-theme-button', settings: '.studio-settings-button',
			review: '.studio-review', editor: '.studio-chat-editor', content: '.studio-thread .interactive-session',
			heading: '.studio-welcome h1', composer: '.studio-thread .chat-input-container', text: '.studio-thread .chat-editor-container',
			add: '.studio-composer-leading > .codicon-add', approval: '.studio-composer-approval',
			model: '.studio-model-picker .model-picker-name', execute: '.studio-thread .chat-execute-toolbar',
			more: '.studio-thread .chat-input-toolbar .codicon-toolbar-more',
			setup: '.studio-setup', example: '.studio-example',
		};
		const boxes = {};
		const issues = [];
		for (const [key, selector] of Object.entries(nodes)) {
			if (key === 'project' && innerWidth <= 370) { continue; }
			const el = [...document.querySelectorAll(selector)].find(n => n.getClientRects().length);
			if (!el) { issues.push(key + ':absent'); continue; }
			const rect = el.getBoundingClientRect();
			boxes[key] = [rect.x, rect.y, rect.width, rect.height, el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight].map(Math.round);
			if (!rect.width || rect.left < -1 || rect.right > innerWidth + 1 || rect.top < -1 || rect.bottom > innerHeight + 1) { issues.push(key + ':clipped'); }
			if (['back', 'forward', 'toggle', 'home', 'theme', 'settings', 'review', 'add', 'approval', 'model', 'more', 'setup', 'example'].includes(key)) {
				if (!el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) { issues.push(key + ':covered'); }
				if (Math.min(rect.width, rect.height) < 28) { issues.push(key + ':small'); }
			}
		}
		const side = document.querySelector('.studio-session-navigation');
		const label = document.querySelector('.studio-model-picker .chat-input-picker-label');
		if (!label || label.scrollWidth > label.clientWidth + 1) { issues.push('model:truncated'); }
		if (document.querySelector('.studio-team-mode')?.getClientRects().length) { issues.push('emptyTeam:visible'); }
		const title = document.querySelector('.titlebar-center').getBoundingClientRect();
		if (side?.getClientRects().length && Math.abs(title.left - boxes.editor[0]) > 2) { issues.push('title:misaligned'); }
		return { width: innerWidth, height: innerHeight, sidebar: !!side?.getClientRects().length, issues, boxes };
	});
	report.screens[name] = result;
	if (!before) {
		const selectors = ['.studio-welcome h1', '.studio-setup', '.studio-example', '.studio-title-text', '.studio-model-picker .chat-input-picker-label'];
		if (result.sidebar) {
			selectors.push('.studio-project-name', '.studio-project-disclosure', '.studio-new-button', '.studio-session-empty', '.studio-workspace-status');
		}
		result.appearance = await reviewAppearance(page.locator('.monaco-workbench'), selectors, '.studio-welcome-actions button, .studio-session-navigation button');
	}
}

async function navigation() {
	const disclosure = page.locator('.studio-project-disclosure');
	const project = page.locator('.studio-project-switcher');
	const search = page.locator('.studio-nav-search-toggle');
	const filter = page.locator('.studio-nav-filter');
	await disclosure.press('Space');
	await project.waitFor({ state: 'hidden' });
	assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
	await search.press('Enter');
	await filter.fill('找不到的会话');
	await page.getByText('没有匹配的会话', { exact: true }).waitFor();
	await filter.press('Escape');
	assert.equal(await filter.inputValue(), '');
	await project.waitFor();
	await filter.press('Escape');
	await page.locator('.studio-nav-search-toggle:focus').waitFor();
	await project.waitFor({ state: 'hidden' });
	await disclosure.press('Enter');
	await project.waitFor();
	assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
	assert.ok(await disclosure.evaluate(node => document.activeElement === node));
	assert.equal(await disclosure.locator('.codicon').evaluate(node => getComputedStyle(node).transitionDuration), '0s');
	await set('workbench.reduceMotion', 'off');
	await page.locator('.monaco-workbench:not(.monaco-reduce-motion)').waitFor();
	if (!await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)) {
		assert.equal(await disclosure.locator('.codicon').evaluate(node => getComputedStyle(node).transitionDuration), '0.16s');
	}
	await set('workbench.reduceMotion', 'on');
	await page.locator('.monaco-reduce-motion').first().waitFor();
	report.checks.push('Collapsed project, temporarily exposed search results, restored the group and keyboard focus. Checked motion settings.');
}

async function inspectModal(selector) {
	const root = page.locator(selector + ':visible');
	await root.waitFor();
	await frame();
	const actual = await root.evaluate(node => {
		const modal = node.closest('.modal-editor-part').getBoundingClientRect();
		const rect = node.getBoundingClientRect();
		const active = document.activeElement;
		const focus = active.getBoundingClientRect();
		return {
			width: modal.width, height: modal.height,
			bounded: modal.left >= 0 && modal.right <= innerWidth + 1 && modal.top >= 0 && modal.bottom <= innerHeight + 1,
			overflow: node.scrollWidth - node.clientWidth, active: active.className,
			visible: node.contains(active) && focus.top >= rect.top - 1 && focus.bottom <= rect.bottom + 1
				&& active.contains(document.elementFromPoint(focus.x + focus.width / 2, focus.y + focus.height / 2)),
		};
	});
	assert.ok(actual.bounded && actual.overflow <= 1 && actual.visible, selector + ' ' + JSON.stringify(actual));
	return actual;
}

async function keyboard() {
	const press = key => page.keyboard.press(key);
	const activate = async selector => {
		await page.locator(selector).focus();
		await press('Enter');
		await frame();
	};
	const editor = page.locator('.studio-thread .chat-input-container .monaco-editor[role=code]:visible').last();
	const draft = '保留这一条草稿';
	await press(process.platform === 'darwin' ? 'Meta+l' : 'Control+l');
	await editor.locator('.view-lines').waitFor();
	await page.keyboard.insertText(draft);
	await editor.locator('.view-lines').getByText(draft).waitFor();
	await press('Tab');
	const add = '.studio-composer-leading > .codicon-add';
	await page.locator(add + ':focus').waitFor();
	await press('Enter');
	await page.getByRole('menuitem', { name: '引入旧会话', exact: true }).waitFor();
	await shot('zoom-menu');
	await press('Escape');
	await page.locator(add + ':focus').waitFor();
	await press('Tab');
	await page.locator('.studio-composer-approval:focus').waitFor();
	await press('Tab');
	await page.locator('.studio-model-picker .model-picker-name:focus').waitFor();
	report.checks.push('Reached attachment, approval and model buttons at 200%. Escape restored the attachment button.');
	await set('workbench.reduceTransparency', 'on');
	await page.locator('.monaco-reduce-transparency').first().waitFor();
	await activate('.studio-example');
	const dialog = page.locator('.studio-example-dialog[open]');
	await dialog.waitFor();
	await shot('zoom-example');
	await press('Tab');
	await page.locator('.studio-example-toggle:focus').waitFor();
	await press('Enter');
	await dialog.getByText('输入 150 得到 100', { exact: false }).waitFor();
	await press('Tab');
	await page.locator('.studio-example-compare:focus').waitFor();
	await shot('zoom-example-next');
	report.dialog = await dialog.evaluate(node => ({
		backdrop: getComputedStyle(node, '::backdrop').backgroundColor,
		overflow: node.scrollWidth - node.clientWidth,
	}));
	await press('Escape');
	await page.locator('.studio-example:focus').waitFor();
	await editor.locator('.view-lines').getByText(draft).waitFor();
	report.checks.push('Read the offline example, toggled its selection, tabbed to comparison and escaped to the opener with the draft intact.');
	assert.match(report.dialog.backdrop, /^rgb\(/);
	assert.equal(report.dialog.overflow, 0);
	report.modals = {};
	for (const [button, selector, last] of [['.studio-setup', '.model-configuration-editor', '.model-configuration-save-btn'], ['.studio-settings-button', '.studio-settings-editor', '.studio-settings-switch']]) {
		await activate(button);
		await shot('zoom-' + selector.slice(1));
		const first = await inspectModal(selector);
		const target = page.locator(selector + ' ' + last + ':focus');
		for (let i = 0; i < 25 && !await target.count(); i++) { await press('Tab'); }
		await target.waitFor();
		await shot('zoom-' + selector.slice(1) + '-end');
		report.modals[selector] = { first, last: await inspectModal(selector) };
		await press('Escape');
		await page.locator(selector).waitFor({ state: 'hidden' });
	}
	await editor.locator('.view-lines').getByText(draft).waitFor();
	const side = '.studio-window-button[aria-pressed]';
	await activate(side);
	await page.locator('.studio-session-navigation:visible').waitFor();
	await shot('zoom-sidebar');
	assert.ok(await page.locator('.studio-session-navigation:visible').evaluate(n => n.clientWidth >= innerWidth - 3));
	await page.locator('.studio-new-button:visible').focus();
	await press('F6');
	await page.locator('.studio-session-navigation:visible').waitFor({ state: 'hidden' });
	await editor.locator('.view-lines').getByText(draft).waitFor();
	await activate(side);
	await page.locator('.studio-session-navigation:visible').waitFor();
	await activate('.studio-review');
	await page.locator('.studio-inspector-close:visible').waitFor();
	await shot('zoom-review');
	assert.equal(await page.locator('.studio-session-navigation:visible').count(), 0);
	assert.ok(await page.locator('.studio-inspector-close:visible').evaluate(n => n.getBoundingClientRect().right <= innerWidth));
	await press('Escape');
	await page.locator('.studio-review:focus').waitFor();
	if (await page.locator('.studio-session-navigation:visible').count()) { await activate(side); }
	await page.locator('.studio-session-navigation:visible').waitFor({ state: 'hidden' });
	await press(process.platform === 'darwin' ? 'Meta+l' : 'Control+l');
	await editor.locator('.view-lines').getByText(draft).waitFor();
	await shot('zoom-returned');
	report.checks.push('Opened project navigation and review, then returned to the unsent draft.');
	await activate('.studio-review');
	await page.locator('.studio-inspector-close:visible').waitFor();
	await activate(side);
	await page.locator('.studio-session-navigation:visible').waitFor();
	await page.locator('.studio-inspector-close:visible').waitFor({ state: 'hidden' });
	await activate(side);
	await activate('.studio-review');
	await page.locator('.studio-inspector-close:visible').waitFor();
	await resize(938, 650, 2);
	await shot('zoom-469');
	assert.ok(await page.locator('.studio-inspector:visible').evaluate(n => n.clientWidth > 420));
	await resize(940, 650, 2);
	await shot('zoom-470');
	assert.ok(await page.locator('.studio-inspector-metric > span:not(.codicon)').evaluateAll(labels =>
		labels.length === 3 && labels.every(label => label.getBoundingClientRect().height <= 19)));
	assert.ok(await page.locator('.studio-chat-editor:visible').evaluate(n => n.clientWidth >= 299));
	await page.locator('.studio-inspector:visible').waitFor();
	await resize(1250, 800, 2);
	await editor.locator('.view-lines').getByText(draft).waitFor();
	await activate(side);
	await page.locator('.studio-session-navigation:visible').waitFor();
	await page.locator('.studio-inspector-close:visible').waitFor({ state: 'hidden' });
	await activate(side);
	await resize(600, 440, 2);
	report.checks.push('F6, reverse pane changes and resizing across the single-pane breakpoint kept the unsent draft.');
}

async function exercise() {
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.mkdir(project);
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'ai.index.enabled': false, 'telemetry.telemetryLevel': 'off',
		'update.mode': 'none', 'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false,
		'window.autoDetectColorScheme': false, 'workbench.colorTheme': 'Studio Light', 'workbench.reduceMotion': 'on',
	}));
	app = await launchDesktop(project, profile, path.join(temp, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND', '--locale=en']);
	page = await app.firstWindow();
	page.setDefaultTimeout(9000);
	win = await app.browserWindow(page);
	page.on('pageerror', e => report.errors.push(e.message));
	await page.locator('.studio-basic .studio-setup:visible').waitFor({ timeout: 45000 });
	await page.locator('.studio-theme-button').waitFor();
	settings = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService, ConfigurationTarget }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration'].map(p => import(base + p + '.js')));
		const config = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService));
		return (name, value) => config.updateValue(name, value, ConfigurationTarget.USER_LOCAL);
	});
	if (!before) { await navigation(); }
	for (const [theme, setting] of [['hc-black', 'Default High Contrast'], ['hc-light', 'Default High Contrast Light'], ['light', 'Studio Light'], ['dark', 'Studio Dark']]) {
		const highContrast = theme.startsWith('hc-');
		const matrix = highContrast ? [sizes[0], sizes.at(-1)] : sizes;
		await set('workbench.colorTheme', setting);
		await page.locator('.monaco-workbench.' + (highContrast ? theme : 'studio-' + theme)).waitFor();
		for (const [width, height] of matrix) {
			await resize(width, height);
			await observe(theme + '-' + width);
		}
		await resize(1250, 800);
		await set('window.zoomLevel', Math.log(2) / Math.log(1.2));
		await page.waitForFunction(() => Math.abs(innerWidth - 625) < 2);
		for (const [width, height] of matrix) {
			await resize(width, height, 2);
			await observe(theme + '-zoom-' + width);
		}
		if (!before && theme === 'dark') { await keyboard(); }
		await set('window.zoomLevel', 0);
		await page.waitForFunction(() => innerWidth === 600);
		if (!before && theme === 'dark') {
			await resize(1250, 800);
			const toggle = page.locator('.studio-window-button[aria-pressed]');
			if (await toggle.getAttribute('aria-pressed') === 'false') { await toggle.press('Enter'); }
			await page.locator('.studio-session-navigation:visible').waitFor();
			await page.locator('.studio-review').press('Enter');
			await page.locator('.studio-inspector-close:visible').waitFor();
			await resize(600, 440);
			await set('window.zoomLevel', Math.log(2) / Math.log(1.2));
			await page.waitForFunction(() => innerWidth === 300);
			await frame();
			await set('window.zoomLevel', 0);
			await resize(1250, 800);
			await page.locator('.studio-inspector-close:visible').waitFor();
			await page.locator('.studio-session-navigation:visible').waitFor();
			await shot('wide-restored');
			report.wideInspector = await page.locator('.studio-inspector:visible').evaluate(n => n.clientWidth);
			assert.ok(report.wideInspector >= 260, 'Inspector still compressed at ' + report.wideInspector);
			report.checks.push('Returned from zoom to the original wide layout with navigation and review visible.');
		}
	}
	if (!before) {
		for (const [name, screen] of Object.entries(report.screens)) {
			assert.deepEqual(screen.issues, [], name);
			assert.equal(screen.sidebar, screen.width >= 760, name);
			assert.ok(screen.boxes.content[4] <= 1 && screen.boxes.content[5] <= 1, 'Overflow on ' + name);
		}
	}
	assert.deepEqual(report.errors, []);
	assert.deepEqual(await fs.readdir(project), []);
	report.window = await win.evaluate(w => ({ visible: w.isVisible(), focused: w.isFocused(), focusable: w.isFocusable() }));
	if (background) { assert.deepEqual(report.window, { visible: false, focused: false, focusable: false }); }
	report.passed = true;
}

try {
	await fs.mkdir(directory, { recursive: true });
	await exercise();
} catch (error) {
	if (page) { await shot('error').catch(() => {}); }
	throw error;
} finally {
	await fs.writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify({ ...report, screens: Object.keys(report.screens).length }));
	await settings?.dispose().catch(() => {});
	await app?.close();
	await fs.rm(temp, { recursive: true, force: true });
}
