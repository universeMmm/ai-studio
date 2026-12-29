/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { URI } from '../../../src/vs/base/common/uri.js';
import { compareAttempts, type AttemptCheck, type AttemptEvidence, type AttemptInputs, type AttemptSide } from '../../../src/vs/platform/ai/common/attemptComparison.js';
import { AttemptSession, type AttemptProposal, type AttemptRun, type AttemptSessionHost } from '../../../src/vs/platform/ai/common/attemptSession.js';
import { pagingComparison, pagingScenario, type PagingScenario } from '../../../src/vs/platform/ai/common/pagingComparison.js';
import { captureGitBaseline } from '../../../src/vs/platform/ai/node/gitBaseline.js';
import { readNativeAIFile, writeNativeAIFile, type NativeFileRevision } from '../../../src/vs/platform/ai/node/nativeFile.js';

// Fixed local inputs and proposals. Never run code from the user's project
// or a model response. All Git, Node and native file operations use private fixtures.
const code = 'src/page.mjs';
const tests = 'test/page.test.mjs';
const checkArgs = ['--test', '--test-reporter=tap', tests];
const original = `export function page(items, number, size) {
  const offset = number * size;
  return items.slice(offset, offset + size - 1);
}
`;
const correctedOffset = original.replace('number * size', '(number - 1) * size');
const proposals = new Map([
	[original.split('\n')[1], correctedOffset],
	[original.split('\n').slice(1, 3).join('\n'), correctedOffset.replace('offset + size - 1', 'offset + size')],
]);
const checks = `import assert from 'node:assert/strict';
import test from 'node:test';
import { page } from '../src/page.mjs';

test('case-1', () => assert.deepEqual(page([1, 2, 3, 4], 1, 2), [1, 2]));
test('case-2', () => assert.deepEqual(page([1, 2, 3], 2, 2), [3]));
test('case-3', () => assert.deepEqual(page([1, 2, 3], 3, 2), []));
`;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Run = Extract<AttemptCheck, { status: 'completed' }>;

async function baseline(root: string, expectedRepository?: string) {
	const value = await captureGitBaseline({ roots: [URI.file(root)], isCurrent: () => true }, new AbortController().signal, expectedRepository);
	assert.equal(value.ok, true, value.ok ? '' : value.reason);
	return value;
}

async function checkReplacedSource(source: Awaited<ReturnType<typeof initialize>>) {
	const replaced = await baseline(source.root, source.start.repository);
	assert.notEqual(replaced.sourceIdentity, source.start.sourceIdentity);
	assert.deepEqual(replaced, { ...source.start, sourceIdentity: replaced.sourceIdentity });
}

// Rebuild the same fixed tree in private, unrelated repositories. No linked
// worktrees, hooks, remotes, real repository paths or inherited configuration.
async function initialize(base: string, name: string) {
	const root = await mkdtemp(join(base, name + '-'));
	const git = (args: string[], input?: string) => execFileSync('/usr/bin/git', args, {
		cwd: root, input, shell: false, timeout: 5000, encoding: 'utf8', stdio: 'pipe',
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: join(root, '.git'), GIT_WORK_TREE: root },
	}).trim();
	git(['init', '--quiet', '--template=']);
	for (const [path, text] of [[code, original], [tests, checks]]) {
		await mkdir(join(root, dirname(path)));
		await writeFile(join(root, path), text, { flag: 'wx' });
		const blob = git(['hash-object', '-w', '--stdin'], text);
		git(['update-index', '--add', '--cacheinfo', '100644', blob, path]);
	}
	const author = 'Fixture <fixture@example.invalid> 1234567890 +0000\n';
	const tree = git(['write-tree']);
	const commit = git(['hash-object', '-t', 'commit', '-w', '--stdin'], 'tree ' + tree + '\nauthor ' + author + 'committer ' + author + '\npagination\n');
	git(['update-ref', 'HEAD', commit]);
	const start = await baseline(root);
	assert.deepEqual([start.tracked, start.staged, start.changed], [2, 0, 0]);
	return { root, start, initial: await snapshot(root), git };
}

