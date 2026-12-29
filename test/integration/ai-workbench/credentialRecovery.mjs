/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

// launchDesktop always supplies --use-inmemory-secretstorage and a temporary
// profile. No real keychain unlock, persistence or cross-process claim is made.
const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-credential-')));
const workspace = path.join(temporary, '示例项目');
const profile = path.join(temporary, 'profile');
const settings = path.join(profile, 'User', 'settings.json');
const evidence = path.resolve('.build/ai-credential-recovery');
const oldKey = 'synthetic-C5-old-only-731';
const newKey = 'synthetic-C5-reentered-862';
const original = 'http://127.0.0.1:47631/private-legacy-route';
const destination = 'http://127.0.0.1:47632/v1';
const report = {
	platform: process.platform, arch: process.arch,
	failureBackend: '--use-inmemory-secretstorage',
	recoveryBackend: 'Simulated persistent storage in a renderer-only Map. No OS keychain or restart verification.',
	checks: [], screenshots: [], modelRequests: 0, pageErrors: 0,
};
let app, page, fixture;

async function openForm() {
	await page.locator('.studio-setup:visible').focus();
	await page.keyboard.press('Enter');
	await page.locator('.model-configuration-form-field input[type=password]:visible').waitFor();
}

async function closeForm() {
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-welcome:visible').waitFor();
}

async function checkSettings(pending) {
	const raw = await fs.readFile(settings, 'utf8');
	assert.equal(raw.includes(oldKey), pending, 'Unexpected change to the local recovery copy');
	assert.equal(raw.includes('"ai.apiKey"'), pending);
	assert.ok(!raw.includes(newKey) && raw.includes(original) && !raw.includes(destination));
	assert.ok(!raw.includes('"ai.modelName"') && !raw.includes('"ai.modelId"'));
}

async function checkRedaction() {
	const masked = await page.evaluate(([oldKey, newKey]) => {
		const html = document.body.innerHTML;
		return !html.includes(oldKey) && !html.includes(newKey)
			&& [...document.querySelectorAll('input, textarea')].every(input =>
				!input.value.includes(oldKey) && (input.type === 'password' || !input.value.includes(newKey)));
	}, [oldKey, newKey]);
	assert.ok(masked, 'The form exposed a credential outside its designated password field');
}

async function capture(stage, mode, width) {
	await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(window => window.isVisible()).setContentSize(w, h),
		[width, width === 1250 ? 800 : 720]);
	await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
	await page.locator('.monaco-workbench.studio-' + mode).waitFor();
	await page.mouse.move(0, 0);
	const panel = page.locator('.studio-key-recovery:visible');
	await panel.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	await checkRedaction();
	const fits = await panel.evaluate(el => {
		const viewport = el.closest('.model-configuration-form-body').getBoundingClientRect();
		const rect = el.getBoundingClientRect();
		return el.scrollWidth <= el.clientWidth + 1 && rect.left >= Math.max(0, viewport.left) - 1
			&& rect.right <= Math.min(innerWidth, viewport.right) + 1 && rect.top >= Math.max(0, viewport.top) - 1
			&& rect.bottom <= Math.min(innerHeight, viewport.bottom) + 1;
	});
	assert.ok(fits, 'Recovery controls are clipped at width ' + width);
	const filename = [stage, mode, width].join('-') + '.png';
	await page.screenshot({ path: path.join(evidence, filename), scale: 'css' });
	report.screenshots.push(filename);
}

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await fs.mkdir(path.dirname(settings), { recursive: true });
	await fs.writeFile(settings, JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'window.autoDetectColorScheme': false, 'ai.apiKey': oldKey, 'ai.apiBase': original, 'ai.apiType': 'openai',
	}, null, 2));
	app = await launchDesktop(workspace, profile, path.join(temporary, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND']);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(/^https?:\/\//, route => {
		const url = new URL(route.request().url());
		if (url.hostname === '127.0.0.1' || /\/(models|chat\/completions|messages|embeddings|responses)$/.test(url.pathname)) { report.modelRequests++; }
		return route.abort();
	});
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await openForm();
	await page.locator('.studio-key-recovery:visible .studio-key-reason').filter({ hasText: '安全存储不可用' }).waitFor();
}

