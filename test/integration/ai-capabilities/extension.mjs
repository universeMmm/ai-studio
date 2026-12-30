/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-extension-')));
const workspace = path.join(temp, 'workspace');
const profile = path.join(temp, 'profile');
const extensions = path.join(temp, 'extensions');
const log = path.join(temp, 'extension.jsonl');
const evidence = path.resolve('.build/ai-capabilities/extension-report.json');
const extensionId = 'fixture.studio-extension-check';
const echo = 'studio_fixture_echo', denied = 'studio_fixture_blocked', unlisted = 'studio_fixture_unlisted';
const ids = [echo, denied, unlisted];
const schema = {
	type: 'object', properties: { value: { type: 'string' }, number: { type: 'integer' }, confirmAgain: { type: 'boolean' } },
	required: ['value', 'number', 'confirmAgain'], additionalProperties: false,
};
const expected = [];
const report = { platform: process.platform, arch: process.arch, checks: [], requests: 0, observed: [], pass: false };
const errors = [];
let app, page, alias, turn, stage = 'setup';

// A real extension host writes the only call log. Neither an activation event
// nor a tool merely appearing in the catalog counts as a dispatch.
async function installExtension() {
	const folder = path.join(extensions, extensionId + '-1.0.0');
	await fs.mkdir(folder, { recursive: true });
	await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({
		name: 'studio-extension-check', publisher: 'fixture', displayName: 'Studio Extension Fixture', version: '1.0.0',
		engines: { vscode: '^1.100.0' }, main: './extension.js',
		contributes: { languageModelTools: ids.map(name => ({
			name, displayName: name, toolReferenceName: name, canBeReferencedInPrompt: true,
			modelDescription: 'Local test fixture for ' + name, inputSchema: schema,
		})) },
	}));
	await fs.writeFile(path.join(folder, 'extension.js'), `
const vscode = require('vscode');
const fs = require('node:fs');
const log = event => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n');
const fields = ['chatSessionResource', 'workingDirectory', 'chatRequestId', 'chatInteractionId', 'model', 'modelId', 'toolInvocationToken'];
exports.activate = context => {
	log({ stage: 'ready', extension: context.extension.id });
	for (const { name } of context.extension.packageJSON.contributes.languageModelTools) {
		const record = (stage, options) => log({ stage, name, input: options.input, exposed: fields.filter(field => options[field] !== undefined) });
		context.subscriptions.push(vscode.lm.registerTool(name, {
			prepareInvocation(options) {
				record('prepare', options);
				if (options.input.confirmAgain) {
					return { confirmationMessages: { title: 'Fixture second decision', message: 'Confirm ' + options.input.value } };
				}
				return { invocationMessage: 'Checking the local fixture' };
			},
			invoke(options) {
				record('invoke', options);
				return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart('FIXTURE_RESULT_' + options.input.value)]);
			}
		}));
	}
};
`);
}

