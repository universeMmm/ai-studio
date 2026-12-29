/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import product from '../../product.json' with { type: 'json' };
import type { DebianArchString } from './debian/types.ts';
import type { RpmArchString } from './rpm/types.ts';

/** createAsar can skip, unpack or duplicate files. Inspect both physical trees
 * without treating node_modules.asar itself as a directory. */
export function getNativeModuleFiles(buildDir: string): string[] {
	const app = path.join(buildDir, 'resources', 'app');
	const files: string[] = [];
	for (const name of ['node_modules', 'node_modules.asar.unpacked']) {
		const directory = path.join(app, name);
		const stat = lstatSync(directory, { throwIfNoEntry: false });
		if (!stat) { continue; }
		if (!stat.isDirectory()) { throw new Error('Expected a native module directory: ' + directory); }
		// Recursive readdir can follow directory symlinks outside the package.
		const pending = [directory];
		while (pending.length) {
			const parent = pending.pop()!;
			for (const entry of readdirSync(parent, { withFileTypes: true })) {
				if (entry.isDirectory()) {
					pending.push(path.join(parent, entry.name));
				} else if (entry.isFile() && entry.name.endsWith('.node')) {
					files.push(path.join(parent, entry.name));
				}
			}
		}
	}
	if (!files.length) {
		throw new Error('No native modules found under node_modules or node_modules.asar.unpacked in ' + app);
	}
	return files.sort();
}

const helperArchitectures = {
	amd64: 'x64', x86_64: 'x64',
	armhf: 'arm', armv7hl: 'arm',
	arm64: 'arm64', aarch64: 'arm64',
} satisfies Record<DebianArchString | RpmArchString, string>;

export function getDependencyFiles(buildDir: string, applicationName: string, arch: DebianArchString | RpmArchString): string[] {
	const files = getNativeModuleFiles(buildDir);
	// Release builds mix in the CLI separately. Local builds can lack it.
	const tunnel = path.join(buildDir, 'bin', product.tunnelApplicationName);
	const tunnelStat = lstatSync(tunnel, { throwIfNoEntry: false });
	if (tunnelStat) {
		if (!tunnelStat.isFile()) { throw new Error('Expected a tunnel binary: ' + tunnel); }
		files.push(tunnel);
	}
	// Older trees have no AI file helper. If packaged, its linked libraries
	// must pass the same dependency comparison as the Electron binaries.
	const helperDir = path.join(buildDir, 'resources', 'app', 'ai-file');
	const helperDirStat = lstatSync(helperDir, { throwIfNoEntry: false });
	if (helperDirStat) {
		const helper = path.join(helperDir, 'ai-file-linux-' + helperArchitectures[arch]);
		if (!helperDirStat.isDirectory() || !lstatSync(helper, { throwIfNoEntry: false })?.isFile()) {
			throw new Error('Missing target-native AI file helper: ' + helper);
		}
		files.push(helper);
	}
	files.push(path.join(buildDir, applicationName), path.join(buildDir, 'chrome-sandbox'), path.join(buildDir, 'chrome_crashpad_handler'));
	return files;
}
