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
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-project-options-')));
const folders = ['甲', '乙'].map(name => ({ name, path: path.join(tmp, '项目 ' + name) }));
const workspace = path.join(tmp, '项目偏好.code-workspace');
const output = path.resolve('.build/ai-project-configuration');
const file = 'src/parser.ts';
const [left, right] = folders.map(folder => path.join(folder.path, file));
const original = 'export const value = 10;\n', updated = 'export const value = 20;\n';
const [a, b] = folders.map(folder => path.join(folder.path, '.ai-studio', 'config.json'));
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const report = {
	platform: process.platform, arch: process.arch, passed: false,
	fixture: 'Two temporary local projects, real workbench trust service and two model IDs at a loopback provider.',
	requests: [], checks: [], screenshots: [], errors: 0,
};
let app, page, driver, win, failure, expected;
const thread = () => page.locator('.studio-thread:visible');
const key = name => page.keyboard.press(name);
const reply = () => '项目核对完成 ' + expected.name;
function checkRequest({ model, messages, tools = [] }) {
	assert.ok(expected, 'No request expected');
	const { template, root, edit } = expected;
	const prompt = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
	const users = messages.filter(m => m.role === 'user');
	const history = JSON.stringify(users.slice(0, -1));
	assert.doesNotMatch(history, /读取 甲\/src\/parser\.ts|修改 src\/parser\.ts/, 'unsent turns must not enter later model history');
	if (expected.name === 'Revised') { assert.match(history, /编辑 src\/parser\.ts/, 'successful turns remain in history'); }
	if (expected.name === 'Restricted') { assert.equal(users.at(-1).content, '读取 甲/src/parser.ts'); }
	const turn = messages.slice(messages.findLastIndex(m => m.role === 'user'));
	const results = turn.filter(m => m.role === 'tool');
	const names = tools.map(tool => tool.function.name);
	report.requests.push({ run: expected.name, model, result: results.length, write: names.includes('write_file') });
	assert.equal(model, expected.model);
	assert.ok(!names.includes('web_fetch'), 'user denial applies in every project');
	assert.ok(!prompt.includes('FIXTURE_WRONG_BRANCH'));
	if (root) {
		const markers = [template, 'FIXTURE_ROOT_' + root, 'FIXTURE_NESTED_' + root].filter(Boolean);
		let last = -1;
		for (const marker of markers) {
			assert.ok(prompt.indexOf(marker) > last, 'missing or out of order ' + marker);
			last = prompt.indexOf(marker);
		}
		assert.ok(!prompt.includes('FIXTURE_ROOT_' + (root === 'A' ? 'B' : 'A')));
		assert.ok(!prompt.includes('FIXTURE_NESTED_' + (root === 'A' ? 'B' : 'A')));
		if (template !== 'FIXTURE_TEMPLATE_A') { assert.ok(!prompt.includes('FIXTURE_TEMPLATE_A')); }
		if (root === 'A') {
			assert.ok(prompt.includes('FIXTURE_LEGACY_A') && prompt.includes('FIXTURE_CLAUDE_A') && prompt.includes('FIXTURE_RULE_A'));
		}
	} else {
		assert.doesNotMatch(prompt, /FIXTURE_(ROOT|TEMPLATE|NESTED|LEGACY|CLAUDE|RULE)/);
	}
	assert.equal(names.includes('write_file'), !expected.disabled);
	if (expected.disabled) {
		assert.ok(!names.includes('run_command'));
	}
	if (edit && !results.length) {
		const args = { path: file, content: updated };
		return { tool_calls: [{ index: 0, id: 'edit', type: 'function', function: { name: 'write_file', arguments: JSON.stringify(args) } }] };
	}
	if (edit) {
		assert.equal(results.length, 1);
		if (expected.disabled) { assert.match(results[0].content, /^\[denied\].*项目配置已禁用/s); }
		else { assert.match(results[0].content, /^File (written|edited): (乙\/)?src\/parser.ts$/); }
	}
	return { content: reply() };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.url, '/v1/chat/completions');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		const body = [];
		for await (const part of req) { body.push(part); }
		const delta = checkRequest(JSON.parse(Buffer.concat(body).toString('utf8')));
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

