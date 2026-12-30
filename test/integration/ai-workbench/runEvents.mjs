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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-run-events-')));
const workspace = path.join(tmp, '并行阅读');
const profile = path.join(tmp, 'profile');
const evidence = path.resolve('.build/ai-run-events');
const history = path.join(workspace, '.ai-studio/history');
const first = { id: 'read-first', file: 'first.txt', lines: ['甲页标题', '甲页正文'] };
const second = { id: 'read-second', file: 'second.txt', lines: ['乙页标题'] };
const held = { id: 'read-held', file: 'pending.txt', lines: ['丙页标题', '丙页正文', '丙页落款'] };
const files = [first, second, held];
const fragment = '已读完两份资料，下一步';
const late = '旧回复迟到片段7781';
const startText = '新的会话';
const endText = '已独立完成。';
const failed = { prompt: '并行读取两份资料', status: 'failed', files: [first, second], text: fragment };
const cancelled = { prompt: '等待第三份资料', status: 'cancelled', files: [held], text: '' };
const success = { prompt: '开始新的总结', status: 'success', files: [], text: startText + endText };
const turns = [failed, cancelled, success];
const requests = [failed, failed, cancelled, success];
const report = {
	platform: process.platform, arch: process.arch, requests: [], timelines: [], checks: [], screenshots: [], pageErrors: 0, unexpectedRequests: 0,
	fixture: 'Development Electron, isolated local files and loopback SSE. Only read returns are gated. One deliberately late token is delivered to the old model callback after disconnection.',
};
let app, page, driver, origin, failure, stream, stage = 'setup';

function send(res, delta, finish_reason = null) {
	res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n');
}

function reply(res, { messages, tools, model, stream: streaming }) {
	const index = report.requests.length;
	const turn = requests[index];
	assert.ok(turn && stage === turn.status, 'Unexpected chat request during ' + stage);
	assert.equal(model, 'gpt-5.2');
	assert.equal(streaming, true);
	const user = messages.findLastIndex(message => message.role === 'user');
	assert.ok(user >= 0 && JSON.stringify(messages[user].content).includes(turn.prompt));
	assert.ok(!JSON.stringify(messages).includes(late));
	const results = messages.slice(user).filter(message => message.role === 'tool');
	assert.deepEqual(results.map(message => message.tool_call_id), index === 1 ? [first.id, second.id] : []);
	report.requests.push(stage);
	res.writeHead(200, { 'Content-Type': 'text/event-stream' });
	if (index === 1 || turn === success) {
		// Tools finish out of order but the next request correlates their results in call order.
		for (const [i, result] of results.entries()) { assert.equal(result.content, numbered(files[i])); }
		assert.ok(!stream);
		stream = res;
		send(res, { content: index === 1 ? fragment : startText });
		return;
	}
	assert.ok(tools.some(tool => tool.function.name === 'read_file'));
	send(res, { tool_calls: turn.files.map(({ id, file }, index) => ({
		index, id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: file }) },
	})) });
	send(res, {}, 'tool_calls');
	res.end('data: [DONE]\n\n');
}

function numbered(item) {
	return item.lines.map((line, i) => String(i + 1).padStart(4, ' ') + '| ' + line).join('\n');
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
		reply(res, JSON.parse(Buffer.concat(chunks).toString('utf8')));
	} catch (error) {
		failure ??= error;
		report.unexpectedRequests++;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	for (const item of files) { await fs.writeFile(path.join(workspace, item.file), item.lines.join('\n')); }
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
}

async function launch() {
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
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(1250, 800));
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

