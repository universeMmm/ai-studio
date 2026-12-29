/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';
import { checkDiskReviewAtZoom } from './reviewZoom.mjs';
import { reviewAppearance } from './reviewAppearance.mjs';

const review = process.argv.includes('--review');
const before = process.argv.includes('--review-before');
const template = process.argv.includes('--template');
const projectSettings = process.argv.includes('--project-settings');
const personalRule = process.argv.includes('--personal-rule');
const personal = personalRule || process.argv.includes('--personal');
assert.ok(!projectSettings || review && !before && !template && !personal, '--project-settings requires --review alone');
const singleWindow = personal || projectSettings;
assert.ok(!personal || review && !before && !template, '--personal requires --review alone');
const userEntry = { name: 'PRIVATE_FIXTURE', type: 'feedback', description: '测试简短说明', content: 'UNSENT_MEMORY_BODY' };
assert.ok((!before && !template || review) && (!review || ['darwin', 'linux'].includes(process.platform)));
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-project-memory-')));
const folders = ['甲', '乙'].map(name => ({ name, path: path.join(tmp, '项目 ' + name) }));
const workspace = path.join(tmp, '项目记忆.code-workspace');
const profile = path.join(tmp, 'profile');
const home = path.join(tmp, 'home');
const homeFile = path.join(home, '.ai-studio', 'AGENT.md');
const homeRule = '\uFEFF\r\n  PRIVATE_RULE_个人约定  \r\n';
const output = path.resolve('.build', (projectSettings ? 'ai-project-settings' : personalRule ? 'ai-personal-rule' : personal ? 'ai-user-memory' : template ? 'ai-project-template' : 'ai-project-memory') + (review ? '-review' : '') + (before ? '-before' : ''));
const templateText = '模板专用说明\n请先写出“摘要” 📎';
const templateBlock = '\n\n## Project Template\n' + templateText + '\n';
const config = JSON.stringify(projectSettings ? { version: 1, disabledTools: ['write_file'] } : { version: 1, promptTemplate: templateText, disabledTools: [] });
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const original = '桌面端统一使用 pnpm run build:desktop 构建。';
const competing = '桌面端统一使用 pnpm run compile:desktop 构建。';
const revised = '桌面端统一使用 pnpm run package:desktop 构建。';
const candidate = '构建脚本使用 pnpm build。';
const temporary = '临时提示：本次请求使用临时构建目录。';
const source = '项目的演示数据位于 examples/samples。';
const outside = '模板则保存在 examples/forms。';
const question = '这个项目如何构建桌面端？';
const remember = '请记住项目约定：' + candidate;
const linked = '请记住项目约定：预览使用 pnpm preview。';
const report = {
	platform: process.platform, arch: process.arch, passed: false, pageErrors: 0,
	fixture: personal ? 'Single desktop window, two themes, in-memory personal summaries, one loopback completion.'
		: review ? 'Temporary Git project, isolated desktop profile across restart, one synthetic loopback completion.'
		: 'Temporary multi-root and single-folder workspaces, one isolated desktop profile across restarts, synthetic loopback completions.',
	requests: [], checks: [], screenshots: [],
};
let app, page, win, driver, pending, failure, origin, submittedBytes;
const sessions = new Set();
const key = name => page.keyboard.press(name);
const thread = () => page.locator('.studio-thread:visible');
const section = () => page.locator('[data-section="projectMemory"]:visible');
const memory = name => section().locator('.studio-memory-' + name);
const picker = () => page.locator('.quick-input-widget:visible');

function respond({ model, messages, tools = [], stream }) {
	assert.equal(model, 'local-main');
	assert.equal(stream, true);
	assert.ok(pending, 'Unexpected completion outside an explicit send');
	const { stage, prompt, convention, decision, quoted, excerpt, restricted, reply } = pending;
	const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
	const users = messages.filter(m => m.role === 'user');
	const results = messages.filter(m => m.role === 'tool');
	const proposal = tools.some(tool => tool.function.name === 'ProposeProjectMemory');
	assert.equal(users.length, 1, 'Expected a new session during ' + stage);
	assert.ok(users[0].content.includes(prompt));
	const payload = JSON.stringify(messages);
	// Verify every role, including stale tool results or prior assistant messages.
	for (const text of [original, competing, revised, candidate, temporary]) {
		assert.equal(system.split(text).length - 1, Number(convention === text), 'Incorrect system memory during ' + stage);
		if (text !== convention && !(decision && text === candidate)) {
			assert.ok(!payload.includes(text), 'Unexpected project text during ' + stage);
		}
	}
	assert.equal(payload.split(source).length - 1, Number(!!quoted));
	assert.equal(payload.split(outside).length - 1, Number(!!quoted && !excerpt));
	assert.equal(payload.split('pnpm preview').length - 1, Number(prompt === linked || quoted === linked));
	assert.ok(!system.includes(source) && !system.includes(outside) && !system.includes('pnpm preview'));
	if (review) {
		if (template) { assert.equal(system.split(templateBlock).length - 1, 1); }
		if (personal) {
			assert.equal(system.split('### AGENT.md (~/.ai-studio/AGENT.md)\n' + homeRule.trim() + '\n').length - 1, Number(personalRule));
			assert.equal(system.split('- **' + userEntry.name + '** (' + userEntry.type + '): ' + userEntry.description + '\n').length, 2);
			assert.ok(!payload.includes(userEntry.content));
		}
		const start = system.indexOf('\n\n## Project Memory\n');
		const line = '- ' + JSON.stringify(original) + '\n';
		const end = system.indexOf(line);
		assert.ok(start >= 0 && end > start, 'Missing project memory block in loopback system message');
		submittedBytes = Buffer.byteLength(system.slice(start, end + line.length));
	}
	if (quoted || restricted) { assert.equal(proposal, false); }
	report.requests.push({ stage, results: results.length, recalled: !!convention, proposal, quoted: !!quoted, excerpt: !!excerpt });
	if (decision && !results.length) {
		assert.ok(proposal);
		assert.equal(pending.proposed, undefined);
		pending.proposed = true;
		return { tool_calls: [{ index: 0, id: 'remember', type: 'function', function: {
			name: 'ProposeProjectMemory', arguments: JSON.stringify({ text: candidate }),
		} }] };
	}
	assert.equal(results.length, decision ? 1 : 0);
	if (decision) {
		assert.ok(pending.proposed);
		assert.equal(proposal, false, 'Do not offer another proposal after a decision');
		assert.match(results[0].content, decision === 'accept' ? /已保存项目记忆/ : /未保存项目记忆/);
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
		const delta = respond(JSON.parse(body));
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
	await fs.mkdir(path.dirname(homeFile), { recursive: true });
	if (personalRule) { await fs.writeFile(homeFile, homeRule, { flag: 'wx' }); }
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	await fs.writeFile(workspace, JSON.stringify({ folders }));
	for (const folder of folders) {
		await fs.mkdir(path.join(folder.path, 'src'), { recursive: true });
		await fs.writeFile(path.join(folder.path, 'src/parser.ts'), 'export const value = 10;\n');
	}
	const endpoint = origin + '/v1';
	const keylessEndpoint = { endpoint, provider: 'openai' };
	const model = { modelId: 'local-main', apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Main', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'security.workspace.trust.enabled': false, 'security.workspace.trust.startupPrompt': 'never',
		'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false, 'window.dialogStyle': 'custom',
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'window.autoDetectColorScheme': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Main', settings: { Main: model } },
	]));
}

