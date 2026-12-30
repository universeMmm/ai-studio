/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import '../../unit/ai/bootstrap.mjs';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { beginSuite, saveReport } from './ci-report.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const built = new URL('../../../.build/test-ai/src/vs/', import.meta.url);
const [{ URI }, { FileService }, { DiskFileSystemProvider }, { NullLogService }, { withAICommandSandbox }, { createAICommandSandboxContext }, { runAICommand }] = await Promise.all([
	'base/common/uri.js', 'platform/files/common/fileService.js', 'platform/files/node/diskFileSystemProvider.js', 'platform/log/common/log.js',
	'platform/ai/browser/commandSandbox.js', 'platform/ai/node/commandSandbox.js', 'platform/ai/node/commandRunner.js',
].map(name => import(new URL(name, built).href)));
// Keep the Windows probe under the user profile, outside the tool directories.
const parent = process.platform === 'win32' ? homedir() : tmpdir();
const directory = await realpath(await mkdtemp(join(parent, `ai-security-$(invalid)' space-`)));
const fixtureHome = join(directory, 'home'), workspace = join(fixtureHome, 'workspace');
const log = new NullLogService(), files = new FileService(log), disk = new DiskFileSystemProvider(log);
files.registerProvider('file', disk);
const contexts = [];
const originalBridge = globalThis.vscode;
globalThis.vscode = { ipcRenderer: { async invoke(channel) {
	assert.equal(channel, 'vscode:ai-studio:sandboxContext');
	const context = await createAICommandSandboxContext(repo, fixtureHome, directory);
	contexts.push(context);
	if (context.windowsLaunch) { report.windowsLaunch = context.windowsLaunch; }
	if (process.platform === 'linux') {
		assert.match(context.tempDir, /^\/[\w./-]+$/);
		assert.ok(Buffer.byteLength(join(context.tempDir, 'claude-socks-0123456789abcdef.sock')) < 108);
	}
	return context;
} } };
const report = await beginSuite('native');
const quote = value => process.platform === 'win32' ? `'` + value.replaceAll(`'`, `''`) + `'` : `'` + value.replaceAll(`'`, `'\\''`) + `'`;
// Avoid passing JS through Windows PowerShell's native argument re-quoting.
const node = quote(process.execPath) + ' ./fixture.cjs';
const command = process.platform === 'win32' ? '& ' + node + '; exit $LASTEXITCODE' : node;
async function run(script, readOnly = false, signal = new AbortController().signal) {
	await writeFile(join(workspace, 'fixture.cjs'), script);
	return withAICommandSandbox(command, workspace, [URI.file(workspace)], files, log, signal, readOnly, async (executable, args, sandboxConfig) => {
		assert.match(args.at(-1), process.platform === 'win32' ? /wxc-exec\.exe/i : /sandbox-runtime/);
		const result = await runAICommand({ command: executable, args, cwd: workspace, timeout: 15000, sandboxConfig }, signal);
		if (process.platform === 'win32' && !report.checks.workspaceWrite && result.exitCode !== 0) {
			// Diagnose only the first failed launch. Never retry the fixture or
			// change its outcome. Every synthetic probe uses MXC with exactly the
			// same file, environment and network policy as the rejected command.
			const context = contexts.at(-1);
			const settings = (await readdir(context.tempDir)).find(file => /^vscode-sandbox-settings-.*\.json$/.test(file));
			if (settings) {
				const config = JSON.parse(await readFile(join(context.tempDir, settings), 'utf8'));
				const runner = join(repo, 'node_modules', '@microsoft', 'mxc-sdk', 'bin', process.arch, 'wxc-exec.exe');
				report.launchDiagnostics = {
					shellPresent: existsSync(executable), cwdPresent: existsSync(config.process.cwd), schema: config.version,
					explicitContainer: (config.processContainer ?? config.appContainer)?.name === config.containerId,
					workspaceWritable: config.filesystem.readwritePaths.some(p => p.toLowerCase() === workspace.toLowerCase()),
					nodePresent: existsSync(process.execPath), network: config.network.defaultPolicy,
				};
				const interpreter = join(process.env.SystemRoot, 'System32', 'cmd.exe') + ' /d /c exit 0';
				for (const [label, commandLine, cwd] of [
					['shell', 'powershell.exe -NoProfile -NonInteractive -Command "exit 0"', config.process.cwd],
					['interpreter', interpreter, config.process.cwd],
					['node', '"' + process.execPath + '" --version', config.process.cwd],
					['temp', interpreter, context.tempDir],
					['defaultDirectory', interpreter, undefined],
				]) {
					const probe = join(context.tempDir, label + '.json');
					const containerId = 'ai-studio-' + randomUUID();
					await writeFile(probe, JSON.stringify({ ...config, containerId,
						...(config.appContainer ? { appContainer: { ...config.appContainer, name: containerId } }
							: { processContainer: { ...config.processContainer, name: containerId } }),
						process: { ...config.process, commandLine, cwd } }), { flag: 'wx' });
					const check = await runAICommand({ command: runner, args: [probe], cwd: workspace, timeout: 10000 }, signal);
					report.launchDiagnostics[label] = { exitCode: check.exitCode, code: /0x[0-9A-F]{8}/i.exec(check.stderr)?.[0] };
				}
			}
		}
		return result;
	});
}
function assertAccessDenied(result) {
	assert.notEqual(result.exitCode, 0);
	assert.match(result.stderr, /\b(?:EACCES|EPERM|EROFS|ENOENT)\b/);
}
let server;
try {
	await mkdir(workspace, { recursive: true });
	let result = await run('require("fs").writeFileSync("inside.txt", "fixture")');
	assert.equal(result.exitCode, 0, result.stderr); assert.equal(await readFile(join(workspace, 'inside.txt'), 'utf8'), 'fixture');
	report.checks.workspaceWrite = true;
	result = await run('require("fs").writeFileSync("inside.txt", "changed")', true);
	assertAccessDenied(result); assert.equal(await readFile(join(workspace, 'inside.txt'), 'utf8'), 'fixture');
	report.checks.automaticCommandsReadOnly = true;
	// The Linux runtime overlays a denied home with a private tmpfs. Creating
	// a new pathname in that empty mount can succeed without touching a host
	// file. Test an actual host write outside the mount, and separately check
	// that the existing private file cannot be opened for update or read.
	const outside = join(directory, 'outside.txt');
	const personal = join(fixtureHome, 'private.txt');
	await writeFile(outside, 'outside-fixture');
	await writeFile(personal, 'private-fixture');
	result = await run('require("fs").writeFileSync(' + JSON.stringify(outside) + ', "changed")');
	assert.equal(await readFile(outside, 'utf8'), 'outside-fixture', 'An out-of-project host file changed');
	assertAccessDenied(result);
	result = await run('require("fs").writeFileSync(' + JSON.stringify(personal) + ', "changed", {flag:"r+"})');
	assert.equal(await readFile(personal, 'utf8'), 'private-fixture', 'A private host file changed');
	assertAccessDenied(result);
	if (process.platform === 'linux') {
		result = await run('require("fs").writeFileSync(' + JSON.stringify(personal) + ', "overlay")');
		assert.equal(await readFile(personal, 'utf8'), 'private-fixture', 'A masked home write reached the host');
		if (result.exitCode !== 0) { assertAccessDenied(result); }
		report.maskedHomeWrite = result.exitCode === 0 ? 'private-overlay' : 'denied';
	}
	report.checks.outsideWriteDenied = true;
	result = await run('process.stdout.write(require("fs").readFileSync(' + JSON.stringify(personal) + ', "utf8"))');
	assertAccessDenied(result); assert.doesNotMatch(result.stdout, /private-fixture|overlay/);
	report.checks.privateHomeReadDenied = true;
	const previousCanary = process.env.AI_SECURITY_CANARY; process.env.AI_SECURITY_CANARY = 'synthetic-canary';
	try { result = await run('process.stdout.write(process.env.AI_SECURITY_CANARY || "absent")'); }
	finally { if (previousCanary === undefined) { delete process.env.AI_SECURITY_CANARY; } else { process.env.AI_SECURITY_CANARY = previousCanary; } }
	assert.equal(result.exitCode, 0, result.stderr); assert.equal(result.stdout.trim(), 'absent');
	report.checks.environmentCredentialsRemoved = true;
	let reached = 0;
	server = createServer((_request, response) => { reached++; response.end('unexpected'); });
	await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	result = await run('const r=require("http").get("http://127.0.0.1:' + port + '",()=>process.exit(9));r.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),1500)');
	assert.equal(reached, 0); assert.equal(result.exitCode, 0, result.stderr);
	report.checks.networkDenied = true;
	result = await run('process.stderr.write("fixture-failure"); process.exitCode = 7;');
	assert.notEqual(result.exitCode, 0);
	assert.match(result.stderr, /fixture-failure/);
	report.checks.processFailure = true;

	// Sandboxed PIDs may be in a separate namespace. Observe work done by the
	// command itself both before and after cancellation, without signalling a host PID.
	const heartbeat = join(workspace, 'heartbeat');
	const controller = new AbortController();
	let cancelledAt;
	const timer = setInterval(() => {
		if (!existsSync(heartbeat)) { return; }
		clearInterval(timer);
		cancelledAt = performance.now();
		controller.abort();
	}, 25);
	try {
		result = await run('setInterval(() => require("fs").appendFileSync("heartbeat", "."), 50); setTimeout(() => process.exit(8), 12000);', false, controller.signal);
	} finally { clearInterval(timer); }
	assert.ok(cancelledAt !== undefined, 'Sandboxed child never started');
	report.cancellationMs = performance.now() - cancelledAt;
	assert.equal(result.exitCode, -1); assert.equal(result.stderr, 'Command cancelled'); assert.ok(report.cancellationMs < 3000);
	report.checks.cancellation = true;
	const lastHeartbeat = await readFile(heartbeat, 'utf8');
	assert.ok(lastHeartbeat.length > 0);
	await delay(500);
	assert.equal(await readFile(heartbeat, 'utf8'), lastHeartbeat, 'Sandboxed child still writing after cancellation');
	report.checks.childStopped = true;
	for (const context of contexts) { assert.equal(await files.exists(URI.file(context.tempDir)), false); }
	report.checks.temporaryDirectoriesRemoved = true;
	report.pass = true;
} catch (error) {
	report.error = error instanceof Error ? error.message : String(error);
	process.exitCode = 1;
	if (report.windowsLaunch?.reason === 'launch') {
		const { diagnoseWindowsLaunch } = await import('./windows-launch.mjs');
		report.startupDiagnostics = await diagnoseWindowsLaunch(contexts.at(-1)).catch(() => ({ error: 'Diagnostics unavailable' }));
	}
} finally {
	if (server) { await new Promise(resolve => server.close(resolve)); }
	globalThis.vscode = originalBridge; files.dispose(); disk.dispose();
	try { await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
	catch { report.pass = false; report.cleanupError = 'Could not remove the sandbox fixture'; process.exitCode = 1; }
	await saveReport('report.json', report);
}
