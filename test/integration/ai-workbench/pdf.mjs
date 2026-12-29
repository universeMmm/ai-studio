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
import { workbenchFsPath } from './paths.mjs';
import { checkDiskReviewAtZoom, checkReviewAtZoom } from './reviewZoom.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-pdf-')));
const workspace = path.join(tmp, '资料样例');
const profile = path.join(tmp, 'profile');
const review = process.argv.includes('--review');
const before = process.argv.includes('--review-before');
assert.ok((!before || review) && (!review || ['darwin', 'linux'].includes(process.platform)));
const evidence = path.resolve('.build', before ? 'ai-pdf-review-before' : review ? 'ai-pdf-review' : 'ai-pdf');
const ledger = path.join(workspace, 'ledger.pdf');
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const modelId = 'pdf-fixture';
const report = {
	platform: process.platform, arch: process.arch, pass: false, pageErrors: 0,
	fixture: 'Development workbench and real PDF attachments in a temporary project. Synthetic loopback chat responses.',
	checks: [], screenshots: [], requests: [],
};
let app, page, driver, win, pending, failure, checkRepository, stage = 'startup';
const thread = () => page.locator('.studio-thread:visible');
const cards = () => thread().locator('.interactive-input-part:visible .studio-attachment-card');
const picker = () => page.locator('.studio-pdf-picker:visible');
const rows = () => page.locator('.quick-input-widget:visible .monaco-list-row');
const key = name => page.keyboard.press(name);

const confidential = /COPPER-A73-LEDGER|SCAN-Z54-RECEIPT|LOCKED-D17-RECORD|REGISTER-END|CORRUPT-ONLY|OVERSIZE-ONLY|%PDF-/;
const transient = /COBALT-B84-LEDGER|REGISTER-START|North stockyard/;

function complete({ model, messages }) {
	assert.equal(model, modelId);
	const expected = pending;
	pending = undefined;
	assert.ok(expected, 'Unexpected or repeated request');
	const index = messages.findLastIndex(m => m.role === 'user');
	assert.ok(index >= 0);
	const current = messages[index].content;
	assert.ok(typeof current === 'string' && current.startsWith(expected.question));
	assert.ok(!confidential.test(JSON.stringify(messages)), 'Unread pages, parser input or truncated text leaked to the model');
	assert.ok(!transient.test(JSON.stringify(messages.slice(0, index))), 'Earlier PDF text was carried over');
	const pages = Array.from(current.matchAll(/^\[第 (\d+) 页\]$/gm), match => Number(match[1]));
	assert.deepEqual(pages, expected.marker ? [2] : []);
	if (expected.file) {
		assert.ok(current.includes(workbenchFsPath(path.join(workspace, expected.file))), 'Missing attachment path');
	} else {
		assert.equal(current, expected.question);
	}
	if (expected.marker) {
		assert.equal(current.split(expected.marker).length, 2, 'Exactly one copy of the selected text is required');
		assert.ok(current.indexOf('[第 2 页]') < current.indexOf(expected.marker));
	} else {
		assert.ok(!transient.test(current), 'Only the file path may be included');
	}
	return expected.reply;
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
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		const content = complete(JSON.parse(Buffer.concat(chunks).toString('utf8')));
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta: { content }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		res.writeHead(400).end();
	}
});

async function createRepository() {
	const git = (args, input) => execFileSync('/usr/bin/git', args, { cwd: workspace, input, encoding: 'utf8', timeout: 5000,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_DIR: path.join(workspace, '.git'), GIT_WORK_TREE: workspace,
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
	git(['init', '--quiet', '--template=', '--initial-branch=main']);
	const bytes = await fs.readFile(ledger);
	const blob = git(['hash-object', '-w', '--stdin'], bytes);
	const tree = git(['mktree'], '100644 blob ' + blob + '\tledger.pdf\n');
	const head = git(['commit-tree', tree], 'fixture\n');
	git(['update-ref', 'refs/heads/main', head]);
	git(['read-tree', head]);
	const index = () => fs.readFile(path.join(workspace, '.git/index'));
	const trees = () => git(['worktree', 'list', '--porcelain']);
	const original = { index: await index(), trees: trees() };
	return async () => {
		assert.deepEqual(await fs.readFile(ledger), bytes);
		assert.deepEqual(await index(), original.index);
		assert.equal(trees(), original.trees);
		assert.equal(git(['rev-parse', 'HEAD']), head);
	};
}

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	// Synthetic ReportLab fixtures checked with pypdf and Poppler. The encrypted
	// document uses a sample password and the scan has no text layer.
	await fs.mkdir(workspace);
	await fs.copyFile(new URL('./fixtures/pdf/ledger.pdf', import.meta.url), ledger);
	if (review) {
		checkRepository = await createRepository();
	} else {
		for (const file of ['notes.pdf', 'scan.pdf', 'protected.pdf']) {
			await fs.copyFile(new URL('./fixtures/pdf/' + file, import.meta.url), path.join(workspace, file));
		}
		await fs.writeFile(path.join(workspace, 'damaged.pdf'), '%PDF-1.7\nCORRUPT-ONLY\n');
		const oversized = path.join(workspace, 'oversized.pdf');
		await fs.writeFile(oversized, '%PDF-1.7\nOVERSIZE-ONLY\n');
		await fs.truncate(oversized, 16 * 1024 * 1024 + 1);
	}

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.index.enabled': false, 'security.workspace.trust.enabled': false, 'git.enabled': false,
		'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'workbench.enableExperiments': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'window.autoDetectColorScheme': false,
		'workbench.reduceMotion': 'on', 'workbench.colorTheme': 'Default Light Modern',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
	await launch();
}

async function launch() {
	const origin = 'http://127.0.0.1:' + server.address().port;
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await thread().waitFor({ timeout: 45000 });
	win = await app.browserWindow(page);
	await win.evaluate((w, height) => { w.setContentSize(1250, height); w.show(); w.focus(); }, review ? 800 : 820);
	await page.bringToFront();
	await thread().locator('.studio-model-picker .model-picker-name:visible').filter({ hasText: 'Fixture' }).waitFor({ timeout: 30000 });
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IAIAgentService }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/ai/browser/aiAgentService',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const widgets = accessor.get(IChatWidgetService), agent = accessor.get(IAIAgentService);
			const widget = () => widgets.lastFocusedWidget;
			const latest = () => widget()?.viewModel?.model.getRequests().at(-1);
			return {
				input: () => widget()?.getInput(),
				request: () => latest()?.id,
				done: previous => !agent.isRunning && latest()?.id !== previous && !!latest()?.response?.isComplete,
				record: () => latest()?.response?.result?.metadata?.studioInput,
				ranges: () => widget().attachmentModel.attachments.map(item => item.pdfRange ?? null),
			};
		});
	});
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function attach(name) {
	await thread().locator('.studio-composer-leading > .codicon-add').click();
	await page.getByText('搜索项目文件', { exact: true }).first().waitFor();
	await key('Home');
	await key('ArrowDown');
	await key('Enter');
	await page.locator('.quick-input-widget input:visible').first().fill(name);
	await rows().filter({ hasText: name }).first().click();
	await cards().filter({ hasText: name }).locator('button.studio-pdf-range').filter({ hasText: '仅路径' }).waitFor();
	assert.equal(await cards().count(), 1);
}

