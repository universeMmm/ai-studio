/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { createLatencyRun, observeTool, sampleDesktopMemory } from './latencyRun.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-workbench-')));
const workspace = path.join(tmp, '示例项目');
const background = process.env.VSCODE_TEST_BACKGROUND === '1';
const evidence = path.resolve('.build', background ? 'ai-workbench-background' : 'ai-workbench');
const model = 'gpt-5.2';
const marker = 'paging-fixture-415';
const source = 'export const pageSize = 20; // ' + marker + '\n';
const draft = '请读取 paging.ts 并核对默认值。';
const retryDraft = '保留此草稿和附件';
const excerptPrompt = '请仅核对我选中的会话片段。';
const selection = '默认每页 20 条';
const excerptReply = '已收到所选片段。';
const cancelPrompt = '等我取消这次请求。';
const searchPrompt = '通过代码索引查找 pageSize';
const searchReply = '检索片段包含分页常量。';
const pausePrompt = '依次新建 first.txt 和 second.txt，各写入文件名。';
const pauseReply = '已按只读要求保留第一次写入。';
const declinePrompt = '请提出一次运行测试的请求。';
const declineReply = '已跳过本次测试。';
const stopApprovalPrompt = '写入 partial.txt 后等待测试确认。';
const withdrawPrompt = '确认前暂停这次测试。';
const withdrawReply = '原测试请求已失效。';
const laterPrompt = '仅用于验证保留后续轮次。';
const laterReply = '后续轮次仍在。';
const readOnlyReply = '本次没有附加末行选区。';
const compare = '对照末行设置。' + draft;
const deletePrompt = '删除 src/legacy.ts';
const proposedPrompt = '检查是否还有无用的辅助文件。';
const rejectedDeleteReply = '已按要求保留候选文件。';
const approvedDeleteReply = '已完成获准的清理。';
const firstWritten = Promise.withResolvers();
const nextWrite = Promise.withResolvers();
const started = Promise.withResolvers();
const releaseLateReply = Promise.withResolvers();
const pending = Promise.withResolvers();
const release = Promise.withResolvers();
const reply = '已核对示例文件，默认每页 20 条。';
const firstFragment = '已核对示例文件，';
const toolPreamble = '先看一下分页实现。';
const nextFragment = '默认每页';
const showNext = Promise.withResolvers();
const finishAnswer = Promise.withResolvers();
let nextSent = 0;
let readDispatched, readReturned, firstChunk;
const latency = createLatencyRun({ fixture: 'workbench-v1', corpus: 'paging-v1', model });
const report = { platform: process.platform, arch: process.arch, background, timings: {}, checks: [], requests: [], latency };
const errors = [];
const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
	try {
		assert.equal(req.headers.authorization, undefined);
		assert.equal(req.headers['x-api-key'], undefined);
		if (req.url === '/v1/models') {
			report.requests.push('models');
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data: [{ id: model, context_window: 65536 }] }));
			return;
		}
		let body = '';
		for await (const chunk of req) { body += chunk; }
		if (req.url === '/v1/embeddings') {
			const { input } = JSON.parse(body);
			report.requests.push('embedding');
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }));
			return;
		}
		assert.equal(req.url, '/v1/chat/completions');
		const { messages, tools } = JSON.parse(body);
		const lastUser = messages.findLast(message => message.role === 'user');
		const deletion = [deletePrompt, proposedPrompt].find(prompt => JSON.stringify(lastUser.content).includes(prompt));
		if (deletion) {
			const explicit = deletion === deletePrompt;
			const results = messages.filter(message => message.role === 'tool');
			const files = explicit ? ['legacy.ts', 'old-helper.ts'] : ['old-helper.ts'];
			assert.ok(tools.some(tool => tool.function.name === 'delete_file'));
			if (results.length) {
				assert.deepEqual(results.map(result => result.tool_call_id), files.map(file => 'delete_' + file));
				assert.match(results[0].content, /已删除/);
				if (explicit) { assert.match(results[1].content, /^\[denied\]/); }
			}
			const delta = results.length ? { content: explicit ? rejectedDeleteReply : approvedDeleteReply }
				: { tool_calls: files.map((file, index) => ({ index, id: 'delete_' + file, type: 'function',
					function: { name: 'delete_file', arguments: JSON.stringify({ path: 'src/' + file }) } })) };
			report.requests.push(results.length ? 'delete results' : 'request deletions');
			res.setHeader('Content-Type', 'text/event-stream');
			for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: results.length ? 'stop' : 'tool_calls' }]) {
				res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
			}
			res.end('data: [DONE]\n\n');
			return;
		}
		const retry = JSON.stringify(lastUser.content).includes(compare) && !tools?.some(tool => tool.function.name === 'write_file');
		if (retry || JSON.stringify(lastUser.content).includes(laterPrompt)) {
			if (retry) {
				assert.ok(tools.some(tool => tool.function.name === 'read_file'));
				assert.ok(!tools.some(tool => /edit_file|web_fetch|run_command|Agent/.test(tool.function.name)));
				assert.equal(messages.filter(message => message.role === 'user').length, 1);
				for (const forbidden of ['export const PAGE_SIZE = 50;', 'last-line.ts', laterPrompt, laterReply, reply, '这段草稿不参与重试']) {
					assert.ok(!body.includes(forbidden), 'A removed or later source leaked into retry');
				}
			}
			report.requests.push(retry ? 'read-only retry without selection' : 'later turn');
			res.setHeader('Content-Type', 'text/event-stream');
			res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: retry ? readOnlyReply : laterReply }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
			return;
		}
		const approvalCase = [declinePrompt, stopApprovalPrompt, withdrawPrompt].find(prompt =>
			messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(prompt)));
		if (approvalCase) {
			const result = messages.find(message => message.role === 'tool' && message.tool_call_id === 'approval');
			let delta;
			if (result) {
				assert.notEqual(approvalCase, stopApprovalPrompt, 'Cancelled turn scheduled another request');
				assert.match(result.content, /^\[denied\]/);
				if (approvalCase === withdrawPrompt) {
					assert.match(result.content, /审批已失效/);
					assert.ok(!tools.some(tool => tool.function.name === 'run_command'));
				}
				report.requests.push(approvalCase === declinePrompt ? 'skipped command' : 'withdrawn approval');
				delta = { content: approvalCase === declinePrompt ? declineReply : withdrawReply };
			} else {
				report.requests.push('request command approval');
				const commands = [];
				if (approvalCase === stopApprovalPrompt) {
					commands.push({ id: 'partial', name: 'write_file', input: { path: 'partial.txt', content: 'committed' } });
				}
				commands.push({ id: 'approval', name: 'run_command', input: { command: 'npm test' } });
				delta = { tool_calls: commands.map(({ id, name, input }, index) => ({ index, id, type: 'function',
					function: { name, arguments: JSON.stringify(input) } })) };
			}
			res.setHeader('Content-Type', 'text/event-stream');
			for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: result ? 'stop' : 'tool_calls' }]) {
				res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
			}
			res.end('data: [DONE]\n\n');
			return;
		}
		if (messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(pausePrompt))) {
			const results = messages.filter(message => message.role === 'tool');
			const write = results.length < 2;
			const name = results.length ? 'second.txt' : 'first.txt';
			if (results.length === 1) {
				assert.equal(results[0].tool_call_id, 'write_0');
				assert.doesNotMatch(results[0].content, /^\[(error|denied|cancelled)\]/);
				report.requests.push('first write completed');
				firstWritten.resolve();
				await nextWrite.promise;
			} else if (write) {
				report.requests.push('request two edits');
			} else {
				assert.deepEqual(results.map(result => result.tool_call_id), ['write_0', 'write_1']);
				assert.match(results[1].content, /^\[denied\].*只读/);
				assert.equal(messages.at(-1).role, 'user');
				assert.equal(messages.at(-1).content, '只读');
				assert.ok(tools.some(tool => tool.function.name === 'read_file'));
				assert.ok(!tools.some(tool => /write_file|edit_file|run_command|web_fetch|Agent/.test(tool.function.name)));
				report.requests.push('read-only supplement after denied write');
			}
			res.setHeader('Content-Type', 'text/event-stream');
			const delta = write ? { tool_calls: [{ index: 0, id: 'write_' + results.length, type: 'function',
				function: { name: 'write_file', arguments: JSON.stringify({ path: name, content: name }) } }] } : { content: pauseReply };
			for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: write ? 'tool_calls' : 'stop' }]) {
				res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
			}
			res.end('data: [DONE]\n\n');
			return;
		}
		if (messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(cancelPrompt))) {
			report.requests.push('cancelled');
			started.resolve();
			await releaseLateReply.promise;
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.end('data: {"choices":[{"delta":{"content":"unexpected-late-reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
			return;
		}
		if (messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(retryDraft))) {
			const selected = messages.filter(message => message.role === 'user' && JSON.stringify(message.content).includes(retryDraft)).at(-1);
			assert.ok(JSON.stringify(selected.content).includes('export'));
			assert.ok(!JSON.stringify(selected.content).includes(marker));
			report.requests.push('rejected');
			if (report.requests.filter(request => request === 'rejected').length === 2) {
				pending.resolve();
				await release.promise;
			}
			res.writeHead(401).end();
			return;
		}
		const probe = messages.some(message => message.content === 'Reply with OK.');
		const tool = messages.find(message => message.role === 'tool');
		const excerpt = messages.find(message => message.role === 'user' && JSON.stringify(message.content).includes(excerptPrompt));
		if (excerpt) {
			assert.ok(JSON.stringify(excerpt.content).includes(selection));
			assert.ok(!JSON.stringify(excerpt.content).includes('已核对示例文件'));
		}
		const search = messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(searchPrompt));
		if (search) { assert.ok(messages.some(message => message.role === 'system' && JSON.stringify(message.content).includes(marker))); }
		const read = !probe && !tool && !excerpt && !search;
		if (tool) { assert.ok(JSON.stringify(tool.content).includes(marker)); }
		if (read) {
			assert.ok(messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(draft)));
			assert.ok(tools.some(tool => tool.function.name === 'read_file'));
		}
		report.requests.push(probe ? 'probe' : excerpt ? 'excerpt' : search ? 'search' : read ? 'request' : 'read_file result');
		res.setHeader('Content-Type', 'text/event-stream');
		const send = (delta, finish_reason) => res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n');
		if (read) {
			send({ content: toolPreamble }, null);
			readDispatched = performance.now();
			send({ tool_calls: [{ index: 0, id: 'check_paging', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'paging.ts' }) } }] }, null);
		} else if (tool && !nextSent) {
			readReturned = performance.now();
			send({ reasoning_content: 'fixture-internal-reasoning' }, null);
			firstChunk = performance.now();
			send({ content: firstFragment }, null);
			await showNext.promise;
			nextSent = performance.now();
			send({ content: nextFragment }, null);
			await finishAnswer.promise;
			send({ content: reply.slice(firstFragment.length + nextFragment.length) }, null);
		} else {
			send({ content: probe ? 'OK' : excerpt ? excerptReply : search ? searchReply : reply }, null);
		}
		send({}, read ? 'tool_calls' : 'stop');
		res.end('data: [DONE]\n\n');
	} catch (error) {
		errors.push(error.message);
		res.writeHead(400).end();
	}
});

