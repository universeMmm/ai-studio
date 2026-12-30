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
import { createLatencyRun, sampleDesktopMemory } from './latencyRun.mjs';

const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-session-reading-')));
const workspace = path.join(temporary, '会话阅读示例');
const profile = path.join(temporary, 'profile');
const eightBatches = process.argv.includes('--eight-batches');
const evidence = path.resolve('.build', eightBatches ? 'ai-session-reading-eight' : 'ai-session-reading');
const model = 'gpt-5.2';
const contextWindow = eightBatches ? 17000 : 32768;
const expectedBatches = eightBatches ? 8 : 4;
const cancelAt = eightBatches ? 4 : 2;
const head = 'START-LONG-751';
const middle = 'MID-LONG-294';
const tail = 'END-LONG-914';
const paragraph = '中文长正文 ';
const half = paragraph.repeat(6250);
const longSource = ['长文来源甲', head + half + (eightBatches ? middle : '') + half + tail];
const shortSource = ['短文来源乙', '短文标记 SHORT-382。'];
const readLong = '请汇总长文中的要点。';
const readShort = '请核对短文中的标记。';
const longReply = '长文的各批结论已汇总。';
const shortReply = '短文原文已核对。';
const lateReply = 'LATE-CANCELLED-552';
const summary = index => '合成结论 B' + String(index).padStart(3, '0') + '。';
const pendingBatch = Promise.withResolvers();
const releaseBatch = Promise.withResolvers();
// The eight-batch acceptance case has a different window and corpus, so it
// must never enter the four-batch latency series.
const latency = eightBatches ? undefined : createLatencyRun({ fixture: 'session-reading-v1', corpus: 'long-75000-v1', model });
const report = {
	platform: process.platform, arch: process.arch, model, contextWindow,
	fixture: eightBatches ? 'synthetic loopback responses (eight batches)' : 'synthetic loopback responses',
	requests: [], checks: [], coverage: {}, pageErrors: 0, unexpectedRequests: 0, latency,
};
let app, page, origin, current, failure;

function text(messages, role) {
	return messages.filter(message => message.role === role).map(message =>
		typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('')).join('\n');
}

// Check actual outbound text against independent source strings. Persist only local
// message ordinals and half-open intervals, never prompts, source text or summaries.
function checkRanges(input, offsets, source) {
	const ranges = [];
	const delivered = [];
	for (const match of input.matchAll(/【资料 (\d+) · 消息 (\d+) · (提问|回答) · \[(\d+),(\d+)\)】\n/g)) {
		const message = Number(match[2]);
		const from = Number(match[4]);
		const to = Number(match[5]);
		assert.equal(match[1], '1');
		assert.equal(message, offsets[0] === source[0].length ? 2 : 1);
		assert.equal(match[3], message === 1 ? '提问' : '回答');
		assert.equal(from, offsets[message - 1], 'Gap or duplicate in delivered intervals');
		const original = source[message - 1];
		assert.ok(to > from && to <= original.length);
		delivered.push(match[0] + original.slice(from, to));
		offsets[message - 1] = to;
		ranges.push({ message, from, to });
	}
	assert.ok(ranges.length, 'No labelled source interval in batch');
	assert.ok(input.endsWith(delivered.join('\n\n')), 'Original text differs from the labelled intervals');
	return ranges;
}

