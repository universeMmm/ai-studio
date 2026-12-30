/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { constants, type BigIntStats } from 'fs';
import { lstat, open, opendir, realpath } from 'fs/promises';
import { dirname, isAbsolute, join } from '../../../base/common/path.js';
import { maxBaselineEntries as maxEntries, type GitBaseline, type GitBaselineFailure } from '../common/gitBaseline.js';
import { canMatchGitInputPath, encodeAttachmentPrefix, type GitInputCapture, type GitInputMatch, type GitInputQuery, gitInputPrefixVersionKey, isGitInputCursorInText, isGitInputQueryList, maxGitInputPrefixBytes, selectGitInput } from '../common/gitInput.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import type { TurnContents } from '../common/turnContents.js';
import { isWindowsFileRelative, isWindowsFileRoot } from '../common/windowsFilePath.js';
import { readNativeAIFile } from './nativeFile.js';
import { sameCheckoutPath, windowsGitDirectories, WindowsGitError, windowsGitInstallation, withWindowsGitDirectories } from './windowsGit.js';
import type { LocalFileScope } from './worktreeGrants.js';

export interface LinkedGitDirectory {
	readonly admin: string;
	readonly common: string;
}

type Scope = Pick<LocalFileScope, 'roots' | 'isCurrent'> & {
	/** Absolute application path supplied by the main process, never by IPC. */
	readonly helper?: string;
	/** Main-process registration lookup only. Never accept gitdir paths over IPC. */
	linkedDirectory?(): Promise<LinkedGitDirectory | undefined>;
	/** Host-only comparison during checkout preparation. Do not persist names or modes. */
	readonly expectedModes?: ReadonlyMap<string, number>;
};
const windows = process.platform === 'win32';
const maxListing = 1024 * 1024;
const maxFile = 4 * 1024 * 1024;
const maxBytes = 32 * 1024 * 1024;
const maxDuration = 5000;

export class GitBaselineUnavailable extends Error {
	constructor(readonly reason: GitBaselineFailure) { super(reason); }
}

function reject(reason: GitBaselineFailure): never { throw new GitBaselineUnavailable(reason); }
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function permissionDenied(code: unknown): boolean { return code === 'EACCES' || code === 'EPERM'; }

async function entry(path: string): Promise<BigIntStats | undefined> {
	try { return await lstat(path, { bigint: true }); }
	catch (error) { if (error.code === 'ENOENT') { return undefined; } throw error; }
}

function identity(info: BigIntStats): string {
	if (!info.ino) { reject('unsafe'); }
	return [info.dev, info.ino, info.birthtimeNs].join('/');
}

function version(info: BigIntStats): string {
	return [identity(info), info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].join('/');
}

function decodeInput(bytes: Buffer): string | undefined {
	// Strip one UTF-8 BOM exactly as disk attachments do. Preserve CRLF and
	// reject invalid bytes or binary controls even outside the selected range.
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		return /[\x00-\x08\x0B\x0E-\x1F\x7F]/.test(text) ? undefined : text;
	} catch { return undefined; }
}

function inputBinding(version: string, text: string | Uint8Array): string {
	return createHash('sha256').update(version).update('\0').update(text).digest('hex');
}

/** Bind the selected text from the existing read. A full query also handles
 * the default attachment budget, so only a smaller remainder needs a lookup. */
