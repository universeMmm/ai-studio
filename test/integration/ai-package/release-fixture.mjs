/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Deliberately synthetic bytes and records. Nothing is mounted, signed or launched.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = Buffer.alloc(150_000, 0x9a);
const sha256 = digest(bytes);
const submission = '12345678-aaaa-11bb-2222-123456789abc';
const team = 'EXAMPLE123';
const appCDHash = 'a'.repeat(40);
const verifiedAt = '2026-01-01T00:00:00.000Z';
const launchedAt = Date.parse(verifiedAt) + 60_000;
const osRelease = '25.1.0';

export async function macFixture(directory, { label, version, commit, arch, bundle, reduced = false }) {
	await mkdir(directory, { recursive: true });
	const filename = 'AI-Studio-' + label + '-macOS-' + arch + '.dmg';
	const dmg = join(directory, filename);
	const smoke = join(directory, 'packaged-report.json');
	const checksum = dmg + '.sha256';
	const notarization = dmg + '.notarization.json';
	const common = { filename, sha256, version, commit, bundle, arch, team, submission };
	const signed = {
		...common, appCDHash, verifiedAt, releaseLabel: label, darwinRelease: '24.6.0', submittedSHA256: 'b'.repeat(64),
		status: 'Accepted', notarized: true, stapled: true, gatekeeper: true, installSmoke: 'not-run',
	};
	const tested = {
		success: true, errors: [], platform: 'darwin', arch, osRelease, launchedAt, release: { ...common, cdhash: appCDHash },
		checks: [
			'Delivered DMG, installed app signature and Gatekeeper verified',
			'Independent packaged application startup',
			'Packaged Electron session follows system proxy',
			'Packaged model streaming and real read_file tool',
			reduced ? 'Reasoning popover respects reduced motion' : 'Reasoning popover and accelerated fill animation',
			'Friendly settings without native dropdowns',
			'Packaged model configuration view',
			'Model discovery uses application dropdown',
			'Bundled Chinese cache survives scheduled cleanup',
			'No renderer exceptions',
		],
		actual: {
			packaged: true, actualPath: '/Applications/AI Studio.app/Contents/Resources/app',
			system: 'DIRECT', active: 'DIRECT', nls: { languagePack: { messagesFile: '/private/fixture/messages.json' } },
		},
		requests: [{ model: 'gpt-5.2', toolCount: 21 }, { model: 'gpt-5.2', toolCount: 21 }], tmp: directory,
	};
	const line = sha256 + '  ' + filename + '\n';
	const signingText = JSON.stringify(signed, null, 2) + '\n';
	const smokeText = JSON.stringify(tested, null, 2);
	const create = (file, content) => writeFile(file, content, { flag: 'wx' });
	await Promise.all([create(dmg, bytes), create(checksum, line), create(notarization, signingText), create(smoke, smokeText)]);
	return { dmg, smoke, label, version, commit, arch, bundle };
}