async function respond({ messages, tools, model: requested, stream }) {
	assert.equal(requested, model);
	assert.equal(stream, true);
	const input = text(messages, 'user');
	const batch = text(messages, 'system').includes('分批阅读会话资料');
	const turn = current;
	assert.ok(turn, 'Unexpected model request outside a user action');
	const { stage } = turn;
	if (batch) {
		assert.ok(stage === 'long' || stage === 'cancel');
		assert.ok(!tools?.length, 'Reading source material must not expose tools');
		const index = ++turn.batches;
		assert.ok(input.includes(turn.prompt));
		const ranges = checkRanges(input, turn.offsets, longSource);
		report.requests.push({ stage, batch: index, ranges });
		if (eightBatches && stage === 'long') {
			for (const [position, marker] of Object.entries({ head, middle, tail })) {
				if (input.includes(marker)) {
					const start = longSource[1].indexOf(marker);
					assert.ok(ranges.some(range => range.message === 2 && range.from <= start && start + marker.length <= range.to));
					assert.equal(turn.markerBatches[position], undefined);
					turn.markerBatches[position] = index;
				}
			}
		}
		if (stage === 'cancel' && index === cancelAt) {
			// Neither a timer nor a partial token counts as a completed read.
			current = undefined;
			pendingBatch.resolve();
			await releaseBatch.promise;
			return lateReply;
		}
		return summary(index);
	}
	current = undefined;
	const entry = { stage, final: true };
	report.requests.push(entry);
	assert.ok(input.includes(turn.prompt), 'Missing current user prompt');
	assert.ok(![head, middle, tail, paragraph].some(value => input.includes(value)), 'Long source replayed outside a batch');
	switch (stage) {
		case 'probe': return 'OK';
		case 'seed-long': return longSource[1];
		case 'seed-short': return shortSource[1];
		case 'long':
			assert.equal(turn.batches, expectedBatches);
			assert.deepEqual(turn.offsets, longSource.map(value => value.length), 'Missing tail of a source message');
			assert.deepEqual(input.match(/合成结论 B\d+。/g), Array.from({ length: turn.batches }, (_, i) => summary(i + 1)));
			return longReply;
		case 'short':
			entry.ranges = checkRanges(input, turn.offsets, shortSource);
			assert.deepEqual(turn.offsets, shortSource.map(value => value.length), 'Missing original short question or answer');
			assert.ok(!input.includes(summary(1)), 'A previous session summary leaked into the short request');
			return shortReply;
		default: assert.fail('Unexpected final request during ' + stage);
	}
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	try {
		assert.equal(req.socket.remoteAddress, '127.0.0.1');
		assert.equal(req.headers.host, new URL(origin).host);
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.headers.authorization, undefined);
		assert.equal(req.headers['x-api-key'], undefined);
		if (req.url === '/v1/models') {
			assert.equal(req.method, 'GET');
			assert.equal(current?.stage, 'models');
			current = undefined;
			report.requests.push({ stage: 'models' });
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ data: [{ id: model, context_window: contextWindow }] }));
			return;
		}
		assert.equal(req.method, 'POST');
		assert.equal(req.url, '/v1/chat/completions');
		let body = '';
		req.setEncoding('utf8');
		for await (const chunk of req) { body += chunk; }
		const content = await respond(JSON.parse(body));
		if (res.destroyed) { return; }
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta: { content }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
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
	await fs.mkdir(workspace);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'window.autoDetectColorScheme': false,
	}));
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	app = await launchDesktop(workspace, profile, path.join(temporary, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\/?(?:\?|$)/.test(route.request().url())) { report.unexpectedRequests++; }
		return route.abort();
	});
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await page.locator('.studio-setup:visible').click();
	await page.getByLabel('配置名称', { exact: true }).fill('会话阅读测试');
	await page.getByLabel('模型 ID', { exact: true }).fill(model);
	await page.getByLabel('服务地址', { exact: true }).fill(origin + '/v1');
	await page.locator('.model-configuration-keyless input').check();
	current = { stage: 'models' };
	await page.locator('.model-configuration-fetch-models').click();
	await page.locator('.model-configuration-model-id-trigger:visible').waitFor();
	assert.equal(current, undefined);
	current = { stage: 'probe', prompt: 'Reply with OK.' };
	await page.locator('.model-configuration-check').nth(1).click();
	await page.locator('.model-configuration-check[data-state=verified]').nth(1).waitFor();
	await page.locator('.model-configuration-save-btn').click();
	await page.locator('.model-configuration-list-item.selected').waitFor();
	await page.getByRole('button', { name: '保存配置' }).waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-welcome:visible').waitFor();
	await page.locator('.studio-setup').waitFor({ state: 'hidden' });
}

