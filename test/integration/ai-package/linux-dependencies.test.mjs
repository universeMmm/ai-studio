/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import product from '../../../product.json' with { type: 'json' };
import { getDependencyFiles, getNativeModuleFiles } from '../../../build/linux/dependency-files.ts';

// These files are empty path fixtures. No package tools, sysroots, downloads or
// native binaries are used by the offline discovery tests.
async function fixture(t) {
	const build = await mkdtemp(join(tmpdir(), 'ai studio dependency paths '));
	t.after(() => rm(build, { recursive: true, force: true }));
	const app = join(build, 'resources', 'app');
	async function file(...segments) {
		const target = join(app, ...segments);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, '');
		return target;
	}
	return { build, app, file };
}

for (const layout of ['node_modules', 'node_modules.asar.unpacked']) {
	test('discovers nested native files in ' + layout + ' alone', async t => {
		const { build, file } = await fixture(t);
		const first = await file(layout, '@vscode/sqlite3/build/Release/sqlite.node');
		const second = await file(layout, 'nested/node_modules/other module/addon.node');
		await file(layout, 'non-native/index.js');
		await file(layout, 'non-native/addon.node.map');
		await file('node_modules.asar');
		await file('other/outside.node');
		assert.deepEqual(getNativeModuleFiles(build), [first, second].sort());
	});
}

test('mixed trees preserve both physical copies and do not prefer a partial legacy tree', async t => {
	const { build, file } = await fixture(t);
	const expected = [
		await file('node_modules/vsda/addon.node'),
		await file('node_modules.asar.unpacked/vsda/addon.node'),
		await file('node_modules.asar.unpacked/@parcel/watcher/addon.node'),
		await file('node_modules/node-pty/pty.node'),
	];
	assert.deepEqual(getNativeModuleFiles(build), expected.sort());
});

test('missing, empty and malformed module directories cannot yield a successful empty dependency list', async t => {
	const { build, app, file } = await fixture(t);
	assert.throws(() => getNativeModuleFiles(build), /No native modules/);
	await mkdir(join(app, 'node_modules', 'empty.node'), { recursive: true });
	await file('node_modules/index.js');
	assert.throws(() => getNativeModuleFiles(build), /No native modules/);
	await file('node_modules/valid.node');
	await file('node_modules.asar.unpacked');
	assert.throws(() => getNativeModuleFiles(build), /Expected a native module directory/);
});

test('directory links do not expand discovery outside the module tree', { skip: process.platform === 'win32' }, async t => {
	const { build, app, file } = await fixture(t);
	await file('unrelated/external.node');
	const actual = await file('node_modules/addon.node');
	await symlink(join(app, 'unrelated'), join(app, 'node_modules', 'link'), 'dir');
	assert.deepEqual(getNativeModuleFiles(build), [actual]);
	await symlink(join(app, 'unrelated'), join(app, 'node_modules.asar.unpacked'), 'dir');
	assert.throws(() => getNativeModuleFiles(build), /Expected a native module directory/);
});

test('legacy trees keep the Electron executables, and only a packaged CLI is added', async t => {
	const { build, file } = await fixture(t);
	const addon = await file('node_modules/native/addon.node');
	const electron = [product.applicationName, 'chrome-sandbox', 'chrome_crashpad_handler'].map(name => join(build, name));
	for (const binary of electron) { await writeFile(binary, ''); }
	assert.deepEqual(getDependencyFiles(build, product.applicationName, 'amd64'), [addon, ...electron]);
	const cli = join(build, 'bin', product.tunnelApplicationName);
	await mkdir(dirname(cli));
	await writeFile(cli, '');
	assert.deepEqual(getDependencyFiles(build, product.applicationName, 'amd64'), [addon, cli, ...electron]);
});

for (const [target, deb, rpm] of [['x64', 'amd64', 'x86_64'], ['arm', 'armhf', 'armv7hl'], ['arm64', 'arm64', 'aarch64']]) {
	test('both package formats include the ' + target + ' helper, even on another build architecture', async t => {
		const { build, file } = await fixture(t);
		await file('node_modules.asar.unpacked/other/addon.node');
		const helper = await file('ai-file/ai-file-linux-' + target);
		for (const arch of [deb, rpm]) {
			assert.ok(getDependencyFiles(build, product.applicationName, arch).includes(helper));
		}
		const mismatch = target === 'x64' ? 'arm64' : 'amd64';
		assert.throws(() => getDependencyFiles(build, product.applicationName, mismatch), /Missing target-native AI file helper/);
	});
}
