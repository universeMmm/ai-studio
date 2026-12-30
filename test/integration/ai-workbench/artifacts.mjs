/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-artifacts-')));
const workspace = path.join(tmp, '周报');
const profile = path.join(tmp, 'profile');
const extensions = path.join(tmp, 'extensions');
const fixture = path.join(extensions, 'fixture.studio-chart-1.0.0');
const evidence = path.resolve('.build/ai-artifacts');
const modelId = 'artifacts-fixture';
const tool = 'studio_chart';
const internalPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const filename = 'reports/summary.md';
const file = path.join(workspace, filename);
const first = '# 项目周报\n\n本周完成了 12 项测试。\n\n<em>待复核</em>\n';
const second = '# 项目周报\n\n本周完成了 15 项测试。\n\n已复核，全部通过。\n';
const separate = '# 上周记录\n\n已完成 8 项。\n';
const note = '周一 3 项\n周二 5 项\n';
const chartPrompt = '整理上周图表和报告';
const readPrompt = '核对本周数据与附件';
const writePrompt = '先生成周报，再补上复核结果';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const report = {
	platform: process.platform, arch: process.arch, pass: false,
	fixture: 'Development desktop, isolated profile, synthetic loopback chat model and local test extension. Only the native save picker is replaced for exports.',
	checks: [], screenshots: [], requests: [], pageErrors: 0,
};
let app, page, win, driver, origin, turn, png, failure;
let stage = 'setup';
const thread = () => page.locator('.studio-thread:visible');
const inspector = () => page.locator('.studio-inspector:visible');
const preview = () => page.locator('.studio-artifact-preview:visible');
const row = name => inspector().locator('.studio-artifact-row').filter({ hasText: name });
const key = name => page.keyboard.press(name);
const write = (id, content, target = filename) => ({ id, name: 'write_file', input: { path: target, content } });

async function next({ messages, tools, model, stream }) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	assert.ok(turn, 'Unexpected model request while reviewing the archive');
	const user = messages.findLastIndex(message => message.role === 'user');
	const prompt = JSON.stringify(messages[user].content);
	assert.ok(prompt.includes(turn.prompt));
	const serialized = JSON.stringify(messages);
	assert.ok(!serialized.includes('USER_ONLY_CAPTION'), 'Private chart caption reached the model');
	assert.ok(!serialized.includes(png.toString('base64')) && !serialized.includes(internalPng), 'Non-assistant image reached the model');
	if (turn.prompt === readPrompt) { assert.ok(prompt.includes('ATTACHMENT_ONLY')); }
	const results = messages.slice(user + 1).filter(message => message.role === 'tool');
	const index = turn.posts++;
	assert.deepEqual(results.map(result => result.tool_call_id), turn.calls.slice(0, index).map(call => call.id));
	assert.equal(results.length, index);
	report.requests.push({ stage, results: results.map(result => result.tool_call_id) });
	if (index) {
		const previous = turn.calls[index - 1];
		const text = results.at(-1).content;
		if (previous.name === 'write_file') {
			assert.equal(text, 'File written: ' + previous.input.path);
			// Check the first commit before allowing the model to replace it.
			assert.deepEqual(await fs.readFile(path.join(workspace, previous.input.path)), Buffer.from(previous.input.content));
		} else if (previous.name === 'read_file') {
			assert.match(text, /READ_ONLY_INPUT/);
		} else {
			assert.match(text, /CHART_READY/);
		}
	}
	const call = turn.calls[index];
	if (!call) { return turn.answer ? { content: turn.answer } : undefined; }
	const offered = tools.map(t => t.function.name).filter(name => call.name === tool ? name.startsWith('extension_' + tool + '_') : name === call.name);
	assert.equal(offered.length, 1, 'Tool unavailable: ' + call.name + ' in ' + tools.map(t => t.function.name).join(', '));
	return { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: offered[0], arguments: JSON.stringify(call.input) } }] };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.socket.remoteAddress, '127.0.0.1');
		assert.equal(req.headers.host, new URL(origin).host);
		assert.equal(req.url, '/v1/chat/completions');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		const delta = await next(JSON.parse(Buffer.concat(chunks).toString('utf8')));
		if (!delta) {
			res.writeHead(400, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ error: { message: '模型未能完成最终回复。' } }));
			return;
		}
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		res.writeHead(400).end();
	}
});

