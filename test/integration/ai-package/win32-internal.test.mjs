/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { windowsInternalPlan } from '../../../scripts/ai-win32-internal.mjs';
import { inspectPackagedHelper, inspectWindowsInternal } from './check-win32-internal.mjs';

const commit = 'a'.repeat(40);
const plan = windowsInternalPlan(commit);

test('parameter preview and commit-bound plan only prepare a dev x64 per-user build', () => {
	assert.equal(windowsInternalPlan().commit, null);
	assert.deepEqual(windowsInternalPlan().environment, {});
	for (const invalid of ['main', '--sign', 'a'.repeat(39), commit + ' ', 'z'.repeat(40)]) {
		assert.throws(() => windowsInternalPlan(invalid));
	}
	assert.deepEqual(plan.environment, { BUILD_SOURCEVERSION: commit });
	assert.equal(plan.signingRequested, false);
	assert.equal(plan.releaseEligible, false);
	assert.equal(plan.signature, 'unchecked');
	assert.equal(plan.windows11Install, 'pending');
	assert.equal(plan.nativeFileHelper, 'resources/app/ai-file/ai-file-win32-x64.exe');
	assert.deepEqual(plan.steps.map(step => step.join(' ')), [
		'npm ci --no-audit --no-fund', 'npm run gulp vscode-win32-x64-min',
		'npm run gulp vscode-win32-x64-inno-updater', 'npm run gulp vscode-win32-x64-user-setup',
	]);
});

