/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { _electron } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import assert from 'node:assert/strict';
import { verifyInstalledStudio, verifyStudioBuild } from '../../../build/darwin/studioNotary.ts';
import { getVersion } from '../../../build/lib/git.ts';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.join(root, '.build/ai-package');
await fs.mkdir(output, { recursive: true });
const launchedAt = Date.now();
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-packaged-'));
const workspace = path.join(tmp, 'workspace'), profile = path.join(tmp, 'profile');
await fs.mkdir(workspace); await fs.mkdir(path.join(profile, 'User'), { recursive: true });
const unusedPack = path.join(profile, 'clp', 'unused-package-smoke-fixture');
await fs.mkdir(unusedPack, { recursive: true });
await fs.writeFile(path.join(workspace, 'sample.txt'), 'PACKAGED_TOOL_EVIDENCE');
const checks = [], errors = [], requests = [];
const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*'); res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS'); res.setHeader('Access-Control-Allow-Private-Network', 'true');
	if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
	if (req.headers.authorization !== undefined || req.headers['x-api-key'] !== undefined) {
		errors.push('Explicitly keyless package fixture received an authentication header');
		res.writeHead(400).end();
		return;
	}
	const chunks = []; for await (const c of req) { chunks.push(c); }
	const b = JSON.parse(Buffer.concat(chunks).toString() || '{}');
	if (req.url === '/v1/models') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'gpt-5.2' }, { id: 'gpt-5-mini' }] })); return; }
	if (req.url === '/v1/embeddings') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] })); return; }
	if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
	requests.push({ model: b.model, toolCount: b.tools?.length });
	res.setHeader('Content-Type', 'text/event-stream');
	const toolResponse = b.messages?.find(m => m.role === 'tool');
	const delta = toolResponse ? { content: JSON.stringify(toolResponse).includes('PACKAGED_TOOL_EVIDENCE') ? '安装包工具验证通过。' : '安装包工具验证失败。' } : { tool_calls: [{ index: 0, id: 'package_read', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'sample.txt' }) } }] };
	res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: toolResponse ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
