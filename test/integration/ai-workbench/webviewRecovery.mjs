/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-webview-retry-')));
const workspace = path.join(root, '本地任务');
const extensions = path.join(root, 'extensions');
const output = path.resolve('.build/ai-webview-recovery');
const report = {
	platform: process.platform, arch: process.arch, passed: false, pageErrors: 0, modelRequests: 0,
	fixture: 'Temporary extension-host WebviewView and task tree. No model configured.',
	checks: [], runs: [], screenshots: [],
};

// Both panels are contributed by a real local extension. Only its provider
// chooses when to reject or finish. Rendering and focus use the product code.
async function install() {
	const dir = path.join(extensions, 'fixture.webview-retry-1.0.0');
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
		name: 'webview-retry', version: '1.0.0', publisher: 'fixture', engines: { vscode: '^1.90.0' }, main: './extension.js',
		activationEvents: ['onView:fixture.summary', 'onView:fixture.tasks', 'onCommand:fixture.inspect'],
		contributes: {
			viewsContainers: { activitybar: [{ id: 'fixture-webview', title: '任务面板', icon: 'icon.svg' }] },
			views: { 'fixture-webview': [
				{ id: 'fixture.tasks', name: '任务清单' },
				{ id: 'fixture.summary', name: '项目摘要', type: 'webview' },
			] },
		},
	}));
	await fs.writeFile(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path stroke="white" fill="none" d="M3 4h18v16H3zM7 9h10M7 14h7"/></svg>');
	await fs.writeFile(path.join(dir, 'extension.js'), `
const vscode = require('vscode');
exports.activate = context => {
	let attempts = 0, treeLoads = 0, release;
	const disposed = [];
	context.subscriptions.push(
		vscode.window.registerTreeDataProvider('fixture.tasks', {
			getChildren() { treeLoads++; return ['任务 20', '任务 21']; },
			getTreeItem(name) { const item = new vscode.TreeItem(name); item.id = name; return item; },
		}),
		vscode.window.registerWebviewViewProvider('fixture.summary', {
			async resolveWebviewView(view) {
				const id = ++attempts;
				view.onDidDispose(() => disposed.push(id));
				if (id <= 2) { throw new Error('fixture-webview-private-error'); }
				await new Promise(resolve => { release = resolve; });
				view.webview.html = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;"></head><body><h2>摘要已就绪</h2><p>任务 21</p></body></html>';
			},
		}),
		vscode.commands.registerCommand('fixture.inspect', resume => {
			if (resume) { release(); release = undefined; }
			return { attempts, disposed, treeLoads, pending: !!release };
		}),
	);
};
`);
}

async function controls(page) {
	return page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IViewsService }, { ICommandService }, { IExtensionService }] = await Promise.all([
			'workbench/common/contributions', 'workbench/services/views/common/viewsService',
			'platform/commands/common/commands', 'workbench/services/extensions/common/extensions',
		].map(mod => import(base + mod + '.js')));
		const { views, commands, service } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => ({
			views: accessor.get(IViewsService), commands: accessor.get(ICommandService), service: accessor.get(IExtensionService),
		}));
		await service.whenInstalledExtensionsRegistered();
		if (!await service.getExtension('fixture.webview-retry')) { throw new Error('Temporary WebviewView extension missing'); }
		return {
			open: async id => { await views.openView(id, true); },
			state: (resume = false) => commands.executeCommand('fixture.inspect', resume),
		};
	});
}

