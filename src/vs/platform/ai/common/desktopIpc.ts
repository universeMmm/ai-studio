/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export interface AIStudioIpcRenderer {
	invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>;
}

export interface AIStudioEventIpc extends AIStudioIpcRenderer {
	send(channel: string, ...args: unknown[]): void;
	on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
	removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
}

export function getAIStudioEventIpc(): AIStudioEventIpc | undefined {
	const ipc = getAIStudioIpcRenderer() as Partial<AIStudioEventIpc> | undefined;
	return ipc?.invoke && ipc.send && ipc.on && ipc.removeListener ? ipc as AIStudioEventIpc : undefined;
}

export interface AIStudioCommandResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	stdoutTruncated?: boolean;
}

/** Access the optional bridge supplied by the desktop preload. */
export function getAIStudioIpcRenderer(): AIStudioIpcRenderer | undefined {
	return (globalThis as typeof globalThis & { vscode?: { ipcRenderer?: AIStudioIpcRenderer } }).vscode?.ipcRenderer;
}
