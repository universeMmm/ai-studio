/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pagingComparison as example } from '../../../out/vs/platform/ai/common/pagingComparison.js';
import { git, worktreePaths } from './worktreeGit.mjs';

export const turnReply = '第一轮已收到原选区。';

export async function prepareTurn(workspace, outside) {
	git(workspace, 'init', '-q');
	for (const [name, contents] of [[example.file, example.before], [example.testChange.file, example.testChange.before], ['outside.txt', outside]]) {
		const file = path.join(workspace, name);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, contents);
	}
	git(workspace, 'add', '.');
	git(workspace, 'commit', '-qm', 'Two failing checks');
}

const range = side => {
	const { startLine, startColumn, endLine, endColumn } = example.evidence[side].inputs.selections[0];
	return { startLineNumber: startLine, startColumn, endLineNumber: endLine, endColumn };
};

async function firstTurn(page, file, expect) {
	const thread = page.locator('.studio-thread:visible');
	await thread.evaluate(async (container, [file, selection]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'base/common/uri'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		await widget.attachmentModel.addFile(URI.file(file), selection);
	}, [file, range('A')]);
	const input = thread.locator('.interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(example.question);
	expect('initial');
	await page.keyboard.press('Enter');
	await thread.getByText(turnReply, { exact: false }).last().waitFor();
	const receipt = await thread.evaluate(async (container, [file, selection]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IEditorService, SIDE_GROUP }, { URI }, { canCompareTurn }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/services/editor/common/editorService',
				'base/common/uri', 'workbench/contrib/aiChat/browser/studioTurnSelection'].map(name => import(base + name + '.js')));
		const { editors, widget } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			editors: a.get(IEditorService), widget: a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)),
		}));
		const item = widget.viewModel.model.getRequests().at(-1);
		const pane = await editors.openEditor({ resource: URI.file(file), options: { pinned: true, selection } }, SIDE_GROUP);
		if (!pane || !editors.activeTextEditorControl.getSelection().equalsRange(selection)) { throw new Error('Expected side B in the editor'); }
		const record = item.response.result?.metadata?.studioInput;
		return { ready: canCompareTurn(record), fields: Object.keys(record ?? {}), attempts: record?.attempts.map(a => a.scope?.sources),
			sources: record?.sources.map(s => [s.kind, s.treatment]), baseline: record?.baseline?.ok };
	}, [file, range('B')]);
	assert.equal(receipt.ready, true, JSON.stringify(receipt));
}

async function openReview(page) {
	const parent = page.locator('.studio-session-item:not(.studio-session-branch)').filter({ hasText: '修复分页函数' }).first();
	await parent.locator('.studio-session-row').focus();
	await page.keyboard.press('Tab');
	await parent.locator('.studio-session-more:focus').press('Enter');
	const quickRow = text => page.locator('.quick-input-widget .monaco-list-row:visible').filter({ hasText: text }).first();
	await quickRow('隔离比较').click();
	await quickRow('第 1 轮开始时').click();
	const dialog = page.locator('dialog.studio-start-review:visible');
	await dialog.getByRole('button', { name: '对比当前选区', exact: true }).press('Space');
	const comparison = dialog.locator('.studio-selection-difference');
	await comparison.getByText('当前选区包含原选区').waitFor();
	assert.doesNotMatch(await comparison.innerHTML(), /page\.mjs|offset|items.slice|file:\/\//);
	return comparison.locator('.studio-turn-run');
}

async function draftReview(page, file, view, source, proposal, capture) {
	const prefix = '// Local draft, preserve this line\n';
	const driver = await page.evaluateHandle(async ([file, draft]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { ITextFileService }, { ICodeEditorService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/textfile/common/textfiles',
				'editor/browser/services/codeEditorService', 'base/common/uri'].map(name => import(base + name + '.js')));
		const { text, code } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			text: a.get(ITextFileService), code: a.get(ICodeEditorService),
		}));
		const uri = URI.file(file);
		const model = text.files.get(uri).textEditorModel;
		model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: draft }], () => null);
		model.pushStackElement();
		return {
			preview() {
				const diff = code.listDiffEditors().find(d => d.getContainerDomNode().closest('dialog.studio-edit-review[open]'));
				return [diff.getOriginalEditor(), diff.getModifiedEditor()].map(editor => editor.getModel().getValue());
			},
			current: () => ({ value: model.getValue(), dirty: text.isDirty(uri) }),
			revert: () => text.revert(uri),
		};
	}, [file, prefix + example.before]);
	try {
		await view.locator('.compare-preview').click();
		await view.locator('.compare-adopt').waitFor();
		assert.match(await view.locator('.compare-code-title').innerText(), /未保存.*重新审查/);
		await view.locator('.compare-adopt').click();
		const review = page.locator('dialog.studio-edit-review[open]');
		await review.locator('.studio-edit-review-reject:focus').waitFor();
		assert.equal(await review.locator('.studio-edit-review-accept').innerText(), '仅应用到编辑器');
		assert.deepEqual(await driver.evaluate(d => d.preview()), [prefix + example.before, prefix + proposal('B')]);
		await capture('draft-review');
		await review.locator('.studio-edit-review-accept').click();
		await view.locator('.compare-status').filter({ hasText: '仅更新编辑器' }).waitFor();
		assert.deepEqual(await driver.evaluate(d => d.current()), { value: prefix + proposal('B'), dirty: true });
		assert.equal(await source(), example.before);
		await view.locator('.compare-undo').click();
		await view.locator('.compare-status').filter({ hasText: '已撤销方案 B' }).waitFor();
		assert.deepEqual(await driver.evaluate(d => d.current()), { value: prefix + example.before, dirty: true });
		assert.equal(await source(), example.before);
	} finally {
		await driver.evaluate(d => d.revert());
		await driver.dispose();
	}
}

