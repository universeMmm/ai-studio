/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../base/common/event.js';
import { OperatingSystem } from '../../../base/common/platform.js';
import { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import type { IFileService } from '../../files/common/files.js';
import type { ILogService } from '../../log/common/log.js';
import { AgentSandboxSettingId } from '../../sandbox/common/settings.js';
import { TerminalSandboxEngine } from '../../sandbox/common/terminalSandboxEngine.js';
import { WindowsMxcTerminalSandboxRuntime } from '../../sandbox/common/terminalSandboxMxcRuntime.js';
import type { AICommandSandboxContext } from '../common/commandSandbox.js';
import { getAIStudioIpcRenderer } from '../common/desktopIpc.js';
import { windowsCommandConfig } from '../common/windowsCommandSandbox.js';

/** Only emitted before handing a command to the runner. Never infer this from stderr. */
export class CommandSandboxUnavailableError extends Error { }

/** Every invocation owns a config and temp directory, including concurrent child agents. */
export async function withAICommandSandbox<T>(command: string, cwd: string, roots: readonly URI[], files: IFileService, log: ILogService, signal: AbortSignal | undefined, readOnly: boolean,
	run: (executable: string, args: string[], sandboxConfig?: string) => Promise<T>, otherProjects: readonly URI[] = []): Promise<T> {
	const ipc = getAIStudioIpcRenderer();
	if (!ipc) { throw new CommandSandboxUnavailableError(localize('studio.sandbox.desktop', '命令沙箱需要桌面进程')); }
	const context = await ipc.invoke<AICommandSandboxContext>('vscode:ai-studio:sandboxContext').catch(() => {
		signal?.throwIfAborted();
		throw new CommandSandboxUnavailableError(localize('studio.sandbox.context', '无法从桌面进程取得沙箱环境'));
	});
	const temp = URI.file(context.tempDir);
	const windows = context.os === OperatingSystem.Windows;
	const runtime = new WindowsMxcTerminalSandboxRuntime();
	const launch = context.windowsLaunch;
	if (windows && launch?.ready) {
		const create = runtime.createConfig.bind(runtime);
		runtime.createConfig = options => windowsCommandConfig(create({ ...options, allowNetwork: false }), context.shell, launch.version);
	}
	const engine = new TerminalSandboxEngine({
		getOS: async () => context.os,
		getRuntimeInfo: async () => ({ appRoot: context.appRoot, execPath: context.execPath, runAsNode: true, arch: context.arch }),
		getUserHome: async () => URI.file(context.userHome),
		getSandboxTempDir: async () => temp,
		getWorkspaceStorageReadRoot: async () => undefined,
		getWriteRoots: () => readOnly ? [] : roots,
		onDidChangeRoots: Event.None,
		checkSandboxDependencies: async () => context.dependencies,
		getWindowsMxcFilesystemPolicy: async () => context.windowsPolicy,
		getWindowsMxcEnvironment: async () => context.windowsEnvironment,
		getSandboxSetting: <V>(key: string): V | undefined => {
			if (key === AgentSandboxSettingId.AgentSandboxEnabled) { return 'on' as V; }
			if (key === AgentSandboxSettingId.AgentSandboxWindowsEnabled) { return 'allowNetwork' as V; }
			if (key === AgentSandboxSettingId.AgentSandboxAllowUnsandboxedCommands) { return false as V; }
			if ([AgentSandboxSettingId.AgentSandboxLinuxFileSystem, AgentSandboxSettingId.AgentSandboxMacFileSystem, AgentSandboxSettingId.AgentSandboxWindowsFileSystem].includes(key as AgentSandboxSettingId)) {
				const filesystem = {
					allowRead: roots.map(root => root.fsPath),
					...(otherProjects.length && { denyRead: otherProjects.map(root => root.fsPath) }),
					denyWrite: [...(readOnly ? roots : []), ...otherProjects].map(root => root.fsPath),
				};
				return filesystem as V;
			}
			return undefined;
		},
		onDidChangeSandboxSettings: Event.None,
	}, files, log, runtime);
	let dispatched = false;
	try {
		signal?.throwIfAborted();
		if (windows && !launch?.ready) {
			throw new CommandSandboxUnavailableError(launch?.reason === 'unsupported'
				? localize('studio.sandbox.windowsBuild', '此 Windows 版本不支持随附的 MXC 命令沙箱')
				: launch?.reason === 'missing'
					? localize('studio.sandbox.windowsFiles', '找不到 Windows 沙箱运行程序或系统 PowerShell')
					: localize('studio.sandbox.windowsStart', 'Windows 沙箱未能启动隔离的 PowerShell{0}', launch?.code ? ' (' + launch.code + ')' : ''));
		}
		const check = await engine.checkForSandboxingPrereqs();
		if (!check.enabled || check.failedCheck || !check.sandboxConfigPath) {
			throw new CommandSandboxUnavailableError(check.missingDependencies?.length
				? localize('studio.sandbox.dependencies', '命令沙箱缺少 {0}', check.missingDependencies.join('、'))
				: localize('studio.sandbox.config', '命令沙箱配置不可用'));
		}
		const wrapped = await engine.wrapCommand(command, false, windows ? 'powershell.exe' : '/bin/sh', URI.file(cwd));
		if (!wrapped.isSandboxWrapped || wrapped.requiresUnsandboxConfirmation) { throw new CommandSandboxUnavailableError(localize('studio.sandbox.isolation', '无法在沙箱中隔离此命令')); }
		const config = windows ? undefined : await engine.getSandboxConfigPath();
		signal?.throwIfAborted();
		dispatched = true;
		return await run(context.shell, windows ? ['-NoProfile', '-NonInteractive', '-Command', wrapped.command] : ['-c', wrapped.command], config);
	} catch (error) {
		if (dispatched || signal?.aborted || error instanceof CommandSandboxUnavailableError) { throw error; }
		throw new CommandSandboxUnavailableError(localize('studio.sandbox.prepare', '命令沙箱初始化失败'));
	} finally {
		engine.dispose();
		// Also clean up when prerequisite checks fail before the engine initializes its temp directory.
		try { await files.del(temp, { recursive: true, useTrash: false }); }
		catch { log.warn('[AI command sandbox] Could not remove temporary command directory.'); }
	}
}
