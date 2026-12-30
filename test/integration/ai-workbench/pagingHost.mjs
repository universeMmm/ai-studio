/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { URI } from '../../../out/vs/base/common/uri.js';
import { pagingComparison } from '../../../out/vs/platform/ai/common/pagingComparison.js';
import { captureGitBaseline } from '../../../out/vs/platform/ai/node/gitBaseline.js';
import { readNativeAIFile, writeNativeAIFile } from '../../../out/vs/platform/ai/node/nativeFile.js';

// Desktop test process only. No project path or executable comes from the
// renderer. Accept only byte-for-byte matches to the reviewed paging fixture.
const { file, before, after, testChange } = pagingComparison;
const args = ['--test', '--test-reporter=tap', 'test/page.test.mjs'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const command = digest(['node', ...args]);
const env = { PATH: '/usr/bin:/bin', TZ: 'UTC', LANG: 'C' };
const environment = digest([process.version, process.platform, process.arch, env]);

async function baseline(root) {
	const value = await captureGitBaseline({ roots: [URI.file(root)], isCurrent: () => true }, new AbortController().signal);
	assert.ok(value.ok, value.reason);
	return value;
}

async function snapshot(root) {
	const files = await Promise.all([file, testChange.file].map(async path => {
		const result = await readNativeAIFile(root, path, 4096);
		assert.ok(result.ok, result.reason);
		const text = Buffer.from(result.bytes).toString();
		assert.ok((path === file ? [before, after.A, after.B] : [testChange.before, testChange.after]).includes(text), 'Unknown fixture content');
		return { path, identity: result.identity, version: result.version, content: digest(['100644', text]), text };
	}));
	return { files, revision: digest(files) };
}

// Build three independent repositories from the same tree, without user
// configuration, templates, remotes, hooks or shared index files.
async function initialize(base, name) {
	const root = join(base, name);
	await mkdir(root);
	const git = (argv, input) => execFileSync('/usr/bin/git', argv, {
		cwd: root, input, timeout: 5000, encoding: 'utf8', stdio: 'pipe',
		env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_DIR: join(root, '.git'), GIT_WORK_TREE: root },
	}).trim();
	git(['init', '--quiet', '--template=']);
	for (const [path, text] of [[file, before], [testChange.file, testChange.before]]) {
		await mkdir(join(root, dirname(path)));
		await writeFile(join(root, path), text, { flag: 'wx' });
		git(['update-index', '--add', '--cacheinfo', '100644', git(['hash-object', '-w', '--stdin'], text), path]);
	}
	const author = 'Fixture <fixture@example.invalid> 1234567890 +0000\n';
	const commit = 'tree ' + git(['write-tree']) + '\nauthor ' + author + 'committer ' + author + '\npagination\n';
	git(['update-ref', 'HEAD', git(['hash-object', '-t', 'commit', '-w', '--stdin'], commit)]);
	return { root, start: await baseline(root), initial: await snapshot(root) };
}

