/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const output = fileURLToPath(new URL('../../.build/ai-file/', import.meta.url));
const source = name => fileURLToPath(new URL(name, import.meta.url));

// Check even pre-built cross-target binaries. Never execute a package to
// identify its architecture. A DLL or a truncated PE header is not a helper.
export async function inspectWindowsHelper(path, arch) {
	if (arch !== 'x64') { throw new Error('Unsupported Windows file helper architecture: ' + arch); }
	const info = await lstat(path);
	const invalid = () => { throw new Error('Invalid Windows AI file helper for ' + arch + ': ' + path); };
	if (!info.isFile() || info.size < 64 || info.size > 32 * 1024 * 1024) { invalid(); }
	const bytes = await readFile(path);
	if (bytes.length !== info.size || bytes.readUInt16LE(0) !== 0x5a4d) { invalid(); }
	const pe = bytes.readUInt32LE(0x3c);
	if (pe < 64 || pe + 24 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664) { invalid(); }
	const count = bytes.readUInt16LE(pe + 6);
	const size = bytes.readUInt16LE(pe + 20);
	const flags = bytes.readUInt16LE(pe + 22);
	const optional = pe + 24;
	const table = optional + size;
	if (!count || count > 96 || size < 112 || table + count * 40 > bytes.length || (flags & 0x2002) !== 2
		|| bytes.readUInt16LE(optional) !== 0x20b || bytes.readUInt16LE(optional + 68) !== 3) { invalid(); }
	const entry = bytes.readUInt32LE(optional + 16);
	let executable = false;
	for (let index = 0; index < count; index++) {
		const section = table + index * 40;
		const address = bytes.readUInt32LE(section + 12);
		const length = bytes.readUInt32LE(section + 16);
		const offset = bytes.readUInt32LE(section + 20);
		if (length && (offset < table + count * 40 || offset + length > bytes.length)) { invalid(); }
		if (entry >= address && entry < address + length && bytes.readUInt32LE(section + 36) & 0x20000000) { executable = true; }
	}
	if (!entry || !executable) { invalid(); }
	return { arch, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function environment(run, host) {
	// Discover a matching VS installation, including standalone Build Tools.
	// Keep the environment output private. Never interpolate a workspace,
	// compiler argument or installation path into a command string.
	const finder = win32.join(host['ProgramFiles(x86)'] || host.ProgramFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
	const found = run(finder, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
		'-property', 'installationPath', '-utf8'], { windowsHide: true, encoding: 'utf8' });
	if (found.error) { throw found.error; }
	const installation = found.stdout.trim();
	if (found.status !== 0 || !win32.isAbsolute(installation)) { throw new Error('Visual Studio C++ Build Tools are required for x64'); }
	const setup = run(win32.join(host.SystemRoot, 'System32', 'cmd.exe'), [
		'/d', '/u', '/v:off', '/c', 'call VsDevCmd.bat -no_logo -arch=x64 -host_arch=x64 >nul && set',
	], {
		cwd: win32.join(installation, 'Common7', 'Tools'), windowsHide: true, windowsVerbatimArguments: true, encoding: 'utf16le',
	});
	if (setup.error) { throw setup.error; }
	if (setup.status !== 0) { throw new Error('Could not initialize the Visual Studio C++ environment'); }
	const env = Object.create(null);
	for (const line of setup.stdout.split(/\r?\n/)) {
		const index = line.indexOf('=');
		if (index > 0) { env[line.slice(0, index).toUpperCase()] = line.slice(index + 1); }
	}
	if (env.VSCMD_ARG_TGT_ARCH !== 'x64' || !env.VCTOOLSINSTALLDIR || !win32.isAbsolute(env.VCTOOLSINSTALLDIR) || !env.INCLUDE || !env.LIB) {
		throw new Error('Incomplete Visual Studio C++ environment for x64');
	}
	for (const key of ['CL', '_CL_', 'LINK', '_LINK_']) { delete env[key]; }
	return env;
}

export function compileWindows(target, run = spawnSync, host = process.env) {
	return runWindowsCompiler(target, run, host, []);
}

// Unit tests use a distinct executable in their own temporary directory.
// The ordinary build never includes fault simulation, even for debug builds.
export async function buildWindowsFaultHelper(directory, failRecovery) {
	const target = join(directory, failRecovery ? 'fail-restore.exe' : 'fail-update.exe');
	const compile = runWindowsCompiler(target, spawnSync, process.env, [
		'/FI' + source('test-windows-write.hpp'), '/DFAIL_RECOVERY=' + Number(failRecovery),
	]);
	if (compile.error) { throw compile.error; }
	if (compile.status !== 0) { throw new Error('Failed to build the Windows fault fixture'); }
	await inspectWindowsHelper(target, 'x64');
	return target;
}

function runWindowsCompiler(target, run, host, fixture) {
	const env = environment(run, host);
	const cl = win32.join(env.VCTOOLSINSTALLDIR, 'bin', 'Hostx64', 'x64', 'cl.exe');
	return run(cl, [
		'/nologo', '/std:c++17', '/EHsc', '/O2', '/W4', '/MT', '/utf-8', '/guard:cf',
		...fixture, '/Fo' + target + '.obj', '/Fe' + target, source('windows.cpp'),
		'/link', '/INCREMENTAL:NO', '/DYNAMICBASE', '/NXCOMPAT', '/GUARD:CF', 'bcrypt.lib', 'advapi32.lib',
	], { stdio: 'inherit', env, windowsHide: true, shell: false });
}

async function build() {
	if (!['darwin', 'linux'].includes(process.platform) && !(process.platform === 'win32' && process.arch === 'x64')) {
		console.log('Native AI file operations are unsupported on ' + process.platform + ' ' + process.arch + '.');
		return;
	}
	const windows = process.platform === 'win32';
	const base = join(output, 'ai-file-' + process.platform + '-' + process.arch);
	const extension = windows ? '.exe' : '';
	const destination = base + extension;
	const temporary = base + '-' + randomUUID() + extension;
	await mkdir(output, { recursive: true });
	try {
		const compile = windows ? compileWindows(temporary) : spawnSync(process.platform === 'darwin' ? 'clang++' : 'c++', [
			'-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror', '-fstack-protector-strong',
			source('main.cpp'), '-o', temporary, ...(process.platform === 'linux' ? ['-lcrypto'] : []),
		], { stdio: 'inherit', shell: false });
		if (compile.error) { throw compile.error; }
		if (compile.status !== 0) { throw new Error('Failed to build the native file helper'); }
		if (windows) { await inspectWindowsHelper(temporary, process.arch); }
		else { await chmod(temporary, 0o755); }
		await rename(temporary, destination);
		console.log(destination);
	} finally {
		for (const path of windows ? [temporary, temporary + '.obj'] : [temporary]) {
			await unlink(path).catch(error => { if (error.code !== 'ENOENT') { throw error; } });
		}
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv[2] === '--check-win32') {
		const arch = process.argv[3];
		await inspectWindowsHelper(join(output, 'ai-file-win32-' + arch + '.exe'), arch);
	} else {
		await build();
	}
}