const first = { version: 1, preferredModelId: 'local-review', promptTemplate: 'FIXTURE_TEMPLATE_A', disabledTools: ['run_command', 'write_file'] };
async function setup() {
	await fs.mkdir(output, { recursive: true });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	await fs.writeFile(workspace, JSON.stringify({ folders }));
	for (const [index, folder] of folders.entries()) {
		const marker = index ? 'B' : 'A';
		await fs.mkdir(path.join(folder.path, 'src'), { recursive: true });
		await fs.mkdir(path.join(folder.path, 'other'));
		await fs.mkdir(path.join(folder.path, '.ai-studio', 'rules'), { recursive: true });
		await fs.writeFile(path.join(folder.path, file), original);
		await fs.writeFile(path.join(folder.path, 'AGENTS.md'), 'FIXTURE_ROOT_' + marker);
		await fs.writeFile(path.join(folder.path, 'src', 'AGENTS.md'), 'FIXTURE_NESTED_' + marker);
		await fs.writeFile(path.join(folder.path, 'other', 'AGENTS.md'), 'FIXTURE_WRONG_BRANCH');
	}
	await fs.writeFile(path.join(folders[0].path, 'AISTUDIO.md'), 'FIXTURE_LEGACY_A');
	await fs.writeFile(path.join(folders[0].path, 'CLAUDE.md'), 'FIXTURE_CLAUDE_A');
	await fs.writeFile(path.join(folders[0].path, '.ai-studio', 'rules', 'style.md'), 'FIXTURE_RULE_A');
	await fs.writeFile(a, JSON.stringify(first));
	await fs.writeFile(b, JSON.stringify({ version: 1, promptTemplate: 'FIXTURE_TEMPLATE_B', disabledTools: ['delete_file'] }));
}

async function start(trusted) {
	const profile = path.join(tmp, trusted ? 'user' : 'restricted');
	const origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { endpoint, provider: 'openai' };
	const model = { modelId: 'local-main', apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Main', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'ai.toolPermissions': { web_fetch: 'deny' },
		'security.workspace.trust.enabled': !trusted, 'security.workspace.trust.startupPrompt': 'never',
		'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'window.autoDetectColorScheme': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': trusted ? 'Default Light Modern' : 'Default Dark Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Main', settings: { Main: model } },
		{ vendor: 'ai-studio', name: 'Review', settings: { Review: { ...model, modelId: 'local-review', contextWindowTokens: 32000 } } },
	]));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => { report.errors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 800); w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-welcome h1:visible').waitFor({ timeout: 30000 });
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Main' }).waitFor({ timeout: 20000 });
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IWorkspaceTrustManagementService }, { IEditorService }, { IAIModelService },
			{ ICommandService }, { Registry }, { Extensions }, { IConfigurationService }, { IWorkbenchLayoutService }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/workspace/common/workspaceTrust',
			'workbench/services/editor/common/editorService', 'platform/ai/browser/aiModelService',
			'platform/commands/common/commands', 'platform/registry/common/platform', 'platform/jsonschemas/common/jsonContributionRegistry',
			'platform/configuration/common/configuration', 'workbench/services/layout/browser/layoutService',
		].map(p => import(base + p + '.js')));
		const schemas = Registry.as(Extensions.JSONContribution);
		const schemaId = 'vscode://schemas/ai-studio/project-configuration';
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const trust = a.get(IWorkspaceTrustManagementService), models = a.get(IAIModelService);
			const commands = a.get(ICommandService), configuration = a.get(IConfigurationService);
			const widgets = a.get(IChatWidgetService), editors = a.get(IEditorService);
			const layout = a.get(IWorkbenchLayoutService);
			const latest = () => widgets.lastFocusedWidget?.viewModel?.model.getRequests().at(-1);
			return {
				trust: () => trust.isWorkspaceTrusted(), model: () => models.currentModelId,
				request: () => latest()?.id,
				complete: previous => latest()?.id !== previous && !!latest()?.response?.isComplete,
				record: () => latest()?.response?.result?.metadata?.studioInput,
				file: () => editors.activeEditor?.resource?.fsPath,
				scheme: () => editors.activeEditor?.resource?.scheme,
				text: () => editors.activeTextEditorControl?.getValue(),
				settings: () => commands.executeCommand('aiStudio.settings.open', 'projectConfiguration'),
				schema: () => [schemas.getSchemaAssociations()[schemaId], Object.keys(schemas.getSchemaContributions().schemas[schemaId].properties).sort()],
				theme: name => configuration.updateValue('workbench.colorTheme', name),
				resizePane: (part, width) => layout.setSize(part, { ...layout.getSize(part), width }),
			};
		});
	});
	assert.equal(await driver.evaluate(d => d.trust()), trusted);
	assert.deepEqual(await driver.evaluate(d => d.schema()), [['**/.ai-studio/config.json'], ['disabledTools', 'preferredModelId', 'promptTemplate', 'slashCommands', 'version']]);
}