let app, page;
async function open(folder, suffix, settings = {}, args = []) {
	const profile = path.join(tmp, suffix);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false, ...settings,
	}));
	const start = performance.now();
	app = await launchDesktop(folder, profile, path.join(tmp, 'extensions'), [...args, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => errors.push(error.message));
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await page.locator('.studio-setup:visible').click({ trial: true });
	report.timings[suffix + 'ReadyMs'] = Math.round(performance.now() - start);
	latency.samples.push({ scenario: 'cold', turn: suffix, metrics: { readyMs: report.timings[suffix + 'ReadyMs'], ...await sampleDesktopMemory(app) } });
}

async function resize(width, height, sidebar) {
	await (await app.browserWindow(page)).evaluate((w, [width, height]) => w.setSize(width, height), [width, height]);
	await page.waitForFunction(w => window.innerWidth === w, width);
	await page.locator('.studio-session-navigation').waitFor({ state: sidebar ? 'visible' : 'hidden' });
	await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	const visible = await page.evaluate(() => ['.studio-title-project', '.studio-setup', '.studio-example', '.studio-composer-approval', '.chat-execute-toolbar'].every(selector => {
		const rect = document.querySelector(selector)?.getBoundingClientRect();
		return rect && rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
	}));
	assert.ok(visible, 'Clipped controls at ' + width);
	const insets = await page.locator('.studio-thread .chat-input-container:visible').evaluate(container => {
		const box = container.getBoundingClientRect();
		const editor = container.querySelector('.monaco-editor[role=code]').getBoundingClientRect();
		return [editor.left - box.left, box.right - editor.right];
	});
	assert.ok(insets.every(inset => Math.abs(inset - 17) < 2), 'Editor insets at ' + width + ': ' + insets);
}

async function capture(name) {
	// Playwright clips zoomed Electron screenshots to the CSS viewport. Capture
	// the native content area so the 200% evidence includes all four edges.
	const png = await (await app.browserWindow(page)).evaluate(async win => {
		return (await win.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64');
	});
	await fs.writeFile(path.join(evidence, name + '.png'), Buffer.from(png, 'base64'));
}

async function restartProject() {
	app = await launchDesktop(workspace, path.join(tmp, 'project'), path.join(tmp, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => errors.push(error.message));
}

async function openExcerptInputs() {
	await page.locator('.studio-session-row').filter({ hasText: '会话片段' }).first().click({ timeout: 45000 });
	await page.locator('.studio-thread:visible .interactive-response').getByText(excerptReply, { exact: false }).last().waitFor();
	const history = page.locator('.studio-inspector:visible');
	if (!await history.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await history.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	return history;
}

// Identify the actual target of the workbench jump. Only remove that synthetic
// source, and only when the referring session is open in our temporary project.
async function excerptSession(origin, remove = false) {
	return page.locator('.studio-thread:visible').evaluate(async (container, { workspace, question, answer, origin, remove, forbidden }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IChatService }, { IWorkspaceContextService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/chatService/chatService',
				'platform/workspace/common/workspace', 'base/common/uri'].map(name => import(base + name + '.js')));
		const { model, chat, folders } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			model: a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode))?.viewModel?.model,
			chat: a.get(IChatService), folders: a.get(IWorkspaceContextService).getWorkspace().folders,
		}));
		if (folders.length !== 1 || folders[0].uri.toString() !== URI.file(workspace).toString()) { throw new Error('Unexpected fixture workspace'); }
		const requests = model?.getRequests();
		const turn = requests?.[0];
		if (requests?.length !== 1 || !turn.message.text.includes(question) || !turn.response?.response.getMarkdown().includes(answer)) {
			throw new Error('Unexpected active fixture turn');
		}
		const current = { session: model.sessionResource.toString(), request: turn.id };
		if (!origin) { return current; }
		if (current.session === origin.session) { throw new Error('Expected a separate referring session'); }
		const variables = turn.variableData.variables;
		const record = JSON.stringify([variables, turn.response.result?.metadata?.studioInput]);
		if (forbidden.some(value => record.includes(value))) { throw new Error('Source content leaked into the saved reference or input record'); }
		const entries = await chat.getLocalSessionHistory();
		const targets = entries.filter(item => item.sessionResource.toString() === origin.session);
		if (remove) {
			const references = variables.filter(entry => entry.kind === 'sessionReference');
			const reference = references[0];
			if (targets.length !== 1 || references.length !== 1 || reference.value.toString() !== origin.session
				|| reference.excerpt?.role !== 'assistant' || reference.excerpt.requestId !== origin.request) {
				throw new Error('Could not bind the direct reference to the original fixture answer');
			}
			await chat.removeHistoryEntry(targets[0].sessionResource);
		} else if (targets.length) { throw new Error('Removed source returned to chat history'); }
		return current;
	}, {
		workspace, question: origin ? excerptPrompt : draft, answer: origin ? excerptReply : reply, origin, remove,
		forbidden: [selection, firstFragment, marker, 'fixture-internal-reasoning'],
	});
}