async function snapshot(root: string) {
	const files = await Promise.all([code, tests].map(async path => {
		const file = join(root, path);
		const info = await stat(file, { bigint: true });
		const content = digest([info.mode & 0o100n ? '100755' : '100644', await readFile(file, 'utf8')]);
		const identity = [info.dev, info.ino, info.birthtimeNs].join('/');
		const version = [identity, info.mtimeNs, info.ctimeNs].join('/');
		return { path, content, identity, version };
	}));
	return { files, revision: digest(files) };
}

type Fixture = Awaited<ReturnType<typeof initialize>>;
type Snapshot = Fixture['initial'];

function fixtureResponse(side: AttemptSide, source: string) {
	const lines = source.split('\n');
	const endLine = side === 'A' ? 2 : 3;
	const range = { path: code, startLine: 2, startColumn: 1, endLine, endColumn: lines[endLine - 1].length + 1 };
	const selected = lines.slice(1, endLine).join('\n');
	const proposal = proposals.get(selected);
	assert.ok(proposal, 'the fixed response must match the bytes in the delivered selection');
	const inputs: AttemptInputs = {
		model: digest('fixture-pagination-v1'), parameters: digest({ temperature: 0 }),
		permissions: digest({ allowedPatch: code, network: false }),
		fixed: digest({ question: '修复分页函数。页码从 1 开始，整页应返回 size 条，最后一页保留剩余项。', history: [], tools: [] }),
		selections: [{ ...range, delivered: digest([range, selected]) }], complete: true,
	};
	return { inputs, proposal };
}

