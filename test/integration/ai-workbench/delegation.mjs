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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-delegation-')));
const root = path.join(tmp, '并行核对');
const profile = path.join(tmp, 'profile');
const evidence = path.resolve('.build/ai-delegation');
const source = 'src/parser.ts', target = 'src/result.ts';
const sourceCode = 'export const limit = 15;\n', targetCode = 'export const reviewComplete = true;\n';
const modelId = 'local-delegation';
const prompt = '并行核对解析器，再合并结论。', cancelPrompt = '并行核对第二组材料。';
const editPrompt = '分两步更新 src/parser.ts 的上限。', editReply = '两次修改均已完成。';
const finalAnswer = '解析与兼容性核对完成，边界检查需要重试。';
const fromParent = '请额外核对输入上限 713。', fromUser = '请补充兼容性结论 829。';
const tasks = {
	alpha: '核对解析逻辑', beta: '评估兼容性', gamma: '检查边界条件', writer: '合并核对结论',
	blockedWriter: '写入边界检查结论', first: '核对主路径', second: '核对备用路径', cancelledWriter: '合并第二组结论',
	adjust: '更新解析上限', align: '校准解析上限',
};
const findings = {
	alpha: '输入上限为 15。', beta: '旧版用法保持兼容。', gamma: '已复核空输入。', writer: '已写入汇总文件。',
};
const report = {
	platform: process.platform, arch: process.arch, passed: false, pageErrors: 0,
	fixture: 'Desktop chat and inspector, local synthetic streaming provider, temporary files and isolated profile.',
	checks: [], requests: [], screenshots: [],
};
const ready = Promise.withResolvers(), release = Promise.withResolvers();
const cancelling = Promise.withResolvers(), disconnected = Promise.withResolvers();
const readers = new Set(), held = new Set(), answered = new Set();
let app, page, win, driver, failure, stage = 'batch';

async function deadline(promise, reason) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(reason)), 25000);
		})]);
	} finally { clearTimeout(timer); }
}

const instruction = name => tasks[name] + '，独立任务编号 [' + name + ']';
const delegate = (name, subagent_type, dependsOn) => [name, 'Agent', { name, description: tasks[name], prompt: instruction(name), subagent_type, dependsOn }];
const calls = (...specs) => ({ tool_calls: specs.map(([id, name, args], index) => ({
	index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
})) });
const batch = [
	delegate('alpha', 'Explore'), delegate('beta', 'Plan'), delegate('gamma', 'Explore'),
	['note', 'SendMessage', { to: 'alpha', summary: '核对输入上限', message: fromParent, messageId: 'delivery-1' }],
	delegate('writer', 'general-purpose', ['alpha', 'beta']), delegate('blockedWriter', 'general-purpose', ['gamma']),
];

function parent(users, results, tools) {
	assert.ok(tools.includes('Agent') && tools.includes('SendMessage'));
	if (stage === 'edit') {
		assert.ok(users.includes(editPrompt));
		if (!results.length) {
			// No declared dependency. Both children could write to the same file.
			return calls(delegate('adjust', 'general-purpose'), delegate('align', 'general-purpose'));
		}
		assert.deepEqual(results.map(r => r.tool_call_id), ['adjust', 'align']);
		assert.ok(results.every(r => r.content.includes('completed.')));
		return { content: editReply };
	}
	if (stage === 'cancel') {
		assert.ok(users.includes(cancelPrompt));
		assert.equal(results.length, 0);
		return calls(delegate('first', 'Explore'), delegate('second', 'Plan'), delegate('cancelledWriter', 'general-purpose', ['first', 'second']));
	}
	assert.equal(stage, 'batch', 'a retry must not invoke the parent model');
	assert.ok(users.includes(prompt));
	if (!results.length) { return calls(...batch); }
	assert.deepEqual(results.map(r => r.tool_call_id), batch.map(([id]) => id), 'results retain provider order');
	for (const name of ['alpha', 'beta', 'writer']) {
		const text = results.find(r => r.tool_call_id === name).content;
		assert.ok(text.includes(name) && text.includes(findings[name]), 'missing ' + name + ' result');
	}
	assert.match(results[2].content, /Sub-agent "gamma" error/i);
	assert.match(results[3].content, /Message sent to alpha/);
	assert.match(results[5].content, /^\[(?:error|denied)\]/);
	return { content: finalAnswer };
}

