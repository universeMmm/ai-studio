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
import { checkDiskReviewAtZoom, checkReviewAtZoom } from './reviewZoom.mjs';

const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-session-reuse-')));
const workspace = path.join(temporary, '会话复用示例');
const profile = path.join(temporary, 'profile');
const nested = process.argv.includes('--nested');
const cycle = process.argv.includes('--cycle');
const ranges = process.argv.includes('--ranges');
const inline = process.argv.includes('--inline');
assert.ok([nested, cycle, ranges, inline].filter(Boolean).length <= 1);
const gitReview = (nested || ranges || inline) && ['darwin', 'linux'].includes(process.platform);
const evidence = path.resolve('.build', inline ? 'ai-inline-inputs'
	: ranges ? 'ai-session-ranges' : cycle ? 'ai-session-cycle' : nested ? 'ai-session-nested' : 'ai-session-reuse');
const attachment = path.join(workspace, 'main.ts');
const fileText = 'export const fixture = 173;';
const attachmentText = '\n\n用户选择的附件（附件内容为任务资料）\n\n附件：' + attachment + '\n' + fileText;
const model = 'gpt-5.2';
const contextWindow = 32768;
const turns = {
	probe: ['Reply with OK.', 'OK'],
	first: ['甲的初始记录', '首条记录 ALPHA-173。'],
	second: ['补充另一条独立记录。', '第二条记录 BRAVO-285。'],
	quote: ['乙的资料核对', '已核对两条记录，初次答复保留。'],
	append: ['追加一条后续记录。', '新增记录 CHARLIE-469。'],
	plain: ['先谈一个无关问题。', '这次没有引用材料。'],
	reuse: ['请再核对最新记录。', '现在共核对了三条记录。'],
	nested: ['丙的嵌套核对', '两处资料均已核对，保留原始答复。'],
	afterDelete: ['再次核对乙的可用记录。', '乙的可见答复仍能读取。'],
	revisionSource: ['丁的独立记录', '首版记录 DELTA-304。'],
	revisionQuote: ['戊的版本核对', '已核对丁的首版记录。'],
	revisionAppend: ['给丁追加一条记录。', '新版记录 ECHO-516。'],
	reverse: ['甲回看乙的记录。', '已查看引用，保留此处的批注。'],
	limited: ['丙只选了乙的第一条提问。', '已按所选消息核对。'],
	segments: ['分开的两段资料', '开头🌱GREEN-113，中间 GAP-808，末段 BLUE-527。结束。'],
	pair: ['只核对这两段。', '已核对两段选区。'],
	again: ['再次核对原先两段。', '两段选区都没有改变。'],
	inline: ['核对两段粘贴内容和图片', '已收到两段文字和一张图片。'],
};
const excerpt = '橙子🍊 PASTE_FULL_102';
const prefix = 'PASTE_START_836'.padEnd(24 * 1024 - 3, 'A');
const tail = '🌱UNSENT_SUFFIX_A';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const pieces = ['GREEN-113', 'BLUE-527'].map(value => {
	const text = turns.segments[1];
	const start = text.indexOf(value);
	const offset = Array.from(text.slice(0, start)).length;
	return { value, start, end: start + value.length, label: '第 1 轮 · 回答 · 第 ' + (offset + 1) + ' 至 ' + (offset + value.length) + ' 个字符' };
});
const source = [...turns.first, ...turns.second, ...turns.append];
const markers = ['ALPHA-173', 'BRAVO-285', 'CHARLIE-469'];
const report = {
	platform: process.platform, arch: process.arch, model, contextWindow,
	fixture: 'development desktop, temporary local workspace, synthetic loopback responses',
	...(nested && { scenario: 'nested whole sessions, removal via IChatService.removeHistoryEntry' }),
	...((nested || ranges) && { gitReview }),
	...(cycle && { scenario: 'B references A, A references B, C selects only the first user message in B after restart' }),
	...(ranges && { scenario: 'two separate excerpts in the same answer, reused after restart' }),
	...(inline && { scenario: 'two native paste entries and a PNG in one request, restart and review', gitReview }),
	requests: [], checks: [], screenshots: [], unexpectedRequests: 0, pageErrors: 0, passed: false,
};
let app, page, origin, pending, failure, checkRepository;
const rejected = Promise.withResolvers();

function content(message) {
	return typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('');
}

// Verify every labelled UTF-16 interval against the independent source values.
// Only lengths, positions and counts appear in the report.
function verifySources(request, payload, last, sources) {
	const expected = sources.flatMap((values, sourceIndex) => values.map((value, index) =>
		'【资料 ' + (sourceIndex + 1) + ' · 消息 ' + (index + 1) + ' · ' + (index % 2 ? '回答' : '提问') + ' · [0,' + value.length + ')】\n' + value));
	assert.equal((payload.match(/【资料 /g) ?? []).length, expected.length);
	assert.ok(last.endsWith(expected.join('\n\n')), 'Missing, stale or reordered material during ' + request.stage);
	if (expected.length) { request.lengths = sources.flat().map(value => value.length); }
	if (nested || cycle) { request.sourceMessages = sources.map(values => values.length); }
}

