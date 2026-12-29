/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { isValidBasename } from '../../../base/common/extpath.js';
import { posix, win32 } from '../../../base/common/path.js';
import { isWindows } from '../../../base/common/platform.js';
import { isSensitiveFile } from './sensitiveFiles.js';

export interface WorkspaceTargetFolder {
	readonly root: string;
	readonly name: string;
}

export interface WorkspaceTarget extends WorkspaceTargetFolder {
	readonly relativePath: string;
	readonly path: string;
	readonly label: string;
	readonly exists: boolean;
}

export interface WorkspaceTargetOptions {
	/** False means verified missing. Permission and transport failures must reject. */
	readonly exists: (absolutePath: string) => Promise<boolean>;
	/** Only the unambiguous requested target when its existence prevents the operation. */
	readonly unavailable?: (target: WorkspaceTarget) => void;
	/** Complete results for one root. A truncated search cannot establish uniqueness. */
	readonly findByName?: (root: string, name: string) => Promise<readonly string[]>;
	readonly allowCreate?: boolean;
	/** Original user text or an explicitly chosen path. Never pass a tool or model value here. */
	readonly userPath?: string;
	readonly windows?: boolean;
}

const controls = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const slash = (text: string, windows: boolean) => windows ? text.replace(/\\/g, '/') : text;
const key = (text: string, windows: boolean) => windows ? slash(text, windows).toLowerCase() : text;

function invalid(): never {
	throw new ExpectedError('文件路径无效或不在当前项目工作区内。请核对项目文件夹和文件路径。');
}

/** Reject traversal before normalization, including drive-relative paths and device namespaces. */
function checked(value: string, windows: boolean, folder = false): string {
	if (!value || value.length > 4096 || controls.test(value)) { invalid(); }
	const text = slash(value, windows);
	const absolute = windows ? /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+(?:\/|$))/i.test(text) : text.startsWith('/');
	if ((folder && !absolute) || (!absolute && text.startsWith('/'))) { invalid(); }
	let tail = absolute ? text.slice(windows ? (text.startsWith('//') ? 2 : 3) : 1) : text.replace(/^\.\//, '');
	if (folder) { tail = tail.replace(/\/$/, ''); }
	if ((!tail && !(folder && absolute)) || /[\\:*?]/.test(tail) || (tail && tail.split('/').some(part => !isValidBasename(part, windows)))) {
		invalid();
	}
	return absolute ? (windows ? win32 : posix).resolve(text) : tail;
}

function names(folder: WorkspaceTargetFolder, windows: boolean): string[] {
	return [folder.name, (windows ? win32 : posix).basename(folder.root)];
}

function unquote(text: string): string {
	const match = /^(?:`([^`]+)`|"([^"]+)"|'([^']+)'|“([^”]+)”|‘([^’]+)’|「([^」]+)」|『([^』]+)』)$/u.exec(text);
	return match?.slice(1).find(Boolean) ?? text;
}

function choose(targets: readonly WorkspaceTarget[], answer: string, windows: boolean, allowFolder: boolean): WorkspaceTarget | undefined {
	const expected = key(unquote(answer.trim()), windows);
	if (!expected || controls.test(answer)) { return undefined; }
	const matches = targets.filter(target => {
		const labels = names(target, windows);
		const choices = [target.path, target.label, ...labels.map(name => name + '/' + target.relativePath)];
		if (allowFolder) { choices.push(target.root, ...labels); }
		return choices.some(choice => key(choice, windows) === expected);
	});
	return matches.length === 1 ? matches[0] : undefined;
}

/** Only for a direct user answer to the list just displayed. A repeated folder name is ambiguous. */
export function resolveWorkspaceChoice(targets: readonly WorkspaceTarget[], answer: string, windows = isWindows): WorkspaceTarget | undefined {
	return choose(targets, answer, windows, true);
}

function requestedPath(instruction: string): string | undefined {
	if (instruction.length > 8192 || controls.test(instruction)) { return undefined; }
	const text = instruction.trim();
	const command = /^(?:(?:请\s*)?(?:修改|编辑|更新|重写|覆盖|新建|创建|删除|移除|读取|打开)\s*(?:文件(?:\s+|(?=[`"'「『“‘])))?|(?:please\s+)?(?:edit|update|modify|rewrite|overwrite|create|delete|remove|read|open)\s+(?:(?:the\s+)?file\s+)?)(.+?)[。.!！]?$/iu.exec(text);
	return command?.[1] ?? text;
}