// No synthetic tool result, step, progress event or run. Hold only the return
// from the real file reader, before executeCall checks for cancellation.
async function observe(control) {
	return page.evaluateHandle(async ({ control, root, names }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIAgentService }, { ToolExecutor }, { CustomProvider },
			{ readAgentRun }, { IWorkspaceContextService }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiAgentService', 'platform/ai/browser/toolExecutor',
			'platform/ai/common/customProvider', 'platform/ai/common/agentRunResult', 'platform/workspace/common/workspace',
		].map(module => import(base + module + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const folders = accessor.get(IWorkspaceContextService).getWorkspace().folders;
			if (folders.length !== 1 || folders[0].uri.fsPath !== root) { throw new Error('Unexpected project'); }
			const agent = accessor.get(IAIAgentService);
			const gates = new Map();
			const read = ToolExecutor.prototype._readFile;
			const chat = CustomProvider.prototype.streamChat;
			let lateToken;
			if (control) {
				ToolExecutor.prototype._readFile = async function (...args) {
					const path = args[0].path;
					const value = await read.apply(this, args);
					if (!names.includes(path) || gates.has(path)) { throw new Error('Unexpected read'); }
					await new Promise(resolve => gates.set(path, resolve));
					return value;
				};
				CustomProvider.prototype.streamChat = function (...args) {
					if (args[0].some(message => message.role === 'tool')) { lateToken = args[3].onToken; }
					return chat.apply(this, args);
				};
			}
			return {
				ready(paths) { return paths.every(path => gates.has(path)); },
				release(path) { gates.get(path)(); },
				late(text) {
					if (!agent.isRunning || !lateToken) { throw new Error('Missing old stream or new request'); }
					lateToken(text);
				},
				running() { return agent.isRunning; },
				result() { return !agent.isRunning && agent.lastResult; },
				replay(session) { return readAgentRun(session); },
				close() {
					if (!control) { return; }
					ToolExecutor.prototype._readFile = read;
					CustomProvider.prototype.streamChat = chat;
					for (const release of gates.values()) { release(); }
				},
			};
		});
	}, { control, root: workbenchFsPath(workspace), names: files.map(item => item.file) });
}

const pane = () => page.locator('.studio-inspector:visible');
const thread = () => page.locator('.studio-thread:visible');
const response = () => thread().locator('.interactive-response').last();
const tools = () => pane().locator('.studio-inspector-event').filter({ hasText: '读取文件 ·' });
const row = turn => page.locator('.studio-session-row').filter({ hasText: turn.prompt }).first();
const release = file => driver.evaluate((state, file) => state.release(file), file.file);

async function disclose(item) {
	const summary = item.locator(':scope > summary');
	if (!await item.evaluate(node => node.open)) { await summary.press('Enter'); }
}

async function inspect() {
	if (!await pane().isVisible()) { await page.locator('.studio-review:visible').click(); }
	await pane().locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
	await pane().getByRole('button', { name: '执行过程', exact: true }).click();
}

async function progress(turn) {
	const cards = tools();
	await cards.nth(turn.files.length - 1).waitFor();
	assert.equal(await cards.count(), turn.files.length);
	for (const [index, item] of turn.files.entries()) {
		const card = cards.nth(index);
		assert.ok((await card.locator('summary').innerText()).includes('读取文件 · ' + item.file));
		await disclose(card);
		const progress = card.locator('.studio-step-progress');
		await progress.locator('li[data-phase=lines]').waitFor();
		assert.deepEqual(await progress.locator('li').allTextContents(), ['读取中', '已读取 ' + item.lines.length + ' 行']);
		assert.equal(await progress.locator('li[data-phase=reading]').count(), 1);
	}
}

