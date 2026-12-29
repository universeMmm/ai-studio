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
const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-compare-')));
const workspace = path.join(temporary, '示例项目');
const evidence = path.resolve('.build/ai-comparison', before ? 'before' : 'after');
const draft = '这个草稿要留在输入框';
const source = 'export const defaultSize = 20;\n';
const report = { platform: process.platform, arch: process.arch, before, checks: [], screenshots: [], errors: [] };
let app, page;

async function settle() {
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function screenshot(name) {
	await page.mouse.move(0, 0);
	await settle();
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function resize(width, height) {
	await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(w, h), [width, height]);
	await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
	await page.locator('.studio-session-navigation').waitFor({ state: width >= 900 ? 'visible' : 'hidden' });
	await settle();
}

async function theme(value) {
	const switcher = page.locator('.studio-theme-button:not([aria-busy="true"])');
	await switcher.waitFor();
	if (await switcher.getAttribute('data-target-theme') === value) { await switcher.press('Enter'); }
	await page.locator('.monaco-workbench.studio-' + value).waitFor();
	await switcher.waitFor();
	await settle();
}

async function example() {
	const entry = page.locator('.studio-example:visible');
	await entry.focus();
	await page.keyboard.press('Enter');
	const dialog = page.getByRole('dialog', { name: '修正分页上限' });
	await dialog.waitFor();
	await dialog.getByRole('button', { name: '补上选区，比较结果' }).click();
	return dialog;
}

async function saveCase(dialog, json) {
	const directory = await fs.mkdtemp(path.join(temporary, 'case-export-'));
	const saved = path.join(directory, '分页案例.json');
	const occupied = path.join(directory, '已有案例.json');
	const original = '{"keep":"existing content"}\n';
	await fs.writeFile(occupied, original, { flag: 'wx' });
	const restore = await page.evaluateHandle(async targets => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IFileDialogService }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'platform/dialogs/common/dialogs', 'base/common/uri',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const dialogs = accessor.get(IFileDialogService);
			// A delayed service proxy caches bound methods on the proxy itself.
			const descriptor = Object.getOwnPropertyDescriptor(dialogs, 'showSaveDialog');
			const calls = [];
			Object.defineProperty(dialogs, 'showSaveDialog', {
				configurable: true, value: async options => {
					const target = targets[calls.length];
					calls.push({ local: options.availableFileSystems, extensions: options.filters?.[0]?.extensions });
					return target && options.title === '保存离线案例' ? URI.file(target) : undefined;
				},
			});
			return () => {
				if (descriptor) { Object.defineProperty(dialogs, 'showSaveDialog', descriptor); }
				else { delete dialogs.showSaveDialog; }
				return calls;
			};
		});
	}, [saved, occupied]);
	let calls;
	try {
		const save = dialog.locator('.case-save');
		await save.click();
		await dialog.getByRole('status').filter({ hasText: '案例已保存' }).waitFor();
		assert.deepEqual(await fs.readFile(saved), Buffer.from(json));
		await save.click();
		await dialog.getByRole('status').filter({ hasText: '无法新建文件' }).waitFor();
		assert.equal(await fs.readFile(occupied, 'utf8'), original);
		assert.deepEqual((await fs.readdir(directory)).sort(), [path.basename(saved), path.basename(occupied)].sort());
	} finally {
		try { calls = await restore.evaluate(stop => stop()); }
		finally { await restore.dispose(); }
	}
	assert.deepEqual(calls, Array(2).fill({ local: ['file'], extensions: ['json'] }));
	report.checks.push('Temporary local JSON export matches preview byte for byte and refuses to overwrite an existing file');
	return saved;
}

