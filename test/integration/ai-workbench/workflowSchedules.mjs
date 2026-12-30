/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { chooseNavigationItem } from './navigationMenu.mjs';
import { workbenchFsPath } from './paths.mjs';

const background = process.env.VSCODE_TEST_BACKGROUND === '1';
const out = '.build/ai-workflow-schedules' + (background ? '-background' : '');
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-schedules-')));
const profile = path.join(tmp, 'profile');
const workspace = path.join(tmp, '示例项目');
const multi = path.join(tmp, 'project.code-workspace');
const directory = path.join(workspace, '.ai-studio', 'workflows');
const definition = path.join(directory, 'proof.json');
const target = path.join(workspace, 'proof.md');
const body = '# 已确认的项目检查\n';
const example = {
	version: 1, name: '定时核对',
	steps: [
		{ id: 'read', type: 'read', path: 'source.md' },
		{ id: 'create', type: 'write', path: 'proof.md', content: body, needs: ['read'] },
		{ id: 'verify', type: 'check', path: 'proof.md', contains: body.trim(), needs: ['create'] },
	],
};
const report = {
	platform: process.platform, arch: process.arch, background, pass: false, checks: [], modelRequests: 0,
	restart: 'not run', twoWindows: 'not run', clock: 'One real one-minute interval. Missed intervals use an aged cursor only in the temporary journal.',
};
let app, page, driver, peer, stage = 'setup';
const phase = name => { stage = name; console.log('Schedules / ' + name); };
const picker = () => page.locator('.quick-input-widget:visible');
const dialog = text => page.locator('.monaco-dialog-box:visible').filter({ hasText: text });
const review = () => page.locator('dialog.studio-edit-review[open]');
const missing = () => assert.rejects(fs.stat(target), { code: 'ENOENT' });
const passed = () => report.checks.push(stage);

async function setup() {
	await fs.mkdir(out, { recursive: true });
	await fs.mkdir(directory, { recursive: true });
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(definition, JSON.stringify(example, null, 2));
	await fs.writeFile(path.join(workspace, 'source.md'), 'private source text\n');
	await fs.writeFile(multi, JSON.stringify({ folders: [{ path: workspace }] }));
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'workbench.enableExperiments': false,
		'window.dialogStyle': 'custom', 'window.autoDetectColorScheme': false, 'workbench.colorTheme': 'Default Light Modern',
		'window.restoreWindows': 'none', 'workbench.reduceMotion': 'on', 'files.autoSave': 'off', 'ai.index.enabled': false,
		'chat.mcp.autostart': 'never', 'ai.commandSandbox': 'required',
	}));
}

async function prepare(p) {
	p.setDefaultTimeout(20000);
	await p.route(/^https?:/, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { report.modelRequests++; }
		return route.abort();
	});
	await p.locator('.studio-new-button:visible').waitFor({ timeout: 60000 });
	const win = await app.browserWindow(p);
	await win.evaluate(w => w.setContentSize(1250, 800));
	return p.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IStudioWorkflows }, { IUserDataProfileService }, { IWorkspaceContextService },
			{ IHostService }, { URI }, { getAIStudioIpcRenderer }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/aiChat/browser/studioWorkflowService', 'workbench/services/userDataProfile/common/userDataProfile',
			'platform/workspace/common/workspace', 'workbench/services/host/browser/host', 'base/common/uri', 'platform/ai/common/desktopIpc',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const workflows = a.get(IStudioWorkflows);
			const profile = a.get(IUserDataProfileService).currentProfile.id;
			const root = a.get(IWorkspaceContextService).getWorkspace().folders[0].uri.toString();
			const host = a.get(IHostService);
			const runs = new Set();
			let cancel = false;
			const listener = workflows.onDidChange(() => {
				const run = workflows.current;
				if (run?.scheduledRunId) {
					runs.add(run.scheduledRunId);
					if (cancel && run.status === 'running') { cancel = false; workflows.cancel(); }
				}
			});
			return {
				open: file => host.openWindow([{ workspaceUri: URI.file(file) }], { forceNewWindow: true }),
				request: (request, otherProfile = false) => getAIStudioIpcRenderer().invoke('vscode:ai-studio:workflowSchedule', root, otherProfile ? 'wrong-profile' : profile, request),
				runs: () => [...runs], cancelNext: () => { cancel = true; }, current: () => workflows.current,
				dispose: () => listener.dispose(),
			};
		});
	});
}

async function launch() {
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	driver = await prepare(page);
	const userData = await app.evaluate(({ app }) => app.getPath('userData'));
	assert.equal(workbenchFsPath(await fs.realpath(userData)), workbenchFsPath(await fs.realpath(profile)));
	if (!background) { await page.bringToFront(); }
}

async function sibling() {
	assert.equal(background, false);
	const [p] = await Promise.all([app.waitForEvent('window', { timeout: 45000 }), driver.evaluate((d, file) => d.open(file), multi)]);
	assert.notEqual(p, page);
	peer = await prepare(p);
	assert.equal(app.windows().length, 2);
	await page.bringToFront();
}