async function start(target, trusted = true) {
	app = await launchDesktop(target, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	], home);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => { report.pageErrors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 820); w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Main' }).waitFor({ timeout: 30000 });
	// Do not submit a prompt if the renderer inherited the host account.
	await page.evaluate(async home => {
		const { env } = await import(location.href.split('/out/')[0] + '/out/vs/base/common/process.js');
		if ((env.HOME || env.USERPROFILE) !== home) { throw new Error('Expected an isolated test home'); }
	}, home);
	driver = await page.evaluateHandle(async fixture => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ IUserMemoryStore }, { WorkbenchContributionsRegistry }, { IChatWidgetService }, { IWorkspaceTrustManagementService },
			{ ICommandService }, { IConfigurationService, ConfigurationTarget }, { IProjectMemoryService }, { IWorkspaceContextService }, { IEditorService }] = await Promise.all([
			'platform/ai/common/userMemoryStore', 'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/workspace/common/workspaceTrust',
			'platform/commands/common/commands', 'platform/configuration/common/configuration', 'platform/ai/browser/projectMemoryService',
			'platform/workspace/common/workspace', 'workbench/services/editor/common/editorService',
		].map(p => import(base + p + '.js')));
		const instantiation = WorkbenchContributionsRegistry.INSTANCE.instantiationService;
		return instantiation.invokeFunction(a => {
			const trust = a.get(IWorkspaceTrustManagementService), widgets = a.get(IChatWidgetService);
			const commands = a.get(ICommandService), configuration = a.get(IConfigurationService);
			const store = a.get(IProjectMemoryService), workspace = a.get(IWorkspaceContextService);
			const editors = a.get(IEditorService);
			const permissions = configuration.inspect('ai.toolPermissions').userLocalValue;
			// Supply the complete personal read surface before sending. Even the
			// project-only fixtures must not pick up entries from the host profile.
			const local = a.get(IUserMemoryStore);
			const listeners = new Set();
			let reads = 0;
			let description = fixture?.description;
			const list = async () => fixture ? [{ ...fixture, description }] : [];
			const readSummaries = async (token, allowed) => {
				reads++;
				return fixture && !token.isCancellationRequested && allowed() ? [{ name: fixture.name, type: fixture.type, description }] : undefined;
			};
			const watchSummaries = listener => {
				listeners.add(listener);
				return { dispose: () => listeners.delete(listener) };
			};
			for (const [key, value] of Object.entries({ list, readSummaries, watchSummaries })) {
				Object.defineProperty(local, key, { value, configurable: true });
				if (local[key] !== value) { throw new Error('Cannot isolate the personal memory fixture'); }
			}
			const singleRoot = root => {
				const folders = workspace.getWorkspace().folders;
				if (folders.length !== 1 || folders[0].uri.fsPath !== root) { throw new Error('Unexpected project root'); }
				return folders[0].uri;
			};
			const widget = () => widgets.lastFocusedWidget;
			const latest = () => widget()?.viewModel?.model.getRequests().at(-1);
			return {
				personal: () => ({ reads, watches: listeners.size }),
				revise: value => { description = value; for (const listener of [...listeners]) { listener(); } },
				trust: () => trust.isWorkspaceTrusted(),
				active: () => editors.activeEditor?.resource?.fsPath,
				session: () => widget()?.viewModel?.sessionResource.toString(),
				input: () => widget()?.getInput(),
				request: () => latest()?.id,
				complete: id => latest()?.id !== id && !!latest()?.response?.isComplete,
				record: () => latest()?.response?.result?.metadata?.studioInput,
				settings: () => commands.executeCommand('aiStudio.settings.open', 'projectMemory'),
				theme: name => configuration.updateValue('workbench.colorTheme', name),
				permission: deny => configuration.updateValue('ai.toolPermissions', deny ? { ...permissions, read_file: 'deny' } : permissions, ConfigurationTarget.USER_LOCAL),
				turn: () => {
					const current = widgets.getAllWidgets().find(w => w.domNode.closest('.studio-thread')?.getClientRects().length);
					const requests = current?.viewModel?.model.getRequests();
					if (requests?.length !== 1) { throw new Error('Expected one project memory request'); }
					return requests[0].response.result.metadata.studioInput;
				},
				revision: async root => (await store.read(singleRoot(root))).revision,
				changeMemory: async ({ root, text, before, independent }) => {
					const uri = singleRoot(root);
					const snapshot = await store.read(uri);
					const entry = snapshot.entries[0];
					if (snapshot.entries.length !== Number(!!before) || entry?.text !== before) { throw new Error('Unexpected revision'); }
					// A second service uses the same isolated profile but does not
					// deliver its in-process onDidChange event to the open review.
					const writer = independent ? instantiation.createInstance((await import(base + 'workbench/contrib/studioShell/browser/studioProjectMemoryService.js')).StudioProjectMemoryService) : store;
					try {
						const saved = text === undefined ? await writer.remove(uri, snapshot.revision, entry.id)
							: await writer.save(uri, snapshot.revision, { id: entry?.id, text });
						if (saved.entries[0]?.text !== text || (entry && text && saved.entries[0].id !== entry.id)) { throw new Error('Unexpected saved entry'); }
						return saved.revision;
					} finally { if (independent) { writer.dispose(); } }
				},
			};
		});
	}, personal ? userEntry : null);
	assert.equal(await driver.evaluate(d => d.trust()), trusted);
}

