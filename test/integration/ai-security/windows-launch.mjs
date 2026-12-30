/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A rejected startup needs diagnostics independent of the model's command,
 * the checkout and the user profile. Each probe uses a new capability with
 * exactly one scratch grant. Results can never fulfill an acceptance check. */
export async function diagnoseWindowsLaunch(context) {
	if (process.platform !== 'win32' || context.windowsLaunch?.reason !== 'launch') { return; }
	const runner = join(context.appRoot, 'node_modules', '@microsoft', 'mxc-sdk', 'bin', process.arch, 'wxc-exec.exe');
	const version = context.windowsLaunch.version;
	const root = process.env.SystemRoot;
	const interpreter = join(root, 'System32', 'cmd.exe');
	const scratch = await mkdtemp(join(tmpdir(), 'mxc-check-'));
	const result = {};
	try {
		for (const [name, shell, cwd, pipe, minimal] of [
			['interpreter', interpreter, scratch, false, false],
			['pipe', interpreter, scratch, true, false],
			['defaultDirectory', interpreter, undefined, true, false],
			['minimal', interpreter, scratch, true, true],
			['powershell', context.shell, scratch, true, true],
		]) {
			const marker = randomUUID();
			const containerId = 'ai-studio-' + randomUUID();
			const commandLine = (/\s/.test(shell) ? '"' + shell + '"' : shell) + (shell === interpreter
				? ' /d /c echo ' + marker : ' -NoProfile -NonInteractive -Command "Write-Output ' + marker + '"');
			const container = { name: containerId, leastPrivilege: false, capabilities: [] };
			const file = join(scratch, name + '.json');
			const env = { SystemRoot: root, WINDIR: root, PATH: join(root, 'System32'), TEMP: scratch, TMP: scratch };
			const config = {
				version, containerId, containment: 'process', lifecycle: { destroyOnExit: true, preservePolicy: false },
				process: { commandLine, cwd, env: Object.entries(env).map(([k, v]) => k + '=' + v), timeout: 5000 },
				filesystem: { readwritePaths: [scratch], readonlyPaths: [], deniedPaths: [] },
				network: { defaultPolicy: 'block', enforcementMode: 'capabilities' },
				ui: { disable: true, clipboard: 'none', injection: false },
				...(!minimal && (version === '0.4.0-alpha' ? { appContainer: container } : { processContainer: container })),
			};
			await writeFile(file, JSON.stringify(config), { flag: 'wx' });
			const launch = spawnSync(runner, [file], { cwd: scratch, env, shell: false, encoding: 'utf8', timeout: 10000,
				windowsHide: true, stdio: [pipe ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
			result[name] = { exitCode: launch.status, marker: launch.stdout?.trim() === marker, code: launch.error?.code ?? /\b0x[0-9a-f]{8}\b/i.exec(launch.stderr)?.[0] };
		}
	} finally { await rm(scratch, { recursive: true, force: true, maxRetries: 10 }); }
	return result;
}