async function close() {
	for (const handle of [peer, driver]) { await handle?.evaluate(d => d.dispose()).catch(() => {}); }
	await app?.close();
	peer = app = page = driver = undefined;
}

async function list(handle = driver) {
	const result = await handle.evaluate(d => d.request({ kind: 'list' }));
	assert.ok(result.ok, result.reason);
	return result.schedules;
}

async function until(predicate, timeout = 20000) {
	// Some hosts suspend both the app and the test process. Allow the
	// renderer to handle the wake event before counting down the timeout.
	let remaining = timeout;
	while (remaining > 0) {
		const started = performance.now();
		const [plan] = await list();
		if (predicate(plan)) { return plan; }
		await delay(250);
		const elapsed = performance.now() - started;
		if (elapsed > 5000) { (report.hostDelays ??= []).push(Math.round(elapsed)); }
		remaining -= Math.min(1000, elapsed);
	}
	const [plan] = await list();
	throw new Error('Schedule did not reach expected state (' + [plan?.enabled, plan?.occupied, plan?.active?.checkpoint?.status, plan?.last?.outcome].join(',') + ')');
}

async function choose(title, label) {
	await picker().locator('.quick-input-title').filter({ hasText: title }).waitFor();
	await picker().locator('.monaco-list-row:visible').filter({ hasText: label }).first().click();
}

async function manager() {
	await chooseNavigationItem(page, '定时任务…');
	await picker().locator('.quick-input-title').filter({ hasText: '定时任务 ·' }).waitFor();
}

async function action(label) {
	await manager();
	await choose('定时任务 ·', example.name);
	await choose(example.name + ' ·', label);
}

async function confirm(text, label) {
	const box = dialog(text);
	await box.waitFor();
	await box.getByText(label, { exact: true }).click();
	await box.waitFor({ state: 'hidden' });
}

async function create(minutes) {
	await manager();
	await choose('定时任务 ·', '新建定时任务…');
	await choose('选择项目工作流', 'proof.json');
	await choose('选择重复方式', '按分钟重复');
	await picker().locator('.quick-input-title').filter({ hasText: '每隔多少分钟运行' }).waitFor();
	const input = picker().locator('input:visible').first();
	await input.fill(String(minutes));
	await input.press('Enter');
	const message = '定时运行“' + example.name + '”？';
	const preview = dialog(message);
	await preview.waitFor();
	const text = await preview.textContent();
	assert.ok(text.includes('每 ' + minutes + ' 分钟') && text.includes('下次') && text.includes('只补最近一次') && text.includes('proof.md'));
	assert.equal((await list()).length, 0);
	await confirm(message, '创建计划');
	const plan = await until(plan => plan?.enabled);
	assert.equal(plan.frequency.minutes, minutes);
	assert.equal(plan.next - plan.cursor, minutes * 60000);
	return plan;
}

async function remove() {
	await action('删除计划…');
	await confirm('删除定时计划', '删除计划');
	await until(plan => !plan);
}

