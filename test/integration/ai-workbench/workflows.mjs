/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const background = process.env.VSCODE_TEST_BACKGROUND === '1';
const out = background ? '.build/ai-workflows-background' : '.build/ai-workflows';
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-workflows-')));
const workspace = path.join(tmp, '示例项目');
const profile = path.join(tmp, 'profile');
const directory = path.join(workspace, '.ai-studio', 'workflows');
const source = path.join(workspace, 'paging.ts');
const artifact = path.join(workspace, 'summary.md');
const unexpected = path.join(workspace, 'unexpected.md');
const active = path.join(workspace, 'active.ts.workflow.json');
const original = 'export const pageSize = 10;\n';
const changed = 'export const pageSize = 20;\n';
const summary = '# 分页检查\n\n每页 20 条。\n';
const example = {
	version: 1, name: '更新分页设置',
	steps: [
		// Forward references force scheduling by dependency rather than array position.
		{ id: 'publish', title: '生成检查报告', type: 'write', path: 'summary.md', content: summary, needs: ['verify'] },
		{ id: 'read', title: '读取分页文件', type: 'read', path: 'paging.ts' },
		{ id: 'edit', title: '更新每页条数', type: 'edit', path: 'paging.ts', before: ' = 10;', after: ' = 20;', from: 'read', needs: ['read'] },
		{ id: 'verify', title: '验证修改已保存', type: 'check', path: 'paging.ts', contains: changed.trim(), needs: ['edit'] },
		{ id: 'finish', title: '核对报告', type: 'check', path: 'summary.md', contains: '每页 20 条', needs: ['publish'] },
	],
};
const failure = {
	version: 1, name: '检查失败分支',
	steps: [
		{ id: 'test', title: '检查原先的条数', type: 'check', path: 'paging.ts', contains: original.trim(), retries: 1 },
		{ id: 'blocked', title: '未通过时禁止发布', type: 'write', path: 'unexpected.md', content: 'unexpected', needs: ['test'] },
		{ id: 'fallback', title: '失败后读取报告', type: 'read', path: 'summary.md', when: 'failure', needs: ['test'] },
		{ id: 'independent', title: '独立核对当前设置', type: 'check', path: 'paging.ts', contains: changed.trim() },
	],
};
const report = {
	platform: process.platform, arch: process.arch, background, pass: false, checks: {}, screenshots: [], states: {}, modelRequests: 0,
	scope: 'Development Electron, isolated trusted project, actual disk and approval dialogs. The first launch pauses at one completed checkpoint after the real storage flush.',
};
let app, page, win, driver, stage = 'setup';
const phase = name => { stage = name; console.log('Workflows / ' + stage); };
const inspector = () => page.locator('.studio-inspector:visible');
const view = () => inspector().locator('.studio-workflow');
const diff = () => page.locator('dialog.studio-edit-review[open]');
const dialog = message => page.locator('.monaco-dialog-box:visible').filter({ hasText: message });
const current = () => driver.evaluate(d => d.current());
const missing = file => assert.rejects(fs.stat(file), { code: 'ENOENT' });
async function identity(file) {
	const { dev, ino, mtimeNs } = await fs.stat(file, { bigint: true });
	return { dev, ino, mtimeNs, bytes: await fs.readFile(file, 'utf8') };
}

async function setup() {
	await fs.mkdir(out, { recursive: true });
	await fs.mkdir(directory, { recursive: true });
	await fs.writeFile(source, original);
	await fs.writeFile(path.join(directory, 'example.json'), JSON.stringify(example, null, 2));
	await fs.writeFile(active, JSON.stringify(failure, null, 2));
	const skill = path.join(workspace, '.agents', 'skills', 'page-review');
	await fs.mkdir(skill, { recursive: true });
	await fs.writeFile(path.join(skill, 'SKILL.md'), '---\nname: page-review\ndescription: 检查分页参数\n---\n核对页面条数。\n');
	await fs.writeFile(path.join(directory, 'review.json'), JSON.stringify({
		version: 1, name: '读取项目技能并核对文件',
		steps: [
			{ type: 'skill', skill: 'page-review', id: 'load' },
			{ type: 'command', command: 'test -f summary.md', needs: ['load'], id: 'probe' },
			{ type: 'check', path: 'summary.md', contains: '20', needs: ['probe'], id: 'check' },
		],
	}));
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'workbench.enableExperiments': false,
		'window.dialogStyle': 'custom', 'window.autoDetectColorScheme': false, 'workbench.colorTheme': 'Default Light Modern',
		'workbench.reduceMotion': 'on', 'files.autoSave': 'off', 'ai.index.enabled': false, 'chat.mcp.autostart': 'never',
		'chat.useAgentSkills': true, 'ai.commandSandbox': 'required', 'ai.toolPermissions': { Skill: 'confirm' },
		'chat.agentSkillsLocations': { '.agents/skills': true, '~/.agents/skills': false, '~/.claude/skills': false, '~/.copilot/skills': false },
	}));
}