async function events() {
	const body = await fs.readFile(log, 'utf8').catch(error => {
		if (error.code === 'ENOENT') { return ''; }
		throw error;
	});
	return body.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function expectCall(stage) {
	expected.push({ stage, name: echo, input: turn.input, exposed: [] });
}

async function verifyLog(phase) {
	const actual = await events();
	report.observed.push({
		phase, ready: actual.filter(row => row.stage === 'ready').length,
		prepare: actual.filter(row => row.stage === 'prepare').length, invoke: actual.filter(row => row.stage === 'invoke').length,
	});
	assert.deepEqual(actual, expected);
}

const server = http.createServer(async (req, res) => {
	// This loopback server never proxies traffic or contacts another endpoint.
	if (req.url !== '/v1/chat/completions') { res.writeHead(403).end(); return; }
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
	try {
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key'], 'The local fixture must not receive credentials');
		const chunks = [];
		for await (const data of req) { chunks.push(data); }
		const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString());
		report.requests++;
		assert.ok(turn && ++turn.requests <= 2, 'Unexpected model request');
		assert.ok(messages.some(message => message.role === 'user' && message.content === turn.prompt));
		assert.ok(!JSON.stringify(tools).includes(denied) && !JSON.stringify(tools).includes(unlisted));
		const offered = tools.filter(tool => tool.function.name.startsWith('extension_' + echo + '_'));
		let delta;
		if (turn.requests === 1) {
			assert.deepEqual(offered.map(tool => tool.function.name), [alias]);
			assert.deepEqual(offered[0].function.parameters, schema);
			assert.deepEqual(await events(), expected);
			delta = { tool_calls: [{ index: 0, id: turn.id, type: 'function',
				function: { name: alias, arguments: JSON.stringify(turn.input) } }] };
		} else {
			const results = messages.filter(message => message.role === 'tool');
			assert.deepEqual(results.map(message => message.tool_call_id), [turn.id]);
			assert.deepEqual(await events(), expected);
			if (turn.action === 'allow' || turn.action === 'extra-allow') {
				assert.equal(results[0].content, 'FIXTURE_RESULT_' + turn.input.value);
			} else {
				assert.match(results[0].content, /^\[denied\]/);
				if (turn.action === 'pause') { assert.equal(offered.length, 0); }
			}
			delta = { content: turn.answer };
		}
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

async function start() {
	const origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.mkdir(workspace);
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': 'gpt-5.2', 'ai.modelName': 'Fixture', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.toolPermissions': { ['extension:' + denied]: 'deny' },
		'chat.extensionTools.enabled': true, 'chat.agent.enabled': true, 'chat.mcp.autostart': 'never',
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false, 'workbench.enableExperiments': false,
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint } } },
	]));
	app = await launchDesktop(workspace, profile, extensions, [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
		'--proxy-server=' + origin, '--proxy-bypass-list=localhost;127.0.0.1',
	]);
	page = await app.firstWindow();
	page.on('pageerror', error => errors.push(error));
	page.setDefaultTimeout(20000);
	await page.locator('.studio-welcome:visible').waitFor({ timeout: 45000 });
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.isVisible()).setSize(1250, 800));
	// Static contributions must be visible before the extension is activated.
	// Reading the catalog must not itself trigger onLanguageModelTool.
	const registration = await page.waitForFunction(async ids => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { ILanguageModelToolsService }, { hash }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/common/tools/languageModelToolsService', 'base/common/hash']
				.map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const tools = [...accessor.get(ILanguageModelToolsService).getTools(undefined)];
			const catalog = ids.map(id => {
				const tool = tools.find(item => item.id === id);
				return { extension: tool?.source.type === 'extension' ? tool.source.extensionId.value : undefined,
					reference: tool?.toolReferenceName, suffix: (hash(id) >>> 0).toString(16) };
			});
			return catalog.every(item => item.extension) && catalog;
		});
	}, ids, { polling: 100, timeout: 45000 });
	const catalog = await registration.jsonValue();
	await registration.dispose();
	assert.deepEqual(catalog.map(item => [item.extension, item.reference]), ids.map(id => [extensionId, id]));
	await verifyLog('catalog');
	alias = 'extension_' + echo + '_' + catalog[0].suffix;
	report.checks.push('The native catalog exposes three static contributions without activating the extension');
}

async function configure() {
	stage = 'permissions';
	const open = page.locator('.studio-rail-button[aria-label="技能与连接"]:visible');
	const picker = page.locator('.quick-input-widget:visible');
	const option = label => picker.locator('.monaco-list-row:visible').filter({ hasText: label }).first();
	const select = async () => {
		await open.click();
		await option('扩展工具').click();
		await option(echo).waitFor();
		assert.match(await option(denied).innerText(), /已禁止/);
		assert.match(await option(unlisted).innerText(), /未启用/);
	};
	await select();
	assert.match(await option(echo).innerText(), /未启用/);
	await option(echo).click();
	await option('每次询问').click();
	await picker.waitFor({ state: 'hidden' });
	await page.waitForFunction(async id => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor =>
			accessor.get(IConfigurationService).inspect('ai.toolPermissions').userLocalValue?.['extension:' + id] === 'confirm');
	}, echo);
	await select();
	assert.match(await option(echo).innerText(), /每次询问/);
	await page.keyboard.press('Escape');
	await picker.waitFor({ state: 'hidden' });
	await verifyLog('permissions');
	report.checks.push('The sidebar changes only the chosen local permission, without activating the extension');
}