async function openPicker(via = 'keyboard') {
	if (via === 'list') {
		await thread().locator('.studio-draft-sources').click();
		await rows().filter({ hasText: 'ledger.pdf' }).filter({ hasText: '仅路径' }).click();
	} else if (via === 'mouse') {
		await cards().locator('button.studio-pdf-range').click();
	} else {
		await cards().locator('button.studio-pdf-range').press('Enter');
	}
	await picker().locator('input.studio-pdf-input:focus').waitFor();
}

async function preview(range, label, screenshot) {
	await picker().locator('.studio-pdf-input').fill(range);
	await page.locator('.studio-pdf-picker[data-state="ready"]:visible').waitFor();
	const status = await picker().locator('.studio-pdf-status').innerText();
	assert.match(status, label);
	assert.ok(await picker().evaluate(node => [...node.querySelectorAll('button, input')].every(el => {
		if (el.offsetParent === null) { return true; }
		const rect = el.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
	})), 'Clipped PDF picker controls');
	if (screenshot) { await capture(screenshot); }
}

async function select(range, label, screenshot) {
	await preview(range, label, screenshot);
	await key('Enter');
	await picker().waitFor({ state: 'hidden' });
	const [start, end = start] = range.split('-').map(Number);
	assert.deepEqual(await driver.evaluate(d => d.ranges()), [{ start, end }]);
	await cards().locator('button.studio-pdf-range').filter({ hasText: '第 ' + start }).waitFor();
}

async function send(question, file, receipt, marker) {
	const previous = await driver.evaluate(d => d.request());
	const reply = '已核对资料范围。第 ' + (report.requests.length + 1) + ' 次记录。';
	pending = { question, file, marker, reply };
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:visible').last().click();
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await key(mod + '+a');
	await page.keyboard.insertText(question);
	await page.waitForFunction(([d, value]) => d.input() === value, [driver, question]);
	await key('Enter');
	await page.waitForFunction(([d, id]) => d.done(id), [driver, previous], { timeout: 30000 });
	if (failure) { throw failure; }
	assert.equal(pending, undefined);
	await thread().locator('.interactive-response').filter({ hasText: reply }).last().waitFor();
	const record = await driver.evaluate(d => d.record());
	const sources = record.sources.filter(s => s.kind === 'file');
	assert.equal(sources.length, file ? 1 : 0);
	const source = sources[0];
	assert.deepEqual(source?.pdf, receipt);
	assert.ok(!transient.test(JSON.stringify(record)) && !confidential.test(JSON.stringify(record)), 'PDF text persisted in input metadata');
	if (marker) {
		assert.ok(source.bytes > 0 && source.bytes <= 24 * 1024);
	} else if (file) { assert.equal(source.treatment, 'path'); }
	assert.equal(await cards().count(), 0);
	report.requests.push({ stage, treatment: source?.treatment, bytes: source?.bytes, receipt: source?.pdf });
}

