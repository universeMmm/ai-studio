/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from '../ai-workbench/paths.mjs';

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-providers-')));
const workspace = path.join(temp, 'workspace');
const profile = path.join(temp, 'profile');
const extensions = path.join(temp, 'extensions');
const output = path.resolve('.build/ai-tool-providers');
const names = ['http', 'sql', 'cli'];
const owner = name => 'fixture.provider-' + name;
const id = name => 'ai.' + owner(name) + '.search';
const folder = name => path.join(extensions, owner(name) + '-1.0.0');
const traceFile = name => path.join(temp, owner(name) + '.jsonl');
const database = path.join(folder('sql'), 'catalog.sqlite');
const capabilities = { http: ['read', 'network'], sql: ['read'], cli: ['execute'] };
const labels = { http: '读取、联网', sql: '读取', cli: '执行' };
const report = { platform: process.platform, arch: process.arch, pass: false, aliases: {}, requests: 0, http: [], turns: [], lifecycle: [], screenshots: [] };
const errors = [];
const active = new Set(names);
const blocked = new Set();
const expected = { http: [], sql: [], cli: [] };
let stage = 'installation', turn, app, page, driver;

// Validate discovery at the actual model boundary, including subsequent calls
// in the same turn after an extension was withdrawn.
function catalog(tools) {
	const aliases = {};
	const candidates = tools.map(t => t.function).filter(tool => tool.name.startsWith('extension_search_'));
	for (const name of names) {
		const matches = candidates.filter(tool => tool.description.includes(owner(name)));
		const enabled = active.has(name) && !blocked.has(name);
		assert.equal(matches.length, enabled ? 1 : 0, 'Unexpected offer for ' + owner(name));
		if (!enabled) { continue; }
		const [tool] = matches;
		assert.ok(tool.description.includes(labels[name]));
		assert.equal(tool.parameters.properties.query.type, 'string');
		assert.deepEqual(tool.parameters.required, ['query']);
		assert.equal(tool.parameters.additionalProperties, false);
		aliases[name] = tool.name;
		report.aliases[name] ??= tool.name;
		assert.equal(tool.name, report.aliases[name], 'The public alias must be stable across registrations');
	}
	assert.equal(new Set(Object.values(aliases)).size, candidates.length);
	return aliases;
}

function modelDelta({ tools, messages }) {
	report.requests++;
	assert.ok(turn && ++turn.requests <= 2, 'Unexpected model request');
	assert.ok(messages.some(m => m.role === 'user' && m.content === turn.prompt));
	assert.ok(!JSON.stringify(messages).includes('LATE_VALUE_'));
	const aliases = catalog(tools);
	const results = messages.filter(m => m.role === 'tool');
	if (turn.requests === 1) {
		assert.deepEqual(results, []);
		assert.ok(aliases[turn.name]);
		return { tool_calls: [{ index: 0, type: 'function', id: turn.id,
			function: { name: aliases[turn.name], arguments: JSON.stringify({ query: turn.query }) } }] };
	}
	assert.deepEqual(results.map(message => message.tool_call_id), [turn.id]);
	assert.match(results[0].content, turn.result);
	return { content: turn.reply };
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url, 'http://127.0.0.1');
		if (req.method === 'GET' && url.pathname === '/catalog') {
			const query = url.searchParams.get('q');
			assert.equal(turn?.name, 'http');
			assert.equal(query, turn.query);
			report.http.push(query);
			res.end((query.startsWith('hold-') ? 'LATE_VALUE_' : 'LOCAL_CATALOG_') + query);
			return;
		}
		if (req.url !== '/v1/chat/completions') { res.writeHead(403).end(); return; }
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
		res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
		res.setHeader('Access-Control-Allow-Private-Network', 'true');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key'], 'The local fixture must not receive credentials');
		const chunks = [];
		for await (const data of req) { chunks.push(data); }
		const delta = modelDelta(JSON.parse(Buffer.concat(chunks).toString()));
		res.setHeader('Content-Type', 'text/event-stream');
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		errors.push(error);
		res.writeHead(400).end();
	}
});
server.on('connect', (_req, socket) => socket.destroy());

