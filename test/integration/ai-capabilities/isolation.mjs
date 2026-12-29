/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const { values: { engine, image, socket } } = parseArgs({ options: {
	engine: { type: 'string' }, image: { type: 'string' }, socket: { type: 'string' }
} });
if (engine !== undefined || image !== undefined || socket !== undefined) {
	assert.ok(['docker', 'podman'].includes(engine) && image && /^[a-zA-Z0-9][a-zA-Z0-9._/@:-]*$/.test(image),
		'Specify --engine docker|podman together with --image <existing-local-node-image>');
	assert.ok(socket === undefined || isAbsolute(socket), 'Only a local Unix socket path is accepted');
}

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const output = join(repo, '.build', 'ai-capabilities');
const runtime = join(repo, 'node_modules', '@vscode', 'sandbox-runtime');
const cli = join(runtime, 'dist', 'cli.js');
const rg = join(repo, 'node_modules', '@vscode', 'ripgrep-universal', 'bin', process.platform + '-' + process.arch, 'rg');
const search = [dirname(rg), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/opt/homebrew/bin'];
const elapsed = start => Number((performance.now() - start).toFixed(3));
const canAccess = (file, mode) => access(file, mode).then(() => true, () => false);
async function executable(name, directories = search) {
	for (const directory of directories) {
		const file = join(directory, name);
		if (await canAccess(file, constants.X_OK)) { return file; }
	}
}

async function bounded(promise, timeoutMs) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
		})]);
	} finally { clearTimeout(timer); }
}