function bindInput(file: string, version: string, selected: string, prefixBytes?: number): GitInputMatch | null {
	// A UTF-16 code unit contributes at most three UTF-8 bytes.
	if (prefixBytes === undefined && selected.length * 3 <= maxGitInputPrefixBytes) {
		return { file, version, binding: inputBinding(version, selected) };
	}
	const buffer = new Uint8Array(prefixBytes ?? maxGitInputPrefixBytes);
	try {
		const { read, written } = prefixBytes === undefined
			? encodeAttachmentPrefix(selected, buffer)
			: new TextEncoder().encodeInto(selected, buffer);
		const bytes = buffer.subarray(0, written);
		if (prefixBytes !== undefined) {
			// Never round an explicit byte count down to a character boundary
			// or turn a truncated attachment into a full-text match.
			if (written !== prefixBytes || read === selected.length) { return null; }
			return { file, version, binding: inputBinding(version, bytes) };
		}
		if (read === selected.length) { return { file, version, binding: inputBinding(version, bytes) }; }
		const partial = digest(gitInputPrefixVersionKey(version, written));
		return { file, version, binding: inputBinding(version, selected), prefix: { bytes: written, binding: inputBinding(partial, bytes) } };
	} finally {
		buffer.fill(0);
	}
}

function records(raw: string): string[] {
	if (!raw) { return []; }
	if (!raw.endsWith('\0')) { reject('unsafe'); }
	const rows = raw.slice(0, -1).split('\0');
	if (rows.length > maxEntries) { reject('tooLarge'); }
	return rows;
}

function validatePath(path: string): void {
	const parts = path.split('/');
	if (isSensitiveFile(path) || parts.some(part => part.toLowerCase() === '.ai-studio')) { reject('sensitive'); }
	if (windows && !isWindowsFileRelative(path) || parts.length > 64 || parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) {
		reject('unsafe');
	}
}

function files(raw: string, index: boolean, oidLength: number): Map<string, string> {
	const result = new Map<string, string>();
	for (const line of records(raw)) {
		const split = line.indexOf('\t');
		const path = line.slice(split + 1);
		validatePath(path);
		const fields = line.slice(0, split).split(' ');
		if (index && fields[3] !== '0') { reject('conflict'); }
		// Reject skip-worktree, assume-unchanged, symlinks and gitlinks.
		if (split < 0 || (index ? fields.length !== 4 || fields[0] !== 'H' : fields.length !== 3 || fields[1] !== 'blob')) { reject('unsafe'); }
		const mode = fields[index ? 1 : 0], oid = fields[2];
		if (!/^100(644|755)$/.test(mode) || oid.length !== oidLength || !/^[0-9a-f]+$/.test(oid) || result.has(path)) { reject('unsafe'); }
		result.set(path, mode + ':' + oid);
	}
	return result;
}

/** Internal plumbing only. Callers supply fixed Git operations, never shell commands. */
export async function runCheckoutGit(root: string, signal: AbortSignal, args: string[], input?: string, linked?: LinkedGitDirectory): Promise<string> {
	const configOnly = args[0] === 'config';
	const { git, env } = windows ? await windowsGitInstallation() : { git: '/usr/bin/git', env: { PATH: '/usr/bin:/bin' } };
	const output = await new Promise<Buffer>((resolve, fail) => {
		const child = execFile(git, ['--no-pager', '--no-optional-locks', '--no-replace-objects',
			'-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false',
			'-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null', '-c', 'submodule.recurse=false',
			'-c', 'protocol.allow=never', ...args], {
			cwd: configOnly ? dirname(git) : root, shell: false, windowsHide: true, encoding: 'buffer', signal,
			maxBuffer: maxListing, killSignal: 'SIGKILL',
			env: {
				...env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
				GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_ATTR_NOSYSTEM: '1',
				...(!configOnly && { GIT_DIR: linked?.admin ?? join(root, '.git'), GIT_WORK_TREE: root }),
				...(!configOnly && linked && { GIT_COMMON_DIR: linked.common }),
			},
		}, (error, stdout) => {
			if (!error) { resolve(stdout); return; }
			const reason = permissionDenied(error.code) ? 'permission' : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'tooLarge' : error.code === 'ENOENT' ? 'unsupported'
				: error.code === 1 && args[0] === 'rev-parse' ? 'noCommit' : 'git';
			fail(new GitBaselineUnavailable(reason));
		});
		if (input !== undefined) {
			child.stdin?.once('error', fail);
			child.stdin?.end(input);
		}
	});
	const text = output.toString('utf8');
	if (!Buffer.from(text).equals(output)) { reject('unsafe'); }
	return text;
}