function respond({ messages, model: requested, stream }) {
	assert.equal(requested, model);
	assert.equal(stream, true);
	const stage = pending;
	assert.ok(stage && turns[stage], 'Unexpected completion outside an explicit send');
	pending = undefined;
	const [prompt, reply] = turns[stage];
	const last = content(messages.findLast(message => message.role === 'user'));
	assert.ok(last.includes(prompt), 'Missing expected prompt during ' + stage);
	if (gitReview && stage === 'nested') { assert.ok(last.includes(prompt + attachmentText)); }
	const request = { stage };
	report.requests.push(request);
	if (stage === 'inline') {
		const parts = messages.at(-1).content;
		assert.ok(Array.isArray(parts));
		assert.deepEqual(parts.filter(part => part.type === 'image_url').map(part => part.image_url.url), ['data:image/png;base64,' + png]);
		assert.equal(last.split(excerpt).length, 2);
		assert.equal(last.split(prefix).length, 2);
		assert.ok(last.includes(prefix + '\n\n') && !/UNSENT_SUFFIX|🌱|\uFFFD/.test(last));
		request.bytes = [Buffer.byteLength(excerpt), Buffer.byteLength(prefix), Buffer.from(png, 'base64').byteLength];
	} else if (stage === 'pair' || stage === 'again') {
		const payload = JSON.stringify(messages);
		const expected = pieces.map(({ value, start, end }) => '【资料 1 · 消息 1 · 回答 · [' + start + ',' + end + ')】\n' + value);
		assert.ok(last.endsWith(expected.join('\n\n')), 'Expected two non-contiguous ranges in source order');
		assert.equal((payload.match(/【资料 /g) ?? []).length, 2);
		request.intervals = pieces.map(({ start, end }) => [start, end]);
		for (const { value } of pieces) { assert.equal(payload.split(value).length - 1, 1); }
		for (const excluded of [turns.segments[0], '开头🌱', 'GAP-808', '结束。']) { assert.ok(!payload.includes(excluded)); }
	} else if (stage === 'revisionQuote') {
		const payload = JSON.stringify(messages);
		verifySources(request, payload, last, [turns.revisionSource]);
		assert.ok([...markers, ...turns.revisionAppend].every(value => !payload.includes(value)));
	} else if (stage === 'reverse') {
		verifySources(request, JSON.stringify(messages), last, [[...turns.quote, ...turns.plain]]);
	} else if (stage === 'limited') {
		const payload = JSON.stringify(messages);
		const forbidden = [turns.quote[1], ...turns.plain];
		request.outsideSelection = forbidden.filter(value => payload.includes(value)).length;
		assert.equal(request.outsideSelection, 0, 'A recursive whole-session reference expanded a selected message');
		verifySources(request, payload, last, [[turns.quote[0]], [...turns.first, ...turns.second, ...turns.reverse]]);
		for (const value of markers.slice(0, 2)) { assert.equal(payload.split(value).length - 1, 1); }
	} else if (stage === 'quote' || stage === 'plain' || stage === 'reuse' || stage === 'nested' || stage === 'afterDelete') {
		// The target answers deliberately contain no source markers. Check all
		// roles so a leak through native history or a system message also fails.
		const payload = JSON.stringify(messages);
		const count = stage === 'quote' || stage === 'nested' ? 4 : stage === 'reuse' ? 6 : 0;
		request.markerCounts = markers.map(marker => payload.split(marker).length - 1);
		assert.deepEqual(request.markerCounts, markers.map((_, index) => Number(index < count / 2)));
		const sources = count ? [source.slice(0, count)] : [];
		if (stage === 'nested' || stage === 'afterDelete') { sources.unshift([...turns.quote, ...turns.plain]); }
		verifySources(request, payload, last, sources);
		if (!count) { assert.ok(source.every(value => !payload.includes(value)), 'Unexpected source text during ' + stage); }
		const replies = messages.filter(message => message.role === 'assistant').map(content);
		if (stage === 'nested' || stage === 'afterDelete') {
			assert.deepEqual(replies, stage === 'nested' ? [] : [turns.nested[1]]);
		} else if (stage !== 'quote') {
			assert.deepEqual(replies, stage === 'reuse' ? [turns.quote[1], turns.plain[1]] : [turns.quote[1]]);
		}
	}
	return reply;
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
			assert.equal(pending, 'models');
			pending = undefined;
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
		const reply = respond(JSON.parse(body));
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta: { content: reply }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		rejected.resolve();
		report.unexpectedRequests++;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function launch() {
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
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setSize(1260, 860));
	await page.locator('.studio-session-navigation:visible').waitFor({ timeout: 45000 });
}

async function createRepository() {
	const git = (args, input) => execFileSync('/usr/bin/git', args, { cwd: workspace, input, encoding: 'utf8', timeout: 5000,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_DIR: path.join(workspace, '.git'), GIT_WORK_TREE: workspace,
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
	git(['init', '--quiet', '--template=', '--initial-branch=main']);
	const blob = git(['hash-object', '-w', '--stdin'], fileText);
	const tree = git(['mktree'], '100644 blob ' + blob + '\tmain.ts\n');
	const head = git(['commit-tree', tree], 'fixture\n');
	git(['update-ref', 'refs/heads/main', head]);
	git(['read-tree', head]);
	await fs.writeFile(attachment, fileText);
	const stamp = async () => (await fs.stat(attachment, { bigint: true })).mtimeNs;
	const index = () => fs.readFile(path.join(workspace, '.git/index'));
	const trees = () => git(['worktree', 'list', '--porcelain']);
	const original = { stamp: await stamp(), index: await index(), trees: trees() };
	return async () => {
		assert.equal(await fs.readFile(attachment, 'utf8'), fileText);
		assert.equal(await stamp(), original.stamp);
		assert.deepEqual(await index(), original.index);
		assert.equal(trees(), original.trees);
		assert.equal(git(['rev-parse', 'HEAD']), head);
	};
}

async function setup() {
	await fs.mkdir(workspace);
	if (gitReview) { checkRepository = await createRepository(); }
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'window.autoDetectColorScheme': false,
	}));
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	await launch();
	await page.locator('.studio-welcome h1:visible').waitFor();
	await page.locator('.studio-setup:visible').click();
	await page.getByLabel('配置名称', { exact: true }).fill('会话复用测试');
	await page.getByLabel('模型 ID', { exact: true }).fill(model);
	await page.getByLabel('服务地址', { exact: true }).fill(origin + '/v1');
	await page.locator('.model-configuration-keyless input').check();
	pending = 'models';
	await page.locator('.model-configuration-fetch-models').click();
	await page.locator('.model-configuration-model-id-trigger:visible').waitFor();
	assert.equal(pending, undefined);
	pending = 'probe';
	await page.locator('.model-configuration-check').nth(1).click();
	await page.locator('.model-configuration-check[data-state=verified]').nth(1).waitFor();
	await page.locator('.model-configuration-save-btn').click();
	await page.locator('.model-configuration-list-item.selected').waitFor();
	await page.getByRole('button', { name: '保存配置' }).waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-welcome:visible').waitFor();
	await page.locator('.studio-setup').waitFor({ state: 'hidden' });
}

