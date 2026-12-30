/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sign } from '@electron/osx-sign';
import { fileDigest, notarizeStudioImage, notaryOptions, verifyStudioBuild, verifyStudioSignature } from './studioNotary.ts';
import { getVersion } from '../lib/git.ts';

const root = path.resolve(import.meta.dirname, '../..');
const product = JSON.parse(await readFile(path.join(root, 'product.json'), 'utf8'));
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const args = process.argv.slice(2);
const releaseVersion = args.find(arg => arg.startsWith('--version='))?.slice('--version='.length) ?? manifest.version;
if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) {
	throw new Error('Build the macOS package on an Apple Silicon or Intel Mac.');
}
if (!/^[\w.-]+$/.test(releaseVersion)) {
	throw new Error('Invalid release version.');
}
for (const arg of args) {
	if (arg !== '--skip-build' && arg !== '--notarize' && !arg.startsWith('--version=')) {
		throw new Error(`Unknown argument: ${arg}`);
	}
}
const notary = notaryOptions(args.includes('--notarize'), process.env);
if (notary && !product.darwinBundleIdentifier) { throw new Error('Missing macOS application bundle identifier.'); }
const expected = {
	nameLong: product.nameLong, arch: process.arch, bundle: product.darwinBundleIdentifier,
	version: manifest.version + (product.quality && product.quality !== 'stable' ? '-' + product.quality : ''),
	commit: getVersion(root)
};

function run(command: string, commandArgs: string[], env = process.env): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, commandArgs, { cwd: root, stdio: 'inherit', env });
		child.on('error', reject);
		child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`)));
	});
}

const appName = `${product.nameLong}.app`;
const app = path.resolve(root, `../VSCode-darwin-${process.arch}`, appName);
const output = path.join(root, '.build/release');
const filename = `AI-Studio-${releaseVersion}-macOS-${process.arch}.dmg`;
const dmg = path.join(output, filename);
await mkdir(output, { recursive: true });
for (const target of [dmg, `${dmg}.sha256`, `${dmg}.notarization.json`]) {
	try {
		await lstat(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
		throw error;
	}
	throw new Error(`Refusing to overwrite ${target}`);
}
if (!args.includes('--skip-build')) {
	await run('npm', ['run', 'gulp', '--', `vscode-darwin-${process.arch}-min`], { ...process.env, CI: '1' });
}
await access(path.join(app, 'Contents/Resources/app/out/main.js'));
if (notary) { await verifyStudioBuild(app, expected); }

// Reuse Electron's signing implementation to sign nested frameworks and helpers.
// Ad-hoc signing makes local ARM64 builds runnable; it is not Developer ID notarization.
const identity = notary?.identity || process.env['CODESIGN_IDENTITY'] || '-';
await sign({
	app,
	platform: 'darwin',
	identity,
	identityValidation: identity !== '-',
	preAutoEntitlements: false,
	preEmbedProvisioningProfile: false,
	optionsForFile(file) {
		let name = 'app';
		if (file.includes(' Helper (GPU).app')) { name = 'helper-gpu'; }
		else if (file.includes(' Helper (Renderer).app')) { name = 'helper-renderer'; }
		else if (file.includes(' Helper (Plugin).app')) { name = 'helper-plugin'; }
		else if (file.includes(' Helper.app')) { name = 'helper'; }
		return {
			entitlements: path.join(root, 'build/azure-pipelines/darwin', `${name}-entitlements.plist`),
			hardenedRuntime: identity !== '-',
			timestamp: identity === '-' ? 'none' : undefined,
		};
	},
});

const stage = await mkdtemp(path.join(os.tmpdir(), 'ai-studio-dmg-'));
try {
	await run('/usr/bin/ditto', [app, path.join(stage, appName)]);
	const build = notary ? await verifyStudioBuild(path.join(stage, appName), expected) : undefined;
	const signature = notary ? await verifyStudioSignature(path.join(stage, appName), product.darwinBundleIdentifier) : undefined;
	await symlink('/Applications', path.join(stage, 'Applications'));
	await run('/usr/bin/hdiutil', ['create', '-volname', product.nameLong, '-srcfolder', stage, '-format', 'UDZO', '-fs', 'HFS+', dmg]);
	await run('/usr/bin/hdiutil', ['verify', dmg]);
	const evidence = notary && signature ? await notarizeStudioImage(dmg, signature.team, notary, undefined, undefined,
		id => console.log(`Notarization submission ID: ${id}`)) : undefined;
	const sha256 = await fileDigest(dmg);
	await writeFile(`${dmg}.sha256`, `${sha256}  ${filename}\n`, { flag: 'wx' });
	if (evidence) {
		const report = {
			filename, sha256, releaseLabel: releaseVersion, ...build, arch: process.arch, darwinRelease: os.release(), verifiedAt: new Date().toISOString(),
			bundle: product.darwinBundleIdentifier, appCDHash: signature?.cdhash, ...evidence, notarized: true, installSmoke: 'not-run'
		};
		await writeFile(`${dmg}.notarization.json`, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
	}
	console.log(`Created ${dmg}\nSigning: ${evidence ? 'Developer ID (notarized and stapled)' : identity === '-' ? 'ad-hoc (not notarized)' : 'signed (not notarized)'}`);
} finally {
	await rm(stage, { recursive: true, force: true });
}