/** Opt-in copy for a single manual worktree operation in the main process.
 * Never serialized into conversation history or included in a baseline. */
export interface WorktreeSnapshot {
	index: string;
	readonly files: Map<string, { bytes: Buffer; mode: number }>;
}

/** Both comparisons use the existing mode:object-id observations. No path,
 * blob, patch or copy of a working file is needed in the report. */
class TurnCounts {
	readonly contents = {
		files: 0, bytes: 0, modified: 0, modeOnly: 0, deleted: 0,
		staged: { added: 0, modified: 0, modeOnly: 0, deleted: 0 }, both: 0, reverted: 0,
	} satisfies TurnContents;

	constructor(readonly modes: Map<string, number>) { }

	record(head: string | undefined, index: string | undefined, disk: string | undefined): void {
		const counts = this.contents;
		if (head !== index) {
			if (!head) { counts.staged.added++; }
			else if (!index) { counts.staged.deleted++; }
			else if (head.slice(7) === index.slice(7)) { counts.staged.modeOnly++; }
			else { counts.staged.modified++; }
		}
		// A staged removal is absent from the index and already accounted for.
		// A file present only on disk was rejected before this point.
		if (!index || index === disk) { return; }
		if (!disk) { counts.deleted++; }
		else if (index.slice(7) === disk.slice(7)) { counts.modeOnly++; }
		else { counts.modified++; }
		if (head !== index) {
			counts.both++;
			if (disk === head) { counts.reverted++; }
		}
	}
}

type CaptureOptions = { readonly snapshot?: WorktreeSnapshot; readonly counts?: TurnCounts };

/** Read only plumbing output. No diff/status, checkout, index refresh, filters or project-selected programs. */
class Checkout {
	private remaining = maxBytes;
	private linked?: LinkedGitDirectory;
	constructor(private readonly root: string, private readonly scope: Scope, private readonly signal: AbortSignal, private readonly options?: CaptureOptions) { }

	private check(): void {
		if (!this.scope.isCurrent()) { reject('scope'); }
		if (this.signal.aborted) { reject('cancelled'); }
	}

	private async git(args: string[], input?: string): Promise<string> {
		this.check();
		const output = await runCheckoutGit(this.root, this.signal, args, input, this.linked);
		this.check();
		return output;
	}

