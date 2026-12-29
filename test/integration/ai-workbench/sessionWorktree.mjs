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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-session-tree-')));
const source = path.join(tmp, '甲 示例项目');
const profile = path.join(tmp, 'profile');
const evidence = path.resolve('.build/ai-session-worktree');
const parser = 'src/parser.ts';
const file = root => path.join(root, parser);
const code = n => 'export const pageSize = ' + n + ';\n';
const command = 'node --test';
const pairCommand = 'node --test pair.mjs';
const modelId = 'gpt-5.2';
const turns = {
	source: { prompt: '把分页上限改为 30 并建议对照值', reply: '已改为 30。请在独立工作树验证 40，编号 TREE-728。', size: 30 },
	target: { prompt: '按引用的建议修改解析器', reply: '已修改独立工作树中的分页上限。', size: 40 },
	fork: { prompt: '在当前目录运行 node --test', reply: '已运行当前目录中的分页测试。', command, test: 'isolated-page-size' },
	originalFork: { prompt: '在原项目的分支中把上限调为 31', reply: '原目录已设为 31。', previous: 30, size: 31 },
	isolatedFork: { prompt: '在独立目录的分支中把上限调为 41', reply: '独立目录已设为 41。', previous: 30, size: 41 },
	checkHome: { prompt: '核对原项目的并行修改', reply: '已核对原项目。', command: pairCommand, test: 'original-31' },
	checkPeer: { prompt: '核对独立目录的并行修改', reply: '已核对独立目录。', command: pairCommand, test: 'isolated-41' },
};
const report = {
	platform: process.platform, arch: process.arch, passed: false,
	fixture: 'Temporary local Git repository, two desktop windows, synthetic loopback completions and real tools',
	checks: [], requests: [], screenshots: [], pageErrors: 0,
};
let app, home, peer, target, head, index, sourceTime, origin, failure;
const pending = new Map();
const firstRequest = Promise.withResolvers();
const bothRequests = Promise.withResolvers();

// Only the test's own temporary repository is used for Git operations.
function git(cwd, ...args) {
	return execFileSync('/usr/bin/git', ['--no-optional-locks', ...args], {
		cwd, encoding: 'utf8', timeout: 10000,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
	});
}

