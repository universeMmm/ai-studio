/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import { constants } from 'fs';
import { access, lstat } from 'fs/promises';
import { isAbsolute, resolve } from '../../../base/common/path.js';
import { hasKey } from '../../../base/common/types.js';
import { nativeFileLimit, nativeFilePlatform } from '../common/nativeFileRequest.js';
import type { NativeFileExpected, NativeFileParentResult, NativeFileProbeResult, NativeFileResult, NativeFileRevision } from '../common/nativeFileTypes.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { isWindowsFileRelative, isWindowsFileRoot } from '../common/windowsFilePath.js';

export type { NativeFileExpected, NativeFileParentResult, NativeFileProbeResult, NativeFileResult, NativeFileRevision } from '../common/nativeFileTypes.js';

type FailureReason = Extract<NativeFileResult, { ok: false }>['reason'];
const reasons: readonly FailureReason[] = ['invalidTarget', 'unsupported', 'notFound', 'alreadyExists', 'identityChanged', 'versionChanged', 'tooLarge', 'io', 'incomplete'];
const token = /^[0-9a-f]{64}$/;

const windows = process.platform === 'win32';
export const nativeFileHelperName = 'ai-file-' + process.platform + '-' + process.arch + (windows ? '.exe' : '');

// The production IPC handler supplies the application's own absolute path.
// The default is for standalone tests launched at the project root only.
function developmentHelper(): string {
	return resolve('.build', 'ai-file', nativeFileHelperName);
}

export async function isNativeAIFileAvailable(executablePath = developmentHelper()): Promise<boolean> {
	if (!nativeFilePlatform || !isAbsolute(executablePath) || windows && (!isWindowsFileRoot(executablePath) || !/\.exe$/i.test(executablePath))) { return false; }
	try {
		const stat = await lstat(executablePath);
		// Windows reports synthesized POSIX permission bits for ordinary files.
		if (!stat.isFile() || !windows && (stat.mode & 0o022) !== 0) { return false; }
		await access(executablePath, constants.X_OK);
		return true;
	} catch { return false; }
}

type OperationResult = NativeFileResult | NativeFileParentResult | NativeFileProbeResult;

function decode(output: Buffer, path: string, budget: number, operation: NativeRequest['operation'], written?: Buffer, expected?: NativeFileRevision): OperationResult {
	const invalid: NativeFileResult = { ok: false, reason: operation === 'write' || operation === 'remove' ? 'incomplete' : 'io' };
	const end = output.indexOf(10);
	if (end < 0 || end > 256) { return invalid; }
	const header = output.toString('utf8', 0, end);
	const [status, a, b, extra] = header.split(' ');
	if (extra !== undefined) { return invalid; }
	if (status === 'err') {
		const reason = reasons.find(value => value === a);
		if (!reason || output.length !== end + 1) { return invalid; }
		if (reason === 'incomplete' && /^\.ai-studio-rollback-[a-f0-9]{32}(?:\/original)?$/.test(b)) {
			return { ok: false, reason, recovery: path.slice(0, path.lastIndexOf('/') + 1) + b };
		}
		return b ? invalid : { ok: false, reason };
	}
	if (operation === 'probeParent') {
		return /^parent [a-f0-9]{64}$/.test(header) && output.length === end + 1 ? { ok: true, parentIdentity: a } : invalid;
	}
	if (operation === 'probeFile') {
		return /^binding [a-f0-9]{64}$/.test(header) && output.length === end + 1 ? { ok: true, binding: a } : invalid;
	}
	const bytes = output.subarray(end + 1);
	const expectedStatus = operation === 'readBound' ? 'bound' : 'ok';
	if (status !== expectedStatus || !token.test(a) || !token.test(b) || bytes.length > budget || written && !written.equals(bytes)) { return invalid; }
	// Updates use the held descriptor, so only the version may change.
	// Removal returns the exact preimage, including its original version.
	if (expected && (expected.identity !== a || operation === 'remove' && expected.version !== b)) { return invalid; }
	return { ok: true, identity: a, version: b, bytes: new Uint8Array(bytes) };
}