// Only one response is expected at a time. Any late reply from a cancelled request fails the next check.
async function protocol(child, closed, expected, result, stage) {
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
	const receive = async () => {
		const { done, value } = await lines.next();
		assert.equal(done, false);
		const message = JSON.parse(value);
		assert.equal(message.jsonrpc, '2.0');
		return message;
	};
	const request = async (id, method, params) => {
		send({ id, method, params });
		const reply = await receive();
		assert.equal(reply.id, id);
		assert.ok(reply.result && !reply.error);
		return reply.result;
	};
	const call = (id, name) => request(id, 'tools/call', { name, arguments: {} });
	const read = async id => {
		assert.deepEqual(await call(id, 'fixture_read'), { content: [{ type: 'text', text: expected }], isError: false });
	};
	const startWait = async id => {
		send({ id, method: 'tools/call', params: { name: 'fixture_wait', arguments: {}, _meta: { progressToken: id } } });
		const progress = await receive();
		assert.equal(progress.method, 'notifications/progress');
		assert.equal(progress.params.progressToken, id);
		assert.equal(progress.params.progress, 1);
	};

	await stage('initialize', async () => {
		const protocolVersion = '2025-11-25';
		const init = await request(1, 'initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'A5', version: '1.0.0' } });
		assert.equal(init.protocolVersion, protocolVersion);
		assert.ok(init.capabilities.tools);
		send({ method: 'notifications/initialized' });
	}, 15_000);
	await stage('discover', async () => {
		const { tools } = await request(2, 'tools/list', {});
		assert.deepEqual(tools.map(tool => tool.name), ['fixture_read', 'fixture_write', 'fixture_wait', 'fixture_status']);
	});
	await stage('read', () => read(3));
	await stage('denyWrite', async () => {
		const reply = await call(4, 'fixture_write');
		assert.equal(reply.isError, true);
		const code = reply.content[0].text;
		assert.ok(result.kind === 'container' ? code === 'EROFS' : ['EPERM', 'EACCES', 'EROFS', 'ERR_ACCESS_DENIED'].includes(code));
		result.writeError = code;
	});
	await stage('callStarted', () => startWait(5));
	await stage('cancel', async () => {
		send({ method: 'notifications/cancelled', params: { requestId: 5, reason: 'fixture cancellation' } });
		const state = await call(6, 'fixture_status');
		const observed = JSON.parse(state.content[0].text);
		assert.deepEqual(observed, { cancelled: 5, pending: 0 });
		result.afterCancellation = observed;
	});
	await stage('reuse', () => read(7));
	await stage('beforeDisconnect', () => startWait(8));
	await stage('shutdown', async () => {
		child.stdin.end();
		assert.equal((await lines.next()).done, true);
		await closed;
		assert.deepEqual(result.exit, { code: 0, signal: null });
	});
}

async function exercise(kind, launch) {
	const result = { kind, status: 'failed', timingsMs: {} };
	const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-mcp-')));
	const cwd = join(root, 'service'), readonly = join(cwd, 'readonly');
	const sample = join(readonly, 'sample.txt'), expected = randomUUID();
	const env = { PATH: search.join(delimiter), TMPDIR: root, HOME: root };
	let current = 'setup', spawnedAt, child, closed, cleanup, diagnostics = '';
	const stage = async (name, action, timeout = 5000) => {
		current = name;
		const start = name === 'initialize' ? spawnedAt : performance.now();
		try { await bounded(action(), timeout); }
		finally { result.timingsMs[name] = elapsed(start); }
	};
	try {
		await mkdir(readonly, { recursive: true });
		await copyFile(new URL('isolationServer.mjs', import.meta.url), join(cwd, 'server.mjs'));
		// The host can write. Denial must not be caused by making this file read-only on the host.
		await writeFile(sample, expected);
		const command = await launch({ root, cwd, readonly, env });
		cleanup = command.cleanup;
		spawnedAt = performance.now();
		child = spawn(command.file, command.args, { cwd, env: command.env, detached: process.platform !== 'win32' });
		closed = new Promise(resolve => child.once('close', (code, signal) => {
			result.exit = { code, signal };
			resolve();
		}));
		child.on('error', error => { result.spawnError = error.code; });
		child.stdin.on('error', error => { result.inputError = error.code; });
		child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
		await protocol(child, closed, expected, result, stage);
		result.timingsMs.spawnToExit = elapsed(spawnedAt);
		current = 'hostFileUnchanged';
		assert.equal(await readFile(sample, 'utf8'), expected);
		result.hostFileUnchanged = true;
		result.status = 'passed';
	} catch (error) {
		result.failure = { stage: current, code: error.code ?? error.name };
	} finally {
		if (child && !result.exit) {
			child.stdin.end();
			for (const signal of ['SIGTERM', 'SIGKILL']) {
				try {
					if (process.platform !== 'win32' && child.pid) { process.kill(-child.pid, signal); }
					else { child.kill(signal); }
				} catch { /* process already stopped */ }
				await bounded(closed, 1500).catch(() => {});
				if (result.exit) { break; }
			}
		}
		if (result.failure) {
			result.failure.hint = diagnostics.match(/\b(?:EPERM|EACCES|ENOENT|EADDRINUSE|ERR_MODULE_NOT_FOUND|Operation not permitted|No such image|image not known|Cannot connect)\b/i)?.[0];
		}
		if (cleanup) {
			try { await cleanup(result); }
			catch {
				result.status = 'failed';
				result.failure ??= { stage: 'containerRemoval' };
			}
		}
		await rm(root, { recursive: true, force: true });
	}
	return result;
}

async function native() {
	const unsupported = reason => ({ kind: 'native', status: 'unsupported', reason });
	if (!['darwin', 'linux'].includes(process.platform)) { return unsupported('no-mcp-stdio-sandbox-on-platform'); }
	if (!await canAccess(cli, constants.R_OK)) { return unsupported('missing-sandbox-runtime'); }
	if (!await canAccess(rg, constants.X_OK)) { return unsupported('missing-bundled-ripgrep'); }
	for (const name of process.platform === 'darwin' ? ['sandbox-exec'] : ['bwrap', 'socat']) {
		if (!await executable(name)) { return unsupported('missing-' + name); }
	}
	const version = JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8')).version;
	const result = await exercise('native', async ({ root, cwd, readonly, env }) => {
		const settings = join(root, 'settings.json');
		await writeFile(settings, JSON.stringify({
			network: { allowedDomains: [], deniedDomains: [] },
			filesystem: { allowWrite: ['~/.npm', cwd], denyWrite: [readonly], denyRead: [] }
		}));
		// McpSandboxService quotes each argument before the runtime joins them into a shell command.
		const quote = value => `'${value.replaceAll(`'`, `'\\''`)}'`;
		return {
			file: process.execPath, args: [cli, '--settings', settings, '--', quote(process.execPath), quote('server.mjs')],
			env: { ...env, SRT_DEBUG: 'true', NODE_USE_ENV_PROXY: '1', ELECTRON_RUN_AS_NODE: '1' }
		};
	});
	return { ...result, runtimeVersion: version };
}

async function container(file) {
	const unsupported = reason => ({ kind: 'container', status: 'unsupported', reason });
	if (!file) { return unsupported('engine-not-found'); }
	if (process.platform === 'win32') { return unsupported('requires-unix-engine'); }
	const endpoint = socket ?? (engine === 'docker' ? '/var/run/docker.sock' : undefined);
	if (endpoint && !await stat(endpoint).then(entry => entry.isSocket(), () => false)) { return unsupported('no-local-socket'); }
	if (!endpoint && process.platform !== 'linux') { return unsupported('specify-local-podman-socket'); }
	return exercise('container', async ({ cwd, env }) => {
		const label = 'studio.a5=' + randomUUID();
		const flags = endpoint ? [engine === 'docker' ? '--host' : '--url', 'unix://' + endpoint] : ['--remote=false'];
		// A rootless local Podman process needs the user's existing image store, never a remote connection.
		if (!endpoint) {
			for (const key of ['HOME', 'XDG_RUNTIME_DIR', 'XDG_DATA_HOME']) {
				if (process.env[key]) { env[key] = process.env[key]; }
			}
		}
		assert.ok(!cwd.includes(','));
		return {
			file, env,
			args: [...flags, 'run', '--rm', '--label', label, '--pull=never', '--network=none', '--read-only',
				'--cap-drop=ALL', '--security-opt=no-new-privileges', '--mount', 'type=bind,source=' + cwd + ',target=/a5,readonly',
				'--workdir=/a5', '--entrypoint=node', '-i', image, 'server.mjs'],
			async cleanup(result) {
				const run = async (...args) => (await promisify(execFile)(file, [...flags, ...args], { env, timeout: 5000 })).stdout.trim();
				// Some engines remove their cidfile with --rm. Only inspect our private, per-run label.
				for (let i = 0; i < 10; i++) {
					const id = await run('ps', '-aq', '--no-trunc', '--filter=label=' + label);
					if (!id) {
						result.containerAbsent = true;
						return;
					}
					assert.match(id, /^[0-9a-f]{64}$/);
					if (result.status === 'failed' || i === 8) {
						result.status = 'failed';
						result.failure ??= { stage: 'containerRemoval' };
						await run('rm', '-f', id).catch(() => {});
					}
					await delay(200);
				}
				assert.fail('Container still present');
			}
		};
	});
}

const report = { platform: process.platform, arch: process.arch, node: process.version, desktopVerified: false, native: await native(), engines: {} };
if (report.native.status === 'unsupported') {
	report.comparison = process.allowedNodeEnvironmentFlags.has('--permission')
		? await exercise('node-permissions-only', ({ cwd, env }) => ({
			file: process.execPath, args: ['--permission', '--allow-fs-read=' + cwd, 'server.mjs'], env
		})) : { kind: 'node-permissions-only', status: 'unsupported', reason: 'node-permission-flag-unavailable' };
}
for (const name of ['docker', 'podman']) {
	const file = await executable(name, (process.env.PATH ?? '').split(delimiter).filter(isAbsolute));
	report.engines[name] = { onPath: !!file, ...(name === engine ? await container(file) : { status: 'not-requested' }) };
}
const json = JSON.stringify(report, null, 2) + '\n';
await mkdir(output, { recursive: true });
await writeFile(join(output, 'isolation-report.json'), json);
process.stdout.write(json);
if (report.native.status !== 'passed' || (engine && report.engines[engine].status !== 'passed')) {
	process.exitCode = 1;
}
