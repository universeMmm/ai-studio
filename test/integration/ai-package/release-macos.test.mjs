/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyMacCandidate } from '../../../scripts/ai-release-macos.mjs';
import { macFixture } from './release-fixture.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const label = '1.122.0-preview.1';
const version = '1.122.0';
const bundle = 'com.openai.ai-studio';
const commit = '1'.repeat(40);

async function fixture(t, arch = 'arm64', reduced = false) {
	const directory = await mkdtemp(join(await realpath(tmpdir()), 'studio-reconcile-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const input = await macFixture(directory, { label, commit, arch, version, bundle, reduced });
	const checksum = input.dmg + '.sha256';
	const notarization = input.dmg + '.notarization.json';
	const [image, line, signingText, smokeText] = await Promise.all([input.dmg, checksum, notarization, input.smoke].map(file => readFile(file)));
	const signed = JSON.parse(signingText);
	const tested = JSON.parse(smokeText);
	const { filename, team, submission, appCDHash, verifiedAt } = signed;
	const { launchedAt, osRelease } = tested;
	const expected = {
		filename, sha256: digest(image), checksumSha256: digest(line), signingSha256: digest(signingText), smokeSha256: digest(smokeText),
		team, submission, appCDHash, verifiedAt, launchedAt, osRelease,
	};
	return { input, signed, tested, checksum, notarization, expected, directory, bytes: image };
}

test('reconciles both Mac architectures and motion settings and hashes the exact original bytes', async t => {
	for (const [arch, reduced] of [['arm64', false], ['x64', true]]) {
		const { input, expected, tested } = await fixture(t, arch, reduced);
		assert.deepEqual(await verifyMacCandidate(input), expected);
		const compact = JSON.stringify(tested);
		await writeFile(input.smoke, compact);
		assert.deepEqual(await verifyMacCandidate(input), { ...expected, smokeSha256: digest(compact) });
	}
});

test('requires all expected inputs and distinguishes a release label from the installed version', async t => {
	const { input } = await fixture(t);
	for (const key of Object.keys(input)) {
		await assert.rejects(verifyMacCandidate({ ...input, [key]: undefined }), /macOS/, key);
	}
	for (const patch of [{ commit: '1'.repeat(39) }, { commit: '9'.repeat(40) }, { version: label }, { label: version },
		{ bundle: 'other.app' }, { arch: 'x64' }, { arch: 'arm' }, { label: '../fixture' }]) {
		await assert.rejects(verifyMacCandidate({ ...input, ...patch }), /macOS/);
	}
});

test('rehashes on retry and rejects a changed image or ambiguous checksum file', async t => {
	const { input, checksum, expected, bytes } = await fixture(t);
	const { sha256 } = expected;
	assert.deepEqual(await verifyMacCandidate(input), expected);
	await writeFile(input.dmg, Buffer.alloc(bytes.length, 0x9b));
	await assert.rejects(verifyMacCandidate(input), /checksum/);
	await writeFile(input.dmg, bytes);
	for (const content of [sha256, sha256 + '  wrong.dmg\n', (sha256 + '  ' + expected.filename + '\n').repeat(2)]) {
		await writeFile(checksum, content);
		await assert.rejects(verifyMacCandidate(input), /checksum/);
	}
});

test('rejects missing, unsuccessful and mismatched notarization evidence', async t => {
	const { input, signed, notarization } = await fixture(t);
	for (const [key, value] of Object.entries({
		filename: 'other.dmg', sha256: signed.submittedSHA256, releaseLabel: version, commit: '0'.repeat(40), version: label,
		arch: 'x64', bundle: 'wrong.app', team: 'TEAM', submission: 'wrong', appCDHash: ['a'.repeat(40)], darwinRelease: undefined,
		status: 'Rejected', notarized: false, stapled: false, gatekeeper: false, installSmoke: 'passed', submittedSHA256: undefined,
		verifiedAt: new Date(Date.now() + 86_400_000).toISOString(),
	})) {
		await writeFile(notarization, JSON.stringify({ ...signed, [key]: value }));
		await assert.rejects(verifyMacCandidate(input), /macOS/, key);
	}
});

test('requires smoke results for the signed and stapled app, including the installed CodeDirectory', async t => {
	const { input, tested } = await fixture(t);
	for (const [key, value] of Object.entries({
		filename: 'other.dmg', sha256: 'b'.repeat(64), commit: '9'.repeat(40), arch: 'x64', version: label, bundle: 'other.app',
		team: 'OTHER12345', submission: '12345678-aaaa-11bb-2222-123456789aaa', cdhash: '8'.repeat(40),
	})) {
		await writeFile(input.smoke, JSON.stringify({ ...tested, release: { ...tested.release, [key]: value } }));
		await assert.rejects(verifyMacCandidate(input), /macOS/, key);
	}
});

test('rejects ordinary local launches, smoke errors, missing checks and out-of-order or future evidence', async t => {
	const { input, tested } = await fixture(t);
	const { actual, checks } = tested;
	for (const patch of [
		{ release: undefined }, { success: false }, { error: 'failed' }, { errors: ['renderer error'] }, { platform: 'win32' },
		{ arch: 'x64' }, { osRelease: '/private/other' }, { launchedAt: tested.launchedAt - 60_001 }, { launchedAt: Date.now() + 86_400_000 },
		{ actual: { ...actual, packaged: false } }, { actual: { ...actual, actualPath: '/development' } },
		{ actual: { ...actual, active: 'other' } }, { actual: { ...actual, nls: {} } }, { requests: tested.requests.slice(1) },
		...checks.map(item => ({ checks: checks.filter(check => check !== item) })),
	]) {
		await writeFile(input.smoke, JSON.stringify({ ...tested, ...patch }));
		await assert.rejects(verifyMacCandidate(input), /macOS/);
	}
});

test('rejects malformed and oversized sidecars without exposing their contents or local paths', async t => {
	const { input, directory } = await fixture(t);
	for (const content of ['{"broken": private-fragment}', Buffer.alloc(1024 * 1024 + 1), Buffer.from([0xff])]) {
		await writeFile(input.smoke, content);
		await assert.rejects(verifyMacCandidate(input), error => {
			assert.doesNotMatch(error.message, /private-fragment/);
			assert.ok(!error.message.includes(directory));
			return true;
		});
	}
});

test('rejects missing files, directories and links in all four evidence slots', async t => {
	const { input, checksum, notarization } = await fixture(t);
	for (const file of [input.dmg, checksum, notarization, input.smoke]) {
		const saved = file + '.saved';
		await rename(file, saved);
		await assert.rejects(verifyMacCandidate(input), /macOS/);
		await mkdir(file);
		await assert.rejects(verifyMacCandidate(input), /macOS/);
		await rm(file, { recursive: true });
		// Windows file links require privileges that the offline check need not request.
		if (process.platform !== 'win32') {
			await symlink(saved, file);
			await assert.rejects(verifyMacCandidate(input), /macOS/);
			await rm(file);
		}
		await rename(saved, file);
	}
});
