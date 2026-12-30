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

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-delegated-')));
const source = path.join(tmp, '甲 示例项目');
const profile = path.join(tmp, 'profile');
const evidence = path.resolve('.build/ai-delegated-worktree');
const parser = 'src/parser.ts';
const generated = 'src/generated.ts';
const generatedCode = 'export const generated = true;\n';
const file = root => path.join(root, parser);
const code = n => 'export const pageSize = ' + n + ';\n';
const modelId = 'gpt-5.2';
const childReply = '子任务处理完毕。';
const reply = '已核对子任务结果。';
const report = {
	platform: process.platform, arch: process.arch, passed: false, pageErrors: 0,
	source: path.basename(source),
	fixture: 'Desktop Agent tool with synthetic loopback completions and a temporary Git repository. The concurrent commit is made by the fixture.',
	checks: [], requests: [], screenshots: [],
};
let app, page, origin, turn, failure, head, index, sourceTime;

// Only the test's own temporary repository is used for Git operations.
function git(cwd, ...args) {
	assert.ok(cwd === source || (path.dirname(cwd) === tmp && cwd === turn?.target));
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
	git(source, 'add', parser);
	git(source, 'commit', '-qm', 'initial');
	head = git(source, 'rev-parse', 'HEAD').trim();
	report.head = head;
	// Distinguish a fresh checkout of HEAD from the index and the working copy.
	await fs.writeFile(file(source), code(20));
	git(source, 'add', parser);
	index = await sourceIndex();
	await fs.writeFile(file(source), code(30));
	sourceTime = (await fs.stat(file(source), { bigint: true })).mtimeNs;
	assert.deepEqual(list(), [source]);
}

async function verifySource() {
	assert.equal(git(source, 'rev-parse', 'HEAD').trim(), head);
	assert.equal(git(source, 'show', ':' + parser), code(20));
	assert.deepEqual(await sourceIndex(), index);
	assert.equal(await fs.readFile(file(source), 'utf8'), code(30));
	assert.equal((await fs.stat(file(source), { bigint: true })).mtimeNs, sourceTime);
	await assert.rejects(fs.lstat(path.join(source, generated)), { code: 'ENOENT' });
}

async function verifyTree(size, expectedHead = head) {
	const { target, before } = turn;
	assert.deepEqual(list().sort(), [...before, target].sort());
	assert.equal(await fs.realpath(target), target);
	assert.equal(git(target, 'rev-parse', '--show-toplevel').trim(), target);
	assert.equal(git(target, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD');
	assert.equal(git(target, 'rev-parse', 'HEAD').trim(), expectedHead);
	assert.equal(await fs.readFile(file(target), 'utf8'), code(size));
	await verifySource();
}

async function complete({ messages, stream, model, tools }) {
	assert.equal(model, modelId);
	assert.equal(stream, true);
	const { mode, prompt, child, target, retained } = turn;
	const tail = messages.slice(messages.findLastIndex(message => message.role === 'user'));
	const input = JSON.stringify(tail[0].content);
	const delegated = input.includes(child);
	const results = tail.filter(message => message.role === 'tool');
	const id = (delegated ? 'child_' : 'parent_') + mode;
	const call = (name, args) => {
		assert.ok(tools.some(tool => tool.function.name === name), name);
		return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
	};
	report.requests.push([mode, delegated ? 'child' : 'parent', results.length]);
	assert.ok(results.length <= 1);
	if (results.length) { assert.equal(results[0].tool_call_id, id); }
	if (!delegated) {
		assert.ok(input.includes(prompt));
		if (!results.length) {
			assert.equal(target, undefined);
			return call('Agent', { description: '核对解析器', prompt: child, subagent_type: mode === 'read' ? 'Explore' : 'general-purpose', isolation: 'worktree' });
		}
		assert.notEqual(mode, 'cancel');
		const output = results[0].content;
		if (mode === 'deny') { assert.match(output, /Worktree creation was declined/); }
		else if (mode === 'fail') { assert.ok(turn.failed); assert.match(output, /Sub-agent .*error/i); }
		else { assert.ok(turn.executed && output.includes(childReply)); }
		assert.equal(output.includes(target), retained);
		turn.finished = true;
		return { content: reply };
	}

	assert.notEqual(mode, 'deny');
	assert.ok(target && messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes('Working directory: ' + target)));
	if (!results.length) {
		await verifyTree(10);
		turn.created = true;
		if (mode === 'fail') { turn.failed = true; return; }
		if (mode === 'read') { return call('read_file', { path: parser }); }
		if (mode === 'untracked') {
			await assert.rejects(fs.lstat(path.join(target, generated)), { code: 'ENOENT' });
			return call('write_file', { path: generated, content: generatedCode });
		}
		return call('edit_file', { path: parser, old_string: code(10).trim(), new_string: code(40).trim() });
	}
	if (mode === 'read') { assert.ok(results[0].content.includes(code(10).trim())); }
	else if (mode === 'untracked') {
		assert.equal(results[0].content, 'File written: ' + generated);
		assert.equal(await fs.readFile(path.join(target, generated), 'utf8'), generatedCode);
	}
	else { assert.equal(results[0].content, 'File edited: ' + parser); }
	await verifyTree(mode === 'read' || mode === 'untracked' ? 10 : 40);
	turn.executed = true;
	if (mode === 'commit') {
		// Simulate a user committing the child's edit before the agent returns.
		git(target, 'commit', '-qm', 'fixture concurrent commit', '--', parser);
		turn.commit = git(target, 'rev-parse', 'HEAD').trim();
		assert.notEqual(turn.commit, head);
		assert.equal(git(target, 'rev-parse', 'HEAD^').trim(), head);
	}
	return { content: childReply };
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
		if (!delta) {
			res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'Fixture child failed' } }));
			return;
		}
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		if (turn.mode === 'cancel' && turn.executed) {
			res.write('data: {"choices":[{"delta":{"content":"等待取消"},"finish_reason":null}]}\n\n');
			turn.ready.resolve();
			return;
		}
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