async function complete({ model, messages, tools = [], stream }, res) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	const available = tools.map(t => t.function.name);
	const users = JSON.stringify(messages.filter(m => m.role === 'user').map(m => m.content));
	const results = messages.filter(m => m.role === 'tool');
	// Parent history may contain previous task prompts. Only the parent is
	// offered Agent. Children must identify themselves by the assigned text.
	const name = available.includes('Agent') ? 'parent' : Object.keys(tasks).find(key => users.includes(instruction(key)));
	assert.ok(name, 'unrecognized delegated prompt');
	const sent = users.includes(fromParent), typed = users.includes(fromUser);
	report.requests.push({ stage, name, results: results.map(r => r.tool_call_id), sent, typed });
	assert.ok(!available.includes('web_fetch'), 'delegates must retain the user tool restriction');
	if (name === 'parent') { return parent(users, results, available); }
	assert.ok(!sent || name === 'alpha', 'parent message escaped its recipient');
	assert.ok(!typed || name === 'beta', 'inspector message escaped its recipient');
	if (stage === 'edit') {
		const second = name === 'align';
		assert.equal(name, second ? 'align' : 'adjust');
		assert.equal(answered.has('adjust'), second, 'the second writer entered before the first returned');
		assert.ok(!answered.has(name) && available.includes('edit_file'));
		const before = second ? 16 : 15;
		const code = n => sourceCode.replace('15', String(n));
		if (!results.length) {
			assert.equal(await fs.readFile(path.join(root, source), 'utf8'), code(before));
			return calls(['apply', 'edit_file', { path: second ? workbenchFsPath(path.join(root, source)) : source,
				old_string: code(before).trim(), new_string: code(before + 1).trim() }]);
		}
		assert.equal(results.length, 1);
		assert.equal(results[0].content, 'File edited: ' + (second ? workbenchFsPath(path.join(root, source)) : source));
		assert.equal(await fs.readFile(path.join(root, source), 'utf8'), code(before + 1));
		answered.add(name);
		return { content: '已更新为 ' + (before + 1) + '。' };
	}
	assert.equal(available.includes('write_file'), name === 'writer');
	assert.ok(!answered.has(name), 'finished task was re-run: ' + name);
	if (stage === 'cancel') {
		assert.ok(['first', 'second'].includes(name) && !held.has(name));
		held.add(name);
		res.on('close', () => {
			held.delete(name);
			if (!held.size) { disconnected.resolve(); }
		});
		// Keep both child streams open. Only the workbench Stop action may
		// release them, so the next writer cannot legitimately be scheduled.
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		res.write('data: {"choices":[{"delta":{"content":"核对中"},"finish_reason":null}]}\n\n');
		if (held.size === 2) { cancelling.resolve(); }
		return;
	}
	if (name === 'gamma') {
		if (stage === 'batch') {
			res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Fixture child failed' } }));
			return;
		}
		assert.equal(stage, 'retry');
	} else {
		assert.equal(stage, 'batch', 'retry started a sibling');
		if (name === 'alpha' || name === 'beta') {
			if (!readers.has(name)) {
				// A serial implementation cannot reach the second HTTP request.
				// Keep the first replies pending until the UI has sent its note.
				readers.add(name);
				if (readers.size === 2) { ready.resolve(); }
				await deadline(release.promise, 'readers never overlapped or the UI could not message beta');
				if (name === 'alpha') { return calls(['read', 'read_file', { path: source }]); }
				assert.equal(typed, false);
				return { content: '旧版用法初步核对完成。' };
			}
			if (name === 'alpha') {
				assert.deepEqual(results.map(r => r.tool_call_id), ['read']);
				assert.ok(results[0].content.includes(sourceCode.trim()));
				assert.equal(users.split(fromParent).length, 2);
			} else {
				assert.equal(users.split(fromUser).length, 2, 'the late message should get its own model turn exactly once');
			}
		} else {
			assert.equal(name, 'writer', 'failed dependency must block its writer');
			assert.deepEqual(answered, new Set(['alpha', 'beta']), 'writer started before its prerequisites');
			if (!results.length) {
				await assert.rejects(fs.stat(path.join(root, target)), { code: 'ENOENT' });
				return calls(['publish', 'write_file', { path: target, content: targetCode }]);
			}
			assert.deepEqual(results.map(r => r.tool_call_id), ['publish']);
			assert.equal(results[0].content, 'File written: ' + target);
			assert.equal(await fs.readFile(path.join(root, target), 'utf8'), targetCode);
		}
	}
	answered.add(name);
	return { content: findings[name] };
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
		const delta = await complete(JSON.parse(Buffer.concat(body).toString('utf8')), res);
		if (!delta) { return; }
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

const thread = () => page.locator('.studio-thread:visible');
const inspector = () => page.locator('.studio-inspector:visible');
const row = (name, status) => inspector().locator('.studio-delegations .studio-delegation[data-status="' + status + '"]')
	.filter({ has: page.locator('.studio-delegation-name').filter({ hasText: new RegExp('^' + name + '$') }) });

