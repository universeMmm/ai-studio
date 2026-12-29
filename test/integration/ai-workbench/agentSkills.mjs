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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-skills-')));
const workspace = path.join(tmp, '发布检查');
const profile = path.join(tmp, 'profile');
const output = path.resolve('.build/ai-agent-skills');
const report = {
	platform: process.platform, arch: process.arch, passed: false, pageErrors: 0,
	fixture: 'Temporary workspace and profile, real desktop skill discovery and execution. Synthetic loopback tool calls. Cancellation holds one selected read after disk I/O.',
	checks: [], requests: [], executions: [], screenshots: [],
};
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const thread = () => page.locator('.studio-thread:visible');
const inspector = () => page.locator('.studio-inspector:visible');
const sessions = new Set();
let app, page, driver, origin, pending, failure;

function skill(name, description, tag, { folder = '.agents', flag = '', content = '' } = {}) {
	const directory = folder + '/skills/' + name;
	const file = path.join(workspace, directory, 'SKILL.md');
	const start = 'BEGIN_' + tag, end = 'END_' + tag;
	const body = start + '\n' + content + '\n' + end;
	const text = ['---', 'name: ' + name, 'description: ' + description, ...(flag ? [flag] : []), '---', body, ''].join('\n');
	return { name, description, file, directory, start, end, body, text };
}

const project = skill('check-notes', '核对发布说明中的变更条目', 'CHECK_PROJECT');
const repository = skill('check-notes', '核对仓库发布说明中的修复条目', 'CHECK_REPOSITORY', {
	folder: '.github', content: '将结果写入 result.md。调用工具时沿用项目的权限。',
});
const manual = skill('manual-only', '手动核对发布说明', 'MANUAL_ONLY', { flag: 'disable-model-invocation: true' });
const automatic = skill('automatic-only', '由智能体核对发布说明', 'AUTOMATIC_ONLY', { flag: 'user-invocable: false' });
const disabled = skill('blocked-check', '已停用的发布核对', 'BLOCKED_CHECK');
const long = skill('long-check', '核对完整清单', 'LONG_CHECK', { content: 'Check the release notes.\n'.repeat(200) });
const overBudget = skill('budget-check', '核对大型清单', 'BUDGET_CHECK', { content: 'a '.repeat(28000) });
const cancel = skill('cancel-load', '核对待定条目', 'CANCEL_LOAD');
const fixtures = [project, repository, manual, automatic, disabled, long, overBudget, cancel];

function call(name, input, index) {
	return { tool_calls: [{ index: 0, id: 'test-' + index, type: 'function', function: { name, arguments: JSON.stringify(input) } }] };
}

function catalog(tools) {
	const tool = tools.find(t => t.function.name === 'Skill')?.function;
	assert.ok(tool, 'The ordinary chat must advertise a skill tool');
	const entries = tool.description.split('\n').map(line => line.trim()).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
	const ids = entries.map(entry => entry.id);
	assert.ok(ids.length > 0);
	assert.equal(new Set(ids).size, ids.length);
	assert.deepEqual(ids.slice().sort(), tool.parameters.properties.id.enum.slice().sort());
	assert.ok(!tool.description.includes(workspace) && !tool.description.includes(workbenchFsPath(workspace)));
	assert.ok(!entries.some(entry => entry.name === manual.name));
	const match = item => entries.filter(entry => entry.name === item.name && entry.scope === 'project'
		&& entry.description === item.description && entry.source.includes(item.directory));
	for (const item of [project, repository, automatic, long, overBudget, cancel]) {
		assert.equal(match(item).length, 1, 'Missing or ambiguous ' + item.directory);
	}
	assert.notEqual(match(project)[0].id, match(repository)[0].id);
	return { entries, match };
}

