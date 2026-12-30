/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { createSandbox } from 'sinon';
import { URI } from '../../../src/vs/base/common/uri.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../src/vs/platform/storage/common/storage.js';
import { StudioSessionGrants } from '../../../src/vs/workbench/contrib/chat/common/attachments/studioSessionGrants.js';

const current = '0'.repeat(32);
const origin = 'a'.repeat(32);
const other = 'b'.repeat(32);
const resource = URI.from({ scheme: 'ai-studio-session', authority: origin, path: '/Private_Session-1' });
const sibling = resource.with({ path: '/Private_Session-2' });
const sameIdElsewhere = resource.with({ authority: other });
const whole = 'studio.wholeSession.' + 'c'.repeat(40);
const fragment = 'studio.sessionExcerpt.' + 'c'.repeat(40);
const anotherFragment = 'studio.sessionExcerpt.' + 'd'.repeat(40);
const scope = StorageScope.WORKSPACE;

suite('Studio explicit cross-workspace session grants', () => {
	const sandbox = createSandbox();
	let storage: InMemoryStorageService;
	let workspace: string;
	let grants: StudioSessionGrants;
	const reopen = () => new StudioSessionGrants(storage, () => workspace);
	const keys = () => storage.keys(scope, StorageTarget.MACHINE);

	setup(() => {
		storage = new InMemoryStorageService();
		workspace = current;
		grants = reopen();
	});

	teardown(() => {
		sandbox.restore();
		storage.dispose();
	});

	test('binds each choice to its receiving workspace, exact source and whole or fragment pointer', () => {
		assert.equal(grants.includes(resource, fragment), false);
		grants.allow(resource, fragment);
		assert.equal(grants.includes(URI.parse(resource.toString()), fragment), true);
		assert.equal(grants.includes(resource, whole), false);
		assert.equal(grants.includes(resource, anotherFragment), false);
		assert.equal(grants.includes(sibling, fragment), false);
		assert.equal(grants.includes(sameIdElsewhere, fragment), false);
		assert.equal(reopen().includes(resource, fragment), true);
		workspace = other;
		assert.equal(grants.includes(resource, fragment), false);
		assert.equal(reopen().includes(resource, fragment), false);
		grants.allow(resource, whole);
		assert.equal(grants.includes(resource, whole), true);
		grants.markDeleted(resource);
		assert.equal(grants.isDeleted(resource), true);
		workspace = current;
		assert.equal(grants.isDeleted(resource), false);
		assert.equal(grants.includes(resource, whole), false);
		assert.equal(grants.includes(resource, fragment), true);
	});

	test('persists only digests in machine-local workspace storage', () => {
		grants.allow(resource, fragment);
		grants.allow(sibling, whole);
		grants.markDeleted(sibling);
		assert.equal(keys().length, 1);
		const [key] = keys();
		assert.deepEqual(storage.keys(scope, StorageTarget.USER), []);
		assert.equal(storage.get(key, StorageScope.PROFILE), undefined);
		assert.equal(storage.get(key, StorageScope.APPLICATION), undefined);
		const raw = storage.get(key, scope, '');
		for (const value of [current, origin, resource.path, sibling.path, 'Private_Session', 'ai-studio-session', 'studio.', 'c'.repeat(40)]) {
			assert.ok(!(key + raw).includes(value));
		}
		const saved = JSON.parse(raw);
		assert.deepEqual(Object.keys(saved).sort(), ['deleted', 'grants']);
		assert.equal(saved.grants.length, 1);
		assert.equal(saved.grants[0].length, 2);
		assert.equal(saved.deleted.length, 1);
		for (const digest of [...saved.grants[0], ...saved.deleted]) { assert.match(digest, /^[0-9a-f]{40}$/); }
	});

	test('matches nested hints to the receiving workspace and source without granting a pointer', () => {
		const hint = grants.sourceDigest(resource)!;
		assert.match(hint, /^[0-9a-f]{40}$/);
		assert.notEqual(grants.sourceDigest(sibling), hint);
		assert.notEqual(grants.sourceDigest(sameIdElsewhere), hint);
		assert.equal(grants.hasDeletedSource([hint]), false);
		assert.deepEqual(keys(), []);
		workspace = other;
		const otherHint = grants.sourceDigest(resource)!;
		assert.notEqual(otherHint, hint);
		workspace = current;
		assert.equal(grants.includes(resource, whole), false);
		grants.markDeleted(resource);
		const restored = reopen();
		assert.equal(restored.hasDeletedSource([otherHint, restored.sourceDigest(sameIdElsewhere)!]), false);
		assert.equal(restored.hasDeletedSource([otherHint, hint]), true);
		assert.equal(restored.hasDeletedSource([]), false);
		assert.equal(restored.includes(resource, whole), false);
	});

	test('rejects local, malformed and unscoped URIs and any other kind of attachment', () => {
		const invalid = [
			URI.file('/private/file.ts'), URI.parse('vscode-chat-session://local/Y2hhdA'),
			resource.with({ scheme: 'other' }), resource.with({ query: 'id=source' }), resource.with({ fragment: 'extra' }),
			...['', current, origin.toUpperCase(), origin.slice(1), origin + 'a', 'g'.repeat(32)].map(authority => resource.with({ authority })),
			...['/', '/a/b', '/..', '/a.b', '/a+b', '/a=', '/a b', '/正文', '/x\n', '/' + 'a'.repeat(257)].map(path => resource.with({ path })),
		];
		for (const uri of invalid) {
			assert.equal(grants.sourceDigest(uri), undefined);
			grants.allow(uri, whole);
			grants.markDeleted(uri);
			assert.equal(grants.includes(uri, whole), false);
			assert.equal(grants.isDeleted(uri), false);
		}
		for (const id of ['', 'other.' + 'c'.repeat(40), 'studio.wholeSession.' + 'F'.repeat(40), whole.slice(1),
			fragment.slice(0, -1), whole + '0', whole + '\n', 'studio.sessionExcerpt.' + 'g'.repeat(40)]) {
			grants.allow(resource, id);
			assert.equal(grants.includes(resource, id), false);
		}
		for (const id of ['', 'no-workspace', origin, other.slice(1), other.toUpperCase(), current + '0']) {
			workspace = id;
			grants.allow(resource, fragment);
			grants.markDeleted(resource);
			assert.equal(grants.includes(resource, fragment), false);
			assert.equal(grants.isDeleted(resource), false);
		}
		assert.deepEqual(keys(), []);
		workspace = current;
		for (const path of ['/-', '/' + '_'.repeat(256)]) {
			const uri = resource.with({ path });
			grants.allow(uri, whole);
			assert.equal(grants.includes(uri, whole), true);
		}
	});

	test('deletion revokes every choice for that source only and prevents replay after reopening', () => {
		const choices = [whole, fragment, anotherFragment];
		for (const source of [resource, sibling, sameIdElsewhere]) {
			for (const id of choices) { grants.allow(source, id); }
		}
		const second = reopen();
		assert.equal(second.includes(resource, whole), true);
		grants.markDeleted(resource);
		assert.equal(second.isDeleted(resource), true);
		assert.equal(second.includes(resource, whole), false);
		for (const id of choices) {
			second.allow(resource, id);
			assert.equal(reopen().includes(resource, id), false);
			assert.equal(reopen().includes(sibling, id), true);
			assert.equal(reopen().includes(sameIdElsewhere, id), true);
		}
		assert.equal(reopen().isDeleted(resource), true);
		assert.equal(second.isDeleted(sibling), false);
	});

	test('retains the latest 1024 distinct explicit selections, refreshing a repeated selection', () => {
		const id = (index: number) => 'studio.sessionExcerpt.' + index.toString(16).padStart(40, '0');
		for (let index = 0; index < 1024; index++) { grants.allow(resource, id(index)); }
		grants.allow(resource, id(0));
		assert.equal(grants.includes(resource, id(1)), true);
		grants.allow(resource, id(1024));
		const restored = reopen();
		assert.equal(restored.includes(resource, id(0)), true);
		assert.equal(restored.includes(resource, id(1)), false);
		assert.equal(restored.includes(resource, id(2)), true);
		assert.equal(restored.includes(resource, id(1024)), true);
	});

	test('retains the latest 512 distinct deletions without resurrecting an evicted grant', () => {
		const item = (index: number) => resource.with({ path: '/session-' + index });
		grants.allow(item(1), whole);
		for (let index = 0; index < 512; index++) { grants.markDeleted(item(index)); }
		grants.markDeleted(item(0));
		assert.equal(grants.isDeleted(item(1)), true);
		grants.markDeleted(item(512));
		const restored = reopen();
		assert.equal(restored.isDeleted(item(0)), true);
		assert.equal(restored.isDeleted(item(1)), false);
		assert.equal(restored.includes(item(1), whole), false);
		assert.equal(restored.isDeleted(item(2)), true);
		assert.equal(restored.isDeleted(item(512)), true);
	});

	test('never trusts part of a malformed record or a stale cache after an external change', () => {
		grants.allow(resource, whole);
		const [key] = keys();
		const raw = storage.get(key, scope, '');
		const saved = JSON.parse(raw);
		const [pair] = saved.grants;
		const invalid = [
			'', '{', 'null', '[]', ' '.repeat(120000) + raw,
			raw.replace('"deleted":[]', '"deleted":["' + pair[0] + '"],"deleted":[]'),
			...[{ ...saved, extra: 'secret' }, { ...saved, deleted: null }, { ...saved, deleted: [pair[0]] },
				{ ...saved, deleted: ['not a digest'] }, { ...saved, grants: [pair, pair] },
				{ ...saved, grants: [pair, [pair[0], 'private']] }, { ...saved, grants: [pair, null] },
				{ ...saved, deleted: Array.from({ length: 513 }, (_, i) => i.toString(16).padStart(40, '0')) },
			].map(value => JSON.stringify(value)),
		];
		for (const value of invalid) {
			storage.store(key, value, scope, StorageTarget.MACHINE);
			assert.equal(grants.includes(resource, whole), false);
			grants.allow(resource, whole);
			assert.equal(grants.includes(resource, whole), false);
			storage.store(key, raw, scope, StorageTarget.MACHINE);
			assert.equal(grants.includes(resource, whole), true);
		}
		storage.remove(key, scope);
		assert.equal(grants.includes(resource, whole), false);
	});

	test('fails closed on storage failures and keeps a failed revocation in effect', () => {
		grants.allow(resource, whole);
		grants.allow(sibling, fragment);
		const get = sandbox.stub(storage, 'get').throws(new Error('unavailable'));
		assert.equal(grants.includes(resource, whole), false);
		grants.allow(resource, anotherFragment);
		get.restore();
		assert.equal(grants.includes(resource, anotherFragment), false);
		const store = sandbox.stub(storage, 'store').throws(new Error('read-only'));
		grants.allow(sibling, whole);
		grants.markDeleted(resource);
		assert.equal(grants.hasDeletedSource([grants.sourceDigest(resource)!]), true);
		assert.equal(grants.hasDeletedSource([grants.sourceDigest(sibling)!]), false);
		store.restore();
		assert.equal(grants.includes(sibling, whole), false);
		assert.equal(grants.includes(sibling, fragment), true);
		grants.allow(resource, whole);
		assert.equal(grants.includes(resource, whole), false);
		assert.equal(grants.isDeleted(resource), true);
		grants.markDeleted(resource);
		assert.equal(reopen().isDeleted(resource), true);
		assert.equal(reopen().includes(resource, whole), false);
	});
});
