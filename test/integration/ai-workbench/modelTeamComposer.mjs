/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { reviewAppearance } from './reviewAppearance.mjs';
import { checkMemberApprovals } from './modelTeamApprovals.mjs';
import { checkTeamPauses } from './modelTeamPauses.mjs';

const { build } = createRequire(new URL('../../../build/package.json', import.meta.url))('esbuild');

async function loadComposer(page) {
	const { outputFiles } = await build({
		entryPoints: [path.resolve('test/integration/ai-workbench/modelTeamComposerFixture.mjs')],
		bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'composer', outfile: 'composer.js',
		loader: { '.ttf': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' },
		tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
		define: { 'import.meta.url': '"https://fixture.invalid/"' },
		plugins: [{
			name: 'workbench-fixtures',
			setup(builder) {
				// Desktop-only SQLite and ripgrep are unreachable during a rule proposal.
				// Keep the service token, with no index implementation in the web fixture.
				builder.onResolve({ filter: /\/aiIndexService\.js$/ }, () => ({ path: 'index', namespace: 'desktop-index' }));
				builder.onLoad({ filter: /.*/, namespace: 'desktop-index' }, () => ({
					resolveDir: path.resolve('src/vs/platform'),
					contents: `import { createDecorator } from './instantiation/common/instantiation.js'; export const IAIIndexService = createDecorator('aiIndexService');`,
				}));
				builder.onLoad({ filter: /theme-defaults\/themes\/.+\.json$/ }, async file => ({
					contents: await fs.readFile(file.path, 'utf8'), loader: 'text',
				}));
				builder.onResolve({ filter: /^source-map-support$/ }, () => ({ path: 'empty', namespace: 'no-node' }));
				builder.onLoad({ filter: /.*/, namespace: 'no-node' }, () => ({ contents: 'export default { install() {} }' }));
			},
		}],
	});
	await page.setContent('<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><main id="root"></main></html>');
	await page.evaluate(() => { globalThis._VSCODE_FILE_ROOT = 'https://fixture.invalid/'; });
	await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text });
	await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text });
}