async function install() {
	await fs.mkdir(extensions);
	for (const name of names) {
		const dest = folder(name);
		await fs.cp(new URL('./providers/' + name + '/', import.meta.url), dest, { recursive: true, filter: file => !String(file).endsWith('.sqlite') });
		const file = path.join(dest, 'package.json');
		const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
		assert.equal(manifest.publisher + '.' + manifest.name, owner(name));
		if (name === 'http') { manifest.catalogPort = server.address().port; }
		if (name === 'sql') { await import(pathToFileURL(path.join(dest, 'seed.mjs')).href); }
		await fs.copyFile(new URL('./providers/trace.js', import.meta.url), path.join(dest, 'trace.js'));
		await fs.writeFile(traceFile(name), '', { flag: 'wx' });
		await fs.writeFile(file, JSON.stringify({ ...manifest, main: './trace.js', traceFile: traceFile(name) }));
	}
	const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.mkdir(workspace);
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': 'gpt-5.2', 'ai.modelName': 'Fixture', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.toolPermissions': Object.fromEntries(names.map(name => ['extension:' + id(name), 'confirm'])),
		'chat.extensionTools.enabled': true, 'chat.agent.enabled': true, 'chat.mcp.autostart': 'never',
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false, 'workbench.enableExperiments': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern', 'window.autoDetectColorScheme': false,
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint } } },
	]));
}

const thread = () => page.locator('.studio-thread:visible');
async function start() {
	app = await launchDesktop(workspace, profile, extensions, [
		...names.map(name => '--enable-proposed-api=' + owner(name)),
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
		'--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.on('pageerror', error => errors.push(error));
	page.setDefaultTimeout(15000);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== 'http://127.0.0.1:' + server.address().port, route => route.abort());
	await page.locator('.studio-welcome:visible').waitFor({ timeout: 45000 });
	const win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 820); w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 30000 });
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }, { IDiffStore },
			{ ILanguageModelToolsService }, { ICommandService }, { IConfigurationService },
			{ IWorkbenchExtensionManagementService, IWorkbenchExtensionEnablementService, EnablementState }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
			'workbench/contrib/aiDiffApply/browser/diffStore', 'workbench/contrib/chat/common/tools/languageModelToolsService',
			'platform/commands/common/commands', 'platform/configuration/common/configuration', 'workbench/services/extensionManagement/common/extensionManagement',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const widgets = a.get(IChatWidgetService), agent = a.get(IAIAgentService), diffs = a.get(IDiffStore);
			const tools = a.get(ILanguageModelToolsService), commands = a.get(ICommandService), config = a.get(IConfigurationService);
			const management = a.get(IWorkbenchExtensionManagementService), enablement = a.get(IWorkbenchExtensionEnablementService);
			const widget = () => widgets.lastFocusedWidget;
			const latest = () => widget()?.viewModel?.model.getRequests().at(-1);
			return {
				control: (owner, ...args) => commands.executeCommand(owner + '.control', ...args),
				changeInstallation: async ({ action, owner, location }) => {
					const installed = async () => (await management.getInstalled()).filter(e => e.identifier.id === owner);
					const matches = await installed();
					const [extension] = matches;
					if (matches.length !== 1 || extension.isBuiltin || extension.isWorkspaceScoped || extension.location.scheme !== 'file'
						|| extension.location.fsPath !== location || !enablement.isEnabled(extension)) {
						throw new Error('Expected exactly one enabled temporary copy of ' + owner);
					}
					if (action === 'uninstall' && owner === 'fixture.provider-http') {
						await management.uninstall(extension, { donotIncludePack: true });
						return { installed: (await installed()).length !== 0 };
					}
					if (action === 'disable' && owner === 'fixture.provider-cli') {
						await enablement.setEnablement([extension], EnablementState.DisabledGlobally);
						return { installed: (await installed()).length === 1, disabled: enablement.isDisabledGlobally(extension) };
					}
					throw new Error('Unexpected fixture lifecycle action');
				},
				permission: id => config.inspect('ai.toolPermissions').userLocalValue?.['extension:' + id],
				catalog: () => [...tools.getTools(undefined)].filter(t => t.id.startsWith('ai.fixture.provider-')).map(t => ({
					id: t.id, owner: t.source.extensionId?.value, capabilities: t.studioProvider?.capabilities, reference: t.toolReferenceName,
				})),
				input: () => widget()?.getInput(),
				request: () => latest()?.id,
				done: id => latest()?.id !== id && !!latest()?.response?.isComplete && !agent.isRunning,
				state: () => ({
					session: agent.sessionId,
					cancelled: !!latest().response?.isCanceled,
					audit: diffs.audit.list(agent.sessionId).filter(e => e.tool === 'external').map(e => e.action),
					results: agent.steps.filter(s => s.type === 'tool_result'),
				}),
			};
		});
	});
	await checkCatalog();
}