async function resize(width, height) {
	await win.evaluate((w, size) => w.setContentSize(...size), [width, height]);
	await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, [width, height]);
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(path.join(root, 'src'), { recursive: true });
	await fs.writeFile(path.join(root, source), sourceCode);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'ai.toolPermissions': { web_fetch: 'deny' },
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'typescript.validate.enable': false,
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
	app = await launchDesktop(root, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', error => { report.pageErrors++; console.error(error.message); });
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await resize(1250, 800);
	await win.evaluate(w => { w.show(); w.focus(); });
	await page.bringToFront();
	await thread().locator('.studio-welcome h1:visible').waitFor({ timeout: 30000 });
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 20000 });
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }, { ISubAgentManager }, { IDiffStore },
			{ IWorkspaceContextService }, { IConfigurationService }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
			'platform/ai/common/subAgentManager', 'workbench/contrib/aiDiffApply/browser/diffStore',
			'platform/workspace/common/workspace', 'platform/configuration/common/configuration',
		].map(p => import(base + p + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const agent = a.get(IAIAgentService), manager = a.get(ISubAgentManager), widgets = a.get(IChatWidgetService);
			const diffs = a.get(IDiffStore), config = a.get(IConfigurationService);
			const current = () => widgets.lastFocusedWidget?.viewModel?.model.getRequests().at(-1);
			return {
				root: a.get(IWorkspaceContextService).getWorkspace().folders[0].uri.fsPath,
				idle: () => !agent.isRunning && !manager.getRunningAgents().length && current()?.response?.isComplete,
				cancelled: () => current()?.response?.isCanceled,
				rows: () => agent.delegations.filter(d => d.sessionId === agent.sessionId),
				writes: () => diffs.audit.list(agent.sessionId).filter(e => e.tool === 'write_file' && e.action === 'committed').map(e => e.delegated),
				dark: () => config.updateValue('workbench.colorTheme', 'Default Dark Modern'),
			};
		});
	});
	assert.equal(await driver.evaluate(d => d.root), workbenchFsPath(root));
}

