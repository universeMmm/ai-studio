/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { connect } from './stdioDriver.mjs';

const out = '.build/ai-mcp-stdio';
const report = {
	platform: process.platform, status: 'failed', checks: {}, timingsMs: {}, turns: {},
	scope: 'Desktop MCP stdio with a synthetic local service and model. Remote eligibility uses a synthetic collection only.',
};
const elapsed = start => Math.round(performance.now() - start);

// Inspect only numeric process relationships. Retain neither command lines nor
// PIDs in the report. Stop through the product before closing the desktop.
async function parents() {
	const { stdout } = await promisify(execFile)('/bin/ps', ['-ax', '-o', 'pid=,ppid=']);
	return new Map(stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number)));
}
async function waitFor(test) {
	const start = performance.now();
	while (!await test()) {
		assert.ok(elapsed(start) < 5000);
		await delay(30);
	}
}

async function exercise() {
	const temp = await fs.mkdtemp('/private/tmp/mcp-');
	const cwd = path.join(temp, 'workspace'), profile = path.join(temp, 'profile');
	const sample = randomUUID(), file = path.join(cwd, 'readonly', 'sample.txt');
	const events = async () => (await fs.readFile(path.join(cwd, 'local.events'), 'utf8')).trim().split('\n');
	const expected = ['started'];
	let stage = 'setup', app, page, driver;
	const phase = name => { stage = name; console.log('MCP stdio / ' + stage); };
	const wait = predicate => page.waitForFunction(predicate, driver, { polling: 30, timeout: 15000 });
	const state = () => driver.evaluate(d => d.status());
	const checkEvents = async () => assert.deepEqual(await events(), expected);
	async function run(tool, allow, outcome) {
		const start = performance.now();
		await driver.evaluate((d, name) => d.begin('fixture_' + name), tool);
		await wait(d => d.pending() || d.data().done);
		await checkEvents();
		assert.ok(await driver.evaluate((d, allow) => d.confirm(allow), allow));
		if (allow) {
			if (tool === 'wait') {
				await waitFor(async () => (await events()).at(-1) === 'waiting');
				const cancel = performance.now();
				await driver.evaluate(d => d.cancel());
				await waitFor(async () => (await events()).at(-1) === 'cancelled');
				report.timingsMs.cancellation = elapsed(cancel);
				expected.push('waiting', 'cancelled');
			} else if (tool === 'write') { expected.push('write', 'denied'); }
			else { expected.push('read'); }
		}
		await wait(d => d.data().done);
		const data = report.turns[stage] = await driver.evaluate(d => d.data());
		report.timingsMs[stage] = elapsed(start);
		await checkEvents();
		assert.ok(!data.error && data.offered === 3);
		assert.equal(data.requests, tool === 'wait' ? 1 : 2);
		assert.equal(data.outcome, outcome);
		if (tool === 'wait') { assert.ok(data.cancelled); }
		if (tool === 'read') { assert.equal(data.read, allow); }
		if (tool === 'write') { assert.ok(data.blocked); }
		report.checks[stage] = true;
	}

	try {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.mkdir(path.join(profile, 'User'), { recursive: true });
		await fs.copyFile(new URL('stdioServer.mjs', import.meta.url), path.join(cwd, 'server.mjs'));
		await fs.writeFile(file, sample); // Host-writable. Only the runtime denies the synthetic write.
		await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
			'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
			'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'workbench.enableExperiments': false,
			'ai.index.enabled': false, 'ai.modelId': 'fixture', 'ai.modelName': 'Fixture', 'chat.mcp.autostart': 'never',
		}));
		phase('launch');
		// The runtime's generated settings file should disappear with this profile.
		const previous = process.env.TMPDIR;
		try {
			process.env.TMPDIR = temp;
			app = await launchDesktop(cwd, profile, path.join(temp, 'extensions'), [
				'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server',
			]);
		} finally {
			if (previous === undefined) { delete process.env.TMPDIR; } else { process.env.TMPDIR = previous; }
		}
		page = await app.firstWindow();
		await page.locator('.studio-session-navigation').waitFor({ timeout: 45000 });
		driver = await page.evaluateHandle(connect, { cwd, command: process.execPath, nodeBin: path.dirname(process.execPath), sample });
		await page.waitForFunction(d => d.ready(), driver, { timeout: 60000 });

		phase('blockedManual');
		for (const mode of ['plain', 'remote']) { assert.equal(await driver.evaluate((d, mode) => d.manual(mode), mode), false); }
		const blocked = await state();
		assert.ok(blocked.unsupported && !blocked.attempted);
		report.checks.blockedManual = true;

		phase('manual');
		const prior = await parents(), start = performance.now();
		assert.ok(await driver.evaluate(d => d.manual('local')));
		report.timingsMs.manual = elapsed(start);
		const local = await state();
		assert.ok(local.live && local.wrapped && local.registered === 3);
		assert.ok(await driver.evaluate(d => d.settingsPresent()));
		await checkEvents();
		const tree = await parents(), chain = new Set();
		let pid = Number(await fs.readFile(path.join(cwd, 'local.pid'), 'utf8'));
		while (tree.has(pid) && !prior.has(pid) && !chain.has(pid)) {
			chain.add(pid);
			pid = tree.get(pid);
		}
		assert.ok(chain.size >= 2 && prior.has(pid), 'Expected a new runtime wrapper and server');
		const ancestors = new Set();
		while (tree.has(pid) && !ancestors.has(pid)) { ancestors.add(pid); pid = tree.get(pid); }
		assert.ok(ancestors.has(app.process().pid));
		report.processes = { newInChain: chain.size };
		report.checks.wrappedManualConnection = true;

		phase('automatic');
		assert.ok(await driver.evaluate(d => d.automatic()));
		const automatic = await state();
		assert.ok(automatic.unsupported && !automatic.attempted && automatic.live);
		report.checks.automaticCatalog = true;
		phase('deny'); await run('read', false, 'denied');
		phase('read'); await run('read', true, 'success');
		phase('cancel'); await run('wait', true, 'cancelled');
		phase('reuse'); await run('read', true, 'success');
		phase('denyWrite'); await run('write', true, 'error');
		assert.equal(await fs.readFile(file, 'utf8'), sample);
		report.checks.hostFileUnchanged = true;

		phase('shutdown');
		const stop = performance.now();
		await driver.evaluate(d => d.disable());
		await wait(d => !d.status().registered && !d.status().live);
		await waitFor(async () => {
			const current = await parents();
			return Array.from(chain).every(pid => !current.has(pid));
		});
		report.timingsMs.shutdown = elapsed(stop);
		report.processes.allExited = true;
		expected.push('eof');
		await checkEvents();
		report.checks.gracefulStop = true;
		await wait(async d => !await d.settingsPresent());
		report.checks.settingsRemovedOnStop = true;

		phase('withdrawn');
		await driver.evaluate(d => d.begin('fixture_read'));
		await wait(d => d.data().done);
		const final = report.turns.withdrawn = await driver.evaluate(d => d.data());
		assert.ok(!final.error && final.requests === 1 && !final.offered);
		const last = await state();
		assert.ok(!last.attempted && last.unsupported && !last.registered && !last.live);
		assert.ok(!(await fs.readdir(cwd)).some(name => /^(plain|remote)\.(pid|events)$/.test(name)));
		await checkEvents();
		report.checks.withdrawn = true;
		phase('release');
		await driver.evaluate(d => d.dispose());
		await wait(d => d.released());
		report.checks.temporarySettingsRemoved = true;
		report.status = 'passed';
	} catch (error) {
		report.failure = {
			stage, line: Number(/stdio\.mjs:(\d+):/.exec(error.stack)?.[1]) || undefined,
			type: error.name === 'TimeoutError' ? 'timeout' : error.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime',
		};
		report.last = await driver?.evaluate(d => ({ state: d.status(), turn: d.data() })).catch(() => undefined);
		process.exitCode = 1;
	} finally {
		if (driver && !report.processes?.allExited) { await driver.evaluate(d => d.disable()).catch(() => {}); }
		if (!report.checks.temporarySettingsRemoved) { await driver?.evaluate(d => d.dispose()).catch(() => {}); }
		await app?.close().catch(() => {});
		await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
}

await fs.mkdir(out, { recursive: true });
if (process.platform === 'darwin') { await exercise(); }
else { report.status = 'skipped'; report.reason = 'Studio supports sandboxed local MCP stdio only on macOS'; }
await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
