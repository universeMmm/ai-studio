/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { access, writeFile, unlink } from 'fs/promises';
import { join, win32 } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { WindowsMxcTerminalSandboxRuntime } from '../../sandbox/common/terminalSandboxMxcRuntime.js';
import type { WindowsSandboxLaunch, WindowsSandboxVersion } from '../common/commandSandbox.js';
import { windowsCommandConfig } from '../common/windowsCommandSandbox.js';
import { runAICommand } from './commandRunner.js';

const isDirectoryOrChild = (root: string, candidate: string) => {
	const path = win32.relative(root, candidate);
	return !path || !win32.isAbsolute(path) && path !== '..' && !path.startsWith('..\\');
};

/** An interactive terminal's AppData, history, global temp and profile
 * permissions must not become implicit grants for a model command. */
export function windowsCommandPaths(paths: readonly string[], pathValue: string, systemRoot: string, excluded: readonly string[]) {
	const key = (path: string) => win32.normalize(path).replace(/\\+$/, '').toLowerCase();
	const tools = pathValue.split(';').filter(path => /^[a-z]:[\\/]/i.test(path) && !/["\r\n]/.test(path))
		.map(path => win32.normalize(path))
		.filter(path => key(path) !== key(win32.parse(path).root) && !excluded.some(root => root && (isDirectoryOrChild(root, path) || isDirectoryOrChild(path, root))));
	const keys = new Set(tools.map(key));
	const readonlyPaths = paths.filter(path => keys.has(key(path)) && !isDirectoryOrChild(systemRoot, path));
	return { tools: [...new Set(tools)], readonlyPaths: [...new Set(readonlyPaths)] };
}

async function exists(path: string) {
	try { await access(path); return true; } catch { return false; }
}

/** A Windows build number alone does not establish a usable process
 * container. Start only a fixed marker in a private scratch directory.
 * Never run the requested command or grant workspace access in this step. */
export async function probeWindowsCommand(appRoot: string, shell: string, tempDir: string, env: string[], systemRoot: string): Promise<WindowsSandboxLaunch> {
	const runtime = new WindowsMxcTerminalSandboxRuntime();
	const runner = runtime.getExecutablePath(appRoot, process.arch);
	if (!await exists(runner) || !await exists(shell)) { return { ready: false, reason: 'missing' }; }
	try {
		const { getPlatformSupport } = await import('@microsoft/mxc-sdk');
		const support = getPlatformSupport();
		if (!support.isSupported || !support.availableMethods.includes('processcontainer')) { return { ready: false, reason: 'unsupported' }; }
	} catch { return { ready: false, reason: 'missing' }; }
	const version: WindowsSandboxVersion = await exists(join(systemRoot, 'System32', 'processmodel.dll')) ? '0.5.0-alpha' : '0.4.0-alpha';
	const marker = generateUuid();
	const settings = join(tempDir, 'check-' + generateUuid() + '.json');
	const scratch = URI.file(tempDir);
	const config = windowsCommandConfig(runtime.createConfig({
		command: `[Console]::Out.Write('${marker}')`, cwd: scratch, tempDir: scratch, allowNetwork: false, env,
		networkDomains: { allowedDomains: [], deniedDomains: [] }, allowWritePaths: [tempDir], allowReadPaths: [], denyReadPaths: [],
	}), shell, version);
	try {
		await writeFile(settings, JSON.stringify(config), { flag: 'wx' });
		const result = await runAICommand({ command: runner, args: [settings], cwd: tempDir, timeout: 10000, maxBuffer: 2048 }, new AbortController().signal);
		if (result.exitCode === 0 && result.stdout.trim() === marker && !result.stdoutTruncated) { return { ready: true, version }; }
		return { ready: false, reason: 'launch', version, code: /\b0x[0-9a-f]{8}\b/i.exec(result.stderr)?.[0] };
	} catch {
		return { ready: false, reason: 'launch', version };
	} finally {
		await unlink(settings).catch(() => {});
	}
}