async function checkCatalog() {
	const ids = [...active].map(id).sort();
	await page.waitForFunction(([d, keys]) => JSON.stringify(d.catalog().map(t => t.id).sort()) === JSON.stringify(keys),
		[driver, ids], { polling: 100, timeout: 45000 });
	const items = await driver.evaluate(d => d.catalog());
	for (const name of active) {
		assert.deepEqual(items.find(t => t.id === id(name)), {
			id: id(name), owner: owner(name), capabilities: capabilities[name], reference: 'search',
		});
	}
}

async function capture(name) {
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css', animations: 'disabled' });
	report.screenshots.push(name + '.png');
}

async function inspectSource(name) {
	stage = 'input-source';
	const inspector = page.locator('.studio-inspector:visible');
	if (!await inspector.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	// The inspector refreshes its rows as usage and history arrive. Resolve the
	// current row on each frame rather than retaining a detached node.
	await page.waitForFunction(label => {
		const row = [...document.querySelectorAll('.studio-inspector .studio-input-source')].find(element =>
			element.querySelector('.studio-provider-source')?.textContent === label && element.getClientRects().length);
		if (!row || !row.innerText.includes('扩展工具 · search') || !row.innerText.includes('工具结果')) { return false; }
		row.scrollIntoView({ block: 'nearest' });
		const rect = row.getBoundingClientRect();
		return row.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 2));
	}, owner(name) + ' · ' + labels[name]);
	await capture('input-source');
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
}

async function permission(name, rule) {
	stage = name + '-' + rule;
	const picker = page.locator('.quick-input-widget:visible');
	const option = text => picker.locator('.monaco-list-row:visible').filter({ hasText: text }).first();
	await page.locator('.studio-rail-button[aria-label="技能与连接"]:visible').click();
	await option('扩展工具').click();
	for (const entry of active) {
		const text = await option(id(entry)).innerText();
		assert.match(text, blocked.has(entry) ? /已禁止/ : /每次询问/);
		assert.ok(text.includes(labels[entry]), text);
	}
	if (rule === 'deny') { await capture('permissions'); }
	await option(id(name)).click();
	await option(rule === 'deny' ? '禁止使用' : '每次询问').click();
	await picker.waitFor({ state: 'hidden' });
	await page.waitForFunction(([d, key, value]) => d.permission(key) === value, [driver, id(name), rule]);
	if (rule === 'deny') { blocked.add(name); } else { blocked.delete(name); }
}

async function registration(name, action, timeoutMs) {
	if (action === 'register') { active.add(name); } else { active.delete(name); }
	await driver.evaluate((d, args) => d.control(...args), [owner(name), action, timeoutMs]);
	await checkCatalog();
}