async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
}

async function launch(hold) {
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(20000);
	await page.route(/^https?:/, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { report.modelRequests++; }
		return route.abort();
	});
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 60000 });
	win = await app.browserWindow(page);
	await resize(1250, 800);
	if (!background) {
		await win.evaluate(w => { w.show(); w.focus(); });
		await page.bringToFront();
	}
	driver = await page.evaluateHandle(async hold => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IStudioWorkflows }, { IStorageService }, { ICommandService }, { IEditorService },
			{ IConfigurationService }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/aiChat/browser/studioWorkflowService', 'platform/storage/common/storage',
			'platform/commands/common/commands', 'workbench/services/editor/common/editorService', 'platform/configuration/common/configuration',
			'base/common/uri',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const workflows = accessor.get(IStudioWorkflows), storage = accessor.get(IStorageService);
			const commands = accessor.get(ICommandService), editors = accessor.get(IEditorService), config = accessor.get(IConfigurationService);
			let paused = false, cancelPressed = false;
			const listener = commands.onWillExecuteCommand(event => {
				if (event.commandId === 'aiStudio.workflow.cancel') { cancelPressed = true; }
			});
			// Keep the real storage, scheduler, executor and UI. Only widen the
			// interval between a durable edit and its dependent check.
			const descriptor = Object.getOwnPropertyDescriptor(storage, 'flush');
			const originalFlush = storage.flush.bind(storage);
			const gate = Promise.withResolvers();
			if (hold) {
				storage.flush = async (...args) => {
					const value = await originalFlush(...args);
					const run = workflows.current;
					if (run?.status === 'running' && run.steps.some(s => s.id === 'edit' && s.status === 'completed')
						&& run.steps.some(s => s.id === 'verify' && s.status === 'pending')) {
						paused = true;
						await gate.promise;
					}
					return value;
				};
			}
			const release = () => {
				if (hold) {
					if (descriptor) { Object.defineProperty(storage, 'flush', descriptor); }
					else { delete storage.flush; }
					hold = false;
				}
				gate.resolve();
			};
			return {
				current: () => workflows.current, paused: () => paused, cancelled: () => cancelPressed, release,
				dispose() { release(); listener.dispose(); },
				theme: name => config.updateValue('workbench.colorTheme', name),
				open: async path => { await editors.openEditor({ resource: URI.file(path), options: { pinned: true } }); },
			};
		});
	}, hold);
}

async function close() {
	await driver?.evaluate(d => d.dispose()).catch(() => {});
	await app?.close();
	app = driver = undefined;
}

async function selectFile(file) {
	await page.locator('.studio-nav-brand:visible').press('Enter');
	const action = page.getByRole('menuitem', { name: '项目工作流…', exact: true });
	await action.waitFor();
	// Keep the menu's own list focus. Pointer movement from the title bar
	// can otherwise dismiss a freshly opened keyboard menu on X11.
	const menu = page.getByRole('menu', { name: 'AI Studio 菜单' });
	await menu.waitFor();
	await page.keyboard.press('Home');
	const rows = menu.getByRole('menuitem');
	const index = await rows.evaluateAll(nodes => nodes.findIndex(n => n.getAttribute('aria-label') === '项目工作流…'));
	assert.ok(index >= 0);
	for (let i = 0; i < index; i++) { await page.keyboard.press('ArrowDown'); }
	await action.and(menu.locator('.focused')).waitFor();
	await page.keyboard.press('Enter');
	const picker = page.locator('.quick-input-widget:visible');
	await picker.locator('.quick-input-title').filter({ hasText: '选择项目工作流' }).waitFor();
	await picker.locator('.monaco-list-row:visible').filter({ hasText: file }).first().click();
	await picker.waitFor({ state: 'hidden' });
}

async function confirm(message, label) {
	const prompt = dialog(message);
	await prompt.waitFor();
	if (label) { await prompt.getByText(label, { exact: true }).click(); }
	else { await page.keyboard.press('Escape'); }
	await prompt.waitFor({ state: 'hidden' });
}

