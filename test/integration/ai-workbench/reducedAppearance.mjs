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
const evidence = path.resolve('.build', before ? 'ai-reduced-appearance-before' : 'ai-reduced-appearance');
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-reduced-appearance-')));
const workspace = path.join(tmp, '示例项目');
const profile = path.join(tmp, 'profile');
const draft = '请保留这段草稿';
const report = { before, simulation: 'Electron renderer via CDP Emulation.setEmulatedMedia, not OS settings', samples: [], errors: [] };

async function setProfileOverrides(enabled) {
	const base = location.href.split('/out/')[0] + '/out/vs/';
	const [{ WorkbenchContributionsRegistry }, { IConfigurationService, ConfigurationTarget }] = await Promise.all(
		['workbench/common/contributions', 'platform/configuration/common/configuration'].map(name => import(base + name + '.js')));
	const config = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService));
	for (const key of ['workbench.reduceMotion', 'workbench.reduceTransparency']) {
		await config.updateValue(key, enabled ? 'on' : undefined, ConfigurationTarget.USER_LOCAL);
	}
}

function inspectModal(block) {
	const part = block.querySelector('.modal-editor-part');
	const rect = part.getBoundingClientRect();
	const ctx = new OffscreenCanvas(1, 1).getContext('2d');
	function background(element) {
		const color = getComputedStyle(element).backgroundColor;
		ctx.clearRect(0, 0, 1, 1);
		ctx.fillStyle = color;
		ctx.fillRect(0, 0, 1, 1);
		return { color, alpha: ctx.getImageData(0, 0, 1, 1).data[3] };
	}
	const controls = part.querySelectorAll([
		'.studio-settings-switch', '.studio-settings-switch-thumb', '.model-configuration-add-btn',
		'.model-configuration-form-field input', '.model-configuration-save-btn', '.model-configuration-picker-trigger > .codicon'
	].join(', '));
	const firstAction = part.querySelector('.model-configuration-fetch-models, .studio-settings-action');
	const action = firstAction.getBoundingClientRect();
	const viewport = firstAction.closest('.model-configuration-form-body, .studio-settings-editor').getBoundingClientRect();
	return {
		viewport: [innerWidth, innerHeight], rect: rect.toJSON(),
		inBounds: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
		actionVisible: action.width > 0 && action.height > 0 && action.top >= viewport.top && action.bottom <= viewport.bottom && action.left >= viewport.left && action.right <= viewport.right,
		reducedTransparency: matchMedia('(prefers-reduced-transparency: reduce)').matches,
		reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
		scrim: background(block), panel: background(part), blur: getComputedStyle(block).backdropFilter,
		controls: controls.length,
		transitions: Array.from(controls)
			.filter(element => getComputedStyle(element).transitionDuration.split(',').some(value => parseFloat(value) > 0))
			.map(element => element.className || element.tagName)
	};
}

let app;
try {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'window.autoDetectColorScheme': false, 'workbench.colorTheme': 'Studio Light'
	}));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
	const page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => report.errors.push(error.message));
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await page.locator('.studio-setup:visible').click({ trial: true });
	const cdp = await page.context().newCDPSession(page);
	const simulate = value => cdp.send('Emulation.setEmulatedMedia', { features: [
		{ name: 'prefers-reduced-transparency', value }, { name: 'prefers-reduced-motion', value }
	] });
	await simulate('reduce');
	const editor = page.locator('.studio-thread .interactive-input-part .monaco-editor[role="code"]:visible').last();
	await editor.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(draft);
	await editor.locator('.view-lines').getByText(draft).waitFor();
	const paint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	for (const theme of ['light', 'dark']) {
		if (theme === 'dark') {
			await page.locator('.studio-theme-button[data-target-theme=dark]').click();
		}
		await page.locator('.monaco-workbench.studio-' + theme).waitFor();
		for (const size of [[1250, 800], [600, 440]]) {
			await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(width, height), size);
			await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, size);
			await paint();
			for (const [surface, trigger, selector] of [
				['settings', '.studio-settings-button', '.studio-settings-editor'],
				['model', '.studio-setup', '.model-configuration-editor']
			]) {
				const name = [surface, theme, size.join('x')].join('-');
				await page.locator(trigger + ':visible').focus();
				await page.keyboard.press('Enter');
				await page.locator(selector + ':visible').waitFor();
				await paint();
				const modal = page.locator('.monaco-modal-editor-block:visible');
				const sample = { name, surface, ...await modal.evaluate(inspectModal) };
				report.samples.push(sample);
				sample.focusEnteredModal = await modal.evaluate(element => element.contains(document.activeElement));
				if (before && surface === 'model') {
					await modal.locator('.model-configuration-form-field input[type=text]').first().focus();
				}
				await page.screenshot({ path: path.join(evidence, name + '.png') });
				if (!before && theme === 'light' && size[0] === 1250) {
					await simulate('no-preference');
					await paint();
					sample.normal = await modal.evaluate(inspectModal);
					await page.evaluate(setProfileOverrides, true);
					await page.locator('.monaco-workbench.monaco-reduce-transparency.monaco-reduce-motion').waitFor();
					sample.profileOnly = await modal.evaluate(inspectModal);
					await page.evaluate(setProfileOverrides, false);
					await simulate('reduce');
					await paint();
					sample.restored = await modal.evaluate(inspectModal);
				}
				await page.keyboard.press('Escape');
				await modal.waitFor({ state: 'hidden' });
				await editor.locator('.view-lines').getByText(draft).waitFor();
				await paint();
				sample.draftPreserved = true;
				sample.editorFocused = await editor.evaluate(element => element.contains(document.activeElement));
				sample.triggerFocused = await page.locator(trigger).evaluate(element => element === document.activeElement);
				sample.focusTarget = await page.evaluate(() => document.activeElement.className || document.activeElement.tagName);
				console.log(JSON.stringify(sample));
			}
		}
	}
	assert.deepEqual(report.errors, []);
	for (const sample of report.samples) {
		assert.ok(sample.reducedTransparency && sample.reducedMotion, 'CDP media emulation unavailable in ' + sample.name);
		if (before) { continue; }
		assert.ok(sample.focusEnteredModal, 'Focus did not enter ' + sample.name);
		assert.ok(sample.surface === 'settings' ? sample.triggerFocused : sample.editorFocused, 'Unexpected Esc focus in ' + sample.name);
		if (sample.normal) {
			assert.equal(sample.normal.blur, 'blur(3px)', sample.name);
			assert.ok(sample.normal.transitions.length > 0, sample.name);
			assert.ok(!sample.profileOnly.reducedTransparency && !sample.profileOnly.reducedMotion, sample.name);
		}
		for (const state of [sample, sample.restored, sample.profileOnly].filter(Boolean)) {
			assert.ok(state.inBounds && state.actionVisible, 'Clipped content in ' + sample.name);
			assert.equal(state.scrim.alpha, 255, sample.name);
			assert.equal(state.panel.alpha, 255, sample.name);
			assert.equal(state.blur, 'none', sample.name);
			assert.ok(state.controls > 0, sample.name);
			assert.deepEqual(state.transitions, [], sample.name);
		}
	}
} finally {
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n');
	await app?.close();
	await fs.rm(tmp, { recursive: true, force: true });
}
