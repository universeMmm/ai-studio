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
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-inline-')));
const workspace = path.join(temporary, '补全测试项目');
const profile = path.join(temporary, 'profile');
const evidence = path.resolve('.build/ai-inline-completion');
const model = 'gpt-5.2';
const demo = 'demo.ts';
const target = 'switched.ts';
const sensitive = '.env';
const before = '// INLINE_BEFORE_7816\n';
const after = '\n// INLINE_AFTER_3695\n';
const adjacent = 'OTHER_FILE_ONLY_2835';
const hidden = 'ENV_CONTENT_ONLY_5941';
const echo = 'PROVIDER_ECHO_ONLY_7351';
const draft = 'const demo = ';
const accepted = 'makePreview(4301);';
const rejected = 'lternative(7440);';
const fresh = 'Current(9345);';
const obsolete = 'andoned(8306);';
const switched = 'WrongEditor(1308);';
const files = {
	[demo]: before + after,
	[target]: '// ' + adjacent + '\n\n',
	[sensitive]: 'FIXTURE=' + hidden + '\n\n',
};
const markers = [before.trim(), after.trim(), adjacent, hidden, echo, accepted, rejected, fresh, obsolete, switched];
const report = {
	platform: process.platform, arch: process.arch, model, fixture: 'synthetic loopback completion stream',
	checks: [], requests: [], screenshots: [], pageErrors: 0, unexpectedRequests: 0, sensitiveOutput: false, logsChecked: 0,
};
let page, app, driver, origin, failure;
let phase = 'models';
let pending;
const gates = [];

function inspectOutput(value) {
	if (markers.some(marker => value.includes(marker))) { report.sensitiveOutput = true; }
}

function responseToken(res, content) {
	res.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n');
}