async function setup() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(path.join(workspace, 'brief.md'), 'ATTACHMENT_ONLY\n');
	await fs.writeFile(path.join(workspace, 'inputs.txt'), 'READ_ONLY_INPUT\n');
	await fs.mkdir(fixture, { recursive: true });
	await fs.writeFile(path.join(fixture, 'package.json'), JSON.stringify({
		name: 'studio-chart', publisher: 'fixture', version: '1.0.0', engines: { vscode: '^1.100.0' },
		main: './extension.js', enabledApiProposals: ['languageModelToolResultAudience'],
		contributes: { languageModelTools: [{
			name: tool, displayName: tool, toolReferenceName: tool, canBeReferencedInPrompt: true,
			modelDescription: 'Return a chart of the local example data to the user.',
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		}] },
	}));
	await fs.writeFile(path.join(fixture, 'extension.js'), `
		const vscode = require('vscode');
		exports.activate = context => {
			context.subscriptions.push(vscode.lm.registerTool('${tool}', {
				async invoke() {
					const data = await require('node:fs/promises').readFile(context.asAbsolutePath('chart.png'));
					return new vscode.LanguageModelToolResult([
						new vscode.LanguageModelTextPart('CHART_READY'),
						new vscode.LanguageModelTextPart2('USER_ONLY_CAPTION', [vscode.LanguageModelPartAudience.User]),
						new vscode.LanguageModelDataPart2(Buffer.from('${internalPng}', 'base64'), 'image/png', [vscode.LanguageModelPartAudience.Extension]),
						new vscode.LanguageModelDataPart2(data, 'image/png', [vscode.LanguageModelPartAudience.User]),
					]);
				}
			}));
		};
	`);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.toolPermissions': { ['extension:' + tool]: 'confirm' },
		'chat.extensionTools.enabled': true, 'chat.agent.enabled': true, 'chat.mcp.autostart': 'never',
		'ai.index.enabled': false, 'files.autoSave': 'off', 'security.workspace.trust.enabled': false,
		'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.enableExperiments': false,
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
}

async function connect() {
	return page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [
			{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }, { IStudioArtifacts },
			{ IEnvironmentService }, { IWorkspaceContextService }, { IUserDataProfileService }, { IEditorService },
			{ IFileDialogService }, { URI }, { ILanguageModelToolsService },
		] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
			'platform/ai/common/studioArtifacts', 'platform/environment/common/environment', 'platform/workspace/common/workspace',
			'workbench/services/userDataProfile/common/userDataProfile', 'workbench/services/editor/common/editorService',
			'platform/dialogs/common/dialogs', 'base/common/uri', 'workbench/contrib/chat/common/tools/languageModelToolsService',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const chat = accessor.get(IChatWidgetService);
			const agent = accessor.get(IAIAgentService);
			const artifacts = accessor.get(IStudioArtifacts);
			const dialogs = accessor.get(IFileDialogService);
			const editors = accessor.get(IEditorService);
			const tools = accessor.get(ILanguageModelToolsService);
			const workspace = accessor.get(IWorkspaceContextService).getWorkspace();
			const storage = accessor.get(IEnvironmentService).workspaceStorageHome;
			const profile = accessor.get(IUserDataProfileService).currentProfile;
			const widget = () => chat.getAllWidgets().find(w => w.domNode.closest('.studio-thread'));
			const model = () => widget()?.viewModel?.model;
			const latest = () => model()?.getRequests().at(-1);
			const owner = () => ({ sessionId: model()?.sessionResource.toString(), requestId: latest()?.id });
			return {
				root: workspace.folders[0].uri.fsPath,
				directory: URI.joinPath(storage, workspace.id, 'ai-studio-artifacts', profile.id).fsPath,
				ready: name => tools.getTool(name)?.source,
				attach: file => widget().attachmentModel.addFile(URI.file(file)),
				input: () => widget()?.getInput(),
				done: previous => latest()?.id !== previous && !!latest()?.response?.isComplete && !agent.isRunning,
				owner,
				summary: () => latest()?.response?.result?.metadata?.studioRun,
				changes: () => agent.lastResult.changedFiles.flatMap(file => file.changes),
				results: () => agent.steps.filter(step => step.type === 'tool_result')
					.map(({ toolCallId, outcome, artifacts, artifactIssue }) => ({ toolCallId, outcome, artifacts, artifactIssue })),
				list: ({ sessionId, requestId }) => artifacts.list(sessionId, requestId),
				async bytes(item) {
					// Playwright serializes records. Reacquire the live service's own
					// receipt, including after a profile reload.
					const stored = artifacts.list(item.sessionId, item.requestId).find(entry => entry.key === item.key && entry.digest === item.digest);
					if (!stored) { throw new Error('Version no longer in this turn'); }
					return Array.from((await artifacts.read(stored)).buffer);
				},
				active: () => editors.activeEditor?.resource?.fsPath,
				interceptPicker(target) {
					// Keep all export I/O inside the production implementation.
					const descriptor = Object.getOwnPropertyDescriptor(dialogs, 'showSaveDialog');
					const calls = [];
					Object.defineProperty(dialogs, 'showSaveDialog', {
						configurable: true, value: async options => {
							calls.push(options.availableFileSystems);
							return URI.file(target);
						},
					});
					return () => {
						if (descriptor) { Object.defineProperty(dialogs, 'showSaveDialog', descriptor); }
						else { delete dialogs.showSaveDialog; }
						return calls;
					};
				},
			};
		});
	});
}