	private async repository(expectedRepository?: string): Promise<string> {
		this.check();
		const workspace = await entry(this.root);
		if (!workspace?.isDirectory() || !sameCheckoutPath(await realpath(this.root), this.root)) { reject('scope'); }
		const local = join(this.root, '.git');
		const marker = await entry(local);
		if (!marker) { reject('notRepository'); }
		if (marker.isFile()) {
			const linked = await this.scope.linkedDirectory?.();
			if (!linked || dirname(linked.admin) !== join(linked.common, 'worktrees')) { reject('unsafe'); }
			if (this.linked && (this.linked.admin !== linked.admin || this.linked.common !== linked.common)) { reject('changed'); }
			this.linked = linked;
		} else if (this.linked) { reject('changed'); }
		const git = this.linked?.common ?? local;
		const admin = this.linked?.admin ?? local;
		const directory = this.linked ? await entry(admin) : marker;
		if (!directory) { reject('notRepository'); }
		// The Windows guard verifies NTFS ownership and write grants while
		// holding the directory. POSIX permissions there are synthetic.
		if (!directory.isDirectory() || !windows && (directory.uid !== BigInt(process.getuid!()) || directory.mode & 0o022n)) { reject('unsafe'); }
		// Bind a review to the original checkout before inspecting its metadata
		// or allowing Git to enumerate a different project's files.
		const repository = digest([this.root, identity(workspace), identity(directory)].join('\0'));
		if (expectedRepository !== undefined && expectedRepository !== repository) { reject('repositoryMismatch'); }
		// In a registered linked checkout only HEAD and the index belong to
		// the private administrative directory. Never read the source index.
		if (this.linked) {
			const common = await entry(git);
			if (!common?.isDirectory() || !windows && (common.uid !== directory.uid || common.mode & 0o022n)) { reject('unsafe'); }
		}
		for (const path of ['objects', 'refs', 'info', 'objects/info', 'HEAD', 'index', 'config', 'packed-refs', 'info/exclude']) {
			this.check();
			const target = join(path === 'HEAD' || path === 'index' ? admin : git, path);
			const info = await entry(target);
			if (!info && ['objects', 'refs', 'HEAD', 'config'].includes(path)) { reject('notRepository'); }
			if (!info) { continue; }
			const folder = ['objects', 'refs', 'info', 'objects/info'].includes(path);
			if (folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) { reject('unsafe'); }
			if (windows && !sameCheckoutPath(await realpath(target), target)) { reject('unsafe'); }
			if (!folder && info.size > BigInt(maxListing)) { reject('tooLarge'); }
		}
		// Git can freshen shared index timestamps even during an index read.
		// Reject split-index storage before invoking repository plumbing.
		let count = 0;
		for await (const item of await opendir(admin)) {
			this.check();
			if (++count > maxEntries) { reject('tooLarge'); }
			if (item.name.startsWith('sharedindex.')) { reject('unsafe'); }
		}
		for (const path of ['commondir', 'config.worktree', 'objects/info/alternates', 'objects/info/http-alternates', 'index.lock']) {
			this.check();
			if (await entry(join(path === 'index.lock' ? admin : git, path))) { reject('unsafe'); }
		}
		if (this.linked && await entry(join(admin, 'config.worktree'))) { reject('unsafe'); }
		const keys = await this.git(['config', '--file', join(git, 'config'), '--no-includes', '--name-only', '--list', '-z']);
		if (records(keys).some(key => /^(include(if)?\.|extensions\.(partialclone|worktreeconfig)|core\.(worktree|sparsecheckout|splitindex)|remote\..*\.promisor)/i.test(key))) { reject('unsafe'); }
		return repository;
	}

