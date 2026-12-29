/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

/** Emit a reviewable plan only. No package commands, environment mutation or signing credentials. */
export function windowsInternalPlan(commit) {
	if (commit !== undefined) { assert.match(commit, /^[0-9a-f]{40}$/, 'Expected the full lowercase checkout commit'); }
	const pkg = JSON.parse(source('package.json'));
	const product = JSON.parse(source('product.json'));
	const lock = JSON.parse(source('package-lock.json')).packages;
	const node = source('.nvmrc').trim();
	const electron = lock['node_modules/electron'].version;
	const innoSetup = lock['node_modules/innosetup'].version;
	assert.match(node, /^\d+\.\d+\.\d+$/);
	assert.equal(electron, pkg.devDependencies.electron);
	assert.equal(source('.npmrc').match(/^target="([^"]+)"\s*$/m)?.[1], electron);
	assert.equal(pkg.version, lock[''].version);
	assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
	assert.equal(pkg.main, './out/main.js');
	assert.equal(product.quality ?? 'dev', 'dev', 'Only the internal development configuration is supported');
	assert.ok(!product.win32VersionedUpdate, 'Review versioned resource paths before using this plan');
	assert.equal(product.nameShort, 'AI Studio');
	assert.equal(product.applicationName, 'ai-studio');
	assert.match(product.win32x64UserAppId, /^\{\{[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}\}$/i);
	assert.notEqual(product.win32x64UserAppId, product.win32x64AppId);
	for (const key of ['nameLong', 'win32DirName', 'win32NameVersion', 'win32RegValueName', 'win32ShellNameShort',
		'win32MutexName', 'win32TunnelMutex', 'win32TunnelServiceMutex', 'tunnelApplicationName', 'win32x64AppId', 'win32AppUserModelId']) {
		assert.ok(typeof product[key] === 'string' && product[key].trim(), 'Missing Inno Setup product field ' + key);
	}
	const builtIns = product.builtInExtensions.filter(item => !item.platforms || item.platforms.includes('win32'))
		.map(({ name, version }) => ({ name, version }));
	for (const item of builtIns) { assert.match(item.name, /^[a-z0-9-]+\.[a-z0-9-]+$/i); }

	return {
		phase: 'parameters-only', distribution: 'internal-only', releaseEligible: false,
		platform: 'win32', arch: 'x64', target: 'user', quality: 'dev',
		commit: commit ?? null, environment: commit ? { BUILD_SOURCEVERSION: commit } : {},
		tools: { node, npm: '<11.2.0', electron, innoSetup, sdk: 'signtool.exe', compiler: 'MSVC x64' },
		installerVersion: pkg.version,
		product: {
			nameShort: product.nameShort, applicationName: product.applicationName, version: product.quality ? pkg.version + '-' + product.quality : pkg.version,
			main: pkg.main, win32x64UserAppId: product.win32x64UserAppId, win32AppUserModelId: product.win32AppUserModelId,
		},
		builtIns,
		steps: [
			['npm', 'ci', '--no-audit', '--no-fund'],
			['npm', 'run', 'gulp', 'vscode-win32-x64-min'],
			['npm', 'run', 'gulp', 'vscode-win32-x64-inno-updater'],
			['npm', 'run', 'gulp', 'vscode-win32-x64-user-setup'],
		],
		client: '../VSCode-win32-x64',
		setup: '.build/win32-x64/user-setup/VSCodeSetup.exe',
		signingRequested: false, signature: 'unchecked', windows11Install: 'pending',
		nativeFileHelper: 'resources/app/ai-file/ai-file-win32-x64.exe',
	};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	assert.ok(process.argv.length <= 3, 'Usage: node scripts/ai-win32-internal.mjs [commit]');
	console.log(JSON.stringify(windowsInternalPlan(process.argv[2]), null, 2));
}
