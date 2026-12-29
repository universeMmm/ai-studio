/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-model-checks-')));
const workspace = path.join(temporary, '示例项目');
const profile = path.join(temporary, 'profile');
const settings = path.join(profile, 'User', 'settings.json');
const evidence = path.resolve('.build/ai-model-checks');
const model = 'studio-c4-alpha';
const alternative = 'studio-c4-beta';
const key = 'synthetic-c4-key-589';
const echo = 'private-provider-echo-731';
const base = '/fixture-private-route/v1';
const report = {
	platform: process.platform, arch: process.arch, fixture: '127.0.0.1 only, synthetic credentials, in-memory secret storage',
	checks: [], requests: [], screenshots: [], abortedStreams: 0, unexpectedRequests: 0, pageErrors: 0, sensitiveOutput: false,
};
let app, page, origin, expected;

// Arm exactly one operation per user action. Never record request headers, bodies or arbitrary URLs.
function expectRequest(provider, action) {
	assert.equal(expected, undefined);
	const started = Promise.withResolvers();
	expected = { provider, action, started };
	return started.promise;
}

async function bounded(promise, stage) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error('Timed out waiting for ' + stage)), 10000);
		})]);
	} finally { clearTimeout(timer); }
}

function event(data) {
	return 'data: ' + JSON.stringify(data) + '\n\n';
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Cache-Control', 'no-store');
	try {
		assert.equal(req.socket.remoteAddress, '127.0.0.1');
		assert.equal(req.headers.host, new URL(origin).host);
		assert.ok(expected);
		const { provider, action, started } = expected;
		const anthropic = provider === 'Anthropic';
		const list = action === 'models';
		const route = list ? '/models' + (anthropic ? '?limit=1000' : '') : anthropic ? '/messages' : '/chat/completions';
		assert.equal(req.url, base + route);
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		expected = undefined;
		assert.equal(req.method, list ? 'GET' : 'POST');
		assert.equal(req.headers.cookie, undefined);
		assert.equal(req.headers.authorization, anthropic ? undefined : 'Bearer ' + key);
		assert.equal(req.headers['x-api-key'], anthropic ? key : undefined);
		assert.equal(req.headers['anthropic-version'], anthropic ? '2023-06-01' : undefined);
		if (!list) {
			let body = '';
			for await (const chunk of req) { body += chunk; assert.ok(body.length < 2048); }
			assert.deepEqual(JSON.parse(body), {
				model, stream: true, max_tokens: 128, temperature: 0, messages: [{ role: 'user', content: 'Reply with OK.' }],
				...(anthropic ? { thinking: { type: 'disabled' } } : {}),
			});
		}
		report.requests.push({ provider, action });
		if (list) {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ data: [{ id: model }, { id: alternative }] }));
		} else if (action === 401 || action === 404) {
			res.writeHead(action, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ error: { message: echo + ' ' + key } }));
		} else {
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write(event(anthropic ? { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'O' } }
				: { choices: [{ delta: { content: 'O' }, finish_reason: null }] }));
			// The UI must remain pending while the final event is withheld.
			started.resolve(res);
		}
	} catch {
		report.unexpectedRequests++;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function openForm() {
	await page.locator('.studio-setup:visible').focus();
	await page.keyboard.press('Enter');
	await page.locator('.model-configuration-form-field input[type=password]:visible').waitFor();
}

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await fs.mkdir(path.dirname(settings), { recursive: true });
	await fs.writeFile(settings, JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'window.autoDetectColorScheme': false,
	}));
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	app = await launchDesktop(workspace, profile, path.join(temporary, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', () => report.pageErrors++);
	page.on('console', message => {
		if ([key, echo].some(marker => message.text().includes(marker))) { report.sensitiveOutput = true; }
	});
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\/?(?:\?|$)/.test(route.request().url())) { report.unexpectedRequests++; }
		return route.abort();
	});
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await openForm();
	await page.getByLabel('配置名称', { exact: true }).fill('本机验证');
	assert.match(await page.locator('.model-configuration-check-hint').innerText(), /真实推理请求.*可能计费.*取消/);
}

