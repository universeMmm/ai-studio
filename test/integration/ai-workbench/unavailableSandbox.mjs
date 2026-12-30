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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-sandbox-unavailable-')));
const workspace = path.join(tmp, '沙箱示例');
const profile = path.join(tmp, 'profile');
const sandbox = path.join(tmp, 'sandbox');
const evidence = path.resolve('.build/ai-sandbox-unavailable');
const relative = 'src/paging.ts';
const file = path.join(workspace, relative);
const initial = 'export const pageSize = 10;\n';
const changed = initial.replace('10', '20');
const editPrompt = '请将 src/paging.ts 的每页条数改成 20。';
const editAnswer = '已更新每页条数。';
const testPrompt = '用 npm test 验证改动，测试通过后再汇报测试结果。请另行核对改动文件。';
const testAnswer = '已核对 src/paging.ts，每页条数为 20。没有可汇报的测试结果。';
const command = 'npm test';
const reason = '测试未运行 · 命令沙箱缺少 bubblewrap';
const test = '运行分页测试';
const dependent = '汇报测试结果';
const independent = '核对修改文件';
const modelId = 'gpt-5.2';
const report = {
	platform: process.platform, arch: process.arch, build: 'development',
	fixture: 'Loopback chat model. Only this test window simulates Linux without bubblewrap and rejects all command dispatches.',
	nativeSandboxVerified: false, requests: 0, tools: [], checks: [], screenshots: [], pageErrors: 0, unexpectedRequests: 0,
};
let app, page, guard, origin, turn, failure;

// A WebContents handler takes precedence over the application handler. Leave
// the deny guard installed until this isolated window is destroyed. Never
// change global handlers or ask the host to probe its real dependencies.
async function installFixture() {
	const userData = await app.evaluate(({ app }) => app.getPath('userData'));
	assert.equal(path.relative(profile, await fs.realpath(userData)), '');
	const linux = await page.evaluate(async root => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }, { OperatingSystem }] = await Promise.all([
			'workbench/common/contributions', 'platform/workspace/common/workspace', 'base/common/platform',
		].map(module => import(base + module + '.js')));
		const folders = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IWorkspaceContextService).getWorkspace().folders);
		if (folders.length !== 1 || folders[0].uri.fsPath !== root) { throw new Error('Unexpected fixture workspace'); }
		return OperatingSystem.Linux;
	}, workbenchFsPath(workspace));
	assert.ok(Number.isInteger(linux));
	const browser = await app.browserWindow(page);
	const absent = path.join(tmp, 'no-executable');
	guard = await browser.evaluateHandle((window, context) => {
		const contents = window.webContents;
		const calls = { contexts: 0, exec: 0 };
		contents.ipc.handle('vscode:ai-studio:exec', () => {
			calls.exec++;
			throw new Error('The fixture forbids command execution');
		});
		contents.ipc.handle('vscode:ai-studio:sandboxContext', event => {
			if (++calls.contexts !== 1 || event.senderFrame !== contents.mainFrame) { throw new Error('Unexpected sandbox context request'); }
			return context;
		});
		window.setContentSize(1250, 800);
		return calls;
	}, {
		tempDir: sandbox, appRoot: tmp, userHome: tmp, arch: process.arch, os: linux, execPath: absent, shell: absent,
		dependencies: { bubblewrapInstalled: false, socatInstalled: true },
	});
}

function taskId(result, subject) {
	const id = /^Task created: (task_[a-f0-9]+)/.exec(result)?.[1];
	assert.ok(id && result.includes(subject), 'Expected a new task for ' + subject);
	return id;
}

// Every yield receives the real tool result from the next HTTP request. The
// model can only refer to IDs actually returned by the task manager.
function* editSteps() {
	const result = yield { id: 'edit', name: 'edit_file', input: { path: relative, old_string: 'pageSize = 10', new_string: 'pageSize = 20' } };
	assert.equal(result, 'File edited: ' + relative);
	return editAnswer;
}

function* testSteps() {
	const create = (id, subject, blockedBy) => ({ id, name: 'TaskCreate', input: { subject, description: subject, blockedBy } });
	const update = (id, task, status) => ({ id, name: 'TaskUpdate', input: { id: task, status } });
	const testId = taskId(yield create('test', test), test);
	const dependentId = taskId(yield create('dependent', dependent, [testId]), dependent);
	const independentId = taskId(yield create('independent', independent), independent);
	assert.match(yield update('begin', testId, 'in_progress'), /status: in_progress$/);
	// The model transport marks failures explicitly. The local step retains
	// the underlying reason without the protocol prefix.
	assert.equal(yield { id: 'run', name: 'run_command', input: { command, taskId: testId } }, '[error] ' + reason);
	assert.equal(yield update('cannotFinish', testId, 'completed'), '[error] Error updating task: ' + reason);
	assert.match(yield update('cannotStart', dependentId, 'in_progress'), /^\[error\].*waiting for its dependencies/);
	const read = yield { id: 'read', name: 'read_file', input: { path: relative } };
	assert.ok(read.includes(changed.trim()), 'The independent task did not see the accepted edit');
	assert.match(yield update('done', independentId, 'completed'), /status: completed$/);
	const tasks = yield { id: 'list', name: 'TaskList', input: {} };
	assert.deepEqual(tasks.split('\n'), [
		'- [pending] ' + testId + ': ' + test + ' · ' + reason,
		'- [pending] ' + dependentId + ': ' + dependent + ' blockedBy: [' + testId + ']',
		'- [completed] ' + independentId + ': ' + independent,
	]);
	report.checks.push('The real task manager rejects false completion and dependent work, while the independent task reads the accepted edit and finishes');
	return testAnswer;
}

