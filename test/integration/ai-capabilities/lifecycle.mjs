/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { connect } from './lifecycleDriver.mjs';

const out = '.build/ai-mcp-lifecycle';
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-mcp-lifecycle-'));
const workspace = path.join(temp, 'workspace'), profile = path.join(temp, 'profile');
const marker = randomUUID(), startupMs = 2000, callMs = 1000;
const report = { pass: false, checks: {}, turns: {}, timings: {}, ui: [], uiFailures: [], pageErrors: 0 };
const backends = [], held = [], waiting = [];
const counters = () => ({ starts: 0, lists: 0, calls: 0 });
const peers = report.peers = { A: counters(), B: counters() };
let stage = 'setup', blockStartup = true, app, page, driver, turnStart;
const phase = value => { stage = value; console.log('MCP lifecycle / ' + stage); };
const elapsed = start => Math.round(performance.now() - start);
// Keep the failing local line number for diagnosis without exception text or paths.
const line = error => Number(/lifecycle\.mjs:(\d+):/.exec(error.stack)?.[1]) || undefined;

async function fixture(peer) {
	const data = peers[peer];
	const server = http.createServer(async (req, res) => {
		if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 200 : 405).end(); return; }
		let body = '';
		for await (const chunk of req) { body += chunk; }
		const { id, method, params } = JSON.parse(body);
		const send = result => {
			if (res.destroyed) { return false; }
			res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
			return true;
		};
		if (method === 'notifications/cancelled' && peer === 'A') {
			const pending = held.find(call => call.id === params.requestId && !call.cancelled);
			if (pending) { pending.cancelled = true; pending.ms = elapsed(pending.start); }
		}
		if (id === undefined) { res.writeHead(202).end(); return; }
		if (method === 'initialize') {
			data.starts++;
			const ready = () => send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Fixture ' + peer, version: '1' } });
			if (peer === 'A' && blockStartup) { waiting.push(ready); } else { ready(); }
			return;
		}
		if (method === 'tools/list') {
			data.lists++;
			return send({ tools: [{
				name: 'fixture_read', description: 'Read fixture data', annotations: { readOnlyHint: true, openWorldHint: false },
				inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
			}] });
		}
		if (method === 'tools/call') {
			data.calls++;
			if (params.name !== 'fixture_read' || params.arguments?.value !== marker) { report.invalidCall = true; }
			const reply = text => send({ content: [{ type: 'text', text }] });
			if (peer === 'B') { reply('PEER_REPLY'); }
			else { held.push({ id, start: performance.now(), release: () => reply('LATE_REPLY') }); }
			return;
		}
		send({});
	});
	backends.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return server.address().port;
}

async function pending(predicate) {
	const start = performance.now();
	while (!predicate()) {
		assert.ok(elapsed(start) < 5000);
		await delay(15);
	}
}

const wait = fn => page.waitForFunction(fn, driver, { polling: 25, timeout: 15000 });
const begin = async plan => {
	turnStart = performance.now();
	await driver.evaluate((d, plan) => d.begin(plan), plan);
};
const calls = () => [peers.A.calls, peers.B.calls];
async function approval(peer, expected) {
	await page.waitForFunction(([d, peer]) => d.matches(peer) || d.data().done, [driver, peer], { polling: 25, timeout: 15000 });
	assert.ok(await driver.evaluate((d, peer) => d.matches(peer), peer));
	assert.deepEqual(calls(), expected);
}
const decide = allow => driver.evaluate((d, allow) => d.decide(allow), allow);
async function finish(expected, count) {
	await wait(d => d.data().done);
	const data = report.turns[stage] = await driver.evaluate(d => d.data());
	report.timings[stage] = elapsed(turnStart);
	assert.deepEqual(calls(), expected);
	assert.equal(data.offers.length, count);
	assert.ok(!data.rejected && !data.missing && !report.invalidCall);
	assert.ok(await driver.evaluate(d => d.clean()));
	return data;
}

