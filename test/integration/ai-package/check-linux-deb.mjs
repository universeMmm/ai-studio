/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Header } from 'tar';
import { recommendedDeps, referenceGeneratedDepsByArch } from '../../../build/linux/debian/dep-lists.ts';
import { isStudioDebMaintainer } from '../../../build/linux/studioDeb.ts';

const root = new URL('../../../', import.meta.url);
const source = name => readFileSync(new URL(name, root), 'utf8');
const pkg = JSON.parse(source('package.json'));
const product = JSON.parse(source('product.json'));
const name = product.applicationName;
const share = 'usr/share/';
const base = share + name + '/';
const app = base + 'resources/app/';
const modules = [app + 'node_modules.asar.unpacked/', app + 'node_modules/'];
const nativeModule = path => path.endsWith('.node') && modules.find(prefix => path.startsWith(prefix));
const mib = 1024 * 1024;
const maxPackage = 512 * mib;
const target = { distribution: 'Ubuntu', version: '22.04', platform: 'linux', arch: 'x64', format: 'deb', architecture: 'amd64' };
const common = { phase: 'offline-inspection-only', target, releaseEligible: false };

class InspectionError extends Error {
	constructor(code, blocked = false) {
		super(code);
		this.blocked = blocked;
	}
}

function check(ok, code) {
	if (!ok) { throw new InspectionError(code); }
}

export function packageVersion(file) {
	if (!file) { throw new InspectionError('package-required', true); }
	const prefix = name + '_' + pkg.version + '-';
	check(typeof file === 'string' && file.startsWith(prefix) && /^[1-9]\d{0,11}_amd64\.deb$/.test(file.slice(prefix.length)), 'invalid-package-basename');
	return file.slice(name.length + 1, -'_amd64.deb'.length);
}

function template(file, variables = {}) {
	const values = {
		NAME: name, NAME_LONG: product.nameLong, NAME_SHORT: product.nameShort, ICON: product.linuxIconName,
		EXEC: '/' + base + name, APPNAME: name, PRODNAME: product.nameLong, URLPROTOCOL: product.urlProtocol,
		ARCHITECTURE: 'amd64', LICENSE: product.licenseName, ...variables,
	};
	const value = source('resources/' + file).replace(/@@([A-Z_]+)@@/g, (_, field) => values[field] ?? '@@');
	check(!value.includes('@@'), 'unknown-project-template');
	return value;
}

const launcher = 'usr/bin/' + name;
const entries = new Map([
	[share + 'applications/' + name + '.desktop', template('linux/debian/studio.desktop')],
	[share + 'applications/' + name + '-url-handler.desktop', template('linux/debian/studio-url-handler.desktop')],
	[share + 'appdata/' + name + '.appdata.xml', template('linux/debian/studio.appdata.xml')],
	[share + 'mime/packages/' + name + '-workspace.xml', template('linux/code-workspace.xml')],
	[share + 'bash-completion/completions/' + name, template('completions/bash/code')],
	[share + 'zsh/vendor-completions/_' + name, template('completions/zsh/_code').replaceAll('VS code', product.nameShort)],
	[base + 'bin/' + name, template('linux/bin/code.sh')],
]);
const icon = share + 'pixmaps/' + product.linuxIconName + '.png';
const binaries = new Set([base + name, base + 'chrome-sandbox', base + 'chrome_crashpad_handler', app + 'ai-file/ai-file-linux-x64']);
const manifests = new Set([app + 'package.json', app + 'product.json']);
const required = new Set([...entries.keys(), icon, launcher, ...binaries, ...manifests, app + 'out/main.js', app + 'out/cli.js', app + 'node_modules.asar']);
const paths = [...required];

function validateElf(data, size, addon) {
	check(data.length === 64 && data.subarray(0, 7).equals(Buffer.from([127, 69, 76, 70, 2, 1, 1]))
		&& data.readUInt16LE(18) === 62 && data.readUInt32LE(20) === 1 && data.readUInt16LE(52) === 64
		&& (data.readUInt16LE(16) === 3 || !addon && data.readUInt16LE(16) === 2)
		&& data.readBigUInt64LE(32) >= 64n && data.readUInt16LE(54) === 56 && data.readUInt16LE(56) > 0
		&& data.readBigUInt64LE(32) + 56n * BigInt(data.readUInt16LE(56)) <= BigInt(size), 'wrong-or-truncated-elf-header');
}