async function caseFiles(view, scenario, tab, snapshots) {
	const trigger = view.locator('button.compare-case');
	const dialog = view.locator('dialog.compare-case-dialog');
	const details = dialog.locator('.case-preview details');
	const preview = details.locator('pre');
	const input = dialog.locator('input[type=file]');
	const open = async () => {
		await trigger.focus();
		await page.keyboard.press('Enter');
		await dialog.locator('.case-open:focus').waitFor();
		assert.equal(await dialog.getAttribute('aria-label'), '离线案例文件');
		assert.equal(await input.getAttribute('accept'), '.json');
		assert.equal(await preview.isVisible(), false);
		assert.equal(await dialog.getByRole('status').textContent(), '');
	};
	await theme('light');
	await scenario.selectOption({ label: '修改了测试' });
	await tab('输入差异').click();
	await open();
	await details.locator('summary').click();
	await preview.waitFor();
	const json = await preview.textContent();
	const sample = JSON.parse(json);
	assert.equal(sample.kind, 'ai-studio.paging');
	assert.equal(sample.version, 1);
	assert.equal(sample.file, 'src/page.mjs');
	assert.deepEqual([sample.before, sample.A.after, sample.B.after], snapshots);
	assert.deepEqual([sample.original.failed, sample.A.failed, sample.B.failed], [['case-1', 'case-2'], ['case-1'], []]);
	assert.ok(!json.includes(draft) && !json.includes(source.trim()) && !json.includes(workspace));
	assert.ok(!Object.hasOwn(sample, 'command'));
	await screenshot('case-json-light-1250');
	const saved = await saveCase(dialog, json);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
	await view.locator('.compare-case:focus').waitFor();
	assert.equal(await tab('输入差异').getAttribute('aria-selected'), 'true');
	assert.equal(await scenario.locator('option:checked').innerText(), '修改了测试');
	report.checks.push('Full built-in JSON preview excludes the live draft and workspace. Escape closes only the dialog and returns focus');

	await theme('dark');
	await resize(600, 440);
	await open();
	assert.ok(await dialog.evaluate(el => {
		const rect = el.getBoundingClientRect();
		return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
			&& el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('button')].every(b => b.scrollWidth <= b.clientWidth + 1);
	}), 'The case dialog or its controls overflow in a narrow window');
	await screenshot('case-dark-600');
	const marker = 'UNTRUSTED_CASE_INPUT';
	const invalid = [
		['unexpected', JSON.stringify({ ...sample, command: marker, file: '../' + marker }), '与内置案例不符'],
		['oversized', json + ' '.repeat(16 * 1024 + 1 - Buffer.byteLength(json)), '文件过大'],
		['tampered', JSON.stringify({ ...sample, A: { ...sample.A, failed: [] } }), '与内置案例不符'],
		['unsupported', JSON.stringify({ ...sample, version: 2 }), '此版本暂不支持'],
	];
	for (const [name, text, message] of invalid) {
		await input.setInputFiles({ name: name + '.json', mimeType: 'application/json', buffer: Buffer.from(text) });
		await dialog.getByRole('status').filter({ hasText: message }).waitFor();
		assert.equal(await dialog.getAttribute('aria-busy'), 'false');
		assert.equal(await input.inputValue(), '');
		assert.equal(await preview.textContent(), json);
		assert.ok(!(await view.textContent()).includes(marker));
		assert.equal(await view.locator('.compare-content').getAttribute('data-tab'), '输入差异');
		assert.equal(await view.locator('.compare-conditions option:checked').textContent(), '修改了测试');
		assert.equal(await view.locator('.compare-verdict, .compare-preview').count(), 0);
	}
	await dialog.getByRole('status').scrollIntoViewIfNeeded();
	await screenshot('case-rejected-dark-600');
	const importAndCheck = async file => {
		await input.setInputFiles(file);
		await dialog.waitFor({ state: 'hidden' });
		await view.locator('[role=tab][aria-selected=true]:focus').waitFor();
		assert.equal(await tab('复验结果').getAttribute('aria-selected'), 'true');
		assert.equal(await scenario.locator('option:checked').innerText(), '相同检查');
		assert.equal(await view.locator('.compare-warning').count(), 0);
		assert.equal(await view.locator('[data-state="已修复"]').count(), 3);
		assert.equal(await view.locator('[data-state="仍失败"]').count(), 1);
		assert.equal(await view.locator('.compare-preview').innerText(), '预览方案 B');
	};
	await importAndCheck(saved);
	await screenshot('case-verified-dark-600');
	report.checks.push('Unexpected fields, oversized data, altered results and unsupported versions are rejected. Reopening the export restores verified checks and tab focus');
	await scenario.selectOption({ label: '未运行复验' });
	await tab('输入差异').click();
	await open();
	await importAndCheck(path.resolve('examples/paging-v1.json'));
	report.checks.push('The public quick start file restores the same original and A/B results as the local export');
}

