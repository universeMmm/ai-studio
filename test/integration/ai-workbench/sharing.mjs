/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-sharing-')));
const profile = path.join(tmp, 'profile');
const local = path.join(tmp, '甲');
const foreign = path.join(tmp, '乙');
const evidence = path.resolve('.build/ai-sharing');
const relative = 'reports/summary.md';
const file = path.join(local, relative);
const attachment = path.join(local, 'brief.txt');
const original = '# 原始统计\n\nBASE_REPORT\n';
const first = '# 周报初稿\n\nFIRST_REPORT\n';
const second = '# 周报复核\n\nSECOND_REPORT\n';
const excerpt = '入选片段 MID_B_459';
const inside = 'MID_B_459';
const whole = 'WHOLE_B_281';
const late = 'NEXT_B_864';
const inputOnly = 'ATTACHMENT_542';
const turns = {
	source: ['乙区选段来源', '前文 LEFT_B_684，' + excerpt + '，后文 RIGHT_B_172。'],
	timeline: ['乙区进度记录', '首轮里程碑 ' + whole + '。'],
	append: ['补充进度记录', '第二个里程碑 ' + late + '。'],
	piece: ['核对指定的资料片段', '核对完成，沿用确认过的统计口径。'],
	full: ['核对完整进度', '这段回答不参与分享 OMIT_REPLY_715。'],
	cancel: ['停止本次排程', 'LATE_CANCELLED_REPLY'],
	revise: ['生成并复核本周报告\n/Users/PRIVATE_PATH_504/work.txt\nAuthorization: Bearer synthetic-auth-76123\nhttps://example.invalid/PRIVATE_URL_612', '周报已完成。请复核统计口径。'],
};
const calls = [
	{ id: 'initial', name: 'write_file', input: { path: relative, content: first } },
	{ id: 'correct', name: 'write_file', input: { path: relative, content: second } },
	{ id: 'check', name: 'read_lints', input: { path: relative } },
];
const blocked = [turns.source[0], 'LEFT_B_684', 'RIGHT_B_172', 'PRIVATE_PATH_504', 'synthetic-auth-76123', 'PRIVATE_URL_612', 'MODEL_THOUGHT_ONLY',
	'OMIT_REPLY_715', 'LATE_CANCELLED_REPLY', late, inputOnly, tmp, 'ai-studio-session:', 'vscode-chat-session:', 'studioInput', 'studioRun'];
const modelId = 'share-fixture';
const report = {
	platform: process.platform, arch: process.arch, pass: false, pageErrors: 0, requests: [], screenshots: [], checks: [], exports: [],
	fixture: 'Two temporary desktop workspaces, one temporary profile, loopback model. Only the save picker is redirected. Independent offline reader in an ephemeral Electron partition.',
};
const sent = Promise.withResolvers();
const release = Promise.withResolvers();
let app, home, peer, driver, peerDriver, origin, turn, stage = 'setup', failure;
const thread = page => page.locator('.studio-thread:visible');
const inspector = () => home.locator('.studio-inspector:visible');
const preview = () => home.locator('dialog.studio-share-preview[open]');
const documentView = () => preview().locator('.studio-share-document');
const row = (page, kind) => page.locator('.studio-session-row').filter({ hasText: turns[kind][0] });
const key = name => home.keyboard.press(name);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function next({ messages, model, stream, tools }) {
	assert.ok(turn, 'Review or export unexpectedly issued a model request');
	assert.equal(model, modelId);
	assert.equal(stream, true);
	const { kind } = turn;
	const user = messages.findLastIndex(m => m.role === 'user');
	const input = JSON.stringify(messages[user].content);
	assert.ok(input.includes(turns[kind][0].split('\n')[0]));
	const results = messages.slice(user + 1).filter(m => m.role === 'tool');
	assert.equal(turn.posts++, results.length);
	report.requests.push({ kind, results: results.map(r => r.tool_call_id) });
	if (kind === 'piece') {
		assert.ok(input.includes(excerpt));
		assert.doesNotMatch(input, /LEFT_B_684|RIGHT_B_172/);
	}
	if (kind === 'full') { assert.ok(input.includes(whole)); }
	if (kind === 'cancel') {
		sent.resolve();
		await release.promise;
	}
	if (kind === 'revise') {
		assert.ok(input.includes(inputOnly));
		assert.deepEqual(results.map(r => r.tool_call_id), calls.slice(0, results.length).map(c => c.id));
		const last = results.at(-1);
		if (last) {
			assert.doesNotMatch(last.content, /^\[(denied|cancelled|error)\]/);
			if (last.tool_call_id !== 'check') { assert.equal(last.content, 'File written: ' + relative); }
		}
		assert.equal(await fs.readFile(file, 'utf8'), [original, first, second, second][results.length]);
		const call = calls[results.length];
		if (call) {
			assert.ok(tools.some(tool => tool.function.name === call.name));
			return { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } }] };
		}
	}
	return { content: turns[kind][1] };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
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
		for (const choice of [{ delta: { reasoning_content: 'MODEL_THOUGHT_ONLY' } }, { delta }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function setup() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, original);
	await fs.writeFile(attachment, inputOnly);
	await fs.mkdir(foreign);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const settings = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false, 'workbench.enableExperiments': false,
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
		'window.restoreWindows': 'none', 'files.autoSave': 'off',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: settings } },
	]));
}