const list = () => git(source, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
const sourceIndex = () => fs.readFile(path.join(source, '.git/index'));

async function repository() {
	await fs.mkdir(path.join(source, 'src'), { recursive: true });
	git(source, 'init', '--quiet', '--template=', '--initial-branch=main');
	await fs.writeFile(file(source), code(10));
	await fs.writeFile(path.join(source, '.gitignore'), '.ai-studio/\ncache/\n');
	// This test cannot pass against the source, a bare HEAD, or just the index.
	await fs.writeFile(path.join(source, 'parser.test.mjs'), `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
test('isolated-page-size', () => {
	assert.equal(readFileSync('src/parser.ts', 'utf8'), ${JSON.stringify(code(40))});
	assert.equal(readFileSync('src/new.ts', 'utf8'), 'export const staged = true;\\n');
});
`);
	await fs.writeFile(path.join(source, 'pair.mjs'), `import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
const original = existsSync('src/local.ts');
test(original ? 'original-31' : 'isolated-41', () => {
	assert.equal(readFileSync('src/parser.ts', 'utf8'), original ? ${JSON.stringify(code(31))} : ${JSON.stringify(code(41))});
});
`);
	git(source, 'add', '.gitignore', 'parser.test.mjs', 'pair.mjs', parser);
	git(source, 'commit', '-qm', 'initial');
	head = git(source, 'rev-parse', 'HEAD').trim();
	report.head = head;
	report.source = path.basename(source);
	await fs.writeFile(file(source), code(20));
	await fs.writeFile(path.join(source, 'src/new.ts'), 'export const staged = true;\n');
	git(source, 'add', parser, 'src/new.ts');
	index = await sourceIndex();
	await fs.writeFile(path.join(source, 'src/local.ts'), 'ordinary untracked\n');
	await fs.mkdir(path.join(source, 'cache'));
	await fs.writeFile(path.join(source, 'cache/build.txt'), 'ignored build\n');
	assert.deepEqual(list(), [source]);
}

async function verifySource(size = 30) {
	assert.equal(git(source, 'rev-parse', 'HEAD').trim(), head);
	assert.equal(git(source, 'show', ':' + parser), code(20));
	assert.equal(git(source, 'show', ':src/new.ts'), 'export const staged = true;\n');
	assert.deepEqual(await sourceIndex(), index);
	assert.equal(await fs.readFile(file(source), 'utf8'), code(size));
	assert.equal((await fs.stat(file(source), { bigint: true })).mtimeNs, sourceTime);
	assert.equal(await fs.readFile(path.join(source, 'src/local.ts'), 'utf8'), 'ordinary untracked\n');
	assert.equal(await fs.readFile(path.join(source, 'cache/build.txt'), 'utf8'), 'ignored build\n');
}

async function verifyPair(size, originalSize = 30) {
	await verifySource(originalSize);
	assert.deepEqual(list(), [source, target]);
	assert.equal(git(target, 'rev-parse', 'HEAD').trim(), head);
	assert.equal(git(target, 'rev-parse', '--show-toplevel').trim(), target);
	assert.equal(git(target, 'show', ':' + parser), code(20));
	assert.equal(git(target, 'show', ':src/new.ts'), 'export const staged = true;\n');
	assert.equal(await fs.readFile(file(target), 'utf8'), code(size));
	assert.equal(await fs.readFile(path.join(target, 'src/new.ts'), 'utf8'), 'export const staged = true;\n');
	for (const name of ['src/local.ts', 'cache/build.txt']) {
		await assert.rejects(fs.lstat(path.join(target, name)), { code: 'ENOENT' });
	}
}

async function complete({ messages, stream, model, tools }) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	const tail = messages.slice(messages.findLastIndex(message => message.role === 'user'));
	const input = JSON.stringify(tail[0].content);
	const stages = [...pending.keys()].filter(key => input.includes(turns[key].prompt));
	assert.equal(stages.length, 1, 'Unexpected or ambiguous model request');
	const [stage] = stages;
	const step = pending.get(stage);
	const turn = turns[stage];
	assert.equal(input.includes('TREE-728'), stage === 'target', 'Only the attached source should carry the suggestion');
	const results = tail.filter(message => message.role === 'tool');
	assert.equal(results.length, step);
	report.requests.push(stage);
	if (step === 0) {
		const name = turn.size ? 'edit_file' : 'run_command';
		const args = turn.size ? { path: parser, old_string: code(turn.previous ?? turn.size - 10).trim(), new_string: code(turn.size).trim() } : { command: turn.command };
		assert.ok(tools.some(tool => tool.function.name === name));
		pending.set(stage, 1);
		// Neither edit may begin until both windows are awaiting a tool call.
		if (stage === 'originalFork') {
			firstRequest.resolve();
			await bothRequests.promise;
		} else if (stage === 'isolatedFork') {
			assert.equal(pending.get('originalFork'), 1);
			bothRequests.resolve();
		}
		return { tool_calls: [{ index: 0, id: 'call_' + stage, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
	}
	assert.equal(results[0].tool_call_id, 'call_' + stage);
	if (turn.size) { assert.equal(results[0].content, 'File edited: ' + parser); }
	else {
		const output = results[0].content;
		assert.match(output, new RegExp('^(?:ok 1 -|✔) ' + turn.test + '(?: |$)', 'm'));
		assert.match(output, /^(?:#|ℹ) pass 1$/m);
		assert.match(output, /^(?:#|ℹ) fail 0$/m);
	}
	pending.delete(stage);
	return { content: turn.reply };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	try {
		assert.equal(req.url, '/v1/chat/completions');
		if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
		assert.equal(req.method, 'POST');
		assert.ok(!req.headers.authorization && !req.headers['x-api-key']);
		const chunks = [];
		for await (const chunk of req) { chunks.push(chunk); }
		const delta = await complete(JSON.parse(Buffer.concat(chunks).toString('utf8')));
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		failure ??= error;
		res.writeHead(400).end();
	}
});

async function configure() {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;
	const endpoint = origin + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 32768 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': model.apiType, 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'ai.commandSandbox': 'required', 'ai.commandApproval': 'all', 'ai.index.enabled': false,
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false, 'window.restoreWindows': 'none',
		'typescript.validate.enable': false, 'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on',
	}));
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
}

const thread = page => page.locator('.studio-thread:visible');
const row = (page, stage) => page.locator('.studio-session-item:not(.studio-session-branch) .studio-session-row').filter({ hasText: turns[stage].prompt });
const answer = (page, stage) => thread(page).locator('.interactive-response').getByText(turns[stage].reply, { exact: false }).last();
const quick = (page, text) => page.locator('.quick-input-widget .monaco-list-row:visible').filter({ hasText: text });
const attached = () => thread(peer).locator('.interactive-input-part:visible .chat-attached-context-attachment');

async function capture(page, name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function prepare(page, root) {
	page.on('pageerror', () => report.pageErrors++);
	page.setDefaultTimeout(15000);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	const win = await app.browserWindow(page);
	try {
		await win.evaluate(w => { w.setContentSize(1260, 860); w.show(); w.focus(); });
	} finally { await win.dispose(); }
	await page.bringToFront();
	const actual = await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }] = await Promise.all(
			['workbench/common/contributions', 'platform/workspace/common/workspace'].map(name => import(base + name + '.js')));
		const { folders, id } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IWorkspaceContextService).getWorkspace());
		return { roots: folders.map(folder => folder.uri.fsPath), id };
	});
	assert.deepEqual(actual.roots, [workbenchFsPath(root)]);
	return actual.id;
}