async function approve(file) {
	const review = diff();
	await review.locator('.studio-edit-review-diff .monaco-diff-editor:visible').waitFor();
	assert.equal(await review.locator('.studio-edit-review-path').getAttribute('title'), workbenchFsPath(file));
	if (file === source) { assert.equal(await fs.readFile(source, 'utf8'), original); }
	else { await missing(file); }
	await review.locator('.studio-edit-review-accept:enabled').press('Enter');
	await review.waitFor({ state: 'hidden' });
}

async function show(status, expected) {
	await page.waitForFunction(([d, status]) => d.current()?.status === status, [driver, status]);
	if (!await inspector().isVisible()) { await page.locator('.studio-review:visible').click(); }
	await inspector().locator('button[data-focus="metric:activity"]:visible, button[data-focus="activity"]:visible').first().press('Enter');
	const box = inspector().locator('.studio-workflow[data-status="' + status + '"]');
	await box.waitFor();
	const details = box.locator('details.studio-workflow-details');
	if (!await details.evaluate(node => node.open)) { await details.locator('summary').press('Enter'); }
	const run = await current();
	const states = report.states[stage] = Object.fromEntries(run.steps.map(s => [s.id, [s.status, s.attempts]]));
	assert.deepEqual(states, expected);
	const label = { running: '执行中', cancelled: '已取消', completed: '已完成', failed: '失败', paused: '已暂停', review: '待核对' }[status];
	const progress = Object.values(expected).filter(([state]) => state === 'completed').length + '/' + run.steps.length;
	const activity = inspector().locator('button[data-focus="metric:activity"]');
	assert.equal(await inspector().locator('.studio-inspector-status').textContent(), '工作流' + label);
	assert.equal(await activity.locator('strong').textContent(), progress);
	assert.ok((await activity.getAttribute('aria-label')).includes('项目工作流' + label + '，已完成 ' + progress + ' 步'));
	assert.equal(await box.locator('summary .studio-workflow-status').innerText(), label);
	assert.equal(await box.locator('.studio-workflow-name').innerText(), run.name);
	assert.equal(await box.locator('.studio-workflow-step').count(), run.steps.length);
	for (const step of run.steps) {
		const row = box.locator('li[data-step-id="' + step.id + '"][data-status="' + step.status + '"]');
		await row.waitFor();
		assert.equal(await row.locator('.studio-workflow-label').innerText(), step.label);
	}
	assert.equal(await inspector().getByText('暂无执行记录', { exact: true }).count(), 0);
}

async function capture(name) {
	await page.mouse.move(0, 0);
	assert.ok(await view().evaluate(box => box.scrollWidth <= box.clientWidth + 1
		&& [...box.querySelectorAll('button, summary, li')].every(node => node.scrollWidth <= node.clientWidth + 1)));
	await inspector().screenshot({ path: path.join(out, name + '.png'), scale: 'css', animations: 'disabled' });
	report.screenshots.push(name + '.png');
}

const committed = {
	read: ['completed', 1], edit: ['completed', 1], verify: ['pending', 0], publish: ['pending', 0], finish: ['pending', 0],
};
const done = { ...committed, verify: ['completed', 1], publish: ['completed', 1], finish: ['completed', 1] };
const runPrompt = name => '运行项目工作流“' + name + '”？';
const resumePrompt = '继续项目工作流“' + example.name + '”？';

