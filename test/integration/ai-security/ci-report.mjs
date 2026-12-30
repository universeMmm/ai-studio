/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';

const { platform, arch, env } = process;
const validId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
// Local checks can keep an earlier complete desktop run intact. CI always
// uses the paths collected by the workflow.
const series = !env.GITHUB_ACTIONS && env.AI_SECURITY_SERIES;
if (series && !validId(series)) { throw new Error('AI_SECURITY_SERIES must be a UUID'); }
const output = new URL('../../../.build/ai-security/' + (series ? 'local/' + series + '/' : ''), import.meta.url);
function localCommit() {
	const result = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
		cwd: new URL('../../../', import.meta.url), encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
	});
	const id = result.stdout?.trim();
	return result.status === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) ? id : undefined;
}
const backend = { win32: 'mxc-processcontainer', linux: 'srt-bubblewrap', darwin: 'srt-seatbelt' }[platform];
const prerequisites = { win32: ['bundledMxc', 'processContainer'], linux: ['bwrap', 'socat', 'display'], darwin: ['seatbelt'] }[platform];
const host = {
	platform, arch, backend, system: os.version(), release: os.release(), node: process.version,
	wsl: platform === 'linux' && /microsoft/i.test(os.release()), commit: env.GITHUB_SHA ?? localCommit(),
	runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
};

export function newReport() {
	return { ...host, evidenceId: randomUUID(), generatedAt: new Date().toISOString(), checks: {}, pass: false };
}

export async function saveReport(name, report) {
	await mkdir(output, { recursive: true });
	const json = JSON.stringify(report, null, 2);
	await writeFile(new URL(name, output), json + '\n');
	console.log(json);
}

async function loadReport(name) {
	try { return JSON.parse(await readFile(new URL(name, output), 'utf8')); }
	catch { return undefined; }
}

function evidenceId(report) {
	return validId(report?.evidenceId) ? report.evidenceId : undefined;
}

// Pin parents when a suite starts. A second native run in the same job or
// checkout must invalidate the earlier desktop evidence even in the same ms.
export async function beginSuite(suite, read = loadReport) {
	const capabilityId = evidenceId(await read('capabilities.json'));
	if (suite === 'native') { return { ...newReport(), capabilityId }; }
	if (suite !== 'desktop') { throw new Error('Unknown sandbox suite'); }
	const nativeId = evidenceId(await read('report.json'));
	return { ...newReport(), capabilityId, nativeId };
}

async function probe() {
	const report = newReport();
	const missing = [];
	if (platform === 'win32') {
		const sdk = new URL('../../../node_modules/@microsoft/mxc-sdk/', import.meta.url);
		try {
			await access(new URL(`bin/${arch}/wxc-exec.exe`, sdk));
			report.checks.bundledMxc = true;
		} catch { missing.push(`Bundled wxc-exec.exe missing for ${arch}`); }
		try {
			report.sdkVersion = JSON.parse(await readFile(new URL('package.json', sdk), 'utf8')).version;
			const { getPlatformSupport } = await import('@microsoft/mxc-sdk');
			const support = getPlatformSupport();
			report.checks.processContainer = support.isSupported && support.availableMethods.includes('processcontainer');
			if (!report.checks.processContainer) { missing.push(support.reason || 'MXC process containers unavailable'); }
		} catch { missing.push('Unable to load or query the bundled MXC SDK'); }
	} else if (platform === 'linux') {
		for (const [key, command, ...args] of [
			['bwrap', 'bwrap', '--version'], ['socat', 'socat', '-V'],
			['display', 'xvfb-run', '-a', '-s', '-screen 0 1280x960x24', '/bin/true'],
		]) {
			const result = spawnSync(command, args, { timeout: 10000 });
			report.checks[key] = result.status === 0;
			if (!report.checks[key]) { missing.push(`${command} unavailable (${result.error?.code ?? result.status})`); }
		}
	} else if (platform === 'darwin') {
		try { await access('/usr/bin/sandbox-exec'); report.checks.seatbelt = true; }
		catch { missing.push('Seatbelt unavailable'); }
	} else { missing.push('Unsupported host'); }
	report.missing = missing;
	report.ready = missing.length === 0;
	// A capability probe alone never supplies acceptance evidence.
	await saveReport('capabilities.json', report);
	if (env.GITHUB_OUTPUT) { await appendFile(env.GITHUB_OUTPUT, `ready=${report.ready}\n`); }
}

export const nativeChecks = [
	'workspaceWrite', 'automaticCommandsReadOnly', 'outsideWriteDenied', 'privateHomeReadDenied',
	'environmentCredentialsRemoved', 'networkDenied', 'processFailure', 'cancellation', 'childStopped', 'temporaryDirectoriesRemoved',
];
export const desktopChecks = [
	'hiddenLegacySetting', 'ephemeralMigrationPreservesRecovery', 'sandboxViaDesktopIpc', 'externalCommandApproval',
	'perCommandApproval', 'unsandboxedApproval', 'legacyModelKeyNotPrefilled', 'failedCredentialSavePreservesModel',
	'newCredentialAbsentFromSettings',
];