async function shot(name) {
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function settings(multi = false) {
	await driver.evaluate(d => d.settings());
	await memory('open').click();
	if (multi) { await picker().locator('.monaco-list-row').filter({ hasText: '甲' }).click(); }
	await memory('project').filter({ hasText: '甲' }).waitFor();
}

async function closeSettings() {
	await key(mod + '+w');
	await section().waitFor({ state: 'hidden' });
	await thread().waitFor();
}

async function checkEntry(text, owner = /手动添加/) {
	await memory('text').filter({ hasText: text }).waitFor();
	assert.equal(await memory('entry').count(), 1);
	const label = await memory('source').innerText();
	assert.match(label, owner);
	assert.ok(Number.isFinite(Date.parse(await memory('source').locator('time').getAttribute('datetime'))));
}

async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
}

async function showSettings(name, width, height, dark) {
	await driver.evaluate((d, name) => d.theme(name), dark ? 'Default Dark Modern' : 'Default Light Modern');
	await page.locator(dark ? '.monaco-workbench.studio-dark' : '.monaco-workbench.studio-light').waitFor();
	await resize(width, height);
	await memory('entry').scrollIntoViewIfNeeded();
	assert.ok(await section().evaluate(element => [element, ...element.querySelectorAll('.studio-memory-entry, .studio-memory-text, button')].every(node =>
		node.scrollWidth <= node.clientWidth + 1)));
	await shot(name);
}

async function saveOriginal() {
	await settings(true);
	await memory('empty').waitFor();
	await memory('add').click();
	await memory('input').fill(temporary);
	await memory('save').click();
	await memory('error').filter({ hasText: /临时/ }).waitFor();
	assert.equal(await memory('entry').count(), 0);
	await shot('rejected');
	await memory('input').fill(original);
	await memory('save').click();
	await checkEntry(original);
	await showSettings('light', 1250, 820, false);
	await showSettings('dark', 600, 560, true);
	await showSettings('restored', 1250, 820, false);
	await memory('switch').click();
	await picker().locator('.monaco-list-row').filter({ hasText: '乙' }).click();
	await memory('project').filter({ hasText: '乙' }).waitFor();
	await memory('empty').waitFor();
	assert.ok(!(await section().innerText()).includes(original));
	assert.equal(report.requests.length, 0);
	await closeSettings();
	report.checks.push('Settings blocked a temporary prompt, saved one manual convention with source and date in A, and showed an empty B without contacting the model');
	report.checks.push('The text and actions fit in light mode, in the 600px dark window and after expanding again');
}

async function editOriginal() {
	await settings();
	await checkEntry(original);
	await memory('edit').click();
	await memory('input').fill(revised);
	// A second writer updates the same stored entry while the UI owns the earlier draft.
	await driver.evaluate((d, change) => d.changeMemory(change), { root: workbenchFsPath(folders[0].path), before: original, text: competing });
	await memory('save').click();
	await memory('error').filter({ hasText: /已更新/ }).waitFor();
	await shot('conflict');
	await memory('reload').click();
	await memory('error').waitFor({ state: 'hidden' });
	await memory('text').filter({ hasText: competing }).waitFor();
	assert.equal(await memory('input').inputValue(), revised);
	await memory('save').click();
	await checkEntry(revised);
	await closeSettings();
}

async function removeRevised() {
	await settings();
	await checkEntry(revised);
	await memory('delete').click();
	await memory('confirm').click();
	await memory('empty').waitFor();
	await closeSettings();
}

async function attachSession(title, excerpt) {
	await page.locator('.studio-composer-leading > .codicon-add:visible').click();
	await page.getByRole('menuitem', { name: '引入旧会话', exact: true }).waitFor();
	for (const k of ['Home', 'ArrowDown', 'ArrowDown', 'Enter']) { await key(k); }
	const rows = picker().locator('.monaco-list-row');
	await rows.filter({ hasText: title }).click();
	if (excerpt) {
		await rows.filter({ hasText: '第 1 轮 · 回答' }).click();
		const selection = page.locator('.studio-session-excerpt textarea');
		assert.equal(await selection.inputValue(), source + outside);
		await selection.evaluate((node, end) => node.setSelectionRange(0, end), source.length);
		await page.locator('.studio-session-excerpt [aria-live]').filter({ hasText: '已选' }).waitFor();
		await page.getByText('加入本轮', { exact: true }).click();
	} else {
		await rows.filter({ hasText: '引用整个会话' }).click();
	}
	await thread().locator('.interactive-input-part:visible .chat-attached-context-attachment').waitFor();
}

