/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-middleware-')));
const workspace = path.join(root, 'workspace');
const profile = path.join(root, 'profile');
const extensions = path.join(root, 'extensions');
const output = path.resolve('.build/ai-agent-middleware');
const observer = 'fixture.studio-observer';
const redirect = 'fixture.studio-redirect';
const provider = 'fixture.chat-b';
const tool = 'studio_compat_echo';
const model = 'studio-shared';
const endpoint = 'ai.fixture.chat-b.catalog/loop-b';
const original = 'ORIGINAL_' + randomUUID();
const substitute = 'SUBSTITUTE_' + randomUUID();
const written = 'COMMITTED_' + randomUUID() + '\n';
const echo = randomUUID();
const frame = data => JSON.stringify(data) + '\n';
const report = {
	platform: process.platform, arch: process.arch, pass: false, pageErrors: 0, discoveries: 0, posts: 0,
	checks: [], screenshots: [], turns: [],
	fixture: 'Development desktop, five MIT test extensions, temporary workspace, synthetic loopback model and in-memory credentials',
};
let app, page, driver, turn, failure, stage = 'setup';

function response(request, res) {
	assert.ok(turn && ++turn.posts <= 2, 'Unexpected model call or retry');
	assert.equal(request.model, model);
	assert.ok(request.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(turn.prompt)));
	const parts = request.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
	const results = parts.filter(part => part.type === 'tool_result');
	if (turn.posts === 1) {
		assert.equal(results.length, 0);
		const names = request.tools.map(t => t.name);
		const offered = names.filter(n => turn.kind === 'external' ? n.startsWith('extension_' + tool + '_') : n === turn.kind);
		assert.equal(offered.length, 1, 'Expected exactly one requested tool in the model catalog');
		turn.offered = offered[0];
		res.end(frame({ kind: 'tool', id: turn.id, name: turn.offered, input: turn.input }) + frame({ stop: 'tool_use' }));
		return;
	}
	assert.equal(results.length, 1);
	assert.equal(results[0].tool_use_id, turn.id);
	assert.ok(!results[0].is_error, 'The tool returned an error after dispatch');
	const content = JSON.stringify(results[0].content);
	assert.ok(content.includes(turn.expected), 'The model did not receive the actual tool result');
	if (turn.kind === 'read_file') {
		assert.ok(!content.includes(turn.expected === original ? substitute : original), 'Content from the wrong file reached the model');
		if (turn.expected === substitute) { assert.ok(content.includes('other.txt')); }
	}
	res.end(frame({ kind: 'text', text: turn.answer }) + frame({ stop: 'end_turn' }));
}

const server = http.createServer(async (req, res) => {
	try {
		const port = server.address().port;
		assert.ok(req.headers.host === '127.0.0.1:' + port && req.socket.remoteAddress === '127.0.0.1');
		assert.ok(req.headers.authorization === 'Bearer synthetic-' + provider + '-' + port && !req.headers.cookie);
		res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
		if (req.method === 'GET' && req.url === '/models') {
			report.discoveries++;
			res.end(frame({ models: [{ id: model, name: '组合示例', contextWindowTokens: 32768, capabilities: { tools: true } }] }));
			return;
		}
		assert.ok(req.method === 'POST' && req.url === '/chat');
		report.posts++;
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		response(JSON.parse(Buffer.concat(chunks).toString()), res);
	} catch (error) {
		failure ??= error;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function install(manifestPath) {
	const source = new URL(manifestPath, import.meta.url);
	const manifest = JSON.parse(await fs.readFile(source, 'utf8'));
	const id = manifest.publisher + '.' + manifest.name;
	if (id === provider) { manifest.studioExample.port = server.address().port; }
	const folder = path.join(extensions, id + '-' + manifest.version);
	await fs.mkdir(folder, { recursive: true });
	await fs.copyFile(new URL(manifest.main, source), path.join(folder, manifest.main));
	await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify(manifest));
}

async function setup() {
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(workspace);
	await fs.writeFile(path.join(workspace, 'sample.txt'), original);
	await fs.writeFile(path.join(workspace, 'other.txt'), substitute);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	await install('./llm-providers/b.json');
	for (const file of ['observer.json', 'redirect.json', 'command/package.json', 'tool/package.json']) {
		await install('./agent-middleware/' + file);
	}
	const name = '组合示例';
	const settings = { modelId: model, apiType: 'extension', endpoint, contextWindowTokens: 32768, tools: true, vision: false };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name, settings: { [name]: settings } },
	]));
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'ai.apiType': 'extension', 'ai.apiBase': endpoint, 'ai.modelName': name, 'ai.modelId': model,
		'ai.agentMiddlewarePermissions': { [observer]: 'observe', [redirect]: 'transformRead' },
		'ai.toolPermissions': { read_file: 'confirm', ['extension:' + tool]: 'confirm' },
		'chat.extensionTools.enabled': true, 'chat.agent.enabled': true, 'chat.mcp.autostart': 'never',
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false, 'workbench.enableExperiments': false,
		'workbench.reduceMotion': 'on',
	}));
}

