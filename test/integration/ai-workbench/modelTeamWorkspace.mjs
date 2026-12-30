/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import path from 'node:path';
import { reviewAppearance } from './reviewAppearance.mjs';

// Reuse the existing offline document and production theme. Only the saved
// connections, workspace storage and command service are in memory.
export async function checkTeamWorkspace(page, output) {
	const viewport = page.viewportSize();
	const state = await page.evaluateHandle(() => {
		const main = document.querySelector('main');
		const originalTheme = main.className;
		const previous = main.querySelector('.studio-settings-rows > section');
		const section = previous.cloneNode(false);
		section.dataset.section = 'workspaceModels';
		section.setAttribute('aria-label', '工作区模型');
		section.innerHTML = `<div class="studio-settings-row">
			<div class="studio-settings-icon"><span class="codicon codicon-layers"></span></div>
			<div class="studio-settings-copy"><h2>工作区模型</h2><p></p></div>
			<div class="studio-settings-actions"></div></div>`;
		previous.replaceWith(section);
		const groups = ['Claude', 'GPT', '用于检验窄窗中超长配置名称的文档生成助手'].map((name, i) => ({
			vendor: 'ai-studio', name, settings: { [name]: {
				apiType: i ? 'openai' : 'anthropic', modelId: 'model-' + i,
				endpoint: 'https://service-' + i + '.invalid/private?token=secret',
			} },
		}));
		const all = fixture.teamCatalog(groups).models;
		const changed = new fixture.Emitter();
		const commands = [];
		let selected, models = all, available = true, fail = false;
		const service = {
			onDidChange: changed.event,
			workspaceModels: () => available ? { available, models, selected } : { available, models: [], selected: undefined },
			saveWorkspaceModels(ids) {
				if (fail) { throw new Error('无法保存测试清单'); }
				if (!available || ids?.some(id => !models.some(model => model.id === id))) { throw new Error('Unexpected model'); }
				selected = ids;
				changed.fire();
			},
		};
		const control = new fixture.StudioWorkspaceModels({
			section, description: section.querySelector('p'), actions: section.querySelector('.studio-settings-actions'),
		}, service, { executeCommand: async id => { commands.push(id); } });
		return {
			commands, saved: () => selected?.map(id => all.findIndex(model => model.id === id)),
			catalog(indices) { models = indices.map(i => all[i]); changed.fire(); },
			external(indices) { selected = indices.map(i => all[i].id); changed.fire(); },
			fail(value) { fail = value; },
			restrict() { available = false; changed.fire(); },
			dispose() { control.dispose(); changed.dispose(); section.replaceWith(previous); main.className = originalTheme; },
		};
	});
	const root = page.locator('.studio-settings-editor');
	const section = root.locator('[data-section="workspaceModels"]');
	const find = part => section.locator('.studio-workspace-models-' + part);
	const toggle = find('toggle'), panel = find('panel'), choices = find('choice'), save = find('save');
	const inherit = find('inherit'), status = find('status'), hint = find('hint');
	const saved = () => state.evaluate(s => s.saved());
	const checked = () => choices.evaluateAll(items => items.map(item => item.checked));
	const focused = control => control.evaluate(node => node.matches(':focus'));
	const results = [];
	const sample = async (name, theme, width, height) => {
		await page.setViewportSize({ width, height });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const overflow = await root.evaluate(node => {
			node.scrollTop = 0;
			return Math.max(node.scrollWidth - node.clientWidth, node.scrollHeight - node.clientHeight,
				...[...node.querySelectorAll('button')].map(control => control.scrollWidth - control.clientWidth));
		});
		assert.ok(overflow <= 1, name + ' overflow ' + overflow);
		assert.doesNotMatch(await section.innerHTML(), /private|token=|secret|主模型/);
		await reviewAppearance(section, ['h2', '.studio-settings-copy p', '.studio-workspace-models-hint',
			'.studio-workspace-models-copy bdi', '.studio-workspace-models-origin', '.studio-workspace-models-manage']);
		await page.screenshot({ path: path.join(output, 'workspace-' + name + '.png') });
		results.push(name);
	};
	try {
		assert.ok(await panel.isHidden());
		assert.match(await section.locator('.studio-settings-copy p').innerText(), /沿用全部个人连接/);
		await toggle.press('Enter');
		assert.ok(await focused(inherit));
		assert.ok(await inherit.isChecked());
		assert.deepEqual(await checked(), [true, true, true]);
		assert.equal(await save.isDisabled(), true);
		assert.match(await hint.innerText(), /不会自动/);
		assert.equal(await find('origin').first().innerText(), 'https://service-0.invalid');
		await sample('light', 'vs', 760, 570);
		await page.keyboard.press('Tab');
		assert.ok(await focused(choices.first()));
		await page.keyboard.press('Space');
		assert.deepEqual(await checked(), [false, true, true]);
		assert.ok(!await inherit.isChecked());
		assert.equal(await saved(), undefined);
		assert.match(await hint.innerText(), /2 至 8.*团队：任务.*当前对话.*项目上下文/);
		await sample('dark', 'vs-dark', 610, 560);
		await sample('narrow', 'vs', 375, 640);
		await sample('contrast', 'hc-black', 290, 720);
		await save.press('Enter');
		assert.deepEqual(await saved(), [1, 2]);
		assert.ok(await focused(toggle));
		assert.ok(await panel.isHidden());
		results.push('inherit', 'keyboard', 'select and save');

		await toggle.click();
		assert.deepEqual(await checked(), [false, true, true]);
		await inherit.click();
		assert.deepEqual(await checked(), [true, true, true]);
		await find('cancel').click();
		assert.deepEqual(await saved(), [1, 2]);
		await toggle.click();
		await choices.first().press('Space');
		await page.keyboard.press('Escape');
		assert.ok(await focused(toggle));
		assert.deepEqual(await saved(), [1, 2]);
		results.push('cancel', 'escape');

		await state.evaluate(s => s.catalog([0, 1]));
		assert.match(await section.locator('.studio-settings-copy p').innerText(), /1 个已失效/);
		await toggle.click();
		assert.match(await status.innerText(), /1 个连接已失效/);
		assert.deepEqual(await checked(), [false, true]);
		await save.click();
		assert.deepEqual(await saved(), [1]);
		await toggle.click();
		await choices.last().click();
		assert.match(await hint.innerText(), /停用/);
		await save.click();
		assert.deepEqual(await saved(), []);
		await state.evaluate(s => s.catalog([0, 1, 2]));
		await toggle.click();
		assert.deepEqual(await checked(), [false, false, false]);
		await inherit.click();
		await save.click();
		assert.equal(await saved(), undefined);
		results.push('missing connection', 'disable with empty list', 'restore all');

		await state.evaluate(s => s.catalog([0, 1]));
		await toggle.click();
		await inherit.click();
		assert.ok(await save.isEnabled());
		await save.click();
		await state.evaluate(s => s.catalog([0, 1, 2]));
		await toggle.click();
		assert.deepEqual(await checked(), [true, true, false]);
		await choices.nth(1).press('Space');
		await state.evaluate(s => s.catalog([1, 0, 2]));
		assert.ok(await focused(choices.first()));
		assert.deepEqual(await checked(), [false, true, false]);
		await state.evaluate(s => s.fail(true));
		await save.click();
		assert.match(await status.innerText(), /无法保存/);
		assert.ok(await panel.isVisible());
		assert.deepEqual(await saved(), [0, 1]);
		await state.evaluate(s => { s.fail(false); s.external([2]); });
		assert.ok(await panel.isHidden());
		assert.match(await status.innerText(), /其他位置/);
		assert.deepEqual(await saved(), [2]);
		results.push('explicit all excludes new models', 'keep draft and focus', 'storage failure', 'concurrent update');

		await state.evaluate(s => s.catalog([]));
		await toggle.click();
		assert.equal(await choices.count(), 0);
		await find('manage').press('Enter');
		assert.deepEqual(await state.evaluate(s => s.commands), ['chat.modelConfiguration.open']);
		await state.evaluate(s => s.restrict());
		assert.ok(await panel.isHidden());
		assert.ok(await toggle.isDisabled());
		assert.doesNotMatch(await section.innerHTML(), /\.invalid/);
		results.push('empty catalog', 'manage models', 'access revoked');
		return { results };
	} finally {
		await state.evaluate(s => s.dispose());
		await state.dispose();
		if (viewport) { await page.setViewportSize(viewport); }
	}
}