async function complete(body, res) {
	assert.ok(![adjacent, hidden, demo, target, path.basename(workspace), path.basename(temporary), 'file://'].some(marker => body.includes(marker)),
		'An adjacent file, sensitive marker or local path was sent');
	const { messages, model: requested, stream, tools } = JSON.parse(body);
	assert.equal(requested, model);
	assert.equal(stream, true);
	assert.ok(!tools?.length);
	let suggestion;
	if (phase === 'probe') {
		assert.ok(messages.some(message => message.role === 'user' && message.content === 'Reply with OK.'));
		report.requests.push({ phase });
		phase = 'idle';
		suggestion = 'OK';
	} else {
		assert.deepEqual(messages.map(message => message.role), ['system', 'user']);
		assert.ok(messages[0].content.startsWith('Complete code. Language: '), 'Unexpected model request');
		const parts = /^<code_before>\n([\s\S]*)\n<\/code_before>\n<code_after>\n([\s\S]*)\n<\/code_after>$/.exec(messages[1].content.replaceAll('\r\n', '\n'));
		assert.ok(parts && parts[1].startsWith(before) && parts[2] === after, 'Expected only the active editor around the caret');
		const line = parts[1].slice(before.length);
		const turn = pending;
		// Monaco may ask for the next suggestion immediately after accepting
		// one. These calls get an empty stream and never satisfy a later check.
		if (!turn || line !== turn.line) {
			assert.ok((phase === 'idle' || turn) && [draft, draft + accepted, draft + 'abc' + fresh].includes(line),
				'Unexpected completion during ' + phase);
			report.requests.push({ phase: 'follow-up' });
			suggestion = '';
		} else {
			assert.equal(phase, turn.name);
			const entry = { phase, trigger: turn.trigger, prefixUnits: parts[1].length, suffixUnits: parts[2].length };
			report.requests.push(entry);
			turn.started.resolve();
			if (turn.name === 'provider-error') {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ error: { message: echo + ' ' + parts[1] } }));
				return;
			}
			suggestion = turn.suggestion;
			if (turn.gate) {
				// Keep a real response in flight after its first delta. An old
				// version must never win, even when the last delta arrives late.
				res.writeHead(200, { 'Content-Type': 'text/event-stream' });
				responseToken(res, suggestion[0]);
				res.on('close', () => { entry.aborted = !res.writableEnded; });
				await turn.gate.promise;
				if (res.destroyed) { return; }
				suggestion = suggestion.slice(1);
			}
		}
	}
	if (!res.headersSent) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); }
	if (suggestion) { responseToken(res, suggestion); }
	res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
	res.end('data: [DONE]\n\n');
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
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		if (req.url === '/v1/models') {
			assert.equal(req.method, 'GET');
			assert.equal(phase, 'models');
			report.requests.push({ phase });
			phase = 'idle';
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ data: [{ id: model, context_window: 32768 }] }));
			return;
		}
		assert.equal(req.method, 'POST');
		assert.equal(req.url, '/v1/chat/completions');
		let body = '';
		req.setEncoding('utf8');
		for await (const chunk of req) { body += chunk; }
		await complete(body, res);
	} catch (error) {
		report.unexpectedRequests++;
		failure ??= error;
		if (!res.headersSent) { res.writeHead(400); }
		res.end();
	}
});

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	for (const [name, text] of Object.entries(files)) { await fs.writeFile(path.join(workspace, name), text); }
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'files.autoSave': 'off', 'window.autoDetectColorScheme': false,
		'ai.completion.enabled': true, 'ai.completion.delay': 50, 'editor.inlineSuggest.enabled': true,
		'editor.quickSuggestions': false, 'editor.suggestOnTriggerCharacters': false,
	}));
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	app = await launchDesktop(workspace, profile, path.join(temporary, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	for (const stream of [app.process().stdout, app.process().stderr]) {
		let tail = '';
		stream?.on('data', chunk => {
			const value = tail + chunk.toString();
			inspectOutput(value);
			tail = value.slice(-64);
		});
	}
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('console', message => inspectOutput(message.text()));
	page.on('pageerror', () => report.pageErrors++);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\/?(?:\?|$)/.test(route.request().url())) { report.unexpectedRequests++; }
		return route.abort();
	});
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await page.locator('.studio-setup:visible').click();
	await page.getByLabel('配置名称', { exact: true }).fill('补全验证');
	await page.getByLabel('模型 ID', { exact: true }).fill(model);
	await page.getByLabel('服务地址', { exact: true }).fill(origin + '/v1');
	await page.locator('.model-configuration-keyless input').check();
	await page.locator('.model-configuration-fetch-models').click();
	await page.locator('.model-configuration-model-id-trigger:visible').waitFor();
	assert.equal(phase, 'idle');
	phase = 'probe';
	await page.locator('.model-configuration-check').nth(1).click();
	await page.locator('.model-configuration-check[data-state=verified]').nth(1).waitFor();
	assert.equal(phase, 'idle');
	await page.locator('.model-configuration-save-btn').click();
	await page.locator('.model-configuration-list-item.selected').waitFor();
	await page.getByRole('button', { name: '保存配置' }).waitFor();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await page.locator('.studio-welcome:visible').waitFor();
	await page.locator('.studio-setup').waitFor({ state: 'hidden' });
}

