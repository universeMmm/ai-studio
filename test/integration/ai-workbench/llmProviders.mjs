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

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-llm-providers-')));
const workspace = path.join(temp, 'workspace');
const profile = path.join(temp, 'profile');
const extensions = path.join(temp, 'extensions');
const output = path.resolve('.build/ai-llm-providers');
const model = 'studio-shared';
const fileMarker = 'LOCAL_READ_RESULT_173';
const history = { prompt: '甲方独立会话', prefix: '甲方正在回复', tail: '，本轮已完成。' };
const providers = [
	{ variant: 'a', name: '甲号聊天', tools: false },
	{ variant: 'b', name: '乙号工具', tools: true },
];
const [a, b] = providers;
const report = {
	platform: process.platform, arch: process.arch, pass: false, providers: [], checks: [], turns: [], screenshots: [],
	requests: [], unexpectedRequests: 0, pageErrors: 0, sensitiveOutput: false, aborted: [],
	fixture: 'Isolated desktop profile, two loopback services, synthetic extension-owned credentials, in-memory secret storage',
};
const thread = () => page.locator('.studio-thread:visible');
const picker = () => thread().locator('.studio-model-picker .model-picker-name:visible').last();
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const frame = data => JSON.stringify(data) + '\n';
const usage = { kind: 'usage', inputTokens: 17, outputTokens: 5 };
const text = value => frame({ kind: 'text', text: value });
const finish = (res, tail) => res.end(text(tail) + frame(usage) + frame({ stop: 'end_turn' }));
let app, page, driver, pending, failure, stage = 'setup';

function clean(value) {
	return providers.every(provider => !value.includes(provider.credential) && !value.includes(provider.origin));
}

function respond(provider, request, res) {
	const turn = pending;
	assert.ok(turn && turn.provider === provider, 'A request reached an unintended provider');
	assert.ok(++turn.calls <= (turn.mode === 'tool' ? 2 : 1), 'Unexpected retry');
	assert.equal(request.model, model);
	assert.deepEqual(Object.keys(request).sort(), ['maxTokens', 'messages', 'model', 'temperature', 'tools']);
	assert.ok(Array.isArray(request.messages) && Array.isArray(request.tools));
	assert.ok(clean(JSON.stringify(request)), 'Private transport data escaped into the provider request');
	assert.ok(request.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(turn.prompt)), 'Missing user input');
	if (provider === b && turn.mode !== 'shared') {
		assert.ok(!JSON.stringify(request.messages).includes(history.prompt), 'A history was routed to B');
	}
	if (turn.mode === 'continued' || turn.mode === 'shared') {
		assert.ok(request.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(history.prompt)), 'The original user message was lost');
		assert.ok(request.messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes(history.prefix + history.tail)), 'The original response was lost');
		assert.ok(!JSON.stringify(request.messages).includes('继续甲方的历史'), 'An unsent draft was included in the history');
		assert.ok(!JSON.stringify(request.messages).includes('先保留这条跨提供方草稿'), 'A cancelled draft was included in the history');
		assert.ok(!JSON.stringify(request.messages).includes('已从原提供方继续。'), 'The branch included a later answer');
	}
	report.requests.push({ provider: provider.variant, stage, action: turn.mode, tools: request.tools.length });
	res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
	if (turn.mode === 'probe') {
		assert.equal(request.tools.length, 0);
		finish(res, 'OK');
		return;
	}
	if (!provider.tools) {
		assert.equal(request.tools.length, 0, 'Chat-only provider received tool definitions');
	}
	if (turn.mode === 'tool') {
		const tool = request.tools.find(t => t.name === 'read_file');
		assert.ok(tool?.input_schema?.properties?.path);
		const calls = request.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
		const results = calls.filter(c => c.type === 'tool_result');
		if (turn.calls === 1) {
			assert.equal(results.length, 0);
			res.end(frame({ kind: 'tool', name: 'read_file', id: 'local-read', input: { path: 'sample.txt' } })
				+ frame(usage) + frame({ stop: 'tool_use' }));
			return;
		}
		assert.ok(calls.some(c => c.type === 'tool_use' && c.id === 'local-read' && c.name === 'read_file'));
		assert.equal(results.length, 1);
		assert.equal(results[0].tool_use_id, 'local-read');
		assert.ok(!results[0].is_error && JSON.stringify(results[0].content).includes(fileMarker));
	}
	if (turn.mode === 'broken') {
		// A syntactically valid text frame followed by EOF without any finish.
		res.end(text(turn.prefix));
	} else if (['stream', 'stop', 'withdraw'].includes(turn.mode)) {
		turn.res = res;
		res.on('close', () => {
			if (!res.writableEnded) { report.aborted.push(turn.mode); }
		});
		res.write(text(turn.prefix));
	} else {
		finish(res, turn.tail);
	}
}