async function exercise() {
	await resize(1250, 800);
	await theme('light');
	const dialog = await example();
	assert.match(await dialog.innerText(), /paging.ts[\s\S]*150 得到 100/);
	await dialog.getByRole('button', { name: '下一例 · 对比分页边界' }).click();
	const view = page.locator('.studio-comparison:visible');
	const content = view.locator('.compare-content');
	const tab = name => view.getByRole('tab', { name });
	const side = key => view.getByRole('button', { name: '查看方案 ' + key, exact: true });
	const scenario = view.getByRole('combobox', { name: '示例条件' });
	const preview = view.locator('.compare-preview');
	await view.locator('.compare-verdict').waitFor();
	assert.equal(await view.locator('h1').innerText(), '修复分页边界');
	const pathName = view.locator('.compare-path[aria-pressed="true"] .compare-path-name');
	const counts = view.locator('.compare-path[aria-pressed="true"] .compare-counts span');
	assert.equal(await pathName.innerText(), 'src/page.mjs');
	assert.deepEqual(await counts.allInnerTexts(), ['+2', '−2']);
	await view.getByRole('button', { name: 'src/page.mjs，增加 2 行，删除 2 行', exact: true }).waitFor();
	assert.match(await view.innerText(), /离线案例.*只读/);
	assert.equal(await tab('复验结果').getAttribute('aria-selected'), 'true');
	assert.equal(await view.locator('[data-state="已修复"]').count(), 3);
	assert.equal(await view.locator('[data-state="仍失败"]').count(), 1);
	assert.equal(await preview.innerText(), '预览方案 B');
	await screenshot('checks-light-1250');
	await view.getByRole('button', { name: '仍失败' }).click();
	const logs = view.locator('.compare-output details[open]');
	assert.match(await logs.innerText(), /original-A[\s\S]*verify-A[\s\S]*not ok 1 - case-1/);
	await logs.locator('summary').click();
	await tab('复验结果').focus();
	await page.keyboard.press('Home');
	await view.locator('.compare-selection').first().waitFor();
	const ranges = await view.locator('.compare-selection pre').allTextContents();
	assert.equal(ranges.length, 2);
	assert.ok(!ranges[0].includes('slice(') && ranges[1].includes('slice(') && ranges[1].startsWith(ranges[0]));
	await screenshot('inputs-light-1250');
	report.checks.push('Original failures, linked test output and exact input selections');

	await page.keyboard.press('ArrowRight');
	await view.locator('.monaco-diff-editor:visible').waitFor();
	const editor = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { ICodeEditorService }, { EditorOptions }, { IEditorService }] = await Promise.all([
			'workbench/common/contributions', 'editor/browser/services/codeEditorService', 'editor/common/config/editorOptions', 'workbench/services/editor/common/editorService',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const service = a.get(ICodeEditorService);
			const editors = a.get(IEditorService);
			const comparison = editors.activeEditor;
			const chat = editors.editors.find(item => item !== comparison);
			const current = () => service.listDiffEditors().find(d => d.getContainerDomNode().closest('.compare-editor'));
			return {
				alive: () => !!current(),
				snapshots: () => [current().getOriginalEditor(), current().getModifiedEditor()].map(editor => ({
					value: editor.getValue(), readOnly: editor.getOption(EditorOptions.readOnly.id), scheme: editor.getModel().uri.scheme,
				})),
				select: () => {
					current().getOriginalEditor().setSelection({ selectionStartLineNumber: 2, selectionStartColumn: 12, positionLineNumber: 2, positionColumn: 4 });
					current().getModifiedEditor().setSelection({ selectionStartLineNumber: 3, selectionStartColumn: 5, positionLineNumber: 3, positionColumn: 13 });
				},
				ranges: () => [current().getOriginalEditor(), current().getModifiedEditor()].map(editor => {
					const s = editor.getSelection();
					return [s.selectionStartLineNumber, s.selectionStartColumn, s.positionLineNumber, s.positionColumn];
				}),
				open: async target => { await editors.openEditor(target === 'chat' ? chat : comparison, { pinned: true }); },
			};
		});
	});
	const snapshots = () => editor.evaluate(e => e.snapshots());
	const [old, b] = await snapshots();
	assert.ok(old.readOnly && b.readOnly && old.scheme !== 'file' && b.scheme !== 'file');
	assert.match(old.value, /number \* size/);
	assert.match(b.value, /offset \+ size\);/);
	await screenshot('code-light-1250');
	await editor.evaluate(e => e.select());
	const selection = [[2, 12, 2, 4], [3, 5, 3, 13]];
	assert.deepEqual(await editor.evaluate(e => e.ranges()), selection);
	await resize(600, 440);
	await side('A').click();
	assert.deepEqual(await counts.allInnerTexts(), ['+1', '−1']);
	assert.ok(await view.locator('.compare-path').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
	const [same, a] = await snapshots();
	assert.deepEqual(same, old);
	assert.match(a.value, /offset \+ size - 1/);
	assert.deepEqual(await editor.evaluate(e => e.ranges()), selection);
	assert.equal(await preview.count(), 0);
	await side('B').click();
	assert.deepEqual(await editor.evaluate(e => e.ranges()), selection);
	assert.deepEqual((await snapshots())[1], b);
	const visible = await view.locator('.compare-editor').evaluate(el => {
		const rect = el.getBoundingClientRect();
		return Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
	});
	assert.ok(visible >= 140, 'Too little visible code in narrow window: ' + visible);
	report.visibleCodeHeight = visible;
	await screenshot('code-light-600');
	await theme('dark');
	await screenshot('code-dark-600');
	await theme('light');
	await tab('复验结果').click();
	assert.equal(await editor.evaluate(e => e.alive()), false);
	await screenshot('checks-light-600');
	await theme('dark');
	await screenshot('checks-dark-600');
	await resize(1250, 800);
	await screenshot('checks-dark-1250');
	await preview.click();
	await view.locator('.compare-content[data-preview="true"] .monaco-diff-editor:visible').waitFor();
	assert.deepEqual((await snapshots())[1], b);
	assert.equal(await side('A').count(), 0);
	await screenshot('preview-b');
	await page.keyboard.press('Escape');
	assert.equal(await content.getAttribute('data-preview'), 'false');
	report.checks.push('Two read-only private Monaco snapshots, narrow A/B cursor persistence and selected preview only');

	for (const [label, expected] of [['修改了测试', '测试已被修改'], ['环境不同', '复验环境不同'], ['未运行复验', '复验未运行'],
		['复验后又编辑', '复验后又有编辑'], ['原文件已替换', '原文件或授权已变化']]) {
		await scenario.selectOption({ label });
		assert.ok((await view.locator('.compare-warning').innerText()).includes(expected));
		assert.equal(await view.locator('.compare-verdict, .compare-preview').count(), 0);
		if (label === '修改了测试') {
			await screenshot('changed-tests');
			assert.equal(await pathName.innerText(), 'test/page.test.mjs');
			assert.deepEqual(await counts.allInnerTexts(), ['+1', '−1']);
			await view.locator('.compare-open-code').click();
			assert.ok((await snapshots())[1].value.includes('deepEqual([1, 2], [1, 2])'));
			await view.locator('.compare-path').filter({ hasText: 'src/page.mjs' }).click();
			await side('A').click();
			await editor.evaluate(e => e.select());
			await editor.evaluate(e => e.open('chat'));
			await page.locator('.studio-example:visible').waitFor();
			await editor.evaluate(e => e.open('comparison'));
			await view.locator('.compare-editor').waitFor();
			assert.equal(await scenario.locator('option:checked').innerText(), label);
			assert.equal(await tab('代码差异').getAttribute('aria-selected'), 'true');
			assert.equal(await side('A').getAttribute('aria-pressed'), 'true');
			assert.equal(await pathName.innerText(), 'src/page.mjs');
			assert.deepEqual(await counts.allInnerTexts(), ['+1', '−1']);
			assert.equal(await view.locator('.compare-path').filter({ hasText: 'test/page.test.mjs' }).locator('.compare-counts').count(), 0);
			assert.deepEqual(await editor.evaluate(e => e.ranges()), selection);
			assert.deepEqual(await snapshots(), [old, a]);
			await side('B').click();
			assert.equal(await preview.count(), 0);
			assert.match(await view.locator('.compare-warning').innerText(), /测试已被修改/);
			report.checks.push('Returning to comparison preserves the blocked scenario, tab, file, side and both directional selections');
			await tab('复验结果').click();
		}
		if (label === '未运行复验') {
			await view.locator('.compare-output summary').last().click();
			assert.match(await logs.innerText(), /复验未运行.*沙箱不可用/);
			assert.doesNotMatch(await logs.innerText(), /verify-B/);
		}
	}
	await caseFiles(view, scenario, tab, [old.value, a.value, b.value]);
	if (['darwin', 'linux'].includes(process.platform)) {
		const trigger = view.locator('.compare-rerun');
		const connect = view.getByRole('dialog', { name: '先选择一个模型' });
		await resize(600, 440);
		await trigger.press('Enter');
		await connect.locator('.paging-manage:focus').waitFor();
		assert.equal(await connect.locator('.paging-start:visible, .paging-directory:visible, .paging-command:visible').count(), 0);
		await screenshot('setup-missing-model-600');
		await connect.getByRole('button', { name: '继续离线查看' }).click();
		await view.locator('.compare-rerun:focus').waitFor();
		await trigger.press('Enter');
		await connect.getByRole('button', { name: '管理模型' }).press('Enter');
		await page.locator('.model-configuration-editor:visible').waitFor();
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
		await view.locator('.compare-verdict:visible').waitFor();
		assert.equal(await tab('复验结果').getAttribute('aria-selected'), 'true');
		assert.equal(await scenario.locator('option:checked').innerText(), '相同检查');
		assert.equal(await connect.count(), 0);
		report.checks.push('A fresh profile offers model configuration or offline viewing. Closing settings returns to the same example without starting a run');
	} else {
		assert.equal(await view.locator('.compare-rerun').count(), 0);
	}
	await preview.waitFor();
	await view.locator('.compare-close').click();
	await view.waitFor({ state: 'hidden' });
	await page.locator('.studio-example:focus').waitFor();
	assert.equal(await editor.evaluate(e => e.alive()), false);
	await editor.dispose();
	report.checks.push('Changed checks, different environment, skipped run, later edits or replacement suppress recommendation and preview');
}

