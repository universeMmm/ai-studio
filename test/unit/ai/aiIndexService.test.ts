/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile, stat, realpath, rename, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { Disposable, DisposableStore, type IDisposable } from '../../../src/vs/base/common/lifecycle.js';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { AIIndexService } from '../../../src/vs/platform/ai/browser/aiIndexService.js';
import type { IAIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IndexEmbeddingRoute } from '../../../src/vs/platform/ai/common/indexEmbedding.js';
import { type IWorkspaceContextService, type IWorkspaceFoldersChangeEvent, WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { FileChangesEvent, FileChangeType, FileOperationError, FileOperationResult, FileSystemProviderCapabilities as Capability, FileType, type IFileChange, type IFileService, type IFileSystemProvider } from '../../../src/vs/platform/files/common/files.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { ConfigurationTarget, type IConfigurationChangeEvent } from '../../../src/vs/platform/configuration/common/configuration.js';
import type { AIStudioIpcRenderer } from '../../../src/vs/platform/ai/common/desktopIpc.js';

suite('AIIndexService', () => {
	let temp: string, first: string, second: string;
	let index: AIIndexService;
	let configuration: TestConfigurationService;
	let events: Emitter<FileChangesEvent>;
	let folders: Emitter<IWorkspaceFoldersChangeEvent>;
	let roots: string[];
	let watchers: number;
	let reads: number;
	const stats: string[] = [];
	const files = {
		readFile: async (uri: URI) => { reads++; return { value: VSBuffer.wrap(await readFile(uri.fsPath)) }; },
		stat: async (uri: URI) => {
			stats.push(uri.fsPath);
			try { const info = await stat(uri.fsPath); return { mtime: info.mtimeMs, size: info.size, isFile: info.isFile(), isSymbolicLink: false }; }
			catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { throw new FileOperationError('Missing', FileOperationResult.FILE_NOT_FOUND); } throw error; }
		},
		realpath: async (uri: URI) => URI.file(await realpath(uri.fsPath)),
		watch: () => { watchers++; return { dispose: () => { watchers--; } }; },
		get onDidFilesChange() { return events.event; },
	} as unknown as IFileService;

	setup(async () => {
		temp = URI.file(await mkdtemp(join(tmpdir(), 'ai-studio-index-'))).fsPath;
		first = join(temp, 'first'); second = join(temp, 'second'); roots = [first, second];
		await Promise.all([mkdir(first), mkdir(second)]);
		await Promise.all([writeFile(join(first, 'same.ts'), 'SHARED first'), writeFile(join(second, 'same.ts'), 'SHARED second')]);
		configuration = new TestConfigurationService({ 'ai.index.requestInterval': 0 });
		events = new Emitter(); folders = new Emitter(); watchers = 0; reads = 0; stats.length = 0;
	});
	teardown(async () => {
		index?.dispose(); events.dispose(); folders.dispose(); configuration.onDidChangeConfigurationEmitter.dispose();
		assert.equal(watchers, 0);
		await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	async function until(condition: () => boolean): Promise<void> {
		const deadline = Date.now() + 10000;
		while (!condition()) { assert.ok(Date.now() < deadline, 'condition timed out: ' + JSON.stringify(index?.stats)); await new Promise(resolve => setTimeout(resolve, 10)); }
	}
	async function set(key: string, value: unknown, root?: URI): Promise<void> {
		await configuration.setUserConfiguration(key, value, root);
		configuration.onDidChangeConfigurationEmitter.fire({
			source: ConfigurationTarget.USER_LOCAL, change: { keys: [key], overrides: [] },
			affectedKeys: new Set([key]), affectsConfiguration: section => key === section || key.startsWith(section + '.'),
		});
	}
	function change(path: string, type = FileChangeType.UPDATED): void { events.fire(new FileChangesEvent([{ resource: URI.file(path), type }], false)); }
	async function start(embed: IAIModelService['embed'], wait = true): Promise<void> {
		const workspace = { getWorkspace: () => ({ folders: roots.map(root => ({ uri: URI.file(root) })) }), onDidChangeWorkspaceFolders: folders.event } as unknown as IWorkspaceContextService;
		index = new AIIndexService(files, new NullLogService(), workspace, { embed } as IAIModelService, configuration, upcastPartial({}), upcastPartial({}));
		if (wait) { await until(() => index.isReady || !index.stats.enabled); }
	}
	const vectors = async (texts: string[]) => texts.map(text => text.includes('first') ? [1, 0] : [0, 1]);
	const jsWithSource = { '**/*.js': { when: '$(basename).ts' } };
	function indexedFiles(root: string): string[] {
		return [...(index['indexes'].get(root)?.builder.getStore()?.filePaths ?? [])].sort();
	}

	test('switching syntax versions rebuilds only supported languages and keeps incomplete sources searchable', async () => {
		roots = [first];
		const ts = join(first, 'same.ts'), py = join(first, 'keep.py'), js = join(first, 'broken.js');
		const lines = ['export class Parser {', '  run() {', '    return "你好";', '  }', '}'];
		await writeFile(ts, lines.join('\n'));
		await writeFile(py, 'PY_UNCHANGED');
		await writeFile(js, 'function interrupted( {\n  return "INCOMPLETE";');
		const seen: string[] = [];
		await start(async texts => {
			seen.push(...texts);
			return texts.map(text => text.startsWith('  run()') || text === 'FIND_METHOD' ? [1, 0] : [0, 1]);
		});
		const store = index['indexes'].get(first)!.builder.getStore()!;
		assert.strictEqual(store.getMetadata(ts)?.chunkVersion, undefined);
		assert.strictEqual(store.getChunks(ts).length, 1);
		seen.length = 0;
		await set('ai.index.syntaxChunks', true);
		await until(() => index.isReady && index.stats.state === 'idle');
		assert.ok(store.getMetadata(ts)?.chunkVersion);
		assert.ok(!store.getMetadata(ts)?.syntaxFallback);
		assert.strictEqual(store.getMetadata(js)?.syntaxFallback, true);
		assert.strictEqual(store.getMetadata(py)?.chunkVersion, undefined);
		assert.ok(!seen.includes('PY_UNCHANGED'));
		const [hit] = await index.search('FIND_METHOD', 1);
		assert.deepEqual([hit.startLine, hit.endLine, hit.content], [2, 4, lines.slice(1, 4).join('\n')]);
		assert.ok((await index.search('INCOMPLETE', 10)).some(match => match.filePath === 'broken.js'));
		seen.length = 0;
		await index.reindex();
		assert.equal(seen.length, 0);
		await set('ai.index.syntaxChunks', false);
		await until(() => index.isReady && index.stats.state === 'idle');
		assert.strictEqual(store.getMetadata(ts)?.chunkVersion, undefined);
		assert.strictEqual(store.getChunks(ts).length, 1);
		assert.ok(seen.includes(lines.join('\n')) && !seen.includes('PY_UNCHANGED'));
	});

	const routesKey = 'ai.index.embeddingRoutes';
	const typescript: IndexEmbeddingRoute = { provider: 'openai', endpoint: 'https://example.invalid/v1', model: 'ts', dimensions: 2 };
	const python: IndexEmbeddingRoute = { provider: 'extension', endpoint: 'ai.fixture.provider.chat/local', model: 'py', dimensions: 3 };
	const routedVectors = (texts: string[], route?: IndexEmbeddingRoute) => texts.map(() => route?.dimensions === 3 ? [0, 0, 1] : [1, 0]);

	test('separates language batches and embeds each query once per model across roots', async () => {
		await set(routesKey, { typescript, python });
		await writeFile(join(first, 'same.py'), 'PY first');
		await writeFile(join(second, 'same.py'), 'PY second');
		const calls: { texts: string[]; route?: IndexEmbeddingRoute }[] = [];
		await start(async (texts, _signal, route) => {
			calls.push({ texts, route });
			return routedVectors(texts, route);
		});
		assert.equal(index.stats.totalChunks, 4);
		assert.deepEqual(calls.flatMap(call => call.texts).sort(), ['PY first', 'PY second', 'SHARED first', 'SHARED second']);
		for (const call of calls) {
			for (const text of call.texts) { assert.deepEqual(call.route, text.startsWith('PY') ? python : typescript); }
		}
		calls.length = 0;
		const hits = await index.search('MEANING_ONLY', 10);
		assert.deepEqual(hits.map(hit => hit.filePath).sort(), roots.flatMap(root => [join(root, 'same.py'), join(root, 'same.ts')]).sort());
		assert.deepEqual(calls.map(call => call.route?.model).sort(), ['py', 'ts']);
		for (const call of calls) { assert.deepEqual(call.texts, ['MEANING_ONLY']); }
	});

	test('a model stops receiving queries after removing or emptying its last matching file', async () => {
		roots = [first];
		const file = join(first, 'last.py');
		await set(routesKey, { typescript, python });
		await writeFile(file, 'python content');
		const calls: string[] = [];
		await start(async (texts, _signal, route) => {
			if (texts.includes('QUERY')) { calls.push(route?.model ?? 'default'); }
			return routedVectors(texts, route);
		});
		await index.search('QUERY', 3);
		assert.deepEqual(calls.splice(0).sort(), ['py', 'ts']);
		await writeFile(file, '');
		await index.indexFile(file);
		await index.search('QUERY', 3);
		assert.deepEqual(calls.splice(0), ['ts']);
		await writeFile(file, 'restored python');
		await index.indexFile(file);
		await index.search('QUERY', 3);
		assert.deepEqual(calls.splice(0).sort(), ['py', 'ts']);
		await rm(file);
		await index.removeFile(file);
		await index.search('QUERY', 3);
		assert.deepEqual(calls, ['ts']);
	});

	test('module extensions and files in a dotted directory select their declared language', async () => {
		roots = [first];
		const dir = join(first, 'release.1');
		await mkdir(dir);
		const files = ['README', 'a.mts', 'b.cts', 'a.mjs', 'b.cjs'];
		await Promise.all(files.map(name => writeFile(join(dir, name), name)));
		await set(routesKey, { typescript, plaintext: { ...typescript, model: 'plain' }, javascript: { ...typescript, model: 'js' } });
		const targets = new Map<string, string | undefined>();
		await start(async (texts, _signal, route) => {
			for (const text of texts) { targets.set(text, route?.model); }
			return routedVectors(texts, route);
		});
		assert.deepEqual(files.map(name => targets.get(name)), ['plain', 'ts', 'ts', 'js', 'js']);
	});

	test('never compares equal-length vectors from distinct models', async () => {
		roots = [first];
		await set(routesKey, { typescript, python: { ...python, dimensions: 2 } });
		await writeFile(join(first, 'same.py'), 'PYTHON');
		await writeFile(join(first, 'decoy.ts'), 'DECOY_TS');
		await writeFile(join(first, 'decoy.py'), 'DECOY_PY');
		await start(async (texts, _signal, route) => texts.map(text => {
			const ts = route?.model === 'ts';
			if (text === 'MEANING_ONLY') { return ts ? [1, 0] : [0, 1]; }
			// Each decoy would beat both real hits if compared to the other query.
			if (text.startsWith('DECOY')) { return ts ? [0, 1] : [1, 0]; }
			return ts ? [3, 1] : [1, 3];
		}));
		assert.deepEqual((await index.search('MEANING_ONLY', 2)).map(hit => hit.filePath).sort(), ['same.py', 'same.ts']);
	});

	test('changing model, endpoint or dimension, removing and restoring a route only re-embeds that language', async () => {
		roots = [first];
		await set(routesKey, { typescript, python });
		await writeFile(join(first, 'same.py'), 'PYTHON');
		const calls: { texts: string[]; route?: IndexEmbeddingRoute }[] = [];
		await start(async (texts, _signal, route) => {
			calls.push({ texts, route });
			return routedVectors(texts, route);
		});
		const model = { ...python, model: 'py-next' };
		const endpoint = { ...model, endpoint: 'ai.fixture.provider.chat/alternate' };
		for (const next of [model, endpoint, { ...endpoint, dimensions: 2 }, undefined, python]) {
			calls.length = 0;
			await set(routesKey, next ? { typescript, python: next } : { typescript });
			await until(() => calls.length > 0 && index.isReady && index.stats.state === 'idle');
			assert.deepEqual(calls, [{ texts: ['PYTHON'], route: next }]);
			assert.deepEqual((await index.search('MEANING_ONLY', 5)).map(hit => hit.filePath).sort(), ['same.py', 'same.ts']);
			assert.deepEqual(calls.slice(1).map(call => call.route?.model ?? 'default').sort(), [next?.model ?? 'default', 'ts'].sort());
		}
		calls.length = 0;
		await index.reindex();
		assert.equal(calls.length, 0);
	});

	test('an offline Python provider keeps keyword hits and TypeScript ranking, then retries only missing documents', async () => {
		roots = [first];
		await set(routesKey, { typescript, python });
		await writeFile(join(first, 'a.py'), 'PYTHON_MARKER');
		let offline = true;
		const documents: string[] = [];
		await start(async (texts, _signal, route) => {
			documents.push(...texts.filter(text => text === 'SHARED first' || text === 'PYTHON_MARKER'));
			if (offline && route?.model === 'py') { throw new Error('Fixture unavailable'); }
			return routedVectors(texts, route);
		});
		assert.equal(index.stats.state, 'idle');
		assert.deepEqual(index.stats.unavailableLanguages, ['python']);
		assert.deepEqual(documents.sort(), ['PYTHON_MARKER', 'SHARED first']);
		assert.deepEqual((await index.search('MEANING_ONLY', 5)).map(hit => hit.filePath), ['same.ts']);
		assert.ok((await index.search('PYTHON_MARKER', 5)).some(hit => hit.filePath === 'a.py' && hit.content === 'PYTHON_MARKER'));
		offline = false;
		documents.length = 0;
		await index.reindex();
		assert.deepEqual(documents, ['PYTHON_MARKER']);
		assert.deepEqual(index.stats.unavailableLanguages ?? [], []);
		assert.deepEqual((await index.search('MEANING_ONLY', 5)).map(hit => hit.filePath).sort(), ['a.py', 'same.ts']);
		offline = true;
		assert.deepEqual((await index.search('MEANING_ONLY', 5)).map(hit => hit.filePath), ['same.ts']);
		assert.equal(index.stats.totalChunks, 2, 'a failed query must not discard committed vectors');
	});

	test('a dimension mismatch during model replacement preserves the old partition for rollback without ranking it', async () => {
		roots = [first];
		await set(routesKey, { typescript, python });
		await writeFile(join(first, 'same.py'), 'PYTHON');
		const documents: string[] = [];
		await start(async (texts, _signal, route) => {
			documents.push(...texts);
			if (route?.model === 'wrong-size') { return texts.map(() => [0, 1]); }
			return routedVectors(texts, route);
		});
		documents.length = 0;
		await set(routesKey, { typescript, python: { ...python, model: 'wrong-size' } });
		await until(() => index.stats.state === 'idle' && !!index.stats.unavailableLanguages?.includes('python'));
		assert.deepEqual(documents, ['PYTHON']);
		assert.equal(index.stats.totalChunks, 2);
		assert.deepEqual((await index.search('MEANING_ONLY', 5)).map(hit => hit.filePath), ['same.ts']);
		assert.ok((await index.search('PYTHON', 5)).some(hit => hit.filePath === 'same.py'));
		documents.length = 0;
		await set(routesKey, { typescript, python });
		await until(() => index.isReady && index.stats.state === 'idle' && !index.stats.unavailableLanguages?.length);
		assert.equal(documents.length, 0);
		assert.deepEqual((await index.search('MEANING_ONLY', 5)).map(hit => hit.filePath).sort(), ['same.py', 'same.ts']);
	});

	test('cancelling a routed query aborts the pending provider without marking its language unavailable', async () => {
		roots = [first];
		await set(routesKey, { typescript, python });
		await writeFile(join(first, 'same.py'), 'PYTHON');
		const late = new DeferredPromise<void>();
		let pending: AbortSignal | undefined;
		await start(async (texts, signal, route) => {
			if (texts[0] === 'CANCEL_THIS' && route?.model === 'py') { pending = signal; await late.p; }
			return routedVectors(texts, route);
		});
		const controller = new AbortController();
		const rejected = assert.rejects(index.search('CANCEL_THIS', 5, controller.signal), { name: 'AbortError' });
		try {
			await until(() => !!pending);
			controller.abort();
			await rejected;
			assert.ok(pending!.aborted);
		} finally { await late.complete(); }
		assert.deepEqual(index.stats.unavailableLanguages ?? [], []);
		assert.deepEqual((await index.search('AFTER_CANCEL', 5)).map(hit => hit.filePath).sort(), ['same.py', 'same.ts']);
	});

	test('sibling watcher reconciles only the affected directories across add, rename and delete', async () => {
		await set('files.exclude', jsWithSource);
		await set('ai.index.include', ['**/*.js']);
		const src = join(first, 'src'), other = join(first, 'other');
		await Promise.all([mkdir(src), mkdir(other)]);
		const generated = join(src, 'lib.gen.js'), renamed = join(other, 'renamed.js'), unaffected = join(second, 'lib.gen.js');
		const source = join(src, 'lib.gen.ts'), moved = join(other, 'renamed.ts');
		await writeFile(generated, 'GENERATED first'); await writeFile(renamed, 'RENAMED first'); await writeFile(unaffected, 'GENERATED second');
		await writeFile(join(other, 'lib.gen.js'), 'NEIGHBOR first');
		const inputs: string[] = [];
		await start(async texts => { inputs.push(...texts); return vectors(texts); });
		assert.equal(index.stats.totalFiles, 4);
		const initialReads = reads;
		inputs.length = 0; stats.length = 0;
		await writeFile(source, 'source'); change(source, FileChangeType.ADDED);
		// During the debounce the old vector must not leak into a live query.
		assert.deepEqual((await index.search('GENERATED', 10)).map(hit => hit.filePath), [unaffected]);
		await until(() => index.stats.totalFiles === 3 && index.stats.state === 'idle');
		assert.deepEqual(indexedFiles(first), [join(other, 'lib.gen.js'), renamed]);
		assert.deepEqual(inputs, []); assert.equal(reads, initialReads);
		assert.deepEqual(stats, [source]);
		await rename(source, moved); change(source, FileChangeType.DELETED); change(moved, FileChangeType.ADDED);
		await until(() => indexedFiles(first).includes(generated) && index.stats.state === 'idle');
		assert.deepEqual(indexedFiles(first), [join(other, 'lib.gen.js'), generated]);
		assert.deepEqual(inputs, ['GENERATED first']);
		await unlink(moved); change(moved, FileChangeType.DELETED);
		await until(() => index.stats.totalFiles === 4 && index.stats.state === 'idle');
		assert.deepEqual(inputs, ['GENERATED first', 'RENAMED first']);
		assert.equal(reads, initialReads + 2);
		assert.deepEqual(indexedFiles(second), [unaffected]);
		await index.reindex();
		assert.equal(inputs.length, 2);
	});

	test('a sibling added while a query embedding is pending invalidates both keyword and vector hits', async () => {
		roots = [first];
		await set('ai.index.include', ['**/*.js']);
		await set('files.exclude', jsWithSource);
		await writeFile(join(first, 'generated.js'), 'PENDING_QUERY first');
		const started = new DeferredPromise<void>(), resume = new DeferredPromise<void>();
		await start(async texts => {
			if (texts[0] === 'PENDING_QUERY') { await started.complete(); await resume.p; }
			return vectors(texts);
		});
		const query = index.search('PENDING_QUERY', 5);
		await started.p;
		const sibling = join(first, 'generated.ts');
		await writeFile(sibling, 'source'); change(sibling, FileChangeType.ADDED);
		await resume.complete();
		assert.deepEqual(await query, []);
	});

	test('sibling rules cover initial enumeration, semantic and live search with limits and ignored sources', async () => {
		roots = [first];
		await mkdir(join(first, '.git')); await writeFile(join(first, '.gitignore'), 'ignored.ts\n');
		await writeFile(join(first, 'ignored.ts'), 'not included');
		for (const name of ['same.js', 'ignored.js', 'visible.js']) { await writeFile(join(first, name), 'FIXTURE ' + name); }
		await set('ai.index.maxFiles', 1); await set('ai.index.include', ['**/*.js']);
		await set('search.exclude', jsWithSource);
		const inputs: string[] = [];
		await start(async texts => { inputs.push(...texts); return vectors(texts); });
		assert.deepEqual(inputs, ['FIXTURE ignored.js']);
		assert.equal(index.stats.limited, true);
		assert.deepEqual((await index.search('nonmatching', 10)).map(hit => hit.filePath), ['ignored.js']);
		assert.deepEqual((await index.search('FIXTURE', 10)).map(hit => hit.filePath).sort(), ['ignored.js', 'visible.js']);
		await set('ai.index.enabled', false);
		assert.deepEqual((await index.search('FIXTURE', 10)).map(hit => hit.filePath).sort(), ['ignored.js', 'visible.js']);
		await unlink(join(first, 'same.ts'));
		assert.deepEqual((await index.search('FIXTURE', 10)).map(hit => hit.filePath).sort(), ['ignored.js', 'same.js', 'visible.js']);
	});

	test('current per-root rules take precedence over restored vectors and search overrides can disable them', async () => {
		const file = join(first, 'same.js'), other = join(second, 'same.js');
		await writeFile(file, 'CACHED first'); await writeFile(other, 'CACHED second');
		await set('files.exclude', jsWithSource, URI.file(first));
		await set('search.exclude', { '**/*.js': false }, URI.file(first));
		await start(vectors);
		assert.ok(indexedFiles(first).includes(file));
		await set('search.exclude', jsWithSource, URI.file(first));
		await until(() => index.isReady);
		assert.deepEqual(indexedFiles(first), [join(first, 'same.ts')]);
		assert.ok(indexedFiles(second).includes(other));
		assert.ok(!(await index.search('CACHED', 10)).some(hit => hit.filePath === file));
		assert.ok(!(await index.search('unrelated', 10)).some(hit => hit.filePath === file));
		const source = join(first, 'same.ts');
		await unlink(source); await index.removeFile(source);
		assert.deepEqual(indexedFiles(first), [file]);
		index.dispose();
		await writeFile(source, 'changed while closed');
		const inputs: string[] = [];
		await start(async texts => { inputs.push(...texts); return vectors(texts); });
		assert.deepEqual(indexedFiles(first), [source]);
		assert.ok(!inputs.includes('CACHED first'));
		await set('search.exclude', { '**/*.js': false }, URI.file(first));
		await until(() => index.isReady);
		assert.ok(indexedFiles(first).includes(file));
	});

	test('when clauses can hide directories, and direct file updates restore them', async () => {
		roots = [first];
		const directory = join(first, 'generated'), file = join(directory, 'child.js'), sentinel = join(first, 'hide.flag');
		await mkdir(directory); await writeFile(file, 'HIDDEN'); await writeFile(sentinel, 'flag');
		await set('files.exclude', { '**/generated/**': { when: 'hide.flag' } });
		await set('ai.index.include', ['**/*.js']); await start(vectors);
		assert.deepEqual(indexedFiles(first), []);
		await unlink(sentinel); await index.removeFile(sentinel);
		assert.deepEqual(indexedFiles(first), [file]);
		await writeFile(sentinel, 'flag'); await index.indexFile(sentinel);
		assert.deepEqual(indexedFiles(first), []);
		assert.deepEqual(await index.search('HIDDEN', 5), []);
	});

	test('absolute sibling globs only apply to the addressed root, including a trailing root separator', async () => {
		roots = [join(first, '/'), second];
		await set('files.exclude', { [join(first, '*.js').replace(/\\/g, '/')]: { when: '$(basename).ts' } });
		await set('ai.index.include', ['**/*.js']);
		for (const directory of [first, second]) { await writeFile(join(directory, 'same.js'), 'GENERATED'); }
		await start(vectors);
		assert.equal(index.stats.state, 'idle');
		assert.deepEqual((await index.search('GENERATED', 5)).map(hit => hit.filePath), [join(second, 'same.js')]);
	});

	test('complete keyword snapshots avoid disk scans and watcher changes use live fallback', async () => {
		roots = [first];
		await writeFile(join(first, 'same.ts'), '// HEADER_ONLY\nexport function first() {}');
		await start(vectors);
		const globals = globalThis as typeof globalThis & { vscode?: { ipcRenderer?: AIStudioIpcRenderer } };
		const previous = globals.vscode; let diskSearches = 0;
		try {
			globals.vscode = { ipcRenderer: { invoke: async <T>() => { diskSearches++; return { exitCode: 0, stdout: './same.ts:1:// UPDATED_HEADER\n', stderr: '' } as T; } } };
			assert.ok((await index.search('HEADER_ONLY', 5)).some(hit => hit.startLine === 1 && hit.content === '// HEADER_ONLY'));
			assert.equal(diskSearches, 0);
			await writeFile(join(first, 'same.ts'), '// UPDATED_HEADER\nexport function first() {}');
			change(join(first, 'same.ts'));
			assert.ok((await index.search('UPDATED_HEADER', 5)).some(hit => hit.content === '// UPDATED_HEADER'));
			assert.equal(diskSearches, 1);
		} finally { globals.vscode = previous; }
		await index.reindex();
		assert.ok((await index.search('UPDATED_HEADER', 5)).some(hit => hit.content === '// UPDATED_HEADER'));
	});

	test('file-limited indexes still find keywords in files outside the vector snapshot', async () => {
		roots = [first];
		await writeFile(join(first, 'z.ts'), 'ONLY_UNINDEXED');
		await set('ai.index.maxFiles', 1); await start(vectors);
		assert.equal(index.stats.limited, true);
		assert.ok((await index.search('ONLY_UNINDEXED', 5)).some(hit => hit.filePath === 'z.ts' && hit.content === 'ONLY_UNINDEXED'));
	});

	test('oversized files keep the live keyword fallback', async () => {
		roots = [first];
		await writeFile(join(first, 'large.ts'), 'padding\n'.repeat(20000) + 'ONLY_OVERSIZED\n');
		await start(vectors);
		assert.equal(index.stats.totalChunks, 1);
		assert.ok((await index.search('ONLY_OVERSIZED', 5)).some(hit => hit.filePath === 'large.ts' && hit.content === 'ONLY_OVERSIZED'));
	});

	test('live keyword hits preserve whitespace and line numbers across CRLF and LF', async () => {
		roots = [first];
		const long = '\tMARKER:' + '甲'.repeat(8100) + '🙂 \t';
		const short = '  MARKER short  ';
		await writeFile(join(first, 'same.ts'), 'first\r\n' + long + '\r\n\n' + short + '\n');
		await set('ai.index.enabled', false);
		await start(vectors);
		const hits = await index.search('MARKER', 5, undefined, first, 'local');
		assert.deepEqual(hits.map(hit => [hit.filePath, hit.startLine, hit.endLine, hit.content]), [
			['same.ts', 2, 2, long], ['same.ts', 4, 4, short],
		]);
	});

	test('legacy fingerprints acquire complete text without requesting new embeddings', async () => {
		roots = [first]; let requests = 0;
		await start(async texts => { requests++; return vectors(texts); });
		const store = index['indexes'].get(first)?.builder.getStore();
		assert.ok(store, 'the workspace index was initialized');
		const file = join(first, 'same.ts'), originalRequests = requests;
		const original = store.getMetadata(file);
		assert.ok(original, 'the file was indexed before removing its cached text');
		await store.replaceFile(file, store.getChunks(file), { ...original, text: undefined });
		assert.equal(await store.searchKeywords(['SHARED'], 5), undefined);
		await index.reindex();
		assert.equal(requests, originalRequests);
		assert.equal(store.getMetadata(file)?.text, 'SHARED first');
		const hits = await store.searchKeywords(['SHARED'], 5);
		assert.ok(hits, 'the rebuilt snapshot can answer keyword queries');
		assert.equal(hits.length, 1);
	});

	test('keyword fallback respects root-anchored includes for native path separators', async () => {
		roots = [first];
		await set('ai.index.enabled', false); await set('ai.index.include', ['same.ts']);
		await start(vectors);
		assert.deepEqual((await index.search('SHARED', 5)).map(hit => hit.filePath), ['same.ts']);
		// Exercise ripgrep's Windows spelling even when this test runs on Unix.
		const globals = globalThis as typeof globalThis & { vscode?: { ipcRenderer?: AIStudioIpcRenderer } };
		const previous = globals.vscode;
		try {
			globals.vscode = { ipcRenderer: { invoke: async <T>() => ({ exitCode: 0, stdout: '.\\same.ts:1:SHARED first\n', stderr: '' }) as T } };
			assert.equal((await index.search('SHARED', 5)).length, 1);
		} finally { globals.vscode = previous; }
	});

	test('caller cancellation reaches query embeddings and rejects the hybrid search', async () => {
		let searching = false; let requestSignal: AbortSignal | undefined;
		await start(async (texts, signal) => {
			if (searching) { requestSignal = signal; return new Promise(() => { }); }
			return vectors(texts);
		});
		searching = true;
		const controller = new AbortController();
		const pending = index.search('query', 5, controller.signal);
		const rejected = assert.rejects(pending, { name: 'AbortError' });
		await until(() => !!requestSignal); controller.abort();
		await rejected; assert.ok(requestSignal!.aborted);
	});

	test('keyword search distinguishes roots when embeddings are unavailable', async () => {
		await start(async () => []);
		assert.equal(index.stats.state, 'error');
		assert.deepEqual((await index.search('SHARED', 5)).map(hit => hit.filePath).sort(), [join(first, 'same.ts'), join(second, 'same.ts')]);
	});
	test('project scope limits keyword and semantic retrieval before ranking and refuses a stale root', async () => {
		await start(vectors);
		assert.deepEqual((await index.search('SHARED', 5, undefined, second)).map(hit => hit.filePath), [join(second, 'same.ts')]);
		assert.deepEqual((await index.search('unrelated', 1, undefined, first)).map(hit => hit.filePath), [join(first, 'same.ts')]);
		assert.deepEqual(await index.search('SHARED', 5, undefined, join(second, 'missing')), []);
	});
	test('semantic search replaces and removes files in the owning root', async () => {
		await start(vectors);
		assert.equal(index.stats.totalChunks, 2);
		const updated = join(second, 'same.ts');
		await writeFile(updated, 'updated second document'); await index.indexFile(updated);
		const result = await index.search('unrelated', 1);
		assert.equal(result[0].filePath, updated); assert.equal(result[0].content, 'updated second document');
		await unlink(updated); await index.removeFile(updated);
		assert.equal(index.stats.totalChunks, 1);
		await unlink(join(first, 'same.ts')); await index.reindex();
		assert.equal(index.stats.totalFiles, 0); assert.deepEqual(await index.search('unrelated', 5), []);
	});
	test('unchanged scans skip reads and API calls; touch-only updates skip embeddings', async () => {
		let requests = 0;
		await start(async texts => { requests++; return vectors(texts); });
		const originalRequests = requests, originalReads = reads;
		await index.reindex();
		assert.equal(requests, originalRequests); assert.equal(reads, originalReads);
		const file = join(first, 'same.ts');
		await utimes(file, new Date(), new Date(Date.now() + 2000));
		await index.reindex();
		assert.equal(requests, originalRequests); assert.equal(reads, originalReads + 1);
	});
	test('file watcher coalesces saves and handles creation, rename and directory deletion', async () => {
		let requests = 0;
		await start(async texts => { requests++; return vectors(texts); });
		assert.equal(watchers, 2);
		const file = join(first, 'same.ts');
		await writeFile(file, 'changed first');
		const initial = requests;
		for (let i = 0; i < 50; i++) { change(file); }
		await until(() => requests === initial + 1 && index.stats.state === 'idle');
		await mkdir(join(first, 'folder')); const added = join(first, 'folder', 'new.ts');
		await writeFile(added, 'new first'); change(join(first, 'folder'), FileChangeType.ADDED);
		await until(() => index.stats.totalFiles === 3);
		const renamed = join(first, 'folder', 'renamed.ts');
		await rename(added, renamed); change(added, FileChangeType.DELETED); change(renamed, FileChangeType.ADDED);
		await until(() => requests >= initial + 3 && index.stats.state === 'idle');
		assert.ok(!(await index.search('unrelated', 10)).some(hit => hit.filePath === added));
		await rm(join(first, 'folder'), { recursive: true }); change(join(first, 'folder'), FileChangeType.DELETED);
		await until(() => index.stats.totalFiles === 2);
	});
	test('disabled indexing starts no watcher, reads or embedding; live toggles resume and stop it', async () => {
		let calls = 0;
		await set('ai.index.enabled', false);
		await start(async texts => { calls++; return vectors(texts); });
		await index.reindex(); change(join(first, 'same.ts'));
		assert.equal(watchers, 0); assert.equal(reads, 0); assert.equal(calls, 0);
		assert.equal((await index.search('SHARED', 5)).length, 2);
		await set('ai.index.enabled', true); await until(() => index.isReady);
		assert.equal(index.stats.totalFiles, 2); assert.equal(watchers, 2);
		await set('ai.index.enabled', false); assert.equal(watchers, 0); assert.equal(index.stats.state, 'disabled');
	});
	test('cancellation aborts in-flight embeddings, prevents commits and resumes; queued changes stay paused', async () => {
		let activeSignal: AbortSignal | undefined; let calls = 0; let blocked = true;
		await start(async (texts, signal) => { calls++; activeSignal = signal; return blocked ? new Promise(() => { }) : vectors(texts); }, false);
		await until(() => !!activeSignal);
		index.cancel(); assert.ok(activeSignal!.aborted);
		change(join(first, 'same.ts')); await new Promise(resolve => setTimeout(resolve, 350));
		assert.equal(calls, 1); assert.equal(index.stats.totalChunks, 0); assert.equal(index.stats.state, 'cancelled');
		blocked = false; await index.reindex();
		assert.equal(index.stats.state, 'idle'); assert.equal(index.stats.totalFiles, 2);
	});
	test('disabling during a request aborts it and leaves no late commits', async () => {
		let signal: AbortSignal | undefined;
		await start(async (_texts, current) => { signal = current; return new Promise(() => { }); }, false);
		await until(() => !!signal); await set('ai.index.enabled', false);
		assert.ok(signal!.aborted); assert.equal(index.stats.totalFiles, 0); assert.equal(watchers, 0);
	});
	test('large workspace caps files, batches across files and spaces requests', async () => {
		roots = [first]; await unlink(join(first, 'same.ts'));
		await Promise.all(Array.from({ length: 120 }, (_, i) => writeFile(join(first, `file-${String(i).padStart(3, '0')}.ts`), `value ${i}`)));
		await set('ai.index.maxFiles', 100); await set('ai.index.batchSize', 16); await set('ai.index.requestInterval', 30);
		const calls: { at: number; size: number }[] = [];
		await start(async texts => { calls.push({ at: Date.now(), size: texts.length }); return vectors(texts); });
		assert.equal(index.stats.totalFiles, 100); assert.equal(index.stats.limited, true);
		assert.equal(index.stats.processed, 100); assert.equal(index.stats.total, 100);
		assert.equal(calls.length, 7); assert.ok(calls.every(call => call.size <= 16));
		assert.ok(calls.slice(1).every((call, i) => call.at - calls[i].at >= 25));
		await index.reindex(); assert.equal(calls.length, 7);
	});
	test('excludes ignored, configured and sensitive files and escaped symlinks', async () => {
		roots = [first];
		await mkdir(join(first, '.git'));
		await writeFile(join(first, '.gitignore'), 'ignored.ts\n');
		for (const name of ['ignored.ts', 'excluded.ts', 'search.ts', '.env', 'private-secret.ts', 'custom.ts', 'note.md']) { await writeFile(join(first, name), name); }
		await writeFile(join(temp, 'outside.ts'), 'outside'); await symlink(join(temp, 'outside.ts'), join(first, 'linked.ts'));
		await set('files.exclude', { '**/excluded.ts': true }); await set('search.exclude', { '**/search.ts': true });
		await set('ai.index.exclude', ['**/custom.ts']); await set('ai.index.include', ['**/*.ts']);
		const inputs: string[] = [];
		await start(async texts => { inputs.push(...texts); return vectors(texts); });
		assert.equal(index.stats.totalFiles, 1); assert.deepEqual(inputs, ['SHARED first']);
		change(join(first, 'linked.ts'), FileChangeType.ADDED); change(join(first, '.env'));
		await index.indexFile(join(first, 'ignored.ts')); assert.deepEqual(inputs, ['SHARED first']);
		await writeFile(join(first, '.gitignore'), 'same.ts\nignored.ts\n'); change(join(first, '.gitignore'));
		await until(() => index.stats.totalFiles === 0);
	});
	test('failed embedding preserves committed entries and retries changed content', async () => {
		let fail = false;
		await start(async texts => { if (fail) { throw new Error('API unavailable'); } return vectors(texts); });
		await writeFile(join(first, 'same.ts'), 'replacement first'); fail = true;
		await index.indexFile(join(first, 'same.ts'));
		assert.equal(index.stats.state, 'error'); assert.equal(index.stats.totalChunks, 2);
		fail = false; await index.reindex();
		assert.equal(index.stats.state, 'idle');
		assert.ok((await index.search('first', 5)).some(hit => hit.content === 'replacement first'));
	});
	test('workspace removal disposes its watcher and removes search results', async () => {
		await start(vectors);
		roots = [first];
		folders.fire({ added: [], removed: [new WorkspaceFolder({ uri: URI.file(second), name: 'second', index: 1 })], changed: [] });
		await until(() => index.isReady); assert.equal(watchers, 1); assert.equal(index.stats.totalFiles, 1);
		assert.ok((await index.search('SHARED', 5)).every(hit => hit.filePath === 'same.ts'));
	});
});

suite('AIIndexService provider-backed roots', () => {
	const first = URI.parse('studio-peer://host-a/workspace');
	const second = URI.parse('studio-peer://host-b/workspace');
	const virtual = URI.parse('studio-readonly://host-a/workspace');
	const other = URI.parse('studio-readonly://host-a/other');
	const child = (root: URI, name = 'same.ts') => URI.joinPath(root, name);
	let store: DisposableStore, files: FileService, index: AIIndexService, configuration: TestConfigurationService;
	let changes: Emitter<readonly IFileChange[]>, capabilities: Emitter<void>;
	let roots: URI[], readable: boolean, caseSensitive: boolean, blocked: DeferredPromise<void> | undefined;
	let registration: IDisposable;
	const data = new Map<string, string>();
	const offline = new Set<string>();
	const reads: string[] = [];
	const modelInputs: string[] = [];
	const put = (uri: URI, text: string) => data.set(uri.toString(), text);
	const status = (uri: URI) => index.stats.sources!.find(item => item.root.toString() === uri.toString())!;
	const hits = async (root: URI, text: string) => (await index.search(text, 10, undefined, root)).map(hit => hit.resource?.toString());
	const neverWrite = async () => assert.fail('a provider-backed index must be read-only');
	const provider = (readOnly: boolean): IFileSystemProvider => ({
		get capabilities() { return (readable ? Capability.FileReadWrite : 0) | (caseSensitive ? Capability.PathCaseSensitive : 0) | (readOnly ? Capability.Readonly : 0); },
		onDidChangeFile: changes.event, onDidChangeCapabilities: capabilities.event,
		watch: () => Disposable.None,
		mkdir: neverWrite, delete: neverWrite, rename: neverWrite, writeFile: neverWrite,
		readdir: async uri => {
			if (offline.has(uri.toString())) { throw new Error('disconnected'); }
			const prefix = uri.toString() + '/';
			const entries: [string, FileType][] = [];
			for (const key of data.keys()) {
				if (key.startsWith(prefix)) { entries.push([decodeURIComponent(key.slice(prefix.length)), FileType.File]); }
			}
			entries.push(['../escape.ts', FileType.File], ['alias.ts', FileType.File | FileType.SymbolicLink]);
			return entries;
		},
		stat: async uri => ({ type: FileType.File, size: data.get(uri.toString())!.length, mtime: 1, ctime: 1 }),
		readFile: async uri => {
			reads.push(uri.toString());
			if (blocked) { await blocked.p; }
			return VSBuffer.fromString(data.get(uri.toString())!).buffer;
		},
	});
	setup(() => {
		store = new DisposableStore(); files = store.add(new FileService(new NullLogService()));
		changes = store.add(new Emitter()); capabilities = store.add(new Emitter());
		configuration = new TestConfigurationService(); store.add(configuration.onDidChangeConfigurationEmitter);
		data.clear(); reads.length = 0; modelInputs.length = 0; offline.clear(); blocked = undefined; readable = true; caseSensitive = true;
		roots = [first, second, virtual, other];
		for (const [i, root] of roots.entries()) { put(child(root), 'header\nCONTENT_' + i); }
		registration = store.add(files.registerProvider(first.scheme, provider(false)));
		store.add(files.registerProvider(virtual.scheme, provider(true)));
	});
	teardown(() => {
		index?.dispose(); store.dispose();
		assert.deepEqual(modelInputs, [], 'provider text and keyword queries must not be sent to the model');
	});
	async function until(condition: () => boolean): Promise<void> {
		const deadline = Date.now() + 5000;
		while (!condition()) { assert.ok(Date.now() < deadline, JSON.stringify(index.stats)); await new Promise(resolve => setTimeout(resolve, 10)); }
	}
	async function start(remoteAuthority?: string): Promise<void> {
		const folders = store.add(new Emitter<IWorkspaceFoldersChangeEvent>());
		const workspace = { getWorkspace: () => ({ folders: roots.map(uri => ({ uri })) }), onDidChangeWorkspaceFolders: folders.event } as unknown as IWorkspaceContextService;
		const embed = async (texts: string[]): Promise<number[][]> => { modelInputs.push(...texts); return []; };
		const environment = upcastPartial<ConstructorParameters<typeof AIIndexService>[5]>({ remoteAuthority });
		index = new AIIndexService(files, new NullLogService(), workspace, { embed } as IAIModelService, configuration, environment, upcastPartial({}));
		await until(() => index.isReady);
	}
	test('the native remote channel never enumerates, watches or reads a foreign authority', async () => {
		const own = URI.parse('vscode-remote://host-a/workspace'), foreign = URI.parse('vscode-remote://host-b/workspace');
		roots = [own, foreign];
		put(child(own), 'CURRENT_HOST'); put(child(foreign), 'OTHER_HOST');
		const calls: string[] = [];
		const native = provider(false);
		store.add(files.registerProvider(own.scheme, {
			...native,
			watch: (resource, options) => { calls.push('watch ' + resource.authority); return native.watch(resource, options); },
			readdir: resource => { calls.push('list ' + resource.authority); return native.readdir(resource); },
		}));
		await start(own.authority);
		assert.equal(status(own).state, 'ready'); assert.equal(status(foreign).state, 'differentHost');
		assert.deepEqual(await hits(own, 'CURRENT_HOST'), [child(own).toString()]);
		assert.deepEqual(await hits(foreign, 'OTHER_HOST'), []);
		await index.reindex(foreign);
		assert.deepEqual(calls.sort(), ['list host-a', 'watch host-a']);
		assert.deepEqual(reads, [child(own).toString()]);
		index.dispose(); calls.length = 0; reads.length = 0;
		await start(); // A local window cannot resolve either native host.
		index.cancel(); await index.reindex();
		assert.equal(status(own).state, 'differentHost'); assert.equal(status(foreign).state, 'differentHost');
		assert.deepEqual(calls, []); assert.deepEqual(reads, []);
	});
	test('isolates schemes, authorities and directories without converting a provider URI to a local path', async () => {
		put(child(first, '.env'), 'HIDDEN'); put(child(first, 'private.key'), 'HIDDEN');
		put(child(first, 'same.js'), 'GENERATED'); put(child(first, 'excluded.ts'), 'HIDDEN');
		await configuration.setUserConfiguration('files.exclude', { '**/*.js': { when: '$(basename).ts' } });
		await configuration.setUserConfiguration('search.exclude', { '**/excluded.ts': true });
		await start();
		assert.equal(index.stats.totalFiles, 4); assert.equal(reads.length, 4);
		assert.equal(status(virtual).readOnly, true); assert.equal(status(virtual).receivedChanges, false);
		for (const [i, root] of roots.entries()) {
			assert.deepEqual(await hits(root, 'CONTENT_'), [child(root).toString()]);
			const [hit] = await index.search('CONTENT_' + i, 1);
			assert.equal(hit.resource?.toString(), child(root).toString()); assert.equal(hit.startLine, 2);
			assert.equal(hit.filePath, 'same.ts');
		}
		assert.deepEqual(await index.search('CONTENT_', 10, undefined, undefined, 'local'), []);
		assert.deepEqual(await index.search('CONTENT_', 10, undefined, first, 'local'), []);
		assert.deepEqual(await index.search('CONTENT_', 10, undefined, '/workspace'), []);
		assert.deepEqual(await index.search('HIDDEN GENERATED', 10), []);
	});
	test('preserves committed results on disconnect, refreshes one root, and confirms deletions', async () => {
		await start();
		const last = status(first).lastIndexedAt;
		offline.add(first.toString());
		await index.reindex(first);
		assert.equal(status(first).state, 'offline'); assert.equal(status(first).lastIndexedAt, last);
		assert.deepEqual(await hits(first, 'CONTENT_0'), [child(first).toString()]);
		put(child(second), 'CURRENT'); await index.reindex(second);
		assert.deepEqual(await hits(second, 'CURRENT'), [child(second).toString()]);
		assert.equal(status(first).state, 'offline');
		offline.clear(); data.delete(child(first).toString()); await index.reindex(first);
		assert.equal(status(first).state, 'ready'); assert.deepEqual(await hits(first, 'CONTENT_0'), []);
		assert.equal(index.stats.totalFiles, 3);
		put(child(virtual), 'MANUAL'); assert.deepEqual(await hits(virtual, 'MANUAL'), []);
		await index.reindex(virtual);
		assert.deepEqual(await hits(virtual, 'MANUAL'), [child(virtual).toString()]);
	});
	test('incremental changes reread only the target, with capability and exclude hot reload', async () => {
		const extra = child(first, 'extra.ts');
		put(extra, 'untouched'); await start(); reads.length = 0;
		put(child(first), 'UPDATED');
		changes.fire([{ type: FileChangeType.UPDATED, resource: child(first) }]);
		await until(() => status(first).receivedChanges && reads.length > 0 && status(first).state === 'ready');
		assert.deepEqual(reads, [child(first).toString()]);
		assert.deepEqual(await hits(first, 'UPDATED'), [child(first).toString()]);
		readable = false; capabilities.fire();
		await until(() => status(first).state === 'unsupported');
		readable = true; capabilities.fire();
		await until(() => status(first).state === 'ready');
		await configuration.setUserConfiguration('ai.index.exclude', ['**/extra.ts']);
		configuration.onDidChangeConfigurationEmitter.fire({ affectsConfiguration: (key: string): boolean => key === 'ai.index' } as IConfigurationChangeEvent);
		await until(() => index.isReady);
		assert.deepEqual(await hits(first, 'untouched'), []);
	});
	test('provider removal retains the snapshot, registration restores it and disable discards it', async () => {
		await start(); registration.dispose();
		assert.equal(status(first).state, 'offline');
		assert.equal(status(virtual).state, 'ready');
		assert.deepEqual(await hits(first, 'CONTENT_0'), [child(first).toString()]);
		put(child(first), 'AFTER_RECONNECT');
		store.add(files.registerProvider(first.scheme, provider(false)));
		await until(() => status(first).state === 'ready');
		assert.deepEqual(await hits(first, 'AFTER_RECONNECT'), [child(first).toString()]);
		await configuration.setUserConfiguration('ai.index.enabled', false);
		configuration.onDidChangeConfigurationEmitter.fire({ affectsConfiguration: (key: string): boolean => key === 'ai.index' } as IConfigurationChangeEvent);
		assert.deepEqual(index.stats.sources, []);
		assert.deepEqual(await hits(first, 'AFTER_RECONNECT'), []);
	});
	test('provider path casing governs watcher events and restricted roots are never read', async () => {
		caseSensitive = false;
		const unsafe = first.with({ query: 'untrusted=value' });
		roots = [first, unsafe];
		await start();
		assert.equal(status(unsafe).state, 'unsupported'); assert.deepEqual(reads, [child(first).toString()]);
		put(child(first), 'NEW_VALUE');
		changes.fire([{ type: FileChangeType.UPDATED, resource: first.with({ path: '/WORKSPACE/same.ts' }) }]);
		await until(() => status(first).state === 'ready' && reads.length === 2);
		assert.deepEqual(await hits(first, 'NEW_VALUE'), [child(first).toString()]);
		assert.deepEqual(await hits(unsafe, 'NEW_VALUE'), []);
	});
	test('cancelled reads cannot overwrite the last snapshot, even if the provider ignores cancellation', async () => {
		roots = [virtual]; await start(); reads.length = 0;
		blocked = new DeferredPromise<void>(); put(child(virtual), 'REPLACED');
		const refreshing = index.reindex(virtual);
		await until(() => reads.length > 0);
		index.cancel(); await refreshing;
		assert.equal(status(virtual).state, 'cancelled');
		await blocked.complete();
		assert.deepEqual(await hits(virtual, 'CONTENT_2'), [child(virtual).toString()]);
		await index.reindex();
		assert.deepEqual(await hits(virtual, 'REPLACED'), [child(virtual).toString()]);
	});
	test('bounds provider enumeration, retained text and individual reads', async () => {
		roots = [virtual]; data.clear();
		put(child(virtual, 'large.ts'), 'x'.repeat(103000));
		for (let i = 0; i < 100; i++) { put(child(virtual, 'file-' + i + '.ts'), 'a'.repeat(100000)); }
		await configuration.setUserConfiguration('ai.index.maxMemoryMB', 16);
		await start();
		assert.ok(status(virtual).memoryLimited);
		assert.ok(status(virtual).memoryBytes <= 16 * 1024 * 1024);
		assert.ok(!reads.includes(child(virtual, 'large.ts').toString()));
		await configuration.setUserConfiguration('ai.index.maxFiles', 3);
		configuration.onDidChangeConfigurationEmitter.fire({ affectsConfiguration: (key: string): boolean => key === 'ai.index' } as IConfigurationChangeEvent);
		await until(() => index.isReady);
		assert.ok(status(virtual).limited); assert.equal(status(virtual).totalFiles, 2);
	});
});
