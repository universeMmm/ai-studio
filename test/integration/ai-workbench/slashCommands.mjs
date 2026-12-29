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
import { reviewAppearance } from './reviewAppearance.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-slash-')));
const folders = ['甲', '乙'].map(name => ({ name, path: path.join(tmp, '项目 ' + name) }));
const workspace = path.join(tmp, '命令示例.code-workspace');
const file = 'src/a b.ts';
const before = process.argv.includes('--review-before');
const review = before || process.argv.includes('--review');
const output = path.resolve('.build/ai-slash-commands' + (review ? '-review' : '') + (before ? '-before' : ''));
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const args = '"src/a b.ts"  $& $1 $ARGUMENTS';
const projectInput = '/project:review ' + args;
const userCommands = {
	review: { prompt: 'CMD_USER[$ARGUMENTS]', description: '检查代码规范' },
	compareparts: { prompt: 'CMD_PARTS[$1][$2]', arguments: 'split', description: '比较两个文件' },
	clear: { prompt: 'CMD_CLEAR[$ARGUMENTS]', description: '检查清理逻辑' },
	unused: { prompt: 'CMD_UNUSED', description: '检查未引用代码' },
};
const report = {
	platform: process.platform, arch: process.arch, passed: false, pageErrors: 0,
	fixture: review ? 'Temporary Git project and one isolated profile across restart. Real keyboard, local loopback completions.'
		: 'Local desktop, two temporary projects and two isolated trust profiles. Synthetic loopback completions with real keyboard, picker, editor and attachments.',
	requests: [], checks: [], screenshots: [],
};
let app, page, driver, win, failure, pending;
const thread = () => page.locator('.studio-thread:visible');
const key = name => page.keyboard.press(name);
const suggest = () => page.locator('.suggest-widget:visible');
const quick = () => page.locator('.quick-input-widget:visible');
const notice = () => page.locator('.studio-slash-notice:visible');
const latest = () => driver.evaluate(d => d.request());
const draft = text => page.waitForFunction(([d, text]) => d.input() === text, [driver, text]);
const reply = name => '已核对 · ' + name;

function checkRequest({ model, messages, tools = [] }) {
	const expected = pending;
	pending = undefined;
	assert.ok(expected, 'Unexpected or repeated model request');
	const { name, root, value, attachment, history } = expected;
	const names = tools.map(tool => tool.function.name);
	report.requests.push({ name, root, model, write: names.includes('write_file') });
	assert.equal(model, root === 'A' ? 'local-review' : 'local-main');
	assert.ok(!names.includes('web_fetch'), 'User denial must remain in effect');
	assert.equal(names.includes('write_file'), root !== 'A');
	if (root === 'A') { assert.ok(!names.includes('run_command')); }
	const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
	assert.equal(system.includes('PROJECT_A_ONLY'), root === 'A');
	assert.equal(system.includes('PROJECT_B_ONLY'), root === 'B');
	const userIndex = messages.findLastIndex(m => m.role === 'user');
	assert.ok(userIndex >= 0);
	assert.doesNotMatch(JSON.stringify(messages.slice(0, userIndex)), /CMD_(?:PROJECT|USER|PARTS|CLEAR|UNUSED)|User-Defined Slash Commands|\/reveiw|CANCELLED_DRAFT/);
	if (history) {
		assert.ok(messages.slice(0, userIndex).some(m => m.role === 'user' && m.content === history), 'Previous user message should retain the raw command');
	}
	const current = messages[userIndex].content;
	if (attachment) {
		assert.ok(current.startsWith(value + '\n\n'));
		assert.equal(current.split('ATTACHED_B_ONLY').length - 1, 1);
		assert.equal(current.split('CMD_PROJECT_B').length - 1, 1);
		assert.doesNotMatch(current, /CMD_(?:PROJECT_A|USER|UNUSED)/);
	} else {
		assert.equal(current, value);
	}
	return { content: reply(name) };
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
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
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
	await fs.writeFile(workspace, JSON.stringify({ folders }));
	for (const [index, folder] of folders.entries()) {
		const tag = index === 0 ? 'A' : 'B';
		await fs.mkdir(path.join(folder.path, 'src'), { recursive: true });
		await fs.mkdir(path.join(folder.path, '.ai-studio'));
		await fs.writeFile(path.join(folder.path, file), 'export const ATTACHED_' + tag + '_ONLY = true;\n');
		await fs.writeFile(path.join(folder.path, '.ai-studio', 'config.json'), JSON.stringify({
			version: 1, promptTemplate: 'PROJECT_' + tag + '_ONLY',
			...(!index && { preferredModelId: 'local-review', disabledTools: ['run_command', 'write_file'] }),
			slashCommands: { review: { prompt: 'CMD_PROJECT_' + tag + '[$ARGUMENTS]', description: '检查项目约定' } },
		}));
	}
}