async function exercise() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await fs.writeFile(path.join(workspace, 'paging.ts'), source);
	await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
	const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
	if (!background) {
		await open(undefined, 'empty');
		assert.equal(await page.locator('.studio-setup').innerText(), '打开项目');
		await capture('empty');
		await app.close();
	}
	await open(workspace, 'project');
	assert.equal(await page.locator('.studio-setup').innerText(), '连接模型');
	assert.equal(await page.locator('.studio-title-project').innerText(), '示例项目');
	assert.equal(await page.locator('.studio-home:visible').count(), 1);
	assert.equal(await page.locator('.studio-settings-button:visible').count(), 1);
	await page.locator('.studio-new-button[aria-current=true]').waitFor();
	assert.equal(await page.locator('.studio-nav-rail').evaluate(node => node.getBoundingClientRect().width), 52);
	for (const width of [1250, 1512, 900, 760, 759, 600, 899, 900, 1250]) {
		await resize(width, width === 600 ? 440 : width === 1512 ? 859 : width < 1000 ? 650 : 800, width >= 900 || width === 760);
		await capture('connect-' + width);
	}
	report.checks.push(background ? 'Pre-opened project, connect, project breadcrumb, responsive sidebar' : 'Open project, connect, project breadcrumb, responsive sidebar');
	const sidebarToggle = page.locator('.studio-window-button[aria-pressed]');
	await sidebarToggle.click();
	await resize(600, 440, false);
	await resize(1250, 800, false);
	await sidebarToggle.click();
	await page.locator('.studio-session-navigation:visible').waitFor();
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await capture('connect-dark');
	await resize(600, 440, false);
	await capture('connect-dark-600');
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	await resize(1250, 800, true);
	report.checks.push('Manual sidebar preference, dark and light themes');
	const search = page.locator('.studio-nav-search-toggle');
	await search.focus();
	await page.keyboard.press('Enter');
	const filter = page.locator('.studio-nav-filter');
	await filter.fill('不存在');
	await page.keyboard.press('Escape');
	assert.equal(await filter.inputValue(), '');
	await page.keyboard.press('Escape');
	await page.locator('.studio-nav-search-toggle:focus').waitFor();
	const editor = page.locator('.studio-thread .interactive-input-part .monaco-editor[role="code"]:visible').last();
	const typing = editor.locator('textarea:visible, .native-edit-context:visible').first();
	await typing.focus();
	await page.keyboard.insertText(draft);
	// Observe real service events in addition to comparing the final files.
	// A create followed by a delete would otherwise be invisible.
	const observer = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/';
		const [contributions, ai, files, workspace] = await Promise.all([
			'vs/workbench/common/contributions.js', 'vs/platform/ai/browser/aiAgentService.js',
			'vs/platform/files/common/files.js', 'vs/platform/workspace/common/workspace.js',
		].map(module => import(base + module)));
		return contributions.WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const context = accessor.get(workspace.IWorkspaceContextService);
			const counts = { tools: 0, writes: 0, agentSteps: 0 };
			const agent = accessor.get(ai.IAIAgentService).onDidAddStep(step => {
				counts.agentSteps++;
				if (step.type === 'tool_use') { counts.tools++; }
			});
			const file = accessor.get(files.IFileService).onDidRunOperation(operation => {
				if (context.isInsideWorkspace(operation.resource) || operation.target && context.isInsideWorkspace(operation.target.resource)) {
					counts.writes++;
				}
			});
			return () => { agent.dispose(); file.dispose(); return counts; };
		});
	});
	const example = page.locator('.studio-example');
	await example.focus();
	await page.keyboard.press('Enter');
	const dialog = page.getByRole('dialog', { name: '修正分页上限' });
	await dialog.waitFor();
	await dialog.getByRole('button', { name: '补上选区，比较结果' }).click();
	assert.match(await dialog.locator('pre').innerText(), /Math.min/);
	await capture('example');
	await page.keyboard.press('Escape');
	await page.locator('.studio-example:focus').waitFor();
	await editor.locator('.view-lines').getByText(draft).waitFor();
	report.offline = await observer.evaluate(stop => stop());
	await observer.dispose();
	assert.deepEqual(report.offline, { tools: 0, writes: 0, agentSteps: 0 });
	assert.deepEqual(report.requests, []);
	assert.deepEqual(await fs.readdir(workspace), ['paging.ts']);
	assert.equal(await fs.readFile(path.join(workspace, 'paging.ts'), 'utf8'), source);
	assert.equal(await page.locator('.studio-session-row').count(), 0);
	report.checks.push('Keyboard search, offline example, draft and focus');
	await page.locator('.studio-composer-approval').click();
	await page.locator('.studio-settings-editor:visible').waitFor();
	assert.equal(await page.getByText('搜索项目文件').count(), 0);
	await page.keyboard.press('Escape');
	await page.locator('.studio-settings-editor:visible').waitFor({ state: 'hidden' });
	await editor.locator('.view-lines').getByText(draft).waitFor();
	await page.locator('.studio-setup').focus();
	await page.keyboard.press('Enter');
	const field = label => page.getByLabel(label, { exact: true });
	await field('配置名称').fill('本机测试');
	await field('模型 ID').fill(model);
	await field('服务地址').fill(endpoint);
	const keyless = page.locator('.model-configuration-keyless input');
	assert.equal(await keyless.isChecked(), false);
	await keyless.check();
	await field('服务地址').fill(endpoint + '/changed');
	assert.equal(await keyless.isChecked(), false);
	await field('服务地址').fill(endpoint);
	await keyless.check();
	await page.locator('.model-configuration-fetch-models').click();
	await page.locator('.model-configuration-model-id-trigger:visible').waitFor();
	const checks = page.locator('.model-configuration-check');
	await checks.nth(1).click();
	await page.locator('.model-configuration-check[data-state=verified]').nth(1).waitFor();
	for (const kind of ['models', 'chat']) {
		const result = page.locator('.model-configuration-check-result[data-capability=' + kind + '][data-state=verified]');
		await result.locator('time').waitFor();
		assert.ok((await result.locator('.check-target').innerText()).includes(new URL(endpoint).origin));
	}
	assert.equal(await page.locator('.model-configuration-check[data-state=unverified]').count(), 2);
	await capture('model');
	await page.locator('.model-configuration-save-btn').click();
	await page.locator('.model-configuration-list-item.selected').waitFor();
	await page.getByRole('button', { name: '保存配置' }).waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-welcome:visible').waitFor();
	await page.locator('.studio-setup').waitFor({ state: 'hidden' });
	await editor.locator('.view-lines').getByText(draft).waitFor();
	await capture('ready');
	const picker = page.locator('.studio-model-picker .model-picker-name:visible').last();
	await picker.click();
	const slider = page.getByRole('slider', { name: '推理强度' });
	await slider.waitFor();
	await slider.focus();
	await page.keyboard.press('End');
	await page.waitForFunction(() => document.querySelector('.studio-reasoning-fill')?.getAnimations({ subtree: true }).some(a => a.animationName === 'studio-reasoning-flow' && a.playbackRate > 1));
	await page.keyboard.press('Escape');
	await slider.waitFor({ state: 'hidden' });
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await picker.click();
	await slider.waitFor();
	assert.equal(await page.locator('.studio-reasoning-fill').evaluate(node => node.getAnimations({ subtree: true }).some(a => a.animationName === 'studio-reasoning-flow')), false);
	await page.keyboard.press('Escape');
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	report.checks.push('Independent approval and model controls, accelerated and reduced motion');
	report.checks.push('Loopback opt-in, model discovery, chat probe, draft survives configuration');
	const readTiming = await observeTool(page, 'read_file', 'check_paging');
	await typing.focus();
	const sent = performance.now();
	await page.keyboard.press('Enter');
	await page.locator('.studio-thread .studio-welcome:visible').waitFor({ state: 'hidden' });
	report.timings.leaveHomeMs = Math.round(performance.now() - sent);
	await page.getByText(firstFragment, { exact: false }).last().waitFor({ timeout: 30000 });
	report.timings.firstTextMs = Math.round(performance.now() - sent);
	assert.equal(await page.getByText(reply, { exact: false }).count(), 0);
	showNext.resolve();
	await page.getByText(firstFragment + nextFragment, { exact: false }).last().waitFor();
	report.timings.streamUpdateMs = Math.round(performance.now() - nextSent);
	assert.equal(await page.getByText('fixture-internal-reasoning').count(), 0);
	finishAnswer.resolve();
	await page.getByText(reply, { exact: false }).last().waitFor({ timeout: 30000 });
	report.timings.replyMs = Math.round(performance.now() - sent);
	const readTool = await readTiming();
	await page.locator('.studio-session-row[aria-current=true]').waitFor();
	assert.equal((await page.locator('.studio-thread:visible').last().innerText()).split(firstFragment).length, 2);
	assert.ok(!(await page.locator('.studio-thread:visible').last().innerText()).includes(toolPreamble));
	report.checks.push('Two visible SSE fragments before completion, without a duplicate reply or private reasoning');
	await capture('reply');
	const showPanel = performance.now();
	await page.locator('.studio-review:visible').click();
	const inspector = page.locator('.studio-inspector:visible');
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const attempts = inspector.locator('.studio-input-attempt');
	await attempts.nth(1).waitFor();
	report.timings.showInputsMs = Math.round(performance.now() - showPanel);
	await inspector.locator('.studio-inspector-status').filter({ hasText: '已结束' }).waitFor();
	assert.match(await attempts.nth(0).innerText(), /HTTP 200/);
	assert.match(await attempts.nth(1).innerText(), /1 项工具结果/);
	assert.equal(await inspector.locator('.studio-inspector-tabs').isVisible(), false);
	const inputLabel = await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).getAttribute('aria-label');
	assert.match(inputLabel, /本轮输入，[1-9]\d* 项/);
	assert.equal(await inspector.locator('.studio-inspector-tabs button[aria-selected=true]').getAttribute('aria-label'), inputLabel);
	await capture('inputs');
	await inspector.screenshot({ path: path.join(evidence, 'inspector.png'), scale: 'css' });
	const second = attempts.nth(1);
	await second.locator('summary').focus();
	await page.keyboard.press('Enter');
	await second.locator('.studio-input-budget').waitFor();
	await second.locator('.studio-window-source').filter({ hasText: '模型列表声明' }).waitFor();
	const budget = await second.locator('.studio-input-budget').evaluate(node => ({ estimated: node.value, limit: node.max }));
	assert.ok(budget.estimated > 0 && budget.estimated < budget.limit);
	assert.match(await second.locator('.studio-request-sources').innerText(), /本轮提问\s*原文/);
	assert.match(await second.locator('.studio-request-count').last().innerText(), /工具结果.*原文 1/);
	await inspector.screenshot({ path: path.join(evidence, 'request-detail.png'), scale: 'css' });
	await page.keyboard.press('Space');
	await second.locator('.studio-input-budget').waitFor({ state: 'hidden' });
	await attempts.first().locator('summary').click();
	await attempts.first().locator('.studio-input-budget').waitFor();
	assert.equal(await attempts.first().locator('.studio-request-count').filter({ hasText: '工具结果' }).count(), 0);
	await attempts.first().locator('summary').click();
	report.checks.push('Keyboard disclosure shows separate estimated input budgets and tool result sources for each request');
	const showResult = async pane => {
		await pane.locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
		await pane.getByRole('button', { name: '执行过程', exact: true }).click();
		const run = pane.locator('.studio-run-result[data-status=success]');
		await run.getByText('发出 2 次，收到 2 次响应').waitFor();
		assert.ok(!(await run.innerText()).includes('没有最终回答'));
	};
	await showResult(inspector);
	await inspector.locator('.studio-inspector-event').filter({ hasText: '执行说明' }).waitFor();
	await capture('run-result');
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const hidePanel = performance.now();
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	report.timings.hideInputsMs = Math.round(performance.now() - hidePanel);
	// The loopback answer is deliberately paced by the test. The first chunk
	// starts at the provider, firstTextMs ends at the visible workbench reply.
	latency.samples.push({
		scenario: 'cold', turn: 'paging', tools: [readTool], metrics: {
			firstFeedbackMs: report.timings.leaveHomeMs, firstChunkMs: firstChunk - sent,
			firstTextMs: report.timings.firstTextMs, streamUpdateMs: report.timings.streamUpdateMs,
			replyMs: report.timings.replyMs, toolRoundTripMs: readReturned - readDispatched,
			showInputsMs: report.timings.showInputsMs, hideInputsMs: report.timings.hideInputsMs,
			...await sampleDesktopMemory(app),
		},
	});
	report.checks.push('Inspector shows separate submission and tool-result requests');
	assert.deepEqual(report.requests, ['models', 'probe', 'request', 'read_file result']);
	assert.deepEqual(errors, []);
	report.checks.push('Real read_file, visible reply, selected conversation, no credentials sent');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await page.locator('.studio-composer-leading > .codicon-add').click();
	await page.getByText('引入旧会话', { exact: true }).first().waitFor();
	await page.keyboard.press('Home');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	const rows = page.locator('.quick-input-widget .monaco-list-row');
	await rows.filter({ hasText: 'paging.ts' }).first().click();
	await rows.filter({ hasText: '第 1 轮 · 回答' }).first().click();
	const excerptText = page.locator('.studio-session-excerpt textarea');
	await excerptText.waitFor();
	const start = (await excerptText.inputValue()).indexOf(selection);
	assert.ok(start >= 0);
	await excerptText.evaluate((node, [start, length]) => node.setSelectionRange(start, start + length), [start, selection.length]);
	await page.getByText('加入本轮', { exact: true }).click();
	await excerptText.waitFor({ state: 'hidden' });
	await typing.focus();
	await page.keyboard.insertText(excerptPrompt);
	await editor.locator('.view-lines').getByText(excerptPrompt).waitFor();
	const send = page.locator('.studio-thread .chat-execute-toolbar .action-item:not(.disabled) .codicon-arrow-up:visible');
	await send.click();
	await page.getByText(excerptReply, { exact: false }).last().waitFor();
	report.checks.push('Only the selected part of a previous answer reaches the endpoint');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await typing.focus();
	await page.keyboard.insertText(cancelPrompt);
	const cancelSent = performance.now();
	await send.click();
	await Promise.race([started.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Missing cancellable request')), 6000).unref())]);
	const cancelButton = page.locator('.studio-thread .chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop)').first();
	const stopRequested = performance.now();
	await cancelButton.click();
	releaseLateReply.resolve();
	await cancelButton.waitFor({ state: 'hidden' });
	const ended = performance.now();
	latency.samples.push({ scenario: 'warm', turn: 'cancel', metrics: { stopMs: ended - stopRequested, totalMs: ended - cancelSent } });
	await page.locator('.studio-review:visible').click();
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	await inspector.locator('.studio-input-cancelled').waitFor();
	assert.match(await attempts.first().innerText(), /提交后取消/);
	assert.equal(await page.getByText('unexpected-late-reply').count(), 0);
	await capture('cancelled');
	await inspector.getByRole('button', { name: '开启索引' }).click();
	await inspector.getByText(/1 个文件 · [1-9]/).waitFor();
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	report.checks.push('Cancellation retains pending request evidence and discards late results');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await typing.focus();
	await page.keyboard.insertText(searchPrompt);
	await send.click();
	await page.getByText(searchReply, { exact: false }).last().waitFor();
	await page.locator('.studio-review:visible').click();
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	await inspector.getByRole('button', { name: /paging.ts.*检索/ }).first().waitFor();
	await capture('search');
	await inspector.getByRole('button', { name: '关闭索引' }).click();
	await inspector.getByText('索引已关闭', { exact: true }).waitFor();
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	report.checks.push('Workspace index with synthetic embeddings sends a source snippet and records the matching reference');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await typing.focus();
	await page.keyboard.insertText(pausePrompt);
	await send.click();
	await Promise.race([firstWritten.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Missing first edit')), 12000).unref())]);
	const firstPath = path.join(workspace, 'first.txt');
	const firstStat = await fs.stat(firstPath, { bigint: true });
	assert.equal(await fs.readFile(firstPath, 'utf8'), 'first.txt');
	const controls = page.locator('.studio-execution-controls:visible');
	const pauseRequested = performance.now();
	await controls.locator('.studio-execution-pause').click();
	await controls.getByText('正在暂停', { exact: true }).waitFor();
	assert.equal(await controls.locator('.studio-execution-resume:visible').count(), 0);
	await capture('pausing');
	const boundaryReleased = performance.now();
	nextWrite.resolve();
	await controls.getByText('已暂停', { exact: true }).waitFor();
	const paused = performance.now();
	assert.equal(await page.locator('.studio-thread:visible').getByText('正在处理', { exact: true }).filter({ visible: true }).count(), 0);
	const supplement = controls.locator('.studio-execution-supplement');
	await supplement.fill('只读');
	assert.equal(await controls.locator('.studio-execution-readonly').isChecked(), true);
	await supplement.press('Escape');
	await page.keyboard.insertText('保留下一轮草稿');
	await editor.locator('.view-lines').getByText('保留下一轮草稿').waitFor();
	assert.equal(await supplement.inputValue(), '只读');
	await capture('paused');
	await (await app.browserWindow(page)).evaluate(w => w.setSize(600, 440));
	await page.waitForFunction(() => innerWidth === 600);
	await controls.locator('.studio-execution-resume').click({ trial: true });
	assert.ok(await controls.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().bottom <= innerHeight));
	await capture('paused-600');
	await (await app.browserWindow(page)).evaluate(w => w.setSize(1250, 800));
	await page.waitForFunction(() => innerWidth === 1250);
	const resumed = performance.now();
	await supplement.press('Enter');
	await page.getByText(pauseReply, { exact: false }).last().waitFor();
	latency.samples.push({ scenario: 'warm', turn: 'pause-write', metrics: {
		pauseMs: paused - pauseRequested, pauseHoldMs: boundaryReleased - pauseRequested, resumeMs: performance.now() - resumed,
	} });
	await controls.waitFor({ state: 'hidden' });
	await editor.locator('.view-lines').getByText('保留下一轮草稿').waitFor();
	assert.equal((await fs.stat(firstPath, { bigint: true })).mtimeNs, firstStat.mtimeNs);
	assert.equal(await fs.readFile(firstPath, 'utf8'), 'first.txt');
	assert.ok(!(await fs.readdir(workspace)).includes('second.txt'));
	assert.deepEqual(errors, []);
	await capture('resumed');
	report.checks.push('Pause at boundary, keep next draft, resume read-only in the same turn with one write and one denied tool result');
	await page.locator('.studio-review:visible').click();
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
	const completed = inspector.locator('.studio-inspector-event').filter({ hasText: 'first.txt' }).first();
	const milestones = inspector.locator('.studio-run-controls');
	await milestones.locator('summary').focus();
	await page.keyboard.press('Enter');
	await milestones.getByText('补充要求已随第 3 次请求发出').waitFor();
	assert.deepEqual(await milestones.locator('li:not([data-step])').allTextContents(), ['请求暂停', '已暂停', '以只读模式继续', '补充要求已随第 3 次请求发出']);
	await milestones.locator('li').last().evaluate(element => element.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
	await inspector.screenshot({ path: path.join(evidence, 'run-controls.png'), scale: 'css' });
	await completed.locator('summary').focus();
	assert.equal(await completed.evaluate(node => node.open), false);
	await page.keyboard.press('Enter');
	await completed.locator('pre').first().waitFor();
	await page.keyboard.press('Space');
	await completed.locator('pre').first().waitFor({ state: 'hidden' });
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	await inspector.getByText('暂停后补充', { exact: true }).first().waitFor();
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	report.checks.push('Keyboard expands and collapses the completed tool, and the supplement has its own source');
	const skip = page.locator('.chat-confirmation-widget2 .monaco-button.secondary:visible').filter({ hasText: /^(Skip|跳过)$/ }).first();
	for (const text of [declinePrompt, withdrawPrompt, stopApprovalPrompt]) {
		await page.locator('.studio-new-button').click();
		await page.locator('.studio-welcome:visible').waitFor();
		await typing.focus();
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
		await page.keyboard.insertText(text);
		await send.click();
		await skip.waitFor();
		const approvalVisible = performance.now();
		await controls.getByText('等待确认', { exact: true }).waitFor();
		if (text === declinePrompt) {
			const body = (await page.locator('.studio-thread:visible').last().innerText()).replaceAll('\u00a0', ' ');
			for (const label of ['目的', 'npm test', '工作目录', '写入范围', '网络权限', '跳过后']) { assert.ok(body.includes(label), label); }
			await capture('approval');
			const skipped = performance.now();
			await skip.click();
			await page.getByText(declineReply, { exact: false }).last().waitFor();
			latency.samples.push({ scenario: 'warm', turn: 'skip-command', tools: [
				{ name: 'run_command', id: 'approval', approval: 'automated', approvalMs: skipped - approvalVisible },
			] });
		} else if (text === withdrawPrompt) {
			await controls.locator('.studio-execution-pause').click();
			await controls.getByText('已暂停', { exact: true }).waitFor();
			await skip.waitFor({ state: 'hidden' });
			await controls.locator('.studio-execution-readonly').check();
			await controls.locator('.studio-execution-resume').click();
			await page.getByText(withdrawReply, { exact: false }).last().waitFor();
		} else {
			await page.locator('.studio-thread .chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop)').first().click();
			await skip.waitFor({ state: 'hidden' });
			await page.locator('.studio-review:visible').click();
			await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
			await inspector.locator('.studio-input-cancelled').filter({ hasText: '已写入 1 个文件' }).waitFor();
			assert.equal(await fs.readFile(path.join(workspace, 'partial.txt'), 'utf8'), 'committed');
			await capture('stopped-partial');
			await inspector.locator('.studio-inspector-close').click();
			await inspector.waitFor({ state: 'hidden' });
		}
		await controls.waitFor({ state: 'hidden' });
	}
	report.checks.push('Command scope is visible, skip and pause invalidate approval, stop records the earlier file change');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	const quick = page.locator('.quick-input-widget input:visible').first();
	const cards = page.locator('.interactive-input-part:visible .studio-attachment-card');
	const attached = cards.first();
	const preview = page.locator('.studio-file-selection .monaco-editor').first();
	const attachFile = async name => {
		await page.locator('.studio-composer-leading > .codicon-add').click();
		await page.getByText('搜索项目文件', { exact: true }).first().waitFor();
		await page.keyboard.press('Home');
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await quick.fill(name);
		await rows.filter({ hasText: name }).first().click();
		await cards.filter({ hasText: name }).first().waitFor();
	};

	// Add the large fixture only after the original one-file index test.
	const large = 'last-line.ts';
	const lastLine = 'export const PAGE_SIZE = 50;';
	const neighbor = '123456789';
	const largeSource = (neighbor + '\n').repeat(3000) + lastLine + '\n';
	assert.equal(Buffer.byteLength(largeSource), 30_029);
	await fs.writeFile(path.join(workspace, large), largeSource);
	const beforePreview = report.requests.length;
	await attachFile(large);
	const largeRow = rows.filter({ hasText: large }).first();
	await page.locator('.studio-draft-sources').click();
	await largeRow.filter({ hasText: '预计截断' }).waitFor();
	assert.match(await page.locator('.quick-input-widget:visible .quick-input-title').innerText(), /本轮资料.*24 KiB.*48 KiB/);
	assert.match(await largeRow.innerText(), /预计截断.*24 KiB/);
	const automatic = rows.filter({ hasText: '固定规则与自动资料' });
	assert.match(await automatic.innerText(), /只读/);
	assert.match(await automatic.innerText(), /检索/);
	await capture('draft-budget');
	await largeRow.click();
	await preview.waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
	const rangeStatus = page.locator('.studio-selection-actions [aria-live]');
	await rangeStatus.filter({ hasText: '超过 24 KiB' }).waitFor();
	const useSelection = page.getByText('使用选区', { exact: true });
	assert.equal(await useSelection.getAttribute('aria-disabled'), 'true');
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
	// Move across the final newline and select exactly the marker. On macOS
	// Home and End move to document boundaries instead of line boundaries.
	await page.keyboard.press('ArrowLeft');
	for (let i = 0; i < lastLine.length; i++) { await page.keyboard.press('Shift+ArrowLeft'); }
	await rangeStatus.filter({ hasText: '第 3001 行 1 列至第 3001 行 29 列' }).waitFor();
	await capture('selection-3001');
	await useSelection.click();
	await preview.waitFor({ state: 'hidden' });
	const selectedCard = page.locator('.interactive-input-part:visible .studio-attachment-card[aria-label*="3001"]');
	await selectedCard.waitFor();
	await page.locator('.studio-draft-sources').click();
	await largeRow.filter({ hasText: '预计加入 28 字节' }).waitFor();
	assert.match(await largeRow.innerText(), /3001/);
	assert.doesNotMatch(await largeRow.innerText(), /预计截断/);
	await capture('draft-selection-3001');
	await page.keyboard.press('Escape');
	await largeRow.waitFor({ state: 'hidden' });

	// The whole-file card and the explicit range have distinct attachment IDs.
	await attachFile(large);
	await cards.nth(1).waitFor();
	await page.locator('.interactive-input-part:visible .studio-attachment-card:not([aria-label*="3001"]) .codicon-close').click();
	const note = page.locator('.studio-draft-removal-note:visible');
	await note.filter({ hasText: '其他附件仍引用同一文件' }).waitFor();
	assert.doesNotMatch(await note.innerText(), /检索/);
	assert.equal(await cards.count(), 1);
	await selectedCard.waitFor();
	await capture('draft-removal');
	assert.equal(report.requests.length, beforePreview);
	report.checks.push('Local 30,029-byte preflight, text limits, explicit 28-byte range, and remaining source after removing the whole file');

	// Check the actual loopback payload for both the initial request and its
	// tool-result follow-up, without persisting message bodies in the report.
	const submissions = [];
	const observeSelection = req => {
		if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { return; }
		const chunks = [];
		req.on('data', chunk => chunks.push(chunk));
		req.on('end', () => submissions.push(Buffer.concat(chunks).toString('utf8')));
	};
	server.on('request', observeSelection);
	try {
		await typing.focus();
		await page.keyboard.insertText(compare);
		await send.click();
		await page.getByText(reply, { exact: false }).last().waitFor({ timeout: 30000 });
	} finally { server.off('request', observeSelection); }
	assert.equal(submissions.length, 2);
	for (const body of submissions) {
		const { messages } = JSON.parse(body);
		const question = messages.find(message => message.role === 'user' && JSON.stringify(message.content).includes(compare));
		assert.ok(question && JSON.stringify(question.content).includes(lastLine));
		assert.ok(!body.includes(neighbor));
	}
	assert.equal(await fs.readFile(path.join(workspace, large), 'utf8'), largeSource);
	report.checks.push('Only selected line 3001 reaches the local endpoint on both requests, with the original file intact');
	await typing.focus();
	await page.keyboard.insertText(laterPrompt);
	await send.click();
	await page.getByText(laterReply, { exact: false }).last().waitFor();
	await controls.waitFor({ state: 'hidden' });
	await typing.focus();
	await page.keyboard.insertText('这段草稿不参与重试');
	await page.locator('.studio-review:visible').click();
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	await inspector.getByRole('button', { name: '上一轮' }).click();
	await inspector.getByRole('button', { name: '定位本轮提问' }).click();
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	const original = page.locator('.studio-thread .interactive-request').filter({ hasText: '对照末行设置' }).first();
	const openRetry = async () => {
		// Older requests can be virtualized out of the list after a later answer.
		await page.locator('.studio-thread .interactive-list:visible').first().hover();
		for (let i = 0; i < 6 && !await original.count(); i++) {
			await page.mouse.wheel(0, -800);
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
		}
		await original.getByText(/对照末行设置/).last().hover();
		await original.locator('.request-hover .codicon-replace').click();
		await page.locator('.studio-retry-dialog:visible').waitFor();
	};
	const priorCount = report.requests.length;
	await openRetry();
	const retryDialog = page.locator('.studio-retry-dialog:visible');
	await retryDialog.locator('.studio-retry-source').filter({ hasText: '3001' }).waitFor();
	await retryDialog.locator('.studio-retry-remove').click();
	await retryDialog.locator('.studio-retry-undo').waitFor();
	await page.keyboard.press('Escape');
	await retryDialog.waitFor({ state: 'hidden' });
	await editor.locator('.view-lines').getByText('这段草稿不参与重试').waitFor();
	await openRetry();
	await retryDialog.locator('.studio-retry-remove').click();
	await retryDialog.locator('.studio-retry-undo').waitFor();
	await capture('retry-draft');
	assert.equal(report.requests.length, priorCount);
	await retryDialog.locator('.studio-retry-submit').click();
	await retryDialog.waitFor({ state: 'hidden' });
	await page.getByText(readOnlyReply, { exact: false }).last().waitFor();
	await controls.waitFor({ state: 'hidden' });
	await editor.locator('.view-lines').getByText('这段草稿不参与重试').waitFor();
	assert.deepEqual(report.requests.slice(priorCount), ['read-only retry without selection']);
	await page.locator('.studio-review:visible').click();
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const differences = inspector.locator('.studio-retry-comparison');
	await differences.locator('summary').click();
	await differences.getByText('移除 · 选区').waitFor();
	assert.match(await differences.innerText(), /3001 行.*28 字节/);
	assert.doesNotMatch(await differences.innerText(), /last-line|PAGE_SIZE/);
	await capture('retry-comparison');
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	await typing.focus();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
	await page.keyboard.press('Backspace');
	report.checks.push('A local comparison keeps the draft and later turn, removing the selected line before a fresh read-only request');

	if (process.platform === 'darwin' || process.platform === 'linux') {
		const folder = path.join(workspace, 'src');
		const named = path.join(folder, 'legacy.ts');
		const extra = path.join(folder, 'old-helper.ts');
		const content = 'export const unused = "保留原文";\r\n';
		await fs.mkdir(folder);
		await fs.writeFile(named, 'export const legacy = 1;\n');
		await fs.writeFile(extra, content);
		for (const question of [deletePrompt, proposedPrompt]) {
			await page.locator('.studio-new-button').click();
			await page.locator('.studio-welcome:visible').waitFor();
			await typing.focus();
			await page.keyboard.insertText(question);
			await send.click();
			const card = page.locator('.studio-delete-approval:visible');
			await card.waitFor();
			assert.equal(await card.locator('.studio-delete-path').textContent(), extra);
			assert.equal(await card.locator('.studio-delete-root').textContent(), workspace);
			assert.equal(await card.locator('.studio-delete-size').textContent(), Buffer.byteLength(content) + ' 字节');
			await card.locator('.studio-delete-reject:focus').waitFor();
			const liveText = page.locator('.studio-thread .interactive-response:visible');
			await liveText.getByText('正在处理', { exact: true }).waitFor({ state: 'hidden' });
			await liveText.getByText(/删除文件.*legacy\.ts/).waitFor({ state: 'hidden' });
			assert.deepEqual(await fs.readdir(folder), ['old-helper.ts']);
			let accepted, answered;
			if (question === deletePrompt) {
				await capture('delete-proposal');
				await page.keyboard.press('Escape');
				await page.getByText(rejectedDeleteReply, { exact: false }).last().waitFor();
				assert.equal(await fs.readFile(extra, 'utf8'), content);
			} else {
				accepted = performance.now();
				await card.locator('.studio-delete-confirm').click();
				await page.getByText(approvedDeleteReply, { exact: false }).last().waitFor();
				answered = performance.now();
				assert.deepEqual(await fs.readdir(folder), []);
			}
			await controls.waitFor({ state: 'hidden' });
			await page.locator('.studio-thread .interactive-response').getByText('已删除 1 个文件', { exact: false }).first().waitFor();
			await page.locator('.studio-review:visible').click();
			await inspector.locator('.studio-inspector-metric').filter({ hasText: '变更' }).click();
			const change = inspector.locator('.studio-inspector-change');
			await change.filter({ hasText: question === deletePrompt ? 'legacy.ts' : 'old-helper.ts' }).waitFor();
			assert.equal(await change.count(), 1);
			await change.getByText('删除文件', { exact: true }).waitFor();
			if (question === proposedPrompt) {
				const undoButton = change.getByRole('button', { name: '撤销', exact: true });
				await undoButton.waitFor();
				const reviewReady = performance.now();
				await capture('delete-review');
				const undo = performance.now();
				await undoButton.click();
				await change.getByText('已撤销').waitFor();
				latency.samples.push({ scenario: 'warm', turn: 'confirm-delete', metrics: {
					approvalToReplyMs: answered - accepted, reviewReadyMs: reviewReady - accepted, undoMs: performance.now() - undo,
				} });
				assert.equal(await fs.readFile(extra, 'utf8'), content);
			}
			await inspector.locator('.studio-inspector-close').click();
			await inspector.waitFor({ state: 'hidden' });
		}
		report.checks.push('Native deletion of the exact named file, refusal of a sibling, a separate explicit approval and byte-for-byte undo');
	}

	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await attachFile('paging.ts');
	await page.locator('.studio-draft-sources').click();
	await rows.filter({ hasText: 'paging.ts' }).first().click();
	await preview.waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
	for (let i = 0; i < 6; i++) { await page.keyboard.press('Shift+ArrowRight'); }
	await capture('selection');
	await page.getByText('使用选区', { exact: true }).click();
	await preview.waitFor({ state: 'hidden' });
	await attached.waitFor();
	const closeGeometry = await attached.evaluate(chip => {
		const box = chip.getBoundingClientRect();
		const close = chip.querySelector('.codicon-close').getBoundingClientRect();
		return { size: close.width, offset: Math.abs(close.top + close.height / 2 - box.top - box.height / 2) };
	});
	assert.ok(closeGeometry.size >= 28 && closeGeometry.offset < 1, JSON.stringify(closeGeometry));
	await capture('draft');
	await page.locator('.studio-thread .interactive-input-part:visible').last().screenshot({ path: path.join(evidence, 'composer.png'), scale: 'css' });
	report.checks.push('Read-only preview replaces a file with the chosen columns');
	await typing.focus();
	await page.keyboard.insertText(retryDraft);
	await editor.locator('.view-lines').getByText(retryDraft).waitFor();
	await send.click();
	await page.getByText('检查连接', { exact: true }).first().waitFor();
	await editor.locator('.view-lines').getByText(retryDraft).waitFor();
	await attached.waitFor();
	assert.equal(report.requests.filter(request => request === 'rejected').length, 1);
	await capture('recovered');
	await page.locator('.studio-review:visible').click();
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	await inspector.locator('.studio-input-source').filter({ hasText: 'paging.ts' }).waitFor();
	assert.match(await attempts.first().innerText(), /HTTP 401/);
	await capture('failed-input');
	await inspector.screenshot({ path: path.join(evidence, 'selection-record.png'), scale: 'css' });
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	await send.click();
	const stop = page.locator('.studio-thread .chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop)').first();
	await stop.waitFor();
	assert.equal(await stop.evaluate(node => node.getBoundingClientRect().width), 32);
	assert.equal(await stop.evaluate(node => getComputedStyle(node, '::before').width), '12px');
	const next = '这是下一条消息';
	await typing.focus();
	await page.keyboard.insertText(next);
	await editor.locator('.view-lines').getByText(next).waitFor();
	await Promise.race([pending.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Missing delayed request')), 6000).unref())]);
	release.resolve();
	await stop.waitFor({ state: 'hidden' });
	await page.getByText('检查连接', { exact: true }).filter({ visible: true }).last().waitFor();
	await editor.locator('.view-lines').getByText(next).waitFor();
	assert.equal(await attached.count(), 0);
	report.checks.push('Delayed failure does not overwrite newer typing');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-setup').getByText('检查连接').waitFor();
	await capture('failed');
	await page.locator('.studio-setup').click();
	await page.locator('.model-configuration-list-item-delete').click();
	await page.locator('.model-configuration-list-item').waitFor({ state: 'hidden' });
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-setup').getByText('连接模型').waitFor();
	const savedSettings = JSON.parse(await fs.readFile(path.join(tmp, 'project', 'User', 'settings.json'), 'utf8'));
	assert.ok(!savedSettings['ai.modelId'] && !savedSettings['ai.keylessEndpoint']);
	report.checks.push('Removing the active model clears the saved local exception');
	assert.deepEqual(errors, []);
	report.checks.push('HTTP 401 preserves draft and explicit file, next session offers connection repair');
	if (background) {
		report.window = await (await app.browserWindow(page)).evaluate(w => ({ visible: w.isVisible(), focused: w.isFocused(), focusable: w.isFocusable() }));
		assert.deepEqual(report.window, { visible: false, focused: false, focusable: false });
		report.skipped = ['empty window', 'restart and restore', 'second restart after deletion', 'separate long-path profile'];
		return;
	}
	await app.close();
	// Reuse the exact same profile and workspace, without replacing its saved settings.
	const requestCount = report.requests.length;
	const restarted = performance.now();
	await restartProject();
	const sessions = page.locator('.studio-session-row');
	const history = await openExcerptInputs();
	await history.getByRole('button', { name: '定位原回答' }).click();
	await page.getByText(reply, { exact: false }).last().waitFor();
	await history.locator('.studio-input-attempt').nth(1).getByText(/1 项工具结果/).waitFor();
	const origin = await excerptSession();
	const archived = history.locator('.studio-input-attempt').nth(1);
	await archived.locator('summary').click();
	await archived.locator('.studio-input-budget').waitFor();
	await archived.locator('.studio-window-source').filter({ hasText: '模型列表声明' }).waitFor();
	assert.deepEqual(await archived.locator('.studio-input-budget').evaluate(node => ({ estimated: node.value, limit: node.max })), budget);
	assert.match(await archived.locator('.studio-request-count').last().innerText(), /工具结果.*原文 1/);
	assert.ok(!(await page.locator('.studio-thread:visible').last().innerText()).includes(toolPreamble));
	await showResult(history);
	await history.locator('.studio-run-retention').waitFor();
	latency.samples.push({ scenario: 'cold', turn: 'restore-history', metrics: { restoreMs: performance.now() - restarted } });
	await capture('run-result-restored');
	await history.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	report.checks.push('Restored execution and both transport receipts without appending a tool preamble to the final answer');
	await sessions.filter({ hasText: '通过代码索引' }).first().click();
	await history.getByRole('button', { name: /paging.ts.*检索/ }).first().click();
	await page.locator('.editor-instance .monaco-editor').filter({ hasText: marker }).first().waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await sessions.filter({ hasText: retryDraft }).first().click();
	await history.getByRole('button', { name: '上一轮' }).click();
	await history.getByRole('button', { name: /paging.ts.*第 1 行/ }).click();
	await page.locator('.editor-instance .monaco-editor').filter({ hasText: marker }).first().waitFor();
	await page.waitForFunction(async () => {
		const base = location.href.split('/out/')[0] + '/out/';
		const { WorkbenchContributionsRegistry } = await import(base + 'vs/workbench/common/contributions.js');
		const { IEditorService } = await import(base + 'vs/workbench/services/editor/common/editorService.js');
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const editor = accessor.get(IEditorService).activeTextEditorControl;
			return editor?.getModel?.()?.getValueInRange(editor.getSelection()) === 'export';
		});
	});
	await capture('reopened');
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await sessions.filter({ hasText: '对照末行设置' }).first().click();
	const restoredComparison = history.locator('details.studio-retry-comparison');
	await restoredComparison.waitFor();
	if (!await restoredComparison.evaluate(details => details.open)) { await restoredComparison.locator('summary').press('Enter'); }
	await history.locator('.studio-retry-comparison').getByText('移除 · 选区').waitFor();
	await history.getByRole('button', { name: '上一轮' }).click();
	await history.getByText('第 2 / 3 轮', { exact: true }).waitFor();
	await history.getByRole('button', { name: '上一轮' }).click();
	await history.getByText('第 1 / 3 轮', { exact: true }).waitFor();
	const savedLine = history.getByRole('button', { name: /last-line.ts.*第 3001 行/ });
	await savedLine.waitFor();
	await fs.writeFile(path.join(workspace, large), '// 文件已被用户改写\n');
	await savedLine.click();
	await page.getByText('发送时的文件或选段已变化，无法定位原内容。', { exact: false }).first().waitFor();
	assert.equal(await page.locator('.editor-instance .monaco-editor:visible').filter({ hasText: '文件已被用户改写' }).count(), 0);
	await capture('stale-selection');
	report.checks.push('A changed disk document invalidates a saved range after restart without opening a misleading selection');
	await sessions.filter({ hasText: '依次新建' }).first().click();
	await page.getByText(pauseReply, { exact: false }).last().waitFor();
	await history.locator('.studio-input-attempt').nth(2).waitFor();
	assert.equal(await page.locator('.studio-execution-controls:visible').count(), 0);
	assert.equal((await fs.stat(firstPath, { bigint: true })).mtimeNs, firstStat.mtimeNs);
	assert.ok(!(await fs.readdir(workspace)).includes('second.txt'));
	report.checks.push('Restart shows the three attempts without live controls or replaying the edit');
	await sessions.filter({ hasText: '写入 partial.txt' }).first().click();
	await history.locator('.studio-input-cancelled').filter({ hasText: '已写入 1 个文件' }).waitFor();
	assert.equal(await page.locator('.chat-confirmation-widget2 .monaco-button.secondary:visible').count(), 0);
	await sessions.filter({ hasText: cancelPrompt }).first().click();
	await history.locator('.studio-input-attempt').first().getByText(/提交后取消/).waitFor();
	await history.locator('.studio-input-cancelled').waitFor();
	assert.match(await history.locator('.studio-input-attempt').first().innerText(), /提交后取消/);
	assert.equal(await page.getByText('unexpected-late-reply').count(), 0);
	assert.equal(report.requests.length, requestCount);
	report.checks.push('Restart restores request history, previous turn, excerpt and disk selection links without sending');
	const inputs = await openExcerptInputs();
	await inputs.locator('.studio-input-source').getByRole('button', { name: '定位原回答' }).waitFor();
	const retryExcerpt = async () => {
		const original = page.locator('.studio-thread:visible .interactive-request').filter({ hasText: excerptPrompt }).first();
		await original.getByText(excerptPrompt, { exact: false }).last().hover();
		await original.locator('.request-hover .codicon-replace').click();
		const dialog = page.locator('.studio-retry-dialog:visible');
		await dialog.locator('.studio-retry-source').filter({ hasText: '会话片段' }).waitFor();
		return dialog;
	};
	const revokedDialog = await retryExcerpt();
	await revokedDialog.locator('.studio-retry-submit:enabled').waitFor();
	const referring = await excerptSession(origin, true);
	const verifyRevokedRetry = async (dialog, screenshot) => {
		await dialog.locator('.studio-retry-source').filter({ hasText: '来源已删除' }).waitFor();
		assert.ok(await dialog.locator('.studio-retry-submit').isDisabled());
		assert.ok(!(await dialog.innerHTML()).includes(selection));
		if (screenshot) { await capture(screenshot); }
		await dialog.locator('.studio-retry-remove').click();
		await dialog.locator('.studio-retry-submit:enabled').waitFor();
		await dialog.locator('.studio-retry-undo').click();
		await dialog.locator('.studio-retry-source').filter({ hasText: '来源已删除' }).waitFor();
		assert.ok(await dialog.locator('.studio-retry-submit').isDisabled());
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
	};
	await verifyRevokedRetry(revokedDialog, 'excerpt-retry-revoked');
	const verifyRemoved = async (panel, screenshot) => {
		const row = panel.locator('.studio-input-source').filter({ hasText: '会话片段' });
		await row.filter({ hasText: '来源已删除' }).waitFor();
		assert.equal(await row.locator('button, a').count(), 0);
		const thread = page.locator('.studio-thread:visible');
		await thread.locator('.interactive-response:visible').getByText(excerptReply, { exact: false }).last().waitFor();
		assert.deepEqual(await excerptSession(origin), referring);
		for (const container of [thread, panel]) {
			const rendered = await container.innerHTML();
			assert.ok(![selection, firstFragment, marker, 'fixture-internal-reasoning'].some(value => rendered.includes(value)),
				'Deleted source content leaked into the active conversation or its input inspector');
		}
		await capture(screenshot);
		assert.equal(report.requests.length, requestCount);
	};
	await verifyRemoved(inputs, 'excerpt-deleted');
	await app.close();
	await restartProject();
	await verifyRemoved(await openExcerptInputs(), 'excerpt-deleted-restart');
	await verifyRevokedRetry(await retryExcerpt());
	report.checks.push('Deleting a source disables the open retry draft and remains blocked after restart until the missing excerpt is removed');
	report.checks.push('Removing the referenced answer disables its jump immediately and after restart, retaining the referring reply without replaying or revealing the source');
	await app.close();
	assert.equal(report.requests.length, requestCount);
	const long = path.join(tmp, '项目-' + 'long-folder-name-'.repeat(6) + 'paging');
	await fs.mkdir(long);
	await open(long, 'contrast', {
		'workbench.colorTheme': 'Default High Contrast', 'window.autoDetectColorScheme': false,
		'workbench.reduceMotion': 'on', 'window.zoomLevel': Math.log(2) / Math.log(1.2),
	}, ['--locale=en']);
	await page.locator('.monaco-workbench.hc-black').waitFor();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(1250, 800));
	await page.waitForFunction(() => Math.abs(innerWidth - 625) < 2);
	for (const selector of ['.studio-example', '.studio-setup', '.studio-settings-button', '.studio-composer-approval', '.studio-model-picker .model-picker-name']) {
		await page.locator(selector).click({ trial: true });
	}
	assert.equal(await page.locator('.studio-welcome h1').getAttribute('aria-label'), '想在「' + path.basename(long) + '」里做什么？');
	await capture('contrast-zoom');
	report.checks.push('High contrast, long project label, 200% zoom and English locale');
	assert.deepEqual(errors, []);
}

try {
	await exercise();
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(errors, report);
	if (page) { console.log(await page.locator('.studio-thread .interactive-request').evaluateAll(nodes => nodes.map(node => [
		node.innerText.slice(0, 32), Array.from(node.querySelectorAll('.request-hover .action-label')).map(action => action.ariaLabel),
	])).catch(() => [])); }
	if (page) { console.log(await page.evaluate(() => [document.activeElement?.className,document.body.innerText.slice(0,360)]).catch(() => {})); }
	if (page) { await capture('error').catch(() => {}); }
	throw error;
} finally {
	nextWrite.resolve();
	showNext.resolve();
	finishAnswer.resolve();
	releaseLateReply.resolve();
	release.resolve();
	await app?.close().catch(() => {});
	server.close();
	await fs.rm(tmp, { recursive: true, force: true });
}
