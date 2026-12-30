/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { chmod, copyFile, cp, lstat, mkdir, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };
import product from '../../product.json' with { type: 'json' };
import { recommendedDeps, referenceGeneratedDepsByArch } from './debian/dep-lists.ts';
import type { DebianArchString } from './debian/types.ts';

const name = product.applicationName;
const share = 'usr/share';
const cli = '../share/' + name + '/bin/' + name;
const resources = join(import.meta.dirname, '../../resources');

/** A single explicit name and mailbox, never another control field or an upstream default. */
export function isStudioDebMaintainer(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > 256 || /[\p{C}\p{Zl}\p{Zp}:]|@@/u.test(value)) { return false; }
	const match = /^([^<>@]+) <([^<>@\s]+)@([a-z0-9.-]+)>$/i.exec(value);
	if (!match) { return false; }
	const [, display, mailbox, domain] = match;
	return display === display.trim() && !/\bmicrosoft\b/i.test(display) && !/(?:^|\.)microsoft\.com$/i.test(domain)
		&& mailbox.length <= 64 && mailbox.split('.').every(part => /^[a-zA-Z0-9!#$%&'*+/=?^_\x60{|}~-]+$/.test(part))
		&& domain.includes('.') && domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export function requireStudioDebMaintainer(value: unknown): string {
	if (!isStudioDebMaintainer(value)) {
		throw new Error('Set AI_STUDIO_DEB_MAINTAINER to the package maintainer\'s name and email in Name <address> format.');
	}
	return value;
}

async function render(file: string, fields: Record<string, string> = {}): Promise<string> {
	const values: Record<string, string> = {
		NAME: name, NAME_LONG: product.nameLong, NAME_SHORT: product.nameShort,
		EXEC: '/' + share + '/' + name + '/' + name, ICON: product.linuxIconName,
		URLPROTOCOL: product.urlProtocol, LICENSE: product.licenseName, APPNAME: name, ...fields,
	};
	const template = await readFile(join(resources, file), 'utf8');
	const text = template.replace(/@@([A-Z_]+)@@/g, (_, field: string) => values[field] ?? '@@');
	if (text.includes('@@')) { throw new Error('Unresolved AI Studio template field in ' + file); }
	return text;
}

function control(arch: DebianArchString, maintainer: string, revision: string, size: string) {
	if (!/^[1-9]\d{0,11}$/.test(revision) || !/^[1-9]\d{0,7}$/.test(size)) {
		throw new Error('Invalid AI Studio package revision or size.');
	}
	return render('linux/debian/studio-control.template', {
		MAINTAINER: requireStudioDebMaintainer(maintainer),
		ARCHITECTURE: arch, VERSION: pkg.version + '-' + revision, INSTALLEDSIZE: size,
		DEPENDS: referenceGeneratedDepsByArch[arch].join(', '), RECOMMENDS: recommendedDeps.join(', '),
	});
}

interface StudioDebOptions {
	readonly destination: string;
	readonly arch: DebianArchString;
	readonly maintainer: string;
}

/** Stage the complete package without running install hooks. dpkg owns the CLI link. */
export async function prepareStudioDeb(options: StudioDebOptions & {
	readonly binaryDir: string;
	readonly revision: number;
	readonly dependencies: readonly string[];
}): Promise<void> {
	const { destination, binaryDir, arch, maintainer } = options;
	requireStudioDebMaintainer(maintainer);
	if (JSON.stringify(options.dependencies) !== JSON.stringify(referenceGeneratedDepsByArch[arch])) {
		throw new Error('Generated AI Studio dependencies do not match the Debian reference list.');
	}

	// Require a fresh staging root, even when invoked outside the Gulp cleanup task.
	await mkdir(dirname(destination), { recursive: true });
	await mkdir(destination);
	const app = join(destination, share, name);
	await mkdir(dirname(app), { recursive: true });
	let installedKiB = 0;
	await cp(binaryDir, app, {
		recursive: true,
		filter: async file => {
			const stat = await lstat(file);
			if (!stat.isFile() && !stat.isDirectory()) { throw new Error('Unexpected link or device in AI Studio client.'); }
			installedKiB += stat.isDirectory() ? 1 : Math.ceil(stat.size / 1024);
			return true;
		},
	});
	await chmod(join(app, 'bin', name), 0o755);
	await mkdir(join(destination, 'usr/bin'), { recursive: true });
	await symlink(cli, join(destination, 'usr/bin', name));
	installedKiB += 1;

	const write = async (file: string, text: string) => {
		const target = join(destination, share, file);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, text);
		installedKiB += Math.ceil(Buffer.byteLength(text) / 1024);
	};
	await write('applications/' + name + '.desktop', await render('linux/debian/studio.desktop'));
	await write('applications/' + name + '-url-handler.desktop', await render('linux/debian/studio-url-handler.desktop'));
	await write('appdata/' + name + '.appdata.xml', await render('linux/debian/studio.appdata.xml'));
	await write('mime/packages/' + name + '-workspace.xml', await render('linux/code-workspace.xml'));
	await write('bash-completion/completions/' + name, await render('completions/bash/code'));
	await write('zsh/vendor-completions/_' + name, (await render('completions/zsh/_code')).replaceAll('VS code', product.nameShort));
	const icon = join(destination, share, 'pixmaps', product.linuxIconName + '.png');
	await mkdir(dirname(icon), { recursive: true });
	await copyFile(join(resources, 'linux/code.png'), icon);
	installedKiB += Math.ceil((await lstat(icon)).size / 1024);

	await mkdir(join(destination, 'DEBIAN'));
	await writeFile(join(destination, 'DEBIAN/control'), await control(arch, maintainer, String(options.revision), String(installedKiB)));
}

/** The standalone build task may run in a different process or encounter an old staging directory. */
export async function verifyStudioDeb({ destination, arch, maintainer }: StudioDebOptions): Promise<void> {
	requireStudioDebMaintainer(maintainer);
	const dir = join(destination, 'DEBIAN');
	const fields = join(dir, 'control');
	const entries = await readdir(dir, { withFileTypes: true });
	if (entries.length !== 1 || entries[0].name !== 'control' || !entries[0].isFile() || !(await lstat(dir)).isDirectory()) {
		throw new Error('Expected only the AI Studio control file, without maintainer scripts.');
	}
	const body = await readFile(fields, 'utf8');
	const revision = /^Version: .+-(\d+)$/m.exec(body)?.[1] ?? '';
	const size = /^Installed-Size: (\d+)$/m.exec(body)?.[1] ?? '';
	if (body !== await control(arch, maintainer, revision, size) || await readlink(join(destination, 'usr/bin', name)) !== cli) {
		throw new Error('Staged AI Studio metadata or CLI link has changed. Run prepare-deb again.');
	}
}