/** A single complete target in the original request can disambiguate roots. Free-form mentions cannot. */
export function resolveUserWorkspaceTarget(targets: readonly WorkspaceTarget[], instruction: string, windows = isWindows): WorkspaceTarget | undefined {
	const requested = requestedPath(instruction);
	return requested ? choose(targets, requested, windows, false) : undefined;
}

/** Only use a complete, unambiguous path as a search key. Never turn an
 * explanatory sentence or a list of paths into a new directory name. */
export function workspaceFileRequest(instruction: string, windows = isWindows): string | undefined {
	const raw = requestedPath(instruction);
	if (!raw) { return undefined; }
	const value = unquote(raw);
	if (value === raw && !/^[\p{L}\p{N}_.@+/:\\-]+$/u.test(value)) { return undefined; }
	if (raw === instruction.trim() && value === raw && !/^(?:\.\/|[a-z]:[\\/]|\/)/i.test(value) && !/^[\w./@+-]+\.[\w-]+$/u.test(value)) { return undefined; }
	return slash(value, windows);
}

/** Reconstruct only literal spellings for historical rule checks. Never
 * search by basename or consult the disk to disambiguate a stored request.
 * The caller must still match the original, scoped digest before any I/O. */
export function explicitWorkspacePaths(instruction: string, folder: WorkspaceTargetFolder, windows = isWindows): string[] {
	try {
		const raw = workspaceFileRequest(instruction, windows);
		if (!raw) { return []; }
		const paths = windows ? win32 : posix;
		const root = checked(folder.root, windows, true);
		const input = checked(raw, windows);
		const values = [paths.resolve(root, input)];
		const slashIndex = input.indexOf('/');
		if (!paths.isAbsolute(input) && slashIndex > 0 && names(folder, windows).some(name => key(name, windows) === key(input.slice(0, slashIndex), windows))) {
			values.push(paths.join(root, input.slice(slashIndex + 1)));
		}
		return values.filter(path => {
			const relative = slash(paths.relative(root, path), windows);
			return relative && relative !== '..' && !relative.startsWith('../') && !paths.isAbsolute(relative) && !isSensitiveFile(path);
		});
	} catch { return []; }
}