async function reselect(page, file) {
	await page.evaluate(async ([file, selection]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService', 'base/common/uri'].map(name => import(base + name + '.js')));
		const editors = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IEditorService));
		await editors.openEditor({ resource: URI.file(file), options: { pinned: true, selection } });
		if (!editors.activeTextEditorControl?.getSelection()?.equalsRange(selection)) { throw new Error('Missing selection'); }
	}, [file, range('B')]);
}

async function modelResults(page, view, scenario, capture, selection, size) {
	const table = view.locator('table.compare-models');
	await table.waitFor({ timeout: 60000 });
	const rows = async () => Object.fromEntries(await table.locator('tbody tr').evaluateAll(lines => lines.map(line => [
		line.cells[0].textContent, [...line.cells].slice(1).map(cell => cell.textContent),
	])));
	const values = await rows();
	assert.deepEqual(values['模型'], ['gpt-5.2', 'fixture-b']);
	assert.deepEqual(values['回复'], [scenario === 'cancel-A' ? '已取消' : '已收到', scenario === 'fail-B' ? '失败' : '已收到']);
	for (const duration of values['请求用时']) { assert.match(duration, /^\d+ ms$/); }
	assert.deepEqual(values['输入 / 输出'], [scenario === 'cancel-A' ? '未知' : '117 / 31 Token', '未知']);
	assert.deepEqual(values['报告费用'], [scenario === 'cancel-A' ? '未知' : 'USD 0.004', '未知']);
	const config = await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration'].map(name => import(base + name + '.js')));
		const settings = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService));
		return ['ai.modelName', 'ai.modelId', 'ai.apiType'].map(key => settings.inspect(key).userLocalValue);
	});
	assert.deepEqual(config, ['Fixture', 'gpt-5.2', 'openai']);
	if (scenario !== 'normal') {
		assert.equal(await view.locator('.compare-adopt, .compare-preview, .compare-verdict, .compare-undo').count(), 0);
		assert.ok(await view.locator('.compare-warning').isVisible());
		assert.equal(await view.locator('.compare-result').filter({ hasText: '未运行' }).count(), 2);
		await capture(scenario);
	} else {
		await capture('verified-models');
		await view.getByRole('tab', { name: '输入差异' }).click();
		const inputs = await rows();
		assert.deepEqual(inputs['协议'], ['OpenAI', 'OpenAI']);
		assert.deepEqual(inputs['上下文窗口'], ['64000 Token', '32000 Token']);
		assert.deepEqual(inputs['工具'], ['未启用', '未启用']);
		const same = selection(example.before, 'B');
		assert.deepEqual(inputs['选区'], Array(2).fill(Buffer.byteLength(same) + ' 字节'));
		assert.deepEqual(await view.locator('.compare-selection pre').allTextContents(), [same]);
		await capture('same-input');
		await size(600, 440, 'dark');
		assert.ok(await view.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
		await capture('same-input-dark');
		await view.getByRole('tab', { name: '复验结果' }).click();
		await size(1250, 800, 'light');
	}
}

