/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { lstat, mkdir, readdir, realpath } from 'fs/promises';
import { isDeepStrictEqual } from 'util';
import { join } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { sameSnapshot, type AttemptSide } from '../common/attemptComparison.js';
import type { GitInputQuery } from '../common/gitInput.js';
import type { TurnBaseline } from '../common/turnBaseline.js';
import { isVerifiableStart, type VerifiedStart } from '../common/turnContents.js';
import { captureGitBaseline, GitBaselineUnavailable, runCheckoutGit } from './gitBaseline.js';
import { createCheckoutFile, probeNativeAIFileParent } from './nativeFile.js';
import { withVerifiedTurnInputs } from './turnSnapshot.js';

type Scope = Parameters<typeof withVerifiedTurnInputs>[0];
interface CheckoutOptions {
	readonly directory: string;
	readonly helper?: string;
	readonly inputs: readonly { query: GitInputQuery; version: string; binding: string }[];
	/** Trusted fixture code supplies known objects, never the source .git directory. */
	readonly seedObjects: (root: string, signal: AbortSignal) => Promise<void>;
}

function ensure(valid: unknown): asserts valid {
	if (!valid) { throw new GitBaselineUnavailable('unsafe'); }
}

async function privateDirectory(path: string): Promise<string> {
	const info = await lstat(path, { bigint: true });
	ensure(info.isDirectory() && info.ino && process.getuid && info.uid === BigInt(process.getuid())
		&& !(info.mode & 0o077n) && await realpath(path) === path);
	return [info.dev, info.ino, info.birthtimeNs].join('/');
}

/**
 * Materialize two independent checkouts in a new, host-owned fixture.
 * No user path, command, Git history or object store is accepted over IPC.
 * A partial or unrecognized directory is never reused or recursively removed.
 */
export async function createTurnCheckouts(scope: Scope, signal: AbortSignal, expected: TurnBaseline,
	options: CheckoutOptions): Promise<Record<AttemptSide, VerifiedStart>> {
	const { directory, helper, seedObjects } = options;
	const inputs = structuredClone(options.inputs);
	const source = join(directory, 'source');
	const expectedModes = new Map<string, number>();
	const authorize = () => {
		if (signal.aborted) { throw new GitBaselineUnavailable('cancelled'); }
		if (!scope.isCurrent() || scope.roots.length !== 1 || scope.roots[0].fsPath !== source) { throw new GitBaselineUnavailable('scope'); }
	};
	const observe = async (root: string, original: VerifiedStart) => {
		authorize();
		const actual = await captureGitBaseline({ roots: [URI.file(root)], isCurrent: () => scope.isCurrent(), expectedModes }, signal);
		authorize();
		if (!isVerifiableStart(actual) || !sameSnapshot(actual, original)) { throw new GitBaselineUnavailable('changed'); }
		return actual;
	};
	const roots = new Map<string, string>();
	const verifyRoots = async () => {
		authorize();
		for (const [path, id] of roots) { ensure(await privateDirectory(path) === id); }
		authorize();
	};
	authorize();
	const { value } = await withVerifiedTurnInputs(scope, signal, expected, inputs.map(input => input.query), async (start, snapshot, check, matches) => {
		for (const [path, file] of snapshot.files) { expectedModes.set(path, file.mode); }
		for (const [i, { query, version, binding }] of inputs.entries()) {
			ensure(query.prefixBytes === undefined);
			const match = matches[i];
			if (!match || match.file !== query.file || match.version !== version || match.binding !== binding || match.prefix) {
				throw new GitBaselineUnavailable('changed');
			}
		}
		roots.set(directory, await privateDirectory(directory));
		ensure(isDeepStrictEqual(await readdir(directory), ['source']) && await realpath(source) === source);
		const create = async (side: AttemptSide) => {
			check();
			await verifyRoots();
			const root = join(directory, side);
			const admin = join(root, '.git');
			await mkdir(root, { mode: 0o700 });
			roots.set(root, await privateDirectory(root));
			authorize();
			await mkdir(admin, { mode: 0o700 });
			roots.set(admin, await privateDirectory(admin));
			const git = async (args: string[], input?: string) => {
				await verifyRoots();
				return runCheckoutGit(root, signal, args, input);
			};
			await git(['init', '--quiet', '--template=', ...(start.commit.length === 64 ? ['--object-format=sha256'] : [])]);
			await verifyRoots();
			await seedObjects(root, signal);
			await verifyRoots();
			ensure(isDeepStrictEqual(await readdir(root), ['.git']));
			await git(['update-ref', '--no-deref', 'HEAD', start.commit]);
			// Do not check out HEAD. A file may have been deleted from disk
			// while the index still contains its previous contents.
			await git(['read-tree', '--empty']);
			if (snapshot.index) { await git(['update-index', '-z', '--index-info'], snapshot.index.replace(/(^|\0)H /g, '$1')); }
			ensure(await git(['ls-files', '--stage', '-v', '-z']) === snapshot.index);
			for (const [path, { mode, bytes }] of snapshot.files) {
				await verifyRoots();
				const parent = await probeNativeAIFileParent(root, path, signal, helper);
				authorize();
				ensure(parent.ok);
				const created = await createCheckoutFile(root, path, bytes, mode, parent.parentIdentity, signal, helper);
				if (created.ok) { created.bytes.fill(0); }
				authorize();
				ensure(created.ok);
			}
			return observe(root, start);
		};
		const A = await create('A');
		const B = await create('B');
		ensure(new Set([start.repository, A.repository, B.repository]).size === 3);
		ensure(!snapshot.files.size || new Set([start.sourceIdentity, A.sourceIdentity, B.sourceIdentity]).size === 3);
		return { A, B };
	});
	// Recheck both after the original was re-read and its borrowed bytes
	// released. A may have drifted while B was being prepared.
	await verifyRoots();
	for (const side of ['A', 'B'] as const) {
		const current = await observe(join(directory, side), value[side]);
		if (!isDeepStrictEqual(current, value[side])) { throw new GitBaselineUnavailable('changed'); }
	}
	ensure(isDeepStrictEqual((await readdir(directory)).sort(), ['A', 'B', 'source']));
	await verifyRoots();
	return value;
}
