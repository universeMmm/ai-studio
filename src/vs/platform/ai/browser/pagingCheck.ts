/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute } from '../../../base/common/path.js';
import { arch, platform } from '../../../base/common/process.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import type { IFileService } from '../../files/common/files.js';
import type { ILogService } from '../../log/common/log.js';
import type { AttemptNotRunReason } from '../common/attemptComparison.js';
import { getAIStudioIpcRenderer, type AIStudioCommandResult } from '../common/desktopIpc.js';
import { pagingComparison } from '../common/pagingComparison.js';
import { attemptDigest } from './attemptModel.js';
import { CommandSandboxUnavailableError, withAICommandSandbox } from './commandSandbox.js';

type Completed = { status: 'completed'; exitCode: number; passed: string[]; failed: string[]; output: string; environment: string };
export type PagingCheckResult = Completed | { status: 'notRun'; reason: AttemptNotRunReason };

export const pagingRunCommand = 'node --version && ' + pagingComparison.command;

const cases = Object.keys(pagingComparison.cases);
const limit = 32 * 1024;

/** The fixture has exactly three ordered, flat Node tests. Never treat a
 * partial run, a diagnostic, or a TAP directive as a successful check. */
function parseResult({ stdout, stderr, exitCode, stdoutTruncated }: AIStudioCommandResult) {
	if (exitCode !== 0 && exitCode !== 1 || stdoutTruncated || stderr !== '' || typeof stdout !== 'string' || stdout.length > limit) { return; }
	const lines = stdout.split(/\r?\n/);
	if (lines.some(line => /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(line))) { return; }
	let i = 0;
	const nodeVersion = lines[i++];
	if (!/^v[1-9]\d{0,3}(?:\.(?:0|[1-9]\d{0,3})){2}$/.test(nodeVersion) || lines[i++] !== 'TAP version 13') { return; }
	const passed: string[] = [], failed: string[] = [], output = [nodeVersion];
	for (const [index, id] of cases.entries()) {
		if (lines[i++] !== '# Subtest: ' + id) { return; }
		const result = lines[i++];
		const ok = 'ok ' + (index + 1) + ' - ' + id;
		if (result !== ok && result !== 'not ' + ok) { return; }
		(result === ok ? passed : failed).push(id);
		output.push(result);
		if (lines[i++] !== '  ---' || !/^  duration_ms: \d+(?:\.\d+)?$/.test(lines[i++])) { return; }
		if (lines[i] === '  type: \'test\'') { i++; }
		if (result !== ok) {
			if (!/^  location: '.+:\d+:\d+'$/.test(lines[i++]) || lines[i++] !== '  failureType: \'testCodeFailure\'') { return; }
			// Only failure diagnostics may follow. Discard them entirely, even
			// when they contain code, arbitrary thrown values, or local paths.
			if (!lines[i]?.startsWith('  error:')) { return; }
			while (i < lines.length && lines[i] !== '  ...') {
				const line = lines[i++];
				if (!line.startsWith('  ') || /^\s*(?:#|(?:not )?ok\b|\d+\.\.|Bail out!|TAP version|---|\.\.\.|duration_ms:|failureType:|location:|type:)/.test(line)) { return; }
			}
		}
		if (lines[i++] !== '  ...') { return; }
	}

	if ((failed.length ? 1 : 0) !== exitCode || lines[i++] !== '1..' + cases.length) { return; }
	const total = '# tests ' + cases.length, pass = '# pass ' + passed.length, fail = '# fail ' + failed.length;
	for (const summary of [total, '# suites 0', pass, fail, '# cancelled 0', '# skipped 0', '# todo 0']) {
		if (lines[i++] !== summary) { return; }
	}
	if (!/^# duration_ms \d+(?:\.\d+)?$/.test(lines[i++]) || i !== lines.length - 1 || lines[i] !== '') { return; }
	output.push(total, pass, fail);
	return { nodeVersion, passed, failed, output: output.join('\n') };
}

/** The caller owns approval and the directory grant, and must abort on
 * revocation. Only the fixed, built-in command may enter the sandbox. */
export async function runPagingCheck(cwd: string, otherRoots: readonly URI[], files: IFileService, log: ILogService, signal: AbortSignal): Promise<PagingCheckResult> {
	if (signal.aborted) { return { status: 'notRun', reason: 'cancelled' }; }
	if (!isAbsolute(cwd)) { return { status: 'notRun', reason: 'denied' }; }
	const ipc = getAIStudioIpcRenderer();
	if (!ipc?.invoke) { return { status: 'notRun', reason: 'unavailable' }; }
	try {
		const result = await withAICommandSandbox(pagingRunCommand, cwd, [URI.file(cwd)], files, log, signal, true, async (command, args, sandboxConfig) => {
			signal.throwIfAborted();
			const requestId = generateUuid();
			const cancel = () => { void ipc.invoke('vscode:ai-studio:cancelExec', requestId).catch(() => log.warn('[Paging] Command cancellation failed')); };
			signal.addEventListener('abort', cancel, { once: true });
			try {
				return await ipc.invoke<AIStudioCommandResult>('vscode:ai-studio:exec', {
					command, args, cwd, sandboxConfig, requestId, shell: false, maxBuffer: limit, timeout: 15000, requireUtf8: true,
				});
			} finally { signal.removeEventListener('abort', cancel); }
		}, otherRoots);
		signal.throwIfAborted();
		const parsed = parseResult(result);
		if (!parsed) { return { status: 'notRun', reason: result.exitCode === 127 ? 'unavailable' : 'other' }; }
		// Record the CLI selected by the same sandbox and PATH as the tests.
		const { nodeVersion, ...outcome } = parsed;
		const environment = await attemptDigest({
			platform, arch, nodeVersion, command: pagingRunCommand, sandbox: 'readOnly',
		});
		signal.throwIfAborted();
		return { status: 'completed', ...outcome, exitCode: result.exitCode, environment };
	} catch (error) {
		return { status: 'notRun', reason: signal.aborted ? 'cancelled' : error instanceof CommandSandboxUnavailableError ? 'sandbox' : 'other' };
	}
}