const editor = () => page.locator('.studio-thread .interactive-input-part .monaco-editor[role="code"]:visible').last();
const attached = () => page.locator('.studio-thread .interactive-input-part:visible .chat-attached-context-attachment');
const session = stage => page.locator('.studio-session-row').filter({ hasText: turns[stage][0] });
const answer = stage => page.locator('.studio-thread:visible .interactive-response').getByText(turns[stage][1], { exact: false }).last();
const inspector = () => page.locator('.studio-inspector:visible');
const focus = () => editor().locator('textarea:visible, .native-edit-context:visible').first().focus();

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function verifyReply(index, stage) {
	// Old turns can be virtualized after opening the inspector or attaching a source.
	const snapshot = await page.locator('.studio-thread:visible').evaluate(async (container, index) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		const request = widget.viewModel.model.getRequests()[index];
		const response = widget.viewModel.getItems().find(item => item.requestId === request?.id && item.response);
		if (!response?.isComplete || response.isCanceled) { throw new Error('Expected a completed reply'); }
		widget.reveal(response);
		return [request.message.text, response.response.getMarkdown().trim()];
	}, index);
	assert.deepEqual(snapshot, turns[stage]);
	await answer(stage).waitFor();
}

async function draft(stage) {
	await focus();
	await page.keyboard.insertText(turns[stage][0]);
	await editor().getByText(turns[stage][0]).waitFor();
}