	private async listing() {
		const commit = (await this.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim();
		if (!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) { reject('noCommit'); }
		if (!(await entry(join(this.linked?.admin ?? join(this.root, '.git'), 'index')))?.isFile()) { reject('unsafe'); }
		const index = await this.git(['ls-files', '--stage', '-v', '-z']);
		// Internal session and index artifacts never participate in a baseline.
		// Tracked entries are still checked separately, including in HEAD.
		const other = ['ls-files', '--others', '--exclude-standard', '--exclude=/.ai-studio/', '-z'];
		const untracked = records(await this.git(other));
		const ignored = records(await this.git([...other, '--ignored', '--directory'])).filter(path => !path.startsWith('.ai-studio/'));
		for (const path of [...untracked, ...ignored]) { validatePath(path.replace(/\/$/, '')); }
		// Names only participate in the bounded second listing. Never inspect,
		// hash, match or copy an ordinary untracked file into the saved delta.
		return { commit, index, ignored, untracked };
	}

	private async inspect(path: string): Promise<BigIntStats | undefined> {
		let target = this.root;
		const parts = path.split('/');
		for (const [i, part] of parts.entries()) {
			this.check();
			target = join(target, part);
			const info = await entry(target);
			if (!info) { return undefined; }
			if (i < parts.length - 1) {
				if (!info.isDirectory()) { reject('unsafe'); }
			} else {
				if (!info.isFile() || info.nlink !== 1n || !sameCheckoutPath(await realpath(target), target)) { reject('unsafe'); }
				return info;
			}
		}
		reject('unsafe');
	}

	/** Git for Windows preserves the executable bit in the index. Read
	 * through the same handle-relative NTFS helper as ordinary file tools,
	 * never through an unguarded emulation of O_NOFOLLOW. */
	private async windowsSaved(path: string, info: BigIntStats, oidLength: number, requested: boolean, indexed: string) {
		if (!this.scope.helper) { reject('unsupported'); }
		const file = await readNativeAIFile(this.root, path, Number(info.size), this.signal, this.scope.helper);
		if (!file.ok) { reject(file.reason === 'unsupported' ? 'unsupported' : file.reason === 'invalidTarget' ? 'unsafe' : 'changed'); }
		const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
		let retained = false;
		try {
			this.check();
			const after = await this.inspect(path);
			if (info.size !== BigInt(bytes.length) || !after || version(info) !== version(after)) { reject('changed'); }
			const mode = indexed.slice(0, 7);
			const blob = createHash(oidLength === 40 ? 'sha1' : 'sha256').update('blob ' + info.size + '\0').update(bytes).digest('hex');
			const raw = createHash('sha256').update(bytes).digest('hex');
			if (this.options?.snapshot) {
				// Do not make a writable copy of a read-only source.
				if (!(info.mode & 0o200n)) { reject('permission'); }
				this.options.snapshot.files.set(path, { bytes, mode: Number(info.mode & 0o777n) });
				retained = true;
			}
			return { oid: mode + blob, content: mode + raw, raw, text: requested ? decodeInput(bytes) : undefined };
		} finally {
			if (!retained) { bytes.fill(0); }
		}
	}

	private async saved(path: string, info: BigIntStats, oidLength: number, requested: boolean, indexed: string) {
		if (info.size > BigInt(Math.min(this.remaining, maxFile))) { reject('tooLarge'); }
		this.remaining -= Number(info.size);
		this.check();
		if (windows) { return this.windowsSaved(path, info, oidLength, requested, indexed); }
		const snapshot = this.options?.snapshot;
		const input = requested || snapshot ? Buffer.alloc(Number(info.size)) : undefined;
		const file = await open(join(this.root, path), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		let retained = false;
		try {
			if (version(await file.stat({ bigint: true })) !== version(info)) { reject('changed'); }
			// Git's blob id is only used to compare against the tree. The returned
			// evidence independently hashes raw saved bytes with SHA-256.
			const blob = createHash(oidLength === 40 ? 'sha1' : 'sha256').update('blob ' + info.size + '\0');
			const content = createHash('sha256');
			const chunk = Buffer.alloc(Math.min(64 * 1024, Number(info.size)));
			for (let offset = 0; offset < Number(info.size);) {
				this.check();
				const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, Number(info.size) - offset), offset);
				if (!bytesRead) { reject('changed'); }
				blob.update(chunk.subarray(0, bytesRead));
				content.update(chunk.subarray(0, bytesRead));
				input?.set(chunk.subarray(0, bytesRead), offset);
				chunk.fill(0, 0, bytesRead);
				offset += bytesRead;
			}
			if (version(await file.stat({ bigint: true })) !== version(info)) { reject('changed'); }
			this.check();
			const mode = info.mode & 0o100n ? '100755:' : '100644:';
			if (snapshot && input) {
				snapshot.files.set(path, { bytes: input, mode: Number(info.mode & 0o777n) });
				retained = true;
			}
			const raw = content.digest('hex');
			return { oid: mode + blob.digest('hex'), content: mode + raw, raw, text: requested && input ? decodeInput(input) : undefined };
		} finally {
			if (!retained) { input?.fill(0); }
			await file.close();
		}
	}