async function inspect() {
	const observer = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIAgentService }, { IFileService }, { IWorkspaceContextService }, { IAIModelService }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiAgentService', 'platform/files/common/files',
			'platform/workspace/common/workspace', 'platform/ai/browser/aiModelService',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const context = accessor.get(IWorkspaceContextService);
			const counts = { projectOperations: 0, agentSteps: 0, modelCalls: 0 };
			const steps = accessor.get(IAIAgentService).onDidAddStep(() => counts.agentSteps++);
			const files = accessor.get(IFileService).onDidRunOperation(operation => {
				if (context.isInsideWorkspace(operation.resource) || operation.target && context.isInsideWorkspace(operation.target.resource)) { counts.projectOperations++; }
			});
			const models = accessor.get(IAIModelService);
			const stream = models.streamChat;
			models.streamChat = () => { counts.modelCalls++; throw new Error('Offline comparison called a model'); };
			return () => { steps.dispose(); files.dispose(); models.streamChat = stream; return counts; };
		});
	});
	const input = page.locator('.studio-thread .interactive-input-part .monaco-editor[role="code"]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(draft);
	for (const mode of ['light', 'dark']) {
		await resize(1250, 800);
		await theme(mode);
		for (const width of [1250, 600]) {
			await resize(width, width === 1250 ? 800 : 440);
			const dialog = await example();
			await screenshot('example-' + mode + '-' + width);
			await page.keyboard.press('Escape');
			await dialog.waitFor({ state: 'hidden' });
			await page.locator('.studio-example:focus').waitFor();
		}
	}
	if (!before) { await exercise(); }
	await input.locator('.view-lines').getByText(draft).waitFor();
	report.offline = await observer.evaluate(stop => stop());
	await observer.dispose();
	assert.deepEqual(report.offline, { projectOperations: 0, agentSteps: 0, modelCalls: 0 });
	assert.deepEqual(await fs.readdir(workspace), ['paging.ts']);
	assert.equal(await fs.readFile(path.join(workspace, 'paging.ts'), 'utf8'), source);
	assert.equal(await page.locator('.studio-session-row').count(), 0);
	report.checks.push('No model, agent steps, workspace mutations or new conversations, composer draft preserved');
}

