/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeBase64, VSBuffer } from '../../../base/common/buffer.js';
import { Event } from '../../../base/common/event.js';
import { OperatingSystem } from '../../../base/common/platform.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { localize } from '../../../nls.js';
import type { IFileService } from '../../files/common/files.js';
import type { ILogService } from '../../log/common/log.js';
import { AgentSandboxSettingId } from '../../sandbox/common/settings.js';
import { TerminalSandboxEngine } from '../../sandbox/common/terminalSandboxEngine.js';
import { WindowsMxcTerminalSandboxRuntime } from '../../sandbox/common/terminalSandboxMxcRuntime.js';
import type { AICommandSandboxContext } from '../common/commandSandbox.js';
import { getAIStudioIpcRenderer } from '../common/desktopIpc.js';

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
	// MXC currently exposes network-enabled setup; retain a block-by-default network policy.
	const createWindowsConfig = runtime.createConfig.bind(runtime);
	const containerId = 'ai-studio-' + generateUuid();
	runtime.createConfig = options => {
		// MXC launches an executable, not a shell expression. Encode the script as UTF-16LE
		// so quotes and metacharacters remain inside the sandboxed PowerShell process.
		const bytes = new Uint8Array(options.command.length * 2);
		const view = new DataView(bytes.buffer);
		for (let i = 0; i < options.command.length; i++) { view.setUint16(i * 2, options.command.charCodeAt(i), true); }
		// Pass the system executable as the first token, without introducing
		// literal quote characters for a path that needs no escaping.
		const executable = /\s/.test(context.shell) ? `"${context.shell}"` : context.shell;
		const commandLine = `${executable} -NoProfile -NonInteractive -EncodedCommand ${encodeBase64(VSBuffer.wrap(bytes))}`;
		// Match the process policy produced by our pinned MXC SDK for
		// Windows. The legacy 0.4 terminal config can pass its OS check but
		// fail to create even a system process on build 26100. No network
		// capability, interactive desktop or uncontained retry is permitted.
		const config = createWindowsConfig({ ...options, command: commandLine, allowNetwork: false });
		return {
			...config, version: '0.5.0-alpha', containerId,
			processContainer: {
				name: containerId, leastPrivilege: false, capabilities: [],
				ui: { isolation: 'container', desktopSystemControl: false, systemSettings: 'none', ime: false },
			},
			network: { defaultPolicy: 'block', enforcementMode: 'capabilities' },
			ui: { ...config.ui, disable: true },
		};
	};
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