async function send(text) {
	const input = thread().locator('.interactive-input-part .monaco-editor[role="code"]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(text);
	await input.locator('.view-lines').getByText(text, { exact: true }).waitFor();
	await page.keyboard.press('Enter');
}

async function activity() {
	if (!await inspector().isVisible()) { await page.locator('.studio-review:visible').click(); }
	await inspector().locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
	await inspector().getByRole('button', { name: '执行过程', exact: true }).click();
}

async function batchAndRetry() {
	await send(prompt);
	await deadline(ready.promise, 'waiting for overlapping Explore and Plan requests');
	await activity();
	await row('alpha', 'running').waitFor();
	await row('gamma', 'error').waitFor();
	await row('beta', 'running').locator('.studio-delegation-message').waitFor();
	await capture('running');
	assert.equal(report.requests.filter(r => r.name === 'gamma').length, 1);
	await assert.rejects(fs.stat(path.join(root, target)), { code: 'ENOENT' });
	report.checks.push('Two read-only requests were outstanding together while the independent third failed. No file was written');
	await row('beta', 'running').locator('.studio-delegation-message').press('Enter');
	const quick = page.locator('.quick-input-widget input:visible').first();
	await quick.fill(fromUser);
	await quick.press('Enter');
	await quick.waitFor({ state: 'hidden' });
	await page.waitForFunction(d => ['alpha', 'beta'].every(name => d.rows().some(r => r.name === name && r.messages === 1)), driver);
	release.resolve();
	await thread().locator('.interactive-response').getByText(finalAnswer, { exact: false }).last().waitFor({ timeout: 30000 });
	await page.waitForFunction(d => d.idle(), driver);
	if (failure) { throw failure; }
	assert.deepEqual(answered, new Set(['alpha', 'beta', 'writer']));
	assert.deepEqual(await driver.evaluate(d => d.writes()), [true]);
	const before = await fs.stat(path.join(root, target), { bigint: true });
	const rows = await driver.evaluate(d => d.rows());
	assert.equal(rows.length, 5);
	assert.equal(new Set(rows.map(r => r.id)).size, 5);
	assert.equal(new Set(rows.map(r => r.requestId)).size, 1);
	assert.ok(rows.every(r => r.requestId && r.sessionId && r.id));
	const failed = rows.find(r => r.name === 'gamma');
	assert.equal(failed.status, 'error');
	await row('blockedWriter', 'blocked').waitFor();
	await row('writer', 'completed').waitFor();
	const retry = row('gamma', 'error').locator('.studio-delegation-retry');
	await retry.waitFor();
	assert.equal(await inspector().locator('.studio-delegation-retry').count(), 1);
	await retry.scrollIntoViewIfNeeded();
	await capture('partial');
	report.checks.push('The parent received ordered results with both successes and a failure. The dependent writer committed once, and the task depending on gamma stayed blocked');
	report.checks.push('Only alpha received SendMessage. Only beta received the user note entered while its first response was still pending');

	const alpha = row('alpha', 'completed');
	await alpha.locator('summary').press('Enter');
	await alpha.locator('.studio-delegation-output').filter({ hasText: findings.alpha }).waitFor();
	await alpha.locator('.studio-delegation-cwd').filter({ hasText: path.basename(root) }).waitFor();
	await alpha.scrollIntoViewIfNeeded();
	await capture('source');
	await alpha.locator('.studio-delegation-cwd').press('Enter');
	await alpha.locator('.studio-delegation-path').filter({ hasText: workbenchFsPath(root) }).waitFor();
	await alpha.locator('.studio-delegation-cwd').press('Enter');
	await alpha.locator('summary').press('Enter');
	report.checks.push('Keyboard disclosure showed the source directory and answer for the child that read the fixture file');
	stage = 'retry';
	await retry.press('Enter');
	await page.waitForFunction(d => d.idle() && d.rows().some(r => r.retryOf && r.status === 'completed'), driver);
	const after = await driver.evaluate(d => d.rows());
	assert.equal(after.length, rows.length + 1);
	for (const old of rows) {
		const original = after.find(item => item.id === old.id);
		assert.equal(original.status, old.status);
		assert.equal(original.text, old.text);
	}
	const retried = after.find(item => item.retryOf === failed.id);
	assert.ok(retried.text.includes(findings.gamma));
	assert.deepEqual(report.requests.filter(r => r.stage === 'retry').map(r => r.name), ['gamma']);
	assert.deepEqual(await driver.evaluate(d => d.writes()), [true]);
	assert.equal((await fs.stat(path.join(root, target), { bigint: true })).mtimeNs, before.mtimeNs);
	const successful = row(retried.name, 'completed');
	await successful.locator('summary').press('Enter');
	await successful.locator('.studio-delegation-output').filter({ hasText: findings.gamma }).waitFor();
	await driver.evaluate(d => d.dark());
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await resize(600, 600);
	await successful.scrollIntoViewIfNeeded();
	assert.ok(await successful.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
	await capture('retry-dark-600');
	await resize(1250, 800);
	report.checks.push('Retry sent one request for gamma, preserved the prior results and write timestamp, and showed the answer in dark mode at 600 pixels');
}

async function cancel() {
	stage = 'cancel';
	await send(cancelPrompt);
	await deadline(cancelling.promise, 'waiting for two cancellable child streams');
	await activity();
	await row('first', 'running').waitFor();
	await row('second', 'running').waitFor();
	assert.deepEqual(held, new Set(['first', 'second']));
	await thread().locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().click();
	await deadline(disconnected.promise, 'child streams still open after parent cancellation');
	await page.waitForFunction(d => d.idle() && d.cancelled(), driver);
	await row('first', 'aborted').waitFor();
	await row('second', 'aborted').waitFor();
	// The parent receipt can re-render both rows after the abort event. Scroll
	// the current row synchronously instead of waiting on a detached element.
	await row('second', 'aborted').evaluate(element => element.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
	await row('second', 'aborted').waitFor();
	await capture('cancelled');
	assert.deepEqual(report.requests.filter(r => r.stage === 'cancel').map(r => r.name).sort(), ['first', 'parent', 'second']);
	assert.deepEqual(await driver.evaluate(d => d.writes()), [true]);
	assert.equal(await fs.readFile(path.join(root, source), 'utf8'), sourceCode);
	assert.equal(await fs.readFile(path.join(root, target), 'utf8'), targetCode);
	assert.deepEqual((await fs.readdir(path.join(root, 'src'))).sort(), ['parser.ts', 'result.ts']);
	report.checks.push('Stop cancelled both child streams, removed running agents and prevented the queued writer from starting');
}

async function serialEdits() {
	stage = 'edit';
	await send(editPrompt);
	await thread().locator('.interactive-response').getByText(editReply, { exact: false }).last().waitFor();
	await page.waitForFunction(d => d.idle(), driver);
	assert.deepEqual(report.requests.filter(item => item.stage === 'edit').map(item => item.name), ['parent', 'adjust', 'adjust', 'align', 'align', 'parent']);
	assert.equal(await fs.readFile(path.join(root, source), 'utf8'), sourceCode.replace('15', '17'));
	assert.equal(await fs.readFile(path.join(root, target), 'utf8'), targetCode);
	await activity();
	await row('align', 'completed').waitFor();
	await capture('serial-edits');
	report.checks.push('Two independent writers addressed the same file by relative and absolute paths. The second saw the first saved edit and only then updated it');
}

try {
	await start();
	await batchAndRetry();
	await cancel();
	await serialEdits();
	if (failure) { throw failure; }
	assert.equal(report.pageErrors, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	if (page) { await capture('error').catch(() => {}); }
	throw failure ?? error;
} finally {
	release.resolve();
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
