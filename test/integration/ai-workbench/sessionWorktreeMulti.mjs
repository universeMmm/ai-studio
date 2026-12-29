/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-tree-multi-')));
const workspace = path.join(tmp, '两个仓库.code-workspace');
const folders = ['甲 项目', '乙 项目'].map(name => ({ name, path: path.join(tmp, name) }));
const [first, second] = folders.map(folder => folder.path);
const profile = path.join(tmp, 'profile');
const evidence = path.resolve('.build/ai-session-worktree-multi');
const report = { platform: process.platform, arch: process.arch, fixture: 'Two temporary Git roots, no model configured', checks: [], screenshots: [], passed: false, errors: 0, modelRequests: 0 };
let app, page;

function git(cwd, ...args) {
	return execFileSync('/usr/bin/git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', timeout: 10000,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } });
}
const paths = cwd => git(cwd, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
const head = cwd => git(cwd, 'rev-parse', 'HEAD').trim();
const index = cwd => fs.readFile(path.join(cwd, '.git/index'));
const file = cwd => path.join(cwd, 'parser.ts');
const read = cwd => fs.readFile(file(cwd), 'utf8');

async function setup() {
	for (const folder of folders) {
		await fs.mkdir(folder.path);
		git(folder.path, 'init', '--quiet', '--template=', '--initial-branch=main');
		await fs.writeFile(file(folder.path), 'export const source = ' + JSON.stringify(folder.name) + ';\n');
		git(folder.path, 'add', 'parser.ts');
		git(folder.path, 'commit', '-qm', 'start');
	}
	await fs.writeFile(workspace, JSON.stringify({ folders }));
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false,
		'ai.index.enabled': false, 'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on',
	}));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server']);
	app.context().on('request', request => {
		const url = new URL(request.url());
		if (/^https?:$/.test(url.protocol) && /\/(chat\/completions|messages|responses|embeddings)\/?$/.test(url.pathname)) { report.modelRequests++; }
	});
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', () => report.errors++);
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
}

async function exercise() {
	const before = await read(first);
	const time = (await fs.stat(file(first), { bigint: true })).mtimeNs;
	const indices = await Promise.all([index(first), index(second)]);
	report.heads = [head(first), head(second)];
	report.roots = folders.map(folder => folder.name);
	assert.notEqual(...report.heads);
	const trigger = page.locator('.studio-worktree-button:visible');
	const dialog = page.locator('dialog.studio-worktree-dialog:visible');
	const create = dialog.locator('.studio-worktree-create');
	const capture = async name => {
		assert.ok(await dialog.evaluate(el => {
			const r = el.getBoundingClientRect();
			return r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1
				&& [...el.querySelectorAll('button')].every(button => button.scrollWidth <= button.clientWidth + 1);
		}), 'Dialog or controls overflow');
		await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
		report.screenshots.push(name + '.png');
	};
	const select = async count => {
		await trigger.press('Enter');
		const choices = dialog.locator('.studio-worktree-source');
		await choices.nth(1).waitFor();
		assert.deepEqual(await choices.evaluateAll(nodes => nodes.map(node => node.dataset.root)), [first, second]);
		assert.ok(await create.isDisabled());
		await dialog.locator('.studio-worktree-close:focus').waitFor();
		for (let n = 0; n < count; n++) { await page.keyboard.press('Tab'); }
		await dialog.locator('.studio-worktree-source:focus').filter({ hasText: folders[count - 1].name }).waitFor();
		await page.keyboard.press('Enter');
		await dialog.locator('.studio-worktree-create:enabled').waitFor();
		assert.equal(await dialog.locator('.studio-worktree-origin').textContent(), folders[count - 1].path);
		assert.equal(await dialog.locator('.studio-worktree-commit').getAttribute('title'), report.heads[count - 1]);
	};

	await select(1);
	await capture('first');
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
	await page.locator('.studio-worktree-button:focus').waitFor();
	assert.deepEqual(paths(first), [first]);
	report.checks.push('No default root. Keyboard selection previewed the first root, then Escape restored focus without creating a worktree');

	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await select(2);
	const old = await dialog.locator('.studio-worktree-path').textContent();
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(600, 440));
	await page.waitForFunction(() => innerWidth <= 601 && innerHeight <= 441);
	await capture('second-dark-600');
	const updated = 'export const source = "乙的新版本";\n';
	await fs.writeFile(file(second), updated);
	await create.press('Enter');
	await dialog.locator('.studio-worktree-notice').filter({ hasText: '已变化' }).waitFor();
	assert.ok(await create.isDisabled());
	assert.deepEqual(paths(second), [second]);
	assert.equal(app.windows().length, 1);
	await assert.rejects(fs.lstat(old), { code: 'ENOENT' });
	await capture('stale-dark-600');
	report.checks.push('A disk edit after preview invalidated confirmation. Neither a directory nor a second window was created');

	await dialog.locator('.studio-worktree-refresh').press('Enter');
	await dialog.locator('.studio-worktree-create:enabled').waitFor();
	assert.equal(await dialog.locator('.studio-worktree-origin').textContent(), second);
	assert.match(await dialog.locator('.studio-worktree-counts').innerText(), /改动 1 项/);
	const next = await dialog.locator('.studio-worktree-path').textContent();
	assert.notEqual(next, old);
	await capture('retry-dark-600');
	const [opened] = await Promise.all([app.waitForEvent('window', { timeout: 45000 }), create.press('Enter')]);
	opened.on('pageerror', () => report.errors++);
	await opened.locator('.studio-worktree-current:visible').waitFor({ timeout: 45000 });
	await opened.locator('.studio-worktree-current').click();
	const actual = opened.locator('dialog.studio-worktree-dialog:visible');
	await actual.locator('.studio-worktree-path').waitFor();
	assert.equal(await actual.locator('.studio-worktree-path').textContent(), next);
	assert.equal(await actual.locator('.studio-worktree-origin').textContent(), second);
	assert.equal(await actual.locator('.studio-worktree-commit').getAttribute('title'), report.heads[1]);
	assert.equal(path.dirname(next), tmp);
	assert.deepEqual(paths(first), [first]);
	assert.deepEqual(paths(second), [second, next]);
	assert.equal(head(next), report.heads[1]);
	assert.deepEqual([head(first), head(second)], report.heads);
	assert.equal(await read(next), updated);
	assert.equal(await read(second), updated);
	assert.equal(await read(first), before);
	assert.equal((await fs.stat(file(first), { bigint: true })).mtimeNs, time);
	assert.deepEqual(await Promise.all([index(first), index(second)]), indices);
	report.target = path.basename(next);
	report.source = path.basename(second);
	report.checks.push('Retry created only the second repository worktree with its new saved bytes and commit. Both indices and the first file remained intact');
}

try {
	await fs.mkdir(evidence, { recursive: true });
	await setup();
	await exercise();
	assert.equal(report.errors, 0);
	assert.equal(report.modelRequests, 0);
	report.passed = true;
	console.log(JSON.stringify(report));
} catch (error) {
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw error;
} finally {
	await app?.close().catch(() => {});
	await fs.rm(tmp, { recursive: true, force: true });
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
}