async function start() {
	stage = 'activation';
	app = await launchDesktop(workspace, profile, extensions, [
		...[provider, observer, redirect].map(id => '--enable-proposed-api=' + id),
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(20000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(/^https?:/, route => route.abort());
	await page.locator('.studio-welcome:visible').waitFor({ timeout: 45000 });
	const win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 820); w.show(); w.focus(); });
	await page.bringToFront();
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { CommandsRegistry, ICommandService }, { IAIAgentService },
			{ IAIModelService }, { IChatWidgetService }, { IStudioAgentMiddlewareService }, { IWorkbenchExtensionManagementService }] = await Promise.all([
			'workbench/common/contributions', 'platform/commands/common/commands', 'platform/ai/browser/aiAgentService',
			'platform/ai/browser/aiModelService', 'workbench/contrib/chat/browser/chat', 'platform/ai/common/agentMiddleware',
			'workbench/services/extensionManagement/common/extensionManagement',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const commands = accessor.get(ICommandService), agent = accessor.get(IAIAgentService), models = accessor.get(IAIModelService);
			const widgets = accessor.get(IChatWidgetService), service = accessor.get(IStudioAgentMiddlewareService);
			const management = accessor.get(IWorkbenchExtensionManagementService);
			const latest = () => widgets.lastFocusedWidget?.viewModel?.model.getRequests().at(-1);
			return {
				command: id => commands.executeCommand(id),
				uninstallRedirect: async location => {
					const installed = async () => (await management.getInstalled()).filter(e => e.identifier.id === 'fixture.studio-redirect');
					const matches = await installed();
					const [copy] = matches;
					if (matches.length !== 1 || copy.isBuiltin || copy.isWorkspaceScoped || copy.location.scheme !== 'file'
						|| copy.location.fsPath !== location) { throw new Error('Temporary redirect extension does not match'); }
					await management.uninstall(copy, { donotIncludePack: true });
					return (await installed()).length === 0;
				},
				hasSnapshot: id => !!CommandsRegistry.getCommand(id + '.snapshot'),
				active: () => service.active,
				ready: ids => models.currentProviderId === 'extension' && models.connectionState === 'configured' && models.supportsTools()
					&& service.active && ids.every(id => CommandsRegistry.getCommand(id + '.snapshot')),
				done: () => !agent.isRunning && latest()?.response?.isComplete && latest().response.result?.metadata?.studioRun?.status === 'success',
			};
		});
	});
	await page.waitForFunction(([d, ids]) => d.ready(ids), [driver, [observer, redirect]], { timeout: 45000 });
}

const command = id => driver.evaluate((d, id) => d.command(id), id);
const snapshot = id => command(id + '.snapshot');
const thread = () => page.locator('.studio-thread:visible');

async function capture(name) {
	await page.mouse.move(0, 0);
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css', animations: 'disabled' });
	report.screenshots.push(name + '.png');
}

async function runTurn(id, prompt, answer, kind, input, expected) {
	stage = id;
	if (turn) {
		await page.locator('.studio-new-button:visible').click();
		await page.locator('.studio-welcome:visible').waitFor();
	}
	turn = { id, prompt, answer, kind, input, expected, posts: 0 };
	const editor = thread().locator('.interactive-input-part:visible .monaco-editor').first();
	await editor.click();
	await editor.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(prompt);
	await page.keyboard.press('Enter');
	if (kind === 'read_file') {
		const dialog = page.locator('.monaco-dialog-box:visible').filter({ hasText: 'read_file' });
		await dialog.getByText('仅允许一次', { exact: true }).waitFor();
		const target = expected === substitute ? 'other.txt' : 'sample.txt';
		const detail = await dialog.innerText();
		assert.ok(detail.includes(target), 'The permission dialog showed the wrong target');
		assert.equal(detail.includes(redirect), expected === substitute);
		if (expected === substitute) { assert.ok(detail.includes('sample.txt') && detail.includes('扩展更改了读取目标')); }
		assert.equal(turn.posts, 1);
		await capture(id + '-approval');
		await dialog.getByText('仅允许一次', { exact: true }).click();
	} else if (kind === 'external') {
		const card = page.locator('.chat-confirmation-widget2:visible').filter({ hasText: '允许本次调用 ' + tool + '？' }).first();
		const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
		await allow.waitFor();
		assert.equal(turn.posts, 1);
		assert.ok(!(await snapshot(observer)).extensions.find(e => e.id === 'fixture.studio-legacy').active);
		await capture(id + '-approval');
		await allow.click();
	}
	await thread().getByText(answer, { exact: false }).last().waitFor();
	await page.waitForFunction(d => d.done(), driver);
	if (failure) { throw failure; }
	assert.equal(turn.posts, 2);
	report.turns.push({ id, kind, posts: turn.posts });
}