export async function checkTeamComposer(page, output) {
	const errors = [], results = [];
	page.on('pageerror', error => errors.push(error.message));
	await loadComposer(page);
	const capture = async (name, element) => {
		const rect = await element.boundingBox();
		const viewport = page.viewportSize();
		assert.ok(rect && rect.x >= -1 && rect.y >= -1 && rect.x + rect.width <= viewport.width + 1 && rect.y + rect.height <= viewport.height + 1, name + ' ' + JSON.stringify(rect));
		await page.screenshot({ path: path.join(output, 'composer-' + name + '.png') });
		results.push(name);
	};
	const state = () => page.evaluate(() => composer.state());
	const mount = async (width, dark, count, selected) => {
		await page.setViewportSize({ width, height: 650 });
		await page.evaluate(options => composer.mount(options), { width: width - 24, dark, count, selected });
	};
	const anchor = page.locator('.studio-model-picker .model-picker-name');
	const menu = page.locator('.action-widget:not(.action-list-submenu-panel)');
	const picker = page.locator('.quick-input-widget');
	const openMenu = async () => {
		await anchor.click();
		await page.locator('button.studio-reasoning-model').click();
		await menu.waitFor();
		const rect = await menu.boundingBox();
		await page.mouse.move(rect.x + 12, rect.y + 12);
	};
	const verifyMenuPosition = async (zoom = 1) => {
		const [button, box, list, selected] = await Promise.all([
			anchor.boundingBox(), menu.boundingBox(), menu.locator('.monaco-list').boundingBox(),
			menu.locator('[aria-checked="true"]').boundingBox(),
		]);
		const viewport = page.viewportSize();
		const gutter = 10 * zoom;
		const info = JSON.stringify({ viewport, zoom, button, box, list, selected });
		assert.ok(box.x >= gutter && box.x + box.width <= viewport.width - gutter, info);
		assert.ok(box.y >= gutter && box.y + box.height <= viewport.height - gutter, info);
		assert.ok(box.y + box.height <= button.y - 4 * zoom || box.y >= button.y + button.height + 4 * zoom, info);
		assert.ok(selected && selected.y >= list.y - 1 && selected.y + selected.height <= list.y + list.height + 1, info);
	};
	const openPicker = async label => {
		await openMenu();
		await menu.locator('.monaco-list-row').filter({ hasText: label }).click();
		await picker.waitFor();
	};
	const select = async name => {
		const row = picker.locator('.monaco-list-row').filter({ has: page.getByText(name, { exact: true }) });
		await row.locator('.monaco-checkbox').click();
	};
	const accept = async () => {
		await page.keyboard.press('Enter');
		await picker.waitFor({ state: 'hidden' });
	};
	const verify = async (value, selected, reference) => {
		const current = await state();
		assert.equal(current.value, value);
		assert.equal(current.selected, selected);
		assert.equal(current.reference, reference);
		assert.ok(current.focused, 'return focus to Monaco');
		assert.deepEqual(current.messages, []);
	};
	await mount(720, false, 3);
	const text = '实现登录接口 #login.ts';
	await page.keyboard.insertText(text);
	await page.evaluate(() => composer.trackReference('#login.ts'));
	await openMenu();
	assert.equal(await menu.locator('[aria-checked="true"]').innerText(), 'Gemini');
	assert.doesNotMatch(await menu.innerText(), /主模型/);
	await capture('menu-light', menu);
	await menu.getByRole('menuitem', { name: '分配模型任务…' }).click();
	await picker.waitFor();
	await select('Claude');
	await select('GPT');
	await capture('picker-light', picker);
	await accept();
	const manual = '[@Claude] ' + text + '\n[@GPT] ';
	await verify(manual, 'Gemini', '#login.ts');
	assert.equal((await state()).lineNumber, 2);
	await page.keyboard.insertText('补测试');
	await verify(manual + '补测试', 'Gemini', '#login.ts');
	await page.keyboard.press('Control+z');
	await verify(manual, 'Gemini', '#login.ts');
	await page.keyboard.press('Control+z');
	await verify(text, 'Gemini', '#login.ts');
	await page.keyboard.press('Control+Shift+z');
	await verify(manual, 'Gemini', '#login.ts');
	results.push('two editable tasks', 'reference tracking', 'atomic undo and redo');
	await mount(365, true, 3, ['Claude', 'GPT']);
	const joint = '实现登录限流\n共同规则：不改接口';
	await page.keyboard.insertText(joint);
	await openPicker('一起完成任务…');
	assert.doesNotMatch(await picker.innerText(), /Gemini|主模型/);
	await capture('picker-narrow-dark', picker);
	await page.keyboard.press('Escape');
	await picker.waitFor({ state: 'hidden' });
	assert.equal((await state()).value, joint);
	await openPicker('一起完成任务…');
	await select('Claude');
	await select('GPT');
	await accept();
	await verify('[@Claude] [@GPT] 一起' + joint, 'Gemini');
	await capture('shared-narrow-dark', anchor);
	assert.equal(await page.evaluate(() => composer.submitted()), undefined);
	await page.keyboard.press('Enter');
	assert.deepEqual(await page.evaluate(() => composer.submitted()), { model: 'gemini', participants: ['Claude', 'GPT'], rules: '不改接口' });
	results.push('workspace scope', 'cancel keeps text', 'multi-line shared rules');
	await mount(620, false, 9);
	await openMenu();
	await page.keyboard.insertText('Claude');
	await menu.locator('.studio-model-menu-item').filter({ hasText: 'Claude' }).waitFor();
	assert.equal(await menu.locator('.studio-model-menu-item').count(), 1);
	await capture('filter', menu);
	await menu.locator('.studio-model-menu-item').click();
	await page.waitForFunction(() => composer.state().selected === 'Claude');
	await openMenu();
	assert.equal(await menu.locator('[aria-checked="true"]').innerText(), 'Claude');
	await page.keyboard.press('Escape');
	await menu.waitFor({ state: 'hidden' });
	assert.ok(await anchor.evaluate(node => node === document.activeElement));
	await page.locator('.interactive-input-part .monaco-editor').first().click();
	await page.keyboard.insertText('你负责后端，GPT 写测试。共同规则：先跑测试，再提交报告。');
	await page.keyboard.press('Enter');
	assert.deepEqual(await page.evaluate(() => composer.submitted()), { model: 'claude', participants: ['Claude', 'GPT'], rules: '先跑测试，再提交报告。' });
	results.push('manual submit after model switch', 'explicit recipients without preset', 'rules from current draft only');
	results.push('switch current conversation model', 'escape restores menu trigger');
	await mount(400, true, 3, ['Claude', 'GPT']);
	await page.keyboard.insertText('团队：实现登录限流。共同规则：先补测试。');
	await page.keyboard.press('Enter');
	assert.deepEqual(await page.evaluate(() => composer.submitted()), { model: 'gemini', participants: ['Claude', 'GPT'], rules: '先补测试。' });
	results.push('workspace participants without picker or roles');
	const toggle = page.getByRole('button', { name: '团队模式' });
	const modeState = () => page.evaluate(() => composer.modeState());
	const send = async text => {
		await page.evaluate(() => composer.resetDraft());
		await page.keyboard.insertText(text);
		await page.keyboard.press('Enter');
		return page.evaluate(() => composer.submitted());
	};
	await mount(720, false, 3);
	await toggle.waitFor();
	assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
	await toggle.evaluate(button => button.click());
	assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
	await toggle.click();
	assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
	assert.match(await toggle.getAttribute('title'), /Claude、GPT、Gemini/);
	for (const attr of ['title', 'aria-description']) {
		const hint = await toggle.getAttribute(attr);
		assert.match(hint, /当前模型自动分工.*用“你”指代当前模型/);
		assert.match(hint, /一层同模型子代理，并行调研，修改和测试按序审批/);
		assert.match(hint, /成员和子代理共享.*全局规则、项目规则、会话规则和本轮共同规则/);
		assert.match(hint, /项目上下文和暂停后的补充/);
	}
	assert.equal(await page.evaluate(() => composer.submitted()), undefined);
	assert.equal((await modeState()).other, false);
	await capture('team-mode', toggle);
	for (const draft of ['你好！', '每个模型能开子代理吗？', '在团队模式下每一个独立模型能不能开子代理?', '只讨论方案，先别执行', '给登录接口加限流，不要派发任务']) {
		assert.equal(await send(draft), undefined, draft);
	}
	assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
	results.push('greeting and question stay in chat', 'explicit hold skips delegation without disabling the mode');
	const goal = '给登录接口加限流，补测试和文档';
	assert.deepEqual(await send('给这个项目增加一条规则，以后用 pnpm'), { model: 'gemini', teamGrant: false,
		rule: { scope: 'project', action: 'add', body: '以后用 pnpm' } });
	assert.match((await send('增加规则')).rule.clarification, /全局、项目还是当前会话/);
	assert.deepEqual(await send('项目：先运行测试'), { model: 'gemini', teamGrant: false,
		rule: { scope: 'project', action: 'add', body: '先运行测试' } });
	assert.match((await send('删除会话规则')).rule.clarification, /内容：/);
	assert.deepEqual(await send('内容：先运行测试'), { model: 'gemini', teamGrant: false,
		rule: { scope: 'session', action: 'remove', body: '先运行测试' } });
	results.push('bare rule operations require an explicit scoped reply and cannot start a team task');
	assert.match((await send('增加规则：只用中文回答')).rule.clarification, /请直接回复/);
	assert.deepEqual(await send('当前会话'), { model: 'gemini', teamGrant: false,
		rule: { scope: 'session', action: 'add', body: '只用中文回答' } });
	results.push('only the immediately following trusted reply resolves an ambiguous scope');
	assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
	results.push('explicit project rule stays with selected model in team mode', 'missing scope cannot activate a team');
	const automatic = await send(goal);
	assert.deepEqual(automatic, { model: 'gemini', participants: ['Claude', 'GPT', 'Gemini'], rules: undefined, roles: ['成员 1', '成员 2', '成员 3'], dynamic: true });
	await page.mouse.move(0, 0);
	await capture('dynamic-plan', toggle);
	await page.evaluate(() => composer.resetDraft());
	await page.keyboard.insertText(goal);
	await page.locator('button.studio-composer-approval').click();
	assert.equal((await modeState()).settings, 'approval');
	assert.equal((await modeState()).attached, undefined);
	await page.locator('.studio-composer-leading .action-label.codicon-add').click();
	assert.equal((await modeState()).attached, true);
	assert.equal(await page.evaluate(() => composer.submitted()), undefined);
	assert.equal((await state()).value, goal);
	const sendButton = page.locator('.chat-execute-toolbar .action-label.codicon-arrow-up');
	await sendButton.click();
	assert.deepEqual(await page.evaluate(() => composer.submitted()), automatic);
	await page.evaluate(() => composer.resetDraft());
	await page.keyboard.insertText('GPT 负责测试');
	await sendButton.press('Enter');
	assert.deepEqual((await page.evaluate(() => composer.submitted())).participants, ['GPT']);
	results.push('approval and attachment do not submit', 'toolbar click auto-plans', 'toolbar keyboard submit targets one model');
	const guide = await fs.readFile(new URL('../../../README.md', import.meta.url), 'utf8');
	const example = guide.match(/^\*\*成员也可以开子代理\*\*.*?直接说“([^”]+)”/mu)?.[1];
	assert.ok(example, 'Missing the private research example from the guide');
	const direct = await send(example);
	assert.deepEqual(direct.participants, ['Claude', 'GPT']);
	assert.deepEqual(direct.roles, ['后端', '测试']);
	assert.equal(direct.dynamic, false);
	const direction = '请各自派两个子代理并行调研，再按顺序提交修改和测试';
	assert.equal(direct.pipeline, '[后端] 负责后端。' + direction + '\n[测试] 负责测试。' + direction);
	assert.deepEqual((await send('Claude 负责后端，GPT 负责测试，各自并行调研，再按顺序提交修改和测试')).participants, direct.participants);
	results.push('README private research submitted to both members', 'collective research does not invite extra models');
	assert.match((await send('分工：Claude 负责后端，GPT 负责测试')).roles, /Claude · 后端.*GPT · 测试/s);
	assert.deepEqual((await send(goal)).roles, ['后端', '测试', '成员 3']);
	assert.deepEqual((await send('测试：补充登录用例')).participants, ['GPT']);
	assert.match((await send('查看分工')).roles, /GPT · 测试/);
	results.push('address a planned role', 'review session roles');
	assert.deepEqual((await send('测试交给 GPT')).participants, ['GPT']);
	assert.match((await send('清空分工')).roles, /动态分工/);
	assert.deepEqual(await send(goal), automatic);
	await toggle.press('Space');
	assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
	assert.ok((await modeState()).aborted);
	assert.equal(await send(goal), undefined);
	assert.deepEqual(await send('删除会话规则：用 pnpm'), { model: 'gemini', teamGrant: false,
		rule: { scope: 'session', action: 'remove', body: '用 pnpm' } });
	await page.evaluate(() => composer.resetDraft());
	await page.keyboard.insertText('将全局规则中的 A 改为 B');
	await sendButton.click();
	assert.deepEqual(await page.evaluate(() => composer.submitted()), { model: 'gemini', teamGrant: false,
		rule: { scope: 'global', action: 'edit', body: 'A 改为 B' } });
	assert.equal(await send('增加规则的流程是什么？'), undefined);
	assert.equal(await send('共同规则：用 pnpm'), undefined);
	assert.match((await send('修改规则：把 X 改成 Y')).rule.clarification, /请直接回复/);
	assert.deepEqual(await send('项目'), { model: 'gemini', teamGrant: false, rule: { scope: 'project', action: 'edit', body: '把 X 改成 Y' } });
	assert.equal(await send('项目'), undefined);
	results.push('session rule without team mode', 'toolbar submits a global rule once', 'discussion and shared rules never issue a rule grant');
	results.push('trusted mode toggle', 'session isolation', 'no-rules planning', 'assign and clear roles', 'manual override', 'turn off cancels grants');
	await mount(365, true, 10);
	await toggle.press('Enter');
	assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
	assert.equal((await send(goal)).participants.length, 10);
	await capture('team-mode-narrow-dark', toggle);
	await page.evaluate(() => composer.restrict());
	assert.ok(await toggle.isVisible(), 'A workspace that disables every connection must keep the eligibility hint');
	assert.match(await toggle.getAttribute('aria-description'), /0 个工作区模型/);
	assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
	assert.ok(await toggle.isDisabled());
	assert.ok((await modeState()).aborted);
	results.push('all ten connections available', 'workspace revocation');
	// A 270px content area used to send the current model to overflow.
	// Follow a draft across a real picker selection, including its deictic "you".
	await mount(294, true, 10);
	await toggle.press('Space');
	const narrowDraft = '你负责后端，让 GPT 做测试。共同规则：保留接口。';
	await page.evaluate(() => composer.resetDraft());
	await page.keyboard.insertText(narrowDraft);
	await anchor.waitFor({ timeout: 3000 });
	assert.match(await anchor.getAttribute('aria-label'), /Gemini/);
	await capture('narrow-model-before-switch', anchor);
	await openMenu();
	await verifyMenuPosition();
	const first = await menu.locator('.studio-model-menu-item').filter({ hasText: 'Claude' }).boundingBox();
	assert.ok(first && first.y >= (await menu.locator('.monaco-list').boundingBox()).y);
	await capture('narrow-model-menu', menu);
	await page.keyboard.insertText('Claude');
	await menu.locator('.studio-model-menu-item').filter({ hasText: 'Claude' }).click();
	await page.waitForFunction(() => composer.state().selected === 'Claude');
	assert.equal((await state()).value, narrowDraft);
	assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
	assert.match(await anchor.getAttribute('title'), /Claude/);
	assert.equal(await page.evaluate(() => composer.submitted()), undefined);
	await capture('narrow-model-after-switch', anchor);
	await sendButton.click();
	const reassigned = await page.evaluate(() => composer.submitted());
	assert.equal(reassigned.model, 'claude');
	assert.deepEqual(reassigned.participants, ['Claude', 'GPT']);
	assert.equal(reassigned.rules, '保留接口。');
	results.push('compact model switch preserves draft and team mode', 'current model receives explicit assignment after switch');
	for (const [width, height, zoom, count] of [[270, 520, 1, 3], [365, 440, 1, 8], [600, 440, 2, 10], [1280, 800, 2, 3]]) {
		await page.setViewportSize({ width, height });
		await page.evaluate(options => composer.mount(options), { width: width / zoom, zoom, count, dark: count === 10 });
		await toggle.press('Space');
		await openMenu();
		await verifyMenuPosition(zoom);
		assert.equal(await menu.locator('.action-list-filter').isVisible(), count > 8);
		await capture(['model-menu', width, zoom, count].join('-'), menu);
		await page.keyboard.press('Escape');
		await menu.waitFor({ state: 'hidden' });
		assert.ok(await anchor.evaluate(node => node === document.activeElement));
		assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
		assert.equal(await page.evaluate(() => composer.submitted()), undefined);
	}
	const layouts = [];
	const toolbar = page.locator('.chat-input-toolbars');
	for (const dark of [false, true]) {
		for (const [width, height, zoom = 1, contrast = false] of [
			[1250, 800], [600, 440], [900, 650], [1512, 859], [759, 600], [761, 600], [899, 650], [901, 650],
			[270, 520], [280, 520], [300, 520], [310, 520], [340, 520], [341, 520], [365, 440],
			[600, 440, 2], [1250, 800, 2, true], [600, 440, 1, true],
		]) {
			const name = [contrast ? 'hc' : 'studio', dark ? 'dark' : 'light', width, zoom].join('-');
			await page.setViewportSize({ width, height });
			await page.evaluate(options => composer.mount(options), {
				dark, contrast, zoom, width: width / zoom, count: 10,
				project: 'AI Studio · 应用程序与接口集成自动化测试工作区 / workspace-with-a-long-name',
				longName: 'Gemini-2.5-Pro-Development-and-Testing-Team',
			});
			await page.keyboard.insertText(dark ? '给登录接口加限流，补测试和文档' : 'Add sign-in rate limits, tests and docs.');
			await toggle.press('Space');
			assert.equal(await toggle.getAttribute('aria-pressed'), 'true', name);
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
			const controls = await toolbar.evaluate(node => {
				const selectors = ['.action-label.codicon-add', '.studio-composer-approval', '.studio-model-picker .model-picker-name', '.studio-team-mode', '.action-label.codicon-arrow-up'];
				return selectors.map(selector => {
					const item = node.querySelector(selector);
					if (!item) { return { selector }; }
					const { x, y, width, height } = item.getBoundingClientRect();
					const center = document.elementFromPoint(x + width / 2, y + height / 2);
					return { selector, x, y, width, height, hit: item.contains(center) };
				});
			});
			await page.screenshot({ path: path.join(output, 'composer-' + name + '.png') });
			assert.ok(controls.every(({ x, y, width: w, height: h, hit }, i) => hit && x >= -1 && y >= -1
				&& x + w <= width + 1 && y + h <= height + 1 && w >= 28 * zoom - 1 && h >= 28 * zoom - 1
				&& (!i || x >= controls[i - 1].x + controls[i - 1].width - 1)), name + ' ' + JSON.stringify(controls));
			const selectors = ['.studio-team-mode', '.studio-model-picker .model-picker-name', '.studio-composer-approval'];
			assert.match(await anchor.getAttribute('aria-label'), /Gemini-2.5-Pro-Development-and-Testing-Team/);
			assert.equal(await anchor.getAttribute('title'), await anchor.getAttribute('aria-label'));
			assert.ok(await anchor.locator('.chat-input-picker-label').evaluate(label => label.clientWidth >= 32), name);
			if (await toolbar.locator('.studio-team-mode-count').isVisible()) { selectors.push('.studio-team-mode-count'); }
			layouts.push({ name, controls, ...await reviewAppearance(toolbar, selectors) });
		}
	}
	const pauses = await checkTeamPauses(page, output);
	const memberTasks = [];
	for (const dark of [false, true]) {
		for (const [width, contrast, zoom] of [[304, false, 1], [208, false, 1], [360, true, 2]]) {
			const name = [contrast ? 'hc' : 'studio', dark ? 'dark' : 'light', width, zoom].join('-');
			await page.setViewportSize({ width, height: 650 * zoom });
			await page.evaluate(options => composer.mountMemberTasks(options), { dark, contrast, zoom, long: width / zoom < 304 });
			const pane = page.locator('.studio-inspector-body');
			const owner = pane.locator('.studio-delegation-details > summary');
			assert.equal(await owner.locator('.studio-member-task-count').textContent(), '子代理 2/3');
			const tasks = pane.locator('.studio-member-task');
			assert.equal(await tasks.count(), 3);
			assert.deepEqual(await pane.locator('.studio-delegation-model-info > *').allTextContents(), ['成员任务 2', 'Anthropic 兼容', 'example-api']);
			assert.ok(!await tasks.first().isVisible());
			await owner.press('Enter');
			assert.equal(await pane.getByRole('list', { name: '登录接口 的子代理' }).count(), 1);
			assert.equal(await tasks.locator('button').count(), 0);
			const test = tasks.last().locator('summary');
			await test.press('Space');
			await page.evaluate(() => composer.updateMemberTasks('paused'));
			assert.ok(await test.evaluate(node => document.activeElement === node));
			assert.equal(await test.locator('.studio-delegation-status').textContent(), '已暂停');
			const commands = tasks.last().locator('.studio-member-command');
			assert.equal(await commands.count(), 0);
			for (const [state, label, reason] of [['unavailable', '命令未运行', '沙箱不可用'], ['unsaved', '测试未运行', '请保存后再验证']]) {
				await page.evaluate(value => composer.updateMemberTasks(value), state);
				assert.ok(await test.evaluate(node => document.activeElement === node));
				for (const heading of [owner, test]) {
					assert.equal(await heading.locator('.studio-delegation-status').textContent(), label);
					assert.ok(await heading.evaluate(node => node.scrollWidth <= node.clientWidth + 1), name);
				}
				assert.equal(await commands.count(), 0);
				assert.ok((await tasks.last().locator('pre').textContent()).includes(reason));
				assert.equal(await owner.locator('.studio-member-task-count').textContent(), '子代理 2/3');
			}
			await page.screenshot({ path: path.join(output, 'member-unsaved-' + name + '.png') });
			for (const [state, kind, reason] of [['inspection', '查看信息', '只查询了信息'], ['indirect', '其他命令', '请单独运行验证命令']]) {
				await page.evaluate(value => composer.updateMemberTasks(value), state);
				assert.ok(await test.evaluate(node => document.activeElement === node));
				for (const heading of [owner, test]) {
					assert.equal(await heading.locator('[data-unconfirmed]').textContent(), '验证无结论');
					assert.ok(await heading.evaluate(node => node.scrollWidth <= node.clientWidth + 1), name);
				}
				assert.equal(await pane.locator('[data-not-run]').count(), 0);
				assert.deepEqual(await commands.locator('span').allTextContents(), ['本机 · ' + kind, '退出码 0']);
				assert.ok((await tasks.last().locator('pre').textContent()).includes(reason));
				assert.ok(await test.evaluate(node => {
					const style = getComputedStyle(node);
					const gap = node.nextElementSibling.getBoundingClientRect().top - node.getBoundingClientRect().bottom;
					return gap >= parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) + 1;
				}), name + ' details clear focused summary');
				assert.ok(await tasks.last().evaluate(task => [task, ...task.querySelectorAll('summary, pre, .studio-member-command')]
					.every(node => node.scrollWidth <= node.clientWidth + 1)), name + ' unconfirmed check');
				await reviewAppearance(pane, ['.studio-delegation-status[data-unconfirmed]', '.studio-member-command span'], 'summary');
			}
			await page.screenshot({ path: path.join(output, 'member-unconfirmed-' + name + '.png') });
			await page.evaluate(() => composer.updateMemberTasks('failed'));
			assert.equal(await pane.locator('[data-unconfirmed]').count(), 0);
			assert.ok(await test.evaluate(node => document.activeElement === node));
			assert.equal(await pane.locator('[data-not-run]').count(), 0);
			assert.equal(await test.locator('.studio-delegation-status').textContent(), '失败');
			assert.match(await tasks.last().innerText(), /子代理 3.*验证.*调用工具 1 次[\s\S]*依赖.*调整限流逻辑[\s\S]*测试失败[\s\S]*<error>/);
			assert.equal(await pane.locator('error').count(), 0);
			assert.deepEqual(await commands.locator('span').allTextContents(), ['本机 · 测试命令', '退出码 1']);
			await page.keyboard.press('Tab');
			assert.ok(await tasks.last().locator('pre').evaluate(node => document.activeElement === node));
			await page.screenshot({ path: path.join(output, 'member-tasks-' + name + '.png') });
			const overflow = await pane.evaluate(root => [root, ...root.querySelectorAll('summary, pre, .studio-delegation-member, .studio-member-command')].filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className));
			assert.deepEqual(overflow, [], name);
			memberTasks.push({ name, ...await reviewAppearance(pane, ['.studio-member-task-count', '.studio-delegation-name', '.studio-delegation-status', '.studio-delegation-output', '.studio-member-command > span'], 'summary') });
			await page.evaluate(() => composer.updateMemberTasks('complete'));
			assert.ok(await tasks.last().locator('pre').evaluate(node => document.activeElement === node));
			assert.deepEqual(await commands.locator('span').allTextContents(), ['本机 · 查看信息', '退出码 0', '本机 · 其他命令', '退出码 0', '本机 · 测试命令', '退出码 0']);
			assert.ok(await commands.evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth + 1)));
			assert.equal(await pane.locator('.studio-member-command').count(), 3);
			assert.equal(await owner.locator('.studio-member-task-count').textContent(), '子代理 3/3');
			await page.screenshot({ path: path.join(output, 'member-commands-' + name + '.png') });
			const own = pane.locator('.studio-delegation-details > .studio-delegation-info .studio-member-command');
			await page.evaluate(() => composer.updateMemberTasks('combined'));
			assert.deepEqual(await own.locator('span').allTextContents(), ['本机 · 测试命令', '退出码 0']);
			assert.ok(await own.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
			assert.equal(await tasks.locator('.studio-member-command').count(), 3);
			await owner.click();
			assert.ok(!await tasks.last().isVisible());
			await page.evaluate(() => composer.updateMemberTasks('direct'));
			assert.equal(await tasks.count(), 0);
			assert.equal(await owner.locator('.studio-member-task-count').count(), 0);
			await owner.press('Enter');
			assert.equal(await pane.locator('.studio-member-command').count(), 1);
			assert.ok(await own.isVisible());
			assert.equal(await pane.locator('pre').textContent(), '已运行登录测试。');
			assert.ok(await pane.evaluate(root => [root, ...root.querySelectorAll('summary, pre, .studio-member-command')]
				.every(node => node.scrollWidth <= node.clientWidth + 1)));
			await page.screenshot({ path: path.join(output, 'member-direct-' + name + '.png') });
			await page.evaluate(() => composer.showTeamInputs());
			const headers = pane.locator('.studio-input-attempt summary');
			assert.deepEqual(await headers.locator('strong').allTextContents(), [
				'#1 · 对话', '#2 · 成员任务 1', '#3 · 成员任务 2', '#4 · 成员任务 2 子代理 1', '#5 · 成员任务 1 子代理 1', '#6 · 子助手 5 · 对话', '#7 · 对话',
			]);
			assert.match(await headers.nth(3).innerText(), /提交后取消/);
			assert.deepEqual(await headers.evaluateAll(rows => rows.map(row => row.textContent.match(/全局规则已提交|部分规则未核验|4 类规则已提交/)?.[0] ?? '')),
				['', '全局规则已提交', '部分规则未核验', '4 类规则已提交', '', '', '']);
			assert.deepEqual(await headers.evaluateAll(rows => rows.map(row => row.textContent.match(/补充 [\d–]+ (?:已提交|未核验)/)?.[0] ?? '')),
				['', '补充 1 已提交', '补充 1–2 未核验', '补充 2 已提交', '', '', '补充 1–2 已提交']);
			assert.match(await headers.nth(4).innerText(), /压缩历史/);
			await headers.last().press('Enter');
			assert.match(await pane.locator('.studio-request-update:visible').innerText(), /已带上暂停后的补充 1–2。/);
			await headers.last().press('Enter');
			await headers.nth(1).press('Enter');
			const permission = pane.locator('.studio-request-tools:visible');
			assert.match(await permission.innerText(), /不含命令工具/);
			assert.match(await pane.locator('.studio-request-update:visible').innerText(), /已带上暂停后的补充 1。/);
			const rule = pane.getByRole('definition').and(pane.locator('.studio-request-rules dd'));
			const labels = pane.locator('.studio-request-rules:visible dt');
			assert.deepEqual(await labels.allTextContents(), ['全局规则']);
			assert.deepEqual(await rule.allTextContents(), ['已提交']);
			await headers.nth(1).press('Enter');
			await headers.nth(2).press('Space');
			assert.match(await permission.innerText(), /已提交命令工具.*是否获准运行/);
			assert.ok(await permission.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
			assert.doesNotMatch(await pane.innerText(), /[a-f0-9]{64}/);
			assert.deepEqual(await labels.allTextContents(), ['项目规则', '共同规则']);
			assert.deepEqual(await rule.allTextContents(), ['已提交', '未核验']);
			assert.match(await pane.locator('.studio-request-update:visible').innerText(), /无法确认.*补充 1–2/);
			await headers.nth(2).press('Space');
			await headers.nth(3).press('Space');
			assert.equal(await permission.count(), 0);
			assert.ok(await headers.nth(3).evaluate(node => node.parentElement.open && node === document.activeElement));
			assert.deepEqual(await labels.allTextContents(), ['全局规则', '项目规则', '会话规则', '共同规则']);
			assert.deepEqual(await rule.allTextContents(), ['已提交', '已提交', '已提交', '已提交']);
			const update = pane.locator('.studio-request-update:visible');
			assert.match(await update.innerText(), /已带上暂停后的补充 2。/);
			await update.scrollIntoViewIfNeeded();
			assert.ok(await update.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
			assert.ok(await pane.locator('.studio-request-rules:visible, .studio-request-rules:visible > *').evaluateAll(rows => rows.length === 9 && rows.every(node => node.scrollWidth <= node.clientWidth + 1)));
			assert.ok(await headers.evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth + 1)), name);
			await page.screenshot({ path: path.join(output, 'member-inputs-' + name + '.png') });
		}
	}
	await page.evaluate(() => composer.dispose());
	await page.setViewportSize({ width: 600, height: 520 });
	await page.evaluate(() => composer.mount({ width: 560, count: 3, ruleChat: true }));
	await toggle.click();
	const clarify = await send('增加规则：使用 pnpm');
	assert.equal(clarify.error, undefined, clarify.error);
	assert.equal(clarify.requests, 0);
	assert.match(clarify.visible.join(''), /请直接回复/);
	const applyRule = async (message, action, wanted, count) => {
		await page.evaluate(() => composer.resetDraft());
		await page.keyboard.insertText(message);
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => composer.ruleChatState().error || document.querySelector('.studio-rule-approval'), null, { timeout: 3500 });
		const live = await page.evaluate(() => composer.ruleChatState());
		assert.equal(live.error, undefined, live.error);
		assert.equal(live.status, 'waiting_for_approval');
		assert.equal(live.sent.length, count);
		assert.deepEqual(live.sent.at(-1).tools, ['ProposeRuleChange']);
		assert.equal(live.sent.at(-1).model, 'gemini');
		const card = page.locator('.studio-rule-approval');
		assert.match(await card.innerText(), /会话规则/);
		if (count <= 2) { await capture('session-rule-' + count, card); }
		if (action === 'cancel') { await page.keyboard.press('Escape'); }
		else if (action === 'stop') { await page.evaluate(() => composer.ruleChatState(true)); }
		else { await card.locator('.studio-delete-confirm').click(); }
		const result = await page.evaluate(() => composer.submitted());
		assert.equal(result.error, undefined, result.error);
		assert.equal(result.managed, true);
		assert.equal(result.value, wanted);
		assert.equal(result.requests, count);
		assert.equal(await card.count(), 0);
		assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
		if (action !== 'stop') { assert.match(result.visible.join(''), action === 'cancel' ? /已取消/ : /从下一轮起生效/); }
	};
	await applyRule('当前会话', 'save', '- 使用 pnpm\n', 1);
	await applyRule('修改会话规则：把使用 pnpm 改成使用 npm', 'cancel', '- 使用 pnpm\n', 2);
	await applyRule('修改会话规则：把使用 pnpm 改成使用 yarn', 'save', '- 使用 yarn\n', 3);
	await applyRule('删除会话规则：使用 yarn', 'save', '', 4);
	const bare = await send('增加规则');
	assert.equal(bare.requests, 4);
	assert.match(bare.visible.join(''), /范围和内容/);
	await applyRule('会话：被中断的规则', 'stop', '', 5);
	results.push('local chat agent through proposal, cancel, update, remove and stop with team mode enabled');
	for (const kind of ['busy', 'intervening']) {
		await page.evaluate(event => composer.interruptRule(event), kind);
		await page.evaluate(() => composer.resetDraft());
		await page.keyboard.insertText('增加会话规则：失效的提案');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => composer.ruleChatState().error || document.querySelector('.studio-rule-approval'), null, { timeout: 3500 });
		const live = await page.evaluate(() => composer.ruleChatState());
		assert.equal(live.sent.length, 5, kind);
		assert.match(live.error, kind === 'busy' ? /比较或恢复文件/ : /重新核对/, kind);
		assert.equal(live.value, '');
		assert.equal(await page.locator('.studio-rule-approval').count(), 0);
		const result = await page.evaluate(() => composer.submitted());
		assert.equal(result.requests, 5);
		results.push('a rule submission cannot cross a ' + kind + ' task before dispatch');
	}

	for (const kind of ['profile', 'trust', 'connection', 'model', 'project']) {
		await page.evaluate(() => composer.resetDraft());
		await page.keyboard.insertText('增加会话规则：失效的提案');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => composer.ruleChatState().error || document.querySelector('.studio-rule-approval'), null, { timeout: 3500 });
		const live = await page.evaluate(() => composer.ruleChatState());
		assert.equal(live.error, undefined, live.error);
		assert.equal(live.status, 'waiting_for_approval');
		await page.evaluate(event => composer.interruptRule(event), kind);
		await page.locator('.studio-rule-approval').waitFor({ state: 'detached', timeout: 3500 });
		const ended = await page.evaluate(() => composer.submitted());
		assert.match(ended.error, /规则操作已停止/, kind);
		assert.equal(ended.value, '');
		assert.equal(ended.requests, live.sent.length);
		assert.equal(ended.managed, true);
		results.push('a pending rule is permanently revoked when changing ' + kind);
	}
	await page.evaluate(() => composer.dispose());

	const approvals = await checkMemberApprovals(page, output);
	assert.deepEqual(errors, []);
	return { fixture: 'StudioChatSurface, ChatInputPart, Monaco editor, native toolbars, model picker, ActionWidget, QuickInput, delegation details and approval controls with in-memory workbench services and command bindings', results, layouts, pauses, memberTasks, approvals };
}
