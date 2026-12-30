/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { lstat, realpath } from 'fs/promises';
import { basename, dirname, join } from '../../../base/common/path.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { isWindowsFileRelative, isWindowsFileRoot, sameWindowsFilePath } from '../common/windowsFilePath.js';
import { isNativeAIFileAvailable } from './nativeFile.js';

/** Git for Windows uses forward slashes in administrative pointers and
 * porcelain output. Do not resolve dot segments, aliases or UNC roots. */
export function windowsGitPath(value: string): string | undefined {
	const path = value.replaceAll('/', '\\');
	return isWindowsFileRoot(path) ? path[0].toLowerCase() + path.slice(1) : undefined;
}

export function sameCheckoutPath(path: string, other: string): boolean {
	return process.platform === 'win32' ? sameWindowsFilePath(path, other) : path === other;
}

export class WindowsGitError extends Error {
	constructor(readonly reason: 'unsupported' | 'unsafe' | 'changed' | 'cancelled' | 'permission' | 'notRepository') { super(reason); }
}

/** Never search the project directory or an inherited PATH for Git. */
export async function windowsGitInstallation() {
	const base = process.env.ProgramFiles;
	const system = process.env.SystemRoot;
	if (process.platform !== 'win32' || process.arch !== 'x64' || !base || !system || !isWindowsFileRoot(base) || !isWindowsFileRoot(system)) {
		throw new WindowsGitError('unsupported');
	}
	const git = join(base, 'Git', 'cmd', 'git.exe');
	if (!(await lstat(git).catch(() => undefined))?.isFile() || !sameWindowsFilePath(git, await realpath(git))) {
		throw new WindowsGitError('unsupported');
	}
	return { git, env: { SystemRoot: system, WINDIR: system, PATH: dirname(git) + ';' + join(system, 'System32') } };
}

export interface WindowsGitDirectory {
	readonly root: string;
	readonly relative: string;
	readonly reserve?: boolean;
}

/** The source registration comes only from a revalidated main-process record. */
export function windowsGitDirectories(root: string, linked?: { admin: string; common: string }): WindowsGitDirectory[] {
	if (!linked) { return [{ root, relative: 'repository' }]; }
	const name = basename(linked.admin);
	if (basename(linked.common) !== '.git' || !isWindowsFileRelative(name) || isSensitiveFile(name)
		|| join(linked.common, 'worktrees', name) !== linked.admin) { throw new WindowsGitError('unsafe'); }
	return [{ root, relative: 'workspace' }, { root: dirname(linked.common), relative: 'worktrees/' + name }];
}

/** Pin each directory component on local NTFS, with delete sharing denied.
 * The helper checks the owner and discretionary access list on .git. Its
 * response contains only two fixed lines. It cannot return repository data.
 * Unexpected process exit or lost scope invalidates the entire observation. */
export async function withWindowsGitDirectories<T>(entries: readonly WindowsGitDirectory[], helper: string | undefined,
	signal: AbortSignal, use: (signal: AbortSignal) => Promise<T>): Promise<T> {
	if (process.platform !== 'win32' || !entries.length) { return use(signal); }
	if (!helper || !await isNativeAIFileAvailable(helper)) { throw new WindowsGitError('unsupported'); }
	if (signal.aborted) { throw new WindowsGitError('cancelled'); }
	const [{ root, relative, reserve }, ...nested] = entries;
	if (!isWindowsFileRoot(root) || root.length <= 3 || isSensitiveFile(root) || !isWindowsFileRelative(relative)
		|| reserve && (!/^[^/]+-studio-[a-f0-9]{8}$/.test(relative) || isSensitiveFile(relative))
		|| Buffer.byteLength(root) > 4096 || Buffer.byteLength(relative) > 4096) { throw new WindowsGitError('unsafe'); }
	const child = spawn(helper, [reserve ? 'reserveGitCheckout' : 'holdGitDirectory', String(Buffer.byteLength(root)), String(Buffer.byteLength(relative)), '0', '0', '-', '-', 'v1'],
		{ env: {}, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
	const guard = new AbortController();
	const stop = () => { guard.abort(); child.kill(); };
	const active = AbortSignal.any([signal, guard.signal]);
	let output = '';
	let releasing = false;
	let ready!: (held: boolean) => void;
	const held = new Promise<boolean>(resolve => { ready = resolve; });
	const closed = new Promise<boolean>(resolve => {
		child.once('close', code => {
			if (!releasing) { guard.abort(); }
			ready(false);
			resolve(code === 0 && output === 'held\nreleased\n' && !active.aborted);
		});
	});
	child.once('error', stop);
	child.stdin.on('error', stop);
	child.stdout.on('error', stop);
	child.stdout.on('data', (data: Buffer) => {
		output += data.toString('ascii');
		if (output.length > 64) { stop(); }
		else if (output === 'held\n') { ready(true); }
		else if (output.includes('\n') && !releasing && !output.startsWith('err ')) { stop(); }
	});
	signal.addEventListener('abort', stop, { once: true });
	const timer = setTimeout(stop, 35_000);
	try {
		child.stdin.write(root + relative);
		if (!await held || active.aborted) {
			throw new WindowsGitError(signal.aborted ? 'cancelled' : output.startsWith('err notFound ') ? 'notRepository'
				: output.startsWith('err unsupported ') ? 'unsupported' : output.startsWith('err io ') ? 'permission' : 'unsafe');
		}
		const result = await withWindowsGitDirectories(nested, helper, active, use);
		releasing = true;
		child.stdin.end('!');
		if (!await closed) { throw new WindowsGitError(signal.aborted ? 'cancelled' : 'changed'); }
		return result;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', stop);
		if (!releasing) { stop(); }
		await closed;
	}
}