async function respond({ model, messages, tools = [], stream }) {
	assert.equal(model, 'local-main');
	assert.equal(stream, true);
	assert.ok(pending, 'Unexpected model call');
	const { stage, prompt, attach, select, action, reply } = pending;
	const turn = pending.turn++;
	const results = messages.filter(m => m.role === 'tool');
	assert.equal(results.length, turn, stage);
	const users = messages.filter(m => m.role === 'user');
	assert.equal(users.length, 1, stage);
	assert.ok(users[0].content.includes(prompt));
	const { entries, match } = catalog(tools);
	assert.equal(tools.some(t => t.function.name === 'write_file'), false, 'The project forbids write_file even after a skill was loaded');
	if (!turn || action !== 'revoke') {
		assert.equal(entries.some(e => e.name === disabled.name), !!pending.enabled, stage);
	}
	const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
	const payload = JSON.stringify({ messages, tools });
	const loaded = attach ?? (turn && !['revoke', 'budget'].includes(action) ? select : undefined);
	for (const item of fixtures) {
		const count = Number(item === loaded);
		assert.equal(payload.split(item.start).length - 1, count, stage + ' start ' + item.directory);
		assert.equal(payload.split(item.end).length - 1, count, stage + ' end ' + item.directory);
		if (count) { assert.ok(system.includes(item.body), 'Missing, split or altered body in ' + stage); }
	}
	report.requests.push({ stage, turn, loaded: loaded?.directory, toolResults: results.length, disabledVisible: entries.some(e => e.name === disabled.name) });
	if (!turn && select) {
		const [entry] = match(select);
		assert.ok(entry);
		pending.id = entry.id;
		if (action === 'revoke') {
			// Withdraw the exact URI after advertising the tool but before the model chooses it.
			await disable(disabled, true);
		}
		return call('Skill', { id: entry.id }, 1);
	}
	if (turn) {
		assert.ok(select && turn <= 2);
		const result = results.at(-1).content;
		assert.ok(result.length < 1000);
		if (action === 'permission' && turn === 2) {
			assert.match(result, /项目配置已禁用/);
		} else if (action === 'budget') {
			assert.match(result, /预算/);
			assert.doesNotMatch(result, /已加载/);
		} else if (action === 'revoke') {
			assert.doesNotMatch(result, /已加载/);
			assert.match(result, /禁用|停用|已变化|失效|不可用|无法|未加载|disabled|denied/i);
		} else if (attach || turn === 2) {
			assert.match(result, /已在本轮加载/);
		} else {
			assert.match(result, /已加载/);
			if (action === 'permission') { return call('write_file', { path: 'result.md', content: 'Fixture results' }, 2); }
			if (action === 'repeat') { return call('Skill', { id: pending.id }, 2); }
		}
	}
	pending = undefined;
	return { content: reply };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.url, '/v1/chat/completions');
		assert.equal(req.headers.host, new URL(origin).host);
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		let body = '';
		req.setEncoding('utf8');
		for await (const chunk of req) { body += chunk; }
		const delta = await respond(JSON.parse(body));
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
	await fs.mkdir(output, { recursive: true });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	for (const item of fixtures) {
		assert.ok(Buffer.byteLength(item.text) < 64 * 1024);
		await fs.mkdir(path.dirname(item.file), { recursive: true });
		await fs.writeFile(item.file, item.text);
	}
	await fs.mkdir(path.join(workspace, '.ai-studio'));
	await fs.writeFile(path.join(workspace, '.ai-studio/config.json'), JSON.stringify({ version: 1, disabledTools: ['write_file'] }));
	const endpoint = origin + '/v1';
	const keylessEndpoint = { endpoint, provider: 'openai' };
	const model = { modelId: 'local-main', apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 32000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Main', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'ai.modelContextTokens': 32000, 'security.workspace.trust.enabled': false,
		'chat.useAgentSkills': true, 'chat.mcp.autostart': 'never',
		'chat.agentSkillsLocations': { '.agents/skills': true, '.github/skills': true, '~/.agents/skills': false, '~/.claude/skills': false, '~/.copilot/skills': false },
		'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false, 'window.dialogStyle': 'custom',
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'window.autoDetectColorScheme': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Main', settings: { Main: model } },
	]));
}

async function start() {
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => { report.pageErrors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	const win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 820); w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Main' }).waitFor({ timeout: 30000 });
	driver = await page.evaluateHandle(async heldPath => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }, { IDiffStore },
			{ IPromptsService }, { PromptsType }, { IFileService }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
			'workbench/contrib/aiDiffApply/browser/diffStore', 'workbench/contrib/chat/common/promptSyntax/service/promptsService',
			'workbench/contrib/chat/common/promptSyntax/promptTypes', 'platform/files/common/files', 'base/common/uri',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const widgets = a.get(IChatWidgetService), agent = a.get(IAIAgentService), diffs = a.get(IDiffStore);
			const prompts = a.get(IPromptsService), files = a.get(IFileService);
			const widget = () => widgets.lastFocusedWidget;
			const latest = () => widget()?.viewModel?.model.getRequests().at(-1);
			const reads = [], resume = Promise.withResolvers();
			let held = false;
			// The real loader has already read the bytes. Delay only the test
			// file's result so the user can stop before it enters the prompt.
			const original = files.readFile;
			files.readFile = async function (uri, options, token) {
				const result = await original.call(this, uri, options, token);
				if (uri.path.endsWith('/SKILL.md') && options?.limits?.size === 64 * 1024) {
					reads.push(uri.fsPath);
					if (uri.fsPath === heldPath) {
						held = true;
						await resume.promise;
					}
				}
				return result;
			};
			return {
				input: () => widget()?.getInput(),
				request: () => latest()?.id,
				done: id => latest()?.id !== id && !!latest()?.response?.isComplete && !agent.isRunning,
				held: () => held,
				resume: () => resume.resolve(),
				restore: () => { files.readFile = original; resume.resolve(); },
				disable: ({ path, disabled }) => {
					const uri = URI.file(path);
					const list = prompts.getDisabledPromptFiles(PromptsType.skill);
					if (disabled) { list.add(uri); } else { list.delete(uri); }
					prompts.setDisabledPromptFiles(PromptsType.skill, list);
					return prompts.getDisabledPromptFiles(PromptsType.skill).has(uri);
				},
				state: () => ({
					session: agent.sessionId,
					cancelled: latest().response?.isCanceled,
					record: latest().response?.result?.metadata?.studioInput,
					audit: diffs.audit.list(agent.sessionId).filter(e => e.tool === 'Skill').map(e => e.action),
					steps: agent.steps.filter(s => s.type === 'tool_use' || s.type === 'tool_result'),
					reads: reads.splice(0),
				}),
			};
		});
	}, workbenchFsPath(cancel.file));
	await disable(disabled, true);
}