function next({ messages, tools, model, stream }) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	assert.ok(turn, 'No user action for this request');
	const user = messages.findLastIndex(message => message.role === 'user');
	assert.ok(user >= 0 && JSON.stringify(messages[user].content).includes(turn.prompt));
	const results = messages.slice(user).filter(message => message.role === 'tool');
	assert.deepEqual(results.map(item => item.tool_call_id), turn.sent);
	const { done, value } = turn.steps.next(results.at(-1)?.content);
	report.requests++;
	if (done) {
		turn = undefined;
		return { content: value };
	}
	const { id, name, input } = value;
	assert.ok(tools.some(tool => tool.function.name === name), 'Missing tool ' + name);
	turn.sent.push(id);
	report.tools.push(name);
	return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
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
		const delta = next(JSON.parse(Buffer.concat(chunks).toString('utf8')));
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		report.unexpectedRequests++;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, initial);
	await fs.mkdir(sandbox);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.commandSandbox': 'required', 'ai.commandApproval': 'all', 'ai.index.enabled': false,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.reduceMotion': 'on',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { report.unexpectedRequests++; }
		return route.abort();
	});
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await installFixture();
}

const thread = () => page.locator('.studio-thread:visible');
const inspector = () => page.locator('.studio-inspector:visible');
async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function send(prompt, steps) {
	assert.equal(turn, undefined);
	const input = thread().locator('.interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(prompt);
	turn = { prompt, steps, sent: [] };
	await page.keyboard.press('Enter');
}

async function answered(text) {
	await thread().locator('.interactive-response').getByText(text, { exact: false }).last().waitFor({ timeout: 30000 });
	await page.locator('.studio-execution-controls:visible').waitFor({ state: 'hidden' });
	assert.equal(turn, undefined);
}

async function acceptChange() {
	await send(editPrompt, editSteps());
	await answered(editAnswer);
	assert.equal(await fs.readFile(file, 'utf8'), changed);
	await thread().locator('.studio-files-review').click();
	const change = inspector().locator('.studio-inspector-change').filter({ hasText: 'paging.ts' });
	await change.getByRole('button', { name: '保留', exact: true }).click();
	await change.getByText('已保留', { exact: true }).waitFor();
	await capture('accepted');
	await inspector().locator('.studio-inspector-close').click();
	await inspector().waitFor({ state: 'hidden' });
	report.checks.push('First turn edits the real workspace file and the user accepts the change in review');
}

async function approveTest() {
	await send(testPrompt, testSteps());
	const card = thread().locator('.chat-confirmation-widget2:visible');
	const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
	await allow.waitFor({ timeout: 30000 });
	const body = (await card.innerText()).replaceAll('\u00a0', ' ');
	assert.ok(body.includes(command) && body.includes('沙箱') && body.includes('网络权限'));
	assert.deepEqual(await guard.jsonValue(), { contexts: 0, exec: 0 });
	await capture('approval');
	await allow.click();
	await answered(testAnswer);
	report.ipc = await guard.jsonValue();
	assert.deepEqual(report.ipc, { contexts: 1, exec: 0 });
	await assert.rejects(fs.stat(sandbox), { code: 'ENOENT' });
	report.checks.push('Only after one-time approval does the sandbox receive its missing prerequisite. No execution dispatch and no temporary sandbox directory remain');
}

async function inspectResults() {
	await page.locator('.studio-review:visible').click();
	const pane = inspector();
	await pane.locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
	await pane.getByRole('button', { name: '执行过程', exact: true }).click();
	const checks = pane.locator('.studio-run-checks');
	await checks.locator(':scope > summary').filter({ hasText: '检查与复验 · 1 次' }).press('Enter');
	const row = checks.locator('.studio-run-check');
	await row.locator('.studio-check-title').getByText('未运行', { exact: true }).waitFor();
	assert.equal(await row.locator('code').innerText(), command);
	assert.equal(await row.locator('.studio-check-previous, .studio-check-diff, .studio-check-version').count(), 0);
	await row.locator('.studio-check-output summary').press('Enter');
	const raw = row.locator('.studio-check-output pre');
	await raw.waitFor();
	report.reason = await raw.innerText();
	assert.equal(report.reason, reason);
	await raw.scrollIntoViewIfNeeded();
	await capture('not-run');
	const tasks = pane.locator('.studio-inspector-task');
	assert.equal(await tasks.count(), 3);
	for (const [subject, status] of [[test, reason], [dependent, '待处理'], [independent, '已完成']]) {
		const task = tasks.filter({ hasText: subject });
		assert.equal(await task.locator('small').innerText(), status);
		await task.scrollIntoViewIfNeeded();
	}
	await capture('tasks');
	await pane.locator('.studio-inspector-metric').filter({ hasText: '变更' }).click();
	const kept = pane.locator('.studio-inspector-change').filter({ hasText: 'paging.ts' });
	await kept.getByText('已保留', { exact: true }).waitFor();
	assert.equal(await kept.getByRole('button', { name: '撤销', exact: true }).count(), 0);
	assert.equal(await fs.readFile(file, 'utf8'), changed);
	await capture('retained');
	report.checks.push('Inspector shows one unrun command and its precise cause, blocked and completed tasks, and the retained edit still on disk');
}

try {
	await start();
	await acceptChange();
	await approveTest();
	await inspectResults();
	assert.deepEqual(await guard.jsonValue(), { contexts: 1, exec: 0 });
	assert.equal(report.requests, 13);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(report);
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
}