const stop = () => page.locator('.studio-thread .chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first();

async function send(stage, prompt, answer, source) {
	assert.equal(current, undefined);
	if (stage !== 'seed-long') {
		await page.locator('.studio-new-button').click();
		await page.locator('.studio-welcome:visible').waitFor();
	}
	if (source) {
		await page.locator('.studio-composer-leading > .codicon-add').click();
		await page.getByText('引入旧会话', { exact: true }).first().waitFor();
		if (stage === 'long') {
			const add = page.locator('.studio-composer-leading > .codicon-add:visible');
			const button = await add.boundingBox();
			await page.mouse.move(button.x + button.width + 8, button.y + 2);
			const item = page.getByRole('menuitem', { name: '引入旧会话', exact: true });
			await item.hover();
			const menu = await item.boundingBox();
			await page.screenshot({ path: path.join(evidence, 'menu.png'), scale: 'css' });
			assert.ok(Math.abs(menu.x - button.x) < 36, JSON.stringify({ menu, button }));
			await item.click();
		} else {
			await page.keyboard.press('Home');
			await page.keyboard.press('ArrowDown');
			await page.keyboard.press('ArrowDown');
			await page.keyboard.press('Enter');
		}
		const rows = page.locator('.quick-input-widget .monaco-list-row');
		await rows.filter({ hasText: source[0] }).click();
		await rows.filter({ hasText: '引用整个会话' }).click();
		await page.locator('.interactive-input-part:visible .chat-attached-context-attachment').waitFor();
	}
	const editor = page.locator('.studio-thread .interactive-input-part .monaco-editor[role="code"]:visible').last();
	await editor.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(prompt);
	await editor.locator('.view-lines').getByText(prompt).waitFor();
	const turn = { stage, prompt, batches: 0, offsets: [0, 0], markerBatches: {}, sent: performance.now() };
	current = turn;
	await page.keyboard.press('Enter');
	if (answer) {
		await page.locator('.studio-thread:visible .interactive-response').getByText(answer, { exact: false }).last().waitFor({ timeout: 45000 });
		const replyMs = performance.now() - turn.sent;
		await stop().waitFor({ state: 'hidden' });
		assert.equal(current, undefined);
		if (source && latency) {
			// The fixture sends the complete final answer in one SSE fragment.
			latency.samples.push({ scenario: stage === 'long' ? 'long' : 'warm', turn: stage, metrics: {
				firstTextMs: replyMs, replyMs, totalMs: performance.now() - turn.sent, ...await sampleDesktopMemory(app),
			} });
		}
	}
	return turn;
}

async function inspect(stage, done, total) {
	await page.locator('.studio-review:visible').click();
	const inspector = page.locator('.studio-inspector:visible');
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const coverage = inspector.locator('.studio-session-coverage');
	const label = coverage.locator('summary');
	await label.filter({ hasText: '已读 ' + done + '/' + total + ' 批' }).waitFor();
	assert.equal(await label.innerText(), '已读 ' + done + '/' + total + ' 批');
	if (stage === 'cancel') { await inspector.locator('.studio-input-cancelled').filter({ hasText: /已取消|已停止/ }).waitFor(); }
	await label.focus();
	await page.keyboard.press('Enter');
	const requests = report.requests.filter(entry => entry.stage === stage && entry.ranges);
	const sent = requests.filter(entry => entry.batch).length;
	if (sent) { await coverage.getByText('阅读及汇总请求已发出 ' + sent + ' 次', { exact: true }).waitFor(); }
	// The pending request reached the provider, but its range must
	// not be included in the merged intervals shown in the inspector.
	const ends = new Map();
	for (const { ranges } of requests.slice(0, done)) {
		for (const { message, to } of ranges) { ends.set(message, to); }
	}
	const expected = [...ends].map(([message, end]) => '资料 1 · 消息 ' + message + ' [0, ' + end + ')');
	const details = coverage.locator('div').filter({ hasText: '资料 1' });
	await details.waitFor();
	assert.deepEqual((await details.innerText()).split('\n').map(row => row.replace(/\s+/g, ' ')), expected);
	report.coverage[stage] = { completed: done, total, intervals: expected };
	if (eightBatches) {
		const unread = coverage.locator('.studio-session-unread');
		if (stage === 'cancel') {
			const all = report.requests.filter(entry => entry.stage === 'long' && entry.batch);
			assert.equal(sent, done + 1);
			assert.deepEqual(requests.map(entry => entry.ranges), all.slice(0, sent).map(entry => entry.ranges));
			await unread.waitFor();
			assert.equal(await unread.innerText(), '还有 ' + (total - done) + ' 批未读');
			report.coverage[stage].unread = total - done;
			report.coverage[stage].unreadRanges = all.slice(done).flatMap(entry => entry.ranges);
		} else {
			assert.equal(await unread.count(), 0);
		}
	}
	await details.evaluate(element => element.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
	await coverage.locator('div:visible').waitFor();
	await inspector.screenshot({ path: path.join(evidence, stage + '-receipt.png'), scale: 'css' });
	await page.screenshot({ path: path.join(evidence, stage + '.png'), scale: 'css' });
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
}

try {
	await start();
	await send('seed-long', longSource[0], tail);
	const complete = await send('long', readLong, longReply, longSource);
	await inspect('long', complete.batches, complete.batches);
	report.checks.push('All original question and answer intervals delivered in order without tools, each conclusion used once in the final request');
	if (eightBatches) {
		const markers = complete.markerBatches;
		assert.equal(markers.head, 2); // The first batch is the original question.
		assert.ok(markers.middle > markers.head && markers.middle < expectedBatches);
		assert.equal(markers.tail, expectedBatches);
		report.coverage.long.markerBatches = markers;
		report.checks.push('Head, middle and tail markers verified in separate original answer intervals');
	}

	const cancelled = await send('cancel', readLong, undefined, longSource);
	await Promise.race([pendingBatch.promise, new Promise((_, reject) => {
		setTimeout(() => reject(new Error('Missing cancellable batch ' + cancelAt)), 20000).unref();
	})]);
	const stopping = performance.now();
	await stop().click();
	releaseBatch.resolve();
	await stop().waitFor({ state: 'hidden' });
	const stopped = performance.now();
	latency?.samples.push({ scenario: 'long', turn: 'cancel', metrics: { stopMs: stopped - stopping, totalMs: stopped - cancelled.sent } });
	assert.equal(cancelled.batches, cancelAt);
	await inspect('cancel', cancelAt - 1, complete.batches);
	assert.ok(!(await page.locator('.studio-thread:visible').last().innerText()).includes(lateReply));
	report.checks.push(eightBatches
		? 'Stop during the fourth request shows three read and five unread, without later requests or a final synthesis'
		: 'Stop during the second request counts only the first, without later requests or a final synthesis');

	await send('seed-short', shortSource[0], shortSource[1]);
	await send('short', readShort, shortReply, shortSource);
	await inspect('short', 1, 1);
	assert.equal(report.requests.filter(entry => entry.stage === 'short').length, 1);
	report.checks.push('The short reference sends both original messages directly in one request');
	assert.deepEqual(await fs.readdir(workspace), ['.ai-studio']);
	const studio = path.join(workspace, '.ai-studio');
	assert.deepEqual(await fs.readdir(studio), ['history']);
	const history = path.join(studio, 'history');
	const archives = await fs.readdir(history);
	const seen = [];
	for (const file of archives) {
		assert.match(file, /^session-[\w-]+\.jsonl$/);
		const raw = await fs.readFile(path.join(history, file), 'utf8');
		const run = JSON.parse(raw);
		assert.ok(!run.steps.some(step => step.type === 'tool_use'));
		if (run.instruction === longSource[0] || run.instruction === shortSource[0]) { continue; }
		seen.push(run.instruction);
		for (const marker of [head, middle, tail, paragraph, shortSource[1], summary(1), lateReply]) {
			assert.ok(!raw.includes(marker), 'Quoted data appeared in the target archive');
		}
	}
	assert.deepEqual(seen.sort(), [readLong, readLong, readShort].sort());
	report.checks.push('Only local history files created, no source bodies, batch notes or late replies in target run archives');
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(report);
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	releaseBatch.resolve();
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(temporary, { recursive: true, force: true });
}