function validateManifest(file, data, expectedCommit) {
	let parsed;
	try { parsed = JSON.parse(data.toString('utf8')); }
	catch { throw new InspectionError('invalid-manifest'); }
	const version = pkg.version + (product.quality && product.quality !== 'stable' ? '-' + product.quality : '');
	check(parsed?.version === version, 'wrong-client-version');
	if (file === app + 'package.json') {
		check(parsed.name === product.nameShort && parsed.main === './out/main.js' && parsed.desktopName === name + '.desktop', 'wrong-main-entry');
		return;
	}
	check(['nameShort', 'nameLong', 'applicationName', 'linuxIconName', 'urlProtocol', 'quality'].every(key => parsed[key] === product[key])
		&& typeof parsed.commit === 'string' && /^[0-9a-f]{40}$/.test(parsed.commit)
		&& (!expectedCommit || parsed.commit === expectedCommit), 'wrong-product-or-commit');
	return parsed.commit;
}

function validateControl(data, version) {
	const control = data.toString('utf8');
	const size = control.match(/^Installed-Size: ([1-9]\d{0,7})$/m)?.[1];
	const maintainer = control.match(/^Maintainer: (.+)$/m)?.[1];
	check(isStudioDebMaintainer(maintainer), 'invalid-maintainer');
	check(size && Number(size) <= 2 * 1024 * 1024, 'invalid-installed-size');
	const expected = template('linux/debian/studio-control.template', {
		VERSION: version, MAINTAINER: maintainer, DEPENDS: referenceGeneratedDepsByArch.amd64.join(', '),
		RECOMMENDS: recommendedDeps.join(', '), INSTALLEDSIZE: size,
	});
	// This is a check against this checkout's generated package, not a general Debian validator.
	check(data.equals(Buffer.from(expected)), 'metadata-or-dependency-mismatch');
	return Number(size);
}

