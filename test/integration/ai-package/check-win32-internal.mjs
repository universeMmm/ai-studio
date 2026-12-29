/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, open, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectWindowsHelper } from '../../../native/ai-file/build.mjs';
import { windowsInternalPlan } from '../../../scripts/ai-win32-internal.mjs';

async function required(path) {
	const item = await lstat(path);
	assert.ok(item.isFile() && item.size > 0, 'Expected a nonempty ordinary file at ' + path);
}

async function manifest(path) {
	await required(path);
	return JSON.parse(await readFile(path, 'utf8'));
}

// Inspect the PE machine field without loading the module or running the installer.
async function inspectPE(path, kind = 'client') {
	await required(path);
	const file = await open(path, 'r');
	try {
		const before = await file.stat();
		const header = Buffer.alloc(64);
		assert.equal((await file.read(header, 0, 64, 0)).bytesRead, 64, 'Truncated executable');
		assert.equal(header.readUInt16LE(0), 0x5a4d, 'Missing DOS header');
		const offset = header.readUInt32LE(0x3c);
		assert.ok(offset >= 64 && offset + 24 <= before.size, 'Invalid PE header offset');
		assert.equal((await file.read(header, 0, 6, offset)).bytesRead, 6);
		assert.equal(header.readUInt32LE(0), 0x4550, 'Missing PE signature');
		const machine = header.readUInt16LE(4);
		// The Inno bootstrap and updater can be x86 even for an x64 client.
		assert.ok(machine === 0x8664 || kind !== 'client' && machine === 0x14c, 'Unexpected architecture at ' + path);
		if (kind !== 'installer') { return machine === 0x8664 ? 'x64' : 'ia32'; }
		const hash = createHash('sha256');
		for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) { hash.update(chunk); }
		const after = await file.stat();
		assert.ok(before.size === after.size && before.mtimeMs === after.mtimeMs, 'Installer changed during inspection');
		return { bytes: before.size, sha256: hash.digest('hex') };
	} finally { await file.close(); }
}

async function inspectLaunchers(client, identity, commit) {
	const path = join(client, 'bin', identity.applicationName);
	await required(join(client, 'resources', 'app', 'out', 'cli.js'));
	await required(path);
	await required(path + '.cmd');
	const cmd = (await readFile(path + '.cmd', 'utf8')).replaceAll('\\', '/').split(/\r?\n/).map(line => line.trim());
	assert.ok(cmd.includes('set ELECTRON_RUN_AS_NODE=1')
		&& cmd.includes('"%~dp0../' + identity.nameShort + '.exe" "%~dp0../resources/app/out/cli.js" %*'), 'Unexpected Windows CLI launcher');
	const shell = await readFile(path, 'utf8');
	const lines = shell.split(/\r?\n/).map(line => line.trim());
	const targets = lines.filter(line => line.startsWith('CLI='));
	assert.ok(lines.includes('NAME="' + identity.nameShort + '"') && lines.includes('APP_NAME="' + identity.applicationName + '"')
		&& lines.includes('COMMIT="' + commit + '"') && lines.includes('ELECTRON="$VSCODE_PATH/$NAME.exe"')
		&& lines.includes('ELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" "$@"') && targets.length > 0
		&& targets.every(line => line.includes('"$VSCODE_PATH/resources/app/out/cli.js"')), 'Unexpected shell CLI launcher');
}

// Run before Inno sees its input directory and again with the final evidence.
// Electron's resource mutators must leave this standalone helper unchanged.
export async function inspectPackagedHelper(root, plan) {
	const path = plan.client + '/' + plan.nativeFileHelper;
	const destination = resolve(root, path);
	const directory = dirname(destination);
	assert.ok((await lstat(directory)).isDirectory(), 'Expected a local AI helper directory');
	const packed = await inspectWindowsHelper(destination, plan.arch);
	assert.deepEqual(await readdir(directory), [basename(path)], 'Unexpected AI helper directory contents');
	const compiled = await inspectWindowsHelper(join(root, '.build', 'ai-file', basename(path)), plan.arch);
	assert.deepEqual(packed, compiled, 'Packaged AI file helper does not match the compiled binary');
	return { path, ...packed };
}