	async capture(queries: readonly GitInputQuery[], matches: (GitInputMatch | null)[], expectedRepository?: string): Promise<GitBaseline> {
		const repository = await this.repository(expectedRepository);
		const before = await this.listing();
		const head = files(await this.git(['ls-tree', '--full-tree', '-r', '-z', before.commit]), false, before.commit.length);
		const index = files(before.index, true, before.commit.length);
		// --stage represents intent-to-add as a staged empty blob. Distinguish
		// placeholders from real empty files before displaying staged counts.
		const empty = createHash(before.commit.length === 40 ? 'sha1' : 'sha256').update('blob 0\0').digest('hex');
		if ([...index.values()].some(entry => entry.slice(7) === empty)) {
			const debug = await this.git(['ls-files', '--debug', '-z']);
			const flags = [...debug.matchAll(/flags: ([a-f0-9]+)\n/g)];
			if (flags.length !== index.size) { reject('unsafe'); }
			if (flags.some(match => parseInt(match[1], 16) & 0x20000000)) { reject('intentToAdd'); }
		}
		if (this.options?.snapshot) { this.options.snapshot.index = before.index; }
		const paths = [...new Set([...head.keys(), ...index.keys()])].sort();
		if (paths.length > maxEntries) { reject('tooLarge'); }
		if (new Set(paths.map(path => path.normalize('NFC').toLowerCase())).size !== paths.length) { reject('unsafe'); }
		const objects = [...new Set([...head.values(), ...index.values()].map(item => item.slice(7)))];
		if (objects.length) {
			const types = await this.git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], objects.join('\n') + '\n');
			if (types !== objects.map(id => id + ' blob\n').join('')) { reject('unsafe'); }
		}
		const fingerprint = createHash('sha256').update('tracked-v1\0');
		// Local identity spans all tracked paths, including clean files and
		// deletions. Keep it independent of the portable saved delta.
		const sourceIdentity = createHash('sha256').update('source-v1\0');
		const observed = new Map<string, string | undefined>();
		const requests = new Map<string, [number, GitInputQuery][]>();
		for (const [index, query] of queries.entries()) {
			const entries = requests.get(query.file) ?? [];
			entries.push([index, query]);
			requests.set(query.file, entries);
		}
		const modes = this.scope.expectedModes;
		const counts = this.options?.counts;
		let staged = 0, changed = 0, present = 0;
		for (const path of paths) {
			const initial = head.get(path);
			const stagedFile = index.get(path);
			if (initial !== stagedFile) { staged++; }
			const info = await this.inspect(path);
			if (info && !stagedFile) { reject('untracked'); }
			if (info) { present++; }
			// Git compares only the owner's executable bit. Materialized copies
			// must also agree on every ordinary permission bit of every file.
			if (modes && modes.get(path) !== (info && Number(info.mode & 0o777n))) { reject('changed'); }
			observed.set(path, info && version(info));
			sourceIdentity.update(path + '\0' + (info ? identity(info) : 'deleted') + '\0');
			// Only Git supplies paths. PDF requests use the existing streamed
			// fingerprint, never the UTF-8 buffer or a second file read.
			const pdf = requests.size > 0 && /\.pdf$/i.test(path);
			const file = requests.size && (pdf || canMatchGitInputPath(path)) ? digest(path) : undefined;
			const requested = file ? requests.get(file)?.filter(([, query]) => !!query.pdf === pdf) : undefined;
			const saved = info && await this.saved(path, info, before.commit.length, !pdf && !!requested?.length, stagedFile!);
			if (counts) {
				if (info) { counts.modes.set(path, Number(info.mode & 0o777n)); }
				counts.record(initial, stagedFile, saved?.oid);
			}
			if (info && file && saved && requested?.length) {
				// Bind the entire raw file (including its Git mode) and stable
				// identity, independently of the timestamps used to detect races.
				const prefix = ['git-input-v1', repository, file, identity(info), info.mode, saved.content].join('\0') + '\0';
				const bindings = new Map<string, GitInputMatch | null>();
				for (const [position, query] of requested) {
					if (query.pdf) {
						const version = digest(prefix + 'pdf-v1\0' + query.pdf.start + ',' + query.pdf.end);
						matches[position] = { file, version, binding: inputBinding(version, saved.raw) };
						continue;
					}
					if (saved.text === undefined) { continue; }
					const scope = query.cursor ? 'cursor-v1\0' + query.cursor.join(',') : query.range?.join(',') ?? 'all';
					const fullVersion = digest(prefix + scope);
					const version = query.prefixBytes === undefined ? fullVersion : digest(gitInputPrefixVersionKey(fullVersion, query.prefixBytes));
					if (!bindings.has(version)) {
						// Allow cancellation and window teardown between long scans.
						if (saved.text.length > 64 * 1024) { await new Promise<void>(resolve => setTimeout(resolve, 0)); }
						this.check();
						if (query.cursor) {
							// A later reveal must check the whole editor model. A cursor
							// conveys no selected text, even on a very large source.
							bindings.set(version, isGitInputCursorInText(saved.text, query.cursor)
								? { file, version, binding: inputBinding(version, saved.text) } : null);
						} else {
							const selected = query.range ? selectGitInput(saved.text, query.range) : saved.text;
							bindings.set(version, selected === undefined ? null : bindInput(file, version, selected, query.prefixBytes));
						}
					}
					matches[position] = bindings.get(version) ?? null;
				}
			}
			if (saved?.oid !== initial) {
				changed++;
				fingerprint.update(path + '\0' + (saved?.content ?? 'deleted') + '\0');
			}
		}
		if (modes && modes.size !== present) { reject('changed'); }
		if (counts) {
			counts.contents.files = present;
			counts.contents.bytes = maxBytes - this.remaining;
		}
		// A second pass catches observed movement. It does not lock the
		// checkout or make all observations a single atomic read.
		if (await this.repository(expectedRepository) !== repository) { reject('changed'); }
		const after = await this.listing();
		if (before.commit !== after.commit || before.index !== after.index || before.ignored.join('\0') !== after.ignored.join('\0')
			|| before.untracked.join('\0') !== after.untracked.join('\0')) { reject('changed'); }
		for (const [path, state] of observed) {
			const info = await this.inspect(path);
			if ((info && version(info)) !== state) { reject('changed'); }
		}
		this.check();
		return {
			ok: true, kind: 'fingerprint', repository, commit: before.commit, index: digest(before.index),
			fingerprint: fingerprint.digest('hex'), sourceIdentity: sourceIdentity.digest('hex'),
			tracked: index.size, staged, changed, ignored: before.ignored.length,
			...(before.untracked.length && { untracked: before.untracked.length }),
		};
	}
}

