/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { ParsedExpression } from '../../../base/common/glob.js';
import { basename, dirname, join, relative, resolve } from '../../../base/common/path.js';
import { yieldIndexTask } from '../common/indexCancellation.js';
import { runIndexRipgrep } from './indexRipgrep.js';

/** Use the same ignore files and unconditional exclusions for indexing and live search. */
export async function listIndexFiles(root: string, exclude: string[], signal: AbortSignal, visit: (file: string) => void, directories?: Set<string>): Promise<void> {
	const args = ['--files', '--null', '--hidden'];
	for (const pattern of exclude) { args.push('--glob', '!' + pattern); }
	if (directories) {
		args.push('--max-depth', '1', '--');
		for (const directory of directories) { args.push(relative(root, directory) || '.'); }
	} else { args.push('--', '.'); }
	const files = await runIndexRipgrep(args, root, signal);
	let start = 0, visited = 0;
	for (let end = files.indexOf('\0'); end >= 0; end = files.indexOf('\0', start)) {
		visit(resolve(root, files.slice(start, end)));
		start = end + 1;
		if (++visited % 256 === 0) { await yieldIndexTask(signal); }
	}
}

/**
 * One root and configuration generation. As in workbench file search, a
 * directory exists in this tree if it has a descendant in the rg listing.
 * Include filters, size limits and conditional exclusions come afterwards.
 */
export class IndexSiblings {
	private readonly children = new Map<string, Set<string>>();

	private constructor(private readonly root: string, private readonly match: ParsedExpression) {
		this.children.set(root, new Set());
	}

	static async read(root: string, exclude: string[], match: ParsedExpression, signal: AbortSignal): Promise<IndexSiblings> {
		const tree = new IndexSiblings(resolve(root), match);
		await listIndexFiles(root, exclude, signal, file => tree.add(file));
		return tree;
	}

	private add(path: string): void {
		while (path !== this.root) {
			const parent = dirname(path);
			if (parent === path) { throw new Error('File listing escaped the workspace root'); }
			const entries = this.children.get(parent);
			if (entries) { entries.add(basename(path)); break; }
			this.children.set(parent, new Set([basename(path)]));
			path = parent;
		}
	}

	isDirectory(path: string): boolean { return this.children.has(path); }
	has(file: string): boolean { return !!this.children.get(dirname(file))?.has(basename(file)); }

	excludes(path: string): boolean {
		while (path !== this.root) {
			const parent = dirname(path);
			const entries = this.children.get(parent);
			// A synchronous hasSibling keeps glob.parse synchronous, including
			// its native $(basename) substitution and multi-extension handling.
			if (!entries || this.match(relative(this.root, path).replace(/\\/g, '/'), basename(path), name => entries.has(name))) { return true; }
			path = parent;
		}
		return false;
	}

	*files(directories: Iterable<string> = this.children.keys()): IterableIterator<string> {
		for (const directory of directories) {
			for (const name of this.children.get(directory) ?? []) {
				const file = join(directory, name);
				if (!this.isDirectory(file)) { yield file; }
			}
		}
	}

	/** A change to the tree topology needs a fresh recursive enumeration. */
	async refresh(directories: Set<string>, exclude: string[], signal: AbortSignal): Promise<boolean> {
		const next = new Map<string, Set<string>>();
		const subdirectories = new Map<string, boolean>();
		for (const directory of directories) {
			const entries = this.children.get(directory);
			if (!entries) { return false; }
			const names = new Set<string>();
			for (const name of entries) {
				const child = join(directory, name);
				if (this.isDirectory(child)) { names.add(name); subdirectories.set(child, this.excludes(child)); }
			}
			next.set(directory, names);
		}
		await listIndexFiles(this.root, exclude, signal, file => next.get(dirname(file))?.add(basename(file)), directories);
		for (const [directory, names] of next) {
			if (!names.size && directory !== this.root) { return false; }
			this.children.set(directory, names);
		}
		for (const [child, excluded] of subdirectories) {
			if (this.excludes(child) !== excluded) { return false; }
		}
		return true;
	}
}