// Hold one real reader result at the Electron delivery boundary. This makes
// Escape race a live view even on computers that parse a tiny PDF in one frame.
async function cancelPreview() {
	const held = await app.evaluateHandle(({ app }) => {
		const origin = /^https:\/\/[0-9a-f-]+\.invalid\/$/;
		const ready = Promise.withResolvers();
		const observe = (_event, contents) => {
			contents.once('did-start-navigation', ({ url }) => {
				if (!origin.test(url)) { return; }
				app.off('web-contents-created', observe);
				const execute = contents.executeJavaScript.bind(contents);
				contents.executeJavaScript = async (code, ...args) => {
					if (code !== 'globalThis.studioPdfResult') { return execute(code, ...args); }
					const result = await execute(code, ...args);
					const probe = await execute('({ node: typeof process !== "undefined" || typeof require !== "undefined", bridge: typeof vscode !== "undefined" })');
					const closed = new Promise(resolve => contents.once('destroyed', resolve));
					ready.resolve({ ...probe, id: contents.id, preloads: contents.session.getPreloadScripts().length, read: result.receipt.pages[0]?.state });
					await closed;
					return result;
				};
			});
		};
		app.on('web-contents-created', observe);
		const timer = setTimeout(() => {
			app.off('web-contents-created', observe);
			ready.resolve(undefined);
		}, 8000);
		return { probe: ready.promise.finally(() => clearTimeout(timer)) };
	});
	try {
		await picker().locator('.studio-pdf-input').fill('1');
		const probe = await held.evaluate(state => state.probe);
		assert.ok(probe, 'A live PDF reader must be observed before cancelling');
		const { id, ...summary } = probe;
		assert.deepEqual(summary, { node: false, bridge: false, preloads: 0, read: 'text' });
		assert.equal(await picker().getAttribute('data-state'), 'loading');
		await key('Escape');
		await picker().waitFor({ state: 'hidden' });
		const released = await app.evaluate(async ({ webContents }, id) => {
			const contents = webContents.fromId(id);
			if (!contents) { return true; }
			return new Promise(resolve => {
				const timer = setTimeout(() => resolve(false), 3000);
				contents.once('destroyed', () => { clearTimeout(timer); resolve(true); });
			});
		}, id);
		assert.ok(released, 'Escape must release the pending parser before its own timeout');
		report.cancelledReader = { ...summary, released };
	} finally { await held.dispose(); }
}

async function openPageRetry() {
	const original = thread().locator('.interactive-request').filter({ hasText: '核对所选页的库存记录' }).last();
	await original.getByText(/核对所选页的库存记录/).last().hover();
	await original.locator('.request-hover .codicon-replace').click();
	const dialog = page.locator('.studio-retry-dialog:visible');
	const source = dialog.locator('.studio-retry-source').filter({ hasText: 'ledger.pdf' });
	await source.locator('.studio-retry-delta').filter({ hasText: /第 2 页.*已读 1 页/ }).waitFor();
	return { dialog, source };
}

async function retryDraft() {
	const before = await driver.evaluate(d => d.record());
	const draft = '这份草稿保留到下一轮。';
	const composer = thread().locator('.interactive-input-part .monaco-editor[role=code]:visible').last();
	await composer.click();
	await page.keyboard.insertText(draft);
	await page.waitForFunction(([d, draft]) => d.input() === draft, [driver, draft]);
	const { dialog, source } = await openPageRetry();
	await source.locator('.studio-retry-range').click();
	const input = picker().locator('.studio-pdf-input:focus');
	assert.equal(await input.inputValue(), '2');
	await preview('1', /第 1 页.*已读 1 页/);
	await key('Enter');
	await picker().waitFor({ state: 'hidden' });
	await source.locator('.studio-retry-delta').filter({ hasText: /原为第 2 页.*第 1 页.*已读 1 页/ }).waitFor();
	await capture('retry-draft');
	await dialog.locator('.studio-retry-cancel').click();
	await dialog.waitFor({ state: 'hidden' });
	assert.equal(await driver.evaluate(d => d.input()), draft);
	assert.deepEqual(await driver.evaluate(d => d.ranges()), []);
	assert.deepEqual(await driver.evaluate(d => d.record()), before);
	assert.equal(failure, undefined);
	await composer.click();
	await key(mod + '+a');
	await key('Backspace');
	await page.waitForFunction(d => d.input() === '', driver);
	report.checks.push('A retry opened on page 2 and showed the change to page 1. Cancelling preserved the original page receipt and separate unsent draft without sending any request.');
}

const dialog = () => page.locator('dialog.studio-start-review:visible');
const pdfRow = () => dialog().locator('.studio-start-files [data-part="input-0"]');

async function verifyReview(state) {
	await dialog().locator('.studio-start-result').waitFor({ timeout: 25000 });
	const markup = await dialog().innerHTML();
	assert.ok(!transient.test(markup) && !confidential.test(markup) && !markup.includes('ledger.pdf') && !markup.includes(tmp));
	assert.doesNotMatch(markup, /[0-9a-f]{64}|file:\/\/|核对所选页的库存记录/i);
	const states = Object.fromEntries(await dialog().locator('[data-part]:visible').evaluateAll(nodes => nodes.map(el => [el.dataset.part, el.dataset.state])));
	assert.deepEqual(states, {
		repository: 'same', commit: 'same', index: 'same', question: 'same',
		...(!before && { 'model-input': 'same', 'tool-policy': 'same', 'built-in-input': 'same', 'personal-rule': 'ready' }),
		saved: state === 'different' || state === 'unavailable' ? 'different' : 'same',
		identity: state === 'unavailable' ? 'different' : 'same', 'input-0': state,
	});
	const details = await dialog().locator('.studio-start-files').filter({ has: page.locator('[data-part="input-0"]') }).innerText();
	assert.match(details, /PDF/);
	if (!before) {
		assert.match(details, /资料 1 · PDF 原件/);
		assert.match(details, /第 2 页/);
		assert.match(await pdfRow().innerText(), state === 'same' ? /一致/ : state === 'different' ? /已变化/ : /无法读取/);
		assert.equal(await dialog().locator('.studio-start-inspect:visible').count(), Number(state === 'same'));
	}
}