async function journal() {
	const store = path.join(profile, 'studio-workflow-schedules');
	const files = (await fs.readdir(store)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
	assert.equal(files.length, 1);
	const file = path.join(store, files[0]);
	const raw = await fs.readFile(file, 'utf8');
	assert.doesNotMatch(raw, /private source text|已确认的项目检查|source\.md|proof\.md|file:\/\//);
	return { file, value: JSON.parse(raw) };
}

// Simulate missed wall-clock time without changing the OS clock or introducing
// a controllable timer, shortcut or test-only operation into the application.
async function missed(plan) {
	const { file, value } = await journal();
	assert.equal(value.plans.length, 1);
	assert.equal(value.plans[0].id, plan.id);
	assert.equal(value.plans[0].active, undefined);
	const period = plan.frequency.minutes * 60000;
	const latest = Date.now() - 30000;
	value.plans[0].cursor = latest - 3 * period;
	await fs.writeFile(file + '.aged', JSON.stringify(value));
	await fs.rename(file + '.aged', file);
	await manager();
	await page.keyboard.press('Escape');
	await picker().waitFor({ state: 'hidden' });
	return latest;
}

try {
	await setup();
	await launch();
	phase('profile binding and keyboard creation');
	assert.deepEqual(await list(), []);
	assert.deepEqual(await driver.evaluate(d => d.request({ kind: 'list' }, true)), { ok: false, reason: 'scope' });
	const first = await create(1);
	if (!background) { await sibling(); assert.equal((await list(peer))[0].id, first.id); }
	passed();

	phase('real timer and approval boundary');
	const waiting = await until(p => p?.active?.checkpoint?.status === 'paused' && !p.occupied, 100000);
	const { runId, due, delivered, checkpoint } = waiting.active;
	const periods = Math.floor((delivered - first.cursor) / 60000);
	assert.ok(periods >= 1);
	assert.equal(due, first.cursor + periods * 60000);
	assert.ok(delivered >= due);
	report.firstDelivery = { runId, due, delivered, periods, timeZone: waiting.active.timeZone };
	assert.deepEqual(checkpoint.steps.map(s => [s.status, s.attempts]), [['completed', 1], ['pending', 0], ['pending', 0]]);
	assert.equal(await review().count(), 0);
	assert.equal(await page.locator('.monaco-dialog-box:visible').count(), 0);
	await missing();
	assert.equal((await journal()).value.plans[0].active.runId, runId);
	const ids = await driver.evaluate(d => d.runs());
	if (peer) {
		ids.push(...await peer.evaluate(d => d.runs()));
		assert.equal((await list(peer))[0].active.runId, runId);
		report.twoWindows = 'single folder and saved workspace share one project and one observed executor';
	}
	assert.deepEqual(ids, [runId]);
	passed();

	phase('pause future triggers while keeping the active run');
	await manager();
	await picker().locator('.monaco-list-row:visible').filter({ hasText: '等待审批' }).waitFor();
	await picker().screenshot({ path: path.join(out, 'waiting.png'), scale: 'css' });
	await choose('定时任务 ·', example.name);
	await choose(example.name + ' ·', '暂停后续触发');
	await until(p => p && !p.enabled && p.active?.runId === runId);
	passed();

	if (!background) {
		phase('reopen without automatic approval');
		await close();
		await launch();
		const [recovered] = await list();
		assert.equal(recovered.enabled, false);
		assert.deepEqual(recovered.active, waiting.active);
		assert.equal(await review().count(), 0);
		await missing();
		report.restart = 'same active ID and paused checkpoint after full application restart';
		passed();
	}

	phase('approve original write and check disk');
	await action('核对并继续本次运行…');
	await confirm('继续定时任务', '继续');
	await review().locator('.studio-edit-review-diff .monaco-diff-editor:visible').waitFor();
	assert.equal(await review().locator('.studio-edit-review-path').getAttribute('title'), workbenchFsPath(target));
	await missing();
	await review().locator('.studio-edit-review-accept:enabled').press('Enter');
	await review().waitFor({ state: 'hidden' });
	const done = await until(p => p?.last?.runId === runId && !p.active && !p.occupied);
	assert.equal(done.last.outcome, 'completed');
	assert.equal(done.enabled, false);
	assert.equal(await fs.readFile(target, 'utf8'), body);
	const result = await driver.evaluate(d => d.current());
	assert.equal(result.scheduledRunId, runId);
	assert.deepEqual(result.steps.map(s => [s.status, s.attempts]), [['completed', 1], ['completed', 1], ['completed', 1]]);
	await journal();
	passed();

	phase('re-enable without replay and remove');
	await action('重新启用');
	const resumed = await until(p => p?.enabled);
	assert.equal(resumed.due, undefined);
	assert.equal(resumed.next - resumed.cursor, 60000);
	await remove();
	assert.equal(await fs.readFile(target, 'utf8'), body);
	assert.deepEqual(JSON.parse(await fs.readFile(definition, 'utf8')), example);
	passed();

	phase('three missed intervals and cancellation during execution');
	const second = await create(60);
	await driver.evaluate(d => d.cancelNext());
	const latest = await missed(second);
	const cancelled = await until(p => p?.last && !p.active && !p.occupied, 45000);
	assert.equal(cancelled.last.outcome, 'cancelled');
	assert.equal(cancelled.last.due, latest);
	assert.equal(cancelled.due, undefined);
	assert.notEqual(cancelled.last.runId, runId);
	assert.deepEqual(await driver.evaluate(d => d.runs()), [runId, cancelled.last.runId]);
	assert.equal(await fs.readFile(target, 'utf8'), body);
	report.cancelled = { runId: cancelled.last.runId, latestDue: latest, delivered: cancelled.last.delivered };
	await remove();
	passed();

	phase('refuse replacement definition before dispatch');
	const third = await create(60);
	await fs.writeFile(definition, JSON.stringify({ ...example, steps: [{ id: 'new', type: 'write', path: 'unsafe.md', content: 'changed' }] }));
	const stale = await missed(third);
	const stopped = await until(p => p?.last && !p.enabled, 45000);
	assert.equal(stopped.last.outcome, 'changed');
	assert.equal(stopped.last.due, stale);
	await assert.rejects(fs.stat(path.join(workspace, 'unsafe.md')), { code: 'ENOENT' });
	await remove();
	assert.equal(report.modelRequests, 0);
	passed();
	if (background) {
		assert.equal(app.windows().length, 1);
		const win = await app.browserWindow(page);
		report.window = await win.evaluate(w => ({ visible: w.isVisible(), focused: w.isFocused(), focusable: w.isFocusable() }));
		assert.deepEqual(report.window, { visible: false, focused: false, focusable: false });
	}
	report.pass = true;
} catch (error) {
	report.failure = { stage, type: error.name, line: Number(/workflowSchedules\.mjs:(\d+):/.exec(error.stack)?.[1]) || undefined };
	if (background || process.env.GITHUB_ACTIONS) { console.error(error.stack); }
	await page?.screenshot({ path: path.join(out, 'failure.png'), scale: 'css', timeout: 3000 }).catch(() => {});
	process.exitCode = 1;
} finally {
	await close().catch(() => {});
	await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