async function verifyUnpublished() {
	const raw = await fs.readFile(settings, 'utf8');
	assert.ok(![key, echo, origin, model, alternative, '"ai.modelId"', '"ai.modelName"', '"ai.apiBase"', '"ai.apiKey"'].some(value => raw.includes(value)));
	const clean = await page.evaluate(async origin => {
		const root = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIModelService }, { IAIKeychainService }, { ILanguageModelsConfigurationService }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiModelService', 'platform/ai/browser/credentialService',
			'workbench/contrib/chat/common/languageModelsConfiguration',
		].map(name => import(root + name + '.js')));
		const { models, secrets, groups } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => ({
			models: accessor.get(IAIModelService), secrets: accessor.get(IAIKeychainService),
			groups: accessor.get(ILanguageModelsConfigurationService).getLanguageModelsProviderGroups(),
		}));
		return !models.currentModelId && models.connectionState === 'unconfigured' && !groups.some(group => group.vendor === 'ai-studio')
			&& !(await secrets.getApiKey({ provider: 'openai', origin })) && !(await secrets.getApiKey({ provider: 'anthropic', origin }));
	}, origin);
	assert.ok(clean, 'An unsaved probe published a credential, provider group or active model');
}

async function checkRedaction() {
	const safe = await page.evaluate(([key, echo, base]) => {
		const html = document.body.innerHTML;
		return !html.includes(key) && !html.includes(echo)
			&& !document.querySelector('.model-configuration-check-message').innerText.includes(base)
			&& [...document.querySelectorAll('input, textarea')].every(input =>
				!input.value.includes(echo) && (input.type === 'password' || !input.value.includes(key)));
	}, [key, echo, base]);
	assert.ok(safe && !report.sensitiveOutput, 'Credential or provider error text was exposed');
}

async function capture(stage, mode, width) {
	await page.locator('.monaco-workbench.studio-' + mode).waitFor();
	await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(w, w === 1250 ? 800 : 720), width);
	await page.waitForFunction(w => Math.abs(innerWidth - w) < 2, width);
	await page.mouse.move(0, 0);
	const panel = page.locator('.model-configuration-form-section:has(.model-configuration-checks):visible');
	await panel.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	await checkRedaction();
	const fits = await panel.evaluate(el => {
		const viewport = el.closest('.model-configuration-form-body').getBoundingClientRect();
		return [...el.querySelectorAll('button, .model-configuration-check-result, .check-target, .check-detail, time')].every(node => {
			const rect = node.getBoundingClientRect();
			return node.scrollWidth <= node.clientWidth + 1 && rect.left >= Math.max(0, viewport.left) - 1
				&& rect.right <= Math.min(innerWidth, viewport.right) + 1 && rect.top >= Math.max(0, viewport.top) - 1
				&& rect.bottom <= Math.min(innerHeight, viewport.bottom) + 1;
		});
	});
	assert.ok(fits, 'Clipped model checks at width ' + width);
	const filename = [stage, mode, width].join('-') + '.png';
	await page.screenshot({ path: path.join(evidence, filename), scale: 'css' });
	report.screenshots.push(filename);
}

async function chooseItem(name) {
	const row = page.getByRole('menuitemradio', { name, exact: true });
	await row.waitFor();
	// ActionWidget ignores the pointer that opened the menu until it moves.
	const rect = await row.boundingBox();
	assert.ok(rect);
	await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2, { steps: 5 });
	await row.click();
}