// Replace only the credential service's private dependency in this disposable
// window. Retain the real workbench configuration, migration code and editor.
async function simulateUnlock() {
	fixture = await page.evaluateHandle(async ({ original, destination, oldKey, newKey }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIKeychainService }, { IConfigurationService }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/credentialService', 'platform/configuration/common/configuration',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const service = accessor.get(IAIKeychainService);
			const config = accessor.get(IConfigurationService);
			const previous = service.secretStorageService;
			if (previous.type !== 'in-memory' || service.migrationState?.reason !== 'storageUnavailable'
				|| service.migrationState.target?.origin !== new URL(original).origin || config.inspect('ai.apiKey').userLocalValue !== oldKey) {
				throw new Error('Expected an isolated workbench with a pending local migration');
			}
			const expected = 'ai-studio.apiKey.v2:openai:' + encodeURIComponent(new URL(destination).origin);
			const values = new Map();
			const counts = { writes: 0, wrongWrites: 0, failedReadbacks: 0, verifiedBeforeCleanup: false };
			service.secretStorageService = {
				type: 'persisted',
				async get(key) {
					if (!values.has(key)) { return undefined; }
					if (!counts.failedReadbacks) { counts.failedReadbacks++; return undefined; }
					if (config.inspect('ai.apiKey').userLocalValue === oldKey) { counts.verifiedBeforeCleanup = true; }
					return values.get(key);
				},
				async set(key, value) {
					if (key !== expected || value !== newKey) { counts.wrongWrites++; throw new Error('Unexpected destination or credential'); }
					counts.writes++;
					values.set(key, value);
				},
			};
			return {
				inspect: () => ({ ...counts, cleaned: config.inspect('ai.apiKey').userLocalValue === undefined,
					pending: !!service.migrationState, correctlyBound: values.size === 1 && values.get(expected) === newKey }),
				restore: () => { service.secretStorageService = previous; values.clear(); },
			};
		});
	}, { original, destination, oldKey, newKey });
}

async function exercise() {
	const panel = page.locator('.studio-key-recovery:visible');
	const confirm = panel.locator('.studio-key-confirm');
	const retry = panel.locator('.studio-key-retry');
	const status = panel.locator('.studio-key-status');
	const password = page.locator('.model-configuration-form-field input[type=password]:visible');
	const endpoint = page.getByLabel('服务地址', { exact: true });
	const keyless = page.locator('.model-configuration-keyless input');
	assert.ok(await password.evaluate(el => !el.value));
	await endpoint.fill(destination);
	const text = await panel.innerText();
	assert.ok(text.includes(new URL(original).origin) && text.includes(new URL(destination).origin) && !text.includes('private-legacy-route'));
	assert.ok(await retry.isDisabled());
	await password.fill(newKey);
	assert.ok(await retry.isDisabled());
	await confirm.check();
	assert.ok(await retry.isEnabled());
	await endpoint.fill('');
	assert.ok(await retry.isDisabled() && await confirm.isDisabled() && !await confirm.isChecked());
	assert.ok(await password.evaluate(el => !el.value));
	await endpoint.fill(destination);
	await keyless.check();
	assert.ok(await retry.isDisabled() && await confirm.isDisabled() && await password.isDisabled());
	await keyless.uncheck();
	await password.fill(newKey);
	await confirm.check();
	await capture('confirmation', 'light', 1250);
	await closeForm();
	await checkSettings(true);
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await openForm();
	await panel.waitFor();
	assert.ok(await password.evaluate(el => !el.value));
	assert.ok(!await confirm.isChecked() && await retry.isDisabled());
	await checkRedaction();
	report.checks.push('Original and confirmed origins only, invalid or keyless target blocked, closing and reopening clears input and consent');

	await endpoint.fill(destination);
	await password.fill(newKey);
	await confirm.check();
	await capture('confirmation', 'dark', 600);
	await retry.focus();
	await page.keyboard.press('Enter');
	await status.filter({ hasText: '未完成恢复' }).waitFor();
	assert.ok(!await confirm.isChecked() && await retry.isDisabled());
	await checkSettings(true);
	await capture('unavailable', 'dark', 600);
	report.checks.push('Forced in-memory backend rejects migration and retains the user-local recovery copy');

	await simulateUnlock();
	await password.fill(newKey);
	await confirm.check();
	await retry.click();
	await panel.locator('.studio-key-reason').filter({ hasText: '无法读回' }).waitFor();
	assert.ok(!await confirm.isChecked() && await retry.isDisabled());
	await checkSettings(true);
	await capture('readback-failed', 'dark', 1250);
	await password.fill(newKey);
	await confirm.check();
	await retry.click();
	await status.filter({ hasText: '已安全保存并移除旧配置中的明文密钥。' }).waitFor();
	assert.ok(await password.evaluate(el => !el.value));
	assert.equal(await page.locator('.model-configuration-list-item').count(), 0);
	await checkSettings(false);
	report.simulated = await fixture.evaluate(f => f.inspect());
	assert.deepEqual(report.simulated, {
		writes: 1, wrongWrites: 0, failedReadbacks: 1, verifiedBeforeCleanup: true, cleaned: true, pending: false, correctlyBound: true,
	});
	await capture('recovered', 'dark', 1250);
	await closeForm();
	await openForm();
	assert.equal(await panel.count(), 0);
	assert.ok(await password.evaluate(el => !el.value));
	await checkRedaction();
	report.checks.push('Simulated readback failure preserves the backup, verified retry clears only the old setting, no model selected or saved');
}

try {
	await start();
	await exercise();
	assert.equal(report.pageErrors, 0);
	assert.equal(report.modelRequests, 0);
	assert.deepEqual(await fs.readdir(workspace), []);
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	throw new Error(String(error?.stack ?? error).replaceAll(oldKey, '[redacted]').replaceAll(newKey, '[redacted]'));
} finally {
	await fixture?.evaluate(f => f.restore()).catch(() => {});
	await fixture?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	await fs.rm(temporary, { recursive: true, force: true });
}