async function begin(turn) {
	stage = turn.status;
	if (turn !== failed) {
		await pane().locator('.studio-inspector-close').click();
		await page.locator('.studio-new-button').click();
	}
	await page.locator('.studio-welcome:visible').waitFor();
	const input = thread().locator('.interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(turn.prompt);
	await page.keyboard.press('Enter');
	if (!turn.files.length) { return; }
	await page.waitForFunction(([state, paths]) => state.ready(paths), [driver, turn.files.map(item => item.file)], { timeout: 30000 });
	await inspect();
	await progress(turn);
	assert.deepEqual(await tools().locator('summary small').allTextContents(), turn.files.map(item => '已读取 ' + item.lines.length + ' 行'));
}

// Compare independently observed call order, result order, and the projection
// shown in the ordered list. The two disk reads can complete on either thread.
function chronology(turn, run) {
	const starts = run.steps.filter(step => step.type === 'tool_use');
	const results = run.steps.filter(step => step.type === 'tool_result');
	const ids = turn.files.map(file => file.id);
	assert.deepEqual(starts.map(step => step.toolCallId), ids);
	assert.deepEqual(results.map(step => step.toolCallId), ids.toReversed());
	assert.deepEqual(results.map(step => step.toolUseStep), starts.map(step => step.stepNumber).toReversed());
	assert.deepEqual(results.map(step => step.outcome), ids.map(() => turn === cancelled ? 'cancelled' : 'success'));
	const events = [];
	for (const event of run.timeline) {
		if (event.type === 'toolProgress') {
			const start = starts.find(step => step.toolCallId === event.toolCallId);
			assert.equal(event.stepNumber, start.stepNumber);
			if (event.phase === 'lines') {
				assert.equal(event.count, turn.files.find(file => file.id === start.toolCallId).lines.length);
			}
			events.push([event.stepNumber, event.phase]);
		} else if (event.type === 'step' && event.step.toolCallId) {
			const start = starts.find(step => step.toolCallId === event.step.toolCallId);
			events.push([start.stepNumber, event.step.type === 'tool_use' ? 'start' : 'end']);
		}
	}
	for (const { stepNumber } of starts) {
		assert.deepEqual(events.filter(([step]) => step === stepNumber).map(([, phase]) => phase), ['start', 'reading', 'lines', 'end']);
	}
	if (turn === failed) {
		assert.equal(events.at(-2)[0], starts[1].stepNumber);
		assert.equal(events.at(-1)[0], starts[0].stepNumber);
		assert.equal(run.errors.length, 1);
		assert.equal(run.errors[0].type, 'error');
	}
	if (turn === cancelled) {
		const stop = run.timeline.find(event => event.type === 'cancelRequested');
		assert.ok(stop.seq < run.timeline.find(event => event.step?.type === 'tool_result').seq);
		assert.equal(run.timeline.filter(event => event.state === 'stopping').length, 1);
	}
	return events;
}

async function archive(turn) {
	const { run } = turn;
	const name = 'session-' + run.runId.replace(/[:.]/g, '-') + '.jsonl';
	const raw = await fs.readFile(path.join(history, name), 'utf8');
	assert.ok(!raw.includes(late));
	const session = JSON.parse(raw);
	const { events } = session.runArchive;
	assert.equal(session.chatSessionId, run.chatSessionId);
	assert.equal(session.runArchive.requestId, run.requestId);
	assert.equal(session.runArchive.runId, run.runId);
	assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1));
	assert.deepEqual(events.slice(0, -1), run.timeline.slice(0, -1));
	assert.equal(events.at(-1).type, 'finished');
	assert.equal(events.at(-1).status, turn.status);
	assert.equal(events.filter(event => event.type === 'finished').length, 1);
	assert.equal(events.filter(event => event.type === 'answerDelta').reduce((sum, event) => sum + event.count, 0), turn.text.length);
	assert.ok(!JSON.stringify(events).includes(turn.prompt));
	assert.ok(!turn.text || !JSON.stringify(events).includes(turn.text));
	const restored = await driver.evaluate((state, session) => state.replay(session), session);
	assert.deepEqual(restored, run);
	return raw;
}

async function checkScreen(turn, reopened) {
	const { run } = turn;
	const result = pane().locator('.studio-run-result[data-status="' + turn.status + '"]');
	await result.waitFor();
	await pane().locator('.studio-inspector-status').filter({ hasText: turn === failed ? '执行出错' : turn === cancelled ? '已停止' : '已结束' }).waitFor();
	if (turn !== success) { await result.getByText('本轮没有最终回答', { exact: true }).waitFor(); }
	if (turn === failed) {
		await response().getByText('回复已中断', { exact: false }).first().waitFor();
		await pane().locator('.studio-inspector-event').filter({ hasText: '回复已中断' }).waitFor();
	}
	if (turn.text) {
		await response().getByText(turn.text, { exact: false }).last().waitFor();
		assert.equal((await thread().innerText()).split(turn.text).length - 1, 1);
	}
	assert.ok(!(await thread().innerText()).includes(late));
	if (turn !== failed) { assert.ok(!(await thread().innerText()).includes(fragment)); }
	assert.equal(await page.locator('.studio-execution-controls:visible').count(), 0);
	const order = chronology(turn, run);
	if (turn.files.length) {
		await progress(turn);
		const cards = tools();
		assert.deepEqual(await cards.locator('summary small').allTextContents(), turn.files.map(() => turn === cancelled ? '已取消' : '完成'));
		for (const [i, file] of turn.files.entries()) {
			const card = cards.nth(i);
			assert.equal(Number(await card.getAttribute('data-step')), run.steps.find(step => step.type === 'tool_use' && step.toolCallId === file.id).stepNumber);
			assert.equal(await card.locator('pre').last().textContent(), turn === cancelled ? 'Tool execution cancelled' : numbered(file));
		}
		const history = result.locator('.studio-run-controls');
		await disclose(history);
		const rows = history.locator('li[data-step]');
		await rows.last().waitFor();
		const observed = await rows.evaluateAll(rows => rows.map(row => [Number(row.dataset.step), row.dataset.phase]));
		assert.deepEqual(observed, order);
		for (const [i, [step, phase]] of observed.entries()) {
			const label = await rows.nth(i).innerText();
			const count = run.timeline.find(event => event.stepNumber === step && event.phase === 'lines').count;
			assert.ok(label.includes('#' + step) && label.includes('读取文件'));
			assert.ok(label.includes({ start: '开始', reading: '读取中', lines: '已读取 ' + count + ' 行', end: turn === cancelled ? '已取消' : '完成' }[phase]));
		}
		if (turn === cancelled) {
			const labels = await history.locator('li').allTextContents();
			assert.ok(labels.includes('请求停止') && labels.at(-1) === '已停止');
		}
		await history.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
	} else {
		await pane().locator('.studio-inspector-event').filter({ hasText: turn.text }).waitFor();
		assert.equal(await tools().count(), 0);
		assert.equal(await pane().locator('.studio-inspector-event').filter({ hasText: turn.text }).count(), 1);
	}
	await capture((reopened ? 'reopened-' : '') + turn.status);
	report.timelines.push({ status: turn.status, reopened, events: run.timeline.length, order });
	report.checks.push((reopened ? 'Restored ' : 'Live ') + turn.status + ' turn matched its archive and ordered tool events');
}