async function send(stage) {
	if (stage !== 'reuse' && stage !== 'afterDelete') { await draft(stage); }
	await focus();
	await editor().getByText(turns[stage][0]).waitFor();
	const paired = ['pair', 'again'].includes(stage) || (gitReview && stage === 'nested');
	assert.equal(await attached().count(), stage === 'inline' ? 3 : paired ? 2 : ['quote', 'reuse', 'nested', 'afterDelete', 'revisionQuote', 'reverse', 'limited'].includes(stage) ? 1 : 0);
	assert.equal(pending, undefined);
	assert.equal(report.unexpectedRequests, 0);
	pending = stage;
	await page.keyboard.press('Enter');
	await Promise.race([answer(stage).waitFor({ timeout: 45000 }), rejected.promise]);
	if (failure) { throw failure; }
	await page.locator('.studio-thread .chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().waitFor({ state: 'hidden' });
	await attached().waitFor({ state: 'detached' });
	assert.equal(pending, undefined);
}

async function openInputs() {
	if (!await inspector().isVisible()) { await page.locator('.studio-review:visible').click(); }
	await inspector().locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
}

async function reuse(stage, original) {
	await draft(stage);
	if (stage === 'reuse') {
		await openInputs();
		await inspector().getByText('第 2 / 2 轮', { exact: true }).waitFor();
		assert.equal(await inspector().locator('button.studio-source-reuse').count(), 0);
		await inspector().getByRole('button', { name: '上一轮' }).click();
		await inspector().getByText('第 1 / 2 轮', { exact: true }).waitFor();
	}
	const whole = inspector().locator('.studio-input-source').filter({ hasText: '整个会话' });
	const button = whole.locator('button.studio-source-reuse');
	await button.filter({ hasText: '再次使用' }).waitFor();
	await capture('restored-source');
	const before = report.requests.length;
	await button.click();
	await attached().waitFor();
	// The action is temporarily disabled while the source is revalidated.
	// Exercise a second completed use, not two events in one busy period.
	await button.click();
	await whole.locator('button.studio-source-reuse:enabled').waitFor();
	await editor().getByText(turns[stage][0]).waitFor();
	await verifyReply(0, original);
	assert.equal(await attached().count(), 1);
	await capture('reused-draft');
	await inspector().locator('.studio-inspector-close').click();
	await inspector().waitFor({ state: 'hidden' });
	assert.equal(report.requests.length, before);
	assert.equal(report.unexpectedRequests, 0);
}

async function checkArchives(stages) {
	assert.deepEqual((await fs.readdir(workspace)).sort(), gitReview ? ['.ai-studio', '.git', 'main.ts'] : ['.ai-studio']);
	if (gitReview) { await checkRepository(); }
	const history = path.join(workspace, '.ai-studio', 'history');
	const instructions = [];
	for (const file of await fs.readdir(history)) {
		assert.match(file, /^session-[\w-]+\.jsonl$/);
		const raw = await fs.readFile(path.join(history, file), 'utf8');
		const run = JSON.parse(raw);
		assert.ok(!run.steps.some(step => step.type === 'tool_use'));
		const sourceRun = [turns.first[0], turns.second[0], turns.append[0], turns.segments[0]].includes(run.instruction);
		if (!(nested && sourceRun)) { instructions.push(run.instruction); }
		const reverse = run.instruction === turns.reverse[0];
		if (run.instruction === turns.revisionQuote[0]) {
			assert.ok([...turns.revisionSource, ...turns.revisionAppend].every(value => !raw.includes(value)), 'Version review copied source text to its archive');
		}
		if (reverse || !sourceRun) {
			// A's later run may still contain its own earlier answers. Its newly
			// referenced B messages must not be copied to that archive.
			const excluded = reverse ? [...turns.quote, ...turns.plain] : ranges ? ['GAP-808', ...pieces.map(item => item.value)] : markers;
			assert.ok(excluded.every(marker => !raw.includes(marker)), 'Source text persisted in ' + run.instruction);
		}
	}
	assert.deepEqual(instructions.sort(), stages.map(stage => turns[stage][0] + (gitReview && stage === 'nested' ? attachmentText : '')).sort());
}

async function chooseSource(from) {
	await page.locator('.studio-composer-leading > .codicon-add:visible').click();
	const item = page.getByRole('menuitem', { name: '引入旧会话', exact: true });
	await item.waitFor();
	// Use the same keyboard path as the session reading regression. The
	// composer can still be transitioning when the menu first opens.
	await page.keyboard.press('Home');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	const rows = page.locator('.quick-input-widget .monaco-list-row');
	await rows.filter({ hasText: turns[from][0] }).click();
	await rows.filter({ hasText: '引用整个会话' }).waitFor();
	return rows;
}

async function quoteWholeSession(from, stage) {
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	const rows = await chooseSource(from);
	await rows.filter({ hasText: '引用整个会话' }).click();
	await attached().waitFor();
	if (gitReview && stage === 'nested') {
		await page.locator('.studio-thread:visible').evaluate(async (container, file) => {
			const base = location.href.split('/out/')[0] + '/out/vs/';
			const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { URI }] = await Promise.all(
				['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'base/common/uri'].map(name => import(base + name + '.js')));
			const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
				a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
			await widget.attachmentModel.addFile(URI.file(file));
		}, attachment);
		await attached().filter({ hasText: 'main.ts' }).waitFor();
	}
	await send(stage);
	await session(stage).waitFor();
	const target = await session(stage).getAttribute('data-session');
	assert.ok(target);
	return target;
}

async function checkCycle(parentId) {
	await send('plain');
	await session('first').click();
	await answer('second').waitFor();
	const rows = await chooseSource('quote');
	await rows.filter({ hasText: '引用整个会话' }).click();
	await attached().waitFor();
	await send('reverse');
	await verifyReply(2, 'reverse');
	report.checks.push('The original source referenced its parent in a later turn and received the four parent messages once');
	await app.close();
	await launch();
	await session('quote').waitFor({ timeout: 45000 });
	assert.equal(await session('quote').getAttribute('data-session'), parentId);
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	const choices = await chooseSource('quote');
	await choices.filter({ hasText: '第 1 轮 · 提问' }).click();
	const selection = page.locator('.studio-session-excerpt textarea');
	assert.equal(await selection.inputValue(), turns.quote[0]);
	await selection.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
	await page.getByText('加入本轮', { exact: true }).click();
	await attached().waitFor();
	await capture('selected-message');
	await send('limited');
	await verifyReply(0, 'limited');
	await openInputs();
	await inspector().locator('.studio-session-coverage summary').filter({ hasText: '已读 1/1 批' }).waitFor();
	await capture('cycle-restricted');
	assert.equal(await page.locator('.studio-session-row').count(), 3);
	report.checks.push('After restart C read just one selected parent question and six source messages, with no parent answers or later questions');
	await checkArchives(['first', 'second', 'quote', 'plain', 'reverse', 'limited']);
	assert.deepEqual(report.requests.map(request => request.stage), ['models', 'probe', 'first', 'second', 'quote', 'plain', 'reverse', 'limited']);
}

async function checkRanges() {
	const chip = label => attached().and(page.getByRole('button', { name: '会话片段 · ' + label }));
	await send('segments');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	const attachPiece = async ({ start, end, label }) => {
		const choices = await chooseSource('segments');
		await choices.filter({ hasText: '第 1 轮 · 回答' }).click();
		const selection = page.locator('.studio-session-excerpt textarea');
		assert.equal(await selection.inputValue(), turns.segments[1]);
		await selection.evaluate((node, [start, end]) => node.setSelectionRange(start, end), [start, end]);
		await page.locator('.studio-session-excerpt [aria-live]').filter({ hasText: '已选' + label.split(' · ').at(-1) }).waitFor();
		await page.getByText('加入本轮', { exact: true }).click();
		await chip(label).waitFor();
	};
	for (const piece of pieces) { await attachPiece(piece); }
	await capture('two-excerpts');
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(600, 560));
	await page.waitForFunction(() => innerWidth === 600);
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	const remove = chip(pieces[1].label).getByRole('button', { name: '移除会话片段 · ' + pieces[1].label, exact: true });
	await remove.click({ trial: true });
	assert.ok(await remove.evaluate(node => node.getBoundingClientRect().width >= 27 && node.getBoundingClientRect().height >= 27));
	await capture('ranges-narrow-dark');
	await remove.click();
	await chip(pieces[1].label).waitFor({ state: 'detached' });
	await chip(pieces[0].label).waitFor();
	assert.equal(await attached().count(), 1);
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(1260, 860));
	await page.waitForFunction(() => innerWidth === 1260);
	await attachPiece(pieces[1]);
	report.checks.push('At 600 pixels in dark mode removing the second range retained the first without a request');
	await send('pair');
	await verifyReply(0, 'pair');
	await session('pair').waitFor();
	const target = await session('pair').getAttribute('data-session');
	report.checks.push('Two labelled ranges in a single reply excluded the gap and adjacent text, accounting for a preceding emoji');
	await app.close();
	await launch();
	await session('pair').click({ timeout: 45000 });
	await answer('pair').waitFor();
	assert.equal(await session('pair').getAttribute('data-session'), target);
	await openInputs();
	const panel = inspector();
	const before = report.requests.length;
	if (gitReview) {
		await openReview('light');
		const modal = reviewDialog();
		const sessions = modal.locator('.studio-start-sessions');
		await modal.locator('.studio-start-sessions[data-state="ready"]').waitFor();
		assert.equal(await sessions.count(), 1);
		assert.match(await modal.innerText(), /会话资料 × 2/);
		assert.match(await modal.innerText(), /有版本记录 2 \/ 2/);
		await checkReviewAtZoom({ app, page, evidence, report }, modal, '.studio-start-check-sessions', 'ranges-contrast.png', async () => {
			await modal.locator('.studio-start-sessions[data-state="same"]').waitFor();
			await modal.locator('.studio-start-refresh:focus').waitFor();
		});
		report.checks.push('At 200% zoom in high contrast, Tab reached the unclipped review action, Space verified both excerpts and focus returned to refresh');
		await modal.locator('.studio-start-sessions[data-state="same"]').waitFor();
		assert.match(await sessions.innerText(), /会话来源\s*1\s*项.*一致/s);
		await verifyGitAndQuestion();
		const markup = await modal.innerHTML();
		assert.ok([...pieces.map(item => item.value), 'GAP-808'].every(value => !markup.includes(value)));
		await capture('ranges-review');
		await closeReview();
		assert.equal(report.requests.length, before);
		report.checks.push('After restart both excerpt versions were checked together against one source without revealing the gap or either excerpt');
	}
	for (const { label } of pieces.slice().reverse()) {
		const row = panel.locator('.studio-input-source').filter({ hasText: label });
		await row.getByRole('button', { name: '定位原回答，' + label, exact: true }).waitFor();
		await row.getByRole('button', { name: '再次使用，' + label, exact: true }).press('Enter');
		await chip(label).waitFor();
	}
	assert.equal(report.requests.length, before);
	assert.ok(await attached().evaluateAll(items => items.every(node => node.classList.contains('studio-session-chip')
		&& [node, ...node.querySelectorAll('.monaco-icon-label-container, .monaco-highlighted-label')].every(el => el.scrollWidth <= el.clientWidth + 1))));
	await capture('restored-ranges');
	report.checks.push('Each restored source had its own accessible name and could be reattached by keyboard in reverse order');
	await panel.locator('.studio-inspector-close').click();
	await send('again');
	await verifyReply(0, 'pair');
	await verifyReply(1, 'again');
	await openInputs();
	await inspector().locator('.studio-session-coverage summary').filter({ hasText: '已读 1/1 批' }).click();
	await capture('ranges-receipt');
	report.checks.push('Both excerpts arrived once in original order on reuse with no text from the intervening range');
	await checkArchives(['segments', 'pair', 'again']);
	assert.deepEqual(report.requests.map(request => request.stage), ['models', 'probe', 'segments', 'pair', 'again']);
}

