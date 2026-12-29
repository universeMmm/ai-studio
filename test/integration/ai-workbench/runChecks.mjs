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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-run-checks-')));
const workspace = path.join(tmp, '分页示例');
const profile = path.join(tmp, 'profile');
const relative = 'src/paging.ts';
const file = path.join(workspace, relative);
const evidence = path.resolve('.build/ai-run-checks');
const initial = 'export const pageSize = 0;\nexport const maxPages = 0;\n';
const changed = initial.replace('pageSize = 0', 'pageSize = 20');
const fixed = changed.replace('maxPages = 0', 'maxPages = 50');
const prompt = '将 src/paging.ts 的 pageSize 改成 20，再将 maxPages 改成 50。修改前和每次修改后都检查诊断。';
const answer = '已更新每页条数和最大页数，末次读取未发现诊断。';
const issues = ['每页条数必须大于零', '最大页数必须大于零'].map((message, index) => ({
	message, line: index + 1, column: initial.split('\n')[index].indexOf('0') + 1,
}));
const expected = issues.map(item => '[ERROR] ' + relative + ':' + item.line + ':' + item.column + ' ' + item.message);
const clean = 'No issues for ' + relative;
const calls = [
	{ id: 'before', name: 'read_lints', input: { path: relative } },
	{ id: 'change', name: 'edit_file', input: { path: relative, old_string: 'pageSize = 0', new_string: 'pageSize = 20' } },
	{ id: 'after', name: 'read_lints', input: { path: relative } },
	{ id: 'change-limit', name: 'edit_file', input: { path: relative, old_string: 'maxPages = 0', new_string: 'maxPages = 50' } },
	{ id: 'final', name: 'read_lints', input: { path: relative } },
];
const report = {
	platform: process.platform, arch: process.arch, fixture: 'Loopback model and controlled IMarkerService diagnostics',
	requests: 0, markers: [], checks: [], screenshots: [], pageErrors: 0, unexpectedRequests: 0,
};
let app, page, services, origin, failure;

// Only supply the markers. The main agent and tool executor handle all three
// reads and both disk edits in the same user request.
async function connect() {
	return page.evaluateHandle(async ({ root, relative, issues }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IMarkerService, MarkerSeverity }, { IWorkspaceContextService },
			{ URI }, { IEditorService }, { IAIAgentService }] = await Promise.all([
				'workbench/common/contributions', 'platform/markers/common/markers', 'platform/workspace/common/workspace',
				'base/common/uri', 'workbench/services/editor/common/editorService', 'platform/ai/browser/aiAgentService',
			].map(module => import(base + module + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const markers = accessor.get(IMarkerService);
			const editors = accessor.get(IEditorService);
			const agent = accessor.get(IAIAgentService);
			const folders = accessor.get(IWorkspaceContextService).getWorkspace().folders;
			if (folders.length !== 1 || folders[0].uri.fsPath !== root) { throw new Error('Unexpected fixture workspace'); }
			const resource = URI.joinPath(folders[0].uri, relative);
			const owner = 'studio-run-checks-fixture';
			return {
				steps() {
					const run = agent.lastResult;
					return { running: agent.isRunning, ended: run?.ended, hasSession: !!run?.chatSessionId, hasRequest: !!run?.requestId,
						rows: run && agent.lastChecks?.rows(run, []).map(row => row.step), results: run?.steps.filter(step => step.type === 'tool_result').map(step => [step.stepNumber, step.toolName, step.outcome]) };
				},
				publish(offset) {
					markers.changeOne(owner, resource, issues.slice(offset).map(({ message, line, column }) => ({
						message, severity: MarkerSeverity.Error, source: '分页检查', startLineNumber: line,
						startColumn: column, endLineNumber: line, endColumn: column + 1,
					})));
					return markers.read({ owner, resource }).length;
				},
				location() {
					const editor = editors.activeTextEditorControl;
					const position = editor?.getPosition?.();
					if (editor?.getModel?.()?.uri?.toString() !== resource.toString() || !position) { return; }
					return [position.lineNumber, position.column];
				},
				diff() {
					const editor = editors.activeTextEditorControl;
					if (editor?.getOriginalEditor?.().getModel()?.uri.scheme !== 'ai-studio-change') { return; }
					return [editor.getOriginalEditor().getValue(), editor.getModifiedEditor().getValue()];
				},
			};
		});
	}, { root: workbenchFsPath(workspace), relative, issues });
}