async function install(provider) {
	const manifest = JSON.parse(await fs.readFile(new URL('./llm-providers/' + provider.variant + '.json', import.meta.url), 'utf8'));
	const definition = manifest.studioExample.provider;
	provider.owner = manifest.publisher + '.' + manifest.name;
	provider.key = 'ai.' + provider.owner + '.' + definition.id + '/' + definition.target;
	provider.label = definition.label;
	provider.server = http.createServer(async (req, res) => {
		try {
			assert.ok(req.socket.remoteAddress === '127.0.0.1' && req.headers.host === new URL(provider.origin).host);
			assert.ok(req.headers.authorization === 'Bearer ' + provider.credential && !req.headers.cookie, 'Wrong provider credential');
			if (req.method === 'GET' && req.url === '/models') {
				report.requests.push({ provider: provider.variant, stage, action: 'models' });
				res.end(frame({ models: [{ id: model, name: '同名示例', contextWindowTokens: 32768, capabilities: { tools: provider.tools } }] }));
				return;
			}
			assert.ok(req.method === 'POST' && req.url === '/chat', 'Unexpected local operation');
			const chunks = [];
			for await (const data of req) { chunks.push(data); }
			respond(provider, JSON.parse(Buffer.concat(chunks).toString()), res);
		} catch (error) {
			failure ??= error;
			report.unexpectedRequests++;
			if (!res.headersSent) { res.writeHead(400); }
			res.end();
		}
	});
	provider.server.listen(0, '127.0.0.1');
	await once(provider.server, 'listening');
	const port = provider.server.address().port;
	provider.origin = 'http://127.0.0.1:' + port;
	provider.credential = 'synthetic-' + provider.owner + '-' + port;
	manifest.studioExample.port = port;
	const folder = path.join(extensions, provider.owner + '-' + manifest.version);
	await fs.mkdir(folder, { recursive: true });
	for (const file of ['extension.js', 'control.js']) {
		await fs.copyFile(new URL('./llm-providers/' + file, import.meta.url), path.join(folder, file));
	}
	await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ ...manifest, main: './control.js' }));
	report.providers.push({ owner: provider.owner, key: provider.key, name: provider.name, model, tools: provider.tools });
}

async function setup() {
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(workspace);
	await fs.writeFile(path.join(workspace, 'sample.txt'), fileMarker);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.index.enabled': false, 'chat.agent.enabled': true, 'chat.mcp.autostart': 'never', 'git.enabled': false,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.enableExperiments': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern', 'window.autoDetectColorScheme': false,
	}));
	for (const provider of providers) { await install(provider); }
	assert.notEqual(a.origin, b.origin);
	assert.notEqual(a.credential, b.credential);
}