async function launch() {
	app = await launchDesktop(source, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	home = await app.firstWindow();
	return prepare(home, source);
}

async function openTree(restart) {
	const trigger = home.locator('.studio-worktree-button:visible');
	const dialog = home.locator('dialog.studio-worktree-dialog:visible');
	await trigger.press('Enter');
	await dialog.waitFor();
	if (!restart) {
		await dialog.locator('.studio-worktree-create:enabled').waitFor();
		assert.equal(await dialog.locator('.studio-worktree-commit').getAttribute('title'), head);
		assert.equal(await dialog.locator('.studio-worktree-origin').innerText(), source);
		assert.match(await dialog.locator('.studio-worktree-counts').innerText(), /改动 2 项.*已暂存 2 项/);
		await home.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		await home.locator('.studio-worktree-button:focus').waitFor();
		await verifySource();
		assert.deepEqual(list(), [source]);
		await trigger.click();
	}
	const action = dialog.locator(restart ? '.studio-worktree-reopen' : '.studio-worktree-create:enabled');
	await action.waitFor();
	await dialog.locator('footer button.studio-worktree-create:enabled').waitFor();
	const expected = restart ? await action.getAttribute('title') : await dialog.locator('.studio-worktree-path').innerText();
	await capture(home, restart ? 'reopen' : 'create');
	[peer] = await Promise.all([app.waitForEvent('window', { timeout: 45000 }), action.click()]);
	assert.notEqual(home, peer);
	if (!restart) {
		const paths = list();
		assert.equal(paths.length, 2);
		target = paths[1];
		assert.equal(path.dirname(target), tmp);
		assert.ok(target.startsWith(source + '-studio-'));
		assert.match(target.slice(source.length), /^-studio-[a-f0-9]{8}$/);
		report.target = path.basename(target);
	}
	assert.equal(target, expected);
	const id = await prepare(peer, target);
	await peer.locator('.studio-worktree-button.studio-worktree-current:visible').waitFor();
	await verifyPair(30);
	return id;
}

async function verifyLocation() {
	await peer.locator('.studio-worktree-button').click();
	const dialog = peer.locator('dialog.studio-worktree-dialog:visible');
	await dialog.locator('.studio-worktree-path').waitFor();
	assert.equal(await dialog.locator('.studio-worktree-commit').getAttribute('title'), head);
	assert.equal(await dialog.locator('.studio-worktree-origin').innerText(), source);
	assert.equal(await dialog.locator('.studio-worktree-path').innerText(), target);
	assert.equal(await dialog.locator('.studio-worktree-create:visible').count(), 0);
	await capture(peer, 'location');
	await peer.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
}

async function send(page, stage) {
	await page.bringToFront();
	const input = thread(page).locator('.interactive-input-part .monaco-editor[role="code"]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(turns[stage].prompt);
	await input.locator('.view-lines').getByText(turns[stage].prompt).waitFor();
	assert.equal(pending.has(stage), false);
	pending.set(stage, 0);
	await page.keyboard.press('Enter');
	if (turns[stage].command) {
		const card = thread(page).locator('.chat-confirmation-widget2:visible');
		const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
		await allow.waitFor({ timeout: 30000 });
		const detail = (await card.innerText()).replaceAll('\u00a0', ' ');
		assert.ok(detail.includes(turns[stage].command) && detail.includes('沙箱') && detail.includes(workbenchFsPath(page === home ? source : target)));
		await capture(page, stage === 'fork' ? 'approval' : stage + '-approval');
		await allow.click();
	}
	await answer(page, stage).waitFor({ timeout: 45000 });
	await thread(page).locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first().waitFor({ state: 'hidden' });
	assert.equal(pending.has(stage), false);
}

async function useOriginal() {
	await peer.locator('.studio-composer-leading > .codicon-add:visible').click();
	const reference = peer.getByRole('menuitem', { name: '引入旧会话', exact: true });
	await reference.waitFor();
	// A newly opened action widget waits for pointer motion before it
	// will accept a click, so move from the trigger to the actual row.
	const box = await reference.boundingBox();
	assert.ok(box);
	await peer.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 6 });
	await reference.click();
	await quick(peer, '切换来源工作区').click();
	await quick(peer, path.basename(source)).click();
	await quick(peer, turns.source.prompt).click();
	await quick(peer, '引用整个会话').click();
	await attached().waitFor();
	assert.match(await attached().getAttribute('aria-label'), /甲.*本轮资料/);
	await capture(peer, 'reference');
}

