/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Header } from 'tar';
import { recommendedDeps, referenceGeneratedDepsByArch } from '../../../build/linux/debian/dep-lists.ts';
import pkg from '../../../package.json' with { type: 'json' };
import { debTarCommand, inspectSections, packageDigest, packageVersion } from './check-linux-deb.mjs';

// Synthetic tar records and ELF headers only. No .deb, filesystem extraction,
// executable payload, host package manager or external service is needed.
const version = pkg.version + '-1700000000';
const commit = 'a'.repeat(40);
const basename = 'ai-studio_' + version + '_amd64.deb';
const base = 'usr/share/ai-studio/';
const app = base + 'resources/app/';
const launcher = 'usr/bin/ai-studio';
const sqlite = app + 'node_modules.asar.unpacked/@vscode/sqlite3/build/Release/sqlite.node';
const watcher = app + 'node_modules.asar.unpacked/@parcel/watcher-linux-x64-glibc/watcher.node';
const desktop = 'usr/share/applications/ai-studio.desktop';
const handler = 'usr/share/applications/ai-studio-url-handler.desktop';

function rendered(file) {
	const text = readFileSync(new URL('../../../resources/' + (file.startsWith('completions/') ? '' : 'linux/') + file, import.meta.url), 'utf8');
	const values = {
		NAME: 'ai-studio', NAME_LONG: 'AI Studio', NAME_SHORT: 'AI Studio', URLPROTOCOL: 'ai-studio', ICON: 'ai-studio', LICENSE: 'MIT',
		APPNAME: 'ai-studio', PRODNAME: 'AI Studio', EXEC: '/usr/share/ai-studio/ai-studio',
		MAINTAINER: 'Fixture Team <team@example.invalid>', VERSION: version, ARCHITECTURE: 'amd64', INSTALLEDSIZE: '120',
		DEPENDS: referenceGeneratedDepsByArch.amd64.join(', '), RECOMMENDS: recommendedDeps.join(', '),
	};
	return text.replace(/@@([A-Z_]+)@@/g, (_, key) => values[key]);
}

function elf(machine = 62) {
	const value = Buffer.alloc(120);
	value.set([127, 69, 76, 70, 2, 1, 1]);
	value.writeUInt16LE(3, 16);
	value.writeUInt16LE(machine, 18);
	value.writeUInt32LE(1, 20);
	value.writeBigUInt64LE(64n, 32);
	value.writeUInt16LE(64, 52);
	value.writeUInt16LE(56, 54);
	value.writeUInt16LE(1, 56);
	return value;
}

function record(path, data = '', options = {}) {
	return { path, data: Buffer.from(data), mode: 0o644, type: 'File', ...options };
}

function fixture() {
	const records = {
		control: [record('./control', rendered('debian/studio-control.template'))],
		data: [
			record('./', '', { type: 'Directory' }), record(base, '', { type: 'Directory' }),
			record(launcher, '', { type: 'SymbolicLink', linkpath: '../share/ai-studio/bin/ai-studio' }),
			record(desktop, rendered('debian/studio.desktop')), record(handler, rendered('debian/studio-url-handler.desktop')),
			record('usr/share/appdata/ai-studio.appdata.xml', rendered('debian/studio.appdata.xml')),
			record('usr/share/mime/packages/ai-studio-workspace.xml', rendered('code-workspace.xml')),
			record('usr/share/bash-completion/completions/ai-studio', rendered('completions/bash/code')),
			record('usr/share/zsh/vendor-completions/_ai-studio', rendered('completions/zsh/_code').replaceAll('VS code', 'AI Studio')),
			record('usr/share/pixmaps/ai-studio.png', Buffer.from('89504e470d0a1a0a', 'hex')),
			record(base + 'bin/ai-studio', rendered('bin/code.sh'), { mode: 0o755 }),
			...[base + 'ai-studio', base + 'chrome-sandbox', base + 'chrome_crashpad_handler', app + 'ai-file/ai-file-linux-x64']
				.map(path => record(path, elf(), { mode: 0o755 })),
			record(app + 'package.json', JSON.stringify({ name: 'AI Studio', main: './out/main.js', version: pkg.version, desktopName: 'ai-studio.desktop' })),
			record(app + 'product.json', JSON.stringify({ nameShort: 'AI Studio', nameLong: 'AI Studio', applicationName: 'ai-studio',
				urlProtocol: 'ai-studio', linuxIconName: 'ai-studio', version: pkg.version, commit })),
			record(app + 'out/main.js', 'stub'), record(app + 'out/cli.js', 'stub'), record(app + 'node_modules.asar', 'stub'),
			record(sqlite, elf()), record(watcher, elf()),
		],
	};
	const size = 2 + records.data.reduce((total, item) => total + Math.ceil(item.data.length / 1024), 0);
	records.control[0].data = Buffer.from(records.control[0].data.toString().replace('Installed-Size: 120', 'Installed-Size: ' + size));
	return records;
}

