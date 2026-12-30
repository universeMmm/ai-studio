/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Language, Parser } from '@vscode/tree-sitter-wasm';
import { importAMDNodeModule, resolveAmdNodeModulePath } from '../../../amdX.js';
import { isElectron, isNative } from '../../../base/common/platform.js';
import { URI } from '../../../base/common/uri.js';
import type { ChunkedCode } from '../common/aiTypes.js';
import { abortable } from '../common/indexCancellation.js';
import { syntaxChunks } from '../common/syntaxChunks.js';

type TreeSitter = typeof import('@vscode/tree-sitter-wasm');
type Grammar = 'typescript' | 'tsx' | 'javascript';
interface SyntaxLanguage { Parser: typeof Parser; language: Language }

const packageName = '@vscode/tree-sitter-wasm';
const node = isNative && !isElectron;
const grammars = new Map<string, Grammar>([
	['typescript', 'typescript'], ['typescriptreact', 'tsx'],
	['javascript', 'javascript'], ['javascriptreact', 'javascript'],
]);

/** Bump with the locked WASM package or when the syntax chunk boundaries change. */
export function indexSyntaxVersion(languageId: string): string | undefined {
	const grammar = grammars.get(languageId);
	return grammar && 'tree-sitter-wasm@0.3.1/' + grammar + '/syntax-v1';
}

async function initialize(): Promise<TreeSitter> {
	if (node) {
		// Node tests have no workbench FileAccess root. Resolve the installed
		// CommonJS package relative to this module, independent of the test cwd.
		const { default: library }: { default: TreeSitter } = await import(/* webpackIgnore: true */ /* @vite-ignore */ packageName);
		await library.Parser.init();
		return library;
	}
	// resolveAmdNodeModulePath uses FileAccess for development and built apps.
	// Use the resolved URL as our own AMD cache key: concurrent Parser.init()
	// calls from editor tokenization must not replace our WASM memory.
	const script = resolveAmdNodeModulePath(packageName, 'wasm/tree-sitter.js');
	const library = await importAMDNodeModule<TreeSitter>(script, '');
	await library.Parser.init({ locateFile: () => resolveAmdNodeModulePath(packageName, 'wasm/tree-sitter.wasm') });
	return library;
}

let runtime: Promise<TreeSitter> | undefined;
const languages = new Map<Grammar, Promise<SyntaxLanguage | undefined>>();

async function load(grammar: Grammar, timeout: AbortSignal): Promise<SyntaxLanguage> {
	const library = await (runtime ??= initialize());
	timeout.throwIfAborted();
	const name = 'tree-sitter-' + grammar + '.wasm';
	let source: string | Uint8Array;
	if (node) {
		source = URI.parse(new URL(name, import.meta.resolve(packageName)).href).fsPath;
	} else {
		const response = await fetch(resolveAmdNodeModulePath(packageName, 'wasm/' + name), { signal: timeout, redirect: 'error', credentials: 'omit' });
		if (!response.ok) { throw new Error('Tree-sitter grammar unavailable'); }
		source = new Uint8Array(await response.arrayBuffer());
	}
	timeout.throwIfAborted();
	return { Parser: library.Parser, language: await library.Language.load(source) };
}

function getLanguage(grammar: Grammar): Promise<SyntaxLanguage | undefined> {
	let pending = languages.get(grammar);
	if (!pending) {
		// A missing package should cost one attempt per grammar, not one failed
		// load per source file. Individual callers can cancel without affecting
		// other roots waiting for the same, bounded initialization.
		const timeout = AbortSignal.timeout(10000);
		pending = abortable(load(grammar, timeout), timeout).catch(() => undefined);
		languages.set(grammar, pending);
	}
	return pending;
}

/** Return undefined for the existing chunkFile fallback. Cancellation propagates. */
export async function syntaxChunkFile(filePath: string, content: string, languageId: string, signal: AbortSignal): Promise<ChunkedCode[] | undefined> {
	signal.throwIfAborted();
	const grammar = grammars.get(languageId);
	if (!grammar || !content || content.length > 100 * 1024 || content.includes('\0')) { return undefined; }
	const loaded = await abortable(getLanguage(grammar), signal);
	signal.throwIfAborted();
	if (!loaded) { return undefined; }

	try {
		const parser = new loaded.Parser();
		try {
			parser.setLanguage(loaded.language);
			const deadline = performance.now() + 50;
			const tree = parser.parse(content, null, { progressCallback: () => signal.aborted || performance.now() >= deadline });
			try {
				signal.throwIfAborted();
				// A host may deschedule a renderer just after parse returns.
				// Only the in-parse progress check can cancel work. A complete
				// tree is still valid after yielding to a busy host.
				if (!tree) { return undefined; }
				return syntaxChunks(filePath, content, languageId, tree.rootNode);
			} finally {
				tree?.delete();
			}
		} finally {
			parser.delete();
		}
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}