async function fork(page, stage, root) {
	const parent = page.locator('.studio-session-item:not(.studio-session-branch)').filter({ hasText: turns[stage].prompt });
	await parent.hover();
	await parent.locator('.studio-session-more').click();
	await quick(page, '分出新会话').click();
	await quick(page, '第 1 轮后').click();
	const branch = page.locator('.studio-session-branch .studio-session-row[aria-current=true]');
	await branch.waitFor();
	assert.ok((await branch.getAttribute('title')).includes(root));
	await answer(page, stage).waitFor();
}

async function testCommand(page, stage, root) {
	await send(page, stage);
	const result = await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIAgentService }] = await Promise.all(
			['workbench/common/contributions', 'platform/ai/browser/aiAgentService'].map(name => import(base + name + '.js')));
		const agent = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IAIAgentService));
		return agent.lastChecks.rows(agent.lastResult, []).map(row => row.check);
	});
	assert.equal(result.length, 1);
	const [check] = result;
	assert.equal(check.kind, 'command');
	assert.equal(check.command, turns[stage].command);
	assert.equal(check.cwd, workbenchFsPath(root));
	assert.equal(check.sandbox, 'required');
	assert.equal(check.exitCode, 0);
	// Studio classifies the exact "node --test" command as a test. Named
	// files are general commands. Verify the runner output for both in complete().
	assert.equal(check.test, check.command === command);
	return { command: check.command, cwd: path.basename(root), sandbox: check.sandbox, exitCode: check.exitCode,
		classifiedAsTest: check.test, passedCase: turns[stage].test };
}

async function testFork() {
	await fork(peer, 'target', target);
	assert.equal(await attached().count(), 0);
	await verifyPair(40);
	report.test = await testCommand(peer, 'fork', target);
	await verifyPair(40);
	await capture(peer, 'branch-test');
	await row(peer, 'target').click();
	await answer(peer, 'target').waitFor();
	assert.equal(await answer(peer, 'fork').count(), 0);
	report.checks.push('Default fork inherited the isolated directory and visible answer. A sandboxed Node test checked both files there, without another worktree');
}

async function openDiff(page, root, size, name) {
	await page.bringToFront();
	const summary = thread(page).locator('.studio-file-changes').last();
	assert.equal(await summary.locator('.studio-files-file').getAttribute('title'), workbenchFsPath(file(root)));
	await summary.locator('.studio-files-diff').click();
	await page.locator('.monaco-diff-editor:visible').first().waitFor();
	await page.waitForFunction(async ([oldText, newText]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { ICodeEditorService }] = await Promise.all(
			['workbench/common/contributions', 'editor/browser/services/codeEditorService'].map(name => import(base + name + '.js')));
		const editors = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(ICodeEditorService));
		return editors.listDiffEditors().some(diff => diff.getOriginalEditor().getModel()?.uri.scheme === 'ai-studio-change'
			&& diff.getOriginalEditor().getValue() === oldText && diff.getModifiedEditor().getValue() === newText);
	}, [code(30), code(size)]);
	await capture(page, name);
}

async function reviewAndUndo() {
	const summary = thread(peer).locator('.studio-file-changes');
	const before = report.requests.length;
	await openDiff(peer, target, 40, 'diff');
	await row(peer, 'target').click();
	await summary.locator('.studio-files-review').click();
	const pane = peer.locator('.studio-inspector:visible');
	await pane.locator('button.studio-inspector-undo-task:enabled').click();
	const dialog = peer.locator('.monaco-dialog-box:visible');
	await dialog.getByText('覆盖并撤销', { exact: true }).waitFor();
	assert.ok((await dialog.innerText()).includes(path.basename(target) + '/' + parser));
	await capture(peer, 'undo');
	await dialog.getByText('覆盖并撤销', { exact: true }).click();
	await dialog.getByText('本次任务已撤销', { exact: true }).waitFor();
	await dialog.getByText('好', { exact: true }).click();
	await pane.locator('.studio-inspector-reviewed').filter({ hasText: '已撤销' }).waitFor();
	await verifyPair(30);
	assert.equal(before, report.requests.length);
	report.checks.push('The review opened the 30-to-40 snapshots, then whole-task undo restored only the isolated copy without another request');
}