async function start(disabled) {
	stage = disabled ? 'restart-without-a' : app ? 'restart' : 'activation';
	await app?.close();
	app = await launchDesktop(workspace, profile, extensions, [
		...providers.map(p => '--enable-proposed-api=' + p.owner),
		...(disabled ? ['--disable-extension=' + disabled.owner] : []),
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	page.on('console', message => { if (!clean(message.text())) { report.sensitiveOutput = true; } });
	await page.route(url => /^https?:$/.test(url.protocol), route => {
		if (/\/(models|chat|completions|messages|responses|embeddings)\/?(?:\?|$)/.test(route.request().url())) { report.unexpectedRequests++; }
		return route.abort();
	});
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	const win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 820); w.show(); w.focus(); });
	await page.bringToFront();
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }, { IStudioLLMProviderService },
			{ ICommandService }, { IConfigurationService }, { IAIModelService }, { ILanguageModelsConfigurationService }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
			'platform/ai/common/llmProvider', 'platform/commands/common/commands', 'platform/configuration/common/configuration',
			'platform/ai/browser/aiModelService', 'workbench/contrib/chat/common/languageModelsConfiguration',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(getter => {
			const widgets = getter.get(IChatWidgetService), agent = getter.get(IAIAgentService), registry = getter.get(IStudioLLMProviderService);
			const commands = getter.get(ICommandService), config = getter.get(IConfigurationService), models = getter.get(IAIModelService);
			const groups = getter.get(ILanguageModelsConfigurationService);
			const widget = () => widgets.lastFocusedWidget;
			const latest = () => widget()?.viewModel?.model.getRequests().at(-1);
			return {
				online: (owner, value) => commands.executeCommand(owner + '.setOnline', value),
				listed: (key, owner) => registry.list().some(e => e.key === key && e.extensionId === owner),
				discovered: (key, model) => registry.get(key)?.models?.some(item => item.id === model),
				configured: name => groups.getLanguageModelsProviderGroups().find(g => g.vendor === 'ai-studio' && g.name === name)?.settings?.[name],
				selected: () => config.getValue('ai.apiBase'),
				ready: () => models.connectionState === 'configured',
				input: () => widget()?.getInput(),
				request: () => latest()?.id,
				done: id => latest()?.id !== id && !!latest()?.response?.isComplete && !agent.isRunning,
				state: () => ({
					cancelled: !!latest().response?.isCanceled,
					summary: latest().response?.result?.metadata?.studioRun,
					attempts: latest().response?.result?.metadata?.studioInput?.attempts,
				}),
			};
		});
	});
	for (const provider of providers) { await registration(provider, provider !== disabled); }
}

async function registration(provider, online) {
	await page.waitForFunction(([d, key, owner, expected]) => d.listed(key, owner) === expected,
		[driver, provider.key, provider.owner, online], { timeout: 45000 });
}

async function setOnline(provider, online) {
	await driver.evaluate((d, [owner, value]) => d.online(owner, value), [provider.owner, online]);
	await registration(provider, online);
}

async function capture(name) {
	assert.ok(clean(await page.evaluate(() => document.body.innerHTML)), 'Private transport data in renderer');
	await page.mouse.move(0, 0);
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css', animations: 'disabled' });
	report.screenshots.push(name + '.png');
}

async function choose(item) {
	await item.waitFor();
	const box = await item.boundingBox();
	assert.ok(box);
	await page.mouse.move(box.x + 10, box.y + box.height / 2, { steps: 5 });
	await item.click();
}

async function verifyConfiguration(provider) {
	await page.waitForFunction(([d, name, key]) => d.configured(name)?.endpoint === key, [driver, provider.name, provider.key]);
	const saved = await driver.evaluate((d, name) => d.configured(name), provider.name);
	assert.equal(saved.apiType, 'extension');
	assert.equal(saved.modelId, model);
	assert.equal(saved.tools, provider.tools);
	assert.equal(saved.vision, false);
	assert.equal(saved.contextWindowTokens, 32768);
	assert.ok(clean(JSON.stringify(saved)) && !saved.apiKey && !saved.keylessEndpoint);
}

