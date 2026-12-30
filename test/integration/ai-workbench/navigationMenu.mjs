/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';

/** Use the real action widget. Wait for each focus change so slow renderer
 * frames and a pointer left over from a dialog cannot skip a menu item. */
export async function chooseNavigationItem(page, label) {
	const brand = page.locator('.studio-nav-brand:visible');
	await page.mouse.move(4, 4);
	await page.locator('.monaco-dialog-box:visible, .quick-input-widget:visible').first().waitFor({ state: 'hidden' });
	await brand.focus();
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	await brand.press('Enter');
	const menu = page.getByRole('menu', { name: 'AI Studio 菜单' });
	await menu.waitFor();
	await menu.and(page.locator(':focus-within')).waitFor();
	const rows = menu.getByRole('menuitem');
	const index = await rows.evaluateAll((nodes, label) => nodes.findIndex(n => n.getAttribute('aria-label') === label), label);
	assert.ok(index >= 0, 'Missing navigation action ' + label);
	await page.keyboard.press('Home');
	for (let i = 0; i <= index; i++) {
		await rows.nth(i).and(menu.locator('.focused')).waitFor();
		if (i < index) { await page.keyboard.press('ArrowDown'); }
	}
	await page.keyboard.press('Enter');
	await menu.waitFor({ state: 'hidden' });
	assert.equal(await brand.getAttribute('aria-expanded'), 'false');
}