// Only the isolated model's in-memory page range and profile are changed.
// Never overwrite the saved receipt with the new range.
async function observePdfTurn() {
	return thread().evaluateHandle(async container => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IConfigurationService, ConfigurationTarget }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'platform/configuration/common/configuration'].map(name => import(base + name + '.js')));
		const [widget, config] = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => [
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)), a.get(IConfigurationService),
		]);
		const request = widget.viewModel.model.getRequests()[0];
		const entries = request.variableData.variables;
		const original = entries[0];
		const data = () => request.response.result.metadata.studioInput;
		const receipt = data().gitInputs;
		const version = receipt?.versions[0];
		const attempt = data().attempts.find(item => item.sequence === receipt?.attempt);
		if (entries.length !== 1 || original.pdfRange?.start !== 2 || original.pdfRange.end !== 2 || receipt?.versions.length !== 1
			|| version.variable !== 0 || version.query.pdf?.start !== 2 || version.query.pdf.end !== 2 || !/^[0-9a-f]{64}$/.test(version.version)
			|| !/^[0-9a-f]{64}$/.test(version.pdfScope)
			|| attempt?.purpose !== 'chat' || attempt.status !== 200 || attempt.stage !== 'response' || data().question?.attempt !== receipt.attempt) {
			throw new Error('PDF version missing or not bound to the successful request');
		}
		const saved = JSON.stringify(data());
		const key = 'ai.toolPermissions';
		const permissions = config.inspect(key).userLocalValue;
		return {
			replacePages(changed) {
				const entry = changed ? { ...original, pdfRange: { start: 1, end: 1 } } : original;
				widget.viewModel.model.updateRequest(request, { ...request.variableData, variables: changed ? [entry] : entries });
			},
			change(target, immediate) {
				if (!target.isConnected || entries[0] !== original) { throw new Error('Stale PDF review fixture'); }
				entries[0] = { ...original, pdfRange: { start: 1, end: 1 } };
				try { target.click(); }
				finally { if (immediate) { entries[0] = original; } }
			},
			restore() { entries[0] = original; },
			unchanged: () => request.variableData.variables[0] === original && JSON.stringify(data()) === saved,
			permission: deny => config.updateValue(key, deny ? { ...permissions, read_file: 'deny' } : permissions, ConfigurationTarget.USER_LOCAL),
		};
	});
}

async function verifyStopped() {
	assert.equal(await dialog().locator('[data-state], .studio-start-inspect:visible, .studio-start-contents:visible').count(), 0);
	assert.equal(await dialog().locator('.studio-start-contents').textContent(), '');
}

async function recheck(state) {
	await dialog().locator('.studio-start-refresh').press('Enter');
	await verifyReview(state);
}

async function changePageSelection(turn) {
	stage = 'page-change';
	for (const control of ['inspect', 'refresh']) {
		const inspect = dialog().locator('.studio-start-inspect');
		if (control === 'refresh') {
			await inspect.press('Space');
			await dialog().locator('.studio-start-contents dl').waitFor();
		}
		const target = await dialog().locator('.studio-start-' + control).elementHandle();
		try {
			// A changed range must block an already available disclosure even
			// if the original is restored before the next event-loop task.
			await turn.evaluate((d, [target, immediate]) => d.change(target, immediate), [target, control === 'inspect']);
			await dialog().locator('.studio-start-notice[data-kind="source"]').filter({ hasText: 'PDF' }).waitFor();
			await verifyStopped();
			if (control === 'inspect') { await capture('review-page-change'); }
		} finally {
			await turn.evaluate(d => d.restore());
			await target.dispose();
		}
		await recheck('same');
	}
	report.checks.push('Changing only page 2 to page 1 blocked refresh and a stale disclosure. Restoring the attachment still required explicit rechecking.');

	await dialog().locator('.studio-start-inspect').press('Space');
	await dialog().locator('.studio-start-contents dl').waitFor();
	try {
		await turn.evaluate(d => d.replacePages(true));
		await dialog().locator('.studio-start-notice[data-kind="source"]').filter({ hasText: 'PDF' }).waitFor();
		await verifyStopped();
	} finally { await turn.evaluate(d => d.replacePages(false)); }
	await verifyStopped();
	await recheck('same');
	report.checks.push('A native request update invalidated an expanded comparison immediately. Restoring it did not refresh the result automatically.');

	stage = 'permission';
	const stale = dialog().locator('[data-kind="stale"]');
	try {
		await turn.evaluate(d => d.permission(true));
		await stale.filter({ hasText: '没有读取项目文件的权限' }).waitFor();
		await verifyStopped();
		await dialog().locator('.studio-start-refresh').press('Enter');
		await verifyStopped();
		assert.match(await stale.innerText(), /没有读取项目文件的权限/);
		await capture('review-denied');
	} finally { await turn.evaluate(d => d.permission(false)); }
	await verifyStopped();
	await recheck('same');
	report.checks.push('Revoking local file reads cleared the PDF match and blocked refresh. Restoring access did not silently reread the source.');
}