function archive(entries) {
	const chunks = [];
	for (const { data, ...fields } of entries) {
		const block = Buffer.alloc(512);
		new Header({ size: data.length, ...fields }).encode(block);
		chunks.push(block, data, Buffer.alloc((512 - data.length % 512) % 512));
	}
	return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}

function inspect(records, expected = commit) {
	return inspectSections(function* (key) {
		const bytes = archive(records[key]);
		// Exercise split headers, payloads and end markers.
		for (let at = 0; at < bytes.length; at += 747) { yield bytes.subarray(at, at + 747); }
	}, version, expected);
}

test('generated control, executable headers, desktop, launchers and native module records match the checkout', async () => {
	assert.equal(packageVersion(basename), version);
	const records = fixture();
	records.data.push(record('././@LongLink', './' + app + 'x'.repeat(160) + '\0', { type: 'NextFileHasLongPath' }), record(app + 'placeholder'));
	const installedKiB = Number(records.control[0].data.toString().match(/Installed-Size: (\d+)/)[1]);
	assert.deepEqual(await inspect(records), { installedKiB, commit, nativeModules: 2 });
	records.data.find(item => item.path === sqlite).path = sqlite.replace('.asar.unpacked', '');
	assert.deepEqual(await inspect(records), { installedKiB, commit, nativeModules: 2 });
	records.data.push(record(base + 'one-more', 'fixture'));
	await assert.rejects(inspect(records), /installed-size-mismatch/);
});

test('metadata, dependency versions, alternatives and both optional sandbox packages must match exactly', async () => {
	for (const [from, to] of [
		['Package: ai-studio', 'Package: other'], [version, version + '1'], ['amd64', 'arm64'],
		['libc6 (>= 2.28)', 'libc6'], [' | libgtk-4-1', ''], ['bubblewrap', ''], ['socat', ''],
		['team@example.invalid', 'bad'], ['Installed-Size: ', 'Installed-Size: 0'], ['Section:', 'Architecture: amd64\nSection:'],
	]) {
		const records = fixture();
		const original = records.control[0].data.toString();
		assert.ok(original.includes(from));
		records.control[0].data = Buffer.from(original.replace(from, to));
		await assert.rejects(inspect(records), /metadata|maintainer|installed-size/);
	}
});

test('unexpected maintainer scripts, extra control entries and an absent control are rejected without execution', async () => {
	for (const path of ['postinst', 'preinst', 'prerm', 'postrm', 'triggers', 'templates']) {
		const records = fixture();
		records.control.push(record(path, 'untrusted text only'));
		await assert.rejects(inspect(records), /unexpected-install-path/);
	}
	await assert.rejects(inspect({ ...fixture(), control: [] }), /missing-control/);
});

test('reject mismatched target, ELF architecture, incomplete app, desktop changes or wrong commit', async () => {
	for (const [path, change] of [
		[base + 'ai-studio', { data: elf(183) }], [sqlite, { data: elf(3) }], [watcher, { data: elf().subarray(0, 64) }],
		[base + 'bin/ai-studio', { mode: 0o644 }], [app + 'ai-file/ai-file-linux-x64', { mode: 0o666 }],
		[desktop, { data: Buffer.from(rendered('debian/studio.desktop').replace(' %F', ' --other %F')) }],
		[handler, { data: Buffer.from(rendered('debian/studio-url-handler.desktop').replace('--open-url', '--bad')) }],
		[launcher, { linkpath: '/usr/bin/unexpected' }], [app + 'package.json', { data: Buffer.from('{}') }],
	]) {
		const records = fixture();
		Object.assign(records.data.find(item => item.path === path), change);
		await assert.rejects(inspect(records));
	}
	for (const path of [sqlite, watcher, app + 'out/cli.js', app + 'node_modules.asar', launcher, desktop, handler, app + 'ai-file/ai-file-linux-x64']) {
		const records = fixture();
		records.data = records.data.filter(item => item.path !== path);
		await assert.rejects(inspect(records), /missing/);
	}
	await assert.rejects(inspect(fixture(), 'b'.repeat(40)), /wrong-product-or-commit/);
});