async function configure(provider) {
	stage = 'configuration-' + provider.variant;
	if (provider === a) {
		await page.locator('.studio-setup:visible').focus();
		await page.keyboard.press('Enter');
	} else {
		await page.locator('.model-configuration-add-btn:visible').click();
	}
	await page.locator('.model-configuration-source-extension:visible').click();
	assert.equal(await page.locator('.model-configuration-form input[type=password]:visible').count(), 0);
	assert.equal(await page.getByLabel('服务地址', { exact: true }).count(), 0);
	await page.locator('.model-configuration-extension-provider:visible').click();
	const entries = page.locator('.studio-provider-menu-item:visible');
	for (const candidate of providers) {
		await entries.filter({ hasText: candidate.label }).filter({ hasText: candidate.key }).waitFor();
	}
	if (provider === a) { await capture('provider-list'); }
	await choose(entries.filter({ hasText: provider.label }));
	const count = report.requests.length;
	await page.locator('.model-configuration-fetch-models:visible').click();
	await page.waitForFunction(([d, key, id]) => d.discovered(key, id), [driver, provider.key, model]);
	assert.ok(report.requests.slice(count).some(r => r.action === 'models' && r.provider === provider.variant));
	await page.locator('.model-configuration-model-id-trigger:visible').filter({ hasText: model }).waitFor();
	await page.locator('.model-configuration-form-field input[type=text]:visible').first().fill(provider.name);
	const check = capability => page.locator('.model-configuration-check[data-capability=' + capability + ']');
	await check('chat').waitFor();
	assert.equal(await check('tools').getAttribute('data-state'), provider.tools ? 'supported' : 'unsupported');
	if (!provider.tools) { await page.getByText('仅支持聊天，不支持工具调用', { exact: true }).waitFor(); }
	for (const capability of ['completion', 'vision', 'embeddings']) {
		assert.equal(await check(capability).getAttribute('data-state'), 'unsupported');
	}
	pending = { provider, prompt: 'ping', mode: 'probe', calls: 0 };
	await check('chat').click();
	await page.locator('.model-configuration-check[data-capability=chat][data-state=verified]').waitFor();
	assert.equal(pending.calls, 1);
	pending = undefined;
	await capture(stage);
	await page.locator('.model-configuration-save-btn:visible').click();
	await page.locator('.model-configuration-select:visible').filter({ hasText: provider.name }).waitFor();
	await verifyConfiguration(provider);
	await page.waitForFunction(([d, key]) => d.selected() === key && d.ready(), [driver, provider.key]);
}

async function savedDarkForm() {
	stage = 'saved-a-dark-600';
	const form = page.locator('.model-configuration-form-body.model-configuration-extension:visible');
	await page.locator('.model-configuration-list-item.selected:visible').filter({ hasText: a.name }).waitFor();
	await form.locator('.model-configuration-extension-provider').filter({ hasText: a.key }).waitFor();
	await form.getByRole('button', { name: '保存并使用', exact: true }).waitFor();
	const win = await app.browserWindow(page);
	const originalSize = await win.evaluate(w => w.getContentSize());
	const resize = async size => {
		await win.evaluate((w, [width, height]) => w.setContentSize(width, height), size);
		await page.waitForFunction(width => Math.abs(innerWidth - width) < 2, size[0]);
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	};
	const theme = async mode => {
		await page.locator('.studio-theme-button[data-target-theme=' + mode + ']:not([aria-busy])').click();
		await page.locator('.monaco-workbench.studio-' + mode).waitFor();
	};
	const manage = async () => {
		await openMenu();
		await choose(page.locator('.studio-model-menu-manage:visible'));
		await page.locator('.model-configuration-select:visible').filter({ hasText: a.name }).click();
		await form.locator('.model-configuration-extension-provider').filter({ hasText: a.key }).waitFor();
	};
	await closeForm();
	await theme('dark');
	await manage();
	try {
		await resize([600, 820]);
		report.narrow = await form.evaluate(body => {
			const viewport = body.getBoundingClientRect();
			const nodes = [body, ...body.querySelectorAll('button, input, .model-configuration-check, .model-configuration-check span, .model-configuration-picker-name, .model-configuration-extension-status')];
			const overflow = nodes.filter(node => {
				const rect = node.getBoundingClientRect();
				return rect.width && (node.scrollWidth > node.clientWidth + 1 || rect.left < Math.max(0, viewport.left) - 1
					|| rect.right > Math.min(innerWidth, viewport.right) + 1);
			}).map(node => node.className || node.tagName);
			return { width: innerWidth, formWidth: body.clientWidth, overflow };
		});
		await capture(stage);
		assert.deepEqual(report.narrow.overflow, [], 'Saved provider controls overflow at 600px');
		for (const action of ['.model-configuration-save-btn', '.model-configuration-check[data-capability=chat]']) {
			assert.ok(await form.locator(action).evaluate(node => {
				const rect = node.getBoundingClientRect();
				return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
			}), 'Action not reachable on the narrow form: ' + action);
		}
	} finally {
		await resize(originalSize);
		await closeForm();
		await theme('light');
		await manage();
	}
	report.checks.push('The saved A configuration fit the 600px dark window. The original window size and light theme were restored');
}

async function closeForm() {
	await page.keyboard.press(mod + '+w');
	await page.locator('.model-configuration-form:visible').waitFor({ state: 'hidden' });
	await picker().waitFor();
}