// Use only the connection picker for screenshots. Avoid capturing the chat,
// the temporary filesystem, the server URL, configuration or private arguments.
async function menu(name, labels, action) {
	const box = page.locator('.quick-input-widget:visible');
	const rows = box.locator('.monaco-list-row:visible');
	const target = name === 'missing' ? '未发现的连接' : 'Fixture A';
	const select = async text => {
		const row = rows.filter({ hasText: text }).first();
		await row.waitFor({ timeout: 5000 });
		for (let left = await rows.count(); left > 0 && !await row.evaluate(r => r.classList.contains('focused')); left--) {
			await page.keyboard.press('ArrowDown');
		}
		assert.ok(await row.evaluate(r => r.classList.contains('focused')));
		await page.keyboard.press('Enter');
	};
	await driver.evaluate(d => d.open());
	try {
		const a = rows.filter({ hasText: target }).first();
		await a.waitFor({ timeout: 5000 });
		for (const label of name === 'missing' ? labels : [...labels, 'HTTP', '本机']) { assert.ok((await a.innerText()).includes(label)); }
		assert.ok((await rows.filter({ hasText: 'Fixture B' }).first().innerText()).includes('已连接'));
		const text = await box.innerText();
		assert.ok(!text.includes(marker) && !text.includes('127.0.0.1') && !text.includes(temp));
		await box.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' });
		report.ui.push(name);
		if (action) { await select(target); await select(action); }
		else { await page.keyboard.press('Escape'); }
		await box.waitFor({ state: 'hidden', timeout: 5000 });
		await driver.evaluate(d => d.closed());
	} catch (error) {
		report.uiFailures.push({ name, line: line(error) });
		await page.keyboard.press('Escape');
	}
	await box.waitFor({ state: 'hidden', timeout: 5000 });
}