async function shot(name) {
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}
async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
}
async function settings(trusted) {
	await driver.evaluate(d => d.settings());
	const section = page.locator('[data-section="projectConfiguration"]:visible');
	const button = section.getByRole('button', { name: '编辑配置' });
	await button.waitFor();
	assert.equal(await button.isEnabled(), trusted);
	if (!trusted) { assert.match(await section.innerText(), /信任工作区/); }
	for (const [width, height] of [[1250, 800], [600, 440]]) {
		await resize(width, height);
		await section.scrollIntoViewIfNeeded();
		assert.ok(await button.evaluate(el => {
			const rect = el.getBoundingClientRect();
			return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight && rect.top >= 0 && el.scrollWidth <= el.clientWidth + 1;
		}));
		await shot('settings-' + (trusted ? 'light-' : 'dark-') + width);
	}
	if (!trusted) { return; }
	await button.click();
	const picker = page.locator('.quick-input-widget:visible');
	await picker.getByText('选择要配置的项目', { exact: false }).waitFor();
	await key('ArrowDown');
	await key('Enter');
	await page.waitForFunction(([d, target]) => d.file() === target && d.scheme() === 'file', [driver, workbenchFsPath(b)]);
	await resize(1250, 800);
	await fs.rename(path.dirname(a), path.join(tmp, 'held-fixture'));
	await driver.evaluate(d => d.settings());
	await button.click();
	await picker.getByText('选择要配置的项目', { exact: false }).waitFor();
	await key('Enter');
	await page.waitForFunction(d => d.scheme() === 'untitled' && d.text()?.includes('version'), driver);
	assert.deepEqual(JSON.parse(await driver.evaluate(d => d.text())), { version: 1 });
	await assert.rejects(fs.stat(path.dirname(a)), { code: 'ENOENT' });
	await shot('new-configuration');
	await key(mod + '+s');
	await page.waitForFunction(([d, target]) => d.file() === target && d.scheme() === 'file', [driver, workbenchFsPath(a)]);
	assert.deepEqual(JSON.parse(await fs.readFile(a, 'utf8')), { version: 1 });
	assert.equal(JSON.parse(await fs.readFile(b, 'utf8')).promptTemplate, 'FIXTURE_TEMPLATE_B');
}
async function send(prompt, next, pick) {
	expected = next;
	const previous = await driver.evaluate(d => d.request());
	const count = report.requests.length;
	await key(mod + '+l');
	const input = thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within');
	await input.waitFor();
	await key(mod + '+a');
	await page.keyboard.insertText(prompt);
	await input.locator('.view-lines').getByText(prompt, { exact: true }).waitFor();
	await key('Enter');
	if (pick) {
		const quick = page.locator('.quick-input-widget:visible');
		await quick.getByText('选择本轮项目', { exact: false }).waitFor();
		for (const folder of folders) {
			await quick.locator('.monaco-list-row:visible').filter({ hasText: folder.name + '/' + file }).waitFor();
		}
		assert.equal(report.requests.length, count);
		await shot(pick === 'cancel' ? 'cancel-selection' : 'choose');
		if (pick === 'cancel') { await key('Escape'); }
		else { await key('ArrowDown'); await key('Enter'); }
	}
	await page.waitForFunction(({ d, id }) => d.complete(id), { d: driver, id: previous }, { timeout: 25000 });
	if (failure) { throw failure; }
	assert.equal(report.requests.length - count, !expected ? 0 : expected.edit ? 2 : 1);
	if (expected) { await thread().getByText(reply(), { exact: false }).last().waitFor(); }
	assert.equal(await driver.evaluate(d => d.model()), 'local-main');
	return driver.evaluate(d => d.record());
}
async function exercise() {
	await start(true);
	const record = await send('修改 甲/src/parser.ts', { name: 'A', root: 'A', model: 'local-review', template: 'FIXTURE_TEMPLATE_A', disabled: true, edit: true });
	assert.equal(record.project.source, 'project');
	assert.equal(record.project.disabled, 2);
	assert.equal(record.attempts[0].budget.contextTokens, 32000);
	assert.ok(!/FIXTURE_|127\.0\.0\.1|local-review/.test(JSON.stringify(record)));
	assert.equal(await fs.readFile(left, 'utf8'), original);
	assert.equal(await fs.readFile(right, 'utf8'), original);
	report.checks.push('The first real request selected the saved project model and its context window, ordered its template and ancestor rules, and denied a forced write without changing either file');
	await page.locator('.studio-review:visible').click();
	const pane = page.locator('.studio-inspector:visible');
	await pane.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	await pane.locator('.studio-project-preferences').filter({ hasText: 'local-review' }).waitFor();
	const nested = pane.locator('.studio-input-source').filter({ hasText: 'src/AGENTS.md' });
	await nested.waitFor();
	await shot('sources');
	// Simulate custom splitter positions, including a visible task inspector.
	await driver.evaluate(d => {
		d.resizePane('workbench.parts.sidebar', 306);
		d.resizePane('workbench.parts.auxiliarybar', 284);
	});
	const panesRestored = () => Math.abs(document.querySelector('.part.sidebar')?.getBoundingClientRect().width - 306) <= 1
		&& Math.abs(document.querySelector('.part.auxiliarybar')?.getBoundingClientRect().width - 284) <= 1;
	await page.waitForFunction(panesRestored);
	await driver.evaluate(d => d.theme('Default Dark Modern'));
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await resize(600, 440);
	await page.locator('.studio-session-navigation:visible').waitFor({ state: 'hidden' });
	const summary = pane.locator('.studio-project-preferences');
	await summary.scrollIntoViewIfNeeded();
	assert.ok(await summary.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
	await shot('sources-dark-600');
	await resize(1250, 800);
	await page.waitForFunction(panesRestored);
	await shot('sources-dark-restored');
	await driver.evaluate(d => d.theme('Default Light Modern'));
	await page.locator('.monaco-workbench.studio-light').waitFor();
	await nested.locator('button').click();
	await page.waitForFunction(([d, file]) => d.file() === file, [driver, workbenchFsPath(path.join(folders[0].path, 'src', 'AGENTS.md'))]);
	await key(mod + '+l');
	await thread().getByText(reply(), { exact: false }).last().waitFor();
	if (await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
	report.checks.push('Navigation and inspector regained custom widths after a narrow resize, the inspector showed model and tool limits, and the source opened the nested instruction file');
	await fs.writeFile(a, '{"version":1,\n"promptTemplate":}');
	await send('读取 甲/src/parser.ts', undefined);
	await thread().getByText(/甲\/\.ai-studio\/config\.json.*第 2 行/).last().waitFor();
	await shot('invalid');
	await thread().getByText('打开项目配置', { exact: true }).last().click();
	await page.waitForFunction(([d, file]) => d.file() === file, [driver, workbenchFsPath(a)]);
	// Close the inspected file before later simulating its removal. Native
	// save deliberately prompts before replacing another open editor model.
	await key(mod + '+w');
	await page.waitForFunction(([d, file]) => d.file() !== file, [driver, workbenchFsPath(a)]);
	await key(mod + '+l');
	await thread().waitFor();
	report.checks.push('Malformed configuration identified the root, file and line without a model request');
	await send('修改 src/parser.ts', undefined, 'cancel');
	report.checks.push('Cancelling the root picker made no model request');
	const other = await send('编辑 src/parser.ts', { name: 'B', root: 'B', model: 'local-main', template: 'FIXTURE_TEMPLATE_B', edit: true }, 'second');
	assert.equal(other.project.source, 'user');
	assert.notEqual(other.project.root, record.project.root);
	assert.equal(other.attempts[0].budget.contextTokens, 64000);
	assert.equal(await fs.readFile(left, 'utf8'), original);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	await shot('other');
	report.checks.push('While A was invalid, choosing B before the first request used B rules and wrote only B with the original user model');
	await fs.writeFile(a, JSON.stringify({ version: 1, preferredModelId: 'not-registered', promptTemplate: 'FIXTURE_REVISED_A' }));
	const fixed = await send('打开 甲/src/parser.ts', { name: 'Revised', root: 'A', model: 'local-main', template: 'FIXTURE_REVISED_A' });
	assert.equal(fixed.project.source, 'fallback');
	assert.equal(fixed.project.disabled, 0);
	await thread().getByText(/未找到已保存的项目模型/).waitFor();
	await shot('revised');
	report.checks.push('The next turn used the repaired configuration, explained fallback and retained successful history without cancelled or rejected drafts');
	await settings(true);
	report.checks.push('Settings chose B for editing and created an unsaved versioned draft for A. Only explicit save wrote the file. The registered JSON schema exposes the four supported fields');
	await app.close();
	app = undefined;
	await fs.writeFile(a, JSON.stringify(first));
	await start(false);
	const restricted = await send('读取 甲/src/parser.ts', { name: 'Restricted', model: 'local-main' });
	assert.equal(restricted.project, undefined);
	await shot('restricted');
	await settings(false);
	report.checks.push('Light and dark settings at 1250 and 600 pixels kept the action visible. A real restricted workspace disabled editing and explained why');
	report.checks.push('A separate restricted window confirmed by the workbench trust service ignored repository instructions, model preferences and templates');
}
try {
	await setup();
	await exercise();
	assert.equal(report.errors, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	if (app && page) { await shot('error').catch(() => {}); }
	throw failure ?? error;
} finally {
	await app?.close();
	server.close();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
}