function verifyEvents(state, mode) {
	const seen = new Set();
	const expected = ['read_file', 'external', 'write_file'].flatMap(name => ['model', name, 'model']);
	assert.equal(state.events.length, expected.length * 2);
	for (const [index, name] of expected.entries()) {
		const [before, after] = state.events.slice(index * 2, index * 2 + 2);
		assert.ok(typeof before.id === 'string' && before.id && !seen.has(before.id));
		seen.add(before.id);
		assert.equal(after.id, before.id);
		assert.equal(before.phase, 'before');
		assert.equal(after.phase, 'completed');
		for (const event of [before, after]) {
			assert.equal(event.version, 1);
			assert.equal(event.delegated, false);
			assert.equal(event.kind, name === 'model' ? 'model' : 'tool');
			assert.equal(event.tool, name === 'model' ? undefined : name);
			assert.equal(event.path, mode === 'transformRead' && name === 'read_file' && event === before ? 'sample.txt' : undefined);
			assert.ok(Object.keys(event).every(key => ['version', 'id', 'kind', 'phase', 'tool', 'path', 'delegated'].includes(key)));
		}
	}
	const serialized = JSON.stringify(state.events);
	for (const value of [workspace, original, substitute, written.trim(), echo, 'other.txt', 'result.txt', tool]) {
		assert.ok(!serialized.includes(value), 'Unexpected private value in middleware event');
	}
}

async function run() {
	await setup();
	await start();
	const initial = await snapshot(observer);
	assert.ok(initial.registered && (await snapshot(redirect)).registered);
	assert.ok(initial.extensions.some(e => e.id === provider && e.active));
	report.api = initial.api;
	report.checks.push('The model and both v1 middlewares activated alongside stable API extensions');
	await runTurn('redirected-read', '读取示例文件。', '已读取替代文件。', 'read_file', { path: 'sample.txt' }, substitute);
	report.checks.push('A read of sample.txt required host approval for other.txt and returned only its contents');
	await runTurn('compat-command', '调用本地扩展工具。', '已核对命令的返回值。', 'external', { value: echo }, 'COMMAND_RESULT_' + echo);
	report.checks.push('The approved stable language model tool activated an ordinary command and returned its unique result');
	await runTurn('post-write', '将结果写入新文件。', '已写入结果文件。', 'write_file', { path: 'result.txt', content: written }, 'result.txt');
	await thread().locator('.studio-file-changes').filter({ hasText: 'result.txt' }).waitFor();
	await capture(stage);
	assert.equal(await fs.readFile(path.join(workspace, 'result.txt'), 'utf8'), written);
	const observed = await snapshot(observer);
	const transformed = await snapshot(redirect);
	report.extensions = observed.extensions;
	assert.ok([provider, observer, redirect, 'fixture.studio-legacy', 'fixture.studio-stable-tool'].every(id =>
		observed.extensions.some(e => e.id === id && e.active && e.version === '1.0.0')));
	assert.equal(observed.failures, 1);
	assert.equal(transformed.failures, 0);
	verifyEvents(observed, 'observe');
	verifyEvents(transformed, 'transformRead');
	report.callbacks = { observer: observed.events.length, redirect: transformed.events.length, postWriteErrors: observed.failures };
	report.checks.push('The post-write exception did not undo, retry or mask the committed write');
	report.checks.push('Both extensions saw ordered event pairs. Only the transformer saw the original relative path before the read');
	stage = 'withdraw';
	await command(observer + '.stop');
	const temporaryCopy = path.join(extensions, redirect + '-1.0.0');
	assert.equal(await fs.realpath(temporaryCopy), temporaryCopy);
	report.uninstalled = await driver.evaluate((d, location) => d.uninstallRedirect(location), workbenchFsPath(temporaryCopy));
	assert.equal(report.uninstalled, true);
	await page.waitForFunction(d => !d.active(), driver);
	await runTurn('after-withdraw', '再次读取示例文件。', '已读取原文件。', 'read_file', { path: 'sample.txt' }, original);
	const current = await snapshot(observer);
	assert.ok(!current.registered);
	assert.deepEqual(current.events, observed.events);
	// A removed extension can stay loaded until the renderer restarts.
	if (await driver.evaluate((d, id) => d.hasSnapshot(id), redirect)) {
		assert.deepEqual((await snapshot(redirect)).events, transformed.events);
	}
	assert.equal(await fs.readFile(path.join(workspace, 'result.txt'), 'utf8'), written);
	report.checks.push('Disposed the observer and uninstalled the temporary transformer. The next approval and read used sample.txt with no active middleware');
	assert.ok(report.discoveries > 0);
	assert.equal(report.posts, 8);
	assert.equal(report.pageErrors, 0);
	if (failure) { throw failure; }
}

try {
	await run();
	await app.close();
	app = undefined;
	report.pass = true;
} catch (error) {
	report.failure = stage;
	if (page && !page.isClosed()) { await capture('failure').catch(() => {}); }
	console.error(stage, failure ?? error);
	process.exitCode = 1;
} finally {
	await app?.close().catch(() => {});
	if (server.listening) {
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
	}
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
	await fs.rm(root, { recursive: true, force: true });
}