async function send(stage, prompt, options = {}) {
	if (!await thread().locator('.studio-welcome:visible').isVisible()) {
		await page.locator('.studio-new-button:visible').click();
		await thread().locator('.studio-welcome:visible').waitFor();
	}
	if (options.quoted) { await attachSession(options.quoted, options.excerpt); }
	await key(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await page.keyboard.insertText(prompt);
	await page.waitForFunction(([d, text]) => d.input() === text, [driver, prompt]);
	const previous = await driver.evaluate(d => d.request());
	const count = report.requests.length;
	const reply = options.reply ?? '已核对本轮的项目约定。';
	assert.equal(pending, undefined);
	pending = { ...options, stage, prompt, reply };
	await key('Enter');
	if (options.pick) {
		await picker().getByText('选择本轮项目', { exact: false }).waitFor();
		assert.equal(report.requests.length, count);
		await shot('choose-' + stage);
		await picker().locator('.monaco-list-row').filter({ hasText: options.pick }).click();
	}
	if (options.decision) {
		const dialog = page.locator('.monaco-dialog-box:visible');
		await dialog.getByText('保存这条项目记忆？', { exact: false }).waitFor();
		assert.ok((await dialog.innerText()).includes(candidate));
		assert.equal(await dialog.locator(':focus').innerText(), '不保存');
		await shot(stage);
		if (options.decision === 'accept') { await dialog.getByText('保存到项目', { exact: true }).click(); }
		else { await key('Enter'); }
	}
	await page.waitForFunction(([d, id]) => d.complete(id), [driver, previous], { timeout: 25000 });
	if (failure) { throw failure; }
	assert.equal(pending, undefined);
	assert.equal(report.requests.length - count, options.decision ? 2 : 1);
	await thread().getByText(reply, { exact: false }).last().waitFor();
	const session = await driver.evaluate(d => d.session());
	assert.ok(session && !sessions.has(session), 'Expected an independent session');
	sessions.add(session);
	const record = await driver.evaluate(d => d.record());
	assert.ok(record);
	const rows = record.sources.filter(row => row.kind === 'projectMemory' && row.treatment === 'included');
	assert.equal(rows.length, Number(!!options.convention));
	if (rows.length) {
		assert.equal(rows[0].count, 1);
		assert.match(rows[0].projectId, /^[a-f0-9]{64}$/);
	}
	for (const value of [original, revised, competing, candidate, source, outside, 'pnpm preview']) { assert.ok(!JSON.stringify(record).includes(value)); }
	return record;
}

async function createRepository(root) {
	const git = (...args) => execFileSync('/usr/bin/git', ['--no-optional-locks', ...args], {
		cwd: root, encoding: 'utf8', timeout: 5000,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_DIR: path.join(root, '.git'), GIT_WORK_TREE: root,
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
	}).trim();
	git('init', '--quiet', '--template=', '--initial-branch=main');
	git('add', '--', 'src/parser.ts');
	git('commit', '--quiet', '-m', 'fixture');
	const file = path.join(root, 'src/parser.ts');
	const snapshot = async () => ({
		content: await fs.readFile(file, 'utf8'), stamp: (await fs.stat(file, { bigint: true })).mtimeNs,
		index: await fs.readFile(path.join(root, '.git/index')), head: git('rev-parse', 'HEAD'),
		trees: git('worktree', 'list', '--porcelain'),
		// Sending the fixture turn writes its own dated local session journal.
		status: git('status', '--porcelain', '--untracked-files=all').split('\n')
			.filter(line => !/^\?\? \.ai-studio\/history\/session-[\dT-]+Z-[\da-f-]{36}\.jsonl$/.test(line)).join('\n'),
	});
	const saved = await snapshot();
	assert.equal(saved.status, template || projectSettings ? '?? .ai-studio/config.json' : '');
	return async () => assert.deepEqual(await snapshot(), saved);
}

const dialog = () => page.locator('dialog.studio-start-review:visible');
const memoryRow = () => dialog().locator('[data-part="project-memory"]');
const templateRow = () => dialog().locator('[data-part="project-template"]');

function verifyReceipt(record) {
	const receipt = record.projectMemory;
	assert.equal(receipt?.v, 1);
	assert.match(receipt.version, /^[a-f0-9]{64}$/);
	assert.equal(receipt.attempt, record.question?.attempt);
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	assert.equal(attempt?.purpose, 'chat');
	assert.equal(attempt.delegate, undefined);
	assert.equal(attempt.stage, 'response');
	assert.equal(attempt.status, 200);
	assert.equal(attempt.scope.sources[receipt.source], 'included');
	const row = record.sources[receipt.source];
	assert.equal(row.kind, 'projectMemory');
	assert.equal(row.treatment, 'included');
	assert.equal(row.bytes, submittedBytes);
	assert.match(row.storeId, /^[a-f0-9]{64}$/);
	assert.ok(!JSON.stringify(record).includes(tmp));
	assert.equal(record.modelInput?.attempt, receipt.attempt);
	assert.match(record.modelInput.route, /^[a-f0-9]{64}$/);
	assert.match(record.modelInput.parameters, /^[a-f0-9]{64}$/);
	assert.equal(record.toolPolicy?.attempt, receipt.attempt);
	assert.match(record.toolPolicy.rules, /^[a-f0-9]{64}$/);
	assert.match(record.toolPolicy.commands, /^[a-f0-9]{64}$/);
	if (template) {
		assert.equal(record.projectSettings, undefined);
	} else {
		assert.equal(record.projectSettings?.attempt, receipt.attempt);
		assert.equal(record.projectSettings?.present, projectSettings);
		assert.match(record.projectSettings.version, /^[a-f0-9]{64}$/);
		assert.doesNotMatch(JSON.stringify(record.projectSettings), /config\.json|write_file|disabledTools/);
	}
	if (personal) {
		const proof = record.userMemory;
		assert.equal(proof?.v, 1);
		assert.equal(proof.attempt, receipt.attempt);
		assert.equal(attempt.scope.sources[proof.source], 'summary');
		assert.equal(record.sources[proof.source].kind, 'memory');
		assert.equal(record.sources[proof.source].count, 1);
		assert.doesNotMatch(JSON.stringify(record), /PRIVATE_FIXTURE|测试简短说明|UNSENT_MEMORY_BODY/);
		assert.equal(!!record.personalRule, personalRule);
		if (personalRule) {
			const rule = record.personalRule;
			assert.equal(rule.attempt, receipt.attempt);
			assert.deepEqual(JSON.parse(JSON.stringify(record.sources[rule.source])), {
				kind: 'rules', treatment: 'included', bytes: Buffer.byteLength(homeRule.trim()),
			});
			assert.doesNotMatch(JSON.stringify(record), /PRIVATE_RULE|CLAUDE\.md|个人约定/);
		}
	}
	if (template) {
		const proof = record.projectTemplate;
		assert.equal(proof?.v, 1);
		assert.equal(proof.attempt, receipt.attempt);
		assert.match(proof.version, /^[a-f0-9]{64}$/);
		assert.equal(attempt.scope.sources[proof.source], 'included');
		assert.equal(record.sources[proof.source].kind, 'rules');
		assert.equal(record.sources[proof.source].bytes, Buffer.byteLength(templateBlock));
		assert.doesNotMatch(JSON.stringify(record), /模板专用说明|promptTemplate|config\.json/);
	}
}

async function verifyPrivate() {
	const markup = await dialog().innerHTML();
	assert.doesNotMatch(markup, /PRIVATE_RULE|CLAUDE\.md|个人约定/);
	for (const text of [original, revised, question, tmp, '项目 甲', 'parser.ts', 'pnpm', '## Project Memory']) { assert.ok(!markup.includes(text)); }
	assert.doesNotMatch(markup, /PRIVATE_FIXTURE|测试简短说明|测试变更说明|UNSENT_MEMORY_BODY|[0-9a-f]{64}|file:\/\/|studio-project-memory-|模板专用说明|promptTemplate|config\.json/iu);
}

async function verifyReview(state, configState = 'same') {
	await dialog().locator('.studio-start-result').waitFor({ timeout: 25000 });
	await verifyPrivate();
	const states = Object.fromEntries(await dialog().locator('[data-part]:visible').evaluateAll(nodes => nodes.map(el => [el.dataset.part, el.dataset.state])));
	assert.deepEqual(states, {
		repository: 'same', commit: 'same', index: 'same', saved: 'same', identity: 'same', question: 'same',
		...((!before || template) && { 'project-memory': state }),
		...(!before && { 'model-input': configState === 'same' ? 'same' : 'unknown', 'tool-policy': configState === 'same' ? 'same' : 'unknown' }),
		...(!before && { 'built-in-input': configState === 'same' ? 'same' : 'unknown' }),
		...(template && !before && { 'project-template': configState }),
		...(projectSettings && { 'project-settings': configState }),
		...(personal && { 'user-memory': 'ready' }),
		...((!before || personalRule) && { 'personal-rule': configState === 'same' ? 'ready' : 'unknown' }),
		...(!before && configState !== 'same' && { 'root-rule': 'unknown', 'session-rule': 'unknown' }),
	});
	if (before) {
		assert.match(await dialog().locator('.studio-start-context').innerText(), /未核验/);
	} else {
		assert.match(await dialog().innerText(), /项目记忆/);
		const row = await memoryRow().innerText();
		assert.match(row, /当时发送 1 条/);
		assert.match(row, state === 'same' ? /一致/ : state === 'different' ? /已变化/ : state === 'unknown' ? /无法核对/ : /不可用/);
		assert.doesNotMatch(await dialog().innerText(), /项目记忆未核验/);
		assert.equal(await dialog().locator('.studio-start-unverified dt').filter({ hasText: '项目记忆' }).count(), 0);
		if (template) {
			const label = await templateRow().innerText();
			assert.match(await dialog().innerText(), /项目提示模板/);
			assert.match(label, configState === 'same' ? /一致/ : configState === 'different' ? /已变化/ : /不可用/);
		}
		if (projectSettings) { assert.match(await dialog().locator('[data-part=project-settings]').innerText(), /原配置禁用 1 个工具/); }
		assert.equal(await dialog().locator('.studio-start-inspect:visible').count(), Number(!personalRule && state === 'same' && configState === 'same'));
	}
}

async function verifyStopped() {
	await dialog().locator('.studio-start-notice').waitFor();
	assert.equal(await dialog().locator('[data-state], .studio-start-inspect:visible, .studio-start-contents:visible').count(), 0);
	assert.equal(await dialog().locator('.studio-start-contents').textContent(), '');
	await verifyPrivate();
}

async function verifyChanges(root, revision) {
	const refresh = () => dialog().locator('.studio-start-refresh').press('Enter');
	const expand = async () => {
		await dialog().locator('.studio-start-inspect').press('Space');
		await dialog().locator('.studio-start-contents dl').waitFor();
	};
	await expand();
	try {
		await driver.evaluate(d => d.permission(true));
		const denied = dialog().locator('[data-kind="stale"]').filter({ hasText: '没有读取项目文件的权限' });
		await denied.waitFor();
		await verifyStopped();
		await refresh();
		await denied.waitFor();
		await verifyStopped();
		await shot('review-denied');
	} finally { await driver.evaluate(d => d.permission(false)); }
	await verifyStopped();
	await refresh();
	await verifyReview('same');
	assert.equal(await driver.evaluate((d, root) => d.revision(root), root), revision);
	report.checks.push('Revoking file access cleared the expanded comparison. A denied refresh exposed no previous result. Restoring permission still required a new check.');

	await driver.evaluate((d, data) => d.changeMemory(data), { root, before: original, text: competing, independent: true });
	await dialog().locator('.studio-start-inspect').press('Space');
	await verifyStopped();
	await shot('review-independent');
	await driver.evaluate((d, data) => d.changeMemory(data), { root, before: competing, text: original, independent: true });
	await verifyStopped();
	await refresh();
	await verifyReview('same');
	report.checks.push('An independent service changed the same profile without notifying the review. Expanding the old disk action detected the change and stopped.');

	const change = async (before, text, expected, screenshot) => {
		const updated = await driver.evaluate((d, data) => d.changeMemory(data), { root, before, text });
		assert.notEqual(updated, revision);
		await verifyStopped();
		if (text === revised) { await shot('review-stale'); }
		await refresh();
		await verifyReview(expected);
		if (screenshot) { await shot(screenshot); }
		assert.equal(await driver.evaluate((d, root) => d.revision(root), root), updated);
		return updated;
	};
	await expand();
	await change(original, revised, 'different', 'review-edited');
	await change(revised, original, 'same');
	await expand();
	await change(original, undefined, 'unavailable', 'review-deleted');
	const current = await change(undefined, original, 'different', 'review-recreated');
	report.checks.push('Editing or deleting the live entry removed prior disk results. Restoring its text matched across revisions. Recreating the same text after deletion did not match the original entry.');
	return current;
}

async function journal(root) {
	const history = path.join(root, '.ai-studio/history');
	const files = await fs.readdir(history);
	assert.equal(files.length, 1);
	const file = path.join(history, files[0]);
	const content = await fs.readFile(file, 'utf8');
	assert.equal(JSON.parse(content).instruction, question);
	assert.ok(!content.includes(original) && !content.includes(revised));
	assert.doesNotMatch(content, /模板专用说明|promptTemplate/);
	return { name: files[0], content, stamp: (await fs.stat(file, { bigint: true })).mtimeNs };
}

async function verifyConfigChanges(file) {
	await dialog().locator('.studio-start-inspect').press('Space');
	await dialog().locator('.studio-start-contents dl').waitFor();
	const change = async (text, state, screenshot) => {
		if (text === undefined) { await fs.unlink(file); }
		else { await fs.writeFile(file, text); }
		// A changed configuration already shows a notice. Wait for the file
		// event to replace that result, not just for any notice to be visible.
		await dialog().locator('.studio-start-notice[data-kind="stale"]').waitFor();
		await verifyStopped();
		await dialog().locator('.studio-start-refresh').press('Enter');
		await verifyReview(state === 'same' ? 'same' : 'unknown', state);
		await shot(screenshot);
		if (text === undefined) { await assert.rejects(fs.stat(file), { code: 'ENOENT' }); }
		else { assert.equal(await fs.readFile(file, 'utf8'), text); }
	};
	if (projectSettings) {
		await change(config.replace('write_file', 'read_file'), 'different', 'review-tool');
		await change('{', 'unavailable', 'review-invalid');
		await change(undefined, 'unavailable', 'review-removed');
		await change(config, 'same', 'review-restored');
		report.checks.push('Changing the disabled tool or losing the configuration cleared the comparison. Restoring the original bytes allowed review of project memory again.');
		return;
	}
	await change(config.replace('摘要', '要点'), 'different', 'review-edited');
	await change(JSON.stringify({ version: 1 }), 'unavailable', 'review-removed');
	report.checks.push('A same-size template edit cleared expanded disk results. Refresh distinguished a changed source from an absent template and skipped project memory.');
}

async function verifyTemplateLink(pane, file, available) {
	const source = pane.locator('.studio-input-source').filter({ hasText: '项目提示模板' });
	const link = source.locator('button.studio-source-location');
	const previous = await driver.evaluate(d => d.active());
	await link.press('Enter');
	if (available) {
		await page.waitForFunction(([d, path]) => d.active() === path, [driver, workbenchFsPath(file)]);
		await key(mod + '+w');
		await thread().waitFor();
	} else {
		const warning = source.locator('.studio-source-unavailable');
		await warning.waitFor();
		assert.match(await warning.innerText(), /项目提示模板不可用/);
		assert.equal(await link.getAttribute('aria-describedby'), await warning.getAttribute('id'));
		assert.equal(await driver.evaluate(d => d.active()), previous);
		await fs.writeFile(file, config);
		report.checks.push('The inspector opened the original configuration on a match. After removal it announced an unavailable template without navigating.');
	}
}

async function verifyPersonal(theme, startReads) {
	const state = () => driver.evaluate(d => d.personal());
	const row = name => dialog().locator('[data-part="user-memory"][data-state="' + name + '"]');
	const compare = async name => {
		await row('ready').getByRole('button', { name: '核对记忆摘要' }).press('Space');
		await row(name).waitFor();
		assert.ok(await row(name).evaluate(node => node === node.ownerDocument.activeElement));
		assert.match(await row(name).innerText(), /当时发送 1 条/);
		await verifyPrivate();
	};
	assert.deepEqual(await state(), { reads: startReads, watches: 0 });
	await compare('same');
	assert.deepEqual(await state(), { reads: startReads + 1, watches: 1 });
	const checkRule = async status => {
		const target = dialog().locator('[data-part="personal-rule"]');
		await target.getByRole('button', { name: '核对全局规则' }).press('Enter');
		await dialog().locator('[data-part="personal-rule"][data-state="' + status + '"]:focus').waitFor();
		assert.equal(await dialog().locator('.studio-start-inspect:visible').count(), Number(status === 'same'));
		await verifyPrivate();
	};
	if (personalRule) {
		assert.equal(await dialog().locator('.studio-start-inspect:visible').count(), 0);
		await checkRule('same');
		assert.ok(await row('same').isVisible());
		assert.deepEqual(await state(), { reads: startReads + 1, watches: 1 });
	}
	await shot('personal-' + theme);
	if (theme === 'light') { return; }
	await dialog().locator('.studio-start-inspect').press('Enter');
	await dialog().locator('.studio-start-contents dl').waitFor();
	assert.deepEqual(await state(), { reads: startReads + 3, watches: 1 });
	await driver.evaluate(d => d.revise('测试变更说明'));
	await verifyStopped();
	assert.deepEqual(await state(), { reads: startReads + 3, watches: 0 });
	await dialog().locator('.studio-start-refresh').press('Enter');
	await verifyReview('same');
	assert.deepEqual(await state(), { reads: startReads + 3, watches: 0 });
	await compare('different');
	assert.equal(await dialog().locator('.studio-start-inspect:visible').count(), 0);
	assert.deepEqual(await state(), { reads: startReads + 4, watches: 1 });
	await shot('personal-different');
	if (personalRule) {
		await dialog().locator('.studio-start-refresh').press('Enter');
		await verifyReview('same');
		await checkRule('same');
		await dialog().locator('.studio-start-inspect').press('Enter');
		await dialog().locator('.studio-start-contents dl').waitFor();
		await fs.writeFile(homeFile, homeRule.replace('  \r\n', ' \t\r\n'));
		await verifyStopped();
		await dialog().locator('.studio-start-refresh').press('Enter');
		await verifyReview('same');
		await checkRule('different');
		await shot('personal-rule-changed');
		await fs.unlink(homeFile);
		await dialog().locator('[data-kind="source"]').waitFor();
		await verifyStopped();
		await dialog().locator('.studio-start-refresh').press('Enter');
		await verifyReview('same');
		await checkRule('unavailable');
		await shot('personal-rule-missing');
		assert.deepEqual(await state(), { reads: startReads + 4, watches: 0 });
		report.checks.push('A personal rule required its own action. Whitespace changes and deletion retired the active result and did not reopen memory.');
	}
}

async function exerciseReview() {
	const root = folders[0].path;
	const file = path.join(root, '.ai-studio/config.json');
	if (template || projectSettings) {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, config);
	}
	const verifyRepository = await createRepository(root);
	await start(root);
	let revision = await driver.evaluate((d, data) => d.changeMemory(data), { root, text: original });
	const reply = '已核对本轮的项目约定。';
	const record = await send('review', question, { convention: original, reply });
	if (!before) { verifyReceipt(record); }
	const answer = () => thread().locator('.interactive-response').filter({ hasText: reply });
	const session = () => page.locator('.studio-session-row').filter({ hasText: question });
	const id = await session().getAttribute('data-session');
	assert.ok(id);
	for (const theme of ['light', 'dark']) {
		if (theme === 'dark') {
			if (!singleWindow) {
				await driver.dispose();
				await app.close();
				await start(root);
				await session().click({ timeout: 45000 });
				await answer().waitFor();
				assert.equal(await session().getAttribute('data-session'), id);
			}
			await driver.evaluate(d => d.theme('Default Dark Modern'));
		}
		await page.locator('.monaco-workbench.studio-' + theme).waitFor();
		const pane = page.locator('.studio-inspector:visible');
		if (!await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
		if (!singleWindow || theme === 'light') {
			await pane.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
		}
		await pane.locator('.studio-input-source').filter({ hasText: '项目记忆' }).waitFor();
		const savedJournal = await journal(root);
		const startReads = personal ? await driver.evaluate(d => d.personal().reads) : 0;
		if (personal) { assert.equal(startReads, theme === 'light' ? 0 : 1); }
		const requests = [];
		const observe = request => { if (/^https?:/.test(request.url())) { requests.push(request.method()); } };
		page.on('request', observe);
		await pane.locator('button.studio-turn-review').press('Enter');
		await verifyReview('same');
		for (const [width, height] of [[1250, 800], [600, 440]]) {
			await resize(width, height);
			const row = personal ? dialog().locator('[data-part="user-memory"]') : before ? dialog().locator('.studio-start-context') : template ? templateRow() : memoryRow();
			if (!before) {
				report.appearance ??= {};
				report.appearance[theme + '-' + width] = await reviewAppearance(dialog(), [
					'h2', '.studio-start-refresh', '.studio-start-question', 'dt', '[data-part=project-memory] small',
					'[data-part=project-memory] span', 'footer',
					...(personalRule ? ['[data-part=personal-rule] small', '.studio-start-check-personal-rule'] : ['.studio-start-inspect', '.studio-start-inspect small']),
					...(template ? ['[data-part=project-template] small', '[data-part=project-template] span'] : []),
					...(projectSettings ? ['[data-part=project-settings] small', '[data-part=project-settings] span'] : []),
					...(personal ? ['[data-part=user-memory] small', '.studio-start-check-memory'] : []),
				]);
			}
			await row.scrollIntoViewIfNeeded();
			await shot('review-' + theme + '-' + width);
			assert.ok(await row.evaluate(row => {
				const dialog = row.closest('dialog');
				const box = dialog.getBoundingClientRect(), rect = row.getBoundingClientRect();
				return dialog.scrollWidth <= dialog.clientWidth + 1 && box.top >= 0 && box.bottom <= innerHeight + 1
					&& rect.height > 0 && rect.top >= box.top && rect.bottom <= box.bottom + 1 && row.scrollWidth <= row.clientWidth + 1;
			}), 'The project input status should fit in the dialog at ' + width);
		}
		await resize(1250, 800);
		if (!singleWindow && !before && theme === 'light' && process.platform === 'darwin') {
			await checkDiskReviewAtZoom({ app, page, evidence: output, report }, dialog(), 'review-contrast.png');
			report.checks.push('At 200% zoom and high contrast, keyboard focus stayed visible while expanding and collapsing the disk comparison.');
		}
		if (template || projectSettings) { assert.equal(await fs.readFile(file, 'utf8'), config); }
		if (personal) { await verifyPersonal(theme, startReads); }
		else if (!before && theme === 'dark') {
			if (template || projectSettings) { await verifyConfigChanges(file); }
			else { revision = await verifyChanges(root, revision); }
		}
		await key('Escape');
		await dialog().waitFor({ state: 'hidden' });
		if (personal) { assert.equal(await driver.evaluate(d => d.personal().watches), 0); }
		await answer().waitFor();
		if (template && !before) { await verifyTemplateLink(pane, file, theme === 'light'); }
		page.off('request', observe);
		assert.deepEqual(requests, []);
		// The session serializer omits optional properties set to undefined.
		assert.deepEqual(JSON.parse(JSON.stringify(await driver.evaluate(d => d.turn()))), JSON.parse(JSON.stringify(record)));
		assert.equal(await driver.evaluate((d, root) => d.revision(root), root), revision);
		assert.deepEqual(await journal(root), savedJournal);
		await verifyRepository();
	}
	assert.equal(report.requests.length, 1);
	report.checks.push(projectSettings ? 'One desktop session and one request. Both themes used the same window. The tracked file, Git index and journal stayed unchanged.' : personal
		? 'One desktop session and one loopback request. Summary reads required an explicit action. A change invalidated the open comparison and closing released the watch.'
		: 'One convention was sent once. The original answer and receipt survived restart. Review made no HTTP requests and left HEAD, index, worktree list, tracked file and local session journal untouched.');
}

async function exercise() {
	await start(workspace);
	await saveOriginal();
	await send('first', question, { pick: '甲', convention: original, reply: source + outside });
	const pane = page.locator('.studio-inspector:visible');
	if (!await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await pane.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const row = pane.locator('.studio-input-source').filter({ hasText: '项目记忆' });
	const manage = row.getByRole('button', { name: '管理当前记忆' });
	await manage.waitFor();
	await shot('source');
	await manage.click();
	await memory('project').filter({ hasText: '甲' }).waitFor();
	await checkEntry(original);
	await closeSettings();
	if (await pane.isVisible()) { await pane.locator('.studio-inspector-close').click(); }
	report.checks.push('With no project config or rules, memory alone required a project choice before sending. The inspector opened A directly without storing its text in the receipt');
	await send('quoted', linked, { quoted: question, pick: '甲', convention: original });
	await send('nested', '读取 甲/src/parser.ts', { quoted: linked, convention: original });
	await send('excerpt', '打开 甲/src/parser.ts', { quoted: question, excerpt: true, convention: original });
	report.checks.push('An explicit request to remember with an attached session exposed no proposal tool. Nested whole references arrived once and a selected excerpt withheld adjacent text');
	await send('other', '读取 乙/src/parser.ts');
	report.checks.push('Only the explicitly linked session supplied the prior answer. Project B received neither its text nor A’s memory');
	await app.close();
	await start(folders[0].path);
	await send('restart', '项目构建约定是什么？', { convention: original });
	await editOriginal();
	await send('revised', '如何生成桌面端包？', { convention: revised });
	report.checks.push('A reopened by itself recalled the original once. A competing service write prompted a refresh that retained the draft. The next session received only the explicit revision');
	await removeRevised();
	await send('deleted', '检查当前项目约定。');
	report.checks.push('After confirmation and removal a new session received neither the original nor either revision');
	await send('decline', remember, { decision: 'decline' });
	await send('declined', '刚才建议的约定已保存吗？');
	await send('accept', remember, { decision: 'accept' });
	await send('accepted', '项目使用哪个构建脚本？', { convention: candidate });
	await settings();
	await checkEntry(candidate, /来源会话/);
	await shot('approved');
	await closeSettings();
	report.checks.push('Declining the proposal by default saved nothing. Explicit approval persisted one convention with a session source and affected only a later request');
	await app.close();
	const settingsFile = path.join(profile, 'User/settings.json');
	const config = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
	await fs.writeFile(settingsFile, JSON.stringify({ ...config, 'security.workspace.trust.enabled': true }));
	const restricted = path.join(tmp, '未信任.code-workspace');
	await fs.writeFile(restricted, JSON.stringify({ folders: [folders[0]] }));
	await start(restricted, false);
	await send('restricted', linked, { restricted: true });
	await driver.evaluate(d => d.settings());
	await memory('open').waitFor();
	assert.ok(await memory('open').isDisabled());
	assert.ok(!(await section().innerText()).includes(candidate));
	await shot('restricted');
	report.checks.push('The same profile and root in a restricted workspace exposed neither saved text nor the proposal tool and disabled memory management');
}

try {
	await setup();
	if (review) { await exerciseReview(); } else { await exercise(); }
	if (failure) { throw failure; }
	assert.equal(report.pageErrors, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	if (app && page) { await shot('error').catch(() => {}); }
	throw failure ?? error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
}
