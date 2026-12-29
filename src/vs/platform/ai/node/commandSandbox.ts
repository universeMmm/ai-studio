/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mkdtemp, realpath, chmod, rmdir } from 'fs/promises';
import { dirname, join, win32 } from '../../../base/common/path.js';
import { OS, isLinux, isWindows } from '../../../base/common/platform.js';
import { SandboxHelperService } from '../../sandbox/node/sandboxHelper.js';
import type { AICommandSandboxContext } from '../common/commandSandbox.js';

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
	// The terminal helper may discover pwsh even when Studio starts Windows
	// PowerShell. Match PSHOME to the executable we actually launch. Never
	// import the SDK's interactive drive root or history write grants.
	const readonlyPaths = windowsPolicy?.readonlyPaths.filter(path => win32.isAbsolute(path) && win32.normalize(path) !== win32.parse(path).root);
	if (readonlyPaths) { readonlyPaths.push(dirname(shell)); }
	const env = windowsEnvironment?.filter(entry => /^PATH=/i.test(entry));
	env?.push('PSHOME=' + dirname(shell), 'SystemRoot=' + systemRoot, 'WINDIR=' + systemRoot, 'TEMP=' + tempDir, 'TMP=' + tempDir);
	return {
		appRoot, execPath: process.execPath, userHome, tempDir, os: OS, arch: process.arch,
		shell,
		dependencies,
		// Tools may be read, but only the workspace and this command's temp directory are writable.
		windowsPolicy: readonlyPaths && { readonlyPaths: [...new Set(readonlyPaths)], readwritePaths: [] },
		windowsEnvironment: env,
	};
}
