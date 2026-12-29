/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { useFakeTimers } from 'sinon';
import { hasKey } from '../../../src/vs/base/common/types.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { ExternalFileRequest, ExternalFileResult, ExternalFileTarget } from '../../../src/vs/platform/ai/common/externalFileAccess.js';
import { ExternalFileGrants } from '../../../src/vs/platform/ai/node/externalFileGrants.js';
import { nativeFileHelperName } from '../../../src/vs/platform/ai/node/nativeFile.js';
import type { LocalFileScope } from '../../../src/vs/platform/ai/node/worktreeGrants.js';

const executable = resolve('.build', 'ai-file', nativeFileHelperName);
const denied = { ok: false, reason: 'denied' };
const cancelled = { ok: false, reason: 'cancelled' };
const expired = { ok: false, reason: 'expired' };
const bytes = Buffer.from('changed');

function checkContents(result: ExternalFileResult, expected: string) {
	assert.ok(result.ok && hasKey(result, { bytes: true }));
	assert.equal(Buffer.from(result.bytes).toString(), expected);
}

suite('Single-use file access outside the workspace', () => {
	let directory: string, first: string, second: string, path: string, sibling: string;
	let scope: LocalFileScope, sender: EventEmitter, grants: ExternalFileGrants, target: ExternalFileTarget;
	const run = (request: ExternalFileRequest, owner = scope, signal = new AbortController().signal) => grants.run(owner, request, signal);
	const prepare = async (tool: ExternalFileTarget['tool'] = 'read_file', signal?: AbortSignal) => {
		const selected = { ...target, tool };
		const result = await run({ kind: 'prepare', target: selected }, scope, signal);
		assert.ok(result.ok && hasKey(result, { ticket: true }), JSON.stringify(result));
		assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'ok', 'ticket']);
		assert.ok(result.expiresAt > Date.now());
		return { ticket: result.ticket, target: selected };
	};

	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform) && !(process.platform === 'win32' && process.arch === 'x64')) { this.skip(); }
		directory = await realpath(await mkdtemp(join(tmpdir(), 'studio-external-')));
		first = join(directory, 'first');
		second = join(directory, 'second');
		path = join(directory, '外部 文件.txt');
		sibling = join(directory, 'other.txt');
		await Promise.all([mkdir(first), mkdir(second), writeFile(path, 'original'), writeFile(sibling, 'sibling')]);
		sender = new EventEmitter();
		scope = { sender, workspace: 'project', roots: [URI.file(first), URI.file(second)], isCurrent: () => true };
		grants = new ExternalFileGrants(executable);
		target = { path, sessionId: 'chat', requestId: 'turn', toolCallId: 'call', tool: 'read_file' };
	});
	teardown(async () => {
		sender?.emit('destroyed');
		if (directory) { await rm(directory, { recursive: true, force: true }); }
	});

	test('restricts a ticket to its exact sender, session, turn, call, path and operation', async () => {
		const grant = await prepare();
		const read = { kind: 'read', ...grant } as const;
		for (const patch of [{ path: sibling }, { sessionId: 'other' }, { requestId: 'other' }, { toolCallId: 'other' }, { tool: 'write_file' as const }]) {
			assert.deepEqual(await run({ ...read, target: { ...target, ...patch } }), denied);
		}
		const other = { ...scope, sender: new EventEmitter() };
		assert.deepEqual(await run(read, other), denied);
		assert.deepEqual(await run({ kind: 'cancel', ...grant }, other), denied);
		assert.deepEqual(await run({ kind: 'commit', ...grant, bytes }), denied);
		const [approved, duplicate] = await Promise.all([run(read), run(read)]);
		checkContents(approved, 'original');
		assert.deepEqual(duplicate, denied);
		assert.deepEqual(await run(read), denied);
		assert.deepEqual(await run({ kind: 'commit', ...grant, bytes }), denied);
		assert.equal(await readFile(sibling, 'utf8'), 'sibling');
		assert.equal(await readFile(path, 'utf8'), 'original');
		assert.equal(sender.listenerCount('destroyed'), 0);
	});

	test('allows exactly one local preview and one conditional update, including for undo', async () => {
		for (const tool of ['edit_file', 'write_file', 'undo'] as const) {
			const grant = await prepare(tool);
			const commit = { kind: 'commit', ...grant, bytes: Buffer.from(tool) } as const;
			assert.deepEqual(await run(commit), denied);
			checkContents(await run({ kind: 'read', ...grant }), await readFile(path, 'utf8'));
			assert.deepEqual(await run({ kind: 'read', ...grant }), denied);
			const [approved, duplicate] = await Promise.all([run(commit), run(commit)]);
			checkContents(approved, tool);
			assert.deepEqual(duplicate, denied);
			assert.deepEqual(await run(commit), denied);
			assert.equal(await readFile(path, 'utf8'), tool);
		}
	});

	test('binds the file at preparation, then the exact version at preview', async () => {
		const replaced = await prepare();
		await rename(path, path + '.old');
		await writeFile(path, 'new occupant');
		assert.deepEqual(await run({ kind: 'read', ...replaced }), { ok: false, reason: 'identityChanged' });
		assert.deepEqual(await run({ kind: 'read', ...replaced }), denied);
		const editing = await prepare('edit_file');
		checkContents(await run({ kind: 'read', ...editing }), 'new occupant');
		await writeFile(path, 'saved from another app');
		assert.deepEqual(await run({ kind: 'commit', ...editing, bytes }), { ok: false, reason: 'versionChanged' });
		assert.deepEqual(await run({ kind: 'commit', ...editing, bytes }), denied);
		assert.equal(await readFile(path, 'utf8'), 'saved from another app');
		const undo = await prepare('undo');
		checkContents(await run({ kind: 'read', ...undo }), 'saved from another app');
		await rename(path, path + '.moved');
		assert.equal((await run({ kind: 'commit', ...undo, bytes })).ok, false);
		await assert.rejects(readFile(path), { code: 'ENOENT' });
	});

	test('cancels pending, in-flight and already previewed operations and ignores late decisions', async () => {
		const prepareSignal = new AbortController();
		const pending = await prepare('read_file', prepareSignal.signal);
		prepareSignal.abort();
		assert.deepEqual(await run({ kind: 'read', ...pending }), denied);
		const reading = await prepare();
		const inFlight = run({ kind: 'read', ...reading });
		assert.deepEqual(await run({ kind: 'cancel', ...reading }), cancelled);
		assert.deepEqual(await inFlight, cancelled);
		const editing = await prepare('edit_file');
		checkContents(await run({ kind: 'read', ...editing }), 'original');
		assert.deepEqual(await run({ kind: 'cancel', ...editing }), cancelled);
		assert.deepEqual(await run({ kind: 'commit', ...editing, bytes }), denied);
		assert.equal(await readFile(path, 'utf8'), 'original');
		assert.equal(sender.listenerCount('destroyed'), 0);
	});

	test('does not resurrect a ticket after a workspace change, navigation or close', async () => {
		for (const owner of [
			{ ...scope, workspace: 'other' }, { ...scope, roots: scope.roots.slice(1) }, { ...scope, isCurrent: () => false }
		]) {
			const grant = await prepare();
			assert.deepEqual(await run({ kind: 'read', ...grant }, owner), denied);
			assert.deepEqual(await run({ kind: 'read', ...grant }), denied);
		}
		for (const event of ['did-navigate', 'render-process-gone', 'destroyed']) {
			const grant = await prepare('write_file');
			checkContents(await run({ kind: 'read', ...grant }), 'original');
			sender.emit(event);
			assert.deepEqual(await run({ kind: 'commit', ...grant, bytes }), denied);
		}
		const before = await prepare();
		await rename(second, second + '.moved');
		await mkdir(second);
		assert.deepEqual(await run({ kind: 'read', ...before }), denied);
		assert.equal(await readFile(path, 'utf8'), 'original');
	});

	test('rechecks the originating frame and cancellation just before a reviewed write', async () => {
		const original = scope;
		let current = true;
		scope = { ...original, isCurrent: () => current };
		const grant = await prepare('edit_file');
		checkContents(await run({ kind: 'read', ...grant }), 'original');
		// The current frame can still belong to the same web contents and project.
		scope = original;
		const late = run({ kind: 'commit', ...grant, bytes });
		current = false;
		assert.deepEqual(await late, denied);
		const reviewed = await prepare('write_file');
		checkContents(await run({ kind: 'read', ...reviewed }), 'original');
		const pending = run({ kind: 'commit', ...reviewed, bytes });
		assert.deepEqual(await run({ kind: 'cancel', ...reviewed }), cancelled);
		assert.deepEqual(await pending, cancelled);
		assert.equal(await readFile(path, 'utf8'), 'original');
	});

	test('expires at the original deadline even after a preview, without keeping the window alive', async () => {
		const clock = useFakeTimers({ now: Date.now(), toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		try {
			grants = new ExternalFileGrants(executable, 100);
			const grant = await prepare('edit_file');
			clock.tick(80);
			checkContents(await run({ kind: 'read', ...grant }), 'original');
			clock.tick(20);
			assert.equal(sender.listenerCount('destroyed'), 0);
			assert.deepEqual(await run({ kind: 'commit', ...grant, bytes }), expired);
			const late = await prepare();
			clock.setSystemTime(Date.now() + 100);
			assert.deepEqual(await run({ kind: 'read', ...late }), expired);
			assert.equal(sender.listenerCount('destroyed'), 0);
			assert.equal(await readFile(path, 'utf8'), 'original');
		} finally { clock.restore(); }
	});

	test('rejects ambiguous inputs, virtual roots, links, protected names and targets inside either root', async () => {
		const prepare = (path: string, owner = scope) => run({ kind: 'prepare', target: { ...target, path } }, owner);
		await writeFile(join(first, 'existing'), 'one');
		await writeFile(join(second, 'existing'), 'two');
		// Directory junctions do not require Developer Mode on Windows.
		if (process.platform === 'win32') {
			await symlink(first, path + '.link', 'junction');
			await symlink(second, second + '.link', 'junction');
			assert.equal((await prepare(join(path + '.link', 'existing'))).ok, false);
		} else {
			await symlink(path, path + '.link');
			await symlink(second, second + '.link');
		}
		await link(sibling, sibling + '.link');
		const alias = { ...scope, roots: [URI.file(first), URI.file(second + '.link')] };
		assert.deepEqual(await prepare(join(second, 'existing'), alias), denied);
		assert.deepEqual(await prepare(join(second + '.link', 'existing'), alias), denied);
		for (const invalid of [first, join(first, 'existing'), join(second, 'existing'), './relative', '', path + '/', path + '/..',
			directory + '//other.txt', directory + '/first/../other.txt', path + '\u202e', path + '.link', sibling + '.link', path + '.missing', directory]) {
			assert.equal((await prepare(invalid)).ok, false);
		}
		assert.deepEqual(await prepare(join(directory, '.env')), { ok: false, reason: 'sensitive' });
		for (const roots of [[], [URI.parse('vscode-remote://remote/root')], [URI.file(first).with({ query: 'q' })]]) {
			assert.deepEqual(await prepare(path, { ...scope, roots }), denied);
		}
		for (const input of [null, { kind: 'prepare', target, root: directory }, { kind: 'prepare', target: { ...target, tool: 'delete_file' } },
			{ kind: 'prepare', target: { ...target, requestId: '' } }, { kind: 'read', target, ticket: 'unknown' }]) {
			assert.deepEqual(await run(input as ExternalFileRequest), { ok: false, reason: 'invalidTarget' });
		}
		assert.equal(sender.listenerCount('destroyed'), 0);
	});

	test('reserves only one in-flight decision for the same tool call', async () => {
		const first = prepare();
		assert.deepEqual(await run({ kind: 'prepare', target }), denied);
		const grant = await first;
		assert.deepEqual(await run({ kind: 'cancel', ...grant }), cancelled);
		const next = await prepare();
		assert.notEqual(next.ticket, grant.ticket);
		assert.deepEqual(await run({ kind: 'read', ...grant }), denied);
		checkContents(await run({ kind: 'read', ...next }), 'original');
	});
});
