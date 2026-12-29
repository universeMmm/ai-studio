/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { create } from 'tar';
import pkg from '../../../package.json' with { type: 'json' };
import product from '../../../product.json' with { type: 'json' };
import { referenceGeneratedDepsByArch, recommendedDeps } from '../../../build/linux/debian/dep-lists.ts';
import { isStudioDebMaintainer, prepareStudioDeb, requireStudioDebMaintainer, verifyStudioDeb } from '../../../build/linux/studioDeb.ts';
import { inspectSections } from './check-linux-deb.mjs';

const name = product.applicationName;
const maintainer = 'Example Team <build+test@example.invalid>';
const revision = 1700000000;
const posix = { skip: process.platform === 'win32' && 'Requires POSIX symlink and permission semantics' };

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), 'studio-deb-template-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const binaryDir = join(root, 'synthetic-client');
	const destination = join(root, 'staging');
	await mkdir(join(binaryDir, 'bin'), { recursive: true });
	await writeFile(join(binaryDir, name), 'synthetic application', { mode: 0o755 });
	await writeFile(join(binaryDir, 'bin', name), 'synthetic launcher', { mode: 0o644 });
	return { binaryDir, destination, revision, maintainer, arch: 'amd64', dependencies: referenceGeneratedDepsByArch.amd64 };
}

test('only an explicit single-line name and mailbox can enter Debian control metadata', () => {
	for (const good of [maintainer, '示例团队 <team@example.invalid>', 'Example O\'Neil <user.name@sub.example.invalid>']) {
		assert.equal(requireStudioDebMaintainer(good), good);
	}
	for (const bad of [
		undefined, '', ' ', 123, 'Example', '<team@example.invalid>', ' <team@example.invalid>', 'Example <team>',
		'Example <user@local>', 'Example <test@-example.invalid>', 'Example <user..name@example.invalid>',
		'Microsoft Corporation <vscode-linux@microsoft.com>', 'Team <mail@sub.microsoft.com>',
		'@@NAME@@ <user@example.invalid>', maintainer + '\n', maintainer + '\r\nProvides: injected',
		'Example\u2028Maintainer <team@example.invalid>', 'Example\0 <team@example.invalid>',
		maintainer + ', ' + maintainer, 'X'.repeat(256) + ' <team@example.invalid>',
	]) {
		assert.equal(isStudioDebMaintainer(bad), false);
		assert.throws(() => requireStudioDebMaintainer(bad), error => /AI_STUDIO_DEB_MAINTAINER/.test(error.message) && !error.message.includes('@'));
	}
});

test('registered Debian tasks require the maintainer before cleanup, without running build or dependency tools', async () => {
	await import('../../../build/gulpfile.vscode.linux.ts');
	const { task } = await import('../../../build/lib/gulp/task.ts');
	const original = process.env.AI_STUDIO_DEB_MAINTAINER;
	try {
		for (const [platform, arch] of [['x64', 'amd64'], ['armhf', 'armhf'], ['arm64', 'arm64']]) {
			const prefix = 'vscode-linux-' + platform + '-';
			const [validate, clean] = task(prefix + 'prepare-deb').unwrap()._tasks;
			assert.equal(clean.taskName, 'clean-' + arch);
			delete process.env.AI_STUDIO_DEB_MAINTAINER;
			await assert.rejects(validate(), /AI_STUDIO_DEB_MAINTAINER/);
			process.env.AI_STUDIO_DEB_MAINTAINER = maintainer;
			await validate();
			for (const suffix of ['build-deb', 'prepare-rpm', 'build-rpm', 'prepare-snap', 'build-snap']) {
				assert.ok(task(prefix + suffix));
			}
		}
	} finally {
		if (original === undefined) { delete process.env.AI_STUDIO_DEB_MAINTAINER; }
		else { process.env.AI_STUDIO_DEB_MAINTAINER = original; }
	}
});

