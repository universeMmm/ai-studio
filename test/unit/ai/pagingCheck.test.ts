/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { OperatingSystem } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { fixedCheckCommand, pagingRunCommand, runPagingCheck, runTurnCheck, turnCheckCommand } from '../../../src/vs/platform/ai/browser/pagingCheck.js';
import type { AICommandSandboxContext } from '../../../src/vs/platform/ai/common/commandSandbox.js';
import type { AIStudioCommandResult, AIStudioIpcRenderer } from '../../../src/vs/platform/ai/common/desktopIpc.js';
import { pagingComparison } from '../../../src/vs/platform/ai/common/pagingComparison.js';
import type { AICommandOptions } from '../../../src/vs/platform/ai/node/commandRunner.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../src/vs/platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

function tap(failures: number, version = 'v22.23.2'): string {
	const lines = [version, 'TAP version 13'];
	for (let i = 1; i <= 3; i++) {
		lines.push('# Subtest: case-' + i, (i <= failures ? 'not ' : '') + 'ok ' + i + ' - case-' + i,
			'  ---', '  duration_ms: 0.81', '  type: \'test\'');
		if (i <= failures) {
			lines.push('  location: \'/private/example/test/page.test.mjs:' + (4 + i) + ':1\'', '  failureType: \'testCodeFailure\'',
				'  error: |-', '    local-only diagnostic', '  stack: |-', '    at /private/example/test/page.test.mjs');
		}
		lines.push('  ...');
	}
	lines.push('1..3', '# tests 3', '# suites 0', '# pass ' + (3 - failures), '# fail ' + failures, '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 32.8', '');
	return lines.join('\n');
}

