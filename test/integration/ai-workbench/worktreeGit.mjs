/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { workbenchFsPath } from './paths.mjs';

const windows = process.platform === 'win32';
const executable = windows ? path.join(process.env.ProgramFiles, 'Git', 'cmd', 'git.exe') : '/usr/bin/git';
const system = windows ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
	PATH: path.dirname(executable) + ';' + path.join(process.env.SystemRoot, 'System32') } : { PATH: '/usr/bin:/bin' };

// All caller-supplied repositories belong to the desktop test fixture.
export function git(cwd, ...args) {
	return execFileSync(executable, ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', '-c', 'core.quotePath=false', ...args], {
		cwd, windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000,
		env: { ...system, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
	});
}

export function gitFsPath(value) {
	return windows ? workbenchFsPath(value.replaceAll('/', '\\')) : value;
}

export function worktreePaths(cwd) {
	return git(cwd, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).map(line => gitFsPath(line.slice(9)));
}