async function openMenu() {
	await picker().click();
	const model = page.locator('.studio-reasoning-model:visible');
	const manage = page.locator('.studio-model-menu-manage:visible');
	await model.or(manage).first().waitFor();
	if (await model.isVisible()) { await model.click(); }
	await manage.waitFor();
}

async function inspectMenu(unavailable) {
	const options = page.locator('.studio-model-menu-item:visible');
	await options.filter({ hasText: a.name }).filter({ hasText: unavailable ? '扩展模型不可用' : '仅聊天' }).waitFor();
	await options.filter({ hasText: b.name }).filter({ hasText: '支持工具' }).waitFor();
	await capture(unavailable ? 'model-menu-offline' : 'model-menu');
}

async function newSession() {
	if (!await thread().locator('.studio-welcome:visible').isVisible()) {
		await page.locator('.studio-new-button:visible').click();
		await thread().locator('.studio-welcome:visible').waitFor();
	}
}

async function select(provider) {
	await newSession();
	if (await driver.evaluate(d => d.selected()) !== provider.key) {
		await openMenu();
		await choose(page.locator('.studio-model-menu-item:visible').filter({ hasText: provider.name }));
	}
	await picker().filter({ hasText: provider.name }).waitFor();
	await page.waitForFunction(([d, key]) => d.selected() === key && d.ready(), [driver, provider.key]);
}

async function send(prompt) {
	await page.keyboard.press(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await page.keyboard.press(mod + '+a');
	await page.keyboard.insertText(prompt);
	await page.waitForFunction(([d, text]) => d.input() === text, [driver, prompt]);
	const previous = await driver.evaluate(d => d.request());
	await page.keyboard.press('Enter');
	return previous;
}

async function exercise(provider, mode, { prompt, prefix, tail }, continued = false) {
	stage = mode + '-' + provider.variant;
	if (!continued) { await select(provider); }
	assert.equal(pending, undefined);
	const turn = pending = { provider, mode, prompt, prefix, tail, calls: 0 };
	const previous = await send(prompt);
	if (mode === 'shared') {
		const dialog = page.locator('.monaco-dialog-box:visible').filter({ hasText: '将此会话的历史发送给新的模型提供方？' });
		await dialog.waitFor();
		assert.ok((await dialog.innerText()).includes(a.key) && (await dialog.innerText()).includes(b.key));
		assert.equal(turn.calls, 0);
		await dialog.getByText('切换并发送', { exact: true }).click();
	}
	if (['stream', 'stop', 'withdraw'].includes(mode)) {
		await thread().getByText(prefix, { exact: false }).last().waitFor();
		assert.equal(turn.calls, 1);
		assert.ok(turn.res && !turn.res.writableEnded);
		if (mode === 'stream') {
			await capture('streaming');
			finish(turn.res, tail);
		} else {
			const closed = once(turn.res, 'close');
			if (mode === 'stop') {
				await thread().locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().click();
			} else {
				await setOnline(provider, false);
			}
			let timer;
			try {
				await Promise.race([closed, new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error('Transport did not observe cancellation')), 10000);
				})]);
			} finally { clearTimeout(timer); }
			assert.ok(report.aborted.includes(mode));
		}
	}
	await page.waitForFunction(([d, id]) => d.done(id), [driver, previous], { timeout: 30000 });
	if (failure) { throw failure; }
	const state = await driver.evaluate(d => d.state());
	assert.equal(state.attempts?.length, turn.calls);
	assert.ok(state.attempts.every(attempt => attempt.provider === 'extension' && attempt.extensionKey === provider.key && attempt.status === undefined));
	assert.equal(turn.calls, mode === 'tool' ? 2 : 1);
	assert.equal(state.cancelled, mode === 'stop');
	if (mode === 'broken' || mode === 'withdraw') {
		const warning = mode === 'broken' ? /扩展模型响应中断/ : /扩展模型不可用。请启用原扩展/;
		await thread().getByText(warning).filter({ visible: true }).first().waitFor();
		assert.notEqual(state.summary?.status, 'success');
	} else if (mode !== 'stop') {
		await thread().getByText((prefix ?? '') + tail, { exact: false }).last().waitFor();
		assert.equal(state.summary?.status, 'success');
		assert.ok(state.attempts.every(attempt => attempt.stage === 'response' && attempt.scope));
		assert.deepEqual(state.summary.usage, { inputTokens: usage.inputTokens * turn.calls, outputTokens: usage.outputTokens * turn.calls });
	}
	report.turns.push({ stage, calls: turn.calls, cancelled: state.cancelled, status: state.summary?.status, usage: state.summary?.usage });
	pending = undefined;
	await capture(stage);
}

