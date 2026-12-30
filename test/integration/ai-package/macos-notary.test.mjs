/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { notaryOptions, notarizeStudioImage, verifyInstalledStudio, verifyStudioBuild, verifyStudioSignature } from '../../../build/darwin/studioNotary.ts';

const id = '12345678-aaaa-11bb-2222-123456789abc';
const team = 'EXAMPLE123';
const name = 'Studio.dmg';
const image = join('release', name);
const signature = `Identifier=example.studio
CDHash=${'a'.repeat(40)}
CodeDirectory v=20500 size=128 flags=0x10000(runtime)
Authority=Developer ID Application: Test (${team})
Timestamp=2026-12-16
TeamIdentifier=${team}`;
const env = { CODESIGN_IDENTITY: 'fixture-identity', AI_STUDIO_NOTARY_PROFILE: 'fixture-profile' };
const options = notaryOptions(true, env);

test('a renamed or stale application cannot be submitted as a different build', async () => {
	const expected = { nameLong: 'Studio', bundle: 'example.studio', commit: 'b'.repeat(40), version: '1.2.3', arch: 'arm64' };
	const check = (patch, cpu = 'arm64', version = expected.version) => verifyStudioBuild('Studio.app', expected, async (command, args) => {
		assert.equal(command, '/usr/bin/lipo');
		assert.deepEqual(args, ['-archs', join('Studio.app', 'Contents/MacOS/Studio')]);
		return cpu;
	}, async path => path.endsWith('package.json') ? { version } : { ...expected, darwinBundleIdentifier: expected.bundle, ...patch });
	assert.deepEqual(await check({}), { commit: expected.commit, version: expected.version });
	for (const overrides of [{ commit: 'a'.repeat(40) }, { nameLong: 'Other' }, { darwinBundleIdentifier: 'unexpected' }, { version: '1.0.0' }]) {
		await assert.rejects(check(overrides), /expected version/);
	}
	await assert.rejects(check({}, 'arm64', '0.0.1'), /expected version/);
	await assert.rejects(check({}, 'x86_64'), /architecture/);
});

test('an environment alone never opts in, missing or invalid references stop the build', () => {
	assert.equal(notaryOptions(false, env), undefined);
	for (const overrides of [{ CODESIGN_IDENTITY: '-' }, { CODESIGN_IDENTITY: '  ' }, { AI_STUDIO_NOTARY_PROFILE: '' }, { AI_STUDIO_NOTARY_PROFILE: '--help' }, { AI_STUDIO_NOTARY_PROFILE: 'line\nbreak' }]) {
		assert.throws(() => notaryOptions(true, { ...env, ...overrides }), /requires/);
	}
	assert.deepEqual(options, { identity: 'fixture-identity', profile: 'fixture-profile' });
});

test('the staged app needs a valid nested signature, hardened runtime, timestamp and matching bundle', async () => {
	const verify = info => verifyStudioSignature('test.app', 'example.studio', async (command, args) => {
		assert.equal(command, '/usr/bin/codesign');
		if (args[0] === '--verify') {
			assert.deepEqual(args, ['--verify', '--strict', '--deep', 'test.app']);
		}
		return info;
	});
	assert.deepEqual(await verify(signature), { team, cdhash: 'a'.repeat(40) });
	await assert.rejects(verify(signature.replace('CDHash', 'invalid')), /CodeDirectory/);
	for (const invalid of ['example.studio', 'runtime', 'Timestamp', 'Developer ID Application', 'TeamIdentifier', team]) {
		await assert.rejects(verify(signature.replace(invalid, 'invalid')), /bundle|signature/);
	}
});