async function waitForResult(test, what) {
	for (let i = 0; i < 150; i++) {
		if (test()) { return; }
		await delay(100);
	}
	assert.fail('Timed out waiting for ' + what);
}

/** The original request is sent by the chat widget. All further actions
 * enter through the historical review and the product's approval dialogs. */
export async function exerciseTurn({ page, workspace, report, proposal, selection, size, capture, expect, models }) {
	const file = path.join(workspace, example.file);
	const source = () => fs.readFile(file, 'utf8');
	const before = await fs.readFile(path.join(workspace, '.git/index'));
	const retained = [];
	const issued = ['initial'];
	const roots = () => worktreePaths(workspace).slice(1);
	const fresh = () => roots().filter(root => !retained.includes(root));
	await size(1250, 800, 'light');
	await firstTurn(page, file, expect);
	const trigger = await openReview(page);
	const dialog = page.locator('dialog.paging-run');
	const view = page.locator('.studio-comparison:not(.studio-turn-launch) .compare-page:visible');
	const begin = dialog.locator('.paging-start');
	const open = async () => {
		await trigger.press('Enter');
		await dialog.locator('.paging-model:focus').waitFor();
		assert.ok(await begin.isDisabled());
		await dialog.locator('.paging-model').press('Space');
		assert.ok(await begin.isDisabled());
		await dialog.locator('.paging-directory').check();
		assert.ok(await begin.isEnabled());
		if (models) {
			const mode = dialog.locator('select.paging-mode');
			assert.equal(await mode.locator('option').count(), 2);
			assert.equal(await mode.evaluate(node => node.selectedIndex), 0);
			await mode.selectOption({ index: 1 });
			assert.ok(await begin.isDisabled());
			assert.ok(!await dialog.locator('.paging-model').isChecked());
			assert.ok(!await dialog.locator('.paging-directory').isChecked());
			await dialog.locator('.paging-model').check();
			await dialog.locator('.paging-directory').check();
			assert.ok(await begin.isEnabled());
		}
		assert.deepEqual(fresh(), []);
		assert.deepEqual(report.requests, issued);
	};
	await open();
	await capture('consent');
	await page.keyboard.press('Escape');
	await page.locator('.studio-turn-run:focus').waitFor();
	await open();
	report.checks.push('An explicit selection in a real chat starts a second, read-only historical review. Escape creates no worktree and restores focus.');
	const approved = dialog.locator('.paging-allow');
	const stage = async (side, kind) => {
		const preview = dialog.locator('.paging-approval[data-side=' + side + '][data-kind=' + kind + '] .paging-preview:focus');
		const stopped = page.locator('.studio-start-notice[data-kind=stale]:visible, .paging-status:focus, .paging-setup:visible');
		await preview.or(stopped).first().waitFor({ timeout: 60000 });
		assert.ok(await preview.isVisible(), (await stopped.allTextContents()).join(' '));
		assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
		assert.match(await dialog.locator('.paging-command code').innerText(), /node --test --test-reporter=tap/);
		assert.equal(await preview.textContent(), kind === 'send' ? selection(example.before, models ? 'B' : side) : proposal(side));
		assert.equal(await source(), example.before);
		assert.equal(fresh().length, 2);
		assert.equal(await dialog.locator('.paging-messages').isVisible(), kind === 'send');
	};
	await begin.press('Enter');
	await begin.waitFor({ state: 'hidden' });
	await stage('A', 'send');
	await dialog.locator('.paging-cancel').click();
	await page.locator('.studio-turn-run:focus').waitFor();
	await open();
	report.checks.push('Cancelling before the first model request removes both clean detached worktrees.');
	const scenarios = models ? ['normal', 'cancel-A', 'fail-B'] : ['normal', 'draft', 'tests', 'revoked', 'replaced'];
	for (const scenario of scenarios) {
		console.log((models ? 'Model' : 'Selection') + ' comparison / ' + scenario);
		if (scenario !== 'normal') {
			await size(1250, 800, 'light');
			await reselect(page, file);
			await openReview(page);
			await open();
		}
		const previousRequests = [...report.requests];
		await begin.click();
		await begin.waitFor({ state: 'hidden' });
		for (const side of ['A', 'B']) {
			await stage(side, 'send');
			assert.deepEqual(report.requests, side === 'A' ? previousRequests : [...previousRequests, 'A']);
			if (scenario === 'normal') { await capture('send-' + side); }
			if (models) { assert.ok((await dialog.innerText()).includes(side === 'A' ? 'gpt-5.2' : 'fixture-b')); }
			expect(side, await dialog.locator('.paging-full').textContent(), await dialog.locator('.paging-system').textContent(), scenario);
			issued.push(side);
			await approved.click();
			report.approvals.push('send-' + side);
			if (scenario === 'cancel-A' && side === 'A') {
				await waitForResult(() => issued.length === report.requests.length, 'the first request');
				await dialog.locator('.paging-skip').click();
				await waitForResult(() => report.cancelled, 'the first stream to close');
				continue;
			}
			if (scenario === 'fail-B' && side === 'B') { continue; }
			await stage(side, 'check');
			const copies = await Promise.all(fresh().map(root => fs.readFile(path.join(root, example.file), 'utf8')));
			assert.deepEqual(copies.sort(), [example.before, side === 'A' || scenario === 'cancel-A' ? example.before : proposal('A')].sort());
			await approved.click();
			report.approvals.push('check-' + side);
		}
		if (models) {
			await modelResults(page, view, scenario, capture, selection, size);
			assert.deepEqual(report.requests, issued);
			if (scenario !== 'normal') {
				await view.locator('.compare-close').click();
				await view.waitFor({ state: 'hidden' });
				await waitForResult(() => fresh().length === 1, 'release of the untouched copy');
				const copy = fresh()[0];
				const kept = scenario === 'cancel-A' ? 'B' : 'A';
				assert.equal(await fs.readFile(path.join(copy, example.file), 'utf8'), proposal(kept));
				assert.equal(await source(), example.before);
				assert.deepEqual(await fs.readFile(path.join(workspace, '.git/index')), before);
				retained.push(copy);
				report.checks.push(scenario + ' leaves only the changed worktree for ' + kept + ', without a verdict or a global model change.');
				continue;
			}
			report.checks.push('Two saved model IDs, the same selected bytes and prompt on the wire, independent timings and reported fixture usage. Missing fields remain unknown.');
		}
		await view.locator('.compare-preview').waitFor({ timeout: 60000 });
		assert.deepEqual(report.requests, [...previousRequests, 'A', 'B']);
		assert.deepEqual((await view.locator('.compare-result').allInnerTexts()).sort(), ['仍失败', '已修复', '已修复', '已修复'].sort());
		const logs = await view.locator('.compare-output details pre').allTextContents();
		assert.deepEqual(logs.map(text => text.match(/^# fail (\d+)$/m)?.[1]), ['2', '1', '2', '0']);
		assert.equal(await view.locator('.compare-reveal').count(), 1);
		if (scenario === 'normal') {
			await page.locator('.monaco-workbench.studio-light').waitFor();
			await capture('verified');
			report.checks.push('Four explicit approvals. Real read-only checks in Git worktrees report 2→1 and 2→0 failures for the selected replacements.');
		}
		const pair = fresh();
		for (const root of pair) {
			assert.equal(path.dirname(root), path.dirname(worktreePaths(workspace)[0]));
			assert.equal(await fs.readFile(path.join(root, example.testChange.file), 'utf8'), example.testChange.before);
			assert.equal(git(root, 'rev-parse', 'HEAD'), git(workspace, 'rev-parse', 'HEAD'));
		}
		if (scenario === 'normal') {
			await size(600, 440, 'dark');
			await view.locator('.compare-preview').click();
			await view.locator('.compare-adopt').waitFor();
			assert.match(await view.locator('.compare-code-title').innerText(), /原目录/);
			assert.equal(await view.locator('.compare-reveal').count(), 1);
			await capture('preview-narrow-dark');
			assert.equal(await source(), example.before);
			await view.locator('.compare-adopt').click();
			await view.locator('.compare-status').filter({ hasText: '已采纳方案 B' }).waitFor();
			assert.equal(await source(), proposal('B'));
			assert.equal(await view.locator('.compare-adopt').count(), 0);
			await view.locator('.compare-undo').click();
			await view.locator('.compare-status').filter({ hasText: '已撤销方案 B' }).waitFor();
			assert.equal(await source(), example.before);
			report.checks.push('Only B is applied to the original project, one undo restores its bytes. Both modified worktrees and the original Git index survive.');
		} else if (scenario === 'draft') {
			await draftReview(page, file, view, source, proposal, capture);
			report.checks.push('A new unsaved draft requires a second real diff. Approval and undo touch the editor only, preserving unrelated edits.');
		} else if (scenario === 'revoked') {
			await view.locator('.compare-preview').click();
			await view.locator('.compare-adopt').waitFor();
			const driver = await page.evaluateHandle(async () => {
				const base = location.href.split('/out/')[0] + '/out/vs/';
				const [{ WorkbenchContributionsRegistry }, { IConfigurationService, ConfigurationTarget }, { IEditorService }] = await Promise.all(
					['workbench/common/contributions', 'platform/configuration/common/configuration', 'workbench/services/editor/common/editorService']
						.map(name => import(base + name + '.js')));
				const { config, editors } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
					config: a.get(IConfigurationService), editors: a.get(IEditorService),
				}));
				const key = 'ai.toolPermissions';
				const saved = config.inspect(key).userLocalValue;
				return {
					set: deny => config.updateValue(key, deny ? { read_file: 'deny' } : saved, ConfigurationTarget.USER_LOCAL),
					closed: () => editors.editors.every(editor => editor.typeId !== 'workbench.input.studioComparison'),
				};
			});
			try {
				await driver.evaluate(d => d.set(true));
				await page.waitForFunction(d => d.closed(), driver);
				assert.equal(await page.locator('.compare-page, .compare-editor, .compare-adopt').count(), 0);
			} finally {
				await driver.evaluate(d => d.set(false));
				await driver.dispose();
			}
			report.checks.push('Revoking read_file during preview removes the diff and its editor input without a write.');
		} else {
			const candidate = await Promise.all(pair.map(async root => await fs.readFile(path.join(root, example.file), 'utf8') === proposal('B') ? root : undefined));
			const tests = path.join(candidate.find(Boolean), example.testChange.file);
			if (scenario === 'tests') {
				await fs.writeFile(tests, example.testChange.after);
				await view.locator('.compare-refresh').click();
			} else {
				await view.locator('.compare-preview').click();
				await view.locator('.compare-adopt').waitFor();
				const original = await fs.stat(file);
				const replacement = path.join(path.dirname(workspace), 'replacement.mjs');
				await fs.writeFile(replacement, example.before, { flag: 'wx' });
				await fs.rename(replacement, file);
				assert.notEqual(original.ino, (await fs.stat(file)).ino);
				await view.locator('.compare-adopt').click();
			}
			await view.locator('.compare-warning').filter({ hasText: '已停用方案预览' }).waitFor();
			assert.equal(await view.locator('.compare-adopt, .compare-preview, .compare-verdict, .compare-undo').count(), 0);
			assert.equal(await source(), example.before);
			assert.equal(await fs.readFile(tests, 'utf8'), scenario === 'tests' ? example.testChange.after : example.testChange.before);
			await capture('blocked-' + scenario);
			report.checks.push(scenario === 'tests' ? 'Changing B checks hides the verdict, recommendation and preview.'
				: 'A same-byte target replacement after preview blocks adoption and undo.');
		}
		if (scenario !== 'revoked') { await view.locator('.compare-close').click(); }
		await view.waitFor({ state: 'hidden' });
		assert.deepEqual(fresh(), pair);
		assert.deepEqual(await fs.readFile(path.join(workspace, '.git/index')), before);
		assert.deepEqual((await Promise.all(pair.map(root => fs.readFile(path.join(root, example.file), 'utf8')))).sort(), [proposal('A'), proposal('B')].sort());
		assert.deepEqual(report.requests, [...previousRequests, 'A', 'B']);
		retained.push(...pair);
	}
}
