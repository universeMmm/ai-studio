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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-command-checks-')));
const workspace = path.join(tmp, '分页示例');
const profile = path.join(tmp, 'profile');
const relative = 'src/pagination.cjs';
const file = path.join(workspace, relative);
const testName = 'pagination.test.cjs';
const testFile = path.join(workspace, testName);
const evidence = path.resolve('.build/ai-command-checks');
const initial = 'const pageSize = 0;\nconst maxPages = 0;\nmodule.exports = { pageSize, maxPages };\n';
const changed = initial.replace('pageSize = 0', 'pageSize = 20');
const fixed = changed.replace('maxPages = 0', 'maxPages = 50');
const cases = ['每页显示二十条', '最多显示五十页'];
const fixture = `const test = require('node:test');
const assert = require('node:assert/strict');
const { pageSize, maxPages } = require('./src/pagination.cjs');
test('${cases[0]}', () => assert.equal(pageSize, 20));
test('${cases[1]}', () => assert.equal(maxPages, 50));
`;
const command = 'node --test';
const prompt = '读取 src/pagination.cjs，将 pageSize 改为 20，再将 maxPages 改为 50。修改前和每次修改后都运行 node --test。';
const answer = '两处分页设置已更新，最后一次测试全部通过。';
const calls = [
	{ id: 'read-pagination', name: 'read_file', input: { path: relative }, before: initial },
	{ id: 'test-baseline', name: 'run_command', input: { command }, before: initial },
	{ id: 'set-page-size', name: 'edit_file', input: { path: relative, old_string: 'pageSize = 0', new_string: 'pageSize = 20' }, before: initial },
	{ id: 'test-page-size', name: 'run_command', input: { command }, before: changed },
	{ id: 'set-page-limit', name: 'edit_file', input: { path: relative, old_string: 'maxPages = 0', new_string: 'maxPages = 50' }, before: changed },
	{ id: 'test-both', name: 'run_command', input: { command }, before: fixed },
];
const expected = [['未通过', '未通过'], ['本次通过', '仍未通过'], ['通过', '本次通过']];
const outputs = [];
const report = {
	platform: process.platform, arch: process.arch, fixture: 'Loopback model, real sandboxed Node tests, one turn and individual approvals',
	command, testName, cases, requests: 0, approvals: [], results: [], checks: [], screenshots: [], pageErrors: 0, unexpectedRequests: 0,
};
let app, page, origin, failure;

async function files(source) {
	assert.equal(await fs.readFile(file, 'utf8'), source);
	assert.equal(await fs.readFile(testFile, 'utf8'), fixture);
}

