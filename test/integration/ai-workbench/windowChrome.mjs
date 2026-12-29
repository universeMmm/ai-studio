/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

assert.equal(process.platform, 'darwin', 'The native macOS title bar requires a Mac runner');
const before = process.argv.includes('--before');
const simple = process.argv.includes('--simple-fullscreen');
const nativeFullscreen = process.argv.includes('--native-fullscreen');
assert.ok(!(simple && nativeFullscreen), 'Run the two fullscreen paths separately');
const mode = simple ? 'simple' : nativeFullscreen ? 'native' : 'windowed';
const output = path.resolve('.build', 'ai-window-chrome' + (before ? '-before' : '') + (mode === 'windowed' ? '' : '-' + mode));
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-window-')));
const profile = path.join(tmp, 'profile');
const project = '示例项目 ' + '超长目录与中英文混排-Long-Project-Name-'.repeat(3) + '分页验证';
const folder = path.join(tmp, project);
const draft = '保留草稿不发送';
const report = {
	platform: process.platform, arch: process.arch, before, mode, passed: false, pageErrors: 0,
	fixture: 'Temporary local folder and isolated profile. Window transitions target the Playwright page’s own Electron BrowserWindow.',
	limits: 'Native traffic light origin and layout reservation, DOM hit tests and CSS drag declarations only. No system mouse drag or native control clicks.',
	nativeFullscreen: nativeFullscreen ? 'pending' : 'not tested',
	simpleFullscreen: simple ? 'Direct Electron diagnostic only. Setting window.nativeFullScreen=false would replace Studio’s custom title bar.' : 'not tested',
	checks: [], transitions: [], samples: {}, screenshots: [],
};
let app, page, win;
const controlSelector = '.studio-window-button, .studio-home, .studio-theme-button, .studio-settings-button, .studio-review';
const title = () => page.locator('.part.titlebar:visible');
const sidebar = () => title().locator('.studio-window-button[aria-pressed]');
const editor = () => page.locator('.studio-thread .interactive-input-part .monaco-editor[role=code]:visible').last();

async function start() {
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(folder);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false, 'git.enabled': false,
		'window.autoDetectColorScheme': false, 'window.nativeFullScreen': true, 'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Studio Light',
	}));
	app = await launchDesktop(folder, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	win = await app.browserWindow(page);
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => { report.pageErrors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol), route => route.abort());
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await page.locator('.studio-basic.studio-light .studio-home:visible').waitFor();
	await win.evaluate(w => { w.show(); w.focus(); });
	await page.bringToFront();
	await resize(1250, 800);
	await editor().locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(draft);
	await editor().locator('.view-lines').getByText(draft).waitFor();
}

// On macOS setFullScreen() returns before the transition. A resized viewport
// or a workbench class alone must never count as native fullscreen.
async function fullscreen(enabled) {
	const event = await win.evaluate((w, { enabled, simple }) => new Promise(resolve => {
		const state = () => ({
			native: w.isFullScreen(), simple: w.isSimpleFullScreen(), size: w.getContentSize(),
			fullscreenable: w.isFullScreenable(), visible: w.isVisible(), focused: w.isFocused(), resizable: w.isResizable(),
		});
		const initial = state();
		if (simple) {
			// Electron's simple mode is synchronous. It does not emit macOS
			// native transition events or necessarily notify the workbench.
			w.setSimpleFullScreen(enabled);
			resolve({ action: 'setSimpleFullScreen', initial, ...state() });
			return;
		}
		const name = enabled ? 'enter-full-screen' : 'leave-full-screen';
		const done = () => {
			clearTimeout(timer);
			resolve({ name, initial, ...state() });
		};
		const timer = setTimeout(() => {
			w.removeListener(name, done);
			resolve({ name: null, missing: name, initial, ...state() });
		}, 18000);
		w.once(name, done);
		w.setFullScreen(enabled);
	}), { enabled, simple });
	report.transitions.push(event);
	if (nativeFullscreen) { assert.ok(event.name, 'No native fullscreen event. ' + JSON.stringify(event)); }
	assert.equal(event.initial[mode], !enabled);
	assert.equal(event[mode], enabled);
	if (simple) {
		assert.equal(event.native, false);
		assert.notDeepEqual(event.size, event.initial.size);
		if (enabled) {
			const bounds = await win.evaluate(w => w.getBounds());
			const display = await app.evaluate(({ screen }, bounds) => screen.getDisplayMatching(bounds).bounds, bounds);
			assert.deepEqual(event.size, [display.width, display.height]);
		}
	} else {
		assert.equal(event.simple, false);
		await page.waitForFunction(enabled => document.querySelector('.monaco-workbench')?.classList.contains('fullscreen') === enabled, enabled);
	}
	await waitForSize(...event.size);
	event.rendererFullscreen = await page.evaluate(() => document.querySelector('.monaco-workbench').classList.contains('fullscreen'));
	if (!enabled) { assert.equal(event.rendererFullscreen, false); }
}