test('reject drift before staging or reusing a previous package root', async t => {
	const input = await fixture(t);
	await assert.rejects(prepareStudioDeb({ ...input, maintainer: undefined }), /AI_STUDIO_DEB_MAINTAINER/);
	await assert.rejects(prepareStudioDeb({ ...input, dependencies: ['unreviewed-library'] }), /dependencies/);
	await assert.rejects(lstat(input.destination), { code: 'ENOENT' });
	await mkdir(input.destination);
	await assert.rejects(prepareStudioDeb(input), { code: 'EEXIST' });
});

test('synthetic staging uses product identity, native dependencies and one package-owned relative CLI link', posix, async t => {
	const input = await fixture(t);
	await prepareStudioDeb(input);
	await verifyStudioDeb(input);
	const file = relative => join(input.destination, relative);
	const text = relative => readFile(file(relative), 'utf8');
	assert.deepEqual(await readdir(file('DEBIAN')), ['control']);
	assert.deepEqual((await readdir(input.destination)).sort(), ['DEBIAN', 'usr']);
	const fields = await text('DEBIAN/control');
	for (const field of [
		'Package: ' + name, 'Version: ' + pkg.version + '-' + revision, 'Architecture: amd64', 'Maintainer: ' + maintainer,
		'Depends: ' + input.dependencies.join(', '), 'Recommends: ' + recommendedDeps.join(', '),
	]) { assert.ok(fields.split('\n').includes(field)); }
	assert.match(fields, /^Installed-Size: [1-9]\d*$/m);
	assert.doesNotMatch(fields, /^(?:Provides|Conflicts|Replaces|Homepage):/m);
	assert.ok(fields.includes('Description: ' + product.nameLong));
	const desktop = await text('usr/share/applications/' + name + '.desktop');
	const handler = await text('usr/share/applications/' + name + '-url-handler.desktop');
	const appdata = await text('usr/share/appdata/' + name + '.appdata.xml');
	const workspace = await text('usr/share/mime/packages/' + name + '-workspace.xml');
	const bash = await text('usr/share/bash-completion/completions/' + name);
	const zsh = await text('usr/share/zsh/vendor-completions/_' + name);
	const exec = 'Exec=/usr/share/' + name + '/' + name;
	assert.ok(desktop.includes(exec + ' %F') && desktop.includes(exec + ' --new-window %F'));
	assert.ok(desktop.includes('Name=' + product.nameLong) && desktop.includes('StartupWMClass=' + product.nameShort));
	assert.ok(desktop.includes('Icon=' + product.linuxIconName));
	assert.ok(desktop.includes('MimeType=application/x-' + name + '-workspace;'));
	assert.ok(handler.includes(exec + ' --open-url %U') && handler.includes('MimeType=x-scheme-handler/' + product.urlProtocol + ';'));
	assert.ok(appdata.includes('<id>' + name + '.desktop</id>') && appdata.includes('<project_license>' + product.licenseName + '</project_license>'));
	assert.ok(workspace.includes('application/x-' + name + '-workspace'));
	assert.ok(bash.includes(name) && zsh.includes(name));
	assert.doesNotMatch([fields, desktop, handler, appdata, workspace, bash, zsh].join('\n'), /@@|microsoft|visual[ .-]?studio|vs ?code|update-alternatives|apt-config|keyring|https:|homepage/i);
	assert.deepEqual(await readFile(file('usr/share/pixmaps/' + product.linuxIconName + '.png')), await readFile(new URL('../../../resources/linux/code.png', import.meta.url)));
	const link = file('usr/bin/' + name);
	assert.equal(await readlink(link), '../share/' + name + '/bin/' + name);
	assert.equal(await readFile(link, 'utf8'), 'synthetic launcher');
	assert.equal((await lstat(file('usr/share/' + name + '/bin/' + name))).mode & 0o777, 0o755);
	assert.equal((await lstat(join(input.binaryDir, 'bin', name))).mode & 0o111, 0);
});