// Repoint exactly one page to the other page's stream. Neither the other
// page's bytes, nor the length of the file or its xref offsets change.
function repointPage(bytes, page) {
	const edited = Buffer.from(bytes);
	const [from, to] = page === 1 ? [10, 11] : [11, 10];
	const offset = edited.indexOf('/Contents ' + from + ' 0 R');
	assert.ok(offset > 0);
	edited.write('/Contents ' + to + ' 0 R', offset, 'ascii');
	return edited;
}

async function changePdfSource() {
	const bytes = await fs.readFile(ledger);
	const invalidated = async () => {
		await dialog().locator('.studio-start-notice[data-kind="stale"]').waitFor();
		await verifyStopped();
	};
	for (const page of [1, 2]) {
		stage = 'changed-page-' + page;
		const edited = repointPage(bytes, page);
		await fs.writeFile(ledger, edited);
		await invalidated();
		await recheck('different');
		await capture('review-changed-page-' + page);
		assert.deepEqual(await fs.readFile(ledger), edited);
		await fs.writeFile(ledger, bytes);
		await invalidated();
		await recheck('same');
	}
	report.checks.push('Equal-length changes to either page invalidated the whole-file version, including a page 1 edit leaving the submitted page 2 unchanged.');
	stage = 'source-removed';
	const outside = path.join(tmp, 'removed.pdf');
	await fs.rename(ledger, outside);
	await invalidated();
	await recheck('unavailable');
	await capture('review-removed');
	await fs.rename(outside, ledger);
	await invalidated();
	await recheck('same');
	report.checks.push('Moving the original outside the project left the PDF unavailable. Only returning the same file and refreshing restored the match.');
}

async function resize(width, height) {
	await win.evaluate((w, [width, height]) => w.setContentSize(width, height), [width, height]);
	await page.waitForFunction(([width, height]) => Math.abs(innerWidth - width) < 2 && Math.abs(innerHeight - height) < 2, [width, height]);
}

async function reviewWithKeyboard() {
	stage = 'review-contrast';
	// A 512 × 280 CSS viewport forces scrolling below the sticky header.
	await resize(1024, 560);
	await checkDiskReviewAtZoom({ app, page, evidence, report }, dialog(), 'review-contrast.png', async capture => {
		await dialog().locator('.studio-start-inspect[aria-expanded="false"]:focus').waitFor();
		await verifyReview('same');
		assert.ok(await pdfRow().evaluate(async row => {
			const modal = row.closest('dialog');
			row.scrollIntoView({ block: 'center', behavior: 'instant' });
			await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
			const box = modal.getBoundingClientRect();
			const top = modal.querySelector('header').getBoundingClientRect().bottom;
			return modal.scrollTop > 0 && modal.scrollWidth <= modal.clientWidth + 1
				&& [row.previousElementSibling, row.querySelector('small'), row.querySelector('span')].every(node => {
					const rect = node.getBoundingClientRect();
					return rect.height > 0 && rect.width > 0 && rect.top >= top && rect.bottom <= box.bottom
						&& rect.left >= box.left && rect.right <= box.right && node.scrollWidth <= node.clientWidth + 1;
				});
		}), 'PDF label, selected pages and state should fit below the sticky header at 200%');
		await capture('review-contrast-pages.png');
	});
	await resize(1250, 800);
	report.checks.push('At 200% zoom in high contrast, Tab reached disk comparison and Space opened and closed it. The scrolled PDF label, page 2 and match all fit below the header.');
}

async function ledgerStamp() {
	return page.evaluate(async file => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IFileService }, { URI }, { hash }] = await Promise.all(
			['workbench/common/contributions', 'platform/files/common/files', 'base/common/uri', 'base/common/hash'].map(name => import(base + name + '.js')));
		const files = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IFileService));
		const uri = URI.file(file);
		const { mtime, size, etag } = await files.stat(uri);
		return { mtime, size, etag, disk: hash([uri.toString(), etag]) };
	}, ledger);
}

async function captureRetryViews(theme, panel) {
	const original = await panel.elementHandle();
	for (const [width, height] of [[1250, 800], [600, 440]]) {
		await resize(width, height);
		assert.ok(await original.evaluate(el => el.isConnected && !!el.offsetWidth), 'Resize dismissed the original retry draft');
		await panel.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
		assert.ok(await panel.evaluate(node => {
			const controls = Array.from(node.querySelectorAll('button, .studio-retry-name, .studio-retry-delta'));
			return node.scrollWidth <= node.clientWidth + 1 && controls.every(el => {
				const rect = el.getBoundingClientRect();
				return rect.width > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1;
			});
		}), 'Retry controls must remain reachable at ' + width);
		await capture('retry-' + theme + '-' + width);
	}
	await resize(1250, 800);
	assert.ok(await original.evaluate(el => el.isConnected && !!el.offsetWidth));
	await original.dispose();
}

