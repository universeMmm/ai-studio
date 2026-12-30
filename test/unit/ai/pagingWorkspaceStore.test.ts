/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { timeout } from '../../../src/vs/base/common/async.js';
import { generateUuid } from '../../../src/vs/base/common/uuid.js';
import { sameSnapshot } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import { pagingComparison } from '../../../src/vs/platform/ai/common/pagingComparison.js';
import type { PagingLocation, PagingOperation, PagingResponse } from '../../../src/vs/platform/ai/common/pagingWorkspace.js';
import { PagingWorkspaceStore } from '../../../src/vs/platform/ai/node/pagingWorkspaceStore.js';

const helper = resolve('.build', 'ai-file', 'ai-file-' + process.platform + '-' + process.arch);
const { file, testChange, before, after } = pagingComparison;
const locations = ['source', 'A', 'B'] as const;
const closed = { ok: false, reason: 'closed' };
const busy = { ok: false, reason: 'busy' };
const conflict = { ok: false, reason: 'conflict' };

function success(result: PagingResponse) {
	assert.ok(result.ok, JSON.stringify(result));
	return result;
}

suite('Desktop paging workspace ownership and adoption', () => {
	let parent: string, directory: string, id: string;
	let owner: EventEmitter, store: PagingWorkspaceStore;
	const run = (request: PagingOperation, sender = owner, key = id, signal = new AbortController().signal) =>
		store.run(sender, close => {
			sender.on('close', close);
			return () => { sender.off('close', close); };
		}, key, request, signal);
	const path = (side: PagingLocation) => join(directory, side, file);
	const contents = () => Promise.all(locations.map(side => readFile(path(side), 'utf8')));

	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		parent = await realpath(await mkdtemp(join(tmpdir(), 'studio 案例 store-')));
		id = generateUuid();
		directory = join(parent, 'ai-studio-paging-' + id);
		owner = new EventEmitter();
		store = new PagingWorkspaceStore(parent, helper);
	});

	teardown(async () => {
		if (!parent) { return; }
		await run({ type: 'release' });
		await rm(parent, { recursive: true, force: true });
	});

	// Window disposal is synchronous but the final version check and
	// conditional file removals run in the background.
	async function waitForCleanup() {
		const signal = AbortSignal.timeout(15000);
		while ((await readdir(parent)).length) {
			signal.throwIfAborted();
			await timeout(25);
		}
		assert.equal(owner.listenerCount('close'), 0);
	}

	async function pendingProposal() {
		success(await run({ type: 'create' }));
		success(await run({ type: 'patch', side: 'A', text: after.A }));
		const { versions } = success(await run({ type: 'patch', side: 'B', text: after.B }));
		return { type: 'adopt', proposal: generateUuid(), side: 'B', revision: versions.B.revision } as const;
	}

	test('a fresh ID leases one window and three isolated copies, rejecting reentry, invalid IDs and foreign access', async () => {
		const other = new EventEmitter();
		assert.deepEqual(await run({ type: 'create' }, owner, '../other'), closed);
		assert.deepEqual(await run({ type: 'create' }, owner, id, AbortSignal.abort()), closed);
		assert.deepEqual(await readdir(parent), []);
		const creating = run({ type: 'create' });
		assert.deepEqual(await run({ type: 'inspect' }), busy);
		assert.deepEqual(await run({ type: 'create' }), conflict);
		assert.deepEqual(await run({ type: 'create' }, other), conflict);
		const result = success(await creating);
		assert.equal(result.directory, directory);
		assert.deepEqual((await readdir(directory)).sort(), ['A', 'B', 'source']);
		const copies = Object.values(result.versions);
		assert.equal(new Set(copies.map(item => item.baseline.repository)).size, 3);
		assert.equal(new Set(copies.map(item => item.revision)).size, 3);
		for (const copy of copies) {
			assert.ok(sameSnapshot(copy.baseline, pagingComparison.evidence.A.source));
			assert.deepEqual(Object.keys(copy).sort(), ['baseline', 'revision']);
		}
		assert.deepEqual(await run({ type: 'inspect' }, owner, generateUuid()), closed);
		assert.deepEqual(await run({ type: 'inspect' }, other), closed);
		assert.deepEqual(await run({ type: 'patch', side: 'A', text: after.A }, other), closed);
		assert.deepEqual(await run({ type: 'release' }, other), closed);
		assert.equal(other.listenerCount('close'), 0);
		assert.deepEqual(await run({ type: 'inspect' }), result);
		assert.deepEqual(await contents(), [before, before, before]);
		assert.deepEqual(await run({ type: 'release' }), closed);
		assert.deepEqual(await run({ type: 'inspect' }), closed);
		assert.equal(owner.listenerCount('close'), 0);
		assert.deepEqual(await readdir(parent), []);
	});

	test('an idle window releases its copies and its old callback cannot close a later session', async () => {
		success(await run({ type: 'create' }));
		const previous = owner.listeners('close')[0];
		owner.emit('close');
		assert.deepEqual(await run({ type: 'inspect' }), closed);
		await waitForCleanup();
		const reopened = success(await run({ type: 'create' }));
		previous();
		assert.deepEqual(await run({ type: 'inspect' }), reopened);
	});

	test('closing a window during inspection revokes the session and reclaims an unchanged set', async () => {
		success(await run({ type: 'create' }));
		assert.equal(owner.listenerCount('close'), 1);
		const pending = run({ type: 'inspect' });
		owner.emit('close');
		assert.equal((await pending).ok, false);
		assert.deepEqual(await run({ type: 'inspect' }), closed);
		assert.equal(owner.listenerCount('close'), 0);
		assert.deepEqual(await readdir(parent), []);
	});

	test('only the assigned copy and fixed script may change, and release keeps unfinished work', async () => {
		const outside = join(parent, 'keep.mjs');
		await writeFile(outside, 'unrelated');
		const { versions } = success(await run({ type: 'create' }));
		for (const side of ['B', 'source', '../keep.mjs']) {
			assert.deepEqual(await run({ type: 'patch', side, text: after.B } as PagingOperation), conflict);
		}
		for (const text of ['', 'x\0y', '汉'.repeat(22000)]) {
			assert.deepEqual(await run({ type: 'patch', side: 'A', text }), conflict);
		}
		assert.deepEqual(await contents(), [before, before, before]);
		const request = { type: 'patch', side: 'A', text: after.A, path: outside, directory: parent } as const;
		const patch = run(request);
		assert.deepEqual(await run(request), busy);
		const current = success(await patch).versions;
		assert.deepEqual(current.source, versions.source);
		assert.deepEqual(current.B, versions.B);
		assert.notEqual(current.A.revision, versions.A.revision);
		assert.deepEqual(await run(request), conflict);
		assert.deepEqual(await run({ type: 'adopt', side: 'A', revision: current.A.revision, proposal: generateUuid() }), conflict);
		assert.deepEqual(await run({ type: 'release' }), closed);
		assert.equal(owner.listenerCount('close'), 0);
		assert.equal(await readFile(outside, 'utf8'), 'unrelated');
		assert.deepEqual(await contents(), [before, after.A, before]);
		for (const side of locations) { assert.equal(await readFile(join(directory, side, testChange.file), 'utf8'), testChange.before); }
	});

	test('adopts the checked bytes once, requires the same proposal for undo and cannot replay either write', async function () {
		// One transaction spans three real repositories and multiple verification passes on hosted disks.
		this.timeout(60000);
		const start = success(await run({ type: 'create' })).versions;
		const index = join(directory, 'source', '.git/index');
		const initialIndex = await readFile(index);
		success(await run({ type: 'patch', side: 'A', text: after.A }));
		const replacement = after.B + '// model variation\n';
		const { versions } = success(await run({ type: 'patch', side: 'B', text: replacement }));
		const proposal = generateUuid();
		const adopt = { type: 'adopt', proposal, side: 'B', revision: versions.B.revision } as const;
		assert.deepEqual(await run({ ...adopt, revision: versions.A.revision }), conflict);
		assert.deepEqual(await run({ ...adopt, proposal: 'unknown' }), conflict);
		assert.deepEqual(await run({ type: 'undo', proposal }), conflict);
		assert.deepEqual(await contents(), [before, after.A, replacement]);
		const pending = run(adopt);
		assert.deepEqual(await run(adopt), busy);
		const applied = success(await pending).versions;
		assert.deepEqual(applied.A, versions.A);
		assert.deepEqual(applied.B, versions.B);
		assert.notEqual(applied.source.revision, start.source.revision);
		assert.deepEqual(await run(adopt), conflict);
		assert.deepEqual(await run({ type: 'undo', proposal: generateUuid() }), conflict);
		assert.deepEqual(await contents(), [replacement, after.A, replacement]);
		const undo = { type: 'undo', proposal } as const;
		const restored = success(await run(undo));
		assert.deepEqual(restored.versions.source.baseline, start.source.baseline);
		assert.deepEqual(await run(adopt), closed);
		assert.deepEqual(await run(undo), closed);
		assert.deepEqual(await run({ type: 'release' }), closed);
		assert.deepEqual(await contents(), [before, after.A, replacement]);
		assert.deepEqual(await readFile(index), initialIndex);
	});

	for (const side of ['source', 'A'] as const) {
		test('a same-byte replacement in ' + side + ' blocks adoption without changing any bytes', async () => {
			const adopt = await pendingProposal();
			await rename(path(side), join(parent, 'old'));
			await writeFile(path(side), side === 'source' ? before : after.A, { flag: 'wx', mode: 0o600 });
			assert.deepEqual(await run({ type: 'inspect' }), conflict);
			assert.deepEqual(await run(adopt), conflict);
			assert.deepEqual(await run({ type: 'release' }), closed);
			assert.deepEqual(await contents(), [before, after.A, after.B]);
		});
	}

	test('a same-byte target replacement after adoption also blocks undo', async () => {
		const adopt = await pendingProposal();
		success(await run(adopt));
		await rename(path('source'), join(parent, 'old'));
		await writeFile(path('source'), after.B, { flag: 'wx', mode: 0o600 });
		assert.deepEqual(await run({ type: 'undo', proposal: adopt.proposal }), conflict);
		assert.deepEqual(await contents(), [after.B, after.A, after.B]);
	});
});