async function settled(turn) {
	await page.waitForFunction(([state, status]) => state.result()?.status === status, [driver, turn.status], { timeout: 30000 });
	const run = turn.run = await driver.evaluate(state => state.result());
	assert.ok(run.ended && run.requestId && run.chatSessionId);
	assert.equal(run.cancellationRequested, turn === cancelled);
	assert.deepEqual(run.changedFiles, []);
	assert.equal(run.finalMessage, turn === success ? turn.text : null);
	assert.equal(await row(turn).getAttribute('data-session'), run.chatSessionId);
	turn.saved = await archive(turn);
	if (!await pane().isVisible()) { await inspect(); }
	await checkScreen(turn, false);
}

async function scenarios() {
	await begin(failed);
	await release(second);
	await tools().nth(1).locator('summary small').filter({ hasText: '完成' }).waitFor();
	assert.equal(await tools().first().locator('summary small').innerText(), '已读取 2 行');
	assert.equal(await tools().nth(1).locator('pre').last().textContent(), numbered(second));
	assert.deepEqual(report.requests, ['failed']);
	await capture('second-finished-first');
	await release(first);
	await response().getByText(fragment, { exact: false }).last().waitFor();
	await capture('before-disconnect');
	stream.destroy(); // No finish_reason and no [DONE] after this visible fragment.
	stream = undefined;
	await settled(failed);

	await begin(cancelled);
	await thread().locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().click();
	await pane().locator('.studio-inspector-status').filter({ hasText: '正在停止' }).waitFor();
	await tools().locator('summary small').filter({ hasText: '正在停止' }).waitFor();
	assert.ok(await driver.evaluate(state => state.running()));
	assert.equal(await pane().locator('.studio-run-result').count(), 0);
	await capture('stopping');
	await release(held);
	await settled(cancelled);

	await begin(success);
	await response().getByText(startText, { exact: false }).last().waitFor();
	// The transport is closed. Inject exactly one delayed callback, never a
	// fabricated server response or mutation of the current chat's contents.
	await driver.evaluate((state, text) => state.late(text), late);
	send(stream, { content: endText });
	send(stream, {}, 'stop');
	stream.end('data: [DONE]\n\n');
	stream = undefined;
	await settled(success);
	assert.equal(new Set(turns.map(turn => turn.run.chatSessionId)).size, turns.length);
}

async function close() {
	await driver?.evaluate(state => state.close()).catch(() => {});
	await driver?.dispose().catch(() => {});
	driver = undefined;
	await app?.close();
	app = page = undefined;
}

try {
	await start();
	await launch();
	driver = await observe(true);
	await scenarios();
	stage = 'restart';
	await close();
	await launch();
	driver = await observe(false);
	for (const turn of turns) {
		assert.equal(await row(turn).getAttribute('data-session'), turn.run.chatSessionId);
		await row(turn).click();
		await thread().getByText(turn.prompt, { exact: false }).first().waitFor();
		await inspect();
		await checkScreen(turn, true);
		assert.equal(await archive(turn), turn.saved);
	}
	assert.ok(!await driver.evaluate(state => state.running() || state.result()));
	assert.deepEqual(report.requests, requests.map(turn => turn.status));
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	for (const item of files) {
		assert.equal(await fs.readFile(path.join(workspace, item.file), 'utf8'), item.lines.join('\n'));
	}
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(stage, report);
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	stream?.destroy();
	await close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
}
