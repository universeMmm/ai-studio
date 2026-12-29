/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import path from 'node:path';
import { reviewAppearance } from './reviewAppearance.mjs';

// Inspect the browser's accessible description, including at widths where
// only the short audience label is painted. This does not run VoiceOver.
async function checkDescription(page, team) {
	const client = await page.context().newCDPSession(page);
	try {
		const { nodes } = await client.send('Accessibility.getFullAXTree');
		const fields = nodes.filter(node => node.role?.value === 'textbox' && node.name?.value === '补充要求，按回车继续');
		assert.equal(fields.length, 1);
		assert.equal(fields[0].description?.value, team ? '补充将随对话模型、成员和子代理的后续请求发送。' : undefined);
	} finally {
		await client.detach();
	}
}

export async function checkTeamPauses(page, output) {
	const results = [];
	const row = page.locator('.studio-execution-controls');
	const pause = row.locator('.studio-execution-pause');
	const resume = row.locator('.studio-execution-resume');
	const audience = row.locator('.studio-execution-audience');
	const field = row.locator('.studio-execution-supplement');
	const readOnly = row.locator('.studio-execution-readonly');
	const state = () => page.evaluate(() => composer.currentExecution());
	for (const dark of [false, true]) {
		for (const [width, height, zoom, contrast, team] of [
			[810, 480, 1, false, true], [600, 440, 1, false, true], [375, 610, 1, false, true],
			[270, 440, 1, false, true], [600, 440, 2, false, true], [900, 620, 2, true, true], [375, 610, 1, false, false],
		]) {
			const name = [team ? 'team' : 'solo', contrast ? 'hc' : 'studio', dark ? 'dark' : 'light', width, zoom].join('-');
			await page.setViewportSize({ width, height });
			await page.evaluate(options => composer.mount(options), { dark, contrast, zoom, width: width / zoom, running: team ? 'team' : 'solo' });
			assert.equal(await audience.isVisible(), false);
			await pause.press('Space', { timeout: 3000 });
			await field.waitFor({ timeout: 3000 });
			assert.ok(await field.evaluate(node => node === document.activeElement));
			await checkDescription(page, team);
			assert.equal(await audience.isVisible(), team);
			assert.equal(await field.getAttribute('aria-describedby'), team ? await audience.locator('.studio-execution-recipients').getAttribute('id') : null);
			if (team) {
				assert.match(await audience.innerText(), /对话模型、成员和子代理|与团队共享/);
				assert.match(await field.evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).textContent), /对话模型、成员和子代理/);
			}
			await field.fill('只做调研，检查登录接口的边界条件');
			await page.evaluate(() => composer.showExecution(false));
			assert.equal(await row.count(), 0);
			assert.equal((await state()).delivered.length, 0);
			await page.evaluate(() => composer.showExecution(true));
			assert.equal(await field.inputValue(), '只做调研，检查登录接口的边界条件');
			assert.equal(await audience.isVisible(), team);
			await field.evaluate(node => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })));
			assert.equal((await state()).state, 'paused');
			await field.press('Tab');
			assert.ok(await readOnly.evaluate(node => node === document.activeElement));
			await readOnly.press('Space');
			await readOnly.press('Tab');
			assert.ok(await resume.evaluate(node => node === document.activeElement));
			const layout = await row.evaluate(node => {
				const bounds = node.getBoundingClientRect();
				const bad = [...node.children].filter(item => !item.hidden).filter(item => {
					const r = item.getBoundingClientRect();
					return item.scrollWidth > item.clientWidth + 1 && item.tagName !== 'INPUT' || r.x < bounds.x - 1 || r.right > bounds.right + 1
						|| r.top < bounds.top - 1 || r.bottom > bounds.bottom + 1 || !item.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
				}).map(item => item.className);
				return { bad, x: bounds.x, y: bounds.y, right: bounds.right, bottom: bounds.bottom };
			});
			await page.screenshot({ path: path.join(output, 'pause-' + name + '.png') });
			assert.ok(!layout.bad.length && layout.x >= -1 && layout.y >= -1 && layout.right <= width + 1 && layout.bottom <= height + 1,
				name + ' ' + JSON.stringify(layout));
			const toolbar = await page.locator('.chat-input-toolbars').boundingBox();
			assert.ok(toolbar && toolbar.y >= layout.bottom && toolbar.y + toolbar.height <= height + 1, name + ' ' + JSON.stringify(toolbar));
			const selectors = ['.studio-execution-status', '.studio-execution-resume', '.studio-execution-option', '.studio-execution-supplement'];
			if (team) { selectors.push('.studio-execution-audience span:not(.codicon)'); }
			results.push({ name, layout, toolbar, teamDescription: team, ...await reviewAppearance(row, selectors) });
			await resume.press('Enter');
			assert.deepEqual(await state(), {
				state: 'running', readOnly: true, delivered: [{ role: 'user', content: '只读\n只做调研，检查登录接口的边界条件' }],
			});
			assert.equal(await audience.isVisible(), false);
			assert.equal(await field.getAttribute('aria-describedby'), null);
			assert.ok(await pause.evaluate(node => node === document.activeElement));
			await pause.press('Enter');
			assert.equal(await field.inputValue(), '');
			assert.equal(await readOnly.isDisabled(), true);
			assert.equal(await audience.isVisible(), team);
			await field.press('Escape');
			assert.equal((await state()).state, 'paused');
			await field.press('Enter');
			assert.equal((await state()).delivered.length, 1);
			assert.equal(await page.evaluate(() => composer.submitted()), undefined);
		}
	}
	return results;
}