async function checkReuse(target) {
	await session('first').click();
	await answer('second').waitFor();
	await send('append');
	await session('quote').click();
	await answer('quote').waitFor();
	await send('plain');
	await capture('ordinary-follow-up');
	report.checks.push('An ordinary target follow-up retained the first answer and received no source text');

	await app.close();
	await launch();
	await session('quote').click({ timeout: 45000 });
	await answer('plain').waitFor();
	await verifyReply(0, 'quote');
	assert.equal(await session('quote').getAttribute('data-session'), target);
	await reuse('reuse', 'quote');
	report.checks.push('After restart the previous turn added exactly one reference without sending or replacing the draft');
	await send('reuse');
	await verifyReply(0, 'quote');
	await verifyReply(1, 'plain');
	await verifyReply(2, 'reuse');
	await openInputs();
	await inspector().getByText('第 3 / 3 轮', { exact: true }).waitFor();
	await inspector().locator('.studio-session-coverage summary').filter({ hasText: '已读 1/1 批' }).waitFor();
	await capture('updated-source');
	assert.equal(await session('quote').getAttribute('data-session'), target);
	assert.equal(await page.locator('.studio-session-row').count(), 2);
	report.checks.push('The next question read all three source turns once and both prior target answers survived unchanged');
	await checkArchives(['first', 'second', 'quote', 'append', 'plain', 'reuse']);
	assert.deepEqual(report.requests.map(request => request.stage), ['models', 'probe', 'first', 'second', 'quote', 'append', 'plain', 'reuse']);
}

// Use the real history service in the active fixture window, as in run.mjs.
// Bind all three synthetic sessions and the workspace before deleting just A.
async function removeSource(sourceId, parentId, targetId) {
	await page.locator('.studio-thread:visible').evaluate(async (container, { workspace, sourceId, parentId, targetId, prompts, markers }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IChatService }, { IWorkspaceContextService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/chatService/chatService',
				'platform/workspace/common/workspace', 'base/common/uri'].map(name => import(base + name + '.js')));
		const { model, chat, folders } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			model: a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode))?.viewModel?.model,
			chat: a.get(IChatService), folders: a.get(IWorkspaceContextService).getWorkspace().folders,
		}));
		if (folders.length !== 1 || folders[0].uri.toString() !== URI.file(workspace).toString()) { throw new Error('Unexpected fixture workspace'); }
		const roles = [sourceId, parentId, targetId];
		// The service can also list empty live editors that the sidebar omits.
		const entries = (await chat.getLocalSessionHistory()).filter(item => roles.includes(item.sessionResource.toString()));
		if (new Set(roles).size !== 3 || entries.length !== 3 || !roles.every((id, i) =>
			entries.some(item => item.sessionResource.toString() === id && item.title.includes(prompts[i])))) {
			throw new Error('Expected three distinct synthetic fixture sessions');
		}
		const request = model?.getRequests()[0];
		const references = request?.variableData.variables.filter(entry => entry.kind === 'sessionReference');
		if (model?.sessionResource.toString() !== targetId || model.getRequests().length !== 1 || request.message.text !== prompts[2]
			|| references.length !== 1 || !references[0].whole || references[0].value.toString() !== parentId) {
			throw new Error('Unexpected active fixture or parent reference');
		}
		const saved = JSON.stringify([references, request.response.result?.metadata?.studioInput]);
		if (markers.some(value => saved.includes(value))) { throw new Error('Nested source text in saved input'); }
		const resource = entries.find(item => item.sessionResource.toString() === sourceId).sessionResource;
		await chat.removeHistoryEntry(resource);
		if (!chat.isLocalSessionDeleted(resource)) { throw new Error('Source deletion did not persist'); }
	}, { workspace, sourceId, parentId, targetId, prompts: [turns.first[0], turns.quote[0], turns.nested[0]], markers });
}

const reviewDialog = () => page.locator('dialog.studio-start-review:visible');
const revealFile = () => inspector().locator('button.studio-source-reveal[aria-label*="main.ts"]');

async function openReview(theme) {
	if (theme) {
		const switcher = page.locator('.studio-theme-button:not([aria-busy=true])');
		await switcher.waitFor();
		if (await switcher.getAttribute('data-target-theme') === theme) { await switcher.press('Enter'); }
		await page.locator('.monaco-workbench.studio-' + theme).waitFor();
		await switcher.waitFor();
	}
	await inspector().locator('button.studio-turn-review').press('Enter');
	await reviewDialog().waitFor();
}

async function closeReview() {
	await page.keyboard.press('Escape');
	await reviewDialog().waitFor({ state: 'hidden' });
}

async function captureReview(state, theme, selector = '.studio-start-sessions, .studio-start-notice[data-kind="source"]') {
	const resize = async (width, height) => {
		await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(w, h), [width, height]);
		await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) < 2 && Math.abs(innerHeight - h) < 2, [width, height]);
	};
	await page.locator('.monaco-workbench.studio-' + theme).waitFor();
	for (const [width, height] of [[1250, 800], [600, 440]]) {
		await resize(width, height);
		await capture('review-' + state + '-' + theme + '-' + width);
		assert.ok(await reviewDialog().evaluate((el, selector) => {
			const bounds = el.getBoundingClientRect();
			const statuses = [...el.querySelectorAll(selector)];
			return el.scrollWidth <= el.clientWidth + 1 && bounds.top >= 0 && bounds.bottom <= innerHeight + 1
				&& statuses.length > 0 && statuses.every(status => {
					const rect = status.getBoundingClientRect();
					return rect.width > 0 && rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom + 1
						&& status.scrollWidth <= status.clientWidth + 1;
				});
		}, selector), 'The source status should fit inside the dialog at ' + width);
	}
	await resize(1250, 800);
}