async function start(trusted, resume = false) {
	const profile = path.join(tmp, trusted ? 'user' : 'restricted');
	const origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { endpoint, provider: 'openai' };
	const model = { modelId: 'local-main', apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Main', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'ai.toolPermissions': { web_fetch: 'deny' }, 'ai.slashCommands': userCommands,
		'security.workspace.trust.enabled': !trusted, 'security.workspace.trust.startupPrompt': 'never',
		'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'window.autoDetectColorScheme': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': trusted ? 'Default Light Modern' : 'Default Dark Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Main', settings: { Main: model } },
		{ vendor: 'ai-studio', name: 'Review', settings: { Review: { ...model, modelId: 'local-review', contextWindowTokens: 32000 } } },
	]));
	app = await launchDesktop(review ? folders[0].path : workspace, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => { report.pageErrors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await win.evaluate(w => { w.setContentSize(1250, 800); w.show(); w.focus(); });
	await page.bringToFront();
	if (resume) { await thread().waitFor({ timeout: 30000 }); }
	else { await thread().locator('.studio-welcome h1:visible').waitFor({ timeout: 30000 }); }
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Main' }).waitFor({ timeout: 20000 });
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IWorkspaceTrustManagementService }, { IConfigurationService },
			{ ILanguageFeaturesService }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/workspace/common/workspaceTrust',
			'platform/configuration/common/configuration', 'editor/common/services/languageFeatures', 'base/common/uri',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const trust = a.get(IWorkspaceTrustManagementService), configuration = a.get(IConfigurationService);
			const widgets = a.get(IChatWidgetService), completions = a.get(ILanguageFeaturesService).completionProvider;
			const widget = () => widgets.lastFocusedWidget;
			const latest = () => widget()?.viewModel?.model.getRequests().at(-1);
			return {
				trust: () => trust.isWorkspaceTrusted(),
				ready: () => completions.all(widget().inputEditor.getModel()).some(provider => provider._debugDisplayName === 'studioSlashCommands'),
				theme: name => configuration.updateValue('workbench.colorTheme', name),
				commands: value => configuration.updateValue('ai.slashCommands', value),
				session: () => widget()?.viewModel?.sessionResource.toString(),
				input: () => widget()?.getInput(),
				request: () => latest()?.id,
				pending: () => widget().viewModel.model.getPendingRequests().length,
				submitTwice: () => {
					const current = widget();
					void current.acceptInput();
					void current.acceptInput();
				},
				complete: previous => latest()?.id !== previous && !!latest()?.response?.isComplete,
				record: () => latest()?.response?.result?.metadata?.studioInput,
				attach: file => widget().attachmentModel.addFile(URI.file(file)),
				attachments: () => widget().attachmentModel.attachments.map(item => item.id),
			};
		});
	});
	assert.equal(await driver.evaluate(d => d.trust()), trusted);
	await focusInput();
	await page.waitForFunction(d => d.ready(), driver, { timeout: 30000 });
}