const thread = () => page.locator('.studio-thread:visible');

async function audit() {
	return thread().evaluate(async container => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IDiffStore }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat',
				'workbench/contrib/aiDiffApply/browser/diffStore'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const model = a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)).viewModel.model;
			const session = model.sessionResource.toString();
			const requests = model.getRequests();
			if (requests.length !== 1) { throw new Error('Expected one task in a fresh chat'); }
			const store = a.get(IDiffStore);
			const history = store.taskHistory.describe(session, requests[0].id);
			return {
				cancelled: !!requests[0].response?.isCanceled,
				changes: store.groups.filter(group => group.sessionId === session).length,
				undo: history?.files.length ?? 0, notices: history?.unverified ?? [],
				events: store.audit.list(session).map(e => [e.tool, e.action, e.scope, e.delegated]),
			};
		});
	});
}

async function review() {
	const pane = page.locator('.studio-inspector:visible');
	if (!await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await pane.locator('.studio-inspector-metric').filter({ hasText: '变更' }).click();
	const notice = pane.locator('.studio-inspector-unverified').filter({ hasText: turn.target });
	await notice.waitFor({ timeout: 25000 });
	assert.ok((await notice.innerText()).includes(turn.reason + ' · ' + turn.target));
	assert.equal(await pane.locator('.studio-inspector-undo-task').count(), 0);
	await capture(page, turn.mode);
	await pane.locator('.studio-inspector-close').click();
}

async function delegationDetails() {
	const { mode, retained, reason, target } = turn;
	const requests = report.requests.length;
	const pane = page.locator('.studio-inspector:visible');
	if (!await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await pane.locator('.studio-inspector-metric').filter({ hasText: '执行记录' }).click();
	await pane.getByRole('button', { name: '执行过程', exact: true }).click();
	const row = pane.locator('.studio-delegation');
	await row.waitFor({ timeout: 25000 });
	assert.equal(await row.count(), 1);
	if (mode === 'cancel') {
		await row.locator('.studio-delegation-status').filter({ hasText: '已取消' }).waitFor();
		assert.equal(await row.getAttribute('data-status'), 'aborted');
	}
	const details = row.locator('.studio-delegation-details');
	if (!await details.evaluate(element => element.open)) { await details.locator('summary').press('Enter'); }
	await row.locator('.studio-delegation-details[open]').waitFor();
	const status = mode === 'deny' ? undefined : retained ? 'kept' : 'removed';
	const cwd = row.locator('.studio-delegation-cwd');
	const location = row.locator('.studio-delegation-path');
	if (status) {
		const note = row.locator('.studio-delegation-worktree[data-status="' + status + '"]');
		await note.filter({ hasText: retained ? reason : '临时工作树已回收' }).waitFor();
		assert.equal(await row.locator('.studio-delegation-worktree').count(), 1);
		assert.ok((await cwd.innerText()).includes(retained ? '保留位置' : '原工作树路径'));
		assert.equal(await cwd.getAttribute('aria-expanded'), 'false');
		assert.equal(await location.count(), 0);
		await cwd.press('Enter');
		await location.waitFor();
		assert.equal(await location.textContent(), target);
		assert.equal(await cwd.getAttribute('aria-expanded'), 'true');
	} else {
		assert.equal(await row.locator('.studio-delegation-worktree').count(), 0);
		assert.ok(!(await row.innerText()).includes(target));
		if (await cwd.count()) { assert.notEqual(await cwd.getAttribute('title'), target); }
	}
	await row.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
	await capture(page, 'delegation-' + mode);
	if (status) {
		await cwd.press('Enter');
		await location.waitFor({ state: 'detached' });
		assert.equal(await cwd.getAttribute('aria-expanded'), 'false');
	}
	const result = { status: await row.getAttribute('data-status'), worktree: status ?? 'hidden', path: status ? (retained ? 'retained' : 'historical') : 'absent' };
	await pane.locator('.studio-inspector-close').click();
	assert.equal(report.requests.length, requests, 'Inspecting a worktree must not execute another request');
	return result;
}

async function scenario(mode) {
	const retained = ['edit', 'untracked', 'commit', 'cancel'].includes(mode);
	const reason = mode === 'commit' ? '当前提交已变化，已保留工作树' : '检测到文件改动或新增文件，已保留工作树';
	turn = { mode, retained, reason, prompt: '委派子任务核对解析器 ' + mode, child: '独立子请求 ' + mode, before: list(), ready: Promise.withResolvers() };
	await page.locator('.studio-new-button:visible').click();
	await page.locator('.studio-welcome:visible').waitFor();
	const input = thread().locator('.interactive-input-part .monaco-editor[role="code"]:visible').last();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(turn.prompt);
	await input.locator('.view-lines').getByText(turn.prompt).waitFor();
	await page.keyboard.press('Enter');

	const card = thread().locator('.chat-confirmation-widget2:visible');
	const decision = card.locator('.monaco-button:visible').filter({ hasText: mode === 'deny' ? /^(Skip|跳过)$/ : /^(Allow Once|仅允许一次|允许一次)$/ }).first();
	await decision.waitFor({ timeout: 30000 });
	const detail = (await card.innerText()).replaceAll('\u00a0', ' ');
	assert.ok(detail.includes('Git 在命令沙箱外运行') && detail.includes('创建工作树'));
	const suffix = detail.match(/_wt_[a-f0-9-]{36}/)?.[0];
	assert.ok(suffix);
	const target = turn.target = source + suffix;
	assert.ok(detail.includes(target));
	assert.deepEqual(list(), turn.before);
	await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
	if (mode === 'deny') { await capture(page, 'approval'); }
	await decision.click();
	const stop = thread().locator('.chat-execute-toolbar :is(.codicon-stop-circle, .codicon-debug-stop):visible').first();
	if (mode === 'cancel') {
		await Promise.race([turn.ready.promise, new Promise((_, reject) => {
			setTimeout(() => reject(new Error('Timed out waiting for the isolated child edit')), 30000).unref();
		})]);
		await stop.click();
	} else {
		await thread().locator('.interactive-response').getByText(reply, { exact: false }).last().waitFor({ timeout: 45000 });
		assert.ok(turn.finished);
	}
	await stop.waitFor({ state: 'hidden' });
	assert.equal(!!turn.created, mode !== 'deny');
	if (retained) {
		await review();
		if (mode === 'untracked') {
			await verifyTree(10);
			assert.equal(git(target, 'status', '--porcelain', '--untracked-files=all'), '?? ' + generated + '\n');
			assert.equal(await fs.readFile(path.join(target, generated), 'utf8'), generatedCode);
		} else {
			await verifyTree(40, turn.commit);
			assert.equal(git(target, 'status', '--porcelain'), mode === 'commit' ? '' : ' M ' + parser + '\n');
		}
	} else {
		assert.deepEqual(list(), turn.before);
		await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
		await verifySource();
	}

	const delegation = await delegationDetails();
	const state = await audit();
	assert.equal(state.cancelled, mode === 'cancel');
	assert.equal(state.changes, 0);
	assert.equal(state.undo, 0);
	assert.deepEqual(state.notices, retained ? [reason + ' · ' + target] : []);
	assert.ok(state.events.every(([, , scope, delegated]) => scope === 'isolated' && delegated));
	const actions = tool => state.events.filter(event => event[0] === tool).map(event => event[1]);
	assert.deepEqual(actions('worktree'), mode === 'deny' ? ['requested', 'denied'] : ['requested', 'approved', 'started', 'completed']);
	if (mode === 'read' || retained) {
		const tool = mode === 'read' ? 'read_file' : mode === 'untracked' ? 'write_file' : 'edit_file';
		assert.ok(actions(tool).includes('completed'));
	}
	report.checks.push({ mode, target: path.basename(target), outcome: retained ? 'retained' : mode === 'deny' ? 'not-created' : 'removed', delegation, sourceUnchanged: true, audit: state.events });
	if (failure) { throw failure; }
}

try {
	await fs.mkdir(evidence, { recursive: true });
	await repository();
	await configure();
	app = await launchDesktop(source, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	await prepare(page, source);
	for (const mode of ['deny', 'read', 'fail', 'edit', 'untracked', 'commit', 'cancel']) { await scenario(mode); }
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
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