suite('Sandboxed paging case checks', () => {
	const globals = globalThis as typeof globalThis & { vscode?: { ipcRenderer?: AIStudioIpcRenderer } };
	const log = new NullLogService();
	const root = URI.file('/isolated/A'), sibling = URI.file('/isolated/B');
	const context: AICommandSandboxContext = {
		appRoot: '/app', execPath: '/app/node', userHome: '/home', tempDir: '/tmp/paging', os: OperatingSystem.Macintosh, arch: 'arm64', shell: '/bin/sh',
	};
	let previous: typeof globals.vscode;
	let files: FileService;
	let provider: InMemoryFileSystemProvider;
	let abort: AbortController;
	let calls: AICommandOptions[];
	let cancelled: unknown[];
	let execute: (options: AICommandOptions) => Promise<AIStudioCommandResult>;
	const run = () => runPagingCheck(root.fsPath, [sibling], files, log, abort.signal);

	setup(async () => {
		previous = globals.vscode;
		abort = new AbortController();
		calls = [];
		cancelled = [];
		files = new FileService(log);
		provider = new InMemoryFileSystemProvider();
		files.registerProvider('file', provider);
		files.realpath = async uri => uri;
		await files.createFolder(root);
		execute = async () => ({ stdout: tap(0), stderr: '', exitCode: 0 });
		globals.vscode = { ipcRenderer: { invoke: async <T>(channel: string, data?: unknown) => {
			if (channel === 'vscode:ai-studio:sandboxContext') { return context as T; }
			if (channel === 'vscode:ai-studio:cancelExec') { cancelled.push(data); return undefined as T; }
			assert.equal(channel, 'vscode:ai-studio:exec');
			calls.push(data as AICommandOptions);
			return await execute(data as AICommandOptions) as T;
		} } };
	});

	teardown(() => {
		globals.vscode = previous;
		files.dispose();
		provider.dispose();
	});

	test('Windows PowerShell 5.1 gets no chain operator and propagates the node exit status', () => {
		assert.equal(fixedCheckCommand(true, true), 'node --version; if ($LASTEXITCODE -ne 0) { exit 1 }; node --test --test-reporter=tap; exit $LASTEXITCODE');
		assert.equal(fixedCheckCommand(false, true), 'node --version; if ($LASTEXITCODE -ne 0) { exit 1 }; node --test --test-reporter=tap test/page.test.mjs; exit $LASTEXITCODE');
	});

	test('dispatches only the fixed test command in a read-only sandbox without network or sibling access', async () => {
		let config: { network: { allowedDomains: string[] }; filesystem: { allowRead: string[]; denyRead: string[]; denyWrite: string[] } } | undefined;
		execute = async options => {
			config = JSON.parse((await files.readFile(URI.file(options.sandboxConfig!))).value.toString());
			return { stdout: tap(2), stderr: '', exitCode: 1 };
		};
		const result = await run();
		assert.equal(result.status, 'completed');
		assert.equal(calls.length, 1);
		const { args, command, shell, cwd, timeout, maxBuffer, requireUtf8 } = calls[0];
		assert.equal(command, context.shell);
		assert.equal(fixedCheckCommand(false, false), 'node --version && node --test --test-reporter=tap test/page.test.mjs');
		assert.ok(args?.[1].includes('sandbox-runtime') && args[1].includes(pagingRunCommand));
		assert.equal(cwd, root.fsPath);
		assert.equal(shell, false);
		assert.ok(timeout && timeout <= 15000 && maxBuffer && maxBuffer <= 32768 && requireUtf8);
		assert.deepEqual(config?.network.allowedDomains, []);
		assert.ok(config?.filesystem.allowRead.includes(root.fsPath));
		assert.ok(config?.filesystem.denyRead.includes(sibling.fsPath));
		assert.ok(config?.filesystem.denyWrite.includes(root.fsPath));
		assert.equal(await files.exists(URI.file(context.tempDir)), false);
	});

	test('runs the fixed project command and exposes only stable local case IDs and short labels', async () => {
		const project = () => runTurnCheck(root.fsPath, [sibling], files, log, abort.signal);
		const report = (failures: number) => tap(failures).replaceAll('case-1', '拒绝空选区').replaceAll('case-2', 'page 2').replaceAll('case-3', 'page 3');
		execute = async () => ({ stdout: report(2), stderr: '', exitCode: 1 });
		const first = await project();
		assert.ok(first.status === 'completed');
		assert.equal(fixedCheckCommand(true, false), 'node --version && node --test --test-reporter=tap');
		assert.ok(calls[0].args?.[1].includes(turnCheckCommand));
		assert.deepEqual(first.failed.map(key => first.names?.[key]), ['拒绝空选区', 'page 2']);
		assert.match(first.passed[0], /^[0-9a-f]{64}$/);
		assert.doesNotMatch(first.output, /diagnostic|private/);
		execute = async () => ({ stdout: report(0), stderr: '', exitCode: 0 });
		const next = await project();
		assert.ok(next.status === 'completed');
		assert.deepEqual(next.names, first.names);
		assert.deepEqual(next.passed, [...first.failed, ...first.passed]);
		for (const label of ['page 3', 'skip # SKIP', '../pass', 'a\nb', 'C:\\fixture', 'A'.repeat(121)]) {
			execute = async () => ({ stdout: report(0).replaceAll('page 2', label), stderr: '', exitCode: 0 });
			assert.equal((await project()).status, 'notRun', label);
		}
	});

	test('verifies failed and passing reports while dropping diagnostics and absolute paths', async () => {
		const environments = new Set<string>();
		for (const [failures, sample] of [[2, 'original-A'], [1, 'verify-A'], [0, 'verify-B']] as const) {
			const exitCode = failures ? 1 : 0;
			execute = async () => ({ stdout: tap(failures).replaceAll('\n', '\r\n'), stderr: '', exitCode });
			const result = await run();
			assert.equal(result.status, 'completed');
			assert.deepEqual(result.failed, Object.keys(pagingComparison.cases).slice(0, failures));
			assert.deepEqual(result.passed, Object.keys(pagingComparison.cases).slice(failures));
			assert.equal(result.exitCode, exitCode);
			assert.equal(result.output, 'v22.23.2\n' + pagingComparison.output[sample].split('\n').slice(1).join('\n'));
			assert.match(result.environment, /^[a-f0-9]{64}$/);
			environments.add(result.environment);
		}
		assert.equal(environments.size, 1);
		assert.equal(new Set(calls.map(call => call.requestId)).size, 3);
	});

	test('uses the actual Node CLI version in the environment and the displayed excerpt', async () => {
		const original = await run();
		assert.equal(original.status, 'completed');
		execute = async () => ({ stdout: tap(0, 'v24.0.0'), stderr: '', exitCode: 0 });
		const changed = await run();
		assert.equal(changed.status, 'completed');
		assert.notEqual(changed.environment, original.environment);
		assert.equal(changed.output.split('\n')[0], 'v24.0.0');
	});

	test('requires one exact release version before the TAP header', async () => {
		const invalid = ['', '22.23.2', 'v22.23', 'v022.23.2', 'v22.023.2', 'v22.23.2 extra', 'v22.23.2\nv24.0.0', 'v22.23.2\u202e'];
		for (const stdout of [tap(0).slice('v22.23.2\n'.length), ...invalid.map(version => tap(0, version))]) {
			execute = async () => ({ stdout, stderr: '', exitCode: 0 });
			assert.deepEqual(await run(), { status: 'notRun', reason: 'other' });
		}
	});

	test('rejects duplicate, missing, skipped, extra and inconsistent case records, and forged control lines', async () => {
		const report = tap(1);
		const malformed = [
			report.replaceAll('case-2', 'case-1'), report.replace('ok 2', 'ok 3'), report.replace('# Subtest: case-3\n', ''),
			report.replace('ok 2 - case-2', 'ok 2 - case-2 # SKIP'), report.replace('# todo 0', '# todo 1'),
			report.replace('1..3', '1..2'), report.replace('# pass 2', '# pass 3'), report.replace('# cancelled 0', '# cancelled 1'),
			report.replace('local-only diagnostic', '# fail 0'), report.replace('local-only diagnostic', 'ok 1 - case-1'),
			report.replace('local-only diagnostic', '\u001b[2J'), report.replace('  ...', '  ...\n# unexpected'),
			report + tap(0), report + 'ok 4 - case-4\n', report.slice(0, -4), 'x'.repeat(32769),
		];
		for (const stdout of malformed) {
			execute = async () => ({ stdout, stderr: '', exitCode: 1 });
			assert.equal((await run()).status, 'notRun');
		}
		assert.equal(calls.length, malformed.length);
	});

	test('does not infer success from a partial stream, nonempty stderr or a different exit status', async () => {
		for (const change of [{ exitCode: -1 }, { exitCode: 1 }, { stdoutTruncated: true }, { stderr: 'unexpected' }]) {
			execute = async () => ({ stdout: tap(0), stderr: '', exitCode: 0, ...change });
			assert.deepEqual(await run(), { status: 'notRun', reason: 'other' });
		}
	});

	test('cancels only the in-flight process and waits for it to settle before returning', async () => {
		const done = Promise.withResolvers<AIStudioCommandResult>();
		const started = Promise.withResolvers<void>();
		execute = () => { started.resolve(); return done.promise; };
		let settled = false;
		const pending = run().finally(() => { settled = true; });
		await Promise.race([started.promise, pending]);
		assert.equal(settled, false);
		abort.abort();
		assert.ok(calls[0].requestId);
		assert.deepEqual(cancelled, [calls[0].requestId]);
		assert.equal(settled, false);
		done.resolve({ stdout: tap(0), stderr: '', exitCode: 0 });
		assert.deepEqual(await pending, { status: 'notRun', reason: 'cancelled' });
		assert.deepEqual(await run(), { status: 'notRun', reason: 'cancelled' });
		assert.equal(calls.length, 1);
	});

	test('sandbox setup failure never dispatches or retries unsandboxed', async () => {
		const channels: string[] = [];
		globals.vscode = { ipcRenderer: { invoke: async (channel: string) => { channels.push(channel); throw new Error('unavailable'); } } };
		assert.deepEqual(await run(), { status: 'notRun', reason: 'sandbox' });
		assert.deepEqual(channels, ['vscode:ai-studio:sandboxContext']);
		globals.vscode = undefined;
		assert.deepEqual(await run(), { status: 'notRun', reason: 'unavailable' });
	});
});
