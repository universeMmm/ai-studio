/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createSandbox } from 'sinon';
import { URI } from '../../../src/vs/base/common/uri.js';
import { auditKey } from '../../../src/vs/platform/ai/common/toolAudit.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../src/vs/platform/storage/common/storage.js';
import { DiffStore, toolAuditStorageKey } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/diffStore.js';
import type { DiffHunk } from '../../../src/vs/workbench/contrib/aiDiffApply/common/diffTypes.js';
import { MockFileService, MockLogService } from './helpers/testMocks.js';

const secret = 'sk-synthetic-AUDIT-STORAGE-43';
const session = 'chat://' + secret;
const request = 'request-' + secret;
const call = 'call-' + secret;
const path = '/workspace/项目/' + secret + '.ts';
const change = 'hunk-' + secret;
const review = URI.file('/workspace/.ai-studio/diffs.json');
const scope = StorageScope.WORKSPACE;

function hunk(id: string, filePath = path): DiffHunk {
	return {
		id, filePath, status: 'applied', originalStartLine: 1, originalEndLine: 1, modifiedStartLine: 1, modifiedEndLine: 1,
		originalText: 'before-' + secret, modifiedText: 'after-' + secret,
	};
}

suite('DiffStore local tool audit', () => {
	const sandbox = createSandbox();
	let files: MockFileService;
	let storage: InMemoryStorageService;
	let log: MockLogService;
	let store: DiffStore;

	setup(() => {
		files = new MockFileService();
		storage = new InMemoryStorageService();
		log = new MockLogService();
		store = new DiffStore(files, log, storage);
	});

	teardown(async () => {
		sandbox.restore();
		await store.whenSaved();
		store.dispose();
		storage.dispose();
		files.dispose();
		log.dispose();
	});

	async function reopen(): Promise<void> {
		await store.whenSaved();
		store.dispose();
		store = new DiffStore(files, log, storage);
		await store.initialize(review);
	}

	function commit(id: string, hunks: DiffHunk[], sessionId = session, chatMessageId = request): void {
		for (const edit of hunks) {
			const operation = store.audit.begin(sessionId, chatMessageId, call, 'edit_file', 'workspace', false)!;
			operation.record('committed', undefined, edit.filePath, edit.id);
		}
		store.addGroup({ id, sessionId, chatMessageId, hunks, createdAt: Date.now() });
	}

	const saved = () => storage.get(toolAuditStorageKey, scope);
	const actions = (sessionId = session) => store.audit.list(sessionId).map(event => event.action);

	test('reopening associates accept and single-hunk undo with the exact operations, even across reused IDs', async () => {
		await store.initialize(review);
		commit('first', [hunk(change), hunk('next')]);
		commit('second', [hunk(change)], 'other');
		const [first, next] = store.audit.list(session);
		assert.deepEqual(storage.keys(scope, StorageTarget.MACHINE), [toolAuditStorageKey]);
		assert.deepEqual(storage.keys(scope, StorageTarget.USER), []);
		assert.equal(storage.get(toolAuditStorageKey, StorageScope.PROFILE), undefined);
		assert.equal(storage.get(toolAuditStorageKey, StorageScope.APPLICATION), undefined);
		assert.equal(saved(), store.audit.serialize());
		assert.ok(!saved()!.includes(secret));
		await reopen();
		const shared = (await files.readFile(review)).value.toString();
		assert.ok(shared.includes(change));
		assert.ok(!shared.includes(first.operation) && !shared.includes(auditKey(session)));
		store.acceptHunk('first', change);
		store.acceptHunk('first', change);
		store.rejectHunk('first', 'next');
		await reopen();
		assert.deepEqual(store.audit.list(session, path).map(e => [e.action, e.operation, e.hunk]), [
			['committed', first.operation, auditKey(change)], ['committed', next.operation, auditKey('next')],
			['accepted', first.operation, auditKey(change)], ['reverted', next.operation, auditKey('next')],
		]);
		assert.deepEqual(actions('other'), ['committed']);
		assert.ok(!saved()!.includes(secret));
	});

	test('task restoration records only outstanding hunks of that file, request and session', () => {
		commit('first', [hunk(change), hunk('undone'), hunk('pending'), hunk('elsewhere', path + '.bak')]);
		commit('second', [hunk(change)], session, 'another turn');
		commit('third', [hunk(change)], 'other');
		store.acceptHunk('first', change);
		store.rejectHunk('first', 'undone');
		store.taskFileRestored(session, request, path);
		store.taskFileRestored(session, request, path);
		const restored = store.audit.list(session).filter(event => event.action === 'restored');
		assert.deepEqual(restored.map(event => [event.request, event.hunk]), [
			[auditKey(request), auditKey(change)], [auditKey(request), auditKey('pending')],
		]);
		assert.deepEqual(actions('other'), ['committed']);
		assert.equal(saved(), store.audit.serialize());
	});

	test('dismissing a whole review group does not assert that file changes were undone', () => {
		commit('group', [hunk(change), hunk('next')]);
		const before = saved();
		store.rejectAll('group');
		assert.deepEqual(store.getAllAppliedHunks(), []);
		assert.deepEqual(actions(), ['committed', 'committed']);
		assert.equal(saved(), before);
	});

	test('forget removes only one session and late callbacks or restored review groups cannot bring it back', async () => {
		await store.initialize(review);
		commit('first', [hunk(change)]);
		commit('second', [hunk(change)], 'other');
		const pending = store.audit.begin(session, request, call, 'read_file', 'workspace', false)!;
		store.audit.forget(session);
		pending.record('completed');
		assert.ok(!saved()!.includes(auditKey(session)));
		await reopen();
		store.acceptHunk('first', change);
		assert.deepEqual(actions(), []);
		assert.deepEqual(actions('other'), ['committed']);
		store.audit.forget('other');
		await storage.flush();
		assert.equal(saved(), undefined);
		assert.deepEqual(storage.keys(scope, StorageTarget.MACHINE), []);
	});

	test('an expired history is pruned on reopen and idle flush without disabling future writes', async () => {
		const clock = sandbox.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
		const retention = 30 * 24 * 60 * 60 * 1000;
		commit('older', [hunk(change)]);
		assert.ok(saved());
		clock.tick(retention);
		await reopen();
		assert.equal(store.auditStorageFailed, false);
		assert.equal(saved(), undefined);
		commit('recent', [hunk('next')]);
		assert.ok(saved());
		clock.tick(retention);
		await storage.flush();
		assert.equal(saved(), undefined);
	});

	test('a failed storage read keeps the prior history intact even if subsequent reads work', async () => {
		commit('first', [hunk(change)]);
		const prior = saved();
		const warn = sandbox.spy(log, 'warn');
		const read = sandbox.stub(storage, 'get').throws(new Error(secret));
		await reopen();
		read.restore();
		assert.equal(store.auditStorageFailed, true);
		assert.deepEqual(actions(), []);
		commit('second', [hunk('next')], 'other');
		await storage.flush();
		assert.deepEqual(actions('other'), ['committed']);
		assert.equal(saved(), prior);
		assert.ok(warn.calledOnce && !warn.args.flat().join(' ').includes(secret));
		await reopen();
		assert.equal(store.auditStorageFailed, false);
		assert.deepEqual(actions(), ['committed']);
		assert.deepEqual(actions('other'), []);
	});

	test('future versions, invalid JSON and damaged envelopes are preserved without logging their contents', async () => {
		const warn = sandbox.spy(log, 'warn');
		for (const data of ['{"version":1,"events":[' + secret, JSON.stringify({ version: 1, events: secret }),
			JSON.stringify({ version: 2, events: [{ data: secret }] })]) {
			storage.store(toolAuditStorageKey, data, scope, StorageTarget.MACHINE);
			await reopen();
			assert.equal(store.auditStorageFailed, true);
			assert.deepEqual(actions(), []);
			commit('in-memory', [hunk(change)]);
			await storage.flush();
			assert.equal(saved(), data);
		}
		assert.ok(warn.called && !warn.args.flat().join(' ').includes(secret));
	});

	test('write and removal failures are redacted and retried on flush without losing events', async () => {
		const warn = sandbox.spy(log, 'warn');
		const states: boolean[] = [];
		const listener = store.onDidChange(() => states.push(store.auditStorageFailed));
		try {
			const write = sandbox.stub(storage, 'store').throws(new Error(secret));
			const op = store.audit.begin(session, request, call, 'read_file', 'workspace', false)!;
			op.record('requested', undefined, path);
			op.record('approved', 'user');
			assert.equal(store.auditStorageFailed, true);
			assert.equal(saved(), undefined);
			assert.ok(warn.calledOnce);
			write.restore();
			await storage.flush();
			assert.equal(store.auditStorageFailed, false);
			assert.equal(saved(), store.audit.serialize());
			await reopen();
			assert.deepEqual(actions(), ['requested', 'approved']);
			assert.deepEqual(states, [true, false]);
			const remove = sandbox.stub(storage, 'remove').throws(new Error(secret));
			store.audit.forget(session);
			assert.equal(store.auditStorageFailed, true);
			assert.ok(saved());
			remove.restore();
			await storage.flush();
			assert.equal(saved(), undefined);
			assert.equal(store.auditStorageFailed, false);
			assert.ok(warn.calledTwice && !warn.args.flat().join(' ').includes(secret));
		} finally { listener.dispose(); }
	});
});