test('reject traversal, aliases, private files, links, duplicate and oversized records', async () => {
	for (const item of [
		record('/etc/example'), record('../unexpected'), record(base + '../other'), record(base + 'a\\b'),
		record(base + 'secret.log'), record(base + '.env'), record('etc/other'), record('./' + desktop),
		record(base + 'a', '', { type: 'Link', linkpath: 'elsewhere' }), record(base + 'f', '', { type: 'FIFO' }),
		record('././@LongLink', '../../outside\0', { type: 'NextFileHasLongPath' }),
		record(base + 'excessive', '', { size: 512 * 1024 ** 2 + 1 }),
	]) {
		const records = fixture();
		records.data.push(item);
		await assert.rejects(inspect(records));
	}
});

test('tar corruption, truncation, hidden trailing records and provider failures do not produce an inspection', async () => {
	const records = fixture();
	const good = archive(records.control);
	const damaged = Buffer.from(good);
	damaged[42] ^= 1;
	for (const invalid of [damaged, good.subarray(0, -513), Buffer.concat([good, good])]) {
		await assert.rejects(inspectSections(() => [invalid], version), /tar/);
	}
	await assert.rejects(inspectSections(function* () { yield good; throw new Error('dpkg-deb-unavailable'); }, version), /dpkg-deb-unavailable/);
});

test('SHA-256 covers every byte, rejects a short read, a growing file and a different digest', async () => {
	const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
	const chunks = [Buffer.from('a'), Buffer.from('bc')];
	assert.deepEqual(await packageDigest(chunks, 3, sha256), { bytes: 3, sha256 });
	for (const size of [0, 2, 4]) { await assert.rejects(packageDigest(chunks, size), /package-changed/); }
	await assert.rejects(packageDigest(chunks, 3, '0'.repeat(64)), /digest-mismatch/);
});

test('the only host commands consume a fixed inherited file descriptor without a shell or caller PATH', () => {
	for (const [section, mode] of [['control', '--ctrl-tarfile'], ['data', '--fsys-tarfile']]) {
		const [command, args, options] = debTarCommand(section, 17);
		assert.equal(command, '/usr/bin/dpkg-deb');
		assert.deepEqual(args, [mode, '/proc/self/fd/3']);
		assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore', 17]);
		assert.deepEqual(options.env, { PATH: '/usr/bin:/bin', LC_ALL: 'C' });
		assert.ok(!options.shell && options.timeout > 0);
	}
	assert.throws(() => debTarCommand('other', 1));
});

test('CLI has bounded, redacted non-success output for no package, invalid arguments or untrusted basenames', () => {
	const command = fileURLToPath(new URL('check-linux-deb.mjs', import.meta.url));
	for (const args of [[], ['../PRIVATE/' + basename], ['--PRIVATE'], [basename, '--sha256', 'PRIVATE'], [basename, '--commit', 'PRIVATE']]) {
		const child = spawnSync(process.execPath, [command, ...args], { encoding: 'utf8' });
		assert.equal(child.status, args.length ? 1 : 2);
		assert.ok(child.stdout.length < 512 && !child.stdout.includes('PRIVATE') && !child.stderr);
		const output = JSON.parse(child.stdout);
		assert.equal(output.releaseEligible, false);
		assert.equal(output.status, args.length ? 'failed' : 'blocked');
	}
	for (const file of ['/' + basename, basename + '.log', basename.replace('amd64', 'x64'), '--' + basename, 'C:\\private\\' + basename]) {
		assert.throws(() => packageVersion(file), /invalid-package/);
	}
});
