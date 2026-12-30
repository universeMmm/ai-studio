/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { InputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { sessionInputVersion } from '../../../src/vs/platform/ai/common/sessionInputVersion.js';
import type { SessionReadReceipt } from '../../../src/vs/platform/ai/common/sessionReading.js';
import { watchSessionInputs } from '../../../src/vs/workbench/contrib/aiChat/browser/studioSessionInputs.js';
import type { IChatRequestSessionReferenceVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { createSessionExcerpt, createWholeSessionReference, peerSession, type StudioPeerSessions } from '../../../src/vs/workbench/contrib/chat/common/attachments/studioSessionExcerpt.js';
import type { IChatService } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';
import type { IChatRequestModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';

const current = URI.parse('vscode-chat-session://local/Y3VycmVudA');
const local = URI.parse('vscode-chat-session://local/c291cmNl');
const other = URI.parse('vscode-chat-session://local/b3RoZXI');
const peer = peerSession('a'.repeat(32), 'c291cmNl')!;
const visible = { requestId: 'question', role: 'user' as const, text: 'left KEEP right', turn: 1, timestamp: 1 };
const question = (text: string, id = visible.requestId) => ({
	id, message: { text }, timestamp: 1, shouldBeBlocked: { get: () => false },
	variableData: { variables: [] as IChatRequestSessionReferenceVariableEntry[] },
});

suite('Session input review', () => {
	let lifetime: DisposableStore;
	setup(() => { lifetime = new DisposableStore(); });
	teardown(() => lifetime.dispose());

	async function fixture(mode: 'whole' | 'excerpt' | 'peer' = 'whole') {
		const uri = mode === 'peer' ? peer : local;
		const entry = mode === 'excerpt' ? await createSessionExcerpt(uri, visible, 5, 9) : await createWholeSessionReference(uri);
		assert.ok(entry);
		const variables = [entry];
		const request = { id: 'turn', session: { sessionResource: current }, variableData: { variables } } as unknown as IChatRequestModel;
		const sessionRead: SessionReadReceipt = {
			status: 'completed', completed: 1, total: 1, missing: 0, deleted: 0,
			ranges: [entry.excerpt ? [1, 1, 5, 9] : [1, 1, 0, visible.text.length]],
		};
		const sessionVersion = await sessionInputVersion(current.toString(), request.id, {
			roots: [entry.excerpt ? { source: 's1', ...entry.excerpt } : { source: 's1', whole: true }],
			snapshots: [{ source: 's1', messages: [visible] }],
			resources: new Map([['s1', uri.toString()]]),
		}, sessionRead);
		assert.ok(sessionVersion);
		const record: InputRecord = {
			v: 1, session: hash(current.toString()), request: hash(request.id), limited: false, attempts: [],
			sources: [{ kind: 'excerpt', treatment: 'included', variable: 0, identity: hash(entry.id) }], sessionRead, sessionVersion,
		};
		const state = { listed: [local, other], deleted: false, granted: true, peerReads: 0, disposed: 0, bodyReads: 0, onAcquire: () => { } };
		const acquired: string[] = [];
		const requests = [question(visible.text)];
		const events = lifetime.add(new Emitter<{ sessionResources: URI[]; reason: 'cleared' }>());
		const submitted = lifetime.add(new Emitter<{ chatSessionResource: URI }>());
		const studioPeers: StudioPeerSessions = {
			onDidInvalidate: Event.None, workspaces: async () => [], list: async () => [],
			allow: () => assert.fail('Review must never grant a peer permission'),
			includes: () => state.granted, isUnavailable: () => false, isDeleted: () => false,
			sourceDigest: () => undefined, hasDeletedSource: () => false,
			read: async () => { state.peerReads++; return [{ visible, children: [] }]; },
		};
		const chat = {
			studioPeers, onDidDisposeSession: events.event, onDidSubmitRequest: submitted.event, getSession: () => undefined,
			isLocalSessionDeleted: (resource: URI) => state.deleted && resource.toString() === local.toString(),
			getLocalSessionHistory: async () => state.listed.map(sessionResource => ({ sessionResource, title: 'private title', lastMessageDate: 1 })),
			acquireOrLoadSession: async (sessionResource: URI) => {
				acquired.push(sessionResource.toString());
				state.onAcquire();
				const getRequests = () => {
					state.bodyReads++;
					return sessionResource.toString() === local.toString() ? requests : [question('unrelated material')];
				};
				return { object: { sessionResource, getRequests }, dispose: () => state.disposed++ };
			},
		} as unknown as IChatService;
		const warnings: string[] = [];
		const watch = () => watchSessionInputs(chat, request, record, lifetime, warning => warnings.push(warning), markdown => markdown.value);
		return { watch, state, requests, acquired, events, submitted, warnings, variables, record };
	}

	test('preflight only checks metadata, explicit comparison reads once and releases the model', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review);
		assert.equal(review.warning(), undefined);
		assert.deepEqual(f.acquired, []);
		assert.equal(await review.compare(CancellationToken.None), 'same');
		assert.deepEqual(f.acquired, [local.toString()]);
		assert.equal(f.state.disposed, 1);
	});

	test('appending a question changes whole-session input', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review);
		f.requests.push(question('new question', 'another'));
		assert.equal(await review.compare(CancellationToken.None), 'different');
		assert.deepEqual(f.acquired, [local.toString()]);
	});

	test('only submissions to a watched session invalidate comparison', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review);
		f.submitted.fire({ chatSessionResource: other });
		assert.equal(review.warning(), undefined);
		f.submitted.fire({ chatSessionResource: local });
		assert.ok(review.warning());
		assert.deepEqual(f.warnings, [review.warning()]);
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(f.acquired, []);
	});

	test('edits outside an excerpt do not change the material that was read', async () => {
		const f = await fixture('excerpt');
		const review = await f.watch();
		assert.ok(review);
		assert.deepEqual(f.acquired, []);
		f.requests[0].message.text = 'xxxx KEEP changed';
		f.requests.push(question('later', 'another'));
		assert.equal(await review.compare(CancellationToken.None), 'same');
	});

	test('ordinary disposal is harmless, deletion invalidates without reloading', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review);
		const notify = () => f.events.fire({ sessionResources: [local], reason: 'cleared' });
		notify();
		assert.equal(review.warning(), undefined);
		assert.equal(f.warnings.length, 0);
		f.state.deleted = true;
		notify();
		assert.ok(review.warning());
		assert.equal(f.warnings.length, 1);
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(f.acquired, []);
		assert.doesNotMatch(f.warnings[0], /private title|KEEP|c291cmNl/);
	});

	test('missing listing, deleted source or swapped pointer cannot authorize a body read', async () => {
		for (const cause of ['missing', 'deleted', 'replaced']) {
			const f = await fixture();
			if (cause === 'missing') { f.state.listed = [other]; }
			if (cause === 'deleted') { f.state.deleted = true; }
			if (cause === 'replaced') { f.variables[0] = await createWholeSessionReference(other); }
			const review = await f.watch();
			assert.ok(review && review.warning());
			assert.equal(await review.compare(CancellationToken.None), 'unavailable');
			assert.deepEqual(f.acquired, []);
		}
	});

	test('peer sessions are never fetched during review, even if a prior grant remains', async () => {
		for (const granted of [false, true]) {
			const f = await fixture('peer');
			f.state.granted = granted;
			const review = await f.watch();
			assert.ok(review && review.warning());
			assert.equal(await review.compare(CancellationToken.None), 'unavailable');
			assert.deepEqual(f.acquired, []);
			assert.equal(f.state.peerReads, 0);
		}
	});

	test('a cancelled comparison cannot acquire a model', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review);
		assert.equal(await review.compare(CancellationToken.Cancelled), 'unavailable');
		assert.deepEqual(f.acquired, []);
	});

	test('cancellation during acquisition releases a late reference without reading its body', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review);
		const cancellation = lifetime.add(new CancellationTokenSource());
		f.state.onAcquire = () => cancellation.cancel();
		assert.equal(await review.compare(cancellation.token), 'unavailable');
		assert.deepEqual(f.acquired, [local.toString()]);
		assert.equal(f.state.bodyReads, 0);
		assert.equal(f.state.disposed, 1);
	});

	test('changing the variable after preflight revokes the original binding', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review);
		f.variables[0] = await createWholeSessionReference(other);
		assert.ok(review.warning());
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(f.acquired, []);
	});

	test('replacing the receipt after preflight cannot unlock another source', async () => {
		const f = await fixture();
		const review = await f.watch();
		assert.ok(review && f.record.sessionVersion);
		f.record.sessionVersion = { ...f.record.sessionVersion, sources: ['7'.repeat(64)] };
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(f.acquired, []);
	});

	test('legacy records without a source version never trigger a reconstruction', async () => {
		const f = await fixture();
		delete f.record.sessionVersion;
		const review = await f.watch();
		assert.ok(review);
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(f.acquired, []);
	});

	test('a new nested pointer cannot widen the frozen set of readable sources', async () => {
		for (const destination of [other, peer]) {
			const f = await fixture();
			const review = await f.watch();
			assert.ok(review);
			f.requests[0].variableData.variables.push(await createWholeSessionReference(destination));
			const compared = await review.compare(CancellationToken.None);
			assert.equal(compared, 'unavailable');
			assert.deepEqual(f.acquired, [local.toString()]);
			assert.equal(f.state.peerReads, 0);
			assert.equal(f.state.disposed, 1);
		}
	});
});