/** Lexical matches only. The host must recheck the selected root, real path and file identity before use. */
export async function matchWorkspaceTargets(path: string, folders: readonly WorkspaceTargetFolder[], options: WorkspaceTargetOptions): Promise<readonly WorkspaceTarget[]> {
	const windows = options.windows ?? isWindows;
	const paths = windows ? win32 : posix;
	const same = (a: string, b: string) => key(a, windows) === key(b, windows);
	if (!folders.length) { invalid(); }
	const roots = folders.map(({ root, name }) => {
		if (!name || controls.test(name)) { invalid(); }
		return { root: checked(root, windows, true), name };
	});
	const relativeTo = (root: string, absolute: string) => {
		const relative = slash(paths.relative(root, absolute), windows);
		return !relative || relative === '..' || relative.startsWith('../') || paths.isAbsolute(relative) ? undefined : relative;
	};
	const hint = checked(path, windows);
	if (paths.isAbsolute(hint) && !roots.some(folder => relativeTo(folder.root, hint))) { invalid(); }
	const instruction = options.userPath ?? '';
	const requested = workspaceFileRequest(instruction, windows);
	const explicit = requested && same(paths.basename(requested), paths.basename(hint)) ? slash(checked(requested, windows), windows) : undefined;
	const creating = !!explicit && /^(?:(?:请\s*)?(?:新建|创建)|(?:please\s+)?create\s+)/iu.test(instruction.trim());
	// A model can guess the wrong directory even if it gets the name right.
	// Keep the user's relative path when probing all roots, including missing files.
	const input = explicit && (creating || explicit.includes('/')) ? explicit : hint;
	const absolute = paths.isAbsolute(input);
	const first = input.split('/')[0];
	const qualifiers = absolute
		? roots.filter(folder => relativeTo(folder.root, input)).sort((a, b) => b.root.length - a.root.length)
		: roots.filter(folder => input.includes('/') && names(folder, windows).some(name => same(first, name)));
	if (absolute && !qualifiers.length) { invalid(); }

	// A root chosen by the model is a spelling hint only. Probe the same relative path everywhere.
	const relative = absolute ? relativeTo(qualifiers[0].root, input)! : qualifiers.length ? input.slice(first.length + 1) : input;
	const basename = paths.basename(relative);
	// The user may have supplied only a filename even when a model guessed a subdirectory.
	const searchByName = !creating && (!input.includes('/') || !!explicit && same(basename, explicit));
	const targets = new Map<string, WorkspaceTarget>();
	const probe = async (folder: WorkspaceTargetFolder, relativePath: string) => {
		const full = paths.join(folder.root, relativePath);
		if (!relativeTo(folder.root, full) || isSensitiveFile(full)) { invalid(); }
		const id = key(full, windows);
		const known = targets.get(id);
		if (known && known.root.length >= folder.root.length) { return; }
		const exists = known?.exists ?? await options.exists(full);
		if (typeof exists !== 'boolean') { invalid(); }
		const label = folder.name + '/' + relativePath;
		targets.set(id, { ...folder, relativePath, path: full, label, exists });
	};
	for (const folder of roots) {
		await probe(folder, relative);
		// A real top-level directory can have the same name as a workspace folder.
		if (!absolute && qualifiers.length) { await probe(folder, input); }
		if (options.findByName && searchByName) {
			for (const result of await options.findByName(folder.root, basename)) {
				const entry = checked(result, windows);
				const child = paths.isAbsolute(entry) ? relativeTo(folder.root, entry) : entry;
				if (!child || !same(paths.basename(child), basename)) { invalid(); }
				await probe(folder, child);
			}
		}
	}

	const labels = new Set<string>();
	const repeated = new Set<string>();
	for (const target of targets.values()) {
		const id = key(target.label, windows);
		if (labels.has(id)) { repeated.add(id); }
		labels.add(id);
	}
	const all = [...targets.values()].map(target => repeated.has(key(target.label, windows))
		? { ...target, label: target.label + ' (' + target.root + ')' } : target);
	const selected = explicit ? choose(all, explicit, windows, false) : options.userPath && resolveUserWorkspaceTarget(all, options.userPath, windows);
	if (creating && options.allowCreate) {
		const candidates = selected ? [selected] : all.filter(t => same(t.relativePath, relative));
		if (candidates.length === 1 && candidates[0].exists) { options.unavailable?.(candidates[0]); }
		return candidates.filter(t => !t.exists);
	}
	if (selected) {
		if (selected.exists || options.allowCreate) { return [selected]; }
		options.unavailable?.(selected);
		return [];
	}
	const existing = all.filter(target => target.exists);
	if (!options.allowCreate) {
		if (!existing.length && all.length === 1) { options.unavailable?.(all[0]); }
		return existing;
	}
	const direct = all.filter(target => same(target.relativePath, relative));
	if (!existing.length) { return direct; }
	// Do not overwrite another project's sole existing file when the supplied
	// spelling could mean creating a new file in a different project.
	return [...existing, ...direct.filter(t => !t.exists && qualifiers.some(folder => same(t.root, folder.root)))];
}