async function disable(item, disabled) {
	assert.equal(await driver.evaluate((d, value) => d.disable(value), { path: workbenchFsPath(item.file), disabled }), disabled);
}

async function capture(name) {
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function attachSkill(item) {
	await page.locator('.studio-composer-leading > .codicon-add:visible').click();
	const add = page.getByRole('menuitem', { name: '添加技能', exact: true });
	await add.waitFor();
	// ActionWidget guards against an accidental initial click until the pointer moves.
	const target = await add.boundingBox();
	await page.mouse.move(target.x + 10, target.y + target.height / 2, { steps: 4 });
	await add.click();
	const rows = page.locator('.quick-input-widget:visible .monaco-list-row');
	await rows.filter({ hasText: manual.name }).waitFor();
	assert.equal(await rows.filter({ hasText: automatic.name }).count(), 0);
	assert.equal(await rows.filter({ hasText: disabled.name }).count(), 0);
	if (item === manual) {
		await rows.filter({ hasText: project.directory }).waitFor();
		await rows.filter({ hasText: repository.directory }).waitFor();
		await capture('picker');
	}
	await rows.filter({ hasText: item.directory }).click();
	const chip = thread().locator('.interactive-input-part:visible .chat-attached-context-attachment');
	await chip.filter({ hasText: item.name }).waitFor();
	assert.equal(await chip.count(), 1);
	assert.match(await chip.innerText(), /技能/);
}

async function inspect(item) {
	if (!await inspector().isVisible()) { await page.locator('.studio-review:visible').click(); }
	await inspector().locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const row = inspector().locator('.studio-input-source').filter({ hasText: '技能' }).filter({ hasText: item.name });
	await row.waitFor();
	assert.ok((await row.innerText()).includes(item.directory));
	await capture(item === manual ? 'manual' : 'automatic');
	await inspector().locator('.studio-inspector-close').click();
}

async function send(stage, prompt, options = {}) {
	if (!await thread().locator('.studio-welcome:visible').isVisible()) {
		await page.locator('.studio-new-button:visible').click();
		await thread().locator('.studio-welcome:visible').waitFor();
	}
	assert.equal(await thread().locator('.interactive-input-part:visible .chat-attached-context-attachment').count(), 0, 'New sessions do not inherit skills');
	if (options.attach) { await attachSkill(options.attach); }
	await page.keyboard.press(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await page.keyboard.insertText(prompt);
	await page.waitForFunction(([d, text]) => d.input() === text, [driver, prompt]);
	const previous = await driver.evaluate(d => d.request());
	const count = report.requests.length;
	const reply = options.reply ?? '已核对本次请求。';
	assert.equal(pending, undefined);
	pending = { ...options, stage, prompt, reply, turn: 0 };
	await page.keyboard.press('Enter');
	const cancelled = options.select === cancel;
	if (cancelled) {
		await page.waitForFunction(d => d.held(), driver);
		await capture('loading');
		await thread().locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().click();
		await driver.evaluate(d => d.resume());
	}
	await page.waitForFunction(([d, id]) => d.done(id), [driver, previous], { timeout: 25000 });
	if (failure) { throw failure; }
	if (cancelled) {
		assert.equal(pending.turn, 1);
		pending = undefined;
	} else {
		assert.equal(pending, undefined);
		await thread().getByText(reply, { exact: false }).last().waitFor();
	}
	const state = await driver.evaluate(d => d.state());
	assert.ok(state.session && !sessions.has(state.session), 'Each scenario requires a new session');
	sessions.add(state.session);
	report.executions.push({ stage, audit: state.audit, reads: state.reads.length, cancelled: !!state.cancelled });
	const calls = !options.select || cancelled ? 1 : ['repeat', 'permission'].includes(options.action) ? 3 : 2;
	assert.equal(report.requests.length - count, calls, stage);
	for (const item of fixtures) {
		assert.ok(!JSON.stringify(state).includes(item.start), 'Unexpected skill body in receipts or tool cards');
	}
	const selected = options.attach ?? options.select;
	if (cancelled) {
		assert.ok(state.cancelled);
		assert.ok(state.audit.includes('cancelled'));
		assert.ok(!state.audit.includes('completed'));
		await capture(stage);
		return;
	}
	const records = state.record.sources.filter(source => source.kind === 'skill' && source.treatment === 'included');
	const rejected = ['budget', 'revoke'].includes(options.action);
	assert.equal(records.length, Number(!!selected && !rejected), stage);
	if (selected && !rejected) {
		const { skill } = records[0];
		assert.equal(skill.name, selected.name);
		assert.equal(skill.mode, options.attach ? 'manual' : 'automatic');
		assert.equal(skill.scope, 'project');
		assert.ok(skill.source.includes(selected.directory));
		assert.equal(state.reads.filter(file => file === workbenchFsPath(selected.file)).length, 1, 'Expected one real skill load in ' + stage);
	} else if (!selected) {
		assert.equal(state.reads.length, 0);
	}
	if (selected) {
		if (rejected) {
			assert.ok(state.audit.includes('denied') || state.audit.includes('failed'));
			assert.ok(!state.audit.includes('completed'));
			await capture(stage);
		} else {
			const repeats = options.action === 'repeat' || options.select && options.attach;
			assert.equal(state.audit.filter(action => action === 'completed').length, repeats ? 2 : 1);
		}
	}
}

async function exercise() {
	await send('catalog', '列出这个项目可用的发布检查方法。');
	report.checks.push('Discovery advertised two independent same-name sources, an automatic-only skill and no manual-only or disabled skill. No body was loaded');
	await send('automatic', '核对仓库发布说明中的修复条目。', { select: repository, action: 'permission', reply: '已核对修复条目，未写入文件。' });
	await assert.rejects(fs.stat(path.join(workspace, 'result.md')), { code: 'ENOENT' });
	await inspect(repository);
	report.checks.push('The model selected the GitHub directory by ID. Only that body entered the system prompt. The inspector showed its source and a project-denied write remained blocked');
	await send('manual', '按我选择的方法核对发布说明。', { attach: manual });
	await inspect(manual);
	report.checks.push('The real picker showed distinct directories and excluded the automatic-only and disabled entries. A manual-only attachment loaded exactly once');
	await send('both', '再次核对变更条目。', { attach: project, select: project });
	await send('repeat', '核对整份清单。', { select: long, action: 'repeat' });
	report.checks.push('Manual plus automatic selection and two automatic calls each performed one full load, including the long body');
	await send('background', '核对发布说明的格式。', { select: automatic });
	report.checks.push('The automatic-only entry remained callable by the agent');
	await disable(disabled, false);
	await send('revoked', '核对新增检查项。', { select: disabled, enabled: true, action: 'revoke' });
	await send('disabled', '还有哪些发布检查可用？');
	await disable(disabled, false);
	await send('restored', '核对重新启用的检查项。', { select: disabled, enabled: true });
	await disable(disabled, true);
	report.checks.push('Disabling an advertised URI before dispatch blocked that call and hid it on the next request. Re-enabling it restored the exact skill');
	await send('budget', '核对超长清单。', { select: overBudget, action: 'budget', reply: '清单超过本轮预算，尚未加载。' });
	report.checks.push('A valid file under 64 KiB exceeded the 32k model budget. No prefix, suffix or false success entered the response');
	await send('cancelled', '核对待定的变更条目。', { select: cancel });
	await send('after-stop', '本轮只列出可用方法。');
	// The ordinary long-tool-output path must never receive the skill text.
	const outputs = path.join(workspace, '.ai-studio', 'tool-outputs');
	const files = await fs.readdir(outputs).catch(error => {
		if (error.code !== 'ENOENT') { throw error; }
		return [];
	});
	assert.deepEqual(files, [], 'No skill invocation should create an output file');
	report.checks.push('Stopping a delayed read recorded cancellation, prevented a follow-up model request and did not transfer the file into the next session');
}

try {
	await setup();
	await start();
	await exercise();
	if (failure) { throw failure; }
	assert.equal(report.pageErrors, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	if (app && page) { await capture('error').catch(() => {}); }
	throw failure ?? error;
} finally {
	await driver?.evaluate(d => d.restore()).catch(() => {});
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
}