async function activate(page, size) {
	const win = await app.browserWindow(page);
	try {
		await win.evaluate((w, size) => { if (size) { w.setContentSize(...size); } w.show(); w.focus(); }, size);
	} finally { await win.dispose(); }
	await page.bringToFront();
	if (size) { await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1, size); }
}

async function prepare(page, root) {
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	await activate(page, [1250, 800]);
	const services = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }, { IHostService }, { URI },
			{ IChatWidgetService }, { IChatService }, { IFileDialogService }, { IDiffStore }, { IAIAgentService }] = await Promise.all([
			'workbench/common/contributions', 'platform/workspace/common/workspace', 'workbench/services/host/browser/host', 'base/common/uri',
			'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/chatService/chatService', 'platform/dialogs/common/dialogs',
			'workbench/contrib/aiDiffApply/browser/diffStore', 'platform/ai/browser/aiAgentService',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const workspace = a.get(IWorkspaceContextService);
			const host = a.get(IHostService), widgets = a.get(IChatWidgetService), chat = a.get(IChatService);
			const dialogs = a.get(IFileDialogService), diffs = a.get(IDiffStore), agent = a.get(IAIAgentService);
			const widget = () => widgets.getAllWidgets().find(w => w.domNode.closest('.studio-thread'));
			const model = () => widget()?.viewModel?.model;
			const latest = () => model()?.getRequests().at(-1);
			return {
				roots: workspace.getWorkspace().folders.map(folder => folder.uri.fsPath),
				open: root => host.openWindow([{ folderUri: URI.file(root) }], { forceNewWindow: true }),
				attach: path => widget().attachmentModel.addFile(URI.file(path)),
				request: () => latest()?.id,
				done: id => latest()?.id !== id && latest()?.response?.isComplete && !agent.isRunning,
				saved: () => diffs.whenSaved(),
				history: () => model()?.getRequests().map(r => ({
					prompt: r.message.text, cancelled: r.response?.isCanceled, references: r.variableData.variables.filter(v => v.kind === 'sessionReference').length,
				})),
				async remove({ source, expected, root }) {
					const folders = workspace.getWorkspace().folders;
					const turns = model()?.getRequests().map(r => [r.message.text, r.response?.response.getMarkdown().trim()]);
					if (folders.length !== 1 || folders[0].uri.fsPath !== root || model()?.sessionResource.toString() !== source
						|| JSON.stringify(turns) !== JSON.stringify([expected])) { throw new Error('Unexpected fixture history'); }
					const matches = (await chat.getLocalSessionHistory()).filter(h => h.sessionResource.toString() === source);
					if (matches.length !== 1) { throw new Error('Expected exactly one synthetic source'); }
					await chat.removeHistoryEntry(matches[0].sessionResource);
					return chat.isLocalSessionDeleted(matches[0].sessionResource);
				},
				saveTo(file) {
					const descriptor = Object.getOwnPropertyDescriptor(dialogs, 'showSaveDialog');
					const calls = [];
					Object.defineProperty(dialogs, 'showSaveDialog', {
						configurable: true, value: async options => {
							calls.push(options.availableFileSystems);
							return URI.file(file);
						},
					});
					return () => {
						if (descriptor) { Object.defineProperty(dialogs, 'showSaveDialog', descriptor); }
						else { delete dialogs.showSaveDialog; }
						return calls;
					};
				},
			};
		});
	});
	assert.deepEqual(await services.evaluate(d => d.roots), [workbenchFsPath(root)]);
	return services;
}

