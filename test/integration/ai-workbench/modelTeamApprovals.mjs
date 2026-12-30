/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import path from 'node:path';
import { reviewAppearance } from './reviewAppearance.mjs';

export async function checkMemberApprovals(page, output) {
	const checks = [];
	const result = action => page.evaluate(action => composer.approvalResult(action), action);
	const checkRepeat = async control => {
		const ignored = await control.evaluate(node => ['Enter', ' '].every(key =>
			!node.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, repeat: true }))));
		assert.ok(ignored);
	};
	const decision = async (action, expected) => {
		const actual = await result(action);
		assert.deepEqual(actual, { allowed: expected, focused: true, unchanged: true, error: undefined });
		assert.equal(await page.locator('.studio-delete-approval, .studio-edit-review, .studio-inline-review').count(), 0);
	};
	const screens = [
		['light', 1250, 800, false, false, 1], ['dark', 600, 440, true, false, 1],
		['narrow', 375, 560, false, false, 1], ['contrast-dark', 600, 440, true, true, 1],
		['contrast-light', 600, 440, false, true, 1], ['zoom', 1250, 800, true, false, 2],
	];
	for (const [theme, width, height, dark, contrast, zoom, child] of screens.flatMap(screen => [[...screen, true], [...screen, false]])) {
		await page.setViewportSize({ width, height });
		const teamRequester = { role: '后端', model: width > 600 ? 'Claude' : '工作区模型 · API-' + 'Backend'.repeat(17), memberTask: 3, ...(child && { ordinal: 2 }) };
		const requester = child ? /成员任务 3 · 子代理 2.*后端/ : /成员任务 3(?!.*子代理).*后端/;
		const sample = async (kind, root, selectors) => {
			const name = (child ? 'approval-' : 'member-approval-') + kind + '-' + theme;
			const metrics = await root.evaluate(el => {
				const box = el.getBoundingClientRect();
				return {
					overflow: el.scrollWidth - el.clientWidth, vertical: el.scrollHeight - el.clientHeight,
					inside: box.x >= -1 && box.y >= -1 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1,
					clipped: [...el.querySelectorAll('button, .studio-edit-review-requester strong, .studio-delete-requester')]
						.filter(item => item.getClientRects().length && item.scrollWidth > item.clientWidth + 1).map(item => item.className),
				};
			});
			await page.screenshot({ path: path.join(output, name + '.png') });
			assert.ok(metrics.inside && metrics.overflow <= 1 && metrics.vertical <= 1 && !metrics.clipped.length, name + JSON.stringify(metrics));
			const identity = root.locator('.studio-edit-review-requester, .studio-delete-requester');
			assert.match(await identity.textContent(), requester);
			assert.ok((await identity.textContent()).includes(teamRequester.model));
			if (kind !== 'delete') {
				const actor = identity.locator('.studio-edit-review-actor');
				const clipped = width <= 600;
				await page.waitForFunction(clipped => {
					const actor = document.querySelector('.studio-edit-review-actor');
					return actor?.getAttribute('tabindex') === (clipped ? '0' : '-1');
				}, clipped, { timeout: 3000 });
				if (clipped) {
					const number = identity.locator('strong');
					const position = await number.boundingBox();
					if (kind === 'edit') { await root.locator('.studio-edit-review-close').press('Tab'); }
					else { await root.locator('button:not(.studio-inline-accept)').press('Shift+Tab'); }
					assert.ok(await actor.evaluate(el => el.matches(':focus-visible')), name);
					assert.ok((await actor.getAttribute('aria-label')).includes(teamRequester.model));
					await actor.press('ArrowRight');
					assert.ok(await actor.evaluate(el => el.scrollLeft > 0));
					await actor.press('End');
					assert.ok(await actor.evaluate(el => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1));
					assert.deepEqual(await number.boundingBox(), position);
					await actor.press('Home');
					assert.equal(await actor.evaluate(el => el.scrollLeft), 0);
					await actor.press('End');
					await actor.press('Tab');
					assert.equal(await actor.evaluate(el => el.scrollLeft), 0);
				}
			}
			checks.push({ name, ...metrics, ...await reviewAppearance(root, selectors) });
		};
		const start = async kind => {
			await page.evaluate(options => composer.startApproval(options), { dark, contrast, kind, teamRequester, zoom });
			assert.equal(await result('duplicate'), false);
		};
		await start('edit');
		const dialog = page.getByRole('dialog', { name: /审阅修改/ });
		const reject = dialog.locator('.studio-edit-review-reject');
		const accept = dialog.locator('.studio-edit-review-accept');
		await dialog.locator('.studio-edit-review-accept:enabled').waitFor();
		assert.ok(await reject.evaluate(el => el.matches(':focus')));
		assert.match(await dialog.ariaSnapshot(), child ? /成员任务 3 · 子代理 2/ : /成员任务 3/);
		await sample('edit', dialog, ['.studio-edit-review-requester strong', '.studio-edit-review-requester bdi', '.studio-edit-review-accept']);
		await checkRepeat(accept);
		if (theme === 'dark') { await accept.press('Enter'); }
		else { await page.keyboard.press('Escape'); }
		await decision('', theme === 'dark');

		await start('draft');
		await dialog.locator('.studio-edit-review-inline').click();
		const inline = page.locator('.studio-inline-review-panel');
		await inline.locator('button.studio-inline-accept:enabled').waitFor();
		assert.match(await page.locator('.studio-inline-review').getAttribute('aria-label'), requester);
		await sample('inline', inline, ['.studio-edit-review-requester strong', '.studio-edit-review-requester bdi', '.studio-inline-accept']);
		await checkRepeat(inline.locator('.studio-inline-accept'));
		if (theme === 'light') { await inline.locator('.studio-inline-accept').press('Enter'); }
		else if (theme !== 'dark') { await inline.locator('.studio-inline-accept').press('Escape'); }
		await decision(theme === 'dark' ? 'cancel' : '', theme === 'light');

		await start('delete');
		const card = page.getByRole('alertdialog', { name: '允许删除这个文件吗？' });
		assert.ok(await card.locator('.studio-delete-reject').evaluate(el => el.matches(':focus')));
		await sample('delete', card, ['.studio-delete-requester', '.studio-delete-path', '.studio-delete-confirm', '.studio-delete-reject']);
		await checkRepeat(card.locator('.studio-delete-confirm'));
		if (theme === 'light') { await page.keyboard.press('Escape'); }
		else if (theme !== 'narrow') {
			if (theme !== 'dark') { await result('expire'); }
			await card.locator('.studio-delete-confirm').press('Enter');
		}
		await decision(theme === 'narrow' ? 'cancel' : '', theme === 'dark');
	}
	for (const [theme, width, height, dark, contrast, zoom] of screens) {
		await page.setViewportSize({ width, height });
		const scope = theme === 'light' || contrast ? 'project' : theme === 'dark' || theme === 'narrow' ? 'session' : 'global';
		const action = theme === 'dark' ? 'remove' : theme === 'zoom' ? 'add' : 'edit';
		const location = scope === 'session' ? '仅当前会话' : scope === 'global' ? '/home/owner/.ai-studio/AGENT.md' : '/project/登录服务/AGENT.md';
		const before = action !== 'add' ? '使用 npm 安装依赖' : undefined;
		const after = action === 'remove' ? undefined : '使用 pnpm 安装依赖，提交前运行测试';
		const rule = { request: { scope, action, body: '不显示原始请求' }, before, after, location, legacy: theme === 'contrast-light' ? ['AGENTS.md'] : [] };
		await page.evaluate(options => composer.startApproval(options), { dark, contrast, kind: 'rule', rule, zoom });
		const card = page.getByRole('alertdialog', { name: /(?:修改|增加|删除)(?:会话|全局|项目)规则/ });
		assert.equal(await result('duplicate'), false);
		assert.equal(await card.locator('.studio-delete-path').textContent(), location);
		assert.deepEqual(await card.locator('dd').allTextContents(), [before, after, location].filter(Boolean));
		assert.ok(await card.getByRole('button', { name: '取消' }).evaluate(el => el.matches(':focus')));
		const ok = card.locator('.studio-delete-confirm');
		await checkRepeat(ok);
		await ok.evaluate(button => button.click());
		assert.ok(await card.isVisible());
		const box = await card.boundingBox();
		assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1);
		assert.ok(await card.evaluate(root => [root, ...root.querySelectorAll('dd, button')].every(node => node.scrollWidth <= node.clientWidth + 1)));
		const name = 'rule-' + theme;
		await page.screenshot({ path: path.join(output, name + '.png') });
		if (theme === 'light' || theme === 'zoom') { await ok.press('Enter'); }
		else if (theme === 'dark') { await ok.click(); }
		else if (theme === 'narrow') { await page.keyboard.press('Escape'); }
		else if (theme === 'contrast-light') { await result('expire'); await ok.click(); }
		await decision(theme === 'contrast-dark' ? 'cancel' : '', ['light', 'zoom', 'dark'].includes(theme));
		checks.push({ name, scope, action, width, height });
	}

	await page.evaluate(() => composer.dispose());
	return checks;
}
