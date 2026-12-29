/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

test('Git exposes only project preferences in Studio state directories', async t => {
	const cwd = await mkdtemp(join(tmpdir(), 'studio-project-sharing-'));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	// Do not inherit any repository, index, hook, global config or excludes path.
	const env = {
		PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, XDG_CONFIG_HOME: cwd,
		// Git for Windows rejects Node's Win32 NUL device spelling as a path.
		GIT_CONFIG_GLOBAL: join(cwd, '.git', 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1',
	};
	const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
	git('init', '--quiet');
	await copyFile(new URL('../../../.gitignore', import.meta.url), join(cwd, '.gitignore'));
	const put = async file => {
		const path = join(cwd, file);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, '{}');
	};
	const shared = ['.gitignore'];
	for (const root of ['', 'packages/示例 工程/']) {
		const state = root + '.ai-studio/';
		shared.push(state + 'config.json');
		for (const name of [
			'config.json', 'config.json.bak', 'config.json.tmp', 'config.local.json', '.config.json',
			'diffs.json', 'session-1.jsonl', 'sessions/notes.jsonl', 'tool-outputs/result.txt',
			'memory/team.md', 'index/data.db', 'rules/notes.md', 'history/.ai-studio/config.json',
		]) { await put(state + name); }
	}
	await put('old/.Ai-Studio/memory/team.md');
	await put('backup/.ai-studio/config.json/sessions/private.jsonl');
	await put('nested/.ai-studio/config.json/.ai-studio/config.json');
	await put('other/.ai-studio/Config.json.tmp');
	// Separate parents keep both case probes valid on case-insensitive volumes.
	const variants = ['caps/.ai-studio/CONFIG.JSON', 'moved/.AI-Studio/config.json'];
	for (const file of variants) { await put(file); }
	for (const ignoreCase of [false, true]) {
		const visible = git('-c', 'core.ignoreCase=' + ignoreCase, 'ls-files', '--others', '--exclude-standard', '-z');
		const expected = ignoreCase ? [...shared, ...variants] : shared;
		assert.deepEqual(visible.split('\0').filter(Boolean).sort(), expected.sort(), 'core.ignoreCase=' + ignoreCase);
	}
});