async function start() {
	app = await launchDesktop(local, profile, path.join(tmp, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	home = await app.firstWindow();
	driver = await prepare(home, local);
	[peer] = await Promise.all([app.waitForEvent('window', { timeout: 45000 }), driver.evaluate((d, root) => d.open(root), foreign)]);
	peerDriver = await prepare(peer, foreign);
}

async function stop() {
	await driver.dispose();
	await peerDriver.dispose();
	await app.close();
	app = home = peer = driver = peerDriver = undefined;
}

async function capture(name, nativeWindow) {
	await home.mouse.move(0, 0);
	const target = path.join(evidence, name + '.png');
	if (nativeWindow) {
		// At native zoom a Playwright CSS clip would crop the window.
		const png = await nativeWindow.evaluate(async w => (await w.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
		await fs.writeFile(target, Buffer.from(png, 'base64'));
	} else {
		await home.screenshot({ path: target, scale: 'css', animations: 'disabled' });
	}
	report.screenshots.push(name + '.png');
}

async function send(page, kind) {
	stage = kind;
	const service = page === peer ? peerDriver : driver;
	await activate(page);
	await thread(page).locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 30000 });
	const before = await service.evaluate(d => d.request());
	if (kind === 'revise') {
		await driver.evaluate((d, file) => d.attach(file), attachment);
		await thread(home).locator('.studio-attachment-card').filter({ hasText: 'brief.txt' }).waitFor();
	}
	const input = thread(page).locator('.interactive-input-part .monaco-editor[role=code]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(turns[kind][0]);
	await input.locator('.view-lines').getByText(turns[kind][0].split('\n')[0]).waitFor();
	turn = { kind, posts: 0 };
	await page.keyboard.press('Enter');
	if (kind === 'cancel') {
		await Promise.race([sent.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Missing cancellable request')), 10000).unref())]);
		await thread(page).locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().click();
		release.resolve();
	} else {
		await thread(page).locator('.interactive-response').getByText(turns[kind][1], { exact: false }).last().waitFor({ timeout: 30000 });
	}
	await page.waitForFunction(([d, previous]) => d.done(previous), [service, before]);
	if (failure) { throw failure; }
	assert.equal(turn.posts, kind === 'revise' ? calls.length + 1 : 1);
	turn = undefined;
}

async function reference(kind) {
	stage = 'choose-' + kind;
	await activate(home);
	await home.locator('.studio-composer-leading > .codicon-add:visible').click();
	await home.getByRole('menuitem', { name: '引入旧会话', exact: true }).waitFor();
	for (const press of ['Home', 'ArrowDown', 'ArrowDown', 'Enter']) { await key(press); }
	const rows = home.locator('.quick-input-widget .monaco-list-row:visible');
	for (const text of ['切换来源工作区', '乙', turns[kind][0]]) { await rows.filter({ hasText: text }).click(); }
	if (kind === 'timeline') {
		await rows.filter({ hasText: '引用整个会话' }).click();
	} else {
		await rows.filter({ hasText: '第 1 轮 · 回答' }).click();
		const area = home.locator('.studio-session-excerpt textarea');
		assert.equal(await area.inputValue(), turns.source[1]);
		const start = turns.source[1].indexOf(excerpt);
		await area.evaluate((node, [start, end]) => node.setSelectionRange(start, end), [start, start + excerpt.length]);
		await home.locator('.studio-session-excerpt [aria-live]').filter({ hasText: '已选' }).waitFor();
		await home.getByText('加入本轮', { exact: true }).click();
	}
	await thread(home).locator('.interactive-input-part .chat-attached-context-attachment[aria-label*="乙"]').waitFor();
}

async function inspect(tab) {
	if (!await inspector().isVisible()) { await home.locator('.studio-review:visible').press('Enter'); }
	await inspector().locator('.studio-inspector-metric').filter({ hasText: tab }).press('Enter');
}

async function history() {
	await send(peer, 'source');
	const source = await row(peer, 'source').getAttribute('data-session');
	await peer.locator('.studio-new-button:visible').click();
	await peer.locator('.studio-welcome:visible').waitFor();
	await send(peer, 'timeline');
	const timeline = await row(peer, 'timeline').getAttribute('data-session');
	await reference('source');
	await send(home, 'piece');
	const target = await row(home, 'piece').getAttribute('data-session');
	assert.ok(source && timeline && target && new Set([source, timeline, target]).size === 3);
	blocked.push(source, timeline, target);
	await reference('timeline');
	await send(home, 'full');
	await send(home, 'cancel');
	await send(home, 'revise');
	stage = 'undo';
	await inspect('变更');
	await inspector().locator('.studio-inspector-undo-task:enabled').press('Enter');
	const dialog = home.locator('.monaco-dialog-box:visible');
	await dialog.getByText('覆盖并撤销', { exact: true }).waitFor();
	assert.ok((await dialog.innerText()).includes('summary.md'));
	await dialog.getByText('覆盖并撤销', { exact: true }).click();
	await dialog.getByText('本次任务已撤销', { exact: true }).waitFor();
	await dialog.getByText('好', { exact: true }).click();
	await inspector().locator('.studio-inspector-reviewed').filter({ hasText: '已撤销' }).nth(1).waitFor();
	await driver.evaluate(d => d.saved());
	assert.equal(await fs.readFile(file, 'utf8'), original);
	report.checks.push('Two different foreign references reached the model at the requested scopes. The user cancelled a held reply and rolled back both report writes after a diagnostic check.');

	stage = 'restart';
	await stop();
	await start();
	for (const [page, kind, id] of [[peer, 'timeline', timeline], [home, 'piece', target]]) {
		await activate(page);
		const history = row(page, kind);
		assert.equal(await history.getAttribute('data-session'), id);
		await history.click();
		await thread(page).getByText(turns[page === peer ? 'timeline' : 'revise'][1], { exact: false }).last().waitFor();
	}
	const restored = await driver.evaluate(d => d.history());
	assert.deepEqual(restored.map(r => r.references), [1, 1, 0, 0]);
	assert.equal(restored[2].cancelled, true);
	assert.deepEqual(restored.map(r => r.prompt.split(/\r?\n/)[0]), ['piece', 'full', 'cancel', 'revise'].map(kind => turns[kind][0].split(/\r?\n/)[0]));
	report.checks.push('After restarting both windows the same four turns, cancellation and two reference pointers survived in order.');
	return source;
}

async function deleteSource(source) {
	stage = 'remove-source';
	await activate(peer);
	assert.equal(await row(peer, 'source').getAttribute('data-session'), source);
	await row(peer, 'source').click();
	await thread(peer).getByText(turns.source[1], { exact: false }).last().waitFor();
	// Delete from the background window while the selected reference owns
	// keyboard focus. A window activation must not hide a lost focus target.
	await activate(home);
	await choices('request', 1).focus();
	await key('Tab');
	await preview().locator('.studio-share-choice[data-kind=reference][data-turn="1"] input:checked:focus').waitFor();
	assert.equal(await peerDriver.evaluate((d, args) => d.remove(args), {
		source, expected: turns.source, root: workbenchFsPath(foreign),
	}), true);
	await row(peer, 'source').waitFor({ state: 'detached' });
	await documentView().getByText('来源已删除', { exact: false }).first().waitFor();
	const fallback = preview().locator('.studio-share-turn[data-turn="1"] > summary:focus');
	await fallback.waitFor();
	assert.match(await fallback.getAttribute('aria-label'), /^第 1 轮/);
	assert.equal(await choices('reference', 1).isChecked(), false);
	assert.ok(!(await preview().innerText()).includes(inside));
	report.checks.push('Permanent source removal disabled and cleared the focused checkbox and moved focus to the summary of the same turn.');
}

// Use a reader independent of the workbench's ZIP writer. Limit extracted
// entries to the generated fixture names and verify their CRCs before opening.
async function unpack(bytes, folder) {
	const archive = await promisify(yauzl.fromBuffer)(bytes, { lazyEntries: true, strictFileNames: true });
	const files = new Map();
	try {
		assert.ok(archive.entryCount > 1 && archive.entryCount < 100);
		for (let i = 0; i < archive.entryCount; i++) {
			const next = once(archive, 'entry');
			archive.readEntry();
			const [entry] = await next;
			assert.match(entry.fileName, /^(?:manifest\.json|index\.html|files\/item-\d+\.(?:txt|md|png))$/);
			assert.ok(!files.has(entry.fileName) && entry.uncompressedSize < 1024 * 1024);
			const stream = await promisify(archive.openReadStream.bind(archive))(entry);
			const chunks = [];
			for await (const chunk of stream) { chunks.push(chunk); }
			const body = Buffer.concat(chunks);
			assert.equal(crc32(body), entry.crc32);
			files.set(entry.fileName, body);
		}
	} finally { archive.close(); }
	await fs.mkdir(path.join(folder, 'files'), { recursive: true });
	for (const [name, data] of files) { await fs.writeFile(path.join(folder, name), data, { flag: 'wx' }); }
	return files;
}

function verifyScope(text, mode) {
	for (const marker of blocked) { assert.ok(!text.includes(marker), mode + ' leaked ' + marker); }
	assert.equal(text.includes(inside), mode === 'selected');
	assert.equal(text.includes(whole), mode === 'selected');
	assert.equal(text.includes('来源已删除'), mode === 'deleted');
	assert.ok(text.includes(turns.piece[1]), 'The referring answer must survive source removal');
	assert.ok(text.includes('乙'), 'Expected the foreign source label');
}

function verifyManifest(files, mode) {
	const manifest = JSON.parse(files.get('manifest.json').toString());
	assert.equal(manifest.format, 'ai-studio.share');
	assert.equal(manifest.version, 1);
	const { items } = manifest;
	const ids = new Set(items.map(item => item.id));
	assert.equal(ids.size, items.length);
	const expectedFiles = new Set(['index.html', 'manifest.json']);
	for (const item of items) {
		assert.match(item.id, /^item-\d+$/);
		for (const link of item.links ?? []) { assert.ok(ids.has(link), 'Unresolvable manifest link'); }
		if (item.file) {
			assert.ok(item.file.startsWith('files/' + item.id + '.') && files.has(item.file));
			assert.equal(item.bytes, files.get(item.file).length);
			assert.equal(item.sha256, sha(files.get(item.file)));
			expectedFiles.add(item.file);
		}
	}
	assert.deepEqual(new Set(files.keys()), expectedFiles);
	assert.deepEqual(items.filter(item => item.kind === 'request').map(item => item.turn), [1, 2, 3, 4]);
	assert.ok(items.some(item => item.kind === 'answer' && item.turn === 1 && item.text.includes(turns.piece[1])));
	assert.ok(!items.some(item => item.kind === 'answer' && item.turn === 2 || item.kind === 'attachment'));
	const refs = items.filter(item => item.kind === 'reference');
	assert.deepEqual(refs.map(r => r.turn), [1, 2]);
	const [piece, timeline] = refs;
	if (mode === 'deleted') { assert.equal(piece.source, '来源已删除'); }
	else { assert.ok(piece.source.includes('乙')); }
	assert.ok(timeline.source.includes('乙'));
	if (mode === 'selected') {
		assert.ok(piece.text.includes(excerpt) && !piece.text.includes(whole));
		assert.ok(timeline.text.includes(whole) && !timeline.text.includes(inside));
	} else {
		assert.ok(refs.every(ref => !ref.text && !ref.file));
	}
	const reports = items.filter(item => item.kind === 'artifact');
	assert.equal(reports.length, 2);
	assert.deepEqual(reports.map(item => files.get(item.file).toString()).sort(), [first, second].sort());
	for (const kind of ['step', 'check', 'diff']) { assert.ok(items.some(item => item.kind === kind && item.turn === 4), 'Missing ' + kind); }
	assert.ok(items.some(item => item.kind === 'diff' && /已撤销|回滚/.test(JSON.stringify(item))));
}

// Load the real disk file in a separate sandboxed renderer, with no workbench,
// no preload, no shared cookies or network. Read the visible document only.
async function offline(file, mode) {
	const html = await fs.readFile(file, 'utf8');
	assert.doesNotMatch(html, /<(?:script|iframe|object|embed|base|form)\b|\son\w+\s*=|javascript:/i);
	verifyScope(html, mode);
	const view = await app.evaluate(async ({ BrowserWindow, session }, url) => {
		const storage = session.fromPartition('offline-' + crypto.randomUUID(), { cache: false });
		storage.enableNetworkEmulation({ offline: true });
		const attempts = [];
		storage.webRequest.onBeforeRequest((request, done) => {
			const permitted = request.url === url || request.url.startsWith('data:');
			if (!permitted) { attempts.push(request.resourceType); }
			done({ cancel: !permitted });
		});
		const reader = new BrowserWindow({ width: 900, height: 800, show: false, webPreferences: {
			session: storage, sandbox: true, contextIsolation: true, nodeIntegration: false,
		} });
		try {
			await reader.loadURL(url);
			const result = await reader.webContents.executeJavaScript(`({
				text: document.body.innerText,
				workbench: !!document.querySelector('.monaco-workbench'),
				links: [...document.links].map(link => link.getAttribute('href')),
				ids: [...document.querySelectorAll('[id]')].map(node => node.id)
			})`);
			return { ...result, attempts };
		} finally { reader.destroy(); }
	}, pathToFileURL(file).href);
	assert.equal(view.workbench, false);
	assert.deepEqual(view.attempts, []);
	for (const href of view.links) {
		if (href.startsWith('#')) { assert.ok(view.ids.includes(href.slice(1))); }
		else {
			assert.match(href, /^files\/item-\d+\.(?:txt|md|png)$/);
			await fs.access(path.join(path.dirname(file), href));
		}
	}
	verifyScope(view.text, mode);
	assert.match(view.text, /已取消|已停止/);
	assert.match(view.text, /已撤销|回滚/);
	assert.ok(view.text.includes('FIRST_REPORT') && view.text.includes('SECOND_REPORT'));
	let last = -1;
	for (const label of [turns.piece[1], turns.full[0], turns.cancel[0], turns.revise[1]]) {
		const index = view.text.indexOf(label, last + 1);
		assert.ok(index > last, 'Missing or reordered turn ' + label);
		last = index;
	}
}

const choices = (kind, turn) => preview().locator('.studio-share-choice[data-kind="' + kind + '"]' + (turn ? '[data-turn="' + turn + '"]' : '') + ' input[type=checkbox]');
const idle = () => preview().locator('.studio-share-choices[aria-busy=false]').waitFor();
const save = () => preview().locator('.studio-share-save:enabled');
const notice = () => preview().locator('.studio-share-notice');

async function select(box, checked) {
	await idle();
	assert.equal(await box.isChecked(), !checked);
	await box.press('Space');
	await idle();
	assert.equal(await box.isChecked(), checked);
}

async function launchPreview(theme) {
	await inspect('执行记录');
	await inspector().locator('.studio-share-entry').press('Enter');
	await idle();
	await preview().locator('.studio-share-choice input:focus').waitFor();
	assert.equal(await choices('reference').count(), 2);
	assert.equal(await choices('artifact').count(), 2);
	assert.equal(await choices('attachment').count(), 1);
	for (const kind of ['request', 'answer', 'status', 'reference', 'attachment', 'step', 'diff', 'check', 'artifact']) {
		const checks = await choices(kind).evaluateAll(inputs => inputs.map(input => input.checked));
		assert.ok(checks.length, 'Missing choices for ' + kind);
		assert.ok(checks.every(value => value === ['request', 'answer', 'status'].includes(kind)), 'Unexpected default for ' + kind);
	}
	assert.equal(await documentView().locator('[data-kind=reference] .studio-share-source').count(), 2);
	assert.equal(await documentView().locator('[data-kind=reference] .studio-share-text').count(), 0);
	await capture('defaults-' + theme);
	// Keep non-reference choices identical in all four export pairs.
	await select(choices('answer', 2), false);
	for (const kind of ['step', 'diff', 'check', 'artifact']) {
		const boxes = choices(kind);
		const count = await boxes.count();
		for (let i = 0; i < count; i++) { await select(boxes.nth(i), true); }
	}
}

async function exportFile(mode, format) {
	stage = mode + '-' + format;
	await preview().locator('.studio-share-format').selectOption(format);
	const name = mode + '.' + format;
	const target = path.join(tmp, name);
	const restore = await driver.evaluateHandle((d, path) => d.saveTo(path), target);
	let calls;
	try {
		await save().press('Enter');
		if (mode === 'missing') {
			await notice().filter({ hasText: /附件|brief\.txt/ }).waitFor();
			await idle();
			assert.doesNotMatch(await notice().innerText(), /已保存并验证/);
			await assert.rejects(fs.stat(target), { code: 'ENOENT' });
			await capture('missing-attachment');
			return;
		}
		await notice().filter({ hasText: '已保存并验证 ' + name }).waitFor();
		await idle();
	} finally {
		try { calls = await restore.evaluate(finish => finish()); }
		finally { await restore.dispose(); }
	}
	assert.deepEqual(calls, [['file']]);
	const bytes = await fs.readFile(target);
	const hash = sha(bytes);
	verifyScope(bytes.toString('utf8'), mode);
	let html = target;
	if (format === 'zip') {
		const folder = path.join(tmp, mode);
		const files = await unpack(bytes, folder);
		verifyManifest(files, mode);
		html = path.join(folder, 'index.html');
	}
	await offline(html, mode);
	report.exports.push({ mode, format, sha256: hash, bytes: bytes.length });
	return { target, hash, html };
}

async function pair(mode) {
	verifyScope(await documentView().innerText(), mode);
	const html = await exportFile(mode, 'html');
	const zip = await exportFile(mode, 'zip');
	assert.deepEqual(await fs.readFile(html.html), await fs.readFile(zip.html));
	return [html, zip];
}

async function fold() {
	stage = 'fold';
	const groups = preview().locator('details.studio-share-turn');
	const toggle = preview().locator('.studio-share-fold');
	const selected = () => preview().locator('.studio-share-choice:has(input:checked)').evaluateAll(rows => rows.map(row => row.dataset.id));
	const before = await selected();
	const text = await documentView().innerText();
	assert.equal(await groups.count(), 4);
	await toggle.press('Enter');
	assert.equal(await toggle.getAttribute('aria-label'), '展开全部轮次');
	assert.equal(await preview().locator('.studio-share-turn[open]').count(), 0);
	assert.deepEqual(await selected(), before);
	assert.equal(await documentView().innerText(), text);
	await capture('folded-light');
	await key('Tab');
	await groups.first().locator('summary:focus').waitFor();
	await key('Enter');
	await choices('reference', 1).waitFor();
	assert.equal(await preview().locator('.studio-share-turn[open]').count(), 1);
	await key('Space');
	await choices('reference', 1).waitFor({ state: 'hidden' });
	await key('Shift+Tab');
	await preview().locator('.studio-share-fold:focus').waitFor();
	await key('Space');
	assert.equal(await toggle.getAttribute('aria-label'), '收起全部轮次');
	assert.equal(await preview().locator('.studio-share-turn[open]').count(), 4);
	assert.deepEqual(await selected(), before);
	assert.equal(await documentView().innerText(), text);
	report.checks.push('Keyboard collapse, single-turn disclosure and expand-all preserved every checked item and the entire preview.');
}

async function panelBounds(name, area, nativeWindow) {
	assert.ok(await area.evaluate(node => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth + 1), 'Panel layout: ' + name);
	assert.ok(await preview().evaluate(dialog => {
		const bounds = dialog.getBoundingClientRect();
		const controls = dialog.querySelectorAll('header button, .studio-share-switch button, footer button, footer select');
		return bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight
			&& dialog.clientWidth + 1 >= dialog.scrollWidth && dialog.clientHeight + 1 >= dialog.scrollHeight
			&& [...controls].every(button => {
				const rect = button.getBoundingClientRect();
				return !rect.width || (rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom
					&& button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1);
			});
	}), 'Clipped dialog or controls: ' + name);
	await capture(name, nativeWindow);
}

async function panels(name, nativeWindow) {
	stage = name;
	const view = preview().locator('.studio-share-show-preview');
	const choose = preview().locator('.studio-share-show-choices');
	await choose.press('Enter');
	await choices('reference', 1).waitFor();
	await panelBounds('choices-' + name, preview().locator('.studio-share-choices'), nativeWindow);
	await key('Tab');
	await preview().locator('.studio-share-show-preview:focus').waitFor();
	await key('Enter');
	await documentView().waitFor();
	assert.equal(await view.getAttribute('aria-pressed'), 'true');
	await panelBounds('preview-' + name, documentView(), nativeWindow);
	await key('Tab');
	await preview().locator('.studio-share-document:focus').waitFor();
	await key('Home');
	await home.waitForFunction(() => document.querySelector('.studio-share-document').scrollTop === 0);
	await key('PageDown');
	await home.waitForFunction(() => document.querySelector('.studio-share-document').scrollTop > 0);
	await key('PageUp');
	await home.waitForFunction(() => document.querySelector('.studio-share-document').scrollTop === 0);
	await key('End');
	await home.waitForFunction(() => {
		const reader = document.querySelector('.studio-share-document');
		return reader.scrollHeight - reader.clientHeight - reader.scrollTop < 1;
	});
	await key('Home');
	await key('Shift+Tab');
	await key('Shift+Tab');
	await preview().locator('.studio-share-show-choices:focus').waitFor();
	await key('Space');
	await choices('reference', 1).waitFor();
}

async function compact(theme) {
	await activate(home, [600, 440]);
	await panels(theme + '-600');
	await activate(home, [1250, 800]);
	const win = await app.browserWindow(home);
	try {
		await win.evaluate(w => w.webContents.setZoomFactor(2));
		await home.waitForFunction(() => Math.abs(innerWidth - 625) <= 1 && Math.abs(innerHeight - 400) <= 1);
		assert.equal(await win.evaluate(w => w.webContents.getZoomFactor()), 2);
		await panels(theme + '-zoom', win);
	} finally {
		await win.evaluate(w => w.webContents.setZoomFactor(1));
		await win.dispose();
		await home.waitForFunction(() => Math.abs(innerWidth - 1250) <= 1 && Math.abs(innerHeight - 800) <= 1);
	}
}

async function exercise(source) {
	stage = 'choices';
	await launchPreview('light');
	await pair('default');
	await select(choices('reference', 2), true);
	await select(choices('reference', 1), true);
	await capture('selected-light');
	await fold();
	await compact('light');
	const frozen = await pair('selected');
	await select(choices('reference', 1), false);
	await select(choices('reference', 2), false);
	await pair('unchecked');
	report.checks.push('HTML and ZIP saved with identical non-reference choices. Default and unchecked exports contained only the two source labels. Explicit selection included precisely the excerpt and the whole source.');
	await key('Escape');
	await preview().waitFor({ state: 'detached' });
	await inspector().locator('.studio-share-entry:focus').waitFor();

	await home.locator('.studio-theme-button[data-target-theme=dark]:not([aria-busy=true])').click();
	await home.locator('.monaco-workbench.studio-dark').waitFor();
	await launchPreview('dark');
	await select(choices('reference', 1), true);
	await compact('dark');
	await send(peer, 'append');
	await deleteSource(source);
	assert.ok(await choices('reference', 1).isDisabled());
	assert.ok(await choices('answer', 1).isChecked());
	await capture('deleted-dark');
	await pair('deleted');
	for (const { target, hash, html } of frozen) {
		assert.equal(sha(await fs.readFile(target)), hash);
		await offline(html, 'selected');
	}
	report.checks.push('Deleting a selected source while preview was open revoked only its excerpt. The checked answer survived. Old copies reopened offline unchanged after deletion and a new turn in the whole source.');
	report.checks.push('Independent ZIP extraction checked every entry and CRC, manifest links and both report versions. A sandboxed, offline renderer loaded all eight exports and found the cancelled turn, rollback and selected answers in order.');
	report.checks.push('The readable record, all archive bytes and the preview omitted the unchecked reply, attachment content, paths, URLs, credential and model-only reasoning.');
	report.checks.push('Keyboard tabbing, paging and Escape focus return worked. At 600×440 and 200% native zoom, both panels kept full controls and scrollable content in light and dark themes.');

	stage = 'attachment';
	await select(choices('attachment', 4), true);
	await documentView().locator('[data-kind=attachment]').filter({ hasText: inputOnly }).waitFor();
	await fs.rename(attachment, path.join(tmp, 'away.txt'));
	await exportFile('missing', 'zip');
	await key('Escape');
	await preview().waitFor({ state: 'detached' });
	assert.equal(await fs.readFile(file, 'utf8'), original);
	report.checks.push('Moving the selected attachment after preview produced an actionable error without publishing an incomplete ZIP.');
}

try {
	await setup();
	await start();
	const source = await history();
	const requests = report.requests.length;
	await exercise(source);
	await stop();
	if (failure) { throw failure; }
	assert.equal(report.requests.length, requests + 1);
	assert.equal(report.requests.at(-1).kind, 'append');
	assert.equal(report.pageErrors, 0);
	report.pass = true;
} catch (error) {
	report.failure = stage;
	if (home && !home.isClosed()) { await capture('failure').catch(() => {}); }
	console.error(stage, failure ?? error);
	process.exitCode = 1;
} finally {
	release.resolve();
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
	await fs.rm(tmp, { recursive: true, force: true });
}