async function openHistory(expected = history.prefix + history.tail) {
	await page.locator('.studio-session-row:visible').filter({ hasText: history.prompt }).click({ timeout: 45000 });
	await thread().getByText(expected, { exact: false }).last().waitFor();
}

async function cancelProviderChange() {
	stage = 'provider-change';
	await select(b);
	await openHistory('已从原提供方继续。');
	await registration(a, true);
	await registration(b, true);
	assert.equal(await driver.evaluate(d => d.selected()), b.key);
	const before = report.requests.filter(r => r.action !== 'models').length;
	const draft = '先保留这条跨提供方草稿';
	const previous = await send(draft);
	const dialog = page.locator('.monaco-dialog-box:visible').filter({ hasText: '将此会话的历史发送给新的模型提供方？' });
	await dialog.waitFor();
	const detail = await dialog.innerText();
	assert.ok(detail.includes(a.key) && detail.includes(b.key) && detail.indexOf(a.key) < detail.indexOf(b.key));
	assert.equal(report.requests.filter(r => r.action !== 'models').length, before);
	await capture(stage);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
	await page.waitForFunction(([d, id, draft]) => d.input() === draft && (d.done(id) || d.request() === id), [driver, previous, draft]);
	await thread().getByText('此会话的模型来源已变化', { exact: false }).filter({ visible: true }).first().waitFor();
	assert.equal(report.requests.filter(r => r.action !== 'models').length, before);
	assert.equal(report.unexpectedRequests, 0);
	await capture('provider-change-cancelled');
	report.checks.push('With both providers enabled, Escape cancelled sharing A history with B, restored the draft and sent no chat request');
}

async function shareBranch() {
	stage = 'branch-retry';
	const parent = page.locator('.studio-session-item:not(.studio-session-branch)').filter({ hasText: history.prompt });
	const quick = text => page.locator('.quick-input-widget .monaco-list-row:visible').filter({ hasText: text });
	await parent.hover();
	await parent.locator('.studio-session-more').click();
	await quick('分出新会话').click();
	await quick('第 1 轮后').click();
	await page.locator('.studio-session-branch .studio-session-row[aria-current=true]').waitFor();
	const answer = thread().getByText(history.prefix + history.tail, { exact: false }).last();
	await answer.waitFor();
	assert.equal(await driver.evaluate(d => d.selected()), b.key);
	const before = report.requests.filter(r => r.action !== 'models').length;
	const id = await driver.evaluate(d => d.request());
	await answer.hover();
	await thread().locator('.chat-footer-toolbar .codicon-refresh:visible').last().click();
	const notice = page.locator('.monaco-dialog-box:visible').filter({ hasText: '请切回原模型提供方后重试。' });
	await notice.waitFor();
	await capture(stage);
	await page.keyboard.press('Escape');
	await notice.waitFor({ state: 'hidden' });
	assert.equal(await driver.evaluate(d => d.request()), id);
	assert.equal(report.requests.filter(r => r.action !== 'models').length, before);
	await answer.waitFor();
	await exercise(b, 'shared', { prompt: '确认后发送这个分支', tail: '已收到首轮历史。' }, true);
	report.checks.push('Branch retry preserved the original response. Explicit confirmation sent B just the forked turn and new prompt');
}