test('a separate build rejects upstream scripts, changed metadata and a replaced link', posix, async t => {
	const input = await fixture(t);
	await prepareStudioDeb(input);
	await assert.rejects(verifyStudioDeb({ ...input, maintainer: undefined }), /AI_STUDIO_DEB_MAINTAINER/);
	await assert.rejects(verifyStudioDeb({ ...input, maintainer: 'Other Team <other@example.invalid>' }), /metadata/);
	for (const old of ['postinst', 'prerm', 'postrm', 'templates']) {
		const file = join(input.destination, 'DEBIAN', old);
		await writeFile(file, 'unexpected control entry');
		await assert.rejects(verifyStudioDeb(input), /without maintainer scripts/);
		await unlink(file);
	}
	const control = join(input.destination, 'DEBIAN/control');
	const fields = await readFile(control, 'utf8');
	await writeFile(control, fields + 'Homepage: https://example.invalid/\n');
	await assert.rejects(verifyStudioDeb(input), /metadata/);
	await writeFile(control, fields);
	const link = join(input.destination, 'usr/bin', name);
	await unlink(link);
	await symlink('../share/other/bin/other', link);
	await assert.rejects(verifyStudioDeb(input), /CLI link/);
});

test('the staged tree matches the offline inspector through in-memory tar streams', posix, async t => {
	const input = await fixture(t);
	const { binaryDir, destination } = input;
	const write = async (file, contents, mode = 0o644) => {
		const target = join(binaryDir, file);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, contents, { mode });
	};
	// Headers alone suffice for the structural check. No client, package tool
	// or launcher is executed, and no Debian archive is produced.
	const elf = Buffer.alloc(120);
	elf.set([127, 69, 76, 70, 2, 1, 1]);
	elf.writeUInt16LE(3, 16);
	elf.writeUInt16LE(62, 18);
	elf.writeUInt32LE(1, 20);
	elf.writeBigUInt64LE(64n, 32);
	elf.writeUInt16LE(64, 52);
	elf.writeUInt16LE(56, 54);
	elf.writeUInt16LE(1, 56);
	const commit = 'a'.repeat(40);
	const app = 'resources/app/';
	const native = app + 'node_modules.asar.unpacked/';
	const launcher = await readFile(new URL('../../../resources/linux/bin/code.sh', import.meta.url), 'utf8');
	await write('bin/' + name, launcher.replaceAll('@@APPNAME@@', name).replaceAll('@@PRODNAME@@', product.nameLong));
	for (const file of [name, 'chrome-sandbox', 'chrome_crashpad_handler', app + 'ai-file/ai-file-linux-x64']) {
		await write(file, elf, 0o755);
	}
	await write(native + '@vscode/sqlite3/build/Release/sqlite.node', elf);
	await write(native + '@parcel/watcher-linux-x64-glibc/watcher.node', elf);
	for (const file of ['out/main.js', 'out/cli.js', 'node_modules.asar']) { await write(app + file, 'synthetic'); }
	await write(app + 'package.json', JSON.stringify({ name: product.nameShort, main: './out/main.js', version: pkg.version, desktopName: name + '.desktop' }));
	await write(app + 'product.json', JSON.stringify({ ...product, version: pkg.version, commit }));
	await prepareStudioDeb(input);
	await verifyStudioDeb(input);
	const result = await inspectSections(section => create({
		cwd: section === 'control' ? join(destination, 'DEBIAN') : destination, noPax: true, portable: true,
	}, section === 'control' ? ['control'] : ['usr']), pkg.version + '-' + revision, commit);
	assert.equal(result.commit, commit);
	assert.equal(result.nativeModules, 2);
	assert.ok(result.installedKiB > 0);
});

test('staging refuses links in the input tree instead of following them outside the client', posix, async t => {
	const input = await fixture(t);
	await symlink('../unrelated', join(input.binaryDir, 'external'));
	await assert.rejects(prepareStudioDeb(input), /Unexpected link/);
});