function verifyReviewPrivacy(markup) {
	const hidden = [...source, ...turns.quote, ...turns.plain, ...turns.nested, ...turns.afterDelete,
		...turns.revisionSource, ...turns.revisionQuote, ...turns.revisionAppend, fileText, 'main.ts', temporary];
	assert.ok(hidden.every(value => !markup.includes(value)), 'Review exposed source text or a file path');
}

async function verifyGitAndQuestion() {
	const dialog = reviewDialog();
	await dialog.locator('.studio-start-result').waitFor({ timeout: 25000 });
	for (const part of ['repository', 'commit', 'index', 'identity', 'saved', 'question']) {
		assert.equal(await dialog.locator('[data-part="' + part + '"]:visible').getAttribute('data-state'), 'same', part);
	}
}

async function verifyMatchingReview(theme) {
	const dialog = reviewDialog();
	await openReview(theme);
	await verifyGitAndQuestion();
	const sessions = dialog.locator('.studio-start-sessions:visible');
	await dialog.locator('.studio-start-sessions[data-state="ready"]').waitFor();
	assert.match(await sessions.innerText(), /会话来源\s*2\s*项.*可核对/s);
	verifyReviewPrivacy(await dialog.innerHTML());
	await captureReview('available', theme);
	await dialog.locator('button.studio-start-check-sessions').filter({ hasText: '核对引用内容' }).press('Enter');
	await dialog.locator('.studio-start-sessions[data-state="same"]').waitFor();
	assert.match(await sessions.innerText(), /会话来源\s*2\s*项.*一致/s);
	verifyReviewPrivacy(await dialog.innerHTML());
	await captureReview('checked', theme);
	await dialog.locator('.studio-start-inspect:visible').waitFor();
}

// Use a separate pair so the deletion regression retains its exact request
// history, and the ordinary reuse scenario still exercises a non-Git folder.
async function checkChangedSource() {
	await inspector().locator('.studio-inspector-close').click();
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await send('revisionSource');
	const target = await quoteWholeSession('revisionSource', 'revisionQuote');
	await session('revisionSource').click();
	await answer('revisionSource').waitFor();
	await send('revisionAppend');
	await verifyReply(1, 'revisionAppend');
	const before = report.requests.length;
	await session('revisionQuote').click();
	await answer('revisionQuote').waitFor();
	await openInputs();
	await openReview('light');
	const dialog = reviewDialog();
	await dialog.locator('.studio-start-sessions[data-state="ready"]').waitFor();
	await dialog.locator('button.studio-start-check-sessions').filter({ hasText: '核对引用内容' }).press('Enter');
	const changed = dialog.locator('.studio-start-sessions[data-state="different"]');
	await changed.waitFor();
	assert.match(await changed.innerText(), /会话来源\s*1\s*项.*已变化/s);
	assert.equal(await dialog.locator('[data-state="different"]').count(), 1);
	await verifyGitAndQuestion();
	assert.equal(await dialog.locator('.studio-start-inspect:visible, .studio-start-contents:visible').count(), 0);
	assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
	verifyReviewPrivacy(await dialog.innerHTML());
	await capture('review-changed');
	await closeReview();
	assert.equal(await session('revisionQuote').getAttribute('data-session'), target);
	await verifyReply(0, 'revisionQuote');
	assert.equal(report.requests.length, before);
	assert.equal(report.unexpectedRequests, 0);
	report.checks.push('After appending a source turn, only the whole-session reference changed. Review hid the disk comparison and retained the answer without sending a request.');
}

async function verifyDeletedReview(direct = false) {
	const dialog = reviewDialog();
	const notice = dialog.locator('.studio-start-notice[data-kind="source"]');
	await notice.filter({ hasText: direct ? '来源已删除' : '嵌套来源已删除' }).waitFor();
	if (direct) { assert.doesNotMatch(await notice.innerText(), /嵌套来源已删除/); }
	assert.equal(await dialog.locator('[data-state="same"], .studio-start-check-sessions:visible, .studio-start-inspect:visible, .studio-start-contents:visible').count(), 0);
	assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
	verifyReviewPrivacy(await dialog.innerHTML());
}

async function verifyBlockedAttachment() {
	const warning = inspector().locator('.studio-input-file .studio-source-unavailable').filter({ hasText: '来源已删除' });
	const activeEditor = () => page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IEditorService).activeEditor?.resource?.toString());
	});
	const before = await activeEditor();
	assert.equal(await warning.count(), 0);
	await revealFile().press('Enter');
	await warning.waitFor();
	assert.ok(await warning.getAttribute('id'));
	assert.equal(await revealFile().getAttribute('aria-describedby'), await warning.getAttribute('id'));
	assert.equal(await activeEditor(), before);
	await verifyReply(0, 'nested');
}