export async function inspectWindowsInternal(root, commit) {
	assert.ok(commit, 'A checkout commit is required to inspect outputs');
	const plan = windowsInternalPlan(commit);
	const client = resolve(root, plan.client);
	const app = join(client, 'resources', 'app');
	const setup = resolve(root, plan.setup);
	const desktop = await manifest(join(app, 'product.json'));
	const pkg = await manifest(join(app, 'package.json'));
	const configured = await manifest(join(dirname(setup), 'product.json'));
	const { main, ...identity } = plan.product;
	for (const [key, value] of Object.entries({ ...identity, commit })) {
		assert.equal(desktop[key], value, 'Unexpected product field ' + key);
	}
	assert.equal(desktop.quality ?? 'dev', plan.quality);
	assert.deepEqual(configured, { ...desktop, target: 'user' }, 'Setup product must match the client and target the current user');
	assert.equal(pkg.name, identity.nameShort);
	assert.equal(pkg.version, identity.version);
	assert.equal(pkg.main, main);
	await required(join(app, main));
	await required(join(app, 'node_modules.asar'));
	await inspectPE(join(client, identity.nameShort + '.exe'));
	await required(join(client, identity.nameShort + '.VisualElementsManifest.xml'));
	await inspectLaunchers(client, identity, commit);
	const nativeFileHelper = await inspectPackagedHelper(root, plan);
	const updaterArch = await inspectPE(join(client, 'tools', 'inno_updater.exe'), 'updater');
	assert.equal(await inspectPE(join(client, 'tools', 'vcruntime140.dll'), 'updater'), updaterArch, 'Updater runtime architecture mismatch');
	for (const { name, version } of plan.builtIns) {
		const extension = await manifest(join(app, 'extensions', name, 'package.json'));
		assert.equal(extension.publisher + '.' + extension.name, name);
		assert.equal(extension.version, version, 'Unexpected extension version for ' + name);
	}
	const unpacked = join(app, 'node_modules.asar.unpacked');
	const modules = (await readdir(unpacked, { recursive: true })).filter(name => name.endsWith('.node'));
	const normalized = modules.map(name => name.replaceAll('\\', '/'));
	// These are the bindings required by the locked packages' JS loaders.
	// Packaging excludes Parcel's Debug build but keeps the Release fallback.
	assert.ok(normalized.includes('@vscode/sqlite3/build/Release/vscode-sqlite3.node'), 'Missing native dependency @vscode/sqlite3');
	assert.ok(normalized.includes('@parcel/watcher-win32-x64/watcher.node') || normalized.includes('@parcel/watcher/build/Release/watcher.node'),
		'Missing native dependency @parcel/watcher');
	for (const name of modules) { await inspectPE(join(unpacked, name)); }
	const installer = await inspectPE(setup, 'installer');
	return {
		phase: 'file-inspection-only', distribution: plan.distribution, releaseEligible: false,
		commit, version: pkg.version, target: plan.target, platform: plan.platform, arch: plan.arch,
		client: plan.client + '/' + identity.nameShort + '.exe', setup: plan.setup, ...installer,
		extensions: plan.builtIns, nativeModulesChecked: modules.length, updaterArch,
		signature: 'unchecked', windows11Install: 'pending', nativeFileHelper,
	};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const helperOnly = process.argv.length === 4 && process.argv[3] === '--helper-only';
	assert.ok(process.argv.length === 3 || helperOnly, 'Usage: node test/integration/ai-package/check-win32-internal.mjs <commit> [--helper-only]');
	const root = fileURLToPath(new URL('../../../', import.meta.url));
	const commit = process.argv[2];
	const report = helperOnly ? await inspectPackagedHelper(root, windowsInternalPlan(commit)) : await inspectWindowsInternal(root, commit);
	console.log(JSON.stringify(report, null, 2));
}