async function waitForSize(width, height) {
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
	await settle();
}

async function settle() {
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await waitForSize(width, height);
}

async function capture(name) {
	await page.mouse.move(1, 100);
	await settle();
	const png = await win.evaluate(async w => (await w.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
	await fs.writeFile(path.join(output, name + '.png'), Buffer.from(png, 'base64'));
	report.screenshots.push(name + '.png');
}

async function inspect(name) {
	await capture(name);
	const native = await win.evaluate(w => ({
		size: w.getContentSize(), zoom: w.webContents.getZoomFactor(), fullscreen: w.isFullScreen(), simple: w.isSimpleFullScreen(),
		focused: w.isFocused(), origin: w.getWindowButtonPosition(),
	}));
	const layout = await page.evaluate(selector => {
		const bar = document.querySelector('.part.titlebar');
		if (!bar?.getClientRects().length) { return null; }
		const rect = node => {
			const { x, y, width, height } = node.getBoundingClientRect();
			return { x, y, width, height };
		};
		const region = node => getComputedStyle(node).getPropertyValue('-webkit-app-region');
		const controls = [...bar.querySelectorAll(selector)].map(node => {
			const { x, y, width, height } = rect(node);
			let target = node;
			while (target !== bar && region(target) !== 'no-drag') { target = target.parentElement; }
			return {
				className: node.className, name: node.getAttribute('aria-label'), disabled: node.disabled, noDrag: region(target) === 'no-drag', x, y, width, height,
				hit: node.contains(document.elementFromPoint(x + width / 2, y + height / 2)),
			};
		}).sort((a, b) => a.x - b.x);
		const drag = bar.querySelector('.titlebar-drag-region');
		const project = bar.querySelector('.studio-title-project');
		const label = bar.querySelector('.studio-title-text');
		return {
			bar: rect(bar), inset: parseFloat(getComputedStyle(bar).getPropertyValue('--studio-mac-controls-width')),
			rendererFullscreen: !!bar.closest('.monaco-workbench.fullscreen'),
			controls, drag: { ...rect(drag), region: region(drag), visible: getComputedStyle(drag).visibility === 'visible' },
			project: project && { ...rect(project), title: project.textContent, overflow: getComputedStyle(project).textOverflow, truncated: project.scrollWidth > project.clientWidth },
			label: label && rect(label), navigation: !!document.querySelector('.studio-session-navigation')?.getClientRects().length,
		};
	}, controlSelector);
	report.samples[name] = { native, layout };
	await editor().locator('.view-lines').getByText(draft).waitFor();
	if (before) { return; }
	assert.ok(layout, name + ' missing title bar');
	const { controls, bar, drag, project: workspace, label } = layout;
	assert.equal(controls.length, 7, name);
	assert.ok(bar.width > 0 && bar.height > 0, name);
	assert.equal(workspace?.title, project, name);
	assert.equal(workspace.overflow, 'ellipsis', name);
	if (bar.width <= 600) { assert.ok(workspace.truncated, name); }
	assert.ok(workspace.width > 0 && workspace.x + workspace.width <= label.x + 1 && label.width > 0, name);
	assert.ok(controls[3].x + controls[3].width <= workspace.x + 1 && label.x + label.width <= controls[4].x + 1, name);
	assert.equal(drag.region, 'drag');
	assert.ok(drag.visible && drag.width >= bar.width - 1 && drag.height >= bar.height - 1, name);
	const first = controls[0].x * native.zoom;
	if (layout.rendererFullscreen) {
		assert.ok(first < 40, 'Fullscreen should release the system-button inset');
	} else {
		assert.ok(layout.inset > 0 && first + 1 >= layout.inset * native.zoom, name + ' system inset');
		assert.ok(first >= (native.origin?.x ?? 0) + 60, name + ' traffic light clearance');
	}
	for (const [i, control] of controls.entries()) {
		assert.ok(control.name && control.hit && control.noDrag && control.width >= 20 && control.height >= 20, name + ' ' + JSON.stringify(control));
		assert.ok(control.x >= (i ? controls[i - 1].x + controls[i - 1].width - 1 : 0)
			&& control.x + control.width <= bar.x + bar.width + 1 && control.y >= bar.y - 1 && control.y + control.height <= bar.y + bar.height + 1, name);
	}
	const buttons = await title().locator(':is(' + controlSelector + '):visible:enabled').all();
	assert.equal(buttons.length, controls.filter(c => !c.disabled).length, name);
	assert.ok(controls.slice(2).every(c => !c.disabled), name + ' only back/forward may be unavailable');
	for (const button of buttons) { await button.click({ trial: true }); }
	report.samples[name].actionabilityChecks = buttons.length;
}

async function toggleSidebar() {
	const shown = await sidebar().getAttribute('aria-pressed') === 'true';
	await sidebar().click();
	await page.locator('.studio-session-navigation').waitFor({ state: shown ? 'hidden' : 'visible' });
	await title().locator('.studio-window-button[aria-pressed="' + !shown + '"]').waitFor();
	await settle();
}

async function run() {
	await start();
	await inspect('light-1250');
	await resize(600, 440);
	await inspect('light-600');
	await title().locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.studio-dark .studio-theme-button:not([aria-busy=true])').waitFor();
	await inspect('dark-600');
	await resize(1250, 800);
	await inspect('dark-1250');
	report.checks.push('Captured both window widths and themes with the draft intact.');
	if (!before) {
		await toggleSidebar();
		await toggleSidebar();
		await editor().locator('.view-lines').getByText(draft).waitFor();
		report.checks.push('Light and dark, wide and narrow title controls, project label and drag area',
			'Left sidebar and right theme buttons activated in windowed mode. Draft retained.');
	}
	if (mode === 'windowed') { return; }
	// A window can be visible while its app is inactive. Ask macOS to activate
	// just this fixture's process without forcing focus or sending system input.
	if (!await win.evaluate(w => w.isFocused())) { await app.evaluate(({ app }) => app.focus({ steal: false })); }
	await win.evaluate(w => w.focus());
	await settle();
	await fullscreen(true);
	await inspect('fullscreen-dark');
	if (await title().isVisible()) {
		await toggleSidebar();
		await toggleSidebar();
		await title().locator('.studio-theme-button[data-target-theme=light]').click();
		await page.locator('.studio-light .studio-theme-button:not([aria-busy=true])').waitFor();
		await inspect('fullscreen-light');
	}
	await fullscreen(false);
	await inspect('restored');
	assert.deepEqual(report.samples.restored.native.size, report.samples['dark-1250'].native.size);
	if (!before) {
		assert.ok(report.samples['fullscreen-light']);
		report.checks.push(mode + ' fullscreen entered and exited. Sidebar and theme actions worked while fullscreen.',
			'Original window dimensions, control reservation and unsent draft survived restoration.');
		if (simple && !report.transitions[0].rendererFullscreen) {
			report.limits += ' Simple mode resized the window without applying the workbench fullscreen class. Native inset release remains unverified.';
		}
	}
	if (nativeFullscreen) { report.nativeFullscreen = 'entered and exited'; }
}

try {
	await run();
	assert.equal(report.pageErrors, 0);
	assert.deepEqual(await fs.readdir(folder), []);
	report.passed = true;
} catch (error) {
	report.error = error.message;
	if (nativeFullscreen) { report.nativeFullscreen = 'failed'; }
	if (win) { await capture('failure').catch(() => {}); }
	throw error;
} finally {
	if (win && await win.evaluate(w => w.isFullScreen() || w.isSimpleFullScreen()).catch(() => false)) { await fullscreen(false).catch(() => {}); }
	await app?.close().catch(() => {});
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true });
	console.log(JSON.stringify({ output, mode, before, passed: report.passed, checks: report.checks, nativeFullscreen: report.nativeFullscreen }));
}