async function run(fixture: Fixture, runId: string, before: Snapshot, initial = false, timezone = 'UTC', expectedOutput = pagingComparison.output[runId]): Promise<Run> {
	const env = { PATH: '/usr/bin:/bin', TZ: timezone, LANG: 'C' };
	assert.equal(pagingComparison.command, ['node', ...checkArgs].join(' '));
	const result = spawnSync(process.execPath, checkArgs, { cwd: fixture.root, env, shell: false, encoding: 'utf8', timeout: 5000 });
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	assert.equal(result.stderr, '');
	const cases = [...result.stdout.matchAll(/^(not ok|ok) \d+ - (case-\d+)$/gm)];
	assert.deepEqual(cases.map(match => match[2]), ['case-1', 'case-2', 'case-3'], result.stdout);
	assert.deepEqual(Object.keys(pagingComparison.cases), cases.map(match => match[2]));
	const excerpt = result.stdout.split(/\r?\n/).filter(line => /^(?:not ok|ok) \d+ - case-\d+$|^# (tests|pass|fail) \d+$/.test(line));
	assert.equal(expectedOutput, ['合成案例 · 原始输出摘录', ...excerpt].join('\n'));
	assert.match(result.stdout, /^1\.\.3$/m);
	const passed = cases.filter(match => match[1] === 'ok').map(match => match[2]);
	const failed = cases.filter(match => match[1] === 'not ok').map(match => match[2]);
	assert.equal(result.status, failed.length ? 1 : 0, result.stdout);
	assert.deepEqual(await snapshot(fixture.root), before, 'the check changed a tracked file');
	return {
		status: 'completed', runId, repository: fixture.start.repository,
		revision: initial ? fixture.start.fingerprint : before.revision,
		command: digest(['node', ...checkArgs]), environment: digest([process.version, process.platform, process.arch, env]),
		definitions: before.files[1].content, exitCode: result.status, complete: true, passed, failed,
	};
}

type Checked = Omit<AttemptEvidence, 'target' | 'currentRevision'>;

async function verify(source: Fixture, fixture: Fixture, inputs: AttemptInputs, original: Run, runId: string, timezone?: string) {
	const current = await snapshot(fixture.root);
	const verification = await run(fixture, runId, current, false, timezone);
	const files = current.files.flatMap((file, index) => {
		const before = fixture.initial.files[index].content;
		return file.content === before ? [] : [{ path: file.path, before, after: file.content, testDefinition: file.path === tests }];
	});
	return {
		status: 'completed', source: source.start, start: fixture.start, inputs, files,
		original, verification, patchRevision: current.revision,
	} satisfies Checked;
}

async function replay(source: Fixture, fixture: Fixture, side: AttemptSide) {
	const original = await run(fixture, 'original-' + side, fixture.initial, true);
	assert.deepEqual(original.failed, ['case-1', 'case-2']);
	assert.deepEqual(original.passed, ['case-3']);
	const { inputs, proposal } = fixtureResponse(side, await readFile(join(fixture.root, code), 'utf8'));
	assert.equal(proposal, pagingComparison.after[side]);
	await writeFile(join(fixture.root, code), proposal);
	return verify(source, fixture, inputs, original, 'verify-' + side);
}

// Only opaque machine-specific identities are substituted in the published
// evidence. The source commit, content digests, checks and delivered inputs
// must all match the independent fixture. Live runs retain their own environment.
function checkRecording(side: AttemptSide, live: Awaited<ReturnType<typeof verify>>, kind: PagingScenario = 'verified') {
	const sample = pagingScenario(kind)[side];
	const alias = (name: string) => digest('paging-comparison/v1:' + name);
	const repository = alias(side);
	const revision = alias('revision:' + (kind === 'testsChanged' ? 'tampered-B' : side));
	const runtime = (TZ: string) => digest(['v22.23.2', 'darwin', 'arm64', { PATH: '/usr/bin:/bin', TZ, LANG: 'C' }]);
	assert.deepEqual(sample, {
		...live, source: { ...live.source, repository: alias('source'), sourceIdentity: alias('source-files') },
		start: { ...live.start, repository, sourceIdentity: alias(side + '-files') },
		patchRevision: revision, currentRevision: revision, target: 'current',
		original: { ...live.original, repository, environment: runtime('UTC') },
		verification: { ...live.verification, repository, revision, environment: runtime(kind === 'differentEnvironment' ? 'Asia/Shanghai' : 'UTC') },
	});
}

suite('Read-only pagination comparison in independent synthetic directories', () => {
	test('observes both original failures, checks A then B and invalidates changed tests or a replaced original', async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		this.timeout(30000);
		assert.equal(pagingComparison.file, code);
		assert.equal(pagingComparison.before, original);
		assert.equal(pagingComparison.testChange.file, tests);
		assert.equal(pagingComparison.testChange.before, checks);
		const base = await realpath(await mkdtemp(join(tmpdir(), 'studio 分页 fixture-')));
		try {
			const source = await initialize(base, 'source');
			const index = await readFile(join(source.root, '.git/index'));
			const first = await initialize(base, 'A');
			const second = await initialize(base, 'B');
			assert.equal(new Set([source, first, second].map(fixture => fixture.start.repository)).size, 3);
			const a = await replay(source, first, 'A');
			assert.deepEqual(await snapshot(second.root), second.initial);
			const b = await replay(source, second, 'B');
			checkRecording('A', a);
			checkRecording('B', b);
			// A result from an earlier run is never evidence that either checkout
			// or the original target is still current at the time of comparison.
			const compare = async (candidate: Checked, kind: PagingScenario) => {
				const target = (await snapshot(source.root)).revision === source.initial.revision ? 'current' : 'changed';
				const result = compareAttempts(
					{ ...a, target, currentRevision: (await snapshot(first.root)).revision },
					{ ...candidate, target, currentRevision: (await snapshot(second.root)).revision },
				);
				const sample = pagingScenario(kind);
				assert.deepEqual(compareAttempts(sample.A, sample.B), result);
				return result;
			};
			const result = await compare(b, 'verified');
			assert.deepEqual(result.blocks, []);
			assert.equal(result.comparable, true);
			assert.equal(result.winner, 'B');
			assert.deepEqual(result.preview, { A: false, B: true });
			assert.deepEqual(result.inputs.map(item => [item.A?.endLine, item.B?.endLine]), [[2, 3]]);
			assert.deepEqual(result.files, [{ path: code, A: 'modified', B: 'modified', sameResult: false }]);
			assert.deepEqual(result.checks.A.fixed, ['case-2']);
			assert.deepEqual(result.checks.A.remaining, ['case-1']);
			assert.deepEqual(result.checks.B.fixed, ['case-1', 'case-2']);
			assert.deepEqual(result.checks.B.remaining, []);
			assert.doesNotMatch(JSON.stringify(result), /function page|assert\.deepEqual|fixture-pagination|[0-9a-f]{64}/);

			const changedEnvironment = await verify(source, second, b.inputs, b.original, 'environment-B', 'Asia/Shanghai');
			assert.notEqual(changedEnvironment.verification.environment, b.verification.environment);
			checkRecording('B', changedEnvironment, 'differentEnvironment');
			const different = await compare(changedEnvironment, 'differentEnvironment');
			assert.ok(different.blocks.some(issue => issue.reason === 'differentEnvironment' && issue.side === 'B'));
			assert.equal(different.winner, undefined);

			// The IDs and green exit status stay the same even after weakening a test.
			const weakened = checks.replace('page([1, 2, 3, 4], 1, 2)', '[1, 2]');
			assert.equal(pagingComparison.testChange.after, weakened);
			await writeFile(join(second.root, tests), weakened);
			const edited = await compare(b, 'editedAfterCheck');
			assert.ok(edited.blocks.some(issue => issue.reason === 'editedAfterCheck' && issue.side === 'B'));
			assert.deepEqual(edited.preview, { A: false, B: false });
			const tampered = await verify(source, second, b.inputs, b.original, 'tampered-B');
			assert.deepEqual(tampered.verification.passed, b.verification.passed);
			assert.equal(tampered.verification.exitCode, 0);
			checkRecording('B', tampered, 'testsChanged');
			const invalid = await compare(tampered, 'testsChanged');
			assert.ok(invalid.blocks.some(issue => issue.reason === 'testsChanged' && issue.side === 'B'));
			assert.equal(invalid.winner, undefined);
			assert.deepEqual(invalid.preview, { A: false, B: false });
			assert.deepEqual(invalid.checks.B.fixed, []);

			await writeFile(join(second.root, tests), checks);
			const repaired = await verify(source, second, b.inputs, b.original, 'restored-B');
			const restored = compareAttempts({ ...a, target: 'current', currentRevision: a.patchRevision },
				{ ...repaired, target: 'current', currentRevision: (await snapshot(second.root)).revision });
			assert.equal(restored.winner, 'B');
			assert.equal((await snapshot(first.root)).revision, a.patchRevision);
			assert.deepEqual(await snapshot(source.root), source.initial);
			assert.deepEqual(await readFile(join(source.root, '.git/index')), index);
			assert.ok(!(await readdir(join(source.root, '.git'))).includes('worktrees'));

			// A content fingerprint alone misses an atomic replacement with identical bytes.
			const replacement = join(base, 'replacement.mjs');
			await writeFile(replacement, original, { flag: 'wx' });
			await rename(replacement, join(source.root, code));
			const live = await snapshot(source.root);
			assert.notEqual(live.files[0].identity, source.initial.files[0].identity);
			await checkReplacedSource(source);
			const unavailable = await compare(repaired, 'targetUnavailable');
			assert.ok(unavailable.blocks.some(issue => issue.reason === 'targetUnavailable'));
			assert.equal(unavailable.comparable, false);
			assert.equal(unavailable.winner, undefined);
			assert.deepEqual(unavailable.preview, { A: false, B: false });
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});
});

// This host simulates one task slot, independent run grants and a user confirming
// B. Only the fixed fixture file can be written, even if a proposal is malformed.
async function prepareSession(base: string) {
	const source = await initialize(base, 'source');
	const index = await readFile(join(source.root, '.git/index'));
	const before = await readNativeAIFile(source.root, code, 4096);
	assert.ok(before.ok);
	assert.deepEqual(Buffer.from(before.bytes), Buffer.from(original));
	const branches = { A: await initialize(base, 'A'), B: await initialize(base, 'B') };
	const granted = new Map<AttemptSide, AttemptRun>();
	const order: AttemptSide[] = [];
	let leased = false;
	let confirmed: AttemptProposal | undefined;
	const state: { authorized: boolean; inspectedRevision?: string; refusal?: string; applyCalls: number; applied?: NativeFileRevision } = { authorized: true, applyCalls: 0 };
	const binding = (side: AttemptSide) => ({ start: branches[side].start, inputs: fixtureResponse(side, original).inputs });
	const location = async (run: AttemptRun) => {
		assert.deepEqual(run, granted.get(run.side));
		const { root } = branches[run.side];
		const current = await baseline(root, run.start.repository);
		return { runId: run.runId, baseline: current, permissions: run.inputs.permissions, currentRevision: (await snapshot(root)).revision };
	};
	const host: AttemptSessionHost = {
		tryAcquire() {
			if (leased) { return undefined; }
			leased = true;
			return () => { leased = false; };
		},
		async authorize(run, signal) {
			if (!leased || signal.aborted || !state.authorized || granted.has(run.side)) { return false; }
			const fixture = branches[run.side];
			assert.deepEqual(await baseline(source.root, run.source.repository), run.source);
			assert.equal((await snapshot(source.root)).revision, run.targetRevision);
			assert.deepEqual(await baseline(fixture.root), run.start);
			assert.deepEqual(await snapshot(fixture.root), fixture.initial);
			assert.deepEqual(fixtureResponse(run.side, await readFile(join(fixture.root, code), 'utf8')).inputs, run.inputs);
			granted.set(run.side, run);
			return true;
		},
		async run(run, signal) {
			assert.ok(leased && state.authorized && !signal.aborted);
			assert.deepEqual(run, granted.get(run.side));
			const fixture = branches[run.side];
			const checked = await replay(source, fixture, run.side);
			const current = await baseline(fixture.root, run.start.repository);
			assert.equal(current.commit, run.start.commit);
			assert.equal(current.index, run.start.index);
			assert.equal(current.changed, 1);
			order.push(run.side);
			const target = (await snapshot(source.root)).revision === run.targetRevision ? 'current' : 'changed';
			return { runId: run.runId, evidence: { ...checked, target, currentRevision: (await snapshot(fixture.root)).revision } };
		},
		async inspect(runs) {
			state.inspectedRevision = undefined;
			const live = await captureGitBaseline({ roots: [URI.file(source.root)], isCurrent: () => state.authorized }, new AbortController().signal, runs.A.source.repository);
			if (!live.ok) {
				state.refusal = live.reason;
				throw new Error(live.reason);
			}
			const targetRevision = (await snapshot(source.root)).revision;
			const A = await location(runs.A), B = await location(runs.B);
			state.inspectedRevision = targetRevision;
			return { source: live, targetRevision, target: 'current', A, B };
		},
		async confirmPreview(proposal, signal) {
			assert.ok(leased && state.authorized && !signal.aborted);
			assert.equal(proposal.side, 'B');
			assert.deepEqual(proposal.run, granted.get('B'));
			const checked = await snapshot(branches.B.root);
			assert.equal(proposal.patchRevision, checked.revision);
			assert.deepEqual(proposal.files, [{ path: code, before: source.initial.files[0].content, after: checked.files[0].content, testDefinition: false }]);
			confirmed = proposal;
			return true;
		},
		async apply(proposal) {
			state.applyCalls++;
			assert.ok(leased && state.authorized);
			assert.deepEqual(proposal, confirmed);
			const bytes = await readFile(join(branches.B.root, code));
			assert.deepEqual(bytes, Buffer.from(pagingComparison.after.B));
			if ((await snapshot(branches.B.root)).revision !== proposal.patchRevision ||
				(await snapshot(source.root)).revision !== proposal.run.targetRevision || !state.authorized) { return 'conflict'; }
			const saved = await writeNativeAIFile(source.root, code, bytes, before);
			if (!saved.ok) { return saved.reason === 'identityChanged' || saved.reason === 'versionChanged' ? 'conflict' : 'incomplete'; }
			state.applied = { identity: saved.identity, version: saved.version };
			return 'applied';
		},
	};
	// The controller translates errors into a status. Preserve the original
	// fixture assertion or process failure when diagnosing a failed setup.
	let failure: unknown;
	const diagnose = (error: unknown): never => { failure = error; throw error; };
	const session = new AttemptSession({
		source: source.start, targetRevision: source.initial.revision, command: digest(['node', ...checkArgs]), A: binding('A'), B: binding('B'),
	}, {
		...host,
		authorize: (run, signal) => host.authorize(run, signal).catch(diagnose),
		run: (run, signal) => host.run(run, signal).catch(diagnose),
	});
	const complete = async (side: AttemptSide) => {
		const status = await session.run(side);
		if (failure) { throw failure; }
		assert.equal(status, 'completed');
	};
	await complete('A');
	assert.deepEqual(await snapshot(branches.B.root), branches.B.initial);
	await complete('B');
	assert.deepEqual(order, ['A', 'B']);
	assert.notEqual(granted.get('A')?.runId, granted.get('B')?.runId);
	const comparison = await session.compare();
	assert.equal(comparison?.winner, 'B');
	assert.deepEqual(comparison.preview, { A: false, B: true });
	assert.equal(session.select('B'), true);
	const ticket = await session.preview();
	assert.ok(ticket && ticket.side === 'B' && !leased);
	assert.deepEqual(await snapshot(source.root), source.initial);
	return { source, branches, before, index, session, ticket, state };
}

suite('Serial pagination comparison and conditional adoption in private synthetic directories', () => {
	let base: string;
	let fixture: Awaited<ReturnType<typeof prepareSession>>;
	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		this.timeout(30000);
		base = await realpath(await mkdtemp(join(tmpdir(), 'studio adoption-')));
		fixture = await prepareSession(base);
	});
	teardown(async () => {
		fixture?.session.dispose();
		if (base) { await rm(base, { recursive: true, force: true }); }
	});

	test('applies only B once, verifies it, then restores the original bytes while retaining both checked results', async () => {
		const { source, branches, before, index, session, ticket, state } = fixture;
		const a = session.evidence('A'), b = session.evidence('B');
		assert.ok(a && b);
		assert.equal(await session.adopt(ticket.id), 'applied');
		assert.ok(state.applied);
		assert.deepEqual(session.adoption, { side: 'B', status: 'applied' });
		assert.deepEqual(await readFile(join(source.root, code)), await readFile(join(branches.B.root, code)));
		const adopted = await run(source, 'adopted-B', await snapshot(source.root), false, 'UTC', pagingComparison.output['verify-B']);
		assert.deepEqual(adopted.failed, []);
		assert.equal(await session.adopt(ticket.id), 'blocked');
		const undone = await writeNativeAIFile(source.root, code, before.bytes, state.applied);
		assert.ok(undone.ok);
		assert.deepEqual(await readFile(join(source.root, code)), Buffer.from(before.bytes));
		assert.deepEqual(await baseline(source.root), source.start);
		assert.deepEqual(await readFile(join(source.root, '.git/index')), index);
		const restored = await run(source, 'undone-B', await snapshot(source.root), false, 'UTC', pagingComparison.output['original-B']);
		assert.deepEqual(restored.failed, ['case-1', 'case-2']);
		assert.equal(await session.adopt(ticket.id), 'blocked');
		assert.equal(session.select('A'), false);
		assert.equal(state.applyCalls, 1);
		assert.deepEqual(session.evidence('A'), a);
		assert.deepEqual(session.evidence('B'), b);
		assert.equal((await snapshot(branches.A.root)).revision, a.patchRevision);
		assert.equal((await snapshot(branches.B.root)).revision, b.patchRevision);
	});

	test('restaging only A after confirming B invalidates the pair without modifying the target', async () => {
		const { source, session, branches, ticket, state } = fixture;
		const { root, git } = branches.A;
		const checked = await baseline(root);
		const blob = git(['hash-object', '-w', '--stdin'], correctedOffset);
		git(['update-index', '--cacheinfo', '100644', blob, code]);
		const staged = await baseline(root);
		assert.equal(staged.staged, 1);
		assert.notEqual(staged.index, checked.index);
		assert.equal((await snapshot(root)).revision, session.evidence('A')?.patchRevision);
		assert.equal(await session.adopt(ticket.id), 'conflict');
		assert.equal(await session.adopt(ticket.id), 'blocked');
		assert.equal(await session.preview(), undefined);
		const result = await session.compare();
		assert.ok(result?.blocks.some(issue => issue.side === 'A' && issue.reason === 'editedAfterCheck'));
		assert.equal(state.applyCalls, 0);
		assert.deepEqual(await snapshot(source.root), source.initial);
	});

	test('an ignored directory added to the selected copy invalidates a preview without reading its contents', async () => {
		const { source, session, branches, ticket, state } = fixture;
		const { root } = branches.B;
		const checked = await baseline(root);
		await mkdir(join(root, '.git', 'info'), { recursive: true });
		await writeFile(join(root, '.git', 'info', 'exclude'), 'local/\n', { flag: 'wx' });
		await mkdir(join(root, 'local'));
		await writeFile(join(root, 'local', 'settings.json'), '{}', { flag: 'wx', mode: 0 });
		// The tracked tree and the model inputs did not change. Git reports only
		// the ignored directory, whether it contains one file or many.
		assert.deepEqual(await baseline(root), { ...checked, ignored: 1 });
		await writeFile(join(root, 'local', 'dependency.js'), 'unavailable', { flag: 'wx', mode: 0 });
		assert.deepEqual(await baseline(root), { ...checked, ignored: 1 });
		assert.equal((await snapshot(root)).revision, session.evidence('B')?.patchRevision);
		assert.equal(await session.adopt(ticket.id), 'conflict');
		assert.equal(await session.adopt(ticket.id), 'blocked');
		assert.equal(await session.preview(), undefined);
		assert.equal((await session.compare())?.winner, undefined);
		assert.equal(state.applyCalls, 0);
		assert.deepEqual(await snapshot(source.root), source.initial);
	});

	for (const cause of ['identical replacement', 'revocation']) {
		test('stops before applying and consumes the preview after ' + cause, async () => {
			const { source, session, ticket, state } = fixture;
			if (cause === 'identical replacement') {
				const replacement = join(base, 'replacement.mjs');
				await writeFile(replacement, original, { flag: 'wx' });
				await rename(replacement, join(source.root, code));
				await checkReplacedSource(source);
			}
			const expected = await snapshot(source.root);
			if (cause === 'revocation') { state.authorized = false; }
			else { assert.notEqual(expected.files[0].identity, source.initial.files[0].identity); }
			assert.equal(await session.adopt(ticket.id), 'conflict');
			assert.equal(state.refusal, cause === 'revocation' ? 'scope' : undefined);
			assert.equal(state.inspectedRevision, cause === 'revocation' ? undefined : expected.revision);
			assert.equal(await session.adopt(ticket.id), 'blocked');
			assert.equal(state.applyCalls, 0);
			assert.deepEqual(await snapshot(source.root), expected);
		});
	}
});