// Exercise the installed language feature through the actual editor, its DOM
// and keyboard bindings. Do not register a test provider or call one directly.
async function connect() {
	return page.evaluateHandle(async folder => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [
			{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }, { IWorkspaceTrustManagementService },
			{ IConfigurationService }, { ICommandService }, { IEditorService }, { ITextFileService },
			{ ICodeEditorService }, { EditorOptions }, { URI },
		] = await Promise.all([
			'workbench/common/contributions', 'platform/workspace/common/workspace', 'platform/workspace/common/workspaceTrust',
			'platform/configuration/common/configuration', 'platform/commands/common/commands',
			'workbench/services/editor/common/editorService', 'workbench/services/textfile/common/textfiles',
			'editor/browser/services/codeEditorService', 'editor/common/config/editorOptions', 'base/common/uri',
		].map(module => import(base + module + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const root = accessor.get(IWorkspaceContextService).getWorkspace().folders.find(f => f.uri.fsPath === folder)?.uri;
			if (root?.scheme !== 'file' || !accessor.get(IWorkspaceTrustManagementService).isWorkspaceTrusted()) {
				throw new Error('Expected a trusted local workspace');
			}
			const editors = accessor.get(IEditorService);
			const code = accessor.get(ICodeEditorService);
			const text = accessor.get(ITextFileService);
			const commands = accessor.get(ICommandService);
			const config = accessor.get(IConfigurationService);
			const resource = file => URI.joinPath(root, file);
			let editor;
			return {
				async open(file) {
					const uri = resource(file);
					await editors.openEditor({ resource: uri, options: { pinned: true } });
					editor = code.getActiveCodeEditor();
					if (editor?.getModel()?.uri.toString() !== uri.toString() || editor.getOption(EditorOptions.readOnly.id)) {
						throw new Error('Expected an active writable editor');
					}
					editor.focus();
					editor.setPosition({ lineNumber: 2, column: editor.getModel().getLineMaxColumn(2) });
					editor.revealPosition(editor.getPosition());
				},
				ready: () => editor.hasTextFocus() && editor === code.getFocusedCodeEditor()
					&& editor.getSelections().length === 1 && editor.getSelection().isEmpty(),
				settings: () => [config.getValue('ai.completion.enabled'), config.getValue('ai.completion.delay'), editor.getOption(EditorOptions.inlineSuggest.id).enabled],
				enable: enabled => config.updateValue('ai.completion.enabled', enabled),
				trigger: () => commands.executeCommand('editor.action.inlineSuggest.trigger'),
				multiple() {
					editor.setSelections([2, 3].map(line => {
						const column = editor.getModel().getLineMaxColumn(line);
						return { selectionStartLineNumber: line, selectionStartColumn: column, positionLineNumber: line, positionColumn: column };
					}));
					return editor.getSelections().length;
				},
				ghost: () => [...editor.getDomNode().querySelectorAll('.view-lines .ghost-text-decoration')]
					.filter(node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible')
					.map(node => node.textContent).join('').replaceAll('\u00a0', ' '),
				contents: file => text.files.get(resource(file)).textEditorModel.getValue().replaceAll('\r\n', '\n'),
				dirty: file => text.isDirty(resource(file)),
				async dispose(files) {
					for (const file of files) {
						if (text.isDirty(resource(file))) { await text.revert(resource(file)); }
					}
				},
			};
		});
	}, workbenchFsPath(workspace));
}

async function open(file) {
	await driver.evaluate((d, file) => d.open(file), file);
	await page.waitForFunction(d => d.ready(), driver);
}

async function expectEditor(line, ghost = '') {
	await page.waitForFunction(([d, file, value, ghost]) => d.ready() && d.contents(file) === value && d.dirty(file) && d.ghost() === ghost,
		[driver, demo, before + line + after, ghost]);
	assert.equal(await fs.readFile(path.join(workspace, demo), 'utf8'), files[demo]);
	assert.ifError(failure);
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

function idle() {
	phase = 'idle';
	pending = undefined;
}

async function request(name, input, line, suggestion, hold = false) {
	phase = name;
	const turn = { name, line, suggestion, trigger: 'typing', gate: hold ? Promise.withResolvers() : undefined, started: Promise.withResolvers() };
	pending = turn;
	if (turn.gate) { gates.push(turn.gate); }
	await page.keyboard.insertText(input);
	// Some platforms commit inserted text as a composition. Use the same
	// explicit command exposed to users if the automatic trigger did not run.
	if (!await Promise.race([turn.started.promise.then(() => true), delay(1200, false, { ref: false })])) {
		assert.ifError(failure);
		turn.trigger = 'editor.action.inlineSuggest.trigger';
		void driver.evaluate(d => d.trigger()).catch(error => { failure ??= error; });
	}
	await Promise.race([turn.started.promise, delay(12000, null, { ref: false }).then(() => { throw new Error('Missing completion for ' + name); })]);
	if (!hold && suggestion) { await expectEditor(line, suggestion); }
	return turn.gate;
}

async function silence(name, type) {
	const count = report.requests.length;
	phase = name;
	pending = undefined;
	if (type) { await page.keyboard.insertText(type); }
	await driver.evaluate(d => d.trigger());
	await delay(500);
	assert.ifError(failure);
	assert.equal(report.requests.length, count, 'A blocked editor sent a request during ' + name);
	assert.equal(await driver.evaluate(d => d.ghost()), '');
	idle();
}

async function checkLogs() {
	const logs = path.join(profile, 'logs');
	for (const file of await fs.readdir(logs, { recursive: true })) {
		if (!file.endsWith('.log')) { continue; }
		inspectOutput(await fs.readFile(path.join(logs, file), 'utf8'));
		report.logsChecked++;
	}
	assert.ok(report.logsChecked > 0);
	assert.equal(report.sensitiveOutput, false, 'A synthetic source or reply appeared in console output or logs');
}

try {
	await start();
	driver = await connect();
	await open(demo);
	assert.deepEqual(await driver.evaluate(d => d.settings()), [true, 50, true]);
	await request('accept', draft, draft, accepted);
	await capture('suggestion');
	idle();
	await page.keyboard.press('Tab');
	await expectEditor(draft + accepted);
	await capture('accepted');
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
	await expectEditor(draft);
	report.checks.push('Visible ghost, physical Tab applies to the unsaved editor, native Undo restores exactly the typed line');

	await request('dismiss', 'a', draft + 'a', rejected);
	idle();
	await page.keyboard.press('Escape');
	await expectEditor(draft + 'a');
	report.checks.push('Escape dismisses the suggestion and preserves the user edit');

	const old = await request('old-version', 'b', draft + 'ab', obsolete, true);
	await request('new-version', 'c', draft + 'abc', fresh);
	old.resolve();
	await delay(350);
	await expectEditor(draft + 'abc', fresh);
	await capture('current-version');
	idle();
	await page.keyboard.press('Tab');
	await expectEditor(draft + 'abc' + fresh);
	report.checks.push('A response delayed across another keystroke cannot override or commit instead of the newer suggestion');

	const committed = draft + 'abc' + fresh;
	const held = await request('old-editor', ' ', committed + ' ', switched, true);
	idle();
	await open(target);
	held.resolve();
	await delay(500);
	assert.equal(await driver.evaluate(d => d.ghost()), '');
	assert.ok(await driver.evaluate((d, file) => !d.dirty(file), target));
	assert.ok(await driver.evaluate((d, file) => d.contents(file), target) === files[target], 'Switched editor was edited');
	await open(demo);
	await expectEditor(committed + ' ');
	report.checks.push('Switching editors while streaming leaves both the previous draft and the newly focused editor intact');

	await driver.evaluate(d => d.enable(false));
	assert.deepEqual(await driver.evaluate(d => d.settings()), [false, 50, true]);
	await silence('disabled', 'x');
	await expectEditor(committed + ' x');
	await driver.evaluate(d => d.enable(true));
	assert.deepEqual(await driver.evaluate(d => d.settings()), [true, 50, true]);
	await request('provider-error', 'y', committed + ' xy');
	await delay(400);
	await expectEditor(committed + ' xy');
	idle();
	report.checks.push('Disabling blocks typing and explicit requests, re-enabling reaches the fixture, a provider error does not edit the document');

	assert.equal(await driver.evaluate(d => d.multiple()), 2);
	await silence('multiple-cursors');
	await open(sensitive);
	await silence('sensitive-file', 'z');
	assert.ok(await driver.evaluate((d, file) => d.contents(file), sensitive) === files[sensitive].replace('\n\n', '\nz\n'), 'Unexpected sensitive document edit');
	report.checks.push('Multiple cursors and .env do not send requests or show suggestions');
	for (const [file, expected] of Object.entries(files)) {
		assert.ok(await fs.readFile(path.join(workspace, file), 'utf8') === expected, 'An editor changed disk contents');
	}
	await driver.evaluate((d, names) => d.dispose(names), Object.keys(files));
	await driver.dispose();
	driver = undefined;
	await app.close();
	app = undefined;
	await checkLogs();
	assert.ifError(failure);
	assert.equal(report.unexpectedRequests, 0);
	assert.equal(report.pageErrors, 0);
	report.checks.push('Only the active prefix and suffix reached loopback, no synthetic code or provider echo in console or profile logs');
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(phase, report);
	if (app) { await capture('error').catch(() => {}); }
	throw failure ?? error;
} finally {
	for (const gate of gates) { gate.resolve(); }
	await driver?.evaluate((d, names) => d.dispose(names), Object.keys(files)).catch(() => {});
	await driver?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(temporary, { recursive: true, force: true });
}
