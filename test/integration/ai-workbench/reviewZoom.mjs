/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function checkReviewAtZoom({ app, page, evidence, report }, dialog, action, name, afterActivation) {
	const capture = async filename => {
		// A renderer screenshot uses CSS coordinates and clips the zoomed
		// window. Capture the Electron surface so the focused action is visible.
		const image = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows().find(w => w.isVisible()).webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
		await fs.writeFile(path.join(evidence, filename), Buffer.from(image, 'base64'));
		report.screenshots.push(filename);
	};
	const settings = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService, ConfigurationTarget }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration'].map(name => import(base + name + '.js')));
		const config = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService));
		const theme = 'workbench.colorTheme';
		const original = config.inspect(theme).userLocalValue;
		return enabled => config.updateValue(theme, enabled ? 'Default High Contrast' : original, ConfigurationTarget.USER_LOCAL);
	});
	const zoom = factor => app.evaluate(({ BrowserWindow }, scale) => BrowserWindow.getAllWindows().find(w => w.isVisible()).webContents.setZoomFactor(scale), factor);
	const width = await page.evaluate(() => innerWidth);
	try {
		await settings.evaluate(set => set(true));
		await page.locator('.monaco-workbench.hc-black').waitFor();
		await zoom(2);
		await page.waitForFunction(value => Math.abs(innerWidth * 2 - value) < 3, width);
		// Personal rule and attachment checks can precede the disk action.
		// Walk the real focus order and fail if the target is not reachable.
		const focus = dialog.locator(action + ':focus');
		const count = await dialog.locator('button:visible, summary:visible, [tabindex="0"]:visible').count();
		for (let i = 0; i <= count; i++) {
			await page.keyboard.press('Tab');
			if (await focus.isVisible()) { break; }
		}
		assert.ok(await focus.isVisible(), 'Keyboard focus did not reach ' + action);
		// The Electron compositor may still show the previous focus ring
		// during the same frame in which Chromium updates activeElement.
		await dialog.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
		assert.ok(await dialog.evaluate((el, selector) => {
			const target = el.querySelector(selector);
			const rect = target.getBoundingClientRect();
			const box = el.getBoundingClientRect();
			const top = el.querySelector('header')?.getBoundingClientRect().bottom ?? box.top;
			return target.matches(':focus-visible') && parseFloat(getComputedStyle(target).outlineWidth) > 0
				&& rect.top >= top && rect.bottom <= box.bottom
				&& rect.right <= box.right && rect.left >= box.left && rect.width > 0
				&& target.scrollWidth <= target.clientWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
		}, action));
		await capture(name);
		await page.keyboard.press('Space');
		await afterActivation(capture);
	} finally {
		await zoom(1);
		await settings.evaluate(set => set(false));
		await page.locator('.monaco-workbench.hc-black').waitFor({ state: 'hidden' });
		await settings.dispose();
		await page.waitForFunction(value => Math.abs(innerWidth - value) < 2, width);
	}
}

export async function checkDiskReviewAtZoom(context, dialog, name, afterClose) {
	await checkReviewAtZoom(context, dialog, '.studio-start-inspect', name, async capture => {
		await dialog.locator('.studio-start-contents dl').waitFor();
		await dialog.locator('.studio-start-inspect:focus').waitFor();
		await context.page.keyboard.press('Space');
		await dialog.locator('.studio-start-contents').waitFor({ state: 'hidden' });
		await afterClose?.(capture);
	});
}