async function exercise(provider) {
	const anthropic = provider === 'Anthropic';
	const buttons = page.locator('.model-configuration-check');
	const list = buttons.nth(0);
	const chat = buttons.nth(1);
	const endpoint = page.getByLabel('服务地址', { exact: true });
	const picker = page.locator('.model-configuration-model-id-trigger:visible');
	const result = capability => page.locator('.model-configuration-check-result[data-capability=' + capability + ']');
	const chatResult = result('chat');
	if (anthropic) {
		await page.locator('.model-configuration-provider-trigger').click();
		await chooseItem('Anthropic');
	}
	await page.getByLabel('模型 ID', { exact: true }).fill(model);
	await endpoint.fill(origin + base);
	await page.locator('.model-configuration-form-field input[type=password]:visible').fill(key);
	assert.equal(await buttons.nth(3).getAttribute('data-state'), anthropic ? 'unsupported' : 'unverified');

	async function verifyResult(capability, state, detail) {
		const row = result(capability);
		await row.locator('.check-detail').filter({ hasText: detail }).waitFor();
		const button = capability === 'models' ? list : chat;
		assert.equal(await row.getAttribute('data-state'), state);
		assert.equal(await button.getAttribute('data-state'), state);
		assert.equal(await button.getAttribute('aria-describedby'), await row.getAttribute('id'));
		assert.equal(await row.locator('.check-target').innerText(), [provider, origin, ...(capability === 'chat' ? [model] : [])].join(' · '));
		assert.ok(Number.isFinite(Date.parse(await row.locator('time').getAttribute('datetime'))));
		assert.equal(await buttons.nth(2).getAttribute('data-state'), 'unverified');
		await checkRedaction();
	}

	expectRequest(provider, 'models');
	await list.focus();
	await page.keyboard.press('Enter');
	await picker.waitFor();
	await verifyResult('models', 'verified', /列表接口可达/);
	assert.equal(await chat.getAttribute('data-state'), 'unverified');
	const listId = await result('models').getAttribute('id');
	for (const [status, failure, detail] of [[401, 'authentication', /鉴权失败/], [404, 'modelNotFound', /未找到模型/]]) {
		expectRequest(provider, status);
		await chat.click();
		await verifyResult('chat', 'failed', detail);
		assert.equal(await chatResult.getAttribute('data-failure'), failure);
		assert.equal(await result('models').getAttribute('id'), listId);
		assert.equal(await list.getAttribute('data-state'), 'verified');
		if (!anthropic && status === 401) { await capture('authentication', 'light', 1250); }
		if (anthropic && status === 404) { await capture('not-found', 'dark', 600); }
	}
	report.checks.push(provider + ' list stays verified across HTTP 401 and 404, errors redacted');

	for (const action of ['stream', 'cancel']) {
		const started = expectRequest(provider, action);
		await chat.click();
		const res = await bounded(started, provider + ' ' + action);
		assert.equal(await chat.getAttribute('data-state'), 'pending');
		assert.equal(await chat.getAttribute('aria-label'), '取消验证对话');
		assert.equal(await chatResult.count(), 0);
		if (action === 'stream') {
			res.end(anthropic
				? event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'K' } })
					+ event({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }) + event({ type: 'message_stop' })
				: event({ choices: [{ delta: { content: 'K' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
			await verifyResult('chat', 'verified', /对话验证通过/);
			if (!anthropic) { await capture('verified', 'light', 1250); }
			await verifyUnpublished();
		} else {
			const closed = once(res, 'close');
			await chat.click();
			await verifyResult('chat', 'cancelled', /已取消/);
			await bounded(closed, provider + ' stream abort');
			assert.equal(res.writableEnded, false);
			report.abortedStreams++;
			if (anthropic) { await capture('cancelled', 'dark', 600); }
		}
	}
	await picker.click();
	await chooseItem(alternative);
	await picker.filter({ hasText: alternative }).waitFor();
	assert.equal(await chatResult.count(), 0);
	assert.equal(await chat.getAttribute('data-state'), 'unverified');
	assert.equal(await chat.getAttribute('aria-describedby'), null);
	assert.equal(await result('models').getAttribute('id'), listId);
	await endpoint.fill(origin + base + '/changed');
	assert.equal(await page.locator('.model-configuration-check-result').count(), 0);
	assert.equal(await list.getAttribute('data-state'), 'unverified');
	report.checks.push(provider + ' streamed chat, second-click abort, model change clears chat and endpoint change clears discovery');
}

try {
	await start();
	await exercise('OpenAI');
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-welcome:visible').waitFor();
	await verifyUnpublished();
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await openForm();
	await exercise('Anthropic');
	assert.equal(await page.locator('.model-configuration-list-item').count(), 0);
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-welcome:visible').waitFor();
	await verifyUnpublished();
	await openForm();
	assert.equal(await page.locator('.model-configuration-list-item').count(), 0);
	assert.equal(await page.locator('.model-configuration-check-result').count(), 0);
	assert.ok(await page.locator('.model-configuration-form-field input[type=password]:visible').evaluate(input => !input.value));
	assert.equal(await page.getByLabel('模型 ID', { exact: true }).inputValue(), '');
	assert.deepEqual(await fs.readdir(workspace), []);
	assert.equal(report.pageErrors, 0);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.sensitiveOutput, false);
	assert.equal(report.abortedStreams, 2);
	assert.equal(report.requests.length, 10);
	report.checks.push('Unsaved form never published a model, group or credential. Reopening starts with empty results.');
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	throw new Error(String(error?.stack ?? error).replaceAll(key, '[redacted]').replaceAll(echo, '[redacted]'));
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(temporary, { recursive: true, force: true });
}
