/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { URI } from '../../../src/vs/base/common/uri.js';
import { sameSnapshot } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import type { GitBaselineFailure } from '../../../src/vs/platform/ai/common/gitBaseline.js';
import { type GitInputQuery, maxGitInputs } from '../../../src/vs/platform/ai/common/gitInput.js';
import type { TurnBaseline } from '../../../src/vs/platform/ai/common/turnBaseline.js';
import { isTurnContents, isVerifiableStart } from '../../../src/vs/platform/ai/common/turnContents.js';
import { captureGitBaseline, captureGitInputs, GitBaselineUnavailable, type WorktreeSnapshot } from '../../../src/vs/platform/ai/node/gitBaseline.js';
import { createTurnCheckouts } from '../../../src/vs/platform/ai/node/turnCheckouts.js';
import { inspectTurnContents } from '../../../src/vs/platform/ai/node/turnContents.js';
import { withVerifiedTurnInputs, withVerifiedTurnSnapshot } from '../../../src/vs/platform/ai/node/turnSnapshot.js';

type Baseline = Extract<TurnBaseline, { ok: true }>;
const failure = (reason: GitBaselineFailure) => (error: unknown) => error instanceof GitBaselineUnavailable && error.reason === reason;
const digest = (path: string) => createHash('sha256').update(path).digest('hex');

