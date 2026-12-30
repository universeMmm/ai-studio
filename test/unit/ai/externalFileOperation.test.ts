/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { useFakeTimers } from 'sinon';
import { URI } from '../../../src/vs/base/common/uri.js';
import { isUUID } from '../../../src/vs/base/common/uuid.js';
import { externalFileOperation } from '../../../src/vs/platform/ai/browser/externalFileOperation.js';
import { type IStudioFileEdits, type StudioEditReview, StudioFileDenied } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import type { ExternalFileRequest, ExternalFileResult, ExternalFileTarget } from '../../../src/vs/platform/ai/common/externalFileAccess.js';

const windows = process.platform === 'win32';
const read: ExternalFileTarget = { sessionId: 'session', requestId: 'turn', toolCallId: 'call', path: windows ? 'D:\\outside\\笔记.txt' : '/outside/笔记.txt', tool: 'read_file' };
const edit: ExternalFileTarget = { ...read, tool: 'edit_file' };
const ticket = '939e38a9-fbfb-40ff-8a5a-8eec7fb40bc5';
const identity = 'a'.repeat(64);
const version = 'b'.repeat(64);
const before = '第一行\r\nsecond\r\n';
const after = '第一行\r\nchanged 😀\r\n';
const lifetime = 120_000;

class FileBridge {
	readonly calls: ExternalFileRequest[] = [];
	readonly ids: string[] = [];
	readonly interrupted: string[] = [];
	expiresAt = Date.now() + lifetime;
	onInvoke?: (request: ExternalFileRequest) => ExternalFileResult | void;

	async invoke(channel: string, id: string, request: ExternalFileRequest): Promise<ExternalFileResult | undefined> {
		if (channel === 'vscode:ai-studio:cancelExec') {
			this.interrupted.push(id);
			return undefined;
		}
		assert.equal(channel, 'vscode:ai-studio:externalFile');
		this.ids.push(id);
		this.calls.push(structuredClone(request));
		const result = this.onInvoke?.(request);
		if (result) { return result; }
		switch (request.kind) {
			case 'prepare': return { ok: true, ticket, expiresAt: this.expiresAt };
			case 'read': return { ok: true, bytes: Buffer.from(before), identity, version };
			case 'commit': return { ok: true, bytes: request.bytes, identity, version: 'c'.repeat(64) };
			case 'cancel': return { ok: false, reason: 'cancelled' };
		}
	}

	verify(target: ExternalFileTarget, ...kinds: ExternalFileRequest['kind'][]): void {
		assert.deepEqual(this.calls.map(call => call.kind), kinds);
		assert.equal(new Set(this.ids).size, kinds.length);
		for (const id of this.ids) { assert.ok(isUUID(id)); }
		for (const call of this.calls) {
			const { kind } = call;
			const expected = kind === 'prepare' ? { kind, target } : { kind, target, ticket };
			assert.deepEqual(call, kind === 'commit' ? { ...expected, bytes: new TextEncoder().encode(after) } : expected);
		}
	}
}