try {
	await setup();
	phase('launch');
	await launch(true);
	assert.equal(await current(), undefined);
	const initial = await identity(source);
	phase('decline launch');
	await selectFile('example.json');
	await confirm(runPrompt(example.name));
	assert.equal(await current(), undefined);
	assert.deepEqual(await identity(source), initial);
	await missing(artifact);
	report.checks.explicitLaunch = true;

	phase('approve edit');
	await selectFile('example.json');
	await confirm(runPrompt(example.name), '运行');
	await approve(source);
	await page.waitForFunction(d => d.paused(), driver);
	phase('before cancel');
	await show('running', committed);
	const edited = await identity(source);
	assert.equal(edited.bytes, changed);
	await missing(artifact);
	await capture('running-light');
	await view().locator('button.studio-workflow-cancel:enabled').press('Enter');
	await page.waitForFunction(d => d.cancelled(), driver);
	await driver.evaluate(d => d.release());
	phase('cancelled');
	await show('cancelled', committed);
	await missing(artifact);
	assert.deepEqual(await identity(source), edited);
	report.checks.cancelledAtCheckpoint = true;

	if (!background) {
		phase('restart');
		await close();
		await launch(false);
	}
	await show('cancelled', committed);
	assert.equal(await diff().count(), 0);
	assert.deepEqual(await identity(source), edited);
	await missing(artifact);
	await driver.evaluate(d => d.theme('Default Dark Modern'));
	await page.locator('.monaco-workbench.vs-dark').waitFor();
	await resize(600, 620);
	await show('cancelled', committed);
	await capture(background ? 'cancelled-dark-600' : 'restored-dark-600');
	if (!background) { report.checks.noReplayOnLaunch = true; }

	phase('decline resume');
	const resume = view().locator('button.studio-workflow-resume:enabled');
	await resume.press('Enter');
	await confirm(resumePrompt);
	await show('cancelled', committed);
	await missing(artifact);
	phase('changed after cancellation');
	const saved = path.join(tmp, 'saved.ts');
	await fs.rename(source, saved);
	await fs.writeFile(source, original);
	const restored = await identity(source);
	await resume.press('Enter');
	await confirm(resumePrompt, '继续');
	await show('review', committed);
	assert.equal(await diff().count(), 0);
	assert.deepEqual(await identity(source), restored);
	await missing(artifact);
	await fs.rename(saved, source);
	report.checks.changedFileBlocksResume = true;
	phase('continue');
	await resume.press('Enter');
	await confirm(resumePrompt, '继续');
	await diff().waitFor();
	const pending = await current();
	assert.equal(pending.steps.find(s => s.id === 'verify').status, 'completed');
	assert.equal(pending.steps.find(s => s.id === 'publish').status, 'running');
	assert.deepEqual(await identity(source), edited);
	await approve(artifact);
	phase('completed');
	await show('completed', done);
	assert.equal(await view().locator('button').count(), 0);
	assert.deepEqual(await identity(source), edited);
	const published = await identity(artifact);
	assert.equal(published.bytes, summary);
	await capture('completed-dark-600');
	report.checks.resumedOnce = true;

	phase('active file');
	await resize(1250, 800);
	await driver.evaluate((d, file) => d.open(file), active);
	await selectFile(path.basename(active));
	await confirm(runPrompt(failure.name), '运行');
	phase('failure branch');
	await show('failed', { test: ['failed', 2], blocked: ['skipped', 0], fallback: ['completed', 1], independent: ['completed', 1] });
	assert.equal(await view().locator('button').count(), 0);
	await missing(unexpected);
	assert.deepEqual(await identity(source), edited);
	assert.deepEqual(await identity(artifact), published);
	await driver.evaluate(d => d.theme('Default High Contrast'));
	await page.locator('.monaco-workbench.hc-black').waitFor();
	await capture('failed-high-contrast');
	report.checks.retryAndFailureBranch = true;

	phase('project skill and command approval');
	for (const execute of process.platform === 'darwin' ? [false, true] : [false]) {
		phase(execute ? 'approved sandbox command' : 'declined sandbox command');
		await selectFile('review.json');
		await confirm(runPrompt('读取项目技能并核对文件'), '运行');
		await confirm('允许工作流调用 Skill？', '允许一次');
		await confirm('允许工作流运行这条命令？', execute ? '允许一次' : '拒绝');
		const status = execute ? 'completed' : 'failed';
		await show(status, { load: ['completed', 1], probe: [status, 1], check: execute ? ['completed', 1] : ['skipped', 0] });
		assert.deepEqual(await identity(source), edited);
		assert.deepEqual(await identity(artifact), published);
		report.checks[execute ? 'sandboxCommand' : 'declineCommand'] = true;
	}
	assert.equal(report.modelRequests, 0);
	if (background) {
		report.window = await win.evaluate(w => ({ visible: w.isVisible(), focused: w.isFocused(), focusable: w.isFocusable() }));
		assert.deepEqual(report.window, { visible: false, focused: false, focusable: false });
	}
	report.pass = true;
} catch (error) {
	report.failure = {
		stage, line: Number(/workflows\.mjs:(\d+):/.exec(error.stack)?.[1]) || undefined,
		type: error.name === 'TimeoutError' ? 'timeout' : error.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime',
	};
	report.last = await driver?.evaluate(d => d.current()?.status).catch(() => undefined);
	if (background || process.env.GITHUB_ACTIONS) { console.error(error.stack); }
	if (page) { await inspector().screenshot({ path: path.join(out, 'failure.png'), scale: 'css', timeout: 1500 }).catch(() => {}); }
	process.exitCode = 1;
} finally {
	await close().catch(() => {});
	await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