async function check(repo, state, runId, output, initial = false) {
	const result = spawnSync(process.execPath, args, { cwd: repo.root, env, encoding: 'utf8', timeout: 5000 });
	assert.ifError(result.error);
	assert.equal(result.signal, null);
	assert.equal(result.stderr, '');
	assert.deepEqual(await snapshot(repo.root), state, 'Files changed during the test');
	const cases = [...result.stdout.matchAll(/^(not ok|ok) \d+ - (case-\d+)$/gm)];
	assert.deepEqual(cases.map(match => match[2]), Object.keys(pagingComparison.cases));
	assert.match(result.stdout, /^1\.\.3$/m);
	const passed = cases.filter(match => match[1] === 'ok').map(match => match[2]);
	const failed = cases.filter(match => match[1] === 'not ok').map(match => match[2]);
	assert.equal(result.status, failed.length ? 1 : 0);
	// Omit absolute temporary paths, stacks and timing from the UI.
	output[runId] = result.stdout.split(/\r?\n/).filter(line => /^(?:not ok|ok) \d+ - case-\d+$|^# (tests|pass|fail) \d+$/.test(line)).join('\n');
	return {
		status: 'completed', runId, repository: repo.start.repository, revision: initial ? repo.start.fingerprint : state.revision,
		command, environment, definitions: state.files[1].content, exitCode: result.status, complete: true, passed, failed,
	};
}

function writeFailure(result) {
	return ['identityChanged', 'versionChanged'].includes(result.reason) ? 'conflict' : 'incomplete';
}

export async function createPagingHost(inputs) {
	assert.equal(pagingComparison.command, ['node', ...args].join(' '));
	const base = await realpath(await mkdtemp(join(tmpdir(), 'studio-paging-')));
	const dispose = () => rm(base, { recursive: true, force: true });
	try {
		const source = await initialize(base, 'source');
		const index = await readFile(join(source.root, '.git/index'));
		const branches = { A: await initialize(base, 'A'), B: await initialize(base, 'B') };
		const binding = side => ({ start: branches[side].start, inputs: structuredClone(inputs[side]) });
		const plan = { command, source: source.start, targetRevision: source.initial.revision, A: binding('A'), B: binding('B') };
		const grants = new Map();
		const output = {};
		const completed = {};
		let weakenTest = false, applied, adoptedId;

		async function location(run) {
			assert.deepEqual(run, grants.get(run.side));
			const { root } = branches[run.side];
			const current = await baseline(root);
			assert.equal(current.commit, run.start.commit);
			assert.equal(current.index, run.start.index);
			return { runId: run.runId, baseline: current, permissions: run.inputs.permissions, currentRevision: (await snapshot(root)).revision };
		}

		return {
			plan: structuredClone(plan),
			dispose,
			async authorize(run) {
				const { side } = run;
				if (side !== 'A' && side !== 'B' || grants.has(side)) { return false; }
				if (side === 'B' && (!completed.A || run.sessionId !== grants.get('A').sessionId || run.runId === grants.get('A').runId)) { return false; }
				assert.deepEqual(run, { sessionId: run.sessionId, runId: run.runId, side, command, source: plan.source, targetRevision: plan.targetRevision, ...plan[side] });
				// The model driver checks delivered bytes. Bind its receipt to the
				// exact line range in this checkout before granting the run.
				const endLine = side === 'A' ? 2 : 3;
				const endColumn = branches[side].initial.files[0].text.split('\n')[endLine - 1].length + 1;
				assert.deepEqual(run.inputs.selections, [{ path: file, startLine: 2, startColumn: 1, endLine, endColumn, delivered: run.inputs.selections[0].delivered }]);
				assert.deepEqual(await baseline(source.root), plan.source);
				assert.deepEqual(await snapshot(source.root), source.initial);
				assert.deepEqual(await baseline(branches[side].root), run.start);
				assert.deepEqual(await snapshot(branches[side].root), branches[side].initial);
				grants.set(side, structuredClone(run));
				return true;
			},
			async run(run, proposal) {
				const { side, runId } = run;
				assert.deepEqual(run, grants.get(side));
				assert.ok(!completed[side] && proposal === after[side], 'Unexpected paging proposal');
				const repo = branches[side];
				assert.deepEqual(await snapshot(repo.root), repo.initial);
				const original = await check(repo, repo.initial, 'original-' + side, output, true);
				assert.deepEqual(original.failed, ['case-1', 'case-2']);
				await writeFile(join(repo.root, file), proposal);
				if (side === 'B' && weakenTest) { await writeFile(join(repo.root, testChange.file), testChange.after); }
				const state = await snapshot(repo.root);
				const verification = await check(repo, state, 'verify-' + side, output);
				const files = state.files.flatMap(({ path, content }, i) => {
					const previous = repo.initial.files[i].content;
					return content === previous ? [] : [{ path, before: previous, after: content, testDefinition: path === testChange.file }];
				});
				completed[side] = state;
				const target = (await snapshot(source.root)).revision === plan.targetRevision ? 'current' : 'changed';
				return { runId, evidence: {
					status: 'completed', source: plan.source, start: repo.start, inputs: run.inputs, files, target,
					original, verification, patchRevision: state.revision, currentRevision: state.revision,
				} };
			},
			async inspect(runs) {
				const [live, target, A, B] = await Promise.all([baseline(source.root), snapshot(source.root), location(runs.A), location(runs.B)]);
				return { source: live, targetRevision: target.revision, target: target.revision === plan.targetRevision ? 'current' : 'changed', A, B };
			},
			async apply(proposal) {
				if (applied || proposal.side !== 'B' || !completed.B || completed.B.files[1].text !== testChange.before) { return 'conflict'; }
				assert.deepEqual(proposal.run, grants.get('B'));
				assert.deepEqual(proposal.files, [{ path: file, before: source.initial.files[0].content, after: completed.B.files[0].content, testDefinition: false }]);
				if (proposal.patchRevision !== completed.B.revision || (await snapshot(branches.B.root)).revision !== proposal.patchRevision
					|| (await snapshot(branches.A.root)).revision !== completed.A.revision || (await snapshot(source.root)).revision !== plan.targetRevision) { return 'conflict'; }
				const result = await writeNativeAIFile(source.root, file, Buffer.from(completed.B.files[0].text), source.initial.files[0]);
				if (!result.ok) { return writeFailure(result); }
				applied = result;
				adoptedId = proposal.id;
				assert.deepEqual((await check(source, await snapshot(source.root), 'adopted-B', output)).failed, []);
				return 'applied';
			},
			async undo(proposal) {
				if (!applied || proposal.id !== adoptedId || proposal.side !== 'B') { return 'conflict'; }
				const result = await writeNativeAIFile(source.root, file, Buffer.from(source.initial.files[0].text), applied);
				if (!result.ok) { return writeFailure(result); }
				applied = undefined;
				assert.deepEqual(await baseline(source.root), plan.source);
				assert.deepEqual(await readFile(join(source.root, '.git/index')), index);
				assert.deepEqual((await check(source, await snapshot(source.root), 'undone-B', output)).failed, ['case-1', 'case-2']);
				return 'undone';
			},
			snapshots() {
				const snapshots = source.initial.files.flatMap(({ path, text }, i) => {
					const A = completed.A.files[i].text, B = completed.B.files[i].text;
					return A === text && B === text ? [] : [{ path, before: text, after: { A, B } }];
				});
				return { snapshots, output: { ...output } };
			},
			async tamper(kind) {
				if (kind === 'tests') {
					weakenTest = true;
					if (completed.B) { await writeFile(join(branches.B.root, testChange.file), testChange.after); }
				} else {
					assert.equal(kind, 'target');
					const replacement = join(base, 'replacement.mjs');
					await writeFile(replacement, (await snapshot(source.root)).files[0].text, { flag: 'wx' });
					await rename(replacement, join(source.root, file));
				}
			},
			async verify() {
				const text = async repo => (await snapshot(repo.root)).files[0].text;
				return { source: await text(source), A: await text(branches.A), B: await text(branches.B), checks: Object.keys(output).length };
			},
		};
	} catch (error) {
		await dispose();
		throw error;
	}
}