/** Only the main process supplies trusted local roots and the lifetime check.
 * No disk cache, patches or file contents survive this operation. */
export async function captureGitBaseline(scope: Scope, signal: AbortSignal, expectedRepository?: string): Promise<GitBaseline> {
	return capture(scope, signal, [], [], expectedRepository);
}

/** Accept path digests with bounded text positions, prefix lengths or PDF pages.
 * Discard all matches if a later scope, repository or file check fails. */
export function captureGitInputs(scope: Scope, signal: AbortSignal, queries: readonly GitInputQuery[], expectedRepository?: string): Promise<GitInputCapture> {
	return captureInputs(scope, signal, queries, expectedRepository);
}

/** Host-only. Only the permission map is retained until the second pass.
 * Use the same repository and input checks as a borrowed worktree snapshot. */
export async function captureGitCounts(scope: Scope, signal: AbortSignal, queries: readonly GitInputQuery[], repository: string, modes: Map<string, number>) {
	const counts = new TurnCounts(modes);
	const { baseline, matches } = await captureInputs(scope, signal, queries, repository, { counts });
	if (!baseline.ok) { reject(baseline.reason); }
	return { baseline, matches, contents: counts.contents };
}

async function captureInputs(scope: Scope, signal: AbortSignal, queries: readonly GitInputQuery[], expectedRepository?: string, options?: CaptureOptions): Promise<GitInputCapture> {
	if (!isGitInputQueryList(queries)) { return { baseline: { ok: false, reason: 'unsafe' }, matches: [] }; }
	const requested = queries.map<GitInputQuery>(({ file, range, cursor, prefixBytes, pdf }) =>
		cursor ? { file, cursor: [...cursor] } : pdf ? { file, pdf: { start: pdf.start, end: pdf.end } } : { file, range: range && [...range], prefixBytes });
	const matches = new Array<GitInputMatch | null>(requested.length).fill(null);
	const baseline = await capture(scope, signal, requested, matches, expectedRepository, options);
	return { baseline, matches: baseline.ok ? matches : [] };
}