// Inject all process and file operations. This never opens a keychain or submits an image.
function fixture({ info, wait, display, fail, altered, submit } = {}) {
	const calls = [];
	const ids = [];
	let digests = 0;
	const execute = async (command, args) => {
		const step = command === '/usr/bin/xcrun' ? args.slice(0, 2).join(' ') : command.split('/').pop() + ' ' + args[0];
		calls.push(step);
		if (fail === step) { throw new Error('fixture interrupted'); }
		if (step === 'codesign --display') { return display ?? signature; }
		if (args[0] === 'notarytool') {
			assert.deepEqual(args.slice(-4), ['--keychain-profile', options.profile, '--output-format', 'json']);
			if (args[1] === 'submit') {
				assert.deepEqual(args.slice(2, 4), [image, '--no-wait']);
				return submit ?? JSON.stringify({ id });
			}
			assert.equal(args[2], id);
			if (args[1] === 'wait') { assert.deepEqual(args.slice(3, 5), ['--timeout', '30m']); }
			return JSON.stringify({ id, name, status: 'Accepted', ...(args[1] === 'wait' ? wait : info) });
		}
		if (step === 'spctl --assess') {
			assert.equal(command, '/usr/sbin/spctl');
			assert.ok(args.includes('context:primary-signature'));
			assert.equal(args.at(-1), image);
		}
		return '';
	};
	const run = () => notarizeStudioImage(image, team, options, execute,
		async () => altered && digests++ ? 'changed' : 'original', submission => ids.push(submission));
	return { calls, ids, run };
}

test('submission, independent confirmation, ticket and verification are ordered, secrets are absent', async () => {
	const f = fixture();
	assert.deepEqual(await f.run(), { submission: id, status: 'Accepted', team, submittedSHA256: 'original', stapled: true, gatekeeper: true });
	assert.deepEqual(f.ids, [id]);
	assert.deepEqual(f.calls, [
		'codesign --force', 'codesign --verify', 'codesign --display', 'notarytool submit', 'notarytool wait',
		'notarytool info', 'stapler staple', 'stapler validate', 'hdiutil verify', 'codesign --verify',
		'codesign --display', 'spctl --assess'
	]);
});

test('a mismatched signing team stops before upload', async () => {
	const f = fixture({ display: signature.replaceAll(team, 'ANOTHER123') });
	await assert.rejects(f.run(), /different signing teams/);
	assert.ok(!f.calls.includes('notarytool submit'));
});

test('ambiguous or rejected submissions and changing images cannot be stapled', async () => {
	for (const overrides of [
		{ submit: 'malformed' }, { submit: '{"id":"bogus"}' }, { info: { id: id.replace('1', '2') } },
		{ wait: { id: id.replace('1', '2') } }, { wait: { status: 'In Progress' } }, { info: { status: 'Invalid' } },
		{ info: { name: 'previous.dmg' } }, { altered: true }
	]) {
		const f = fixture(overrides);
		await assert.rejects(f.run(), /submission identifier|not confirmed|changed/);
		assert.ok(!f.calls.includes('stapler staple'));
	}
});

test('a submission ID survives timeout, stapling failure or Gatekeeper rejection without issuing evidence', async () => {
	for (const fail of ['notarytool wait', 'notarytool info', 'stapler staple', 'stapler validate', 'hdiutil verify', 'spctl --assess']) {
		const f = fixture({ fail });
		await assert.rejects(f.run(), /interrupted/);
		assert.deepEqual(f.ids, [id]);
		assert.equal(f.calls.at(-1), fail);
	}
});

test('release smoke checks both Gatekeeper targets, the final digest and installed code identity', async () => {
	const sha256 = 'b'.repeat(64);
	const bundle = 'example.studio';
	const app = '/Applications/Studio.app';
	const assessments = [];
	const report = {
		filename: name, arch: 'arm64', bundle, sha256, team, appCDHash: 'a'.repeat(40),
		notarized: true, stapled: true, gatekeeper: true, status: 'Accepted', submission: id
	};
	const check = overrides => verifyInstalledStudio(image, app, bundle, 'arm64', { ...report, ...overrides }, async (command, args) => {
		if (command === '/usr/sbin/spctl') { assessments.push([args[2], args.at(-1)]); }
		return signature;
	}, async () => sha256);
	assert.equal((await check({})).submission, id);
	assert.deepEqual(assessments, [['open', image], ['execute', app]]);
	for (const overrides of [
		{ arch: 'x64' }, { bundle: 'other' }, { status: 'Invalid' }, { filename: 'old.dmg' }, { team: 'ANOTHER123' },
		{ appCDHash: 'b'.repeat(40) }, { sha256: 'c'.repeat(64) }, { stapled: false }, { notarized: false }, { submission: 'invalid' }
	]) {
		await assert.rejects(check(overrides), /does not match/);
	}
	assert.equal(assessments.length, 2);
});
