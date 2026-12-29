/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

const requiredChecks = [
	'Delivered DMG, installed app signature and Gatekeeper verified',
	'Independent packaged application startup',
	'Packaged Electron session follows system proxy',
	'Packaged model streaming and real read_file tool',
	'Friendly settings without native dropdowns',
	'Packaged model configuration view',
	'Model discovery uses application dropdown',
	'Bundled Chinese cache survives scheduled cleanup',
	'No renderer exceptions',
];

const darwinVersion = /^\d+\.\d+\.\d+$/;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);

function check(condition, field) {
	if (!condition) { throw new Error('Missing or inconsistent macOS ' + field + '.'); }
}

function sameFile(before, after) {
	return after.isFile() && before.dev === after.dev && before.ino === after.ino && before.size === after.size
		&& before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

async function inspectFile(file) {
	const canonical = await realpath(file);
	// macOS exposes the system temporary directories through /var and /tmp.
	if (canonical !== file && !(process.platform === 'darwin' && /^\/(var|tmp)\//.test(file) && canonical === '/private' + file)) {
		throw new Error('Unexpected symbolic link.');
	}
	return lstat(file, { bigint: true });
}

// Hash and decode the same bytes. Only the three small sidecars are buffered.
// Keep I/O and JSON parser diagnostics private, including paths and report text.
async function readEvidence(file, kind) {
	const binary = kind === 'DMG';
	try {
		const before = await inspectFile(file);
		check(before.isFile() && before.size > 0n && (binary || before.size <= 1024n * 1024n), kind);
		const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const hash = createHash('sha256');
		const chunks = [];
		let bytes = 0n;
		try {
			check(sameFile(before, await handle.stat({ bigint: true })), kind);
			for await (const chunk of handle.createReadStream({ autoClose: false })) {
				bytes += BigInt(chunk.length);
				check(bytes <= before.size, kind);
				hash.update(chunk);
				if (!binary) { chunks.push(chunk); }
			}
			check(bytes === before.size && sameFile(before, await handle.stat({ bigint: true })), kind);
		} finally {
			await handle.close();
		}
		const text = binary ? undefined : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
		return {
			sha256: hash.digest('hex'),
			data: binary || kind === 'checksum' ? text : JSON.parse(text),
			async recheck() {
				const after = await inspectFile(file).catch(() => undefined);
				check(after && sameFile(before, after), kind);
			},
		};
	} catch {
		throw new Error('Cannot read stable macOS ' + kind + ' evidence.');
	}
}

function verifySmoke(report, arch) {
	check(report?.success === true && !Object.hasOwn(report, 'error') && Array.isArray(report.errors) && report.errors.length === 0, 'smoke result');
	check(report.platform === 'darwin' && report.arch === arch && matches(report.osRelease, darwinVersion), 'installed host');
	const { checks, actual, requests } = report;
	check(Array.isArray(checks) && requiredChecks.every(item => checks.includes(item))
		&& checks.includes('Reasoning popover respects reduced motion') !== checks.includes('Reasoning popover and accelerated fill animation'), 'smoke checks');
	check(actual?.packaged === true && actual.actualPath === '/Applications/AI Studio.app/Contents/Resources/app', 'installed app');
	check(typeof actual.system === 'string' && actual.system && actual.active === actual.system, 'proxy check');
	check(matches(actual.nls?.languagePack?.messagesFile, /^\/.+/), 'language pack');
	check(Array.isArray(requests) && requests.length >= 2 && Number.isSafeInteger(requests[0]?.toolCount) && requests[0].toolCount > 0
		&& requests.every(request => typeof request?.model === 'string' && request.model && request.model === requests[0].model), 'tool requests');
}

/**
 * Reconcile the output of package-studio.ts with the installed-DMG run of
 * ai-package/run.mjs. Trust in the report producers and their provenance must
 * be established separately. This function performs no signing or publication.
 */
export async function verifyMacCandidate({ dmg, smoke, label, commit, version, arch, bundle }) {
	check(typeof dmg === 'string' && dmg && typeof smoke === 'string' && smoke, 'input paths');
	check(matches(label, /^\d[\w.-]*$/) && matches(commit, /^[a-f0-9]{40}$/)
		&& matches(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/) && ['arm64', 'x64'].includes(arch)
		&& matches(bundle, /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/), 'expected identity');
	const filename = 'AI-Studio-' + label + '-macOS-' + arch + '.dmg';
	check(basename(dmg) === filename, 'image name');
	const image = await readEvidence(resolve(dmg), 'DMG');
	const checksum = await readEvidence(resolve(dmg + '.sha256'), 'checksum');
	const sha256 = image.sha256;
	check(checksum.data === sha256 + '  ' + filename + '\n', 'checksum');
	const signing = await readEvidence(resolve(dmg + '.notarization.json'), 'notarization');
	const installed = await readEvidence(resolve(smoke), 'smoke');
	const { data: signed } = signing;
	const { data: tested } = installed;
	check(signed?.releaseLabel === label && matches(signed.darwinRelease, darwinVersion), 'release label or build host');
	check(signed.notarized === true && signed.status === 'Accepted' && signed.stapled === true && signed.gatekeeper === true
		&& signed.installSmoke === 'not-run' && matches(signed.submittedSHA256, /^[a-f0-9]{64}$/), 'notarization');
	const { team, submission, appCDHash, verifiedAt } = signed;
	check(matches(team, /^[A-Z0-9]{10}$/) && matches(submission, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i)
		&& matches(appCDHash, /^[a-f0-9]{40}$/i), 'signing identity');
	verifySmoke(tested, arch);
	const { launchedAt, osRelease, release } = tested;
	for (const [field, expected] of Object.entries({ filename, sha256, commit, version, arch, bundle, team, submission })) {
		check(signed[field] === expected && release?.[field] === expected, field);
	}
	check(release.cdhash === appCDHash, 'CodeDirectory hash');
	const signedAt = typeof verifiedAt === 'string' ? Date.parse(verifiedAt) : NaN;
	check(signedAt > 0 && new Date(signedAt).toISOString() === verifiedAt && Number.isSafeInteger(launchedAt)
		&& signedAt <= launchedAt && launchedAt <= Date.now(), 'event times');
	for (const evidence of [image, checksum, signing, installed]) { await evidence.recheck(); }
	return {
		filename, sha256, checksumSha256: checksum.sha256, signingSha256: signing.sha256, smokeSha256: installed.sha256,
		team, submission, appCDHash, verifiedAt, launchedAt, osRelease,
	};
}