async function recordOutput(content) {
	const index = outputs.length;
	const failed = 2 - index;
	if (failed) { assert.match(content, /^\[error\] Sandboxed command failed \(exit 1\): /); }
	let output = content.replace(/^\[error\] /, '');
	// The model can receive only a prefix of a long stack trace. The inspector
	// must keep the original command result, including the runner's summary.
	const archived = /\n\[Full output: (\.ai-studio\/tool-outputs\/[a-f0-9-]{36}\.txt)\]$/i.exec(output);
	if (archived) {
		const full = await fs.readFile(path.join(workspace, archived[1]), 'utf8');
		assert.equal(output.slice(0, archived.index), full.slice(0, archived.index));
		output = full;
	}
	assert.ok(Buffer.byteLength(output) < 16384);
	assert.match(output, /^(?:#|ℹ) tests 2$/m);
	assert.match(output, new RegExp('^(?:#|ℹ) fail ' + failed + '$', 'm'));
	assert.match(output, new RegExp('^(?:#|ℹ) pass ' + index + '$', 'm'));
	for (const [i, name] of cases.entries()) {
		const result = i < index ? '(?:ok ' + (i + 1) + ' -|✔)' : '(?:not ok ' + (i + 1) + ' -|✖)';
		const runner = output.replace(/^Sandboxed command failed \(exit 1\): /, '');
		assert.match(runner, new RegExp('^' + result + ' ' + name + '(?: |$)', 'm'));
	}
	outputs.push(output);
}

async function next({ messages, tools, stream, model }) {
	assert.equal(stream, true);
	assert.equal(model, 'gpt-5.2');
	const index = report.requests++;
	assert.ok(index <= calls.length, 'Unexpected model call');
	const user = messages.findLastIndex(message => message.role === 'user');
	assert.ok(user >= 0 && JSON.stringify(messages[user].content).includes(prompt));
	const results = messages.slice(user).filter(message => message.role === 'tool');
	const ids = calls.slice(0, index).map(call => call.id);
	assert.deepEqual(results.map(item => item.tool_call_id), ids);
	assert.deepEqual(report.approvals, ids);
	await files(calls[index]?.before ?? fixed);
	const last = results.at(-1)?.content;
	switch (calls[index - 1]?.name) {
		case 'read_file':
			assert.ok(last.includes('const pageSize = 0;') && last.includes('const maxPages = 0;'));
			break;
		case 'edit_file':
			assert.equal(last, 'File edited: ' + relative);
			break;
		case 'run_command':
			await recordOutput(last);
			break;
	}
	if (index === calls.length) { return { content: answer }; }
	const { id, name, input } = calls[index];
	assert.ok(tools.some(tool => tool.function.name === name));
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
		const delta = await next(JSON.parse(Buffer.concat(chunks).toString('utf8')));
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
	await fs.writeFile(testFile, fixture);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.commandSandbox': 'required', 'ai.commandApproval': 'all',
		'ai.toolPermissions': { read_file: 'confirm', edit_file: 'confirm', run_command: 'confirm' },
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false,
		'typescript.validate.enable': false, 'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on',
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
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(1250, 800));
	const input = page.locator('.studio-thread .interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(prompt);
	await page.keyboard.press('Enter');
	for (const call of calls) { await approve(call); }
	await page.locator('.studio-thread:visible .interactive-response').getByText(answer, { exact: false }).last().waitFor({ timeout: 30000 });
	await page.locator('.studio-execution-controls:visible').waitFor({ state: 'hidden' });
	assert.equal(report.requests, calls.length + 1);
	assert.equal(outputs.length, 3);
	report.checks.push('One turn with six individual approvals. Both source edits and unchanged tests verified on disk before each command');
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function approve({ id, name, before }) {
	let allow;
	if (name === 'read_file') {
		const dialog = page.locator('.monaco-dialog-box:visible');
		allow = dialog.getByText('仅允许一次', { exact: true });
		await allow.waitFor({ timeout: 30000 });
		const detail = await dialog.innerText();
		assert.ok(detail.includes(name) && detail.includes(relative));
	} else if (name === 'edit_file') {
		const review = page.locator('dialog.studio-edit-review[open]');
		await review.locator('.studio-edit-review-diff .monaco-diff-editor:visible').waitFor({ timeout: 30000 });
		assert.equal(await review.locator('.studio-edit-review-path').getAttribute('title'), workbenchFsPath(file));
		allow = review.locator('.studio-edit-review-accept:enabled');
		await allow.waitFor();
		assert.equal(await allow.innerText(), '确认写入');
	} else {
		const card = page.locator('.studio-thread:visible .chat-confirmation-widget2:visible');
		allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
		await allow.waitFor({ timeout: 30000 });
		const detail = (await card.innerText()).replaceAll('\u00a0', ' ');
		assert.ok(detail.includes(command) && detail.includes('沙箱') && detail.includes(workbenchFsPath(workspace)));
		if (!outputs.length) { await capture('command-approval'); }
	}
	assert.equal(report.requests, report.approvals.length + 1);
	await files(before);
	report.approvals.push(id);
	await allow.click();
}

async function inspect(name) {
	const pane = page.locator('.studio-inspector:visible');
	if (!await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await pane.locator('.studio-inspector-metric').filter({ hasText: name }).click();
	return pane;
}

async function review(undone = false) {
	const pane = await inspect('执行记录');
	await pane.getByRole('button', { name: '执行过程', exact: true }).click();
	const checks = pane.locator('.studio-run-checks');
	const label = checks.locator(':scope > summary');
	await label.filter({ hasText: '检查与复验 · 3 次' }).waitFor();
	if (!await checks.evaluate(element => element.open)) { await label.press('Enter'); }
	const rows = checks.locator('.studio-run-check');
	await rows.nth(2).waitFor();
	assert.equal(await rows.count(), 3);
	if (undone) {
		await rows.last().locator('.studio-check-stale').filter({ hasText: '检查后已撤销改动，请重新检查' }).waitFor();
	}
	for (const [index, output] of outputs.entries()) {
		const row = rows.nth(index);
		const step = await row.getAttribute('data-step');
		const heading = row.locator(':scope > .studio-check-title');
		assert.equal(await heading.locator('strong').innerText(), '第 ' + step + ' 步 · 测试');
		const code = index === 2 ? 0 : 1;
		assert.equal(await heading.locator('span').innerText(), '退出码 ' + code);
		assert.equal(await heading.locator('.studio-check-failure').count(), code);
		assert.equal(await row.locator(':scope > code').innerText(), command);
		await row.locator('.studio-check-note').filter({ hasText: '使用沙箱' }).filter({ hasText: path.basename(workspace) }).waitFor();
		const items = row.locator('.studio-check-case');
		assert.deepEqual(await items.locator('bdi').allTextContents(), cases);
		assert.deepEqual(await items.locator('.studio-check-title span').allTextContents(), expected[index]);
		assert.deepEqual(await items.locator('.studio-check-file').allTextContents(), cases.slice(index).map((_, i) => testName + ':' + (4 + index + i) + ':1'));
		assert.equal(await row.locator('.studio-check-stale').count(), undone && index === 2 ? 1 : 0);
		const diff = row.locator('.studio-check-diff');
		assert.equal(await diff.count(), index ? 1 : 0);
		const previous = row.locator('.studio-check-previous');
		assert.equal(await previous.count(), index ? 1 : 0);
		if (index) {
			const prior = await rows.nth(index - 1).getAttribute('data-step');
			assert.equal(await diff.innerText(), '期间改动 · ' + relative + (undone && index === 2 ? '（已撤销）' : ''));
			assert.equal(await previous.innerText(), '复验第 ' + prior + ' 步');
			await previous.press('Enter');
			await pane.locator('.studio-run-check:focus[data-step="' + prior + '"]').waitFor();
		}
		await row.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
		if (!undone) {
			report.results.push({ step, exitCode: code, statuses: expected[index], rawBytes: Buffer.byteLength(output) });
			await capture('tests-' + (2 - index) + '-failed');
		}
		const raw = row.locator('.studio-check-output');
		const summary = raw.locator('summary');
		assert.equal(await summary.innerText(), '工具输出');
		await summary.press('Space');
		await raw.locator('pre').waitFor();
		assert.equal(await raw.locator('pre').textContent(), output);
		if (!undone && index === 1) { await capture('recheck-output'); }
		await summary.press('Enter');
		await raw.locator('pre').waitFor({ state: 'hidden' });
	}
	const latest = rows.last();
	await latest.locator('.studio-check-version').press('Enter');
	await latest.getByText(undone ? '检查后文件已变化，请重新检查' : '核对时磁盘版本一致', { exact: true }).waitFor();
	await latest.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
	if (undone) {
		const summary = page.locator('.studio-thread:visible .studio-file-changes');
		await summary.locator('.studio-files-title').filter({ hasText: '部分撤销 · 1 个文件' }).waitFor();
		await summary.screenshot({ path: path.join(evidence, 'summary-partial.png'), scale: 'css' });
		await capture('stale');
	}
	return rows;
}

async function undoLimit() {
	const pane = await inspect('变更');
	const changes = pane.locator('.studio-inspector-change');
	await changes.nth(1).waitFor();
	assert.equal(await changes.count(), 2);
	const limit = changes.filter({ hasText: 'maxPages = 50' });
	await limit.getByRole('button', { name: '撤销', exact: true }).press('Enter');
	await changes.locator('.studio-inspector-reviewed').filter({ hasText: '已撤销' }).waitFor();
	await changes.filter({ hasText: 'pageSize = 20' }).getByRole('button', { name: '撤销', exact: true }).waitFor();
	await files(changed);
	await capture('undo-limit');
}

async function openFailure(rows) {
	await rows.nth(1).locator('.studio-check-file').press('Enter');
	const editors = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IEditorService));
	});
	try {
		await page.waitForFunction(([service, file]) => {
			const editor = service.activeTextEditorControl;
			const position = editor?.getPosition?.();
			return editor?.getModel?.()?.uri?.fsPath === file && position?.lineNumber === 5 && position.column === 1;
		}, [editors, workbenchFsPath(testFile)]);
		await capture('failure-location');
	} finally {
		await editors.dispose();
	}
}

try {
	await start();
	await review();
	await files(fixed);
	report.checks.push('Three exit codes, original command outputs, named test transitions, per-step changes and keyboard navigation');
	await undoLimit();
	const rows = await review(true);
	await openFailure(rows);
	await files(changed);
	assert.equal(report.requests, calls.length + 1);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	report.checks.push('UI undo restored only maxPages. Last check is stale, original results retained, failure opens the test at line 5, no replay');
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