async function retryWithSameStamp(stamp, answer) {
	stage = 'retry-matching-etag';
	const inspector = page.locator('.studio-inspector:visible');
	if (await inspector.isVisible()) { await inspector.locator('.studio-inspector-close').click(); }
	await inspector.waitFor({ state: 'hidden' });
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:visible').last().click();
	const record = await driver.evaluate(d => d.record());
	const original = record.sources.find(item => item.pdf);
	assert.match(original.pdfVersion, /^[0-9a-f]{64}$/);
	assert.ok(stamp.etag);
	assert.equal(original.disk, stamp.disk);
	const bytes = await fs.readFile(ledger);
	const restoreTime = async () => {
		await fs.utimes(ledger, (await fs.stat(ledger)).atime, new Date(stamp.mtime));
		assert.deepEqual(await ledgerStamp(), stamp);
	};
	// The preceding Git comparison edited and restored the same fixture.
	// Reproduce the timestamp of the original submission before preview.
	await restoreTime();
	try {
		const { dialog, source } = await openPageRetry();
		const submit = dialog.locator('.studio-retry-submit');
		assert.ok(await submit.isEnabled());
		await captureRetryViews('dark', dialog);
		await fs.writeFile(ledger, repointPage(bytes, 1));
		await restoreTime();
		await submit.click();
		for (const state of ['confirmation', 'reopened']) {
			if (state === 'reopened') { await openPageRetry(); }
			await dialog.locator('.studio-retry-status').filter({ hasText: /已变化.*重新选择页码/ }).waitFor();
			assert.match(await source.locator('.studio-retry-delta').innerText(), /第 2 页.*已读 1 页/);
			assert.doesNotMatch(await source.locator('.studio-retry-delta').innerText(), /保留|已变化/);
			assert.ok(await source.evaluate(el => el.classList.contains('warning')));
			assert.ok(await submit.isDisabled());
			assert.doesNotMatch(await dialog.innerHTML(), /[0-9a-f]{64}|COPPER-A73-LEDGER|COBALT-B84-LEDGER/i);
			if (state === 'confirmation') {
				await capture('review-retry-matching-etag');
				await resize(600, 440);
				assert.ok(await dialog.isVisible());
				await capture('review-retry-matching-etag-600');
				await resize(1250, 800);
				assert.ok(await dialog.isVisible());
			}
			await dialog.locator('.studio-retry-cancel').click();
			await dialog.waitFor({ state: 'hidden' });
			await answer().waitFor();
			assert.equal(await thread().locator('.interactive-request').count(), 1);
			assert.deepEqual(await driver.evaluate(d => d.record()), record);
			assert.equal(report.requests.length, 1);
			assert.equal(failure, undefined);
		}
	} finally {
		await fs.writeFile(ledger, bytes);
		await restoreTime();
	}
	await checkRepository();
	report.checks.push('Changing only page 1 while preserving page 2, size, millisecond mtime and workbench etag blocked a pending retry and its reopened preview. Cancelling left the original answer and receipt intact without another request.');
}

// Keep the first review's repository and screenshots unchanged. Use a
// different saved revision of the same tracked fixture for the next turn.
async function partialReview() {
	stage = 'partial-review';
	const original = await fs.readFile(ledger);
	const inspector = page.locator('.studio-inspector:visible');
	if (await inspector.isVisible()) { await inspector.locator('.studio-inspector-close').click(); }
	try {
		await fs.copyFile(new URL('./fixtures/pdf/notes.pdf', import.meta.url), ledger);
		await attach('ledger.pdf');
		await openPicker();
		await select('1-2', /已读 1 页.*第 2 页部分正文.*第 1 页空页/);
		await send('核对登记表。', 'ledger.pdf', {
			range: { start: 1, end: 2 }, total: 2, pages: [{ page: 1, state: 'empty' }, { page: 2, state: 'truncated' }],
		}, 'REGISTER-START');
		const record = await driver.evaluate(d => d.record());
		assert.equal(record.gitInputs?.attempt, record.question.attempt);
		assert.match(record.gitInputs.versions[0].pdfScope, /^[0-9a-f]{64}$/);
		await page.locator('.studio-review:visible').click();
		await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
		await inspector.locator('.studio-pdf-source').filter({ hasText: /第 1–2 页.*部分正文/ }).waitFor();
		await inspector.locator('button.studio-turn-review').press('Enter');
		await pdfRow().waitFor();
		assert.equal(await pdfRow().getAttribute('data-state'), 'same');
		assert.match(await pdfRow().innerText(), /第 1–2 页 · 部分正文\s*一致/);
		await resize(600, 440);
		await capture('review-partial-dark-600');
		await key('Escape');
		assert.deepEqual(await driver.evaluate(d => d.record()), record);
	} finally {
		await fs.writeFile(ledger, original);
	}
	await checkRepository();
	assert.equal(report.requests.length, 2);
	report.checks.push('The next turn read an empty page and a clipped page. Its verified PDF row preserved the original range and partial text label in a narrow window.');
}