export async function withWorktreeSnapshot<T>(scope: Scope, signal: AbortSignal, repository: string,
	use: (baseline: Extract<GitBaseline, { ok: true }>, snapshot: WorktreeSnapshot, matches: GitInputCapture['matches']) => Promise<T>,
	queries: readonly GitInputQuery[] = []): Promise<T> {
	const snapshot: WorktreeSnapshot = { index: '', files: new Map() };
	try {
		const { baseline, matches } = await captureInputs(scope, signal, queries, repository, { snapshot });
		if (!baseline.ok) { reject(baseline.reason); }
		return await use(baseline, snapshot, matches);
	} finally {
		for (const { bytes } of snapshot.files.values()) { bytes.fill(0); }
		snapshot.files.clear();
		snapshot.index = '';
	}
}

async function capture(scope: Scope, signal: AbortSignal, queries: readonly GitInputQuery[], matches: (GitInputMatch | null)[], expectedRepository?: string, options?: CaptureOptions): Promise<GitBaseline> {
	if (signal.aborted) { return { ok: false, reason: 'cancelled' }; }
	if (expectedRepository !== undefined && (typeof expectedRepository !== 'string' || !/^[0-9a-f]{64}$/.test(expectedRepository))) {
		return { ok: false, reason: 'scope' };
	}
	if (windows ? !scope.helper || process.arch !== 'x64' : !['darwin', 'linux'].includes(process.platform) || !process.getuid || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) {
		return { ok: false, reason: 'unsupported' };
	}
	const root = scope.roots[0];
	if (!scope.isCurrent() || scope.roots.length !== 1 || root?.scheme !== 'file' || root.authority || root.query || root.fragment ||
		!isAbsolute(root.fsPath) || windows && !isWindowsFileRoot(root.fsPath) || dirname(root.fsPath) === root.fsPath) { return { ok: false, reason: 'scope' }; }
	if (isSensitiveFile(root.fsPath)) { return { ok: false, reason: 'sensitive' }; }
	const lifetime = new AbortController();
	const check = setInterval(() => { if (!scope.isCurrent()) { lifetime.abort(); } }, 50);
	const timeout = AbortSignal.timeout(maxDuration);
	try {
		const active = AbortSignal.any([signal, lifetime.signal, timeout]);
		if (!windows) { return await new Checkout(root.fsPath, scope, active, options).capture(queries, matches, expectedRepository); }
		const marker = await entry(join(root.fsPath, '.git'));
		if (!marker) { reject('notRepository'); }
		const linked = marker.isFile() && scope.isCurrent() ? await scope.linkedDirectory?.() : undefined;
		if (!marker.isDirectory() && !linked) { reject('unsafe'); }
		const guarded: Scope = {
			roots: scope.roots, isCurrent: () => scope.isCurrent(), helper: scope.helper, expectedModes: scope.expectedModes,
			linkedDirectory: async () => {
				const current = linked && await scope.linkedDirectory?.();
				if (!current || linked?.admin !== current.admin || linked.common !== current.common) { reject('changed'); }
				return current;
			},
		};
		return await withWindowsGitDirectories(windowsGitDirectories(root.fsPath, linked), scope.helper, active, guardedSignal =>
			new Checkout(root.fsPath, guarded, guardedSignal, options).capture(queries, matches, expectedRepository));
	} catch (error) {
		const reason = signal.aborted ? 'cancelled' : lifetime.signal.aborted || !scope.isCurrent() ? 'scope' :
			timeout.aborted ? 'tooLarge' : error instanceof GitBaselineUnavailable || error instanceof WindowsGitError ? error.reason : permissionDenied(error?.code) ? 'permission' : 'git';
		return { ok: false, reason };
	} finally { clearInterval(check); }
}