suite('Read-only preparation of turn snapshots', () => {
	let base: string, source: string, expected: Baseline, allowed: boolean, controller: AbortController;
	const name = 'src/文件 A.ts';
	const added = 'added.bin';
	const saved = Buffer.from([0, 255, 13, 10]);
	const initialStaging = { added: 1, modified: 1, modeOnly: 0, deleted: 0 };
	const scope = (root = source) => ({ roots: [URI.file(root)], isCurrent: () => allowed });
	const git = (root: string, args: string[], input?: string | Buffer) => {
		assert.equal(dirname(root), base);
		return execFileSync('/usr/bin/git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', ...args], {
			cwd: root, input, timeout: 5000, stdio: 'pipe',
			env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' },
		});
	};
	const id = (args: string[], input?: string) => git(source, args, input).toString().trim();
	const stage = (path: string, text: string) => git(source, [
		'update-index', '--add', '--cacheinfo', '100644', id(['hash-object', '-w', '--stdin'], text), path,
	]);
	const evidence = async (root: string) => {
		const value = await captureGitBaseline(scope(root), controller.signal);
		assert.ok(value.ok && value.sourceIdentity);
		return value;
	};
	const denied = async (original: TurnBaseline, reason: GitBaselineFailure) => {
		await assert.rejects(withVerifiedTurnSnapshot(scope(), controller.signal, original, async () => {
			assert.fail('Unexpected snapshot access');
		}), failure(reason));
	};

	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		controller = new AbortController();
		allowed = true;
		base = await realpath(await mkdtemp(join(tmpdir(), 'turn-snapshot-')));
		source = join(base, 'source');
		await mkdir(source);
		git(source, ['init', '--quiet', '--template=', '--initial-branch=main']);
		stage(name, 'at HEAD');
		stage('missing.ts', 'deleted from disk');
		stage('.gitignore', 'build/\n');
		const author = 'Fixture <example@example.invalid> 1234567890 +0000\n';
		const head = id(['hash-object', '-t', 'commit', '-w', '--stdin'],
			'tree ' + id(['write-tree']) + '\nauthor ' + author + 'committer ' + author + '\nfixture\n');
		git(source, ['update-ref', 'HEAD', head]);
		stage(name, 'staged');
		stage(added, 'staged addition');
		await mkdir(join(source, 'src'));
		await writeFile(join(source, name), 'saved after staging');
		await writeFile(join(source, '.gitignore'), 'build/\n');
		await writeFile(join(source, added), saved);
		await chmod(join(source, added), 0o755);
		expected = await evidence(source);
	});
	teardown(async () => {
		if (base) { await rm(base, { recursive: true, force: true }); }
	});

	test('the read-only report distinguishes raw disk edits, mode-only changes, missing files and zero bytes', async () => {
		const inspect = (baseline: unknown) => inspectTurnContents(scope(), controller.signal, baseline);
		const index = await readFile(join(source, '.git/index'));
		const first = await inspect(expected);
		const bytes = Buffer.byteLength('saved after stagingbuild/\n') + saved.byteLength;
		assert.deepEqual(first, { baseline: expected, matches: [], contents: {
			files: 3, bytes, modified: 2, modeOnly: 0, deleted: 1, staged: initialStaging, both: 2, reverted: 0,
		} });
		assert.deepEqual(await readFile(join(source, '.git/index')), index);
		const empty = 'empty.txt';
		stage(empty, '');
		await writeFile(join(source, empty), '');
		await chmod(join(source, '.gitignore'), 0o755);
		assert.deepEqual(await inspect(expected), { baseline: { ok: false, reason: 'changed' }, matches: [] });
		const next = await evidence(source);
		assert.deepEqual(await inspect(next), { baseline: next, matches: [], contents: {
			files: 4, bytes, modified: 2, modeOnly: 1, deleted: 1, staged: { ...initialStaging, added: 2 }, both: 2, reverted: 0,
		} });
		allowed = false;
		assert.deepEqual(await inspect(next), { baseline: { ok: false, reason: 'scope' }, matches: [] });
		controller.abort();
		assert.deepEqual(await inspect(next), { baseline: { ok: false, reason: 'cancelled' }, matches: [] });
	});

	test('counts staged deletions separately and detects a full revert of a modification and an addition on disk', async () => {
		git(source, ['update-index', '--force-remove', '--', 'missing.ts']);
		git(source, ['update-index', '--chmod=+x', '--', '.gitignore']);
		await chmod(join(source, '.gitignore'), 0o755);
		await writeFile(join(source, name), 'at HEAD');
		await unlink(join(source, added));
		const original = await evidence(source);
		assert.equal(original.staged, 4);
		assert.equal(original.changed, 2);
		const index = await readFile(join(source, '.git/index'));
		assert.deepEqual(await inspectTurnContents(scope(), controller.signal, original), { baseline: original, matches: [], contents: {
			files: 2, bytes: Buffer.byteLength('at HEADbuild/\n'), modified: 1, modeOnly: 0, deleted: 1,
			staged: { added: 1, modified: 1, modeOnly: 1, deleted: 1 }, both: 2, reverted: 2,
		} });
		assert.deepEqual(await readFile(join(source, '.git/index')), index);
		await assert.rejects(stat(join(source, added)), { code: 'ENOENT' });
		await assert.rejects(stat(join(source, 'missing.ts')), { code: 'ENOENT' });
	});

	test('distinguishes mode reversals from two independent changes, including binary and combined content/mode edits', async () => {
		git(source, ['update-index', '--add', '--cacheinfo', '100755', id(['hash-object', '-w', '--stdin'], 'staged'), name]);
		git(source, ['update-index', '--chmod=+x', '--', '.gitignore']);
		git(source, ['update-index', '--add', '--cacheinfo', '100644', git(source, ['hash-object', '-w', '--stdin'], saved).toString().trim(), added]);
		await writeFile(join(source, 'missing.ts'), 'disk only');
		const original = await evidence(source);
		assert.equal(original.staged, 3);
		assert.equal(original.changed, 3);
		assert.deepEqual(await inspectTurnContents(scope(), controller.signal, original), { baseline: original, matches: [], contents: {
			files: 4, bytes: Buffer.byteLength('saved after stagingdisk onlybuild/\n') + saved.byteLength,
			modified: 2, modeOnly: 2, deleted: 0,
			staged: { added: 1, modified: 1, modeOnly: 1, deleted: 0 }, both: 3, reverted: 1,
		} });
	});

	test('an empty index after staging all deletions does not imply an empty HEAD', async () => {
		for (const path of [name, '.gitignore', added]) { await unlink(join(source, path)); }
		git(source, ['read-tree', '--empty']);
		const original = await evidence(source);
		assert.equal(original.tracked, 0);
		assert.deepEqual(await inspectTurnContents(scope(), controller.signal, original), { baseline: original, matches: [], contents: {
			files: 0, bytes: 0, modified: 0, modeOnly: 0, deleted: 0,
			staged: { added: 0, modified: 0, modeOnly: 0, deleted: 3 }, both: 0, reverted: 0,
		} });
	});

	test('returns the ordered selection, prefix, PDF and missing source receipts alongside the verified counts', async () => {
		stage('sample.pdf', 'staged');
		await writeFile(join(source, 'sample.pdf'), saved);
		const queries: GitInputQuery[] = [
			{ file: digest(name), range: [1, 1, 1, 6] },
			{ file: digest('missing.ts') },
			{ file: digest(name), prefixBytes: 5 },
			{ file: digest('sample.pdf'), pdf: { start: 1, end: 2 } },
			{ file: digest(name), range: [1, 7, 1, 12] },
			{ file: digest(name), range: [1, 1, 1, 6] },
		];
		const index = await readFile(join(source, '.git/index'));
		const before = await captureGitInputs(scope(), controller.signal, queries);
		assert.ok(before.baseline.ok);
		const candidate = { ...before.baseline };
		const inspecting = inspectTurnContents(scope(), controller.signal, candidate, queries);
		// An in-flight caller cannot change the requested positions or the returned baseline.
		queries.reverse();
		queries[0] = { file: digest('missing.ts') };
		candidate.repository = 'f'.repeat(64);
		candidate.tracked = -1;
		const result = await inspecting;
		assert.deepEqual(result.baseline, before.baseline);
		assert.deepEqual(result.matches, before.matches);
		assert.deepEqual(result.matches.map(item => !!item), [true, false, true, true, true, true]);
		assert.equal(new Set(result.matches.map(item => item?.version)).size, 5);
		assert.equal(result.contents?.files, 4);
		assert.doesNotMatch(JSON.stringify(result), /sample\.pdf|saved after staging|文件 A/);
		assert.deepEqual(await readFile(join(source, '.git/index')), index);
	});

	test('discards a disk summary if a query changes between reads without moving the Git baseline', async () => {
		const path = join(source, name);
		await chmod(path, 0o644);
		const queries: GitInputQuery[] = [{ file: digest(name), range: [1, 1, 1, 6] }];
		const before = await inspectTurnContents(scope(), controller.signal, expected, queries);
		assert.ok(before.contents && before.matches[0]);
		await assert.rejects(withVerifiedTurnInputs(scope(), controller.signal, expected, queries, async () => {
			await chmod(path, 0o600);
			return 'stale result';
		}), failure('changed'));
		const after = await inspectTurnContents(scope(), controller.signal, expected, queries);
		assert.deepEqual(after.baseline, expected);
		assert.deepEqual(after.contents, before.contents);
		assert.ok(after.matches[0]);
		assert.notEqual(after.matches[0].version, before.matches[0].version);
		assert.notEqual(after.matches[0].binding, before.matches[0].binding);
	});

	test('never publishes a partial observation for invalid requests, lost scope or cancellation', async () => {
		const query = { file: digest(name) };
		const inspect = (queries: GitInputQuery[]) => inspectTurnContents(scope(), controller.signal, expected, queries);
		for (const queries of [[query, { file: name }], new Array(maxGitInputs + 1).fill(query)]) {
			assert.deepEqual(await inspect(queries), { baseline: { ok: false, reason: 'unsafe' }, matches: [] });
		}
		const wrong = { ...expected, repository: 'f'.repeat(64) };
		assert.deepEqual(await inspectTurnContents(scope(), controller.signal, wrong, [query]),
			{ baseline: { ok: false, reason: 'repositoryMismatch' }, matches: [] });
		allowed = false;
		assert.deepEqual(await inspect([query]), { baseline: { ok: false, reason: 'scope' }, matches: [] });
		allowed = true;
		controller.abort();
		assert.deepEqual(await inspect([query]), { baseline: { ok: false, reason: 'cancelled' }, matches: [] });
	});

	test('does not accept impossible summaries, extra fields, stale identities or paths supplied with an observation', async () => {
		assert.ok(isVerifiableStart(expected));
		const counts = { files: 3, bytes: 0, deleted: 1, modified: 2, modeOnly: 0, staged: initialStaging, both: 2, reverted: 0 };
		assert.ok(isTurnContents(counts, expected));
		for (const change of [{ files: 1 }, { bytes: -1 }, { bytes: 20 * 1024 * 1024 }, { modified: 2.1 }, { modeOnly: 2 }, { path: name }]) {
			assert.ok(!isTurnContents({ ...counts, ...change }, expected));
		}
		for (const invalid of [{ ...expected, path: name }, { ...expected, sourceIdentity: undefined }, { ...expected, ignored: 1 }]) {
			assert.deepEqual(await inspectTurnContents(scope(), controller.signal, invalid), { baseline: { ok: false, reason: 'unsafe' }, matches: [] });
		}
	});

	// Only the synthetic fixture's commit, trees and referenced blobs. No
	// refs, history, paths, configuration or shared object store are copied.
	function fixtureObjects() {
		const ids = new Set([expected.commit, id(['rev-parse', 'HEAD^{tree}'])]);
		for (const line of id(['ls-tree', '-rt', 'HEAD']).split('\n')) { ids.add(line.split('\t')[0].split(' ')[2]); }
		for (const line of id(['ls-files', '--stage']).split('\n')) { ids.add(line.split(' ')[1]); }
		const pack = git(source, ['pack-objects', '--stdout'], [...ids].join('\n') + '\n');
		return async (root: string) => { git(root, ['unpack-objects', '-q'], pack); };
	}

	async function selectionInputs() {
		const queries: GitInputQuery[] = [{ file: digest(name), range: [1, 1, 1, 6] }, { file: digest(name), range: [1, 1, 1, 10] }];
		const { matches } = await captureGitInputs(scope(), controller.signal, queries);
		return queries.map((query, i) => {
			const match = matches[i];
			assert.ok(match && !match.prefix);
			return { query, version: match.version, binding: match.binding };
		});
	}

	test('two independent Git copies preserve commit, index, missing files, modes and saved bytes without touching the source', async () => {
		const copies = [join(base, 'A'), join(base, 'B')];
		const index = await readFile(join(source, '.git/index'));
		const { A, B } = await createTurnCheckouts(scope(), controller.signal, expected, {
			directory: base, inputs: await selectionInputs(), seedObjects: fixtureObjects(),
		});
		const initial = [A, B];
		assert.ok(initial.every(state => sameSnapshot(state, expected)));
		assert.equal(new Set([expected, ...initial].map(state => state.repository)).size, 3);
		assert.equal(new Set([expected, ...initial].map(state => state.sourceIdentity)).size, 3);
		for (const root of copies) {
			assert.equal(git(root, ['cat-file', 'blob', ':' + name]).toString(), 'staged');
			assert.equal(git(root, ['cat-file', 'blob', ':' + added]).toString(), 'staged addition');
			assert.equal(await readFile(join(root, name), 'utf8'), 'saved after staging');
			assert.deepEqual(await readFile(join(root, added)), saved);
			assert.equal((await stat(join(root, added))).mode & 0o777, 0o755);
			await assert.rejects(stat(join(root, 'missing.ts')), { code: 'ENOENT' });
		}
		await writeFile(join(copies[0], name), 'only A');
		assert.notEqual((await evidence(copies[0])).fingerprint, expected.fingerprint);
		assert.deepEqual(await evidence(copies[1]), initial[1]);
		assert.deepEqual(await evidence(source), expected);
		assert.deepEqual(await readFile(join(source, '.git/index')), index);
	});

	test('versions and exact selected bytes must match before creating either copy', async () => {
		const inputs = await selectionInputs();
		assert.notEqual(inputs[0].version, inputs[1].version);
		for (const swap of [{ version: inputs[0].version }, { binding: inputs[0].binding }, { query: { file: digest('missing.ts') } }]) {
			await assert.rejects(createTurnCheckouts(scope(), controller.signal, expected, {
				directory: base, inputs: [inputs[0], { ...inputs[1], ...swap }], seedObjects: async () => assert.fail(),
			}), failure('changed'));
			assert.deepEqual(await readdir(base), ['source']);
		}
	});

	test('a matching prefix receipt cannot authorize comparison of the full selection', async () => {
		const query: GitInputQuery = { file: digest(name), range: [1, 1, 1, 10], prefixBytes: 5 };
		const { matches: [match] } = await captureGitInputs(scope(), controller.signal, [query]);
		assert.ok(match && !match.prefix);
		await assert.rejects(createTurnCheckouts(scope(), controller.signal, expected, {
			directory: base, inputs: [{ query, version: match.version, binding: match.binding }], seedObjects: fixtureObjects(),
		}), failure('unsafe'));
		assert.deepEqual(await readdir(base), ['source']);
	});

	test('never reuses a foreign directory or follows an alias, even if it resolves to the source', async () => {
		const options = { directory: base, inputs: await selectionInputs(), seedObjects: async () => assert.fail() };
		await symlink(source, join(base, 'B'));
		await assert.rejects(createTurnCheckouts(scope(), controller.signal, expected, options), failure('unsafe'));
		assert.equal(await realpath(join(base, 'B')), source);
		assert.deepEqual(await evidence(source), expected);
		await unlink(join(base, 'B'));
		await chmod(base, 0o755);
		await assert.rejects(createTurnCheckouts(scope(), controller.signal, expected, options), failure('unsafe'));
		assert.deepEqual(await readdir(base), ['source']);
	});

	for (const reason of ['cancelled', 'scope'] as const) {
		test('stops before publishing any checkout file on ' + reason + ' during object setup', async () => {
			const seed = fixtureObjects();
			await assert.rejects(createTurnCheckouts(scope(), controller.signal, expected, {
				directory: base, inputs: await selectionInputs(), seedObjects: async root => {
					await seed(root);
					if (reason === 'cancelled') { controller.abort(); }
					else { allowed = false; }
				},
			}), failure(reason));
			assert.deepEqual((await readdir(base)).sort(), ['A', 'source']);
			assert.deepEqual(await readdir(join(base, 'A')), ['.git']);
		});
	}

	test('rejects index-only edits to A while creating B and leaves the new staged bytes untouched', async () => {
		const seed = fixtureObjects();
		const first = join(base, 'A');
		await assert.rejects(createTurnCheckouts(scope(), controller.signal, expected, {
			directory: base, inputs: await selectionInputs(), seedObjects: async root => {
				await seed(root);
				if (root === join(base, 'B')) { git(first, ['add', '--', added]); }
			},
		}), failure('changed'));
		assert.deepEqual(git(first, ['cat-file', 'blob', ':' + added]), saved);
		assert.deepEqual(await evidence(source), expected);
	});

	for (const side of ['A', 'source']) {
		test('rejects permission drift in ' + side + ' even outside selections when the Git executable bit stays unchanged', async () => {
			const seed = fixtureObjects();
			const target = join(base, side);
			await assert.rejects(createTurnCheckouts(scope(), controller.signal, expected, {
				directory: base, inputs: await selectionInputs(), seedObjects: async root => {
					await seed(root);
					if (root === join(base, 'B')) { await chmod(join(target, added), 0o711); }
				},
			}), failure('changed'));
			assert.ok(sameSnapshot(await evidence(target), expected));
			assert.equal((await stat(join(target, added))).mode & 0o777, 0o711);
			assert.equal((await stat(join(base, 'B', added))).mode & 0o777, 0o755);
		});
	}

	test('keeps a staged deletion out of both the index and the filesystem', async () => {
		git(source, ['update-index', '--force-remove', '--', 'missing.ts']);
		const original = await evidence(source);
		const { A, B } = await createTurnCheckouts(scope(), controller.signal, original, {
			directory: base, inputs: await selectionInputs(), seedObjects: fixtureObjects(),
		});
		assert.ok(sameSnapshot(A, original) && sameSnapshot(B, original));
		for (const side of ['A', 'B']) {
			assert.equal(git(join(base, side), ['ls-files', '--', 'missing.ts']).length, 0);
			await assert.rejects(stat(join(base, side, 'missing.ts')), { code: 'ENOENT' });
		}
	});

	test('requires original identities, one authorized root and a complete known baseline', async () => {
		const { sourceIdentity, ...legacy } = expected;
		assert.ok(sourceIdentity);
		await denied(legacy, 'unsafe');
		await denied({ ...expected, tracked: Number.MAX_SAFE_INTEGER }, 'unsafe');
		await denied({ ...expected, repository: 'a'.repeat(64) }, 'repositoryMismatch');
		await denied({ ...expected, staged: expected.staged + 1 }, 'changed');
		await denied({ ok: false, reason: 'untrusted' }, 'scope');
		await denied({ ok: false, reason: 'dirty' }, 'changed');
		await denied({ ...expected, untracked: 1 }, 'untracked');
		await denied({ ...expected, ignored: 1 }, 'untracked');
		await assert.rejects(withVerifiedTurnSnapshot({ ...scope(), roots: [URI.file(source), URI.file(base)] },
			controller.signal, expected, async () => assert.fail()), failure('scope'));
		allowed = false;
		await denied(expected, 'scope');
		controller.abort();
		await denied(expected, 'cancelled');
	});

	test('rejects excluded live entries, changed staging at the same commit and lost sources before use', async () => {
		await mkdir(join(source, 'build'));
		await writeFile(join(source, 'build/generated'), 'excluded');
		await denied(expected, 'untracked');
		await unlink(join(source, 'build/generated'));
		await rmdir(join(source, 'build'));
		await writeFile(join(source, 'extra'), 'also excluded');
		await denied(expected, 'untracked');
		await unlink(join(source, 'extra'));
		stage(name, 'other staged bytes');
		const observed = await evidence(source);
		assert.equal(observed.commit, expected.commit);
		assert.equal(observed.fingerprint, expected.fingerprint);
		assert.notEqual(observed.index, expected.index);
		await denied(expected, 'changed');
		await unlink(join(source, name));
		await denied(observed, 'changed');
	});

	test('discards clean counts and matches on permission drift, revocation or cancellation during the second read', async () => {
		const linked = join(base, 'linked');
		git(source, ['worktree', 'add', '--detach', '--quiet', linked, expected.commit]);
		const common = join(source, '.git');
		const directory = { common, admin: join(common, 'worktrees', 'linked') };
		const active = { ...scope(linked), linkedDirectory: async () => directory };
		const path = join(linked, '.gitignore');
		await chmod(path, 0o644);
		const start = await captureGitBaseline(active, controller.signal);
		assert.ok(start.ok);
		const queries = [{ file: digest(name) }];
		const clean = await inspectTurnContents(active, controller.signal, start, queries);
		assert.ok(clean.matches[0]);
		assert.deepEqual(clean.contents, {
			files: 3, bytes: Buffer.byteLength('at HEADdeleted from diskbuild/\n'), modified: 0, modeOnly: 0, deleted: 0,
			staged: { added: 0, modified: 0, modeOnly: 0, deleted: 0 }, both: 0, reverted: 0,
		});
		const inspectDuring = (change: () => void | Promise<void>) => {
			let visits = 0;
			return inspectTurnContents({
				...active, linkedDirectory: async () => {
					// Each observation checks the linked directory before and after reading.
					if (++visits === 3) { await change(); }
					return directory;
				},
			}, controller.signal, start, queries);
		};
		assert.deepEqual(await inspectDuring(() => chmod(path, 0o600)), { baseline: { ok: false, reason: 'changed' }, matches: [] });
		assert.deepEqual(await captureGitBaseline(active, controller.signal), start);
		assert.deepEqual(await inspectDuring(() => { allowed = false; }), { baseline: { ok: false, reason: 'scope' }, matches: [] });
		allowed = true;
		assert.deepEqual(await inspectDuring(() => controller.abort()), { baseline: { ok: false, reason: 'cancelled' }, matches: [] });
	});

	test('uses the registered linked directory on both reads and refuses a withdrawn registration', async () => {
		const linked = join(base, 'linked');
		git(source, ['worktree', 'add', '--detach', '--quiet', linked, expected.commit]);
		const common = join(source, '.git');
		const admin = join(common, 'worktrees', 'linked');
		let registered = true;
		const active = { ...scope(linked), linkedDirectory: async () => registered ? { common, admin } : undefined };
		const start = await captureGitBaseline(active, controller.signal);
		assert.ok(start.ok);
		assert.notEqual(start.repository, expected.repository);
		await withVerifiedTurnSnapshot(active, controller.signal, start, async (baseline, snapshot) => {
			assert.equal(baseline.repository, start.repository);
			assert.equal(snapshot.files.get(name)?.bytes.toString(), 'at HEAD');
		});
		await assert.rejects(withVerifiedTurnSnapshot(active, controller.signal, start, async () => {
			registered = false;
		}), failure('unsafe'));
	});

	test('does not publish outputs after a same-byte file replacement or an index change during use', async () => {
		await assert.rejects(withVerifiedTurnSnapshot(scope(), controller.signal, expected, async () => {
			await writeFile(join(source, 'new.ts'), 'saved after staging', { flag: 'wx' });
			await rename(join(source, 'new.ts'), join(source, name));
			return 'prepared';
		}), failure('changed'));
		const current = await evidence(source);
		assert.ok(sameSnapshot(current, expected));
		assert.notEqual(current.sourceIdentity, expected.sourceIdentity);
		await denied(expected, 'changed');
		await assert.rejects(withVerifiedTurnSnapshot(scope(), controller.signal, current, async () => {
			stage(name, 'late stage');
		}), failure('changed'));
	});

	test('detects borrowed buffer, index, mode and file list mutations and discards the receipt even when the check error was caught', async () => {
		for (const change of ['bytes', 'index', 'mode', 'files']) {
			await assert.rejects(withVerifiedTurnSnapshot(scope(), controller.signal, expected, async (_baseline, snapshot, check) => {
				const file = snapshot.files.get(name)!;
				if (change === 'bytes') { file.bytes[0]++; }
				else if (change === 'index') { snapshot.index = ''; }
				else if (change === 'mode') { file.mode ^= 0o100; }
				else { snapshot.files.clear(); }
				assert.throws(check, failure('changed'));
				assert.ok(file.bytes.every(value => !value));
			}), failure('changed'));
		}
		await assert.rejects(withVerifiedTurnSnapshot(scope(), controller.signal, expected, async (_baseline, snapshot) => {
			snapshot.files.get(name)!.bytes.fill(0);
		}), failure('changed'));
	});

	test('clears borrowed state on success, error, revocation and cancellation, including during the callback', async () => {
		for (const outcome of ['success', 'error', 'scope', 'cancelled']) {
			allowed = true;
			controller = new AbortController();
			let bytes: Buffer | undefined, view: WorktreeSnapshot | undefined;
			const cleared = () => {
				assert.ok(bytes && bytes.length && bytes.every(value => !value));
				assert.ok(view && view.index === '' && view.files.size === 0);
			};
			const result = withVerifiedTurnSnapshot(scope(), controller.signal, expected, async (_baseline, snapshot, check) => {
				view = snapshot;
				bytes = snapshot.files.get(name)!.bytes;
				assert.ok(snapshot.index && bytes.some(Boolean));
				if (outcome === 'error') { throw new Error('fixture failed'); }
				if (outcome === 'scope') { allowed = false; }
				if (outcome === 'cancelled') { controller.abort(); }
				if (outcome !== 'success') {
					assert.throws(check, failure(outcome === 'scope' ? 'scope' : 'cancelled'));
					cleared();
				}
				return 'done';
			});
			if (outcome === 'success') { assert.equal(await result, 'done'); }
			else if (outcome === 'error') { await assert.rejects(result, /fixture failed/); }
			else { await assert.rejects(result, failure(outcome === 'scope' ? 'scope' : 'cancelled')); }
			cleared();
		}
	});
});