async function exerciseReview() {
	stage = 'tracked-pdf';
	// Give the temporary PDF an exactly reproducible timestamp across
	// filesystem precision differences and two workbench processes.
	let stamp;
	if (!before) {
		const stats = await fs.stat(ledger);
		await fs.utimes(ledger, stats.atime, Math.floor(stats.mtimeMs / 1000));
		stamp = await ledgerStamp();
	}
	await attach('ledger.pdf');
	await openPicker();
	await select('2', /第 2 页.*已读 1 页/);
	const question = '核对所选页的库存记录。';
	await send(question, 'ledger.pdf', {
		range: { start: 2, end: 2 }, total: 2, pages: [{ page: 2, state: 'text' }],
	}, 'COBALT-B84-LEDGER');
	const answer = () => thread().locator('.interactive-response').filter({ hasText: '已核对资料范围。第 1 次记录。' });
	const session = () => page.locator('.studio-session-row').filter({ hasText: question });
	const id = await session().getAttribute('data-session');
	assert.ok(id);
	for (const theme of ['light', 'dark']) {
		stage = 'review-' + theme;
		if (theme === 'dark') {
			await driver.dispose();
			await app.close();
			await launch();
			await session().click({ timeout: 45000 });
			await answer().waitFor();
			assert.equal(await session().getAttribute('data-session'), id);
			await page.locator('.studio-theme-button[data-target-theme=dark]:not([aria-busy=true])').click();
		}
		await page.locator('.monaco-workbench.studio-' + theme).waitFor();
		const readers = await app.evaluateHandle(({ app }) => {
			let count = 0;
			const track = (_event, contents) => contents.once('did-start-navigation', ({ url }) => {
				if (/^https:\/\/[0-9a-f-]+\.invalid\/$/.test(url)) { count++; }
			});
			app.on('web-contents-created', track);
			return () => { app.off('web-contents-created', track); return count; };
		});
		const inspector = page.locator('.studio-inspector:visible');
		if (!await inspector.isVisible()) { await page.locator('.studio-review:visible').click(); }
		await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
		await inspector.locator('.studio-pdf-source').filter({ hasText: /第 2 页.*已读 1 页/ }).waitFor();
		await inspector.locator('button.studio-turn-review').press('Enter');
		await verifyReview(before ? 'unverified' : 'same');
		for (const [width, height] of [[1250, 800], [600, 440]]) {
			await resize(width, height);
			await capture('review-' + theme + '-' + width);
			assert.ok(await pdfRow().evaluate(row => {
				const dialog = row.closest('dialog');
				const box = dialog.getBoundingClientRect(), rect = row.getBoundingClientRect();
				return dialog.scrollWidth <= dialog.clientWidth + 1 && box.top >= 0 && box.bottom <= innerHeight + 1
					&& rect.height > 0 && rect.top >= box.top && rect.bottom <= box.bottom + 1 && row.scrollWidth <= row.clientWidth + 1;
			}), 'The PDF row should fit inside the dialog at ' + width);
		}
		await resize(1250, 800);
		if (!before) {
			const turn = await observePdfTurn();
			try {
				if (theme === 'dark') {
					await changePageSelection(turn);
					await changePdfSource();
				} else if (process.platform === 'darwin') {
					await reviewWithKeyboard();
				}
				assert.ok(await turn.evaluate(d => d.unchanged()), 'PDF review edited the original input record or attachment');
			} finally { await turn.dispose(); }
		}
		await key('Escape');
		await dialog().waitFor({ state: 'hidden' });
		await answer().waitFor();
		assert.equal(await readers.evaluate(stop => stop()), 0, 'Read-only review started a PDF parser');
		await readers.dispose();
		if (!before && theme === 'light') {
			await inspector.locator('.studio-inspector-close').click();
			await inspector.waitFor({ state: 'hidden' });
			const { dialog: edit } = await openPageRetry();
			await captureRetryViews(theme, edit);
			if (process.platform === 'darwin') {
				await resize(1024, 560);
				await edit.locator('.studio-retry-range').focus();
				await checkReviewAtZoom({ app, page, evidence, report }, edit, '.studio-retry-remove', 'retry-contrast.png', async capture => {
					const undo = edit.locator('.studio-retry-undo');
					await undo.waitFor();
					await undo.press('Space');
					await edit.locator('.studio-retry-range').waitFor();
					await edit.locator('.studio-retry-add:focus').waitFor();
					for (const step of ['range', 'remove', 'cancel', 'submit']) {
						await key('Tab');
						await edit.locator('.studio-retry-' + step + ':focus').waitFor();
					}
					await edit.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
					assert.ok(await edit.evaluate(el => {
						const box = el.getBoundingClientRect(), submit = el.querySelector('.studio-retry-submit:focus');
						const rect = submit.getBoundingClientRect();
						return rect.top >= box.top && rect.bottom <= box.bottom + 1 && submit.matches(':focus-visible') && el.scrollWidth <= el.clientWidth + 1;
					}));
					await capture('retry-contrast-submit.png');
				});
				await resize(1250, 800);
				report.checks.push('The same retry draft survived both sidebar breakpoints. At 200% zoom, keyboard remove, undo and navigation reached the submit control without sending.');
			}
			await key('Escape');
			await edit.waitFor({ state: 'hidden' });
			await answer().waitFor();
		}
		await checkRepository();
	}
	assert.equal(report.requests.length, 1);
	report.checks.push('One loopback turn contained only page 2. The PDF row and original answer survived restart. Review launched no PDF parser. HEAD, the index, worktree list and PDF bytes stayed intact.');
	if (!before) {
		await retryWithSameStamp(stamp, answer);
		await partialReview();
	}
}