async function run(moveAway) {
	const [width, height] = moveAway ? [600, 440] : [1250, 800];
	const mode = moveAway ? 'dark-600' : 'light-1250';
	const profile = path.join(root, mode);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'aiStudio.advancedMode': true, 'workbench.colorTheme': moveAway ? 'Studio Dark' : 'Studio Light',
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on', 'ai.index.enabled': false,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false,
	}));
	const app = await launchDesktop(workspace, profile, extensions, ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server']);
	let page;
	const capture = async name => {
		const file = name + '-' + mode + '.png';
		await page.screenshot({ path: path.join(output, file), scale: 'css' });
		report.screenshots.push(file);
	};
	try {
		page = await app.firstWindow();
		page.setDefaultTimeout(15000);
		page.on('pageerror', () => report.pageErrors++);
		await page.route(/^https?:/, route => {
			if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { report.modelRequests++; }
			return route.abort();
		});
		await page.locator('.monaco-workbench.studio-advanced.studio-' + (moveAway ? 'dark' : 'light')).waitFor({ timeout: 45000 });
		const win = await app.browserWindow(page);
		await win.evaluate((w, size) => { w.setContentSize(...size); w.show(); w.focus(); }, [width, height]);
		await page.bringToFront();
		await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
		const driver = await controls(page);
		const state = () => driver.evaluate(d => d.state());
		const openSummary = () => driver.evaluate(d => d.open('fixture.summary'));
		const focusOnTask = () => page.waitForFunction(() => {
			const tree = document.activeElement;
			return tree?.getAttribute('role') === 'tree' && tree.getAttribute('aria-label') === '任务清单'
				&& document.getElementById(tree.getAttribute('aria-activedescendant'))?.textContent.includes('任务 21');
		});
		const useTasks = async () => {
			await driver.evaluate(d => d.open('fixture.tasks'));
			await page.keyboard.press('End');
			await focusOnTask();
		};
		await openSummary();
		const failure = page.locator('.webview-view-load-failure:visible');
		const alert = failure.getByRole('alert').filter({ hasText: '项目摘要' });
		const retry = failure.getByRole('button', { name: '重新加载' });
		const ready = failure.locator('button:focus:not([aria-disabled=true])');
		await alert.waitFor({ timeout: 30000 });
		await page.getByRole('tree', { name: '任务清单' }).getByText('任务 21').waitFor();
		assert.ok(await alert.getAttribute('id'));
		assert.equal(await retry.getAttribute('aria-describedby'), await alert.getAttribute('id'));
		assert.equal(await page.getByText('fixture-webview-private-error', { exact: false }).count(), 0);
		await page.waitForFunction(async d => (await d.state()).disposed.length === 1, driver);
		const initial = await state();
		assert.deepEqual(initial.disposed, [1]);
		assert.equal(initial.attempts, 1);
		assert.ok(initial.treeLoads > 0);
		await useTasks();
		await openSummary();
		await ready.waitFor();
		assert.deepEqual(await state(), initial);
		assert.ok(await retry.evaluate(button => {
			const rect = button.getBoundingClientRect();
			return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
				&& button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
		}));
		await capture('failed');
		report.checks.push(mode + ' provider rejection disposed the failed instance, exposed only a local message and left sibling task navigation usable');

		await page.keyboard.press('Space');
		await page.waitForFunction(async d => (await d.state()).disposed.length === 2, driver);
		await ready.waitFor();
		await alert.waitFor();
		assert.deepEqual(await state(), { ...initial, disposed: [1, 2], attempts: 2 });
		await page.keyboard.press('Enter');
		await failure.locator('button[aria-disabled=true]:focus').waitFor();
		await page.waitForFunction(async d => (await d.state()).pending, driver);
		await page.keyboard.press('Enter');
		await page.keyboard.press('Space');
		if (moveAway) { await useTasks(); }
		assert.deepEqual(await state(), { ...initial, disposed: [1, 2], attempts: 3, pending: true });
		await driver.evaluate(d => d.state(true));
		await failure.waitFor({ state: 'hidden' });
		const frame = page.frameLocator('iframe.webview:visible').frameLocator('iframe#active-frame');
		await frame.getByRole('heading', { name: '摘要已就绪' }).waitFor();
		await frame.getByText('任务 21', { exact: true }).waitFor();
		assert.equal(await page.locator('iframe.webview:visible').count(), 1);
		if (moveAway) { await focusOnTask(); }
		else { await page.waitForFunction(() => document.activeElement?.matches('iframe.webview')); }
		const result = await state();
		assert.deepEqual(result, { ...initial, disposed: [1, 2], attempts: 3 });
		report.runs.push({ mode, ...result });
		report.checks.push(mode + ' one failed retry retained focus, repeated keys while loading resolved once and the new iframe displayed the extension content');
		report.checks.push(moveAway ? 'A delayed completion kept focus on the selected sibling task' : 'Retry returned keyboard focus to the rendered webview');
		await capture('restored');
	} catch (error) {
		if (page) { await capture('error').catch(() => {}); }
		throw error;
	} finally {
		await app.close();
	}
}

try {
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(workspace);
	await install();
	await run(false);
	await run(true);
	assert.equal(report.modelRequests, 0);
	assert.equal(report.pageErrors, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} finally {
	await fs.rm(root, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
}