function normalized(raw, directory) {
	const name = raw.replace(/^\.\//, '');
	const path = directory ? name.replace(/\/$/, '') : name;
	if (directory && (raw === './' || raw === '.')) { return '.'; }
	check(path.length <= 2048 && !/[\p{Cc}\\\uFFFD]/u.test(path)
		&& path.split('/').every(part => part && part !== '.' && part !== '..'), 'unsafe-archive-path');
	return path;
}

// dpkg-deb emits an uncompressed tar stream. Parse a bounded subset, including
// GNU long names, without extracting, following links or auto-unzipping bodies.
async function scan(stream, control, visit) {
	const seen = new Set();
	const limit = control ? 2 * mib : 2 * 1024 * mib;
	let bytes = 0, names = 0, zeros = 0, installedKiB = 0;
	let carry = Buffer.alloc(0), pendingName, entry;
	for await (const chunk of stream) {
		bytes += chunk.length;
		check(bytes <= limit, 'archive-too-large');
		let data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
		while (data.length >= 512) {
			if (entry) {
				const take = Math.min(entry.remaining, data.length - data.length % 512);
				const copied = Math.min(take, entry.capture.length - entry.position);
				if (copied) { data.copy(entry.capture, entry.position, 0, copied); }
				entry.position += copied;
				entry.remaining -= take;
				data = data.subarray(take);
				if (!entry.remaining) {
					if (entry.long) {
						check(entry.capture.at(-1) === 0, 'invalid-long-name');
						pendingName = entry.capture.subarray(0, -1).toString('utf8');
						normalized(pendingName, true);
					} else {
						visit(entry.path, entry.header, entry.capture);
					}
					entry = undefined;
				}
				continue;
			}
			const block = data.subarray(0, 512);
			data = data.subarray(512);
			if (block.every(byte => !byte)) { zeros++; continue; }
			const header = new Header(block);
			check(!zeros && header.cksumValid && Number.isSafeInteger(header.size) && header.size >= 0 && header.size <= maxPackage, 'invalid-tar-header');
			const long = header.type === 'NextFileHasLongPath';
			const directory = header.type === 'Directory';
			if (long) { check(!pendingName && header.size > 1 && header.size <= 2049 && header.path === '././@LongLink', 'invalid-long-name'); }
			const path = long ? '' : normalized(pendingName ?? header.path, directory);
			pendingName = undefined;
			const link = !control && path === launcher;
			check(link ? header.type === 'SymbolicLink' && header.linkpath === '../share/' + name + '/bin/' + name && !header.size
				: (long || directory || header.type === 'File') && !header.linkpath, 'unsupported-link-or-entry');
			if (!long) {
				names += path.length;
				check(names <= 16 * mib && seen.size < 100000 && !seen.has(path), 'duplicate-or-excess-entries');
				seen.add(path);
				if (directory) {
					check(path === '.' || !control && (path.startsWith(base) || paths.some(file => file.startsWith(path + '/'))), 'unexpected-directory');
					if (path + '/' === base || path.startsWith(base)) { installedKiB++; }
					continue;
				}
				if (link) { installedKiB++; visit(path, header); continue; }
				installedKiB += Math.ceil(header.size / 1024);
				check(control ? path === 'control' : path.startsWith(base) || required.has(path), 'unexpected-install-path');
				check(!/(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|[^/]*\.(?:log|pem|pfx|key))(?:\/|$)/i.test(path), 'unexpected-private-file');
				check(Number.isInteger(header.mode) && !(header.mode & 0o022), 'writable-package-file');
			}
			const binary = binaries.has(path) || nativeModule(path);
			const text = long || control || entries.has(path) || manifests.has(path);
			if (text) { check(header.size > 0 && header.size <= mib, 'invalid-metadata-size'); }
			const capture = Buffer.alloc(text ? header.size : Math.min(header.size, binary ? 64 : path === icon ? 8 : 0));
			if (!header.size) { visit(path, header, capture); continue; }
			entry = { path, long, header, capture, position: 0, remaining: Math.ceil(header.size / 512) * 512 };
		}
		carry = data;
	}
	check(!carry.length && !entry && !pendingName && zeros >= 2, 'truncated-tar');
	return installedKiB;
}

// Separate the stream checks from the file digest and dpkg-deb exit status.
// Synthetic test streams alone cannot produce a successful CLI report.
export async function inspectSections(stream, version, expectedCommit) {
	let installedKiB, commit;
	await scan(stream('control'), true, (_path, _header, data) => {
		installedKiB = validateControl(data, version);
	});
	check(installedKiB, 'missing-control');
	const missing = new Set(required);
	let sqlite = false, watcher = false, nativeModules = 0;
	const calculated = await scan(stream('data'), false, (path, header, data) => {
		if (path === launcher) { missing.delete(path); return; }
		if (missing.has(path)) { check(header.size > 0, 'empty-required-file'); missing.delete(path); }
		if (entries.has(path)) { check(data.equals(Buffer.from(entries.get(path))), 'desktop-or-launcher-mismatch'); }
		if (manifests.has(path)) { commit = validateManifest(path, data, expectedCommit) ?? commit; }
		if (path === icon) { check(data.equals(Buffer.from('89504e470d0a1a0a', 'hex')), 'missing-png-header'); }
		if (binaries.has(path) || path === base + 'bin/' + name) { check((header.mode & 0o111) === 0o111, 'non-executable-entry'); }
		if (binaries.has(path)) { validateElf(data, header.size, false); }
		const prefix = nativeModule(path);
		if (prefix) {
			validateElf(data, header.size, true);
			nativeModules++;
			const relative = path.slice(prefix.length);
			sqlite ||= relative.startsWith('@vscode/sqlite3/');
			watcher ||= /^@parcel\/watcher(?:-linux-x64-glibc)?\//.test(relative);
		}
	});
	check(!missing.size, 'missing-client-files');
	check(sqlite && watcher, 'missing-native-modules');
	check(installedKiB === calculated, 'installed-size-mismatch');
	return { installedKiB, commit, nativeModules };
}

// Pin each directory with O_NOFOLLOW. Never interpret a user path relative to
// the working directory, or feed an archive member name to a command.
async function openPackage(file) {
	if (process.platform !== 'linux') { throw new InspectionError('linux-host-required', true); }
	const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
	const handles = [];
	try {
		let directory = fileURLToPath(root);
		for (const component of ['.build', 'linux', 'deb', 'amd64', 'deb']) {
			const handle = await open(resolve(directory, component), flags | constants.O_DIRECTORY);
			handles.push(handle);
			directory = '/proc/self/fd/' + handle.fd;
		}
		const path = resolve(directory, file);
		const before = await lstat(path, { bigint: true });
		check(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt(maxPackage), 'invalid-package-file');
		const handle = await open(path, flags);
		handles.push(handle);
		const unchanged = async () => {
			for (const item of [await handle.stat({ bigint: true }), await lstat(path, { bigint: true })]) {
				check(['ino', 'dev', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every(key => before[key] === item[key]), 'package-changed');
			}
		};
		await unchanged();
		return { handle, unchanged, bytes: Number(before.size), close: () => Promise.all(handles.map(item => item.close())) };
	} catch (error) {
		await Promise.allSettled(handles.map(item => item.close()));
		if (error instanceof InspectionError) { throw error; }
		throw new InspectionError(error.code === 'ENOENT' ? 'package-or-procfs-unavailable' : 'package-path-inaccessible', true);
	}
}

export function debTarCommand(section, fd) {
	check(['control', 'data'].includes(section) && Number.isSafeInteger(fd) && fd >= 0, 'invalid-archive-request');
	const mode = section === 'control' ? '--ctrl-tarfile' : '--fsys-tarfile';
	return ['/usr/bin/dpkg-deb', [mode, '/proc/self/fd/3'], {
		// No shell, pager, inherited command search path or unbounded error log.
		env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore', fd],
		timeout: 120000, killSignal: 'SIGKILL',
	}];
}

async function* tarStream(handle, section) {
	const tool = spawn(...debTarCommand(section, handle.fd));
	const end = new Promise(resolve => {
		tool.once('error', () => resolve('dpkg-deb-unavailable'));
		tool.once('close', (code, signal) => resolve(signal ? 'dpkg-deb-interrupted' : code === 0 ? undefined : 'invalid-deb'));
	});
	try {
		for await (const data of tool.stdout) { yield data; }
		const failure = await end;
		if (failure) { throw new InspectionError(failure, failure !== 'invalid-deb'); }
	} finally {
		if (tool.pid && tool.exitCode === null && !tool.signalCode) { tool.kill('SIGKILL'); }
		await end;
	}
}

export async function packageDigest(stream, expectedSize, expectedDigest) {
	const hash = createHash('sha256');
	let bytes = 0;
	for await (const chunk of stream) {
		bytes += chunk.length;
		check(bytes <= expectedSize && bytes <= maxPackage, 'package-changed');
		hash.update(chunk);
	}
	check(bytes === expectedSize && bytes > 0, 'package-changed');
	const sha256 = hash.digest('hex');
	check(expectedDigest === undefined || expectedDigest === sha256, 'digest-mismatch');
	return { bytes, sha256 };
}

export async function inspectLinuxDeb(file, { sha256, commit } = {}) {
	const version = packageVersion(file);
	check(sha256 === undefined || /^[0-9a-f]{64}$/.test(sha256), 'invalid-expected-digest');
	check(commit === undefined || /^[0-9a-f]{40}$/.test(commit), 'invalid-expected-commit');
	const archive = await openPackage(file);
	try {
		const stream = archive.handle.createReadStream({ start: 0, end: archive.bytes - 1, autoClose: false });
		const digest = await packageDigest(stream, archive.bytes, sha256);
		await archive.unchanged();
		const inspected = await inspectSections(section => tarStream(archive.handle, section), version, commit);
		await archive.unchanged();
		return {
			...common, status: 'inspected', package: name, version, ...digest, comparedDigest: !!sha256, comparedCommit: !!commit,
			...inspected, dependencies: referenceGeneratedDepsByArch.amd64, recommends: recommendedDeps, electronTarget: pkg.devDependencies.electron,
			nativeABI: 'unverified', signature: 'unchecked', installed: 'untested', desktop: 'untested',
		};
	} finally { await archive.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const { positionals, values } = parseArgs({ allowPositionals: true, options: { sha256: { type: 'string' }, commit: { type: 'string' } } });
		check(positionals.length <= 1, 'expected-one-package');
		console.log(JSON.stringify(await inspectLinuxDeb(positionals[0], values), null, 2));
	} catch (error) {
		const blocked = error instanceof InspectionError && error.blocked;
		const reason = error instanceof InspectionError ? error.message : 'invalid-arguments-or-unreadable-archive';
		console.log(JSON.stringify({ ...common, status: blocked ? 'blocked' : 'failed', reason }));
		process.exitCode = blocked ? 2 : 1;
	}
}
