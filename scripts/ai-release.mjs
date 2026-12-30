/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyMacCandidate } from './ai-release-macos.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const policy = { schema: 1, channel: 'private-rehearsal', releaseEligible: false };
const tagPattern = /^v\d+\.\d+\.\d+(?:-[0-9a-z]+(?:[.-][0-9a-z]+)*)?$/;

function requireValue(value, reason) {
	if (!value) { throw new Error(reason); }
}

function checkout(tag) {
	const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	const commit = git('rev-parse', '--verify', 'HEAD');
	// A proposed tag need not exist yet. If already present, it must
	// resolve to this very commit, including in the annotated-tag case.
	const ref = 'refs/tags/' + tag;
	if (git('for-each-ref', '--format=%(refname)', ref).split('\n').includes(ref)) {
		requireValue(git('rev-parse', '--verify', ref + '^{commit}') === commit, 'Local tag points to another commit.');
	}
	const pkg = JSON.parse(git('show', commit + ':package.json'));
	const product = JSON.parse(git('show', commit + ':product.json'));
	const version = pkg.version + (product.quality && product.quality !== 'stable' ? '-' + product.quality : '');
	return { commit, version, bundle: product.darwinBundleIdentifier };
}

async function fileState(file) {
	try { return await lstat(file); }
	catch (error) {
		if (error.code !== 'ENOENT') { throw error; }
		return undefined;
	}
}

// Use a complete, immutable file per decision. Concurrent invocations can
// only reuse the same bytes. No edit, partial write or last-writer-wins.
async function record(file, value) {
	const contents = JSON.stringify(value, null, 2) + '\n';
	const temporary = file + '.' + randomUUID();
	await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
	try {
		await link(temporary, file);
		return 'recorded';
	} catch (error) {
		if (error.code !== 'EEXIST') { throw error; }
		const existing = await fileState(file);
		requireValue(existing?.isFile() && existing.size === Buffer.byteLength(contents)
			&& await readFile(file, 'utf8') === contents, 'Conflicting tag, revision or evidence. Use a new tag.');
		return 'reused';
	} finally { await unlink(temporary); }
}

/** Local, private consistency check only. A saved receipt is historical
 * evidence, never a release permit. Even a retry must supply all files. */
export async function rehearse({ command, ledger, tag, target, dmg, smoke }, source) {
	requireValue(typeof tag === 'string' && tag.length <= 100 && tagPattern.test(tag), 'Expected vX.Y.Z or vX.Y.Z-preview.N.');
	const dir = join(ledger, tag);
	const identity = join(dir, 'candidate.json');
	const withdrawal = join(dir, 'withdrawn.json');
	const state = await fileState(dir);
	requireValue(!state || state.isDirectory(), 'Invalid candidate directory.');
	if (command === 'withdraw') {
		requireValue(!target && !dmg && !smoke && (await fileState(identity))?.isFile(), 'Specify only an existing candidate tag for withdrawal.');
		const result = { ...policy, tag, status: 'withdrawn' };
		await record(withdrawal, result);
		return result;
	}
	requireValue(command === 'verify', 'Expected verify or withdraw.');
	const active = async () => requireValue(!await fileState(withdrawal), 'Tag withdrawn. Use a new tag.');
	await active();
	requireValue(target !== 'win32-x64', 'Windows internal unsigned builds have no signed installation evidence.');
	requireValue(target !== 'linux-x64', 'Linux archive inspection has no channel or installation evidence.');
	requireValue(target === 'darwin-arm64' || target === 'darwin-x64', 'Unsupported target.');
	const { commit, version, bundle } = source ?? checkout(tag);
	const label = tag.slice(1);
	const arch = target.slice('darwin-'.length);
	const evidence = await verifyMacCandidate({ dmg, smoke, label, arch, commit, version, bundle });
	const candidate = { ...policy, tag, commit, version };
	const receipt = { ...candidate, target, bundle, evidence };
	await mkdir(dir, { recursive: true, mode: 0o700 });
	requireValue((await fileState(dir))?.isDirectory(), 'Invalid candidate directory.');
	await record(identity, candidate);
	await active();
	const status = await record(join(dir, target + '.json'), receipt);
	await active();
	return { ...receipt, status };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const { values, positionals } = parseArgs({
			allowPositionals: true, options: {
				tag: { type: 'string' }, target: { type: 'string' }, dmg: { type: 'string' }, smoke: { type: 'string' },
				ledger: { type: 'string', default: join(root, '.build/ai-release') },
			},
		});
		requireValue(positionals.length === 1, 'Expected verify or withdraw.');
		console.log(JSON.stringify(await rehearse({ command: positionals[0], ...values }), null, 2));
	} catch (error) {
		// Never echo command arguments, paths, report fragments or git output.
		const reason = !error.code && !(error instanceof SyntaxError) ? error.message : 'Check arguments, local checkout and evidence directory.';
		console.error(JSON.stringify({ ...policy, status: 'blocked', reason }));
		process.exitCode = 1;
	}
}