async function exercise(action, prompt, answer) {
	stage = action;
	if (turn) {
		await page.locator('.studio-new-button:visible').click();
		await page.locator('.studio-welcome:visible').waitFor();
	}
	turn = { action, prompt, answer, requests: 0, id: 'tool-' + action,
		input: { value: '本地-' + randomUUID(), number: 42, confirmAgain: action.startsWith('extra-') } };
	const input = page.locator('.studio-thread .interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(prompt);
	await page.keyboard.press('Enter');
	const card = page.locator('.chat-confirmation-widget2:visible').filter({ hasText: '允许本次调用 ' + echo + '？' }).first();
	const skip = card.locator('.monaco-button.secondary:visible').filter({ hasText: /^(Skip|跳过)$/ }).first();
	const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
	await skip.waitFor();
	await allow.waitFor();
	if (action === 'skip') {
		const approval = page.locator('.chat-tool-confirmation-carousel:visible').filter({ has: card });
		assert.equal(await approval.locator('.chat-tool-carousel-collapsed-title').innerText(), '允许本次调用 ' + echo + '？');
		await approval.screenshot({ path: path.join(path.dirname(evidence), 'extension-approval.png'), animations: 'disabled' });
	}
	assert.equal(turn.requests, 1);
	await verifyLog(action + '-pending');
	if (action === 'pause') {
		const controls = page.locator('.studio-execution-controls:visible');
		await controls.locator('.studio-execution-pause').click();
		await controls.getByText('已暂停', { exact: true }).waitFor();
		await skip.waitFor({ state: 'hidden' });
		await verifyLog('paused');
		assert.equal(turn.requests, 1);
		await controls.locator('.studio-execution-readonly').check();
		await controls.locator('.studio-execution-resume').click();
	} else if (action === 'skip') {
		await skip.click();
	} else {
		if (!expected.length) { expected.push({ stage: 'ready', extension: extensionId }); }
		expectCall('prepare');
		if (!turn.input.confirmAgain) { expectCall('invoke'); }
		await allow.click();
		if (turn.input.confirmAgain) {
			const dialog = page.locator('.monaco-dialog-box:visible').filter({ hasText: '扩展请求再次确认 ' + echo });
			await dialog.getByText('仅允许一次', { exact: true }).waitFor();
			const detail = await dialog.innerText();
			assert.ok(detail.includes('Fixture second decision') && detail.includes(turn.input.value));
			assert.equal(turn.requests, 1);
			await verifyLog(action + '-prepared');
			if (action === 'extra-allow') { expectCall('invoke'); }
			await dialog.getByText(action === 'extra-allow' ? '仅允许一次' : '跳过', { exact: true }).click();
			await dialog.waitFor({ state: 'hidden' });
		}
	}
	await skip.waitFor({ state: 'hidden' });
	await page.locator('.studio-thread:visible').getByText(answer, { exact: false }).last().waitFor({ timeout: 25000 });
	assert.equal(turn.requests, 2);
	await verifyLog(action + '-complete');
}

try {
	await installExtension();
	await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
	stage = 'activation';
	await start();
	await configure();
	await exercise('skip', '跳过这次扩展调用。', '本次已跳过。');
	report.checks.push('Only the configured tool is offered and skipping sends no arguments to the extension');
	await exercise('pause', '暂停待确认的扩展调用。', '暂停前的确认已失效。');
	report.checks.push('Pausing dismisses the pending approval and read-only resume neither prepares nor invokes the tool');
	await exercise('extra-skip', '同意准备扩展调用，然后跳过扩展的确认。', '已按扩展确认框中的选择跳过。');
	report.checks.push('The first host approval activates and prepares the extension, skipping its own confirmation prevents invocation');
	await exercise('allow', '仅允许一次扩展调用。', '已收到本地扩展结果。');
	report.checks.push('One host approval suffices when the extension does not request another decision');
	await exercise('extra-allow', '依次允许宿主和扩展的确认。', '已收到再次确认后的扩展结果。');
	await app.close();
	app = undefined;
	await verifyLog('shutdown');
	assert.equal(report.requests, 10);
	assert.deepEqual(errors, []);
	assert.deepEqual((await fs.readdir(workspace)).filter(name => name !== '.ai-studio'), []);
	report.checks.push('Approving the second dialog invokes exactly once with the approved input and no chat, workspace, model or token context');
	report.pass = true;
} catch (error) {
	console.error(stage, errors[0] ?? error);
	report.failure = stage;
	process.exitCode = 1;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(temp, { recursive: true, force: true });
	await fs.mkdir(path.dirname(evidence), { recursive: true });
	await fs.writeFile(evidence, JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
}