async function exercise() {
	stage = 'path-only';
	await attach('ledger.pdf');
	await capture('path-only');
	await send('只核对资料路径。', 'ledger.pdf');
	report.checks.push('An explicit PDF attachment defaults to path only. No raw PDF data or page text was sent.');

	stage = 'page-2';
	await attach('ledger.pdf');
	await openPicker('list');
	await picker().locator('.studio-pdf-input').fill('1-21');
	await page.locator('.studio-pdf-picker[data-state="invalid"]:visible').waitFor();
	assert.ok(await picker().locator('.studio-pdf-apply').isDisabled());
	await preview('3', /已读 0 页.*页码超出范围.*仅路径/, 'out-of-range');
	await select('2', /第 2 页.*已读 1 页.*全文 2 页/, 'second-page-light');
	await thread().locator('.studio-draft-sources').click();
	await rows().filter({ hasText: 'ledger.pdf' }).filter({ hasText: /已读 1 页/ }).waitFor();
	await capture('sources');
	await key('Escape');
	await rows().first().waitFor({ state: 'hidden' });
	await key(mod + '+l');
	await thread().locator('.interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await send('核对所选页的库存记录。', 'ledger.pdf', {
		range: { start: 2, end: 2 }, total: 2, pages: [{ page: 2, state: 'text' }],
	}, 'COBALT-B84-LEDGER');
	await page.locator('.studio-review:visible').click();
	const inspector = page.locator('.studio-inspector:visible');
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	await inspector.locator('.studio-pdf-source').filter({ hasText: /第 2 页.*已读 1 页.*全文 2 页/ }).waitFor();
	await capture('receipt');
	await inspector.locator('.studio-inspector-close').click();
	await inspector.waitFor({ state: 'hidden' });
	report.checks.push('Only page 2 reached the loopback model, once and with a page label. Selection, draft sources, persisted receipt and inspector agreed. Page 1 stayed private.');

	stage = 'retry';
	await retryDraft();
	stage = 'removed';
	await attach('ledger.pdf');
	await openPicker();
	await select('2', /已读 1 页/);
	await openPicker();
	await cancelPreview();
	assert.deepEqual(await driver.evaluate(d => d.ranges()), [{ start: 2, end: 2 }]);
	await openPicker();
	await picker().locator('.studio-pdf-clear').click();
	await picker().waitFor({ state: 'hidden' });
	assert.deepEqual(await driver.evaluate(d => d.ranges()), [null]);
	await openPicker();
	await select('2', /已读 1 页/);
	await cards().locator('.codicon-close').click();
	await cards().first().waitFor({ state: 'hidden' });
	assert.deepEqual(await driver.evaluate(d => d.ranges()), []);
	await send('继续前面的讨论。');
	report.checks.push('Escape released an isolated PDF renderer while delivery of its real result was held. Clear kept the file and removed the range. After removal neither the current input nor previous turns contained PDF text.');

	stage = 'mixed';
	await attach('notes.pdf');
	await openPicker();
	await select('1-2', /已读 1 页.*第 2 页部分正文.*第 1 页空页/, 'mixed-pages');
	await cards().locator('button.studio-pdf-range').filter({ hasText: '部分正文' }).waitFor();
	await send('核对登记表。', 'notes.pdf', {
		range: { start: 1, end: 2 }, total: 2, pages: [{ page: 1, state: 'empty' }, { page: 2, state: 'truncated' }],
	}, 'REGISTER-START');
	report.checks.push('The empty page contributed no text. Page 2 was truncated within the 24 KiB limit and the final marker was absent.');

	await page.locator('.studio-theme-button[data-target-theme=dark]:not([aria-busy])').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	const first = { start: 1, end: 1 };
	for (const [file, reason, expected, label] of [
		['scan.pdf', 'scan', { total: 1, pages: [{ page: 1, state: 'scan' }] }, /已读 0 页.*需文字识别.*仅路径/],
		['protected.pdf', 'encrypted', { error: 'encrypted', pages: [] }, /已读 0 页.*受保护.*仅路径/],
		['damaged.pdf', 'invalid', { error: 'invalid', pages: [] }, /已读 0 页.*损坏.*仅路径/],
		['oversized.pdf', 'size', { error: 'size', pages: [] }, /已读 0 页.*超过 16 MiB.*仅路径/],
	]) {
		stage = reason;
		if (reason === 'scan') {
			await win.evaluate(w => w.setContentSize(600, 530));
			await page.waitForFunction(() => Math.abs(innerWidth - 600) <= 1 && Math.abs(innerHeight - 530) <= 1);
			await page.locator('.studio-session-navigation').waitFor({ state: 'hidden' });
		}
		await attach(file);
		await openPicker(reason === 'scan' ? 'mouse' : 'keyboard');
		await select('1', label, reason === 'scan' ? 'scan-dark-600' : reason);
		await cards().locator('button.studio-pdf-range').filter({ hasText: '第 1 页 · 仅路径' }).waitFor();
		if (reason === 'scan') {
			await capture('card-dark-600');
			await win.evaluate(w => w.setContentSize(1250, 820));
			await page.waitForFunction(() => Math.abs(innerWidth - 1250) <= 1);
		}
		await send('这份文件能读取正文吗？', file, { range: first, ...expected });
	}
	report.checks.push('The scan, encrypted, malformed and oversized PDFs reported zero readable pages with distinct reasons, no OCR and path-only payloads. The dark picker kept its controls within a 600 px window.');
}

try {
	await start();
	if (review) { await exerciseReview(); } else { await exercise(); }
	if (failure) { throw failure; }
	assert.equal(report.pageErrors, 0);
	assert.equal(await app.evaluate(({ webContents }) => webContents.getAllWebContents().filter(c => /^https:\/\/[0-9a-f-]+\.invalid\/$/.test(c.getURL())).length), 0);
	report.pass = true;
	console.log(JSON.stringify(report));
} catch (error) {
	report.failure = stage;
	if (page && !page.isClosed()) { await capture('failure').catch(() => {}); }
	throw failure ?? error;
} finally {
	await driver?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true });
}
