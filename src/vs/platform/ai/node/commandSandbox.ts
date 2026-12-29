/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mkdtemp, realpath, chmod, rmdir } from 'fs/promises';
import { join } from '../../../base/common/path.js';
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
	return {
		appRoot, execPath: process.execPath, userHome, tempDir, os: OS, arch: process.arch,
		shell: isWindows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/sh',
		dependencies,
		// Tools may be read, but only the workspace and this command's temp directory are writable.
		windowsPolicy: windowsPolicy && { readonlyPaths: windowsPolicy.readonlyPaths, readwritePaths: [] },
		windowsEnvironment,
	};
}