type Invocation = { root: string; path: string; maxBytes: number; signal: AbortSignal | undefined; executable: string };
type ContentRequest = Invocation & ({ operation: 'read' }
	| { operation: 'readBound'; binding: string }
	| { operation: 'write'; bytes: Uint8Array; expected: NativeFileExpected; checkoutMode?: number }
	| { operation: 'remove'; expected: NativeFileRevision });
type ParentRequest = Invocation & { operation: 'probeParent' };
type ProbeRequest = Invocation & { operation: 'probeFile' };
type NativeRequest = ContentRequest | ParentRequest | ProbeRequest;

function operate(request: ParentRequest): Promise<NativeFileParentResult>;
function operate(request: ProbeRequest): Promise<NativeFileProbeResult>;
function operate(request: ContentRequest): Promise<NativeFileResult>;
async function operate(request: NativeRequest): Promise<OperationResult> {
	const { root, path, maxBytes, signal, executable } = request;
	const invalid = { ok: false, reason: 'invalidTarget' } as const;
	if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
	if (typeof root !== 'string' || typeof path !== 'string' || !isAbsolute(root) || root.includes('\0') ||
		!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
		path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part) || /^\.ai-studio-rollback-/i.test(part))) {
		return invalid;
	}
	if (windows && (!isWindowsFileRoot(root) || !isWindowsFileRelative(path))) { return invalid; }
	if (isSensitiveFile(root) || isSensitiveFile(path)) { return { ok: false, reason: 'sensitive' }; }
	const rootBytes = Buffer.from(root), pathBytes = Buffer.from(path);
	if (rootBytes.length > 4096 || pathBytes.length > 4096 || rootBytes.toString() !== root || pathBytes.toString() !== path) { return invalid; }
	const budget = Math.min(nativeFileLimit, maxBytes);
	let operation: string = request.operation, identity = '-', version = '-';
	if (request.operation === 'readBound') {
		if (typeof request.binding !== 'string' || !token.test(request.binding)) { return invalid; }
		identity = request.binding;
	}
	let written: Buffer | undefined;
	let revision: NativeFileRevision | undefined;
	const mutating = request.operation === 'write' || request.operation === 'remove';
	if (mutating) {
		const { expected } = request;
		if (!expected || typeof expected !== 'object') { return invalid; }
		if (hasKey(expected, { create: true })) {
			if (request.operation !== 'write' || expected.create !== true || !Object.hasOwn(expected, 'create') ||
				Object.keys(expected).some(key => key !== 'create' && key !== 'parentIdentity')) { return invalid; }
			if (Object.hasOwn(expected, 'parentIdentity')) {
				if (typeof expected.parentIdentity !== 'string' || !token.test(expected.parentIdentity)) { return invalid; }
				// Older helpers must reject this operation instead of ignoring its binding.
				operation = 'createBound';
				identity = expected.parentIdentity;
			} else {
				operation = 'create';
			}
		} else {
			if (!Object.hasOwn(expected, 'identity') || !Object.hasOwn(expected, 'version') || typeof expected.identity !== 'string' ||
				typeof expected.version !== 'string' || !token.test(expected.identity) || !token.test(expected.version)) { return invalid; }
			operation = request.operation === 'remove' ? 'remove' : 'update';
			identity = expected.identity;
			version = expected.version;
			revision = { identity, version };
		}
		if (request.operation === 'write') {
			if (request.checkoutMode !== undefined) {
				if (windows) { return { ok: false, reason: 'unsupported' }; }
				const mode = request.checkoutMode;
				if (operation !== 'createBound' || !Number.isInteger(mode) || mode < 0 || mode > 0o777) { return invalid; }
				operation = 'createCheckout';
				version = mode.toString(8).padStart(3, '0');
			}
			if (!(request.bytes instanceof Uint8Array)) { return invalid; }
			if (request.bytes.byteLength > budget) { return { ok: false, reason: 'tooLarge' }; }
			written = Buffer.from(request.bytes);
		}
	}
	if (!await isNativeAIFileAvailable(executable)) { return { ok: false, reason: 'unsupported' }; }
	if (signal?.aborted) { return { ok: false, reason: 'cancelled' }; }
	const args = [operation, String(rootBytes.length), String(pathBytes.length), String(budget), String(written?.length ?? 0), identity, version, 'v1'];
	return new Promise<OperationResult>(resolveResult => {
		const child = spawn(executable, args, { shell: false, windowsHide: true, env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
		const chunks: Buffer[] = [];
		let total = 0;
		let failed = false;
		// Mutations have a point of no return. Let an in-flight helper finish or
		// recover and report its actual result, even if the caller later cancels.
		const cancel = () => { child.kill(); };
		if (!mutating) { signal?.addEventListener('abort', cancel, { once: true }); }
		child.stdout.on('data', (chunk: Buffer) => {
			total += chunk.length;
			if (total <= budget + 256) { chunks.push(chunk); }
			else { failed = true; }
		});
		child.on('error', () => { failed = true; });
		child.stdin.on('error', () => { failed = true; });
		child.stdout.on('error', () => { failed = true; });
		child.once('close', code => {
			signal?.removeEventListener('abort', cancel);
			if (!mutating && signal?.aborted) { resolveResult({ ok: false, reason: 'cancelled' }); }
			else if (failed || code !== 0) { resolveResult({ ok: false, reason: mutating ? 'incomplete' : 'io' }); }
			else { resolveResult(decode(Buffer.concat(chunks), path, budget, request.operation, written, revision)); }
		});
		child.stdin.write(rootBytes);
		child.stdin.write(pathBytes);
		child.stdin.end(written);
	});
}

export function readNativeAIFile(root: string, relativePath: string, maxBytes: number, signal?: AbortSignal, executablePath = developmentHelper()): Promise<NativeFileResult> {
	return operate({ operation: 'read', root, path: relativePath, maxBytes, signal, executable: executablePath });
}

/** Metadata only. The caller must separately authorize one use of the binding. */
export function probeNativeAIFile(root: string, relativePath: string, signal?: AbortSignal, executablePath = developmentHelper()): Promise<NativeFileProbeResult> {
	return operate({ operation: 'probeFile', root, path: relativePath, maxBytes: 0, signal, executable: executablePath });
}

export function readBoundNativeAIFile(root: string, relativePath: string, binding: string, maxBytes: number, signal?: AbortSignal, executablePath = developmentHelper()): Promise<NativeFileResult> {
	return operate({ operation: 'readBound', root, path: relativePath, binding, maxBytes, signal, executable: executablePath });
}

export function probeNativeAIFileParent(root: string, relativePath: string, signal?: AbortSignal, executablePath = developmentHelper()): Promise<NativeFileParentResult> {
	return operate({ operation: 'probeParent', root, path: relativePath, maxBytes: 0, signal, executable: executablePath });
}

export function writeNativeAIFile(root: string, relativePath: string, bytes: Uint8Array, expected: NativeFileExpected, signal?: AbortSignal, executablePath = developmentHelper()): Promise<NativeFileResult> {
	return operate({ operation: 'write', root, path: relativePath, maxBytes: nativeFileLimit, signal, executable: executablePath, bytes, expected });
}

/** Only for materializing a fresh checkout in a private host-owned directory. */
export function createCheckoutFile(root: string, relativePath: string, bytes: Uint8Array, mode: number, parentIdentity: string, signal: AbortSignal, executablePath = developmentHelper()): Promise<NativeFileResult> {
	return operate({ operation: 'write', root, path: relativePath, maxBytes: nativeFileLimit, signal, executable: executablePath, bytes, checkoutMode: mode, expected: { create: true, parentIdentity } });
}

/** Success returns the exact pre-removal bytes and revision for the caller's undo record. */
export function removeNativeAIFile(root: string, relativePath: string, expected: NativeFileRevision, signal?: AbortSignal, executablePath = developmentHelper()): Promise<NativeFileResult> {
	return operate({ operation: 'remove', root, path: relativePath, maxBytes: nativeFileLimit, signal, executable: executablePath, expected });
}