test('the Win32 and Inno definitions still match the expected packaging contract', async () => {
	const read = path => readFile(new URL('../../../' + path, import.meta.url), 'utf8');
	const tasks = await read('build/gulpfile.vscode.win32.ts');
	assert.match(tasks, /defineWin32SetupTasks\('x64', 'user'\)/);
	assert.ok(tasks.includes('vscode-win32-x64-inno-updater'));
	assert.ok(tasks.includes('product.win32x64UserAppId'));
	assert.match(tasks, /arg === '--sign'/);
	const iss = await read('build/win32/code.iss');
	assert.match(iss, /^OutputBaseFilename=VSCodeSetup\s*$/m);
	assert.match(iss, /#if "user" == InstallTarget[^#]*\{#DirName\}\s+PrivilegesRequired=lowest/);
	assert.match(iss, /#ifdef Sign\s+SignTool=esrp\s+#endif/);
	const recursive = iss.split(/\r?\n/).find(line => line.startsWith('Source: "*";'));
	assert.match(recursive, /recursesubdirs/);
	const excluded = recursive.match(/Excludes: "([^"]*)"/)[1].split(',');
	assert.ok(!excluded.some(path => /^\\resources(?:\\app(?:\\ai-file(?:\\.*)?)?)?(?:\\\*)?$/i.test(path)));
	const packaging = await read('build/gulpfile.vscode.ts');
	assert.match(packaging, /native\/ai-file\/build\.mjs', '--check-win32', targetArch/);
	assert.match(packaging, /ai-file-\$\{platform\}-\$\{targetArch\}\$\{platform === 'win32' \? '\.exe' : ''\}/);
	assert.ok(packaging.includes(`gulp.src(helper, { base: '.build' })`));
	assert.ok((await read('build/lib/getVersion.ts')).includes('BUILD_SOURCEVERSION'));
});

// Deliberately incomplete PE headers, never executable. These tests exercise
// only the metadata/digest checks, not an actual build or installation.
function header(machine = 0x8664) {
	const buffer = Buffer.alloc(88);
	buffer.writeUInt16LE(0x5a4d);
	buffer.writeUInt32LE(64, 0x3c);
	buffer.writeUInt32LE(0x4550, 64);
	buffer.writeUInt16LE(machine, 68);
	return buffer;
}

// A small PE32+ descriptor for file inspection only. No executable payload.
function helperHeader(machine = 0x8664) {
	const value = Buffer.alloc(1024);
	header(machine).copy(value);
	value.writeUInt16LE(1, 70); // section count
	value.writeUInt16LE(240, 84); // optional header size
	value.writeUInt16LE(0x22, 86); // executable, large address aware
	value.writeUInt16LE(0x20b, 88);
	value.writeUInt32LE(0x1000, 104); // entry point
	value.writeUInt16LE(3, 156); // console subsystem
	value.writeUInt32LE(0x1000, 340); // virtual address
	value.writeUInt32LE(512, 344); // raw data size
	value.writeUInt32LE(512, 348); // raw data offset
	value.writeUInt32LE(0x60000020, 364);
	return value;
}

async function fixture(t) {
	const base = await mkdtemp(join(tmpdir(), 'studio-win32-inspect-'));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, 'checkout');
	const write = async (file, value) => {
		const path = join(root, file);
		await mkdir(dirname(path), { recursive: true });
		return writeFile(path, Buffer.isBuffer(value) ? value : JSON.stringify(value));
	};
	const app = plan.client + '/resources/app';
	const desktop = { ...plan.product, commit };
	const setupProduct = join(dirname(plan.setup), 'product.json');
	const native = app + '/node_modules.asar.unpacked';
	const sqlite = native + '/@vscode/sqlite3/build/Release/vscode-sqlite3.node';
	const watcher = native + '/@parcel/watcher-win32-x64/watcher.node';
	const fallback = native + '/@parcel/watcher/build/Release/watcher.node';
	const clientExe = plan.client + '/AI Studio.exe';
	const helper = plan.client + '/' + plan.nativeFileHelper;
	const compiledHelper = '.build/ai-file/ai-file-win32-x64.exe';
	const updater = plan.client + '/tools/inno_updater.exe';
	const runtime = plan.client + '/tools/vcruntime140.dll';
	const cli = app + '/out/cli.js';
	await write(app + '/product.json', desktop);
	await write(setupProduct, { ...desktop, target: 'user' });
	await write(app + '/package.json', { name: 'AI Studio', main: plan.product.main, version: plan.product.version });
	for (const file of ['AI Studio.VisualElementsManifest.xml', 'resources/app/out/main.js', 'resources/app/node_modules.asar']) {
		await write(plan.client + '/' + file, 'placeholder');
	}
	await write(cli, 'placeholder');
	const launchers = [];
	for (const type of ['sh', 'cmd']) {
		const source = await readFile(new URL('../../../resources/win32/bin/code.' + type, import.meta.url), 'utf8');
		const content = source.replaceAll('@@NAME@@', plan.product.nameShort).replaceAll('@@COMMIT@@', commit)
			.replaceAll('@@APPNAME@@', plan.product.applicationName).replaceAll('@@SERVERDATAFOLDER@@', '.server').replaceAll('@@QUALITY@@', 'dev');
		const file = plan.client + '/bin/' + plan.product.applicationName + (type === 'cmd' ? '.cmd' : '');
		await write(file, Buffer.from(content));
		launchers.push({ file, content });
	}
	for (const item of plan.builtIns) {
		const [publisher, name] = item.name.split('.');
		await write(app + '/extensions/' + item.name + '/package.json', { name, publisher, version: item.version });
	}
	for (const file of [clientExe, sqlite, watcher]) { await write(file, header()); }
	for (const file of [helper, compiledHelper]) { await write(file, helperHeader()); }
	for (const file of [updater, runtime]) { await write(file, header(0x14c)); }
	await write(plan.setup, header(0x14c));
	const move = (from, to) => rename(join(root, from), join(root, to));
	return { root, write, move, app, desktop, setupProduct, sqlite, watcher, fallback, cli, launchers, updater, runtime, clientExe,
		helper, compiledHelper, inspect: () => inspectWindowsInternal(root, commit) };
}

test('a synthetic layout yields file evidence only, including the hash of the whole installer', async t => {
	const { inspect } = await fixture(t);
	const report = await inspect();
	assert.equal(report.phase, 'file-inspection-only');
	assert.equal(report.releaseEligible, false);
	assert.equal(report.signature, 'unchecked');
	assert.equal(report.windows11Install, 'pending');
	assert.equal(report.nativeModulesChecked, 2);
	assert.equal(report.updaterArch, 'ia32');
	assert.deepEqual(report.nativeFileHelper, {
		path: plan.client + '/' + plan.nativeFileHelper, arch: 'x64', bytes: 1024,
		sha256: createHash('sha256').update(helperHeader()).digest('hex'),
	});
	assert.equal(report.sha256, createHash('sha256').update(header(0x14c)).digest('hex'));
});

test('checks the helper in the actual application directory before setup and again during inspection', async t => {
	const { root, move, write, helper, compiledHelper, inspect } = await fixture(t);
	await move(helper, helper + '.disabled');
	await assert.rejects(inspectPackagedHelper(root, plan), /ai-file-win32-x64\.exe/);
	await assert.rejects(inspect(), /ai-file-win32-x64\.exe/);
	await move(helper + '.disabled', helper);
	const altered = helperHeader();
	altered[1023] = 1;
	await write(helper, altered);
	await assert.rejects(inspectPackagedHelper(root, plan), /does not match/);
	await assert.rejects(inspect(), /does not match/);
	await write(compiledHelper, altered);
	assert.deepEqual(await inspectPackagedHelper(root, plan), (await inspect()).nativeFileHelper);
});

test('rejects fault fixtures bundled beside the production helper', async t => {
	const { root, helper, write, inspect } = await fixture(t);
	await write(helper.replace('ai-file-win32-x64.exe', 'fail-restore.exe'), helperHeader());
	await assert.rejects(inspectPackagedHelper(root, plan), /Unexpected AI helper directory contents/);
	await assert.rejects(inspect(), /Unexpected AI helper directory contents/);
});

test('rejects incorrect helper architecture, DLLs and truncated binaries even when both files match', async t => {
	const { root, helper, compiledHelper, write } = await fixture(t);
	const dll = helperHeader();
	dll.writeUInt16LE(0x2022, 86);
	const wrongClass = helperHeader();
	wrongClass.writeUInt16LE(0x10b, 88);
	const gui = helperHeader();
	gui.writeUInt16LE(2, 156);
	for (const bytes of [header(), helperHeader(0xaa64), helperHeader(0x14c), dll, wrongClass, gui, helperHeader().subarray(0, 700)]) {
		await write(helper, bytes);
		await write(compiledHelper, bytes);
		await assert.rejects(inspectPackagedHelper(root, plan), /Invalid Windows AI file helper/);
	}
});

test('requires the native binding names used by SQLite and Parcel and accepts the source-build watcher', async t => {
	const { inspect, move, sqlite, watcher, write, fallback } = await fixture(t);
	const wrongSqlite = sqlite.replace('vscode-sqlite3.node', 'sqlite.node');
	await move(sqlite, wrongSqlite);
	await assert.rejects(inspect(), /Missing native dependency @vscode\/sqlite3/);
	await move(wrongSqlite, sqlite);
	await move(watcher, watcher.replace('watcher.node', 'other.node'));
	await assert.rejects(inspect(), /Missing native dependency @parcel\/watcher/);
	await write(fallback, header());
	assert.equal((await inspect()).nativeModulesChecked, 3);
});

test('both generated launchers must address the packaged CLI and this client', async t => {
	const { inspect, write, move, cli, launchers } = await fixture(t);
	await move(cli, cli + '.old');
	await assert.rejects(inspect(), /cli\.js/);
	await move(cli + '.old', cli);
	for (const { file, content } of launchers) {
		for (const broken of [content.replaceAll('cli.js', 'old.js'), content.replaceAll(plan.product.nameShort, 'Old Studio'),
			content.replaceAll('ELECTRON_RUN_AS_NODE=1', 'ELECTRON_RUN_AS_NODE=0')]) {
			await write(file, Buffer.from(broken));
			await assert.rejects(inspect(), /launcher/);
		}
		await write(file, Buffer.from(content));
	}
	const shell = launchers[0];
	await write(shell.file, Buffer.from(shell.content.replace(commit, 'b'.repeat(40))));
	await assert.rejects(inspect(), /shell CLI launcher/);
});

test('the Inno updater and its adjacent runtime must agree on architecture independently of the client', async t => {
	const { inspect, write, updater, runtime } = await fixture(t);
	await write(updater, header());
	await assert.rejects(inspect(), /runtime architecture/);
	await write(runtime, header());
	assert.equal((await inspect()).updaterArch, 'x64');
	await write(updater, header(0xaa64));
	await assert.rejects(inspect(), /Unexpected architecture/);
});

test('rejects an unbound or different commit, product identity and setup scope', async t => {
	const { root, write, app, desktop, setupProduct, inspect } = await fixture(t);
	await assert.rejects(inspectWindowsInternal(root), /checkout commit/);
	await assert.rejects(inspectWindowsInternal(root, 'b'.repeat(40)), /commit/);
	await write(setupProduct, { ...desktop, target: 'system' });
	await assert.rejects(inspect(), /target the current user/);
	await write(app + '/product.json', { ...desktop, win32x64UserAppId: 'mismatch' });
	await assert.rejects(inspect(), /win32x64UserAppId/);
});

test('rejects wrong CPU architecture, empty modules and a truncated bootstrap', async t => {
	const { inspect, write, sqlite, clientExe, watcher } = await fixture(t);
	await write(clientExe, header(0x14c));
	await assert.rejects(inspect(), /Unexpected architecture/);
	await write(clientExe, header());
	await write(sqlite, header(0xaa64));
	await assert.rejects(inspect(), /Unexpected architecture/);
	await write(sqlite, header());
	await write(watcher, Buffer.alloc(0));
	await assert.rejects(inspect(), /nonempty/);
	await write(watcher, header());
	await write(plan.setup, Buffer.alloc(7));
	await assert.rejects(inspect(), /Truncated/);
});

test('rejects changed built-in extension metadata and desktop entry points', async t => {
	const { app, inspect, write } = await fixture(t);
	const id = plan.builtIns[0].name;
	const [publisher, name] = id.split('.');
	await write(app + '/extensions/' + id + '/package.json', { name, publisher, version: 'wrong' });
	await assert.rejects(inspect(), /Unexpected extension version/);
	await write(app + '/package.json', { name: 'AI Studio', version: plan.product.version, main: 'different.js' });
	await assert.rejects(inspect(), /different\.js/);
});
