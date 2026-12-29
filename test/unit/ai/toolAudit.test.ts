/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { useFakeTimers } from 'sinon';
import { auditKey, isAuditedTool, ToolAudit, type AuditAction, type AuditApproval, type AuditEvent, type AuditScope, type AuditTool } from '../../../src/vs/platform/ai/common/toolAudit.js';

const secret = 'sk-synthetic-AUDIT-CANARY-91';
const session = 'chat://' + secret;
const request = 'request-' + secret;
const call = 'tool-' + secret;
const path = '/workspace/示例 ' + secret + '/result.txt';
const hunk = 'diff-' + secret;
const month = 30 * 24 * 60 * 60 * 1000;
const actions = (events: readonly AuditEvent[]) => events.map(event => event.action);

suite('Local, redacted tool audit', () => {
	let audit: ToolAudit;
	setup(() => { audit = new ToolAudit(); });
	teardown(() => audit.dispose());

	test('allowlists the built-ins and rejects malformed runtime identities without recording anything', () => {
		for (const tool of ['read_file', 'write_file', 'edit_file', 'delete_file', 'run_command']) { assert.ok(isAuditedTool(tool)); }
		for (const tool of ['external', 'worktree', 'Agent', 'toString', secret, 'read_file ']) { assert.equal(isAuditedTool(tool), false); }
		const begin = (s?: string, r?: string, c?: string) => audit.begin(s, r, c, 'read_file', 'workspace', false);
		assert.equal(begin(undefined, request, call), undefined);
		assert.equal(begin(session, undefined, call), undefined);
		assert.equal(begin('', request, call), undefined);
		assert.equal(begin(session, '', call), undefined);
		assert.equal(begin('s'.repeat(4097), request, call), undefined);
		assert.equal(begin(session, 'r'.repeat(513), call), undefined);
		assert.equal(begin(session, request, 'c'.repeat(1025)), undefined);
		assert.equal(audit.begin(session, request, call, secret as AuditTool, 'external', false), undefined);
		assert.equal(audit.begin(session, request, call, 'worktree', secret as AuditScope, false), undefined);
		assert.equal(audit.begin(session, request, call, 'external', 'external', secret as unknown as boolean), undefined);
		const op = begin(session, request, call)!;
		op.record(secret as AuditAction);
		op.record('approved', secret as AuditApproval);
		op.record('started', undefined, 'x'.repeat(8193));
		op.record('committed', undefined, path, 'x'.repeat(513));
		op.record('committed', undefined, path);
		op.record('committed', undefined, undefined, hunk);
		op.record('accepted', undefined, path, hunk);
		assert.equal(audit.size, 0);
	});

	test('persists only fixed fields and opaque correlation keys for a delegated, approved and failed operation', () => {
		let changes = 0;
		audit.onDidChange(() => changes++);
		const op = audit.begin(session, request, call, 'run_command', 'isolated', true)!;
		assert.equal(changes, 0);
		assert.equal(audit.size, 0);
		op.record('requested', undefined, path);
		op.record('approved', 'user');
		op.record('started');
		op.record('failed');
		assert.equal(changes, 4);
		const events = audit.list(session, path);
		assert.deepEqual(actions(events), ['requested', 'approved', 'started', 'failed']);
		assert.deepEqual(events.map(e => e.sequence), [1, 2, 3, 4]);
		assert.ok(events.every(e => e.session === auditKey(session) && e.request === auditKey(request) && e.call === auditKey(call)
			&& e.operation === events[0].operation && e.tool === 'run_command' && e.delegated && e.scope === 'isolated'));
		assert.equal(events[0].file, auditKey(path));
		assert.equal(events[1].approval, 'user');
		assert.equal(events[3].approval, undefined);
		assert.equal(audit.list('other session').length, 0);
		assert.equal(audit.list(session, 'other path').length, 0);
		assert.ok(events.every(Object.isFrozen));
		assert.ok(!JSON.stringify(events).includes(secret));
		const serialized = audit.serialize();
		assert.ok(!serialized.includes(secret));
		assert.ok(!serialized.includes('/workspace'));
		const restored = new ToolAudit();
		try {
			restored.load(serialized);
			assert.deepEqual(restored.list(session), events);
			assert.equal(restored.serialize(), serialized);
			restored.begin(session, request, call, 'run_command', 'isolated', true)!.record('notRun');
			assert.equal(restored.list(session).at(-1)?.sequence, 5);
			assert.notEqual(restored.list(session).at(-1)?.operation, events[0].operation);
			restored.load(serialized);
			assert.equal(restored.size, 5);
		} finally { restored.dispose(); }
	});

	test('interleaves reused IDs without combining decisions, requests or file histories', () => {
		const clock = useFakeTimers({ now: Date.now(), toFake: ['Date'] });
		try {
			const a = audit.begin(session, request, call, 'edit_file', 'workspace', false)!;
			const b = audit.begin(session, request, call, 'edit_file', 'workspace', false)!;
			const c = audit.begin(session, 'second request', call, 'read_file', 'workspace', true)!;
			a.record('requested', undefined, path);
			b.record('requested', undefined, 'another.txt');
			c.record('approved', 'policy', path);
			b.record('denied');
			a.record('approved', 'user');
			c.record('cancelled');
			a.record('started');
			a.record('committed', undefined, path, hunk);
			a.record('completed');
			const all = audit.list(session);
			assert.equal(new Set(all.map(e => e.time)).size, 1);
			assert.equal(new Set(all.map(e => e.operation)).size, 3);
			assert.equal(new Set(all.map(e => e.call)).size, 1);
			assert.deepEqual(audit.list(session, path).map(e => e.sequence), [1, 3, 5, 6, 7, 8, 9]);
			assert.deepEqual(actions(audit.list(session, 'another.txt')), ['requested', 'denied']);
			const x = audit.begin(session, request, undefined, 'worktree', 'isolated', true)!;
			const y = audit.begin(session, request, undefined, 'external', 'external', false)!;
			x.record('notRun');
			y.record('failed');
			const [first, second] = audit.list(session).slice(-2);
			assert.notEqual(first.operation, second.operation);
			assert.notEqual(first.call, second.call);
		} finally { clock.restore(); }
	});

	test('matches review and task restoration only to a single actual commit, including after reload', () => {
		const op = audit.begin(session, request, call, 'write_file', 'workspace', false)!;
		op.record('approved', 'review', path);
		audit.review(session, request, path, hunk, 'accepted');
		assert.equal(audit.size, 1);
		op.record('committed', 'explicit', path, hunk);
		op.record('committed', 'explicit', path, hunk);
		const replay = new ToolAudit();
		try {
			const contents = audit.serialize();
			assert.ok(!contents.includes(secret));
			replay.load(contents);
			replay.review(session, 'elsewhere', path, hunk, 'reverted');
			replay.review(session, request, '/another', hunk, 'reverted');
			replay.review(session, request, path, 'other hunk', 'reverted');
			replay.review('other session', request, path, hunk, 'accepted');
			replay.review(session, request, path, hunk, 'accepted');
			replay.review(session, request, path, hunk, 'accepted');
			replay.review(session, request, path, hunk, 'restored');
			const events = replay.list(session, path);
			assert.deepEqual(actions(events), ['approved', 'committed', 'accepted', 'restored']);
			assert.ok(events.every(e => e.operation === events[0].operation));
			assert.equal(events[2].approval, undefined);
			assert.equal(events[3].hunk, auditKey(hunk));
		} finally { replay.dispose(); }
		// Do not resolve an ambiguous commit by picking the latest call.
		audit.begin(session, request, call, 'write_file', 'workspace', false)!.record('committed', undefined, path, hunk);
		audit.review(session, request, path, hunk, 'restored');
		assert.equal(audit.size, 3);
	});

	test('clearing a session blocks stale records, late approvals, replay, review and a new begin with the same identity', () => {
		const op = audit.begin(session, request, call, 'delete_file', 'workspace', false)!;
		op.record('committed', 'explicit', path, hunk);
		const stale = audit.serialize();
		const other = audit.begin('other', request, call, 'external', 'external', true)!;
		other.record('started');
		let changes = 0;
		audit.onDidChange(() => changes++);
		audit.forget(session);
		audit.forget(session);
		op.record('completed');
		audit.review(session, request, path, hunk, 'restored');
		assert.equal(audit.begin(session, request, 'new call', 'read_file', 'workspace', false), undefined);
		audit.load(stale);
		assert.equal(changes, 1);
		assert.deepEqual(audit.list(session), []);
		assert.ok(!audit.serialize().includes(auditKey(session)));
		other.record('completed');
		assert.deepEqual(actions(audit.list('other')), ['started', 'completed']);
		const empty = new ToolAudit();
		try {
			const pending = empty.begin(session, request, call, 'read_file', 'workspace', false)!;
			empty.forget(session);
			pending.record('approved', 'user');
			empty.load(stale);
			assert.equal(empty.size, 0);
		} finally { empty.dispose(); }
		audit.dispose();
		other.record('started');
		assert.equal(audit.size, 0);
		assert.equal(audit.begin('new', request, call, 'run_command', 'workspace', false), undefined);
	});

	test('trims expired and excess events without inferring an earlier decision or inventing a missing commit', () => {
		const clock = useFakeTimers({ now: Date.now(), toFake: ['Date'] });
		try {
			const op = audit.begin(session, request, call, 'write_file', 'workspace', false)!;
			op.record('approved', 'user', path);
			op.record('committed', undefined, path, hunk);
			clock.tick(month - 1);
			assert.equal(audit.size, 2);
			op.record('failed');
			const previous = audit.serialize();
			clock.tick(1);
			assert.deepEqual(actions(audit.list(session)), ['failed']);
			const restored = new ToolAudit();
			try {
				restored.load(previous);
				restored.review(session, request, path, hunk, 'reverted');
				assert.deepEqual(actions(restored.list(session)), ['failed']);
			} finally { restored.dispose(); }
			for (let i = 0; i < 513; i++) { audit.begin(session, request, call, 'external', 'external', true)!.record('started'); }
			assert.equal(audit.size, 512);
			assert.equal(audit.list(session)[0].sequence, 5);
			assert.equal(audit.list(session).at(-1)?.sequence, 516);
			clock.tick(month);
			assert.equal(audit.size, 0);
			assert.ok(!audit.serialize().includes(auditKey(session)));
		} finally { clock.restore(); }
	});

	test('malformed storage, arbitrary fields, invalid enum values and conflicting operation identities are dropped', () => {
		audit.begin(session, request, call, 'read_file', 'workspace', false)!.record('started', undefined, path);
		const [valid] = audit.list(session);
		const pack = (events: unknown[]) => JSON.stringify({ version: 1, events });
		const invalid = [
			{ token: secret }, { command: 'echo ' + secret }, { environment: { KEY: secret } }, { text: secret },
			{ scope: secret }, { tool: secret }, { action: secret }, { approval: secret }, { file: path }, { hunk: hunk },
			{ session }, { request }, { call }, { operation: secret }, { delegated: 1 }, { time: Date.now() + month },
			{ action: 'committed' }, { action: 'restored' }, { file: undefined, hunk: auditKey(hunk) }, { sequence: -1 },
		];
		const replay = new ToolAudit();
		try {
			for (const data of [undefined, '{', 'x'.repeat(400000), 'null', '[]', '{"version":2,"events":[]}',
				JSON.stringify({ version: 1, events: [valid], token: secret }), pack([null, '', {}, ...invalid.map(change => ({ ...valid, ...change }))])]) {
				replay.load(data);
				assert.equal(replay.size, 0);
			}
			replay.load(pack([valid, valid, { ...valid, sequence: 2, session: auditKey('other') },
				{ ...valid, sequence: 3, delegated: true }, { ...valid, sequence: 4, action: 'completed' }]));
			assert.deepEqual(replay.list(session).map(e => e.sequence), [1, 4]);
			assert.equal(replay.list('other').length, 0);
			assert.ok(!replay.serialize().includes(secret));
		} finally { replay.dispose(); }
	});
});