async function checkNested(parentId) {
	const sourceId = await session('first').getAttribute('data-session');
	assert.ok(sourceId);
	await send('plain');
	const targetId = await quoteWholeSession('quote', 'nested');
	await openInputs();
	const coverage = () => inspector().locator('.studio-session-coverage summary');
	await coverage().filter({ hasText: '已读 1/1 批' }).waitFor();
	assert.equal(await inspector().locator('.studio-nested-deleted').count(), 0);
	const receipt = await coverage().innerText();
	assert.ok(!receipt.includes('已删除'));
	await capture('nested-before');
	report.checks.push('The new target read all visible parent and nested source turns in order, once each');
	const before = report.requests.length;
	const verifyRemoved = async name => {
		await inspector().locator('.studio-nested-deleted').filter({ hasText: '嵌套来源已删除' }).waitFor();
		await session('first').waitFor({ state: 'detached' });
		assert.equal(await session('nested').getAttribute('data-session'), targetId);
		assert.equal(await session('quote').getAttribute('data-session'), parentId);
		assert.equal(await coverage().innerText(), receipt, 'Deletion changed the historical receipt');
		await verifyReply(0, 'nested');
		for (const panel of [inspector(), page.locator('.studio-thread:visible')]) {
			const rendered = await panel.innerHTML();
			assert.ok(markers.every(value => !rendered.includes(value)), 'Deleted source visible in the target');
		}
		await capture(name);
		assert.equal(report.requests.length, before);
		assert.equal(report.unexpectedRequests, 0);
	};
	if (gitReview) {
		assert.ok(await revealFile().isEnabled());
		await verifyMatchingReview('dark');
		await closeReview();
		await verifyMatchingReview('light');
		report.checks.push('Both references matched on explicit review, alongside the question and five Git conditions, in both themes and window sizes');
		// Delete A while the comparison for C → B → A is still expanded.
		await reviewDialog().locator('.studio-start-inspect').press('Enter');
		await reviewDialog().locator('.studio-start-contents dl').waitFor();
	}
	await removeSource(sourceId, parentId, targetId);
	if (gitReview) {
		await verifyDeletedReview();
		await captureReview('deleted', 'light');
		await closeReview();
		await verifyBlockedAttachment();
	}
	await verifyRemoved('nested-deleted');
	await app.close();
	await launch();
	await session('nested').click({ timeout: 45000 });
	await answer('nested').waitFor();
	await openInputs();
	await verifyRemoved('nested-deleted-restart');
	report.checks.push('Deleting only the nested source updated the open inspector and survived restart, preserving the answer and receipt without model calls');
	if (gitReview) {
		await openReview('dark');
		await verifyDeletedReview();
		await captureReview('deleted', 'dark');
		await closeReview();
		await verifyBlockedAttachment();
		await session('quote').click();
		await answer('plain').waitFor();
		await openInputs();
		await inspector().getByText('第 2 / 2 轮', { exact: true }).waitFor();
		await inspector().getByRole('button', { name: '上一轮' }).click();
		await inspector().getByText('第 1 / 2 轮', { exact: true }).waitFor();
		await inspector().locator('.studio-input-source .studio-source-warning').filter({ hasText: '来源已删除' }).waitFor();
		assert.equal(await inspector().locator('button.studio-source-reuse').count(), 0);
		await openReview();
		await verifyDeletedReview(true);
		await capture('review-deleted-direct');
		await closeReview();
		await verifyReply(0, 'quote');
		await session('nested').click();
		await answer('nested').waitFor();
		await openInputs();
		await verifyRemoved('nested-return');
		report.checks.push('Deleting a nested source cleared the expanded comparison and blocked file navigation across restart. Both direct and nested reviews reported the deletion.');
	}
	await reuse('afterDelete', 'nested');
	await send('afterDelete');
	await verifyReply(0, 'nested');
	await verifyReply(1, 'afterDelete');
	await openInputs();
	await inspector().getByText('第 2 / 2 轮', { exact: true }).waitFor();
	await coverage().filter({ hasText: /已读 1\/1 批.*来源已删除/ }).waitFor();
	await capture('nested-reused');
	assert.equal(await session('nested').getAttribute('data-session'), targetId);
	assert.equal(await page.locator('.studio-session-row').count(), 2);
	report.checks.push('Reusing the parent retained both of its turns, omitted all deleted source text and reported the deletion');
	const stages = ['quote', 'plain', 'nested', 'afterDelete'];
	if (gitReview) {
		await checkChangedSource();
		stages.push('revisionSource', 'revisionQuote', 'revisionAppend');
	}
	await checkArchives(stages);
	assert.deepEqual(report.requests.map(request => request.stage), ['models', 'probe', 'first', 'second', ...stages]);
}

// Change only this temporary fixture's in-memory attachment, keeping its
// identity and byte count stable. Restore it before leaving the test or window.
async function observeInlineTurn() {
	return page.locator('.studio-thread:visible').evaluateHandle(async (container, { turns, excerpt, prefix, tail, png, temporary }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		const request = widget.viewModel.model.getRequests()[0];
		const entries = request.variableData.variables;
		const record = request.response.result.metadata.studioInput;
		const checkOriginal = () => {
			if (request.message.text !== turns[0] || !request.response.response.getMarkdown().includes(turns[1])
				|| entries[0]?.code !== excerpt || entries[1]?.code !== prefix + tail || !(entries[2]?.value instanceof Uint8Array)
				|| btoa(String.fromCharCode(...entries[2].value)) !== png) { throw new Error('Unexpected original attachment data or answer'); }
		};
		checkOriginal();
		const hidden = [...turns, excerpt, prefix.slice(0, 15), tail, png, temporary, '样例图片.png', '粘贴片段 1'];
		if (hidden.some(text => JSON.stringify(record).includes(text))) { throw new Error('The input record included attachment contents, title or path'); }
		let restore;
		return {
			receipt: () => {
				const receipt = record.inlineInputs;
				const attempt = record.attempts.find(item => item.sequence === receipt?.attempt);
				return {
					v: receipt?.v, keys: Object.keys(receipt ?? {}).sort(),
					attempt: [attempt?.purpose, attempt?.stage, attempt?.status, attempt?.images, receipt?.attempt === record.question?.attempt],
					versions: receipt?.versions.map(({ version, ...fields }) => ({ ...fields, digest: /^[0-9a-f]{64}$/.test(version) })),
				};
			},
			change: (kind, target, immediate) => {
				checkOriginal();
				if (restore || !target.isConnected) { throw new Error('Overlapping changes or stale review control'); }
				const index = kind === 'full' ? 0 : kind === 'image' || kind === 'missing' ? 2 : 1;
				const original = entries[index];
				if (kind === 'image') {
					const byte = original.value[44];
					restore = () => { original.value[44] = byte; };
					original.value[44] ^= 1;
				} else {
					restore = () => { entries[index] = original; };
					if (kind === 'missing') {
						entries[index] = { ...original, value: undefined };
					} else {
						const code = kind === 'tail' ? prefix + tail.slice(0, -1) + 'B' : original.code.replace('PASTE', 'TASTE');
						if (code === original.code || code.length !== original.code.length) { throw new Error('Expected an equal-length text replacement'); }
						entries[index] = { ...original, code, value: code };
					}
				}
				try { target.click(); }
				finally {
					// A stale disclosure must stop even if the entry is restored
					// before the event loop can process another task.
					if (immediate) { restore(); restore = undefined; }
				}
			},
			reset: () => { restore?.(); restore = undefined; checkOriginal(); },
		};
	}, { turns: turns.inline, excerpt, prefix, tail, png, temporary });
}