async function start(contrast) {
	const profile = path.join(temporary, contrast ? 'contrast' : 'profile');
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false, 'window.autoDetectColorScheme': false,
		...(contrast ? { 'workbench.colorTheme': 'Default High Contrast', 'workbench.reduceMotion': 'on', 'window.zoomLevel': Math.log(2) / Math.log(1.2) } : {}),
	}));
	app = await launchDesktop(workspace, profile, path.join(temporary, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND']);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => report.errors.push(error.message));
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
}

async function highContrast() {
	await start(true);
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(1250, 800));
	await page.locator('.monaco-workbench.hc-black').waitFor();
	await page.waitForFunction(() => Math.abs(innerWidth - 625) < 2);
	const dialog = await example();
	await dialog.locator('.studio-example-compare').click();
	const view = page.locator('.studio-comparison:visible');
	await view.locator('.compare-verdict').waitFor();
	for (const tab of ['复验结果', '代码差异']) {
		await view.getByRole('tab', { name: tab }).click();
		await settle();
		assert.ok(await view.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('button')].every(b => b.scrollWidth <= b.clientWidth + 1)));
		const image = await app.evaluate(async ({ BrowserWindow }) => {
			const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
			return (await win.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64');
		});
		const filename = (tab === '复验结果' ? 'checks' : 'code') + '-contrast.png';
		await fs.writeFile(path.join(evidence, filename), Buffer.from(image, 'base64'));
		report.screenshots.push(filename);
	}
	await page.keyboard.press('Escape');
	await page.locator('.studio-example:focus').waitFor();
	report.checks.push('High contrast at 200% zoom, reduced motion, unclipped controls and keyboard return');
}

try {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await fs.writeFile(path.join(workspace, 'paging.ts'), source);
	await start(false);
	await inspect();
	if (!before) {
		await app.close();
		await highContrast();
	}
	assert.deepEqual(report.errors, []);
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	if (page) { await screenshot('error').catch(() => {}); }
	console.error(report);
	throw error;
} finally {
	await app?.close().catch(() => {});
	await fs.rm(temporary, { recursive: true, force: true });
}
