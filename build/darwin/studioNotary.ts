/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

type NotaryOptions = { identity: string; profile: string };
type Runner = (command: string, args: string[]) => Promise<string>;
const run: Runner = async (command, args) => {
	try {
		const { stdout, stderr } = await promisify(execFile)(command, args, { encoding: 'utf8', timeout: 35 * 60 * 1000 });
		return command === '/usr/bin/codesign' ? stderr + stdout : stdout;
	} catch {
		// Neither the keychain profile nor provider output belongs in the build log.
		const operation = args.slice(0, command === '/usr/bin/xcrun' ? 2 : 1).join(' ');
		throw new Error('Distribution verification failed at ' + basename(command) + ' ' + operation);
	}
};

export function notaryOptions(enabled: boolean, env: NodeJS.ProcessEnv): NotaryOptions | undefined {
	if (!enabled) { return undefined; }
	const identity = env['CODESIGN_IDENTITY']?.trim();
	const profile = env['AI_STUDIO_NOTARY_PROFILE']?.trim();
	if (!identity || identity.startsWith('-') || !profile || profile.startsWith('-') || /[\r\n\0]/.test(identity + profile)) {
		throw new Error('Notarization requires CODESIGN_IDENTITY and an AI_STUDIO_NOTARY_PROFILE keychain reference.');
	}
	return { identity, profile };
}

export async function fileDigest(file: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) { hash.update(chunk); }
	return hash.digest('hex');
}

type ReleaseIdentity = {
	nameLong: string;
	version: string;
	arch: string;
	bundle: string;
	commit: string | undefined;
};

/** A release label can differ from the package version, but never substitute
 * for the actual app identity. Check both before signing and after copying. */
export async function verifyStudioBuild(app: string, expected: ReleaseIdentity, execute = run,
	read = async (file: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(file, 'utf8'))) {
	const base = join(app, 'Contents');
	const manifest = await read(join(base, 'Resources/app/package.json'));
	const product = await read(join(base, 'Resources/app/product.json'));
	const { commit, version, arch, nameLong, bundle } = expected;
	if (!commit || !/^[\da-f]{40}$/i.test(commit) || product.commit !== commit || !version || version !== manifest.version
		|| product.version !== version || !bundle || product.darwinBundleIdentifier !== bundle || product.nameLong !== nameLong) {
		throw new Error('The packaged application does not match the expected version, commit or product.');
	}
	const cpu = (await execute('/usr/bin/lipo', ['-archs', join(base, 'MacOS', nameLong)])).trim();
	if (!['arm64', 'x64'].includes(arch) || cpu !== (arch === 'x64' ? 'x86_64' : 'arm64')) {
		throw new Error('Unexpected application architecture.');
	}
	return { commit, version };
}

export async function verifyStudioSignature(file: string, bundle?: string, execute = run) {
	await execute('/usr/bin/codesign', ['--verify', '--strict', ...(bundle ? ['--deep'] : []), file]);
	const info = await execute('/usr/bin/codesign', ['--display', '--verbose=4', file]);
	const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(info)?.[1];
	const signer = /^Authority=Developer ID Application: .+ \(([A-Z0-9]{10})\)$/m.exec(info)?.[1];
	if (!team || signer !== team || !/^Timestamp=.+$/m.test(info)) { throw new Error('Missing timestamped Developer ID Application signature.'); }
	if (bundle && (/^Identifier=(.+)$/m.exec(info)?.[1] !== bundle || !/^CodeDirectory .*\bruntime\b/m.test(info))) {
		throw new Error('Unexpected application bundle or missing hardened runtime.');
	}
	const cdhash = /^CDHash=([a-f0-9]{40})$/mi.exec(info)?.[1];
	if (!cdhash) { throw new Error('Missing CodeDirectory hash.'); }
	return { team, cdhash };
}

function isSubmissionId(value: unknown): value is string {
	return typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
}

function response(output: string): { id: string; status?: unknown; name?: unknown } {
	try {
		const result = JSON.parse(output);
		if (isSubmissionId(result?.id)) {
			return { id: result.id, status: result.status, name: result.name };
		}
	} catch { /* Unexpected output cannot serve as acceptance evidence. */ }
	throw new Error('Missing notarization submission identifier.');
}

/** This path is called only when the release operator explicitly selects --notarize. */
export async function notarizeStudioImage(dmg: string, team: string, options: NotaryOptions,
	execute = run, digest = fileDigest, submitted: (id: string) => void = () => {}) {
	const verify = async () => {
		if (team !== (await verifyStudioSignature(dmg, undefined, execute)).team) { throw new Error('The app and disk image have different signing teams.'); }
	};
	await execute('/usr/bin/codesign', ['--force', '--timestamp', '--sign', options.identity, dmg]);
	await verify();
	const original = await digest(dmg);
	const args = ['--keychain-profile', options.profile, '--output-format', 'json'];
	const { id } = response(await execute('/usr/bin/xcrun', ['notarytool', 'submit', dmg, '--no-wait', ...args]));
	submitted(id);
	const wait = response(await execute('/usr/bin/xcrun', ['notarytool', 'wait', id, '--timeout', '30m', ...args]));
	const info = response(await execute('/usr/bin/xcrun', ['notarytool', 'info', id, ...args]));
	if (wait.id !== id || info.id !== id || wait.status !== 'Accepted' || info.status !== 'Accepted' || info.name !== basename(dmg)) {
		throw new Error('Notarization was not confirmed for this disk image.');
	}
	if (original !== await digest(dmg)) { throw new Error('Disk image changed during notarization.'); }
	await execute('/usr/bin/xcrun', ['stapler', 'staple', dmg]);
	await execute('/usr/bin/xcrun', ['stapler', 'validate', dmg]);
	await execute('/usr/bin/hdiutil', ['verify', dmg]);
	await verify();
	await execute('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=4', dmg]);
	return { submission: id, status: 'Accepted', submittedSHA256: original, team, stapled: true, gatekeeper: true };
}

/** Recheck the delivered image and installed application before launching Electron. */
export async function verifyInstalledStudio(dmg: string, app: string, bundle: string, arch: string,
	report: Record<string, unknown>, execute = run, digest = fileDigest) {
	if (!bundle || !['arm64', 'x64'].includes(arch) || report.arch !== arch || report.filename !== basename(dmg)
		|| report.bundle !== bundle || report.notarized !== true || report.status !== 'Accepted'
		|| report.gatekeeper !== true || report.stapled !== true || !isSubmissionId(report.submission)
		|| typeof report.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(report.sha256) || report.sha256 !== await digest(dmg)) {
		throw new Error('The release record does not match the delivered disk image.');
	}
	const image = await verifyStudioSignature(dmg, undefined, execute);
	const installed = await verifyStudioSignature(app, bundle, execute);
	if (image.team !== installed.team || installed.team !== report.team || installed.cdhash !== report.appCDHash) {
		throw new Error('The installed application does not match the signed release.');
	}
	await execute('/usr/bin/xcrun', ['stapler', 'validate', dmg]);
	await execute('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=4', dmg]);
	await execute('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=4', app]);
	return { filename: report.filename, sha256: report.sha256, submission: report.submission, ...installed, bundle, arch };
}