async function unavailable() {
	await start(a);
	await verifyConfiguration(a);
	await verifyConfiguration(b);
	await select(b);
	stage = 'unavailable-form';
	await openMenu();
	await inspectMenu(true);
	await choose(page.locator('.studio-model-menu-manage:visible'));
	await page.locator('.model-configuration-select:visible').filter({ hasText: a.name }).click();
	await page.locator('.model-configuration-extension-status:visible').filter({ hasText: '不可用' }).waitFor();
	assert.ok(await page.locator('.model-configuration-save-btn:visible').isDisabled());
	await capture(stage);
	await closeForm();
	stage = 'unavailable-history';
	const before = report.requests.filter(r => r.action !== 'models').length;
	await openHistory();
	const previous = await send('继续甲方的历史');
	await thread().getByText(/扩展模型不可用/).filter({ visible: true }).first().waitFor();
	await page.waitForFunction(([d, id]) => d.done(id) || d.request() === id, [driver, previous]);
	assert.equal(report.requests.filter(r => r.action !== 'models').length, before);
	assert.equal(report.unexpectedRequests, 0);
	await verifyConfiguration(a);
	await capture(stage);
	report.checks.push('After restarting with A disabled and B selected, A retained its identity and history. No chat request left the workbench');
}

async function run() {
	await start();
	await configure(a);
	await savedDarkForm();
	await configure(b);
	await closeForm();
	stage = 'model-menu';
	await openMenu();
	await inspectMenu(false);
	await choose(page.locator('.studio-model-menu-item:visible').filter({ hasText: a.name }));
	await page.waitForFunction(([d, key]) => d.selected() === key && d.ready(), [driver, a.key]);
	assert.equal(report.requests.filter(r => r.action === 'probe').length, 2);
	report.checks.push('The native form discovered, probed and saved two configurations with the same model id and different capabilities');
	await exercise(a, 'stream', history);
	await exercise(b, 'tool', { prompt: '读取乙方测试文件', tail: '已核对本地文件。' });
	report.checks.push('A received no tools. B received read_file and the marked result from the workspace. Both turns reported cumulative usage');
	await exercise(b, 'stop', { prompt: '停止这次回答', prefix: '乙方正在等待' });
	await exercise(b, 'broken', { prompt: '验证未完成的响应', prefix: '没有终止帧的片段' });
	await exercise(a, 'withdraw', { prompt: '停止对话提供方', prefix: '等待扩展返回' });
	await exercise(b, 'survivor', { prompt: '单独使用工具提供方', tail: '乙方仍可正常回复。' });
	await setOnline(a, true);
	await exercise(a, 'restored', { prompt: '恢复对话提供方', tail: '甲方已重新连接。' });
	await select(b);
	report.checks.push('Stop and withdrawal closed their respective transports. EOF without a stop frame surfaced an error. Re-registration required a new request');
	await unavailable();
	await start();
	await verifyConfiguration(a);
	await verifyConfiguration(b);
	stage = 'reopened-history';
	await select(a);
	await openHistory();
	await page.waitForFunction(d => d.input() === '继续甲方的历史', driver);
	await capture(stage);
	await exercise(a, 'continued', { prompt: '重新连接甲方', tail: '已从原提供方继续。' }, true);
	report.checks.push('After a second restart the original history reopened and continued through A using the same stable key');
	await cancelProviderChange();
	await shareBranch();
	for (const file of ['settings.json', 'chatLanguageModels.json']) {
		assert.ok(clean(await fs.readFile(path.join(profile, 'User', file), 'utf8')), 'Private transport data persisted in ' + file);
	}
	assert.deepEqual(report.aborted, ['stop', 'withdraw']);
	report.counts = {
		discoveries: report.requests.filter(r => r.action === 'models').length,
		probes: report.requests.filter(r => r.action === 'probe').length,
		chatCalls: report.turns.reduce((total, turn) => total + turn.calls, 0),
		posts: report.requests.filter(r => r.action !== 'models').length,
	};
	assert.equal(report.turns.length, 9);
	assert.equal(report.counts.chatCalls, 10);
	assert.equal(report.counts.posts, 12);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	assert.equal(report.sensitiveOutput, false);
	if (failure) { throw failure; }
}

try {
	await setup();
	await run();
	await app.close();
	app = undefined;
	report.pass = true;
} catch (error) {
	report.failure = stage;
	if (page && !page.isClosed()) { await capture('failure').catch(() => {}); }
	// A failed assertion must not echo HTTP headers, message bodies or secrets.
	const message = (failure ?? error).stack;
	console.error(stage, typeof message === 'string' && clean(message) ? message : 'Unexpected private transport output');
	process.exitCode = 1;
} finally {
	await app?.close().catch(() => {});
	for (const { server } of providers) {
		server?.close();
		server?.closeAllConnections();
	}
	await fs.rm(temp, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
}
