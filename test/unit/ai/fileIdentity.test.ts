/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URI } from '../../../src/vs/base/common/uri.js';
import { compareAIFileRevisions, type AIFileRevision } from '../../../src/vs/platform/ai/common/fileIdentity.js';
import { LocalFileIdentityProbe, localFileObservationBackend } from '../../../src/vs/platform/ai/node/fileIdentity.js';

suite('AI file identity contract', () => {
	test('location and object identity take precedence over a matching version', () => {
		const first = { kind: 'file', location: 'one', identity: 'a', version: 'v1' } as const;
		assert.equal(compareAIFileRevisions(first, { ...first, location: 'two' }), 'identityChanged');
		assert.equal(compareAIFileRevisions(first, { ...first, identity: 'b' }), 'identityChanged');
		assert.equal(compareAIFileRevisions(first, { ...first, version: 'v2' }), 'versionChanged');
		assert.equal(compareAIFileRevisions(first, { kind: 'absent', location: 'two' }), 'identityChanged');
	});

	test('selects a backend explicitly and never interprets a virtual URI as a local disk root', async () => {
		assert.equal(localFileObservationBackend('win32'), 'windowsNativeRequired');
		assert.equal(localFileObservationBackend('linux'), 'posix');
		assert.equal(localFileObservationBackend('darwin'), 'posix');
		assert.equal(localFileObservationBackend('freebsd'), 'unsupported');
		for (const root of [URI.parse('vscode-remote://fixture/workspace'), URI.parse('file://fixture/workspace'), URI.parse('memfs:/workspace')]) {
			assert.deepEqual(await new LocalFileIdentityProbe(root).inspect('a.txt', 32), { status: 'unavailable', reason: 'unsupportedProvider' });
		}
		if (process.platform === 'win32') {
			assert.deepEqual(await new LocalFileIdentityProbe(URI.file(tmpdir())).inspect('a.txt', 32), { status: 'unavailable', reason: 'unsupportedPlatform' });
		}
	});
});

suite('AI local file observations on real temporary storage', () => {
	let root: string;
	let probe: LocalFileIdentityProbe;
	setup(async function () {
		if (localFileObservationBackend(process.platform) !== 'posix') { this.skip(); }
		root = await realpath(await mkdtemp(join(tmpdir(), 'studio-observation-')));
		probe = new LocalFileIdentityProbe(URI.file(root));
	});
	teardown(async () => {
		if (root) { await rm(root, { recursive: true, force: true }); }
	});

	async function observe(name: string, target = probe): Promise<AIFileRevision> {
		const result = await target.inspect(name, 128 * 1024);
		assert.equal(result.status, 'observed', JSON.stringify(result));
		return result.revision;
	}

	test('recognizes consecutive same-size saves without returning content or paths', async () => {
		const name = 'private fixture.txt';
		const file = join(root, name);
		const contents = Buffer.alloc(64 * 1024 + 1, 0);
		contents.write('private fixture bytes');
		await writeFile(file, contents);
		const first = await observe(name);
		assert.equal(first.kind, 'file');
		assert.equal(compareAIFileRevisions(first, await observe(name)), 'unchanged');
		assert.ok(!JSON.stringify(first).includes(root));
		assert.ok(!JSON.stringify(first).includes('private fixture'));
		contents[contents.length - 1] = 1;
		await writeFile(file, contents);
		const second = await observe(name);
		assert.equal(compareAIFileRevisions(first, second), 'versionChanged');
		contents[contents.length - 1] = 2;
		await writeFile(file, contents);
		assert.equal(compareAIFileRevisions(second, await observe(name)), 'versionChanged');
		assert.deepEqual(await readFile(file), contents);
	});

	test('distinguishes absent, empty, removed and replaced files across separate observations', async () => {
		const file = join(root, 'result.txt');
		const absent = await observe('result.txt');
		assert.equal(absent.kind, 'absent');
		assert.equal(compareAIFileRevisions(absent, await observe('result.txt')), 'unchanged');
		await writeFile(file, '');
		const original = await observe('result.txt');
		assert.equal(compareAIFileRevisions(absent, original), 'appeared');
		await rename(file, join(root, 'previous.txt'));
		assert.equal(compareAIFileRevisions(original, await observe('result.txt')), 'removed');
		await writeFile(file, '');
		assert.equal(compareAIFileRevisions(original, await observe('result.txt')), 'identityChanged');
	});

	test('absence is scoped to the parent directory, name and lifetime of the probe', async () => {
		await mkdir(join(root, 'folder'));
		const first = await observe('folder/a.txt');
		assert.equal(compareAIFileRevisions(first, await observe('folder/b.txt')), 'identityChanged');
		const anotherSession = new LocalFileIdentityProbe(URI.file(root));
		assert.equal(compareAIFileRevisions(first, await observe('folder/a.txt', anotherSession)), 'identityChanged');
		await rename(join(root, 'folder'), join(root, 'archive'));
		await mkdir(join(root, 'folder'));
		assert.equal(compareAIFileRevisions(first, await observe('folder/a.txt')), 'identityChanged');
	});

	test('an existing probe cannot silently switch to a different workspace root', async () => {
		const folder = join(root, 'folder');
		await mkdir(folder);
		const scoped = new LocalFileIdentityProbe(URI.file(folder));
		assert.equal((await observe('a.txt', scoped)).kind, 'absent');
		await rename(folder, join(root, 'previous'));
		await mkdir(folder);
		assert.deepEqual(await scoped.inspect('a.txt', 32), { status: 'unavailable', reason: 'unstable' });
	});

	test('refuses unsupported targets, budgets and cancellation without creating files', async () => {
		await mkdir(join(root, 'folder'));
		await writeFile(join(root, 'sample.txt'), 'abc');
		for (const [name, reason] of [
			['', 'invalidTarget'], ['../sample.txt', 'invalidTarget'], ['/sample.txt', 'invalidTarget'],
			['.env', 'sensitive'], ['missing/a.txt', 'parentUnavailable'], ['folder', 'unsupportedObject'],
			['sample.txt', 'tooLarge'],
		]) {
			assert.deepEqual(await probe.inspect(name, 2), { status: 'unavailable', reason });
		}
		assert.deepEqual(await probe.inspect('sample.txt', -1), { status: 'unavailable', reason: 'invalidTarget' });
		assert.deepEqual(await probe.inspect('sample.txt', 3, AbortSignal.abort()), { status: 'unavailable', reason: 'cancelled' });
		assert.equal((await observe('sample.txt')).kind, 'file');
		assert.equal((await observe('missing')).kind, 'absent');
	});
});
