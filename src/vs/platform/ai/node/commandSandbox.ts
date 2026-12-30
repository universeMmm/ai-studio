/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mkdtemp, realpath, chmod, rmdir } from 'fs/promises';
import { dirname, join } from '../../../base/common/path.js';
import { OS, isLinux, isWindows } from '../../../base/common/platform.js';
import { SandboxHelperService } from '../../sandbox/node/sandboxHelper.js';
import type { AICommandSandboxContext } from '../common/commandSandbox.js';
import { probeWindowsCommand, windowsCommandPaths } from './windowsCommandSandbox.js';

/** Resolve runtime paths in the main process, never from tool/model parameters. */
export async function createAICommandSandboxContext(appRoot: string, userHome: string, tmpDir: string): Promise<AICommandSandboxContext> {
	const helper = new SandboxHelperService();
	const [dependencies, windowsPolicy, windowsEnvironment] = await Promise.all([
		helper.checkSandboxDependencies(), helper.getWindowsMxcFilesystemPolicy(), helper.getWindowsMxcEnvironment(),
	]);
	// The Linux runtime embeds TMPDIR in a socat address. Quotes, commas
	// and long paths can prevent a private Unix socket from being created.
	// Keep the workspace and user home unchanged, including special names.
	const parent = isLinux ? await realpath(tmpDir) : tmpDir;
	const base = isLinux && (!/^\/[\w./-]+$/.test(parent) || parent.length > 42) ? '/tmp' : parent;
	const created = await mkdtemp(join(base, 'ai-studio-sandbox-'));
	let tempDir: string;
	try {
		tempDir = await realpath(created);
		if (!isWindows) { await chmod(tempDir, 0o700); }
	} catch (error) {
		await rmdir(created).catch(() => {});
		throw error;
	}
	const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
	const shell = isWindows ? join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh';
	const { tools, readonlyPaths } = isWindows ? windowsCommandPaths(windowsPolicy?.readonlyPaths ?? [],
		windowsEnvironment?.find(entry => /^PATH=/i.test(entry))?.slice(5) ?? '', systemRoot,
		[userHome, process.env.USERPROFILE, process.env.APPDATA, process.env.LOCALAPPDATA, process.env.TEMP, process.env.TMP].filter((path): path is string => !!path))
		: { tools: [], readonlyPaths: [] };
	const env = isWindows ? ['PATH=' + tools.join(';'), 'PSHOME=' + dirname(shell), 'SystemRoot=' + systemRoot, 'WINDIR=' + systemRoot, 'TEMP=' + tempDir, 'TMP=' + tempDir] : undefined;
	return {
		appRoot, execPath: process.execPath, userHome, tempDir, os: OS, arch: process.arch,
		shell,
		dependencies,
		// Tools may be read, but only the workspace and this command's temp directory are writable.
		windowsPolicy: isWindows ? { readonlyPaths, readwritePaths: [] } : undefined,
		windowsLaunch: env && await probeWindowsCommand(appRoot, shell, tempDir, env, systemRoot),
		windowsEnvironment: env,
	};
}
