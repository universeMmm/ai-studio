/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';

/** Use the real action widget. Wait for each focus change so slow renderer
 * frames and a pointer left over from a dialog cannot skip a menu item. */
export async function chooseNavigationItem(page, label, keyboard = true) {
	// The first restore and font/size changes relayout the context view.
	// Wait for that transition instead of racing it or replaying a command.
	await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkbenchLayoutService }] = await Promise.all([
			import(base + 'workbench/common/contributions.js'), import(base + 'workbench/services/layout/browser/layoutService.js'),
		]);
		await WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IWorkbenchLayoutService).whenRestored);
		await document.fonts.ready;
	});
	const brand = page.locator('.studio-nav-brand:visible');
	await page.mouse.move(4, 4);
	await page.locator('.monaco-dialog-box:visible, .quick-input-widget:visible').first().waitFor({ state: 'hidden' });
	await brand.focus();
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	await brand.and(page.locator(':focus')).waitFor();
	if (keyboard) { await brand.press('Space'); }
	else { await brand.click(); }
	const menu = page.getByRole('menu', { name: 'AI Studio 菜单' });
	await menu.waitFor();
	await menu.and(page.locator(':focus-within')).waitFor();
	const rows = menu.getByRole('menuitem');
	const index = await rows.evaluateAll((nodes, label) => nodes.findIndex(n => n.getAttribute('aria-label') === label), label);
	assert.ok(index >= 0, 'Missing navigation action ' + label);
	if (keyboard) {
		await page.keyboard.press('Home');
		for (let i = 0; i <= index; i++) {
			await rows.nth(i).and(menu.locator('.focused')).waitFor();
			if (i < index) { await page.keyboard.press('ArrowDown'); }
		}
		await page.keyboard.press('Enter');
	} else {
		// The widget shields the item under the opening pointer until the
		// first real pointer move. Go to the target before testing the click.
		const target = rows.nth(index);
		const box = await target.boundingBox();
		assert.ok(box && box.width > 0 && box.height > 0);
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
		await target.click();
	}
	await menu.waitFor({ state: 'hidden' });
	assert.equal(await brand.getAttribute('aria-expanded'), 'false');
}