async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
}

async function start() {
	app = await launchDesktop(workspace, profile, extensions, [
		'--enable-proposed-api=fixture.studio-chart',
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await resize(1250, 800);
	await win.evaluate(w => { w.show(); w.focus(); });
	await page.bringToFront();
	driver = await connect();
	assert.equal(await driver.evaluate(d => d.root), workbenchFsPath(workspace));
}

async function stop() {
	await driver.dispose();
	await app.close();
	app = page = driver = undefined;
}

async function capture(name) {
	await page.mouse.move(0, 0);
	const target = path.join(evidence, name + '.png');
	if (await win.evaluate(w => w.webContents.getZoomFactor()) !== 1) {
		// Playwright's CSS clip covers only the top-left quadrant at native 200% zoom.
		const image = await win.evaluate(async w => (await w.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
		await fs.writeFile(target, Buffer.from(image, 'base64'));
	} else {
		await page.screenshot({ path: target, scale: 'css', animations: 'disabled' });
	}
	report.screenshots.push(name + '.png');
}

const list = owner => driver.evaluate((d, owner) => d.list(owner), owner);
const bytes = async item => Buffer.from(await driver.evaluate((d, item) => d.bytes(item), item));

async function request(prompt, calls, answer) {
	turn = { prompt, calls, answer, posts: 0 };
	await key(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	const { requestId } = await driver.evaluate(d => d.owner());
	if (prompt === readPrompt) {
		await driver.evaluate((d, file) => d.attach(file), path.join(workspace, 'brief.md'));
		await thread().locator('.interactive-input-part .studio-attachment-card:visible').filter({ hasText: 'brief.md' }).waitFor();
	}
	await key(mod + '+a');
	await page.keyboard.insertText(prompt);
	await page.waitForFunction(([d, text]) => d.input() === text, [driver, prompt]);
	await key('Enter');
	if (prompt === chartPrompt) {
		const card = page.locator('.chat-confirmation-widget2:visible').filter({ hasText: '允许本次调用 ' + tool + '？' }).first();
		await card.or(thread().locator('.interactive-response').filter({ hasText: 'HTTP 400' })).first().waitFor();
		if (failure) { throw failure; }
		await card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first().click();
	}
	await page.waitForFunction(([d, previous]) => d.done(previous), [driver, requestId], { timeout: 30000 });
	if (failure) { throw failure; }
	assert.equal(turn.posts, calls.length + 1);
	turn = undefined;
	const owner = await driver.evaluate(d => d.owner());
	const summary = await driver.evaluate(d => d.summary());
	assert.equal(summary.status, answer ? 'success' : 'partial');
	if (!answer) {
		assert.equal(summary.hasAnswer, false);
		assert.ok(summary.errors > 0);
		assert.equal(summary.files, 1);
		report.failedTurn = { status: summary.status, files: summary.files, errors: summary.errors };
	}
	const items = await list(owner);
	const results = await driver.evaluate(d => d.results());
	const changes = await driver.evaluate(d => d.changes());
	assert.deepEqual(results.map(r => r.toolCallId), calls.map(c => c.id));
	assert.equal(items.length, calls.filter(c => c.name !== 'read_file').length);
	for (const [index, call] of calls.entries()) {
		const result = results[index];
		assert.equal(result.outcome, 'success');
		assert.equal(result.artifactIssue, undefined);
		if (call.name === 'read_file') {
			assert.ok(!result.artifacts?.length);
			continue;
		}
		const item = items.find(entry => entry.toolCallId === call.id);
		const { id, key, version, digest } = item;
		assert.equal(item.sessionId, owner.sessionId);
		assert.equal(item.requestId, owner.requestId);
		assert.deepEqual(result.artifacts, [{ id, key, version, digest }]);
		const expected = call.name === tool ? png : Buffer.from(call.input.content);
		assert.equal(item.bytes, expected.length);
		assert.equal(digest, createHash('sha256').update(expected).digest('hex'));
		assert.deepEqual(await bytes(item), expected);
		if (call.name === tool) {
			assert.equal(item.source, 'image');
			assert.equal(item.mime, 'image/png');
			assert.equal(item.kind, 'image');
		} else {
			assert.equal(item.source, 'write');
			assert.equal(item.relativePath, call.input.path);
			assert.equal(item.name, path.basename(call.input.path));
			assert.equal(item.kind, call.input.path.endsWith('.md') ? 'markdown' : 'text');
			assert.ok(item.hunkId && changes.some(c => c.id === item.hunkId && c.toolCallId === call.id));
		}
	}
	return { owner, items };
}

async function inspect() {
	if (!await inspector().isVisible()) { await page.locator('.studio-review:visible').press('Enter'); }
	await inspector().locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).press('Enter');
	await inspector().getByRole('button', { name: '执行过程', exact: true }).press('Enter');
}

async function open(item) {
	const button = row(item.name);
	await button.waitFor();
	assert.equal(await button.getAttribute('aria-haspopup'), 'dialog');
	await button.press('Enter');
	await preview().locator('.studio-artifact-version:focus').waitFor();
	assert.equal(await preview().locator('.studio-artifact-version').inputValue(), String(item.version));
	assert.equal(await preview().getAttribute('aria-label'), '任务产物预览 · ' + item.name);
}

async function dismiss(item) {
	await key('Escape');
	await preview().waitFor({ state: 'hidden' });
	await row(item.name).waitFor();
	assert.ok(await row(item.name).evaluate(button => button.matches(':focus')));
}

async function verifyBounds(name) {
	const status = preview().locator('.studio-artifact-source');
	await status.filter({ hasText: '原文件与此版本一致' }).waitFor();
	assert.ok(await status.evaluate(node => node.scrollHeight <= node.clientHeight + 1), 'Clipped source status in ' + name);
	assert.ok(await preview().evaluate(dialog => {
		const bounds = dialog.getBoundingClientRect();
		return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight
			&& dialog.scrollWidth <= dialog.clientWidth + 1 && dialog.scrollHeight <= dialog.clientHeight + 1 && [...dialog.querySelectorAll('button, select')].every(button => {
				const rect = button.getBoundingClientRect();
				return !rect.width || (rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom);
			});
	}));
	await capture(name);
}

async function checkComparison(v2, theme) {
	await open(v2);
	await key('Tab');
	await preview().locator('.studio-artifact-compare:focus').waitFor();
	await key('Space');
	await preview().locator('.studio-artifact-summary').filter({ hasText: /\d+ 处差异/ }).waitFor();
	assert.equal(await preview().locator('.studio-artifact-compare').getAttribute('aria-pressed'), 'true');
	assert.equal(await preview().locator('.studio-artifact-base').inputValue(), '1');
	assert.deepEqual(await preview().locator('pre.studio-artifact-text').allTextContents(), [first, second]);
	await preview().locator('mark.studio-artifact-original').filter({ hasText: '12 项' }).waitFor();
	await preview().locator('mark.studio-artifact-modified').filter({ hasText: '15 项' }).waitFor();
	await verifyBounds('compare-' + theme);
	await resize(600, 440);
	await preview().locator('.studio-artifact-compare:focus').waitFor();
	await verifyBounds('compare-' + theme + '-600');
	await resize(1250, 800);
	if (theme === 'dark') {
		try {
			await win.evaluate(w => w.webContents.setZoomFactor(2));
			await page.waitForFunction(() => Math.abs(innerWidth - 625) <= 1 && Math.abs(innerHeight - 400) <= 1);
			await verifyBounds('compare-dark-zoom');
		} finally {
			await win.evaluate(w => w.webContents.setZoomFactor(1));
			await page.waitForFunction(() => Math.abs(innerWidth - 1250) <= 1);
		}
	}
	await dismiss(v2);
}

async function checkText(expected, source) {
	const text = preview().locator('pre.studio-artifact-text');
	await text.waitFor();
	assert.equal(await text.textContent(), expected);
	assert.ok(await text.evaluate(pre => !pre.isContentEditable && !pre.childElementCount));
	await preview().locator('.studio-artifact-source').filter({ hasText: source }).waitFor();
	await preview().locator('.studio-artifact-export:enabled').waitFor();
}

async function exportCopy(item, expected) {
	const folder = await fs.mkdtemp(path.join(tmp, 'export-'));
	const target = path.join(folder, item.name);
	const restore = await driver.evaluateHandle((d, file) => d.interceptPicker(file), target);
	try {
		await preview().locator('.studio-artifact-export:enabled').press('Enter');
		await preview().locator('.studio-artifact-notice').filter({ hasText: '已导出 v' + item.version }).waitFor();
		assert.deepEqual(await fs.readFile(target), Buffer.from(expected));
		assert.deepEqual(await fs.readdir(folder), [item.name]);
	} finally {
		const calls = await restore.evaluate(finish => finish());
		await restore.dispose();
		assert.deepEqual(calls, [['file']]);
	}
}

async function chartSession() {
	stage = 'chart';
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 30000 });
	const registered = await page.waitForFunction(([d, id]) => d.ready(id), [driver, tool], { timeout: 30000 });
	const source = await registered.jsonValue();
	await registered.dispose();
	assert.equal(source.type, 'extension');
	assert.equal(source.extensionId.value, 'fixture.studio-chart');
	const data = await page.evaluate(() => {
		const canvas = document.createElement('canvas');
		canvas.width = 400;
		canvas.height = 200;
		const ctx = canvas.getContext('2d');
		ctx.fillStyle = '#f5f7fa';
		ctx.fillRect(0, 0, 400, 200);
		ctx.font = 'bold 15px sans-serif';
		ctx.textAlign = 'center';
		for (const [index, value] of [2, 4, 3, 6, 8].entries()) {
			const x = 40 + index * 70;
			ctx.fillStyle = index === 4 ? '#1762cb' : '#90b9f2';
			ctx.fillRect(x, 176 - value * 17, 40, value * 17);
			ctx.fillStyle = '#193e78';
			ctx.fillText(String(value), x + 20, 165 - value * 17);
		}
		return canvas.toDataURL('image/png').split(',')[1];
	});
	png = Buffer.from(data, 'base64');
	await fs.writeFile(path.join(fixture, 'chart.png'), png);
	const peer = await request(chartPrompt, [
		{ name: tool, id: 'chart', input: {} }, write('report', separate), write('note', note, 'reports/totals.txt'),
	], '已整理上周图表和报告。');
	await inspect();
	const image = peer.items.find(item => item.kind === 'image');
	await open(image);
	const rendered = preview().locator('img.studio-artifact-image');
	await rendered.waitFor();
	assert.deepEqual(await rendered.evaluate(el => [el.naturalWidth, el.naturalHeight, el.src.startsWith('blob:')]), [400, 200, true]);
	assert.equal(await preview().locator('.studio-artifact-open').isVisible(), false);
	await capture('chart-light');
	await exportCopy(image, png);
	await dismiss(image);
	const text = peer.items.find(item => item.kind === 'text');
	await open(text);
	await checkText(note, '原文件与此版本一致');
	await dismiss(text);
	await inspector().locator('.studio-inspector-close').press('Enter');
	report.checks.push('An approved extension returned a PNG explicitly to the user. The archive retained one image and omitted the extension-only copy. The decoded preview, export bytes and plain-text output matched.');
	return peer;
}

async function reports(peer) {
	stage = 'read';
	await page.locator('.studio-new-button:visible').click();
	await thread().locator('.studio-welcome:visible').waitFor();
	const input = await request(readPrompt, [{ name: 'read_file', id: 'input', input: { path: 'inputs.txt' } }], '已核对附件和数据。');
	assert.notEqual(input.owner.sessionId, peer.owner.sessionId);
	assert.deepEqual(await list({ sessionId: input.owner.sessionId }), []);
	report.checks.push('An attached Markdown file and a successful read_file produced no deliveries in the new conversation.');

	stage = 'failed-final-response';
	const result = await request(writePrompt, [write('report', first), write('revised', second)]);
	assert.equal(result.owner.sessionId, input.owner.sessionId);
	assert.notEqual(result.owner.requestId, input.owner.requestId);
	assert.deepEqual(await list(input.owner), []);
	const [v1, v2] = result.items;
	assert.deepEqual(result.items.map(item => item.version), [1, 2]);
	assert.equal(v1.id, v2.id);
	assert.notEqual(v1.key, v2.key);
	assert.notEqual(v1.id, peer.items.find(item => item.kind === 'markdown').id);
	await inspect();
	await inspector().locator('.studio-run-result[data-status=partial]').filter({ hasText: '部分完成' }).waitFor();
	await row(v2.name).filter({ hasText: '2 个版本' }).waitFor();
	assert.equal(await inspector().locator('.studio-artifact-row').count(), 1);
	await capture('partial-deliveries');
	report.checks.push('Two confirmed write_file results in one turn point to distinct SHA-256 snapshots and real changes. The final HTTP 400 left a partial run with no answer and two successful deliveries.');

	stage = 'versions';
	await open(v2);
	await checkText(second, '原文件与此版本一致');
	await exportCopy(v2, second);
	await preview().locator('.studio-artifact-version').selectOption('1');
	await checkText(first, '原文件已更改');
	await exportCopy(v1, first);
	await capture('v1-light');
	await dismiss(v2);
	assert.deepEqual(await fs.readFile(file), Buffer.from(second));
	report.checks.push('Both versions exported under the same name to separate directories. The earlier Markdown displayed as inert source with a changed-file warning. The current file still contained v2.');

	stage = 'compare';
	await checkComparison(v2, 'light');
	await page.locator('.studio-theme-button[data-target-theme=dark]:not([aria-busy=true])').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await checkComparison(v2, 'dark');
	report.checks.push('Enter, Tab and Space opened comparison and highlighted both sides in order. Light and dark 1250×800, 600×440 and 200% desktop zoom kept the controls within reach. Escape restored focus.');
	return result;
}

async function restoreAndClear(result, peer) {
	const [v1, v2] = result.items;
	const moved = path.join(tmp, 'moved.md');
	stage = 'moved';
	await fs.rename(file, moved);
	await open(v2);
	await checkText(second, '原文件不可用');
	assert.ok(await preview().locator('.studio-artifact-open').isDisabled());
	await dismiss(v2);
	await stop();

	stage = 'restart';
	await start();
	await page.locator('.studio-session-row').filter({ hasText: readPrompt }).first().click();
	await page.waitForFunction(([d, id]) => d.owner().requestId === id, [driver, v1.requestId]);
	await inspect();
	await inspector().locator('.studio-run-result[data-status=partial]').waitFor();
	await row(v2.name).filter({ hasText: '2 个版本' }).waitFor();
	assert.deepEqual(await list(result.owner), result.items);
	// Follow the original receipt from the first write, not the latest row.
	const event = inspector().locator('details.studio-inspector-event').filter({ has: page.locator('.studio-artifact-link').filter({ hasText: 'summary.md · v1' }) });
	await event.waitFor();
	if (!await event.evaluate(el => el.open)) { await event.locator('summary').press('Enter'); }
	await event.locator('.studio-artifact-link').press('Enter');
	await checkText(first, '原文件不可用');
	assert.equal(await preview().locator('.studio-artifact-version').inputValue(), '1');
	assert.ok(await preview().locator('.studio-artifact-open').isDisabled());
	await capture('restart-moved');
	await exportCopy(v1, first);
	await key('Escape');
	await event.locator('.studio-artifact-link:focus').waitFor();
	await assert.rejects(fs.stat(file), { code: 'ENOENT' });
	assert.deepEqual(await bytes(v2), Buffer.from(second));
	report.checks.push('After a source move and desktop restart the original tool receipt still opened and exported v1. Current-file opening was disabled, v2 remained intact and the task stayed partial.');

	stage = 'damaged';
	await fs.rename(moved, file);
	const directory = await driver.evaluate(d => d.directory);
	assert.ok((await fs.realpath(directory)).startsWith(profile + path.sep));
	assert.match(v2.key, /^[0-9a-f-]{36}$/i);
	const archive = path.join(directory, v2.key + '.bin');
	assert.equal(workbenchFsPath(await fs.realpath(archive)), archive);
	assert.deepEqual(await fs.readFile(archive), Buffer.from(second));
	// Same size and valid UTF-8, so only a digest check can detect this.
	await fs.writeFile(archive, second.replace('15', '99'));
	await assert.rejects(bytes(v2), /内容校验失败/);
	await open(v2);
	await preview().locator('.studio-artifact-error[role=alert]').waitFor();
	assert.equal(await preview().locator('pre').count(), 0);
	assert.ok(await preview().locator('.studio-artifact-export').isDisabled());
	await preview().locator('.studio-artifact-open:enabled').waitFor();
	await capture('damaged');
	await preview().locator('.studio-artifact-remove').press('Enter');
	await preview().locator('.studio-artifact-cancel:focus').waitFor();
	await key('Escape');
	await preview().locator('.studio-artifact-remove:focus').waitFor();
	assert.deepEqual(await list(result.owner), result.items);
	await preview().locator('.studio-artifact-confirmation').waitFor({ state: 'hidden' });
	report.checks.push('A same-length alteration failed verification. The dialog showed an alert, disabled export, kept the real file accessible and allowed keyboard cancellation of removal.');

	stage = 'clear';
	await preview().locator('.studio-artifact-remove').press('Enter');
	await preview().locator('.studio-artifact-confirm').press('Enter');
	await preview().waitFor({ state: 'hidden' });
	assert.deepEqual(await list(result.owner), [v1]);
	await assert.rejects(fs.stat(archive), { code: 'ENOENT' });
	assert.deepEqual(await fs.readFile(file), Buffer.from(second));
	await open(v1);
	await checkText(first, '原文件已更改');
	assert.equal(await preview().locator('.studio-artifact-version option').count(), 1);
	assert.equal(await preview().locator('.studio-artifact-compare').isVisible(), false);
	assert.deepEqual(await list(peer.owner), peer.items);
	assert.deepEqual(await bytes(peer.items.find(item => item.kind === 'markdown')), Buffer.from(separate));
	assert.deepEqual(await bytes(peer.items.find(item => item.kind === 'image')), png);
	await preview().locator('.studio-artifact-open').press('Enter');
	await page.waitForFunction(([d, expected]) => d.active() === expected, [driver, workbenchFsPath(file)]);
	assert.deepEqual(await fs.readFile(file), Buffer.from(second));
	report.checks.push('Clearing the damaged copy removed only its blob. The current file opened at its live path, v1 remained readable and another session retained its same-named report and chart.');
}

try {
	await setup();
	await start();
	const peer = await chartSession();
	const result = await reports(peer);
	const requests = report.requests.length;
	await restoreAndClear(result, peer);
	await stop();
	if (failure) { throw failure; }
	assert.equal(report.requests.length, requests);
	assert.equal(report.pageErrors, 0);
	report.pass = true;
} catch (error) {
	report.failure = stage;
	if (page && !page.isClosed()) { await capture('failure').catch(() => {}); }
	console.error(stage, failure ?? error);
	process.exitCode = 1;
} finally {
	await driver?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
	await fs.rm(tmp, { recursive: true, force: true });
}