const keylessEndpoint = { provider: 'openai', endpoint };
await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({ 'ai.modelId': 'gpt-5.2', 'ai.modelName': 'Package model', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint, 'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false }));
await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([{ vendor: 'ai-studio', name: 'Package model', settings: { 'Package model': { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint } } }]));
let app, page, release, stage = 'launch';
try {
	let executablePath = process.env.STUDIO_TEST_APP || path.resolve(root, '../VSCode-darwin-' + process.arch + '/AI Studio.app/Contents/MacOS/AI Studio');
	if (process.env.STUDIO_TEST_DMG !== undefined) {
		stage = 'verify-installed-mac';
		assert.equal(process.platform, 'darwin');
		assert.ok(process.env.STUDIO_TEST_DMG.endsWith('.dmg'));
		const product = JSON.parse(await fs.readFile(path.join(root, 'product.json'), 'utf8'));
		const installed = path.join('/Applications', product.nameLong + '.app');
		const expected = path.join(installed, 'Contents/MacOS', product.nameLong);
		executablePath = process.env.STUDIO_TEST_APP || expected;
		assert.equal(await fs.realpath(executablePath), expected);
		const dmg = path.resolve(process.env.STUDIO_TEST_DMG);
		const report = JSON.parse(await fs.readFile(dmg + '.notarization.json', 'utf8'));
		const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
		const identity = await verifyStudioBuild(installed, {
			nameLong: product.nameLong, arch: process.arch, bundle: product.darwinBundleIdentifier, commit: getVersion(root),
			version: manifest.version + (product.quality && product.quality !== 'stable' ? '-' + product.quality : ''),
		});
		assert.equal(identity.commit, report.commit);
		assert.equal(identity.version, report.version);
		release = { ...identity, ...await verifyInstalledStudio(dmg, installed, product.darwinBundleIdentifier, process.arch, report) };
		checks.push('Delivered DMG, installed app signature and Gatekeeper verified');
		stage = 'launch';
	}
	const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined
		&& !/(TOKEN|API_KEY|PASSWORD|SECRET|CODESIGN|NOTARY|STUDIO_TEST_)/i.test(key)
		&& !['VSCODE_DEV', 'VSCODE_CLI', 'NODE_ENV', 'ELECTRON_RUN_AS_NODE'].includes(key)));
	app = await _electron.launch({ executablePath, cwd: tmp, args: [workspace, '--enable-smoke-test-driver', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-updates', '--use-inmemory-secretstorage', '--user-data-dir=' + profile, '--extensions-dir=' + path.join(tmp, 'extensions')], env, timeout: 90000 });
	assert.equal(await fs.realpath(await app.evaluate(() => process.execPath)), await fs.realpath(executablePath));
	page = await app.firstWindow({ timeout: 60000 });
	page.on('pageerror', () => errors.push('Renderer exception during ' + stage));
	page.on('requestfailed', r => console.log('Request failed during', stage, r.resourceType()));
	page.setDefaultTimeout(20000); await page.locator('.studio-new-button').waitFor();
	checks.push('Independent packaged application startup');
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1250, 800));
	const actual = await app.evaluate(async ({ app, session }) => { const reference = session.fromPartition('release-system-check', { cache: false }); await reference.setProxy({ mode: 'system' }); return { packaged: app.isPackaged, actualPath: app.getAppPath(), nls: JSON.parse(process.env.VSCODE_NLS_CONFIG || '{}'), system: await reference.resolveProxy('https://www.iana.org'), active: await session.defaultSession.resolveProxy('https://www.iana.org') }; });
	assert.equal(actual.packaged, true); assert.equal(actual.system, actual.active); checks.push('Packaged Electron session follows system proxy');
	stage = 'chat'; await page.locator('.studio-new-button').click();
	const ed = page.locator('.studio-thread .interactive-input-part .monaco-editor').first(); await ed.click(); await ed.locator('textarea:visible, .native-edit-context:visible').first().focus(); await page.keyboard.insertText('请读取 sample.txt 并报告验证结果。'); await page.keyboard.press('Enter');
	await page.getByText('安装包工具验证通过。', { exact: false }).last().waitFor({ timeout: 60000 });
	checks.push('Packaged model streaming and real read_file tool');
	stage = 'menus'; await page.locator('.studio-new-button').click();
	await page.locator('.studio-thread .studio-model-picker .model-picker-name:visible').last().click();
	const slider = page.getByRole('slider', { name: '推理强度' });
	await slider.waitFor();
	await slider.focus(); await page.keyboard.press('End');
	const reduced = await slider.evaluate(element => !!element.closest('.monaco-reduce-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches);
	// updatePlaybackRate commits on the next animation frame.
	await page.waitForFunction(reduce => {
		const fill = document.querySelector('.studio-reasoning-fill');
		const animations = fill?.getAnimations({ subtree: true }).filter(a => a.animationName === 'studio-reasoning-flow') ?? [];
		return !!fill && (reduce ? !animations.length : animations.length > 0 && animations.every(a => a.playbackRate > 1));
	}, reduced, { timeout: 5000 });
	await page.keyboard.press('Escape');
	checks.push(reduced ? 'Reasoning popover respects reduced motion' : 'Reasoning popover and accelerated fill animation');
	await page.locator('.studio-settings-button:visible').click();
	const settings = page.locator('.studio-settings-editor:visible'); await settings.waitFor(); assert.equal(await settings.locator('select').count(), 0); checks.push('Friendly settings without native dropdowns');
	await settings.getByRole('button', { name: '管理模型', exact: true }).click();
	await page.locator('.model-configuration-editor:visible').waitFor();
	checks.push('Packaged model configuration view');
	assert.equal(await page.locator('.model-configuration-keyless input').isChecked(), true);
	await page.locator('.model-configuration-fetch-models').click();
	await page.locator('.model-configuration-model-id-trigger:visible').waitFor();
	await page.locator('.model-configuration-model-id-trigger:visible').click();
	const modelOption = page.locator('.studio-model-id-menu-item').filter({ hasText: 'gpt-5-mini' });
	const bounds = await modelOption.boundingBox(); assert.ok(bounds);
	await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, { steps: 3 });
	await modelOption.click();
	assert.match(await page.locator('.model-configuration-model-id-trigger').innerText(), /gpt-5-mini/);
	assert.equal(await page.locator('.model-configuration-editor select').count(), 0);
	checks.push('Model discovery uses application dropdown');
	stage = 'language-cache';
	const deadline = Date.now() + 65000;
	while (await fs.stat(unusedPack).then(() => true, error => {
		if (error.code !== 'ENOENT') { throw error; }
		return false;
	})) {
		assert.ok(Date.now() < deadline, 'Unused language pack was not cleaned up');
		await page.waitForTimeout(500);
	}
	assert.ok(actual.nls.languagePack?.messagesFile, 'Bundled Chinese translation cache must be active');
	await fs.access(actual.nls.languagePack.messagesFile);
	const logRoot = path.join(profile, 'logs');
	const logFiles = await fs.readdir(logRoot, { recursive: true });
	const sharedLogs = logFiles.filter(f => f.endsWith('sharedprocess.log'));
	assert.ok(sharedLogs.length > 0, 'Missing shared process log');
	for (const log of sharedLogs) { assert.doesNotMatch(await fs.readFile(path.join(logRoot, log), 'utf8'), /uncaught exception/i); }
	checks.push('Bundled Chinese cache survives scheduled cleanup');
	await page.screenshot({ path: path.join(output, 'packaged-models.png') });
	assert.deepEqual(errors, []); checks.push('No renderer exceptions');
	await fs.writeFile(path.join(output, 'packaged-report.json'), JSON.stringify({ success: true, checks, requests, errors, actual, tmp, release, platform: os.platform(), arch: process.arch, osRelease: os.release(), launchedAt }, null, 2));
	console.log(JSON.stringify({ success: true, checks, requests, errors, tmp }, null, 2));
} catch (e) { if (page) { await page.screenshot({ path: path.join(output, 'packaged-failure.png') }).catch(() => { }); } await fs.writeFile(path.join(output, 'packaged-report.json'), JSON.stringify({ success: false, stage, error: String(e), checks, requests, errors, tmp, release, launchedAt }, null, 2)); throw e; }
finally { if (app) { await app.close().catch(() => { }); } await new Promise(r => server.close(r)); }