suite('External file operation in the workbench', () => {
	let previous: PropertyDescriptor | undefined;
	let bridge: FileBridge;
	let host: IStudioFileEdits;
	let controller: AbortController;
	let current: boolean;
	let permitted: boolean;
	let dirty: boolean;
	let approvals: ExternalFileTarget[];
	let reviews: StudioEditReview[];
	let audit: string[];

	setup(function () {
		previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		bridge = new FileBridge();
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: bridge } });
		controller = new AbortController();
		current = true;
		permitted = true;
		dirty = false;
		approvals = [];
		reviews = [];
		audit = [];
		host = {
			_serviceBrand: undefined, useNative: true,
			isExternalSessionCurrent: id => current && id === read.sessionId,
			requestExternalAccess: async (target, expiresAt, signal) => {
				assert.equal(expiresAt, bridge.expiresAt);
				assert.equal(signal.aborted, false);
				assert.deepEqual(bridge.calls.map(call => call.kind), ['prepare']);
				approvals.push(target);
				return true;
			},
			dirtyDocument: async () => assert.fail('Never read an external editor draft'),
			isDirty: (uri, aliases) => {
				assert.equal(uri.toString(), URI.file(read.path).toString());
				assert.deepEqual(aliases, []);
				return dirty;
			},
			review: async (review, signal) => {
				assert.equal(signal?.aborted, false);
				assert.deepEqual(bridge.calls.map(call => call.kind), ['prepare', 'read']);
				reviews.push(review);
				return true;
			},
		};
	});

	teardown(() => {
		if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
	});

	function run(target = edit, update: ((value: string, id: string) => string) | undefined = target.tool === 'read_file' ? undefined : () => after) {
		return externalFileOperation(host, target, {
			signal: controller.signal, update,
			check: () => { if (!permitted) { throw new StudioFileDenied('Policy changed'); } },
			audit: action => audit.push(action),
		});
	}

	test('a read cannot inherit a later update callback, path or tool change from the caller', async () => {
		const target = { ...read };
		const options = { check: () => undefined, update: undefined as (() => string) | undefined };
		const operation = externalFileOperation(host, target, options);
		target.path = '/outside/other.txt';
		target.tool = 'write_file';
		options.update = () => after;
		const result = await operation;
		assert.deepEqual(approvals, [read]);
		assert.equal(result.before.toString(), before);
		assert.deepEqual(Object.keys(result).sort(), ['before', 'identity']);
		assert.equal(result.identity, identity);
		assert.equal(reviews.length, 0);
		bridge.verify(read, 'prepare', 'read');
	});

	for (const tool of ['edit_file', 'write_file', 'undo'] as const) {
		test(tool + ' commits only the exact approved preview with the original ticket', async () => {
			const target = { ...edit, tool };
			const result = await run(target, (text, id) => {
				assert.equal(text, before);
				assert.equal(id, identity);
				return after;
			});
			assert.deepEqual(approvals, [target]);
			assert.equal(reviews.length, 1);
			const { uri, ...preview } = reviews[0];
			assert.equal(uri.toString(), URI.file(target.path).toString());
			assert.deepEqual(preview, { before, after, dirty: false, refreshed: false });
			assert.deepEqual(audit, ['requested', 'approved', 'started']);
			assert.equal(result.before.toString(), before);
			assert.equal(result.after, after);
			assert.equal(result.identity, identity);
			bridge.verify(target, 'prepare', 'read', 'commit');
		});
	}

	test('unsupported hosts, invalid paths, wrong sessions and inconsistent capabilities never prepare a ticket', async () => {
		const paths = ['other', '/outside/../other', '/outside/.env', '/outside/line\nbreak', '/outside/\u202Ename'];
		if (windows) { paths.push('D:\\outside\\.env', 'D:\\outside\\x.txt:stream', 'D:\\outside\\..\\x', '\\\\server\\share\\file', 'D:\\AUX.txt'); }
		for (const path of paths) {
			await assert.rejects(run({ ...read, path }), StudioFileDenied);
		}
		await assert.rejects(run({ ...read, sessionId: 'other' }), StudioFileDenied);
		await assert.rejects(run(read, () => after), StudioFileDenied);
		await assert.rejects(externalFileOperation(host, edit, { check: () => undefined }), StudioFileDenied);
		for (const missing of [{ useNative: false }, { requestExternalAccess: undefined }, { isExternalSessionCurrent: undefined }]) {
			await assert.rejects(externalFileOperation({ ...host, ...missing }, read, { check: () => undefined }), StudioFileDenied);
		}
		assert.equal(approvals.length, 0);
		bridge.verify(read);
	});

	for (const change of ['deny', 'switch', 'policy', 'cancel', 'dirty']) {
		test(change + ' while waiting for access prevents the first read and releases the ticket', async () => {
			host.requestExternalAccess = async () => {
				if (change === 'switch') { current = false; }
				if (change === 'policy') { permitted = false; }
				if (change === 'cancel') { controller.abort(); }
				if (change === 'dirty') { dirty = true; }
				return change !== 'deny';
			};
			await assert.rejects(run(), StudioFileDenied);
			assert.ok(!audit.includes('started'));
			assert.equal(reviews.length, 0);
			bridge.verify(edit, 'prepare', 'cancel');
		});
	}

	for (const change of ['deny', 'switch', 'policy', 'cancel', 'dirty']) {
		test(change + ' while reviewing prevents commit even if the view returns a late approval', async () => {
			host.review = async review => {
				assert.equal(Reflect.set(review, 'after', 'unexpected'), false);
				if (change === 'switch') { current = false; }
				if (change === 'policy') { permitted = false; }
				if (change === 'cancel') { controller.abort(); }
				if (change === 'dirty') { dirty = true; }
				return change !== 'deny';
			};
			await assert.rejects(run(), StudioFileDenied);
			bridge.verify(edit, 'prepare', 'read', 'cancel');
		});
	}

	for (const phase of ['access', 'review']) {
		test('the deadline closes the ' + phase + ' prompt and rejects its late answer', async () => {
			const clock = useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
			try {
				bridge.expiresAt = Date.now() + lifetime;
				const expire = (signal: AbortSignal) => {
					clock.tick(lifetime);
					assert.equal(signal.aborted, true);
					return true;
				};
				if (phase === 'access') { host.requestExternalAccess = async (_target, _expires, signal) => expire(signal); }
				else { host.review = async (_review, signal) => expire(signal!); }
				await assert.rejects(run(), /已过期/);
				if (phase === 'access') { bridge.verify(edit, 'prepare', 'cancel'); }
				else { bridge.verify(edit, 'prepare', 'read', 'cancel'); }
			} finally { clock.restore(); }
		});
	}

	test('an already expired ticket is released before opening any prompt', async () => {
		bridge.expiresAt = Date.now() - 1;
		await assert.rejects(run(), /已过期/);
		assert.equal(approvals.length, 0);
		assert.deepEqual(audit, []);
		bridge.verify(edit, 'prepare', 'cancel');
	});

	for (const change of ['dirty', 'switch', 'stop']) {
		test(change + ' during the file read discards returned bytes before computing the proposed text', async () => {
			bridge.onInvoke = request => {
				if (request.kind !== 'read') { return; }
				if (change === 'dirty') { dirty = true; }
				if (change === 'switch') { current = false; }
				if (change === 'stop') { controller.abort(); }
			};
			await assert.rejects(run(edit, () => assert.fail('Discard the late read')), StudioFileDenied);
			assert.equal(reviews.length, 0);
			bridge.verify(edit, 'prepare', 'read', 'cancel');
			assert.deepEqual(bridge.interrupted, change === 'stop' ? [bridge.ids[1]] : []);
		});
	}

	test('a changed file before preview is never submitted for editing', async () => {
		bridge.onInvoke = request => request.kind === 'read' ? { ok: false, reason: 'identityChanged' } : undefined;
		await assert.rejects(run(), /已变化/);
		assert.equal(reviews.length, 0);
		bridge.verify(edit, 'prepare', 'read', 'cancel');
	});

	test('a rejected version at commit is never retried or reported as applied', async () => {
		bridge.onInvoke = request => request.kind === 'commit' ? { ok: false, reason: 'versionChanged' } : undefined;
		await assert.rejects(run(), /已变化/);
		bridge.verify(edit, 'prepare', 'read', 'commit', 'cancel');
	});

	test('an acknowledged commit still produces a record if Stop raced the write', async () => {
		bridge.onInvoke = request => { if (request.kind === 'commit') { controller.abort(); } };
		const result = await run();
		assert.equal(result.after, after);
		bridge.verify(edit, 'prepare', 'read', 'commit');
		assert.deepEqual(bridge.interrupted, [bridge.ids[2]]);
	});

	test('unchanged text requires neither review nor commit and drops the unused write ticket', async () => {
		const result = await run(edit, text => text);
		assert.equal(result.after, undefined);
		assert.equal(reviews.length, 0);
		bridge.verify(edit, 'prepare', 'read', 'cancel');
	});

	test('lossy UTF-8 input cannot be rewritten as replacement characters', async () => {
		bridge.onInvoke = request => request.kind === 'read' ? { ok: true, bytes: Uint8Array.of(0xff), identity, version } : undefined;
		await assert.rejects(run(), StudioFileDenied);
		assert.equal(reviews.length, 0);
		bridge.verify(edit, 'prepare', 'read', 'cancel');
	});

	test('a closed review does not leak the ticket or obscure the original failure', async () => {
		host.review = async () => { throw new Error('Review closed'); };
		bridge.onInvoke = request => { if (request.kind === 'cancel') { throw new Error('IPC closed'); } };
		await assert.rejects(run(), /Review closed/);
		bridge.verify(edit, 'prepare', 'read', 'cancel');
	});
});