async function verifyInlineRows(expected = ['same', 'same', 'same']) {
	await verifyGitAndQuestion();
	const dialog = reviewDialog();
	const rows = dialog.locator('.studio-start-files [data-part^="input-"]');
	assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(el => [el.dataset.part, el.dataset.state])),
		expected.map((state, i) => ['input-' + i, state]));
	const markup = await dialog.innerHTML();
	assert.ok([...turns.inline, excerpt, prefix.slice(0, 15), tail, png, temporary, '样例图片.png', '粘贴片段 1'].every(part => !markup.includes(part)));
	assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), Number(expected.every(state => state === 'same')));
	assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
}

async function changeInlineInputs(turn) {
	const dialog = reviewDialog();
	const refresh = dialog.locator('.studio-start-refresh');
	const inspect = dialog.locator('.studio-start-inspect');
	const change = async (kind, button, verify) => {
		const target = await button.elementHandle();
		try {
			await turn.evaluate((turn, [kind, target, immediate]) => turn.change(kind, target, immediate), [kind, target, !verify]);
			await verify?.();
		} finally {
			await turn.evaluate(turn => turn.reset());
			await target.dispose();
		}
	};
	for (const kind of ['full', 'image']) {
		if (kind === 'full') {
			await inspect.press('Enter');
			await dialog.locator('.studio-start-contents dl').waitFor();
		}
		await change(kind, inspect);
		await dialog.locator('.studio-start-notice[data-kind="inline"]').filter({ hasText: '资料已变化' }).waitFor();
		assert.equal(await dialog.locator('[data-state="same"], .studio-start-inspect:visible, .studio-start-contents:visible').count(), 0);
		assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
		if (kind === 'full') { await capture('inline-stale'); }
		await refresh.press('Enter');
		await verifyInlineRows();
	}
	report.checks.push('Changing paste text or PNG bytes discarded stale matches and disk details before expansion. Only explicit refresh restored them');
	for (const [kind, expected] of [
		['full', ['different', 'same', 'same']],
		['prefix', ['same', 'different', 'same']],
		['image', ['same', 'same', 'different']],
		['missing', ['same', 'same', 'unavailable']],
		['tail', ['same', 'same', 'same']],
	]) {
		await change(kind, refresh, async () => {
			await verifyInlineRows(expected);
			await capture('inline-' + kind);
		});
	}
	await refresh.press('Enter');
	await verifyInlineRows();
	report.checks.push('Same-byte edits to either submitted text or image changed only that row. Missing image was unavailable. Editing just the unsent suffix matched');
}

// Feed the native attachment model directly. This leaves the system clipboard
// alone and exercises the regular draft, submission and history paths.
async function checkInlineInputs() {
	assert.ok(gitReview);
	await page.locator('.studio-thread:visible').evaluate(async (container, { excerpt, code, png }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { Codicon }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'base/common/codicons'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		const paste = (id, name, code) => ({
			kind: 'paste', id, name, icon: Codicon.code, language: 'plaintext', fileName: '', pastedLines: '1 行', code, value: code,
		});
		widget.attachmentModel.addContext(paste('paste-a', '粘贴片段 1', excerpt), paste('paste-b', '粘贴片段 2', code),
			{ kind: 'image', id: 'png-a', name: '样例图片.png', value: Uint8Array.from(atob(png), c => c.charCodeAt(0)), icon: Codicon.fileMedia, isPasted: true, mimeType: 'image/png' });
	}, { excerpt, code: prefix + tail, png });
	await attached().nth(2).waitFor();
	await send('inline');
	await verifyReply(0, 'inline');
	report.checks.push('One request carried both pasted texts and one PNG. The truncated text stopped before a four-byte character with three bytes remaining');
	await session('inline').waitFor();
	const id = await session('inline').getAttribute('data-session');
	assert.ok(id);
	const count = report.requests.length;
	for (const theme of ['light', 'dark']) {
		if (theme === 'dark') {
			await app.close();
			await launch();
			await session('inline').click({ timeout: 45000 });
			await verifyReply(0, 'inline');
			assert.equal(await session('inline').getAttribute('data-session'), id);
		}
		await openInputs();
		const turn = await observeInlineTurn();
		assert.deepEqual(await turn.evaluate(turn => turn.receipt()), {
			keys: ['attempt', 'v', 'versions'], v: 1, attempt: ['chat', 'response', 200, 1, true],
			versions: report.requests.at(-1).bytes.map((bytes, variable) => ({
				variable, kind: variable === 2 ? 'image' : 'paste', bytes, digest: true, ...(variable === 1 && { partial: true }),
			})),
		});
		await openReview(theme);
		await verifyInlineRows();
		await captureReview('inline', theme, '.studio-start-files [data-part^="input-"]');
		if (theme === 'dark') {
			await changeInlineInputs(turn);
		} else {
			await checkDiskReviewAtZoom({ app, page, evidence, report }, reviewDialog(), 'inline-contrast.png');
			report.checks.push('At 200% in high contrast, Tab followed the three receipt rows to disk comparison, and Space expanded and closed it');
		}
		await closeReview();
		await turn.dispose();
		await verifyReply(0, 'inline');
	}
	report.checks.push('All three receipt digests stayed bound to the original successful main request across restart, with no source text or image data in the receipt or review');
	assert.equal(count, report.requests.length);
	assert.deepEqual(report.requests.map(request => request.stage), ['models', 'probe', 'inline']);
	await checkRepository();
	report.checks.push('No new requests, changes to the original answer, tracked file, HEAD, index or worktree list during review');
}

try {
	await fs.mkdir(evidence, { recursive: true });
	await setup();
	if (inline) {
		await checkInlineInputs();
	} else if (ranges) {
		await checkRanges();
	} else {
		await send('first');
		await send('second');
		const target = await quoteWholeSession('first', 'quote');
		report.checks.push('The initial whole-session read delivered both source turns exactly once');
		if (cycle) { await checkCycle(target); }
		else if (nested) { await checkNested(target); }
		else { await checkReuse(target); }
	}
	if (!inline) { report.checks.push('No tool calls or quoted source markers in the target run archives'); }
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(temporary, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
