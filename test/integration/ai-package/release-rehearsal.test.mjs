/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { rehearse } from '../../../scripts/ai-release.mjs';
import { macFixture } from './release-fixture.mjs';

const source = { version: '1.122.0', bundle: 'com.openai.ai-studio', commit: '1'.repeat(40) };
const label = '1.122.0-preview.9';
const tag = 'v' + label;

async function workspace(t) {
	const folder = await mkdtemp(join(await realpath(tmpdir()), 'studio-rehearsal-'));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const ledger = join(folder, 'ledger');
	const dir = join(ledger, tag);
	const withdraw = { command: 'withdraw', ledger, tag };
	const prepare = async (arch, build = source) => {
		const { dmg, smoke } = await macFixture(join(folder, arch), { ...build, arch, label });
		return { command: 'verify', tag, ledger, target: 'darwin-' + arch, dmg, smoke };
	};
	return { prepare, dir, ledger, withdraw };
}

test('synthetic rehearsal isolates a failed signature and rechecks the original bytes on retry', async t => {
	const { prepare, dir } = await workspace(t);
	const arm = await prepare('arm64');
	const intel = await prepare('x64');
	const first = await rehearse(arm, source);
	assert.equal(first.status, 'recorded');
	assert.equal(first.channel, 'private-rehearsal');
	assert.equal(first.releaseEligible, false);
	assert.ok(!JSON.stringify(first).includes('studio-rehearsal-'));
	const signing = intel.dmg + '.notarization.json';
	const signed = await readFile(signing);
	await writeFile(signing, JSON.stringify({ ...JSON.parse(signed), status: 'Rejected' }));
	await assert.rejects(rehearse(intel, source), /notarization/);
	assert.deepEqual((await readdir(dir)).sort(), ['candidate.json', 'darwin-arm64.json']);
	assert.deepEqual(await rehearse(arm, source), { ...first, status: 'reused' });
	await writeFile(signing, signed);
	const retry = await rehearse(intel, source);
	assert.equal(retry.status, 'recorded');
	assert.equal(retry.commit, first.commit);
	assert.equal(retry.tag, first.tag);
	assert.notEqual(retry.evidence.signingSha256, first.evidence.signingSha256);
	await appendFile(arm.dmg, 'changed');
	await assert.rejects(rehearse(arm, source), /checksum/);
});

test('same tag cannot silently change its revision or replace even equivalent JSON reports', async t => {
	const { prepare, dir } = await workspace(t);
	const arm = await prepare('arm64');
	const before = await rehearse(arm, source);
	const other = { ...source, commit: '2'.repeat(40) };
	await assert.rejects(rehearse(await prepare('x64', other), other), /Conflicting tag/);
	await appendFile(arm.smoke, '\n');
	await assert.rejects(rehearse(arm, source), /Conflicting tag/);
	assert.deepEqual(JSON.parse(await readFile(join(dir, 'darwin-arm64.json'))).evidence, before.evidence);
	assert.deepEqual((await readdir(dir)).sort(), ['candidate.json', 'darwin-arm64.json']);
});

test('duplicates converge and withdrawal is durable across both targets and retries', async t => {
	const { prepare, dir, withdraw } = await workspace(t);
	await assert.rejects(rehearse(withdraw), /existing candidate/);
	const arm = await prepare('arm64');
	const duplicates = await Promise.all([rehearse(arm, source), rehearse(arm, source)]);
	assert.deepEqual(duplicates.map(item => item.status).sort(), ['recorded', 'reused']);
	assert.equal((await rehearse(withdraw)).status, 'withdrawn');
	assert.equal((await rehearse(withdraw)).status, 'withdrawn');
	await assert.rejects(rehearse(arm, source), /withdrawn/);
	await assert.rejects(rehearse(await prepare('x64'), source), /withdrawn/);
	assert.deepEqual((await readdir(dir)).sort(), ['candidate.json', 'darwin-arm64.json', 'withdrawn.json']);
});

test('bad tags, internal Windows packages and Linux inspections cannot reserve a version', async t => {
	const { ledger } = await workspace(t);
	const base = { command: 'verify', ledger, tag };
	for (const bad of ['', 'v..', 'v1.0.0/../../x', 'v1.0.0-../a', '1.0.0', 'v1.0.0-BETA']) {
		await assert.rejects(rehearse({ ...base, tag: bad }, source), /Expected vX/);
	}
	await assert.rejects(rehearse({ ...base, target: 'win32-x64' }, source), /unsigned/);
	await assert.rejects(rehearse({ ...base, target: 'linux-x64' }, source), /archive inspection/);
	await assert.rejects(rehearse({ ...base, target: 'darwin-arm64' }, source), /input paths/);
	await assert.rejects(readdir(ledger), { code: 'ENOENT' });
});

test('CLI uses committed product metadata and HEAD, never caller-provided commit or version', async t => {
	const { prepare, ledger } = await workspace(t);
	const cwd = fileURLToPath(new URL('../../../', import.meta.url));
	const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
	const commit = git('rev-parse', 'HEAD');
	const product = JSON.parse(git('show', 'HEAD:product.json'));
	const version = JSON.parse(git('show', 'HEAD:package.json')).version + (product.quality && product.quality !== 'stable' ? '-' + product.quality : '');
	const { dmg, smoke } = await prepare('arm64', { commit, version, bundle: product.darwinBundleIdentifier });
	const run = (...args) => spawnSync(process.execPath, ['scripts/ai-release.mjs', ...args, '--ledger', ledger, '--tag', tag], { cwd, encoding: 'utf8' });
	const verify = ['verify', '--target', 'darwin-arm64', '--dmg', dmg, '--smoke', smoke];
	const attempt = run(...verify);
	assert.equal(attempt.status, 0, attempt.stderr);
	assert.equal(JSON.parse(attempt.stdout).commit, commit);
	assert.equal(JSON.parse(run(...verify).stdout).status, 'reused');
	assert.equal(run(...verify, '--commit', commit).status, 1);
	assert.equal(run(...verify, '--version', version).status, 1);
	assert.equal(JSON.parse(run('withdraw').stdout).status, 'withdrawn');
	const replay = run(...verify);
	assert.equal(replay.status, 1);
	assert.equal(JSON.parse(replay.stderr).status, 'blocked');
	assert.equal(replay.stdout, '');
	assert.ok(!replay.stderr.includes(ledger));
});