async function shot(name) {
	await page.screenshot({ path: path.join(output, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function focusInput() {
	await key(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
}

async function replace(text) {
	await focusInput();
	await key(mod + '+a');
	if (text) { await page.keyboard.insertText(text); }
	else { await key('Backspace'); }
	await draft(text);
	await notice().waitFor({ state: 'hidden' });
}

// Traverse all virtualized rows by keyboard. The initial selection and order
// can vary with built-in extensions and the editor's completion history.
async function candidates(trusted) {
	await key('/');
	await draft('/');
	const row = suggest().locator('.monaco-list-row.focused');
	await row.waitFor();
	const labels = new Map();
	const target = trusted ? '/project:review' : '/user:review';
	for (let index = 0; index < 150; index++) {
		const [label, detail] = await row.evaluate(el => [el.querySelector('.label-name').textContent, el.textContent]);
		if (labels.has(label) && label === target && ['/clear', '/user:clear', '/user:review'].every(key => labels.has(key))) { break; }
		labels.set(label, detail);
		await key('ArrowDown');
		await page.waitForFunction(previous => {
			const node = document.querySelector('.suggest-widget.visible .monaco-list-row.focused .label-name');
			return node && node.textContent !== previous;
		}, label);
	}
	assert.match(labels.get('/clear') ?? '', /内置/);
	assert.match(labels.get('/user:clear') ?? '', /用户/);
	assert.match(labels.get('/user:review') ?? '', /用户.*检查代码规范/);
	if (trusted) { assert.match(labels.get('/project:review') ?? '', /项目/); }
	else { assert.ok(![...labels.keys()].some(label => label.startsWith('/project:'))); }
	assert.equal(await row.locator('.label-name').textContent(), target);
	assert.ok(await suggest().evaluate(el => {
		const menu = el.getBoundingClientRect();
		const bar = document.querySelector('.part.titlebar')?.getBoundingClientRect();
		return menu.top >= (bar?.bottom ?? 0) && menu.bottom <= innerHeight && menu.left >= 0 && menu.right <= innerWidth;
	}), 'Suggestions must not overlap window controls or leave the viewport');
}

async function send(next, pick = 'A', trigger = 'Enter') {
	const previous = await latest();
	const count = report.requests.length;
	pending = next;
	if (trigger === 'double') { await driver.evaluate(d => d.submitTwice()); }
	else { await key(trigger); }
	if (pick) {
		await quick().getByText('选择本轮项目', { exact: false }).waitFor();
		assert.equal(report.requests.length, count);
		if (pick === 'B') { await key('ArrowDown'); }
		await key('Enter');
	}
	await page.waitForFunction(([d, id]) => d.complete(id), [driver, previous], { timeout: 25000 });
	if (failure) { throw failure; }
	assert.equal(report.requests.length, count + 1);
	assert.equal(await driver.evaluate(d => d.pending()), 0);
	await thread().getByText(reply(next.name), { exact: false }).last().waitFor();
	const record = await driver.evaluate(d => d.record());
	assert.ok(record);
	assert.doesNotMatch(JSON.stringify(record), /CMD_|ATTACHED_|PROJECT_[AB]_ONLY/);
	return record;
}

async function reject(text, pattern, alternatives) {
	await replace(text);
	const previous = await latest();
	const count = report.requests.length;
	const attached = await driver.evaluate(d => d.attachments());
	await key('Enter');
	await notice().filter({ hasText: pattern }).waitFor();
	assert.equal(await notice().getAttribute('role'), 'alert');
	for (const label of alternatives) { assert.ok((await notice().innerText()).includes(label), label); }
	await draft(text);
	assert.deepEqual(await driver.evaluate(d => d.attachments()), attached);
	assert.equal(await latest(), previous);
	assert.equal(report.requests.length, count);
	assert.equal(await quick().count(), 0);
}

async function exerciseReview() {
	const root = folders[0].path;
	const git = (...args) => execFileSync('/usr/bin/git', ['--no-optional-locks', ...args], {
		cwd: root, encoding: 'utf8', timeout: 5000,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
	}).trim();
	git('init', '--quiet', '--template=', '--initial-branch=main');
	git('add', '--', file);
	git('commit', '--quiet', '-m', 'fixture');
	const snapshot = async () => ({
		index: await fs.readFile(path.join(root, '.git/index')), head: git('rev-parse', 'HEAD'), trees: git('worktree', 'list', '--porcelain'),
		text: await fs.readFile(path.join(root, file)), stamp: (await fs.stat(path.join(root, file), { bigint: true })).mtimeNs,
	});
	const saved = await snapshot();
	const config = path.join(root, '.ai-studio/config.json');
	const original = await fs.readFile(config, 'utf8');
	await start(true);
	const dialog = () => page.locator('dialog.studio-start-review:visible');
	const pane = () => page.locator('.studio-inspector:visible');
	const inspect = () => dialog().locator('.studio-start-inspect:visible');
	const open = async origin => {
		if (!await pane().isVisible()) { await page.locator('.studio-review:visible').click(); }
		await pane().locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
		await pane().locator('.studio-input-source').filter({ hasText: origin === 'project' ? '项目命令' : '用户命令' }).waitFor();
		await pane().locator('button.studio-turn-review').press('Enter');
	};
	const verify = async (origin, state, label) => {
		await dialog().locator('.studio-start-result').waitFor({ timeout: 25000 });
		const states = Object.fromEntries(await dialog().locator('[data-part]').evaluateAll(nodes => nodes.map(n => [n.dataset.part, n.dataset.state])));
		assert.equal(states.repository, 'same');
		if (!before) {
			assert.equal(states.question, 'same');
			assert.equal(await dialog().locator('[data-part=question]').innerText(), '命令原文与记录一致');
			assert.equal(states['slash-command'], state);
			assert.equal(await inspect().count(), Number(state === 'same'));
			assert.match(await dialog().innerText(), origin === 'project' ? /项目命令/ : /用户命令/);
			const row = dialog().locator('[data-part=slash-command]');
			const onlyDefinition = origin === 'user' && state === 'different';
			assert.equal(await row.locator('small').innerText(), onlyDefinition ? '命令定义'
				: state === 'different' ? '命令版本或展开文本' : '定义与展开文本');
			assert.equal((await dialog().innerText()).includes('本次展开的文本与发送记录一致'), onlyDefinition);
			await row.scrollIntoViewIfNeeded();
			assert.ok(await row.evaluate(n => n.scrollWidth <= n.clientWidth + 1 && n.closest('dialog').scrollWidth <= n.closest('dialog').clientWidth + 1));
			if (state === 'same') {
				report.appearance ??= {};
				report.appearance[label] = await reviewAppearance(dialog(), [
					'h2', '.studio-start-question', 'dt', '[data-part=slash-command] small', '[data-part=slash-command] span', '.studio-start-inspect', 'footer',
				]);
			}
		}
		assert.doesNotMatch(await dialog().innerHTML(), /[0-9a-f]{64}|file:\/\/|studio-slash-|CMD_|PROJECT_A_ONLY|src\/a b|\$ARGUMENTS|\/project:review/);
		await shot(label);
	};
	const edit = async (origin, change, state) => {
		await change();
		await dialog().locator('.studio-start-notice:is([data-kind=stale],[data-kind=source])').waitFor();
		assert.equal(await dialog().locator('[data-state], .studio-start-inspect:visible, .studio-start-contents:visible').count(), 0);
		assert.equal(await dialog().locator('.studio-start-contents').textContent(), '');
		await dialog().locator('.studio-start-refresh').press('Enter');
		await verify(origin, state, origin + '-' + state);
	};
	const submit = async (origin, raw, value) => {
		await replace(raw);
		const data = await send({ name: origin, root: 'A', value }, false);
		if (before) { return; }
		assert.equal(data.question?.v, 2);
		assert.equal(data.question.slash.origin, origin);
		assert.equal(data.question.slash.bytes, Buffer.byteLength(value));
		assert.match(data.question.slash.version, /^[a-f0-9]{64}$/);
		assert.equal(data.attempts.find(item => item.sequence === data.question.attempt)?.status, 200);
		assert.doesNotMatch(JSON.stringify(data), /studio-slash-|src\/a b|\$ARGUMENTS|\/project:review/);
		return data.question;
	};
	const first = await submit('project', projectInput, 'CMD_PROJECT_A[' + args + ']');
	await open('project');
	await verify('project', 'same', 'project-light');
	if (before) { return; }
	await key('Escape');
	const session = await driver.evaluate(d => d.session());
	await driver.dispose();
	await app.close();
	await start(true, true);
	if (await driver.evaluate(d => d.session()) !== session) {
		await page.locator('.studio-session-row').filter({ hasText: 'review' }).first().click({ timeout: 45000 });
	}
	await thread().getByText(reply('project'), { exact: false }).last().waitFor();
	assert.equal(await driver.evaluate(d => d.session()), session);
	assert.deepEqual(await driver.evaluate(d => d.record().question), first);
	await driver.evaluate(d => d.theme('Default Dark Modern'));
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await open('project');
	await win.evaluate(w => w.setContentSize(600, 440));
	await page.waitForFunction(() => Math.abs(innerWidth - 600) <= 1 && Math.abs(innerHeight - 440) <= 1);
	await verify('project', 'same', 'project-dark-600');
	await inspect().press('Enter');
	await dialog().locator('.studio-start-contents dl').waitFor();
	await edit('project', () => fs.writeFile(config, original.replace('CMD_PROJECT_A', 'CMD_PROJECT_B')), 'different');
	const removed = JSON.parse(original);
	delete removed.slashCommands;
	await edit('project', () => fs.writeFile(config, JSON.stringify(removed)), 'unavailable');
	await key('Escape');
	await pane().locator('.studio-inspector-close').click();
	await fs.writeFile(config, original);
	report.checks.push('Reopened the exact command after restart. Equal-size edits and removal invalidated the expanded result and prevented inspection without a new request.');
	await win.evaluate(w => w.setContentSize(1250, 800));
	await page.waitForFunction(() => Math.abs(innerWidth - 1250) <= 1 && Math.abs(innerHeight - 800) <= 1);
	await page.locator('.studio-new-button:visible').click();
	await thread().locator('.studio-welcome h1:visible').waitFor();
	await submit('user', '/user:compareparts "src/a b.ts" 第二项', 'CMD_PARTS[src/a b.ts][第二项]');
	await open('user');
	await verify('user', 'same', 'user-dark');
	await edit('user', () => driver.evaluate((d, value) => d.commands(value), {
		...userCommands, compareparts: { ...userCommands.compareparts, description: '更新说明' },
	}), 'different');
	await key('Escape');
	report.checks.push('The user command expanded split arguments once. Changing only the selected definition invalidated the earlier result even when the expansion stayed equal.');
	assert.equal(report.requests.length, 2);
	assert.deepEqual(await snapshot(), saved);
	assert.equal(await fs.readFile(config, 'utf8'), original);
	report.checks.push('Two loopback requests. Review left the tracked file, index, HEAD and worktree list unchanged.');
}

async function exercise() {
	await start(true);
	const first = await latest();
	await candidates(true);
	await shot('candidates-light-1250');
	await key('Enter');
	await suggest().waitFor({ state: 'hidden' });
	await draft('/project:review ');
	assert.equal(await latest(), first);
	assert.equal(report.requests.length, 0);
	assert.equal(await quick().count(), 0);
	await page.keyboard.insertText(args);
	await draft(projectInput);
	const record = await send({ name: '项目甲', root: 'A', value: 'CMD_PROJECT_A[' + args + ']' });
	assert.equal(record.project.source, 'project');
	assert.equal(record.project.disabled, 2);
	assert.equal(record.attempts[0].budget.contextTokens, 32000);
	assert.equal(record.sources.filter(source => source.kind === 'commands').length, 1);
	await page.locator('.studio-review:visible').click();
	const pane = page.locator('.studio-inspector:visible');
	await pane.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const source = pane.locator('.studio-input-source').filter({ hasText: '项目命令' });
	await source.getByText('已应用').waitFor();
	await pane.locator('.studio-input-source').filter({ hasText: '本轮提问' }).getByText('已展开').waitFor();
	const details = source.locator('.studio-input-command');
	await details.locator('summary').filter({ hasText: '/project:review' }).focus();
	await key('Enter');
	await details.locator('pre:visible').waitFor();
	assert.equal(await details.locator('pre').textContent(), args);
	await shot('arguments');
	await pane.locator('.studio-input-attempt summary').first().click();
	const scope = pane.locator('.studio-request-sources:visible').first();
	assert.match(await scope.textContent(), /本轮提问已展开.*\/project:review已应用/);
	await pane.locator('.studio-inspector-close').click();
	await pane.waitFor({ state: 'hidden' });
	report.checks.push('The input inspector identified the project command and disclosed the original arguments by keyboard without storing a template in input metadata');
	report.checks.push('Slash alone exposed both sources and the built-in clear. Enter selected without submission. The next Enter sent one expansion with exact quotes, spaces and dollar sequences under A model and permissions');

	await replace('/user:review');
	await send({ name: '空参数', root: 'A', value: 'CMD_USER[]', history: projectInput });
	await reject('/compareparts "src/a b.ts', /引号/, []);
	await replace('/compareparts "src/a b.ts" second.ts');
	await send({ name: '分隔参数', root: 'A', value: 'CMD_PARTS[src/a b.ts][second.ts]', history: '/user:review' });
	report.checks.push('Unexpanded history, empty arguments and a unique bare command with quoted positional arguments were preserved. An incomplete quote kept the draft');

	await driver.evaluate(d => d.theme('Default Dark Modern'));
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await win.evaluate(w => w.setContentSize(600, 440));
	await page.waitForFunction(() => Math.abs(innerWidth - 600) <= 1 && Math.abs(innerHeight - 440) <= 1);
	await focusInput();
	await candidates(true);
	await shot('candidates-dark-600');
	await key('Escape');
	await suggest().waitFor({ state: 'hidden' });
	await draft('/');
	const plain = '保留正文中的 /review 和 /tmp/folder';
	await replace(plain);
	await send({ name: '普通文本', root: 'A', value: plain });
	const literal = '\\/review 作为原文发送';
	await replace(literal);
	await send({ name: '转义', root: 'A', value: literal });
	const absolute = '/clear/file.ts';
	await replace(absolute);
	await send({ name: '普通路径', root: 'A', value: absolute });
	report.checks.push('Escape dismissed the narrow dark completion menu. Ordinary text and an escaped slash reached the model literally');

	await focusInput();
	await driver.evaluate((d, file) => d.attach(file), path.join(folders[1].path, file));
	const chip = thread().locator('.interactive-input-part .studio-attachment-card:visible');
	await chip.waitFor();
	assert.equal((await driver.evaluate(d => d.attachments())).length, 1);
	const alternatives = ['/project:review', '/user:review'];
	await reject('/reveiw 保留草稿', /未知命令/, alternatives);
	await chip.waitFor();
	assert.ok(await notice().evaluate(el => {
		const rect = el.getBoundingClientRect();
		return rect.left >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
	}));
	await shot('typo-dark-600');
	await key('Enter');
	await notice().waitFor();
	await notice().getByRole('button', { name: '作为文本' }).click();
	await draft('\\/reveiw 保留草稿');
	await notice().waitFor({ state: 'hidden' });
	await reject('/review 保留草稿', /请选择来源/, alternatives);
	await chip.waitFor();
	await shot('ambiguous-dark-600');
	await notice().getByRole('button', { name: '/project:review' }).click();
	await draft('/project:review 保留草稿');
	await notice().waitFor({ state: 'hidden' });
	await chip.waitFor();
	await send({ name: '项目乙', root: 'B', value: 'CMD_PROJECT_B[保留草稿]', attachment: true }, false);
	await chip.waitFor({ state: 'hidden' });
	report.checks.push('Unknown and ambiguous command warnings preserved the exact text and attached file without a request. Correcting the command selected B through that attachment and sent its contents once');

	await win.evaluate(w => w.setContentSize(1250, 800));
	const count = report.requests.length;
	const cancelled = '/project:review CANCELLED_DRAFT';
	await replace(cancelled);
	await key('Enter');
	await quick().getByText('选择本轮项目', { exact: false }).waitFor();
	await shot('choose-project');
	await key('Escape');
	await quick().waitFor({ state: 'hidden' });
	await draft(cancelled);
	assert.equal(report.requests.length, count);
	report.checks.push('Cancelling the multi-root picker restored the command and made no model request');

	// Change the selected template after submission but before the root is known.
	const revised = '/project:review 检查新约定';
	await replace(revised);
	await key('Enter');
	await quick().getByText('选择本轮项目', { exact: false }).waitFor();
	const configPath = path.join(folders[0].path, '.ai-studio', 'config.json');
	const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
	config.slashCommands.review.prompt = 'CMD_PROJECT_REVISED[$ARGUMENTS]';
	await fs.writeFile(configPath, JSON.stringify(config));
	await key('Enter');
	await quick().waitFor({ state: 'hidden' });
	await thread().getByText(/命令已变更/).last().waitFor();
	await draft(revised);
	assert.equal(report.requests.length, count);
	await shot('changed-template');
	await focusInput();
	await send({ name: '重新提交', root: 'A', value: 'CMD_PROJECT_REVISED[检查新约定]' });
	report.checks.push('A project template changed during the root picker could not execute until a second explicit submission');

	await replace('/user:clear 预览');
	await send({ name: '同名用户命令', root: 'A', value: 'CMD_CLEAR[预览]' });
	await focusInput();
	await candidates(true);
	await key('Enter');
	await draft('/project:review ');
	await page.keyboard.insertText('STALE_PICK');
	config.slashCommands.review.prompt = 'CMD_PROJECT_CHANGED_AGAIN[$ARGUMENTS]';
	await fs.writeFile(configPath, JSON.stringify(config));
	const beforeChange = await latest();
	await key('Enter');
	await notice().filter({ hasText: /命令已变更/ }).waitFor();
	await draft('/project:review STALE_PICK');
	assert.equal(await latest(), beforeChange);
	assert.equal(await quick().count(), 0);
	report.checks.push('Editing arguments retained the version chosen in autocomplete. A subsequent template change before submission kept the draft without dispatch');
	const session = await driver.evaluate(d => d.session());
	await replace('/clear');
	await key('Enter');
	await page.waitForFunction(([d, previous]) => d.session() && d.session() !== previous, [driver, session]);
	await thread().locator('.studio-welcome h1:visible').waitFor();
	assert.equal(report.requests.length, count + 2);
	report.checks.push('The qualified user clear expanded once. The built-in clear started a new session without a model request');

	await replace('/user:review CHECK_ONCE');
	await send({ name: '重复提交', root: 'B', value: 'CMD_USER[CHECK_ONCE]' }, 'B', 'double');
	const beforeShortcut = await driver.evaluate(d => d.session());
	await replace('/reveiw SHORTCUT_DRAFT');
	await key(mod + '+Shift+Enter');
	await notice().filter({ hasText: '未知命令' }).waitFor();
	assert.equal(await driver.evaluate(d => d.session()), beforeShortcut);
	await draft('/reveiw SHORTCUT_DRAFT');
	assert.equal(report.requests.length, count + 3);
	await replace('/user:review SHORTCUT_SUBMIT');
	await send({ name: '新会话', root: 'A', value: 'CMD_USER[SHORTCUT_SUBMIT]' }, 'A', mod + '+Shift+Enter');
	assert.notEqual(await driver.evaluate(d => d.session()), beforeShortcut);
	report.checks.push('Two simultaneous composer submits created one request and no queued copy. Send to New Chat kept an invalid draft in place and ran the valid command in a fresh session');

	await app.close();
	app = undefined;
	await start(false);
	await candidates(false);
	await shot('restricted-candidates');
	await key('Escape');
	await suggest().waitFor({ state: 'hidden' });
	await reject('/project:review 检查项目', /未知命令/, ['/user:review']);
	await replace('/review 只用用户模板');
	const restricted = await send({ name: '受限工作区', value: 'CMD_USER[只用用户模板]' }, false);
	assert.equal(restricted.project, undefined);
	report.checks.push('A real restricted window hid project candidates and rejected explicit project commands. The user command remained available under the original model');
}

try {
	await setup();
	if (review) { await exerciseReview(); }
	else { await exercise(); }
	if (failure) { throw failure; }
	assert.equal(report.pageErrors, 0);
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