try {
	await fs.mkdir(out, { recursive: true });
	await fs.mkdir(workspace);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'workbench.enableExperiments': false, 'workbench.reduceMotion': 'on',
		'chat.mcp.autostart': 'newAndOutdated', 'ai.mcp.startupTimeoutMs': startupMs, 'ai.mcp.callTimeoutMs': callMs,
		'ai.index.enabled': false, 'ai.modelId': 'fixture', 'ai.modelName': 'Fixture',
	}));
	const ports = { A: await fixture('A'), B: await fixture('B') };
	phase('discovery');
	app = await launchDesktop(workspace, profile, path.join(temp, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.pageErrors++);
	await page.locator('.studio-session-navigation').waitFor({ timeout: 45000 });
	await (await app.browserWindow(page)).evaluate(w => { w.setContentSize(1250, 800); w.show(); w.focus(); });
	await page.bringToFront();
	driver = await page.evaluateHandle(connect, { ports, marker });
	await page.waitForFunction(d => d.ready(), driver, { timeout: 60000 });
	report.checks.twoServices = true;

	phase('optional');
	await begin(['B']);
	await approval('B', [0, 0]);
	report.timings.startToPeerApproval = elapsed(turnStart);
	await decide(true);
	const optional = await finish([0, 1], 2);
	assert.ok(!optional.error && optional.startupTimeout && optional.peerResult && !optional.offers[0].A);
	assert.ok(waiting.length && !peers.A.lists && peers.B.lists);
	report.checks.optionalStartup = true;
	await menu('startup', ['可选', '启动超时']);

	phase('required');
	await driver.evaluate(d => d.required(true));
	assert.ok(await driver.evaluate(d => d.isRequired()));
	await begin([]);
	const required = await finish([0, 1], 0);
	assert.ok(required.error && required.requiredFailure);
	report.checks.requiredBlocksModel = true;

	phase('recover');
	await driver.evaluate(d => d.required(false));
	blockStartup = false;
	for (const release of waiting) { release(); }
	await driver.evaluate(d => d.restart());
	await wait(d => d.catalog().A && d.catalog().B);
	assert.ok(peers.A.lists);
	report.checks.reconnected = true;

	phase('timeout');
	await begin(['A', 'B']);
	await approval('A', [0, 1]);
	await delay(callMs + 150); // Human approval time must not consume execution time.
	await approval('A', [0, 1]);
	await decide(true);
	await pending(() => held.length === 1);
	await approval('B', [1, 1]);
	await pending(() => held[0].cancelled);
	report.timings.callToTimeoutCancellation = held[0].ms;
	assert.ok(held[0].ms >= callMs * .75 && held[0].release());
	await decide(true);
	const timeout = await finish([1, 2], 3);
	assert.ok(!timeout.error && timeout.callTimeout && timeout.peerResult);
	report.checks.callTimeoutAndFreshPeerApproval = true;
	await menu('timeout', ['调用超时']);

	phase('cancel');
	await begin(['A']);
	await approval('A', [1, 2]);
	await decide(true);
	await pending(() => held.length === 2);
	const start = performance.now();
	await driver.evaluate(d => d.cancel());
	await pending(() => held[1].cancelled);
	report.timings.cancelToNotification = elapsed(start);
	assert.ok(held[1].ms < callMs && held[1].release());
	const cancelled = await finish([2, 2], 1);
	assert.ok(cancelled.cancelled);
	report.checks.inFlightCancellation = true;

	phase('deny');
	await begin(['A', 'B']);
	await approval('A', [2, 2]);
	await decide(false);
	await approval('B', [2, 2]);
	await decide(true);
	assert.ok((await finish([2, 3], 3)).peerResult);
	report.checks.denialAndLateReplies = true;

	phase('withdraw');
	await begin(['A']);
	await approval('A', [2, 3]);
	await driver.evaluate(d => d.disable());
	await wait(d => !d.catalog().A && d.catalog().B);
	await driver.evaluate(d => d.lateApproval());
	await finish([2, 3], 2);
	phase('peer');
	await begin(['B']);
	await approval('B', [2, 3]);
	await decide(true);
	const peer = await finish([2, 4], 2);
	assert.ok(peer.peerResult && peer.offers.every(tools => tools.B && !tools.A));
	report.checks.withdrawnAndPeerLive = true;

	phase('menu');
	await menu('disabled', ['已停用'], '启用连接');
	await menu('optional', ['可选'], '设为必需');
	assert.ok(await driver.evaluate(d => d.isRequired()));
	await menu('required', ['必需'], '设为可选');
	assert.ok(!await driver.evaluate(d => d.isRequired()));
	await menu('disable', ['可选'], '停用连接');
	await menu('withdrawn', ['已停用']);
	report.checks.menu = report.uiFailures.length === 0;

	phase('missing');
	await driver.evaluate(d => d.required(true));
	await driver.evaluate(d => d.removeA());
	await wait(d => d.missing() && d.catalog().B);
	await begin([]);
	assert.ok((await finish([2, 4], 0)).requiredFailure);
	await menu('missing', ['必需'], '移除必需项');
	assert.ok(!await driver.evaluate(d => d.isRequired()));
	phase('unblocked');
	await begin([]);
	const unblocked = await finish([2, 4], 1);
	assert.ok(!unblocked.error && unblocked.offers[0].B && !unblocked.offers[0].A);
	report.checks.missingBlocksModelUntilRemoved = true;
	assert.deepEqual(report.uiFailures, []);
	assert.deepEqual(calls(), [2, 4]);
	report.pass = true;
} catch (error) {
	// Never serialize exception text, stack, configuration values or payloads.
	report.failure = { stage, line: line(error), type: error.name === 'TimeoutError' ? 'timeout' : error.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime' };
	report.last = await driver?.evaluate(d => ({ turn: d.data(), catalog: d.catalog(), pending: d.pending(), clean: d.clean() })).catch(() => undefined);
	process.exitCode = 1;
} finally {
	await driver?.evaluate(d => d.dispose()).catch(() => {});
	await app?.close().catch(() => {});
	for (const server of backends) { server.close(); server.closeAllConnections(); }
	await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
	await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