export function evaluateReports(capabilities, native, desktop) {
	const report = newReport();
	// Rechecking a saved set of local reports must not redate the tests.
	const verifiedAt = Date.parse(report.generatedAt);
	const timestamp = value => {
		const date = value?.generatedAt;
		const time = typeof date === 'string' ? Date.parse(date) : NaN;
		// All three producers use newReport(). Date.parse alone rolls dates
		// such as 31 February into the following month.
		return Number.isFinite(time) && new Date(time).toISOString() === date ? time : NaN;
	};
	const times = { capabilities: timestamp(capabilities), native: timestamp(native), desktop: timestamp(desktop) };
	report.evidenceGeneratedAt = Object.fromEntries(Object.entries(times).map(([key, time]) =>
		[key, Number.isFinite(time) ? new Date(time).toISOString() : null]));
	report.evidenceIds = { capabilities: evidenceId(capabilities), native: evidenceId(native), desktop: evidenceId(desktop) };
	const current = value => !!evidenceId(value) && Object.entries(host).every(([key, expected]) => value[key] === expected);
	if (!current(capabilities) || capabilities.ready !== true || !prerequisites?.every(key => capabilities.checks?.[key] === true)
		|| !Array.isArray(capabilities.missing) || capabilities.missing.length !== 0
		|| !Number.isFinite(times.capabilities) || times.capabilities > verifiedAt) {
		report.status = 'blocked';
		const reason = times.capabilities > verifiedAt ? 'Capability report dated after verification' : 'Missing, incomplete or mismatched capability report';
		report.reasons = current(capabilities) && Array.isArray(capabilities.missing) && capabilities.missing.length
			? capabilities.missing : [reason];
		return report;
	}
	report.reasons = [];
	for (const [key, value, checks] of [['native', native, nativeChecks], ['desktop', desktop, desktopChecks]]) {
		report.checks[key] = false;
		if (!current(value) || !(times[key] >= times.capabilities && times[key] <= verifiedAt)) {
			report.reasons.push(times[key] > verifiedAt ? `${key} evidence dated after verification` : `${key} evidence missing, stale or mismatched`);
			continue;
		}
		if (value.capabilityId !== capabilities.evidenceId || value.evidenceId === capabilities.evidenceId) {
			report.reasons.push(`${key} evidence is not linked to this capability probe`);
			continue;
		}
		if (key === 'desktop' && report.checks.native && (value.nativeId !== native.evidenceId
			|| value.evidenceId === native.evidenceId || times.desktop < times.native)) {
			report.reasons.push('desktop evidence is not linked to the current native checks');
			continue;
		}
		// Only include known labels in the job summary. An unconfirmed check
		// may not have run yet, and the raw error may contain a local path.
		const unconfirmed = checks.filter(name => value.checks?.[name] !== true);
		if (key === 'native') {
			if (!Number.isFinite(value.cancellationMs) || value.cancellationMs < 0 || value.cancellationMs >= 3000) { unconfirmed.push('cancellationMs'); }
		} else if (typeof value.electron !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value.electron)) {
			unconfirmed.push('electron');
		}
		if (unconfirmed.length) { report.reasons.push(`${key} checks unconfirmed · ${unconfirmed.join(', ')}`); }
		else if (value.pass !== true) { report.reasons.push(`${key} suite did not finish successfully`); }
		else { report.checks[key] = true; }
	}
	if (report.checks.native) { report.cancellationMs = native.cancellationMs; }
	report.pass = report.checks.native && report.checks.desktop;
	report.status = report.pass ? 'passed' : 'failed';
	return report;
}

async function verify() {
	const results = await Promise.all(['capabilities.json', 'report.json', 'desktop-report.json'].map(loadReport));
	const report = evaluateReports(...results);
	await saveReport('acceptance.json', report);
	const summary = [
		`### Sandbox ${report.status} · ${platform} ${arch} · ${backend}`,
		`${host.system} ${host.release}${host.wsl ? ' (WSL, Linux only)' : ''}`,
		`- Verification · ${report.generatedAt}`,
		...Object.entries(report.evidenceGeneratedAt).map(([key, date]) => `- ${key} report · ${date ?? 'timestamp unavailable'}`),
		...report.reasons.map(reason => `- ${reason}`),
		report.pass ? `Native isolation and Electron IPC passed. Cancellation took ${report.cancellationMs.toFixed(1)} ms.` : '',
		'',
	].join('\n');
	if (env.GITHUB_STEP_SUMMARY) { await appendFile(env.GITHUB_STEP_SUMMARY, summary); }
	if (!report.pass) { process.exitCode = 1; }
}

if (import.meta.main) {
	if (process.argv[2] === 'probe') { await probe(); }
	else if (process.argv[2] === 'verify') { await verify(); }
	else { throw new Error('Expected probe or verify'); }
}