async function next({ messages, tools }) {
	const index = report.requests++;
	assert.ok(index <= calls.length, 'Unexpected model call');
	const user = messages.findLastIndex(message => message.role === 'user');
	assert.ok(user >= 0 && JSON.stringify(messages[user].content).includes(prompt));
	const results = messages.slice(user).filter(message => message.role === 'tool');
	assert.deepEqual(results.map(item => item.tool_call_id), calls.slice(0, index).map(call => call.id));
	if (index === 1) {
		assert.deepEqual(results[0].content.split('\n').sort(), expected.toSorted());
		assert.equal(await fs.readFile(file, 'utf8'), initial);
	} else if (index === 2) {
		assert.equal(results[1].content, 'File edited: ' + relative);
		assert.equal(await fs.readFile(file, 'utf8'), changed);
		// Hold the next model response until the editor service has published the
		// new snapshot. No elapsed-time assumption or synthetic tool result.
		report.markers.push(await services.evaluate(state => state.publish(1)));
		assert.deepEqual(report.markers, [2, 1]);
	} else if (index === 3) {
		assert.equal(results[2].content, expected[1]);
	} else if (index === 4) {
		assert.equal(results[3].content, 'File edited: ' + relative);
		assert.equal(await fs.readFile(file, 'utf8'), fixed);
		report.markers.push(await services.evaluate(state => state.publish(2)));
		assert.deepEqual(report.markers, [2, 1, 0]);
	} else if (index === 5) {
		assert.equal(results[4].content, clean);
		return { content: answer };
	}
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
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': model.modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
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
	services = await connect();
	report.markers.push(await services.evaluate(state => state.publish(0)));
	assert.deepEqual(report.markers, [2]);
	const input = page.locator('.studio-thread .interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(prompt);
	await page.keyboard.press('Enter');
	await page.locator('.studio-thread:visible .interactive-response').getByText(answer, { exact: false }).last().waitFor({ timeout: 30000 });
	await page.locator('.studio-execution-controls:visible').waitFor({ state: 'hidden' });
	assert.equal(report.requests, calls.length + 1);
	report.execution = await services.evaluate(state => state.steps());
	assert.equal(report.execution.rows?.length, 3);
	assert.deepEqual(report.execution.results.map(([, tool, outcome]) => [tool, outcome]), calls.map(call => [call.name, 'success']));
	report.checks.push('Main agent read two diagnostic markers, edited the file on disk and read the remaining marker');
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function tab(name) {
	const pane = page.locator('.studio-inspector:visible');
	if (!await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await pane.locator('.studio-inspector-metric').filter({ hasText: name }).click();
	return pane;
}

async function inspect() {
	const pane = await tab('执行记录');
	await pane.getByRole('button', { name: '执行过程', exact: true }).click();
	const checks = pane.locator('.studio-run-checks');
	const label = checks.locator(':scope > summary');
	await label.filter({ hasText: '检查与复验 · 3 次' }).waitFor();
	if (!await checks.evaluate(element => element.open)) { await label.press('Enter'); }
	const rows = checks.locator('.studio-run-check');
	await rows.nth(2).waitFor();
	assert.deepEqual(await rows.evaluateAll(elements => elements.map(row => Number(row.dataset.step))), report.execution.rows);
	assert.equal(await pane.locator('.studio-check-remaining').count(), 0);
	assert.doesNotMatch(await checks.innerText(), /已通过|测试通过|全部通过|已修复/);
	return rows;
}

async function verifyOutputs(rows, restored = false) {
	for (const [index, name] of ['before', 'after', 'final'].entries()) {
		const output = rows.nth(index).locator('.studio-check-output');
		const summary = output.locator('summary');
		await summary.press('Space');
		const raw = output.locator('pre');
		await raw.waitFor();
		assert.deepEqual((await raw.textContent()).split('\n').sort(), index === 2 ? [clean] : expected.slice(index).sort());
		if (!restored || index === 2) {
			await raw.evaluate(node => node.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
			await capture(restored ? 'restored-output' : 'output-' + name);
		}
		await summary.press('Enter');
		await raw.waitFor({ state: 'hidden' });
	}
}

async function undo() {
	const pane = await tab('变更');
	await pane.locator('.studio-inspector-undo-task:enabled').press('Enter');
	const dialog = page.locator('.monaco-dialog-box:visible');
	await dialog.getByText('覆盖并撤销', { exact: true }).waitFor();
	assert.match(await dialog.innerText(), /paging\.ts/);
	await dialog.getByText('覆盖并撤销', { exact: true }).click();
	await dialog.getByText('本次任务已撤销', { exact: true }).waitFor();
	await dialog.getByText('好', { exact: true }).click();
	await pane.locator('.studio-inspector-reviewed').filter({ hasText: '已撤销' }).nth(1).waitFor();
	await pane.locator('.studio-inspector-undo-task').waitFor({ state: 'hidden' });
	assert.equal(await fs.readFile(file, 'utf8'), initial);
	// Re-publish only after checking the actual rollback. The timeline must
	// still expose the former zero-error snapshot, not these current markers.
	report.restoredMarkers = await services.evaluate(state => state.publish(0));
	assert.equal(report.restoredMarkers, 2);
	const rows = await inspect();
	const final = rows.last();
	await final.locator('.studio-check-stale').filter({ hasText: '检查后已撤销改动，请重新检查' }).waitFor();
	await final.locator('.studio-check-title').filter({ hasText: '0 项' }).waitFor();
	await final.locator('.studio-check-version').press('Enter');
	await final.getByText('检查后文件已变化，请重新检查', { exact: true }).waitFor();
	const summary = page.locator('.studio-thread:visible .studio-file-changes');
	await summary.locator('.studio-files-title').filter({ hasText: '已撤销 · 1 个文件' }).waitFor();
	assert.equal(await summary.locator('.studio-files-row .studio-files-added').innerText(), '+2');
	await summary.screenshot({ path: path.join(evidence, 'summary-restored.png'), scale: 'css' });
	await capture('restored');
	await verifyOutputs(rows, true);
	report.checks.push('Whole-task undo restored both values, invalidated the zero-marker result and retained all three original outputs');
}

try {
	await start();
	const rows = await inspect();
	const before = rows.first();
	const after = rows.nth(1);
	const final = rows.last();
	assert.equal(await before.locator('.studio-check-file').count(), 2);
	assert.equal(await after.locator('.studio-check-file').count(), 1);
	assert.equal(await final.locator('.studio-check-file').count(), 0);
	assert.equal(await before.locator('.studio-check-diff').count(), 0);
	assert.equal(await after.locator('.studio-check-diff').count(), 1);
	assert.equal(await final.locator('.studio-check-diff').count(), 1);
	assert.equal(await rows.locator('.studio-check-stale').count(), 0);
	await before.getByText('检查后还有改动。', { exact: true }).waitFor();
	await after.getByText('检查后还有改动。', { exact: true }).waitFor();
	await after.locator('.studio-check-failure').filter({ hasText: '1 项' }).waitFor();
	await after.locator('.studio-check-marker').filter({ hasText: issues[1].message }).filter({ hasText: '仍有' }).waitFor();
	await final.locator('.studio-check-title').filter({ hasText: '0 项' }).waitFor();
	const previous = after.locator('.studio-check-previous');
	const step = await before.getAttribute('data-step');
	assert.equal(await previous.innerText(), '复验第 ' + step + ' 步 · 减少 1，新增 0');
	const lastPrevious = final.locator('.studio-check-previous');
	const middle = await after.getAttribute('data-step');
	assert.equal(await lastPrevious.innerText(), '复验第 ' + middle + ' 步 · 减少 1，新增 0');
	await capture('checks');
	await before.locator('.studio-check-version').press('Enter');
	await before.getByText('检查后文件已变化，请重新检查', { exact: true }).waitFor();
	await after.locator('.studio-check-version').press('Enter');
	await after.getByText('检查后文件已变化，请重新检查', { exact: true }).waitFor();
	await final.locator('.studio-check-version').press('Enter');
	await final.getByText('核对时磁盘版本一致', { exact: true }).waitFor();
	await capture('versions');
	report.checks.push('Earlier disk stamp changed, the latest diagnostic snapshot matches the current file');
	await lastPrevious.press('Enter');
	await page.locator('.studio-run-check:focus[data-step="' + middle + '"]').waitFor();
	await previous.press('Enter');
	await page.locator('.studio-run-check:focus[data-step="' + step + '"]').waitFor();
	await verifyOutputs(rows);
	report.checks.push('Keyboard disclosure, previous-step focus, one absent marker, one unresolved error and both original outputs');
	await after.locator('.studio-check-file').press('Enter');
	await page.waitForFunction(([state, item]) => {
		const location = state.location();
		return location?.[0] === item.line && location[1] === item.column;
	}, [services, issues[1]]);
	await capture('source');
	const session = page.locator('.studio-session-row').filter({ hasText: 'pageSize' }).first();
	for (const [index, edit] of [calls[1], calls[3]].entries()) {
		await session.click();
		const reopened = await inspect();
		await reopened.nth(index + 1).locator('.studio-check-diff').press('Enter');
		await page.locator('.monaco-diff-editor:visible').first().waitFor();
		await page.waitForFunction(([state, text]) => state.diff()?.[0] === text, [services, edit.input.old_string]);
		assert.deepEqual(await services.evaluate(state => state.diff()), [edit.input.old_string, edit.input.new_string]);
		await capture(index ? 'diff-limit' : 'diff');
	}
	assert.equal(await fs.readFile(file, 'utf8'), fixed);
	report.checks.push('Remaining error opens the right file and coordinates, diff opens the exact edit hunk without another request');
	report.checks.push('The second edit has its own diff and a zero-marker snapshot linked to the intermediate failure without claiming tests passed');
	await session.click();
	await undo();
	assert.equal(report.requests, calls.length + 1);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(report);
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	await services?.evaluate((state, count) => state.publish(count), issues.length).catch(() => {});
	await services?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
}
