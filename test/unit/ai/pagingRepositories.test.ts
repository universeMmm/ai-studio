/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateUuid } from '../../../src/vs/base/common/uuid.js';
import { sameSnapshot } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import { pagingComparison } from '../../../src/vs/platform/ai/common/pagingComparison.js';
import { PagingRepositories } from '../../../src/vs/platform/ai/node/pagingRepositories.js';

const helper = resolve('.build', 'ai-file', 'ai-file-' + process.platform + '-' + process.arch);
const { before, file, testChange, after } = pagingComparison;

suite('Private paging repositories', () => {
	let parent: string;
	let signal: AbortSignal;
	const create = (id = generateUuid()) => PagingRepositories.create(parent, id, helper, signal);

	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		parent = await realpath(await mkdtemp(join(tmpdir(), 'studio 分页 case-')));
		signal = new AbortController().signal;
	});
	teardown(async () => { if (parent) { await rm(parent, { recursive: true, force: true }); } });

	test('refuses invalid or occupied names, unavailable helpers and pre-cancelled setup', async () => {
		await assert.rejects(create('../unexpected'));
		await assert.rejects(PagingRepositories.create(parent, generateUuid(), join(parent, 'missing'), signal));
		await assert.rejects(PagingRepositories.create(parent, generateUuid(), helper, AbortSignal.abort()));
		assert.deepEqual(await readdir(parent), []);
		const id = generateUuid(), existing = join(parent, 'ai-studio-paging-' + id);
		await mkdir(existing);
		await assert.rejects(create(id));
		assert.deepEqual(await readdir(existing), []);
	});

	test('creates independent checkouts at the fixed commit and removes an untouched set', async () => {
		const id = generateUuid();
		const repositories = await create(id);
		assert.equal(repositories.directory, join(parent, 'ai-studio-paging-' + id));
		assert.equal((await stat(repositories.directory)).mode & 0o777, 0o700);
		const states = await Promise.all((['source', 'A', 'B'] as const).map(side => repositories.observe(side, signal)));
		assert.equal(new Set(states.map(state => state.baseline.repository)).size, 3);
		assert.equal(new Set(states.map(state => state.revision)).size, 3);
		for (const state of states) {
			assert.equal(state.text, before);
			assert.ok(sameSnapshot(state.baseline, pagingComparison.evidence.A.source));
		}
		await assert.rejects(repositories.observe('other' as 'A', signal));
		assert.ok(await repositories.discardIfClean());
		assert.deepEqual(await readdir(parent), []);
	});

	test('conditions a bounded write on both initial versions and leaves changes for review', async () => {
		const repositories = await create();
		const { revision } = await repositories.observe('A', signal);
		assert.equal(await repositories.replace('B', revision, after.B, signal), 'conflict');
		assert.equal(await repositories.replace('A', revision, '汉'.repeat(22000), signal), 'conflict');
		assert.equal(await repositories.replace('A', revision, '\ud800', signal), 'conflict');
		assert.equal(await repositories.replace('A', revision, after.A, AbortSignal.abort()), 'conflict');
		const writing = repositories.replace('A', revision, after.A, signal);
		assert.equal(await repositories.discardIfClean(), false);
		assert.equal(await repositories.replace('A', revision, after.B, signal), 'conflict');
		assert.equal(await writing, 'applied');
		assert.equal(await repositories.replace('A', revision, before, signal), 'conflict');
		assert.equal(await repositories.discardIfClean(), false);
		assert.equal((await repositories.observe('source', signal)).text, before);
		assert.equal((await repositories.observe('B', signal)).text, before);
		const next = await repositories.observe('A', signal);
		assert.notEqual(next.revision, revision);
		assert.equal(next.text, after.A);
		assert.equal(next.baseline.changed, 1);
		assert.equal(await repositories.replace('A', next.revision, before, signal), 'applied');
		assert.equal((await repositories.observe('A', signal)).baseline.changed, 0);
		assert.ok(await repositories.discardIfClean());
	});

	test('preserves a newly saved version even if its contents match the original', async () => {
		const repositories = await create();
		const { revision } = await repositories.observe('source', signal);
		const source = join(repositories.directory, 'source', file);
		await writeFile(source, before);
		assert.notEqual((await repositories.observe('source', signal)).revision, revision);
		assert.equal(await repositories.replace('source', revision, after.B, signal), 'conflict');
		assert.equal(await repositories.discardIfClean(), false);
		assert.equal(await readFile(source, 'utf8'), before);
	});

	test('protects a same-byte replacement, a changed test, and a modified Git index', async () => {
		const repositories = await create();
		const { revision } = await repositories.observe('source', signal);
		const source = join(repositories.directory, 'source', file);
		const testPath = join(repositories.directory, 'A', testChange.file);
		const index = join(repositories.directory, 'B', '.git/index');
		await rename(source, join(parent, 'old'));
		await writeFile(source, before);
		await writeFile(testPath, testChange.after);
		await writeFile(index, 'different index');
		for (const side of ['source', 'A', 'B'] as const) {
			await assert.rejects(repositories.observe(side, signal));
		}
		assert.equal(await repositories.replace('source', revision, after.B, signal), 'conflict');
		assert.equal(await repositories.discardIfClean(), false);
		assert.equal(await readFile(source, 'utf8'), before);
		assert.equal(await readFile(testPath, 'utf8'), testChange.after);
		assert.equal(await readFile(index, 'utf8'), 'different index');
	});

	test('keeps user additions, including empty folders, internal records and Git-only files', async () => {
		const repositories = await create();
		const root = join(repositories.directory, 'B');
		for (const name of ['empty', '.ai-studio', '.git/objects/aa']) {
			const extra = join(root, name);
			await mkdir(extra);
			await assert.rejects(repositories.observe('B', signal));
			assert.equal(await repositories.discardIfClean(), false);
			assert.equal(await readFile(join(repositories.directory, 'source', file), 'utf8'), before);
			await rename(extra, join(parent, generateUuid()));
		}
		await writeFile(join(repositories.directory, 'notes.md'), 'keep');
		assert.equal(await repositories.discardIfClean(), false);
		assert.equal(await readFile(join(repositories.directory, 'notes.md'), 'utf8'), 'keep');
	});

	test('does not follow an alias or a replaced parent holding the original checkouts', async () => {
		const repositories = await create();
		const { directory } = repositories;
		const { revision } = await repositories.observe('source', signal);
		const original = join(parent, 'original');
		await rename(directory, original);
		await symlink(original, directory);
		await assert.rejects(repositories.observe('source', signal));
		assert.equal(await repositories.discardIfClean(), false);
		await rename(directory, join(parent, 'alias'));
		await mkdir(directory);
		for (const side of ['source', 'A', 'B']) { await rename(join(original, side), join(directory, side)); }
		assert.equal(await repositories.replace('source', revision, after.B, signal), 'conflict');
		assert.equal(await repositories.discardIfClean(), false);
		assert.equal(await readFile(join(directory, 'source', file), 'utf8'), before);
	});
});