async function changeInstallation(name, action) {
	assert.ok((name === 'http' && action === 'uninstall') || (name === 'cli' && action === 'disable'));
	const target = folder(name);
	assert.equal(await fs.realpath(target), target, 'The temporary extension must not link outside the isolated profile');
	active.delete(name);
	const state = await driver.evaluate((d, args) => d.changeInstallation(args),
		{ action, owner: owner(name), location: workbenchFsPath(target) });
	assert.deepEqual(state, action === 'uninstall' ? { installed: false } : { installed: true, disabled: true });
	await checkCatalog();
	report.lifecycle.push({ extension: owner(name), action, ...state });
}

async function readEvents(name) {
	const text = await fs.readFile(traceFile(name), 'utf8');
	return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function verifyInvocations() {
	for (const name of names) {
		const events = await readEvents(name);
		assert.deepEqual(events.filter(e => e.phase === 'invoke'), expected[name].map(query => ({ phase: 'invoke', query, exposed: [] })),
			'Unexpected dispatch or extra context sent to ' + owner(name));
	}
	assert.deepEqual(report.http, expected.http);
}

async function waitForEvent(phase) {
	const deadline = Date.now() + 15000;
	while (!(await readEvents(turn.name)).some(event => event.query === turn.query && event.phase === phase)) {
		if (errors.length) { throw errors[0]; }
		assert.ok(Date.now() < deadline, 'Missing ' + phase + ' event for ' + turn.query);
		await delay(50);
	}
}

async function approval(action) {
	const { name, query } = turn;
	const card = page.locator('.chat-confirmation-widget2:visible').filter({ hasText: '允许本次调用 ' + id(name) + '？' }).first();
	const skip = card.locator('.monaco-button.secondary:visible').filter({ hasText: /^(Skip|跳过)$/ }).first();
	const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
	await skip.waitFor();
	await allow.waitFor();
	const content = await card.textContent();
	assert.ok(content.includes(owner(name)) && content.includes('声明能力') && content.includes(labels[name]), content);
	assert.equal(turn.requests, 1);
	await verifyInvocations();
	if (!report.screenshots.includes(name + '.png')) { await capture(name); }
	if (action === 'skip') {
		await skip.click();
	} else if (action === 'revoke') {
		await registration(name, 'dispose');
	} else {
		expected[name].push(query);
		await allow.click();
		if (query.startsWith('hold-')) {
			await waitForEvent('held');
			if (action === 'withdraw') { await registration(name, 'dispose'); }
			if (action === 'uninstall') { await changeInstallation(name, 'uninstall'); }
			if (action === 'stop') {
				await thread().locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().click();
			}
			await waitForEvent('cancel');
		}
	}
	await skip.waitFor({ state: 'hidden' });
}

async function exercise(key, name, query, result, action = 'allow') {
	stage = key;
	if (!await thread().locator('.studio-welcome:visible').isVisible()) {
		await page.locator('.studio-new-button:visible').click();
		await thread().locator('.studio-welcome:visible').waitFor();
	}
	const prompt = '检查扩展工具 ' + key + '。';
	turn = { id: 'call-' + key, prompt, reply: '本次核对完成 ' + key + '。', name, query, result, requests: 0 };
	await page.keyboard.press((process.platform === 'darwin' ? 'Meta' : 'Control') + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await page.keyboard.insertText(prompt);
	await page.waitForFunction(([d, text]) => d.input() === text, [driver, prompt]);
	const previous = await driver.evaluate(d => d.request());
	await page.keyboard.press('Enter');
	if (action !== 'invalid') { await approval(action); }
	await page.waitForFunction(([d, id]) => d.done(id), [driver, previous], { timeout: 25000 });
	if (errors.length) { throw errors[0]; }
	const stopped = action === 'stop';
	if (!stopped) { await thread().getByText(turn.reply, { exact: false }).last().waitFor(); }
	assert.equal(turn.requests, stopped ? 1 : 2);
	const state = await driver.evaluate(d => d.state());
	const terminals = {
		allow: ['requested', 'approved', 'started', 'completed'], skip: ['requested', 'denied'],
		invalid: ['failed'], revoke: ['requested', 'cancelled'], stop: ['requested', 'approved', 'started', 'cancelled'],
		withdraw: ['requested', 'approved', 'started', 'cancelled'], timeout: ['requested', 'approved', 'started', 'failed'],
		uninstall: ['requested', 'approved', 'started', 'cancelled'],
	};
	report.turns.push({ key, extension: owner(name), action, audit: state.audit, cancelled: state.cancelled, requests: turn.requests });
	assert.equal(state.cancelled, stopped);
	assert.deepEqual(state.audit, terminals[action]);
	assert.ok(!JSON.stringify(state.results).includes('LATE_VALUE_'));
	const issue = { invalid: '$.query', timeout: '工具调用超时', withdraw: '扩展工具已注销', revoke: '扩展工具已注销', uninstall: '扩展工具已注销' }[action];
	if (issue) {
		await thread().getByText(issue, { exact: false }).last().waitFor();
		await capture(action);
	}
	if (String(query).startsWith('hold-')) {
		// Finish the chat before letting the old provider return. In the withdrawal
		// case even a fresh registration under the same id must reject this result.
		if (action === 'withdraw') { await registration(name, 'register'); }
		const release = traceFile(name) + '.release';
		await fs.writeFile(release, '', { flag: 'wx' });
		await waitForEvent('returned');
		await fs.unlink(release);
		assert.deepEqual(await driver.evaluate(d => d.state()), state, 'A delayed extension result changed the completed request');
		assert.ok(!(await thread().textContent()).includes('LATE_VALUE_'));
	}
	await verifyInvocations();
	turn = undefined;
}

try {
	await fs.mkdir(output, { recursive: true });
	await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
	await install();
	const initialDatabase = await fs.readFile(database);
	stage = 'activation';
	await start();
	await permission('cli', 'deny');
	await exercise('skip-http', 'http', 'skip', /^\[denied\]/, 'skip');
	await permission('cli', 'confirm');
	await exercise('invalid-http', 'http', 17, /^\[error\].*\$\.query/, 'invalid');
	await exercise('local-http', 'http', 'studio', /^LOCAL_CATALOG_studio$/);
	await inspectSource('http');
	await exercise('local-sql', 'sql', 'studio', /^Studio · 数据库条目$/);
	await exercise('local-cli', 'cli', 'git version', /^git version \d+\./);
	await exercise('approval-revoked', 'http', 'pending', /^\[cancelled\].*注销/, 'revoke');
	await exercise('sql-after-revoke', 'sql', 'studio', /^Studio · 数据库条目$/);
	await registration('http', 'register');
	await exercise('user-stop', 'http', 'hold-stop', undefined, 'stop');
	await exercise('withdraw-http', 'http', 'hold-withdraw', /^\[cancelled\].*注销/, 'withdraw');
	await exercise('restored-http', 'http', 'restored', /^LOCAL_CATALOG_restored$/);
	await registration('http', 'dispose');
	await registration('http', 'register', 750);
	await exercise('timeout-http', 'http', 'hold-timeout', /^\[error\].*超时/, 'timeout');
	await registration('http', 'dispose');
	await exercise('sql-without-http', 'sql', 'studio', /^Studio · 数据库条目$/);
	await registration('http', 'register', 30000);
	await exercise('uninstall-http', 'http', 'hold-uninstall', /^\[cancelled\].*注销/, 'uninstall');
	stage = 'disable-cli';
	await changeInstallation('cli', 'disable');
	await exercise('sql-after-uninstall', 'sql', 'studio', /^Studio · 数据库条目$/);
	stage = 'shutdown';
	await registration('sql', 'dispose');
	await verifyInvocations();
	await app.close();
	app = undefined;
	assert.deepEqual(await fs.readFile(database), initialDatabase);
	assert.deepEqual(errors, []);
	report.pass = true;
} catch (error) {
	report.failure = stage;
	console.error(stage, errors[0] ?? error);
	if (page && !page.isClosed()) { await capture('failure').catch(() => {}); }
	process.exitCode = 1;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(temp, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
}