async function parallelForks() {
	await home.bringToFront();
	await row(home, 'source').click();
	await fork(home, 'source', source);
	await verifyPair(30);
	const before = report.requests.length;
	await Promise.all([
		send(home, 'originalFork'),
		firstRequest.promise.then(() => send(peer, 'isolatedFork')),
	]);
	assert.deepEqual(report.requests.slice(before, before + 2), ['originalFork', 'isolatedFork']);
	assert.deepEqual(report.requests.slice(before + 2).sort(), ['isolatedFork', 'originalFork']);
	sourceTime = (await fs.stat(file(source), { bigint: true })).mtimeNs;
	await verifyPair(41, 31);
	report.parallel = [];
	for (const [page, root, stage, size] of [[home, source, 'checkHome', 31], [peer, target, 'checkPeer', 41]]) {
		await openDiff(page, root, size, stage + '-diff');
		await page.locator('.studio-session-branch .studio-session-row').click();
		const check = await testCommand(page, stage, root);
		report.parallel.push({ ...check, path: parser, from: 30, to: size });
		await verifyPair(41, 31);
	}
	assert.equal(pending.size, 0);
	assert.equal(report.pageErrors, 0);
	report.checks.push('After restart both forks edited src/parser.ts with overlapping requests. The two summaries compared 30 to 31 and 30 to 41, and sandboxed tests passed in their respective directories');
}

async function exercise() {
	await repository();
	await configure();
	const originalId = await launch();
	await home.locator('.studio-new-button').click();
	await send(home, 'source');
	sourceTime = (await fs.stat(file(source), { bigint: true })).mtimeNs;
	await verifySource();
	assert.deepEqual(list(), [source]);
	const original = await row(home, 'source').getAttribute('data-session');
	assert.ok(original);
	await capture(home, 'original');
	report.checks.push('A normal new chat changed only the source working copy, keeping its staged parser and new file without a new worktree');
	const isolatedId = await openTree(false);
	assert.notEqual(originalId, isolatedId);
	await verifyLocation();
	report.checks.push('Esc left the source alone. Explicit creation opened a separate folder at the previewed path and HEAD, copying saved and staged versions separately and excluding untracked and ignored files');
	await peer.locator('.studio-new-button').click();
	await useOriginal();
	await send(peer, 'target');
	const isolated = await row(peer, 'target').getAttribute('data-session');
	assert.ok(isolated && isolated !== original);
	await verifyPair(40);
	await capture(peer, 'isolated-edit');
	report.checks.push('Explicit original conversation arrived at the loopback model. edit_file changed the target parser while the source bytes, mtime and index stayed intact');
	await peer.locator('.studio-review:visible').click();
	const inspector = peer.locator('.studio-inspector:visible');
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const baseline = await inspector.locator('.studio-turn-baseline').textContent();
	assert.match(baseline, new RegExp(head.slice(0, 8) + '.*已暂存 2 项.*相对提交改动 2 项'));
	assert.doesNotMatch(baseline, /未跟踪 1 项/);
	await capture(peer, 'baseline');
	await inspector.locator('.studio-inspector-close').click();
	report.checks.push('The linked checkout has its own starting commit and index in this turn, excluding the source-only untracked file');
	await testFork();
	await reviewAndUndo();
	await app.close();
	assert.equal(await launch(), originalId);
	assert.equal(await row(home, 'source').getAttribute('data-session'), original);
	assert.equal(await openTree(true), isolatedId);
	assert.equal(await row(peer, 'target').getAttribute('data-session'), isolated);
	await row(peer, 'target').click();
	await answer(peer, 'target').waitFor();
	assert.equal(await answer(peer, 'fork').count(), 0);
	await peer.locator('.studio-session-branch .studio-session-row').click();
	await answer(peer, 'fork').waitFor();
	await verifyPair(30);
	await capture(peer, 'restored');
	assert.deepEqual(report.requests, ['source', 'source', 'target', 'target', 'fork', 'fork']);
	assert.equal(report.pageErrors, 0);
	if (failure) { throw failure; }
	report.checks.push('After restart the source reopened the same worktree, session and fork with no extra model calls or worktrees');
	await parallelForks();
}

try {
	await fs.mkdir(evidence, { recursive: true });
	await exercise();
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	await home?.screenshot({ path: path.join(evidence, 'error-source.png'), scale: 'css' }).catch(() => {});
	await peer?.screenshot({ path: path.join(evidence, 'error-target.png'), scale: 'css' }).catch(() => {});
	throw failure ?? error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
