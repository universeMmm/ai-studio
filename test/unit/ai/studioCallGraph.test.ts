/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { useFakeTimers } from 'sinon';
import ts from 'typescript';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { Position, type IPosition } from '../../../src/vs/editor/common/core/position.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { LanguageFeatureRegistry } from '../../../src/vs/editor/common/languageFeatureRegistry.js';
import { SymbolKind, type DefinitionProvider, type ReferenceProvider } from '../../../src/vs/editor/common/languages.js';
import type { ITextModel } from '../../../src/vs/editor/common/model.js';
import type { IResolvedTextEditorModel } from '../../../src/vs/editor/common/services/resolverService.js';
import { FileChangesEvent, FileChangeType } from '../../../src/vs/platform/files/common/files.js';
import type { IWorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { StudioCallGraph } from '../../../src/vs/workbench/contrib/aiChat/browser/studioCallGraph.js';
import { CallHierarchyProviderRegistry, type CallHierarchyItem, type CallHierarchyProvider } from '../../../src/vs/workbench/contrib/callHierarchy/common/callHierarchy.js';

const declaration = 'export function parse(v: string): string;\nexport function parse(v: number): number;\nexport function parse(v: string | number) { return v; }';
const corpus = {
	'left.ts': declaration,
	'right.ts': declaration,
	'direct.ts': 'import {parse} from \'./left\';\nexport function direct() {\n  const x = parse(\'a\');\n  return parse(2);\n}',
	'alias.ts': 'import {parse as decode} from \'./left\';\nexport function alias() {\n  const x = decode(\'a\');\n  return decode(2);\n}',
	'namespace.ts': 'import * as lib from \'./left\';\nexport function viaNamespace() {\n  return lib.parse(\'n\');\n}',
	'barrel.ts': 'export {parse as convert} from \'./left\';',
	'forward.js': 'import {convert} from \'./barrel\';\nexport function viaBarrel() {\n  return convert(\'r\');\n}',
	'other.ts': 'import {parse} from \'./right\';\nexport function other() { return parse(\'z\'); }',
	'shadow.ts': 'import {parse} from \'./left\';\nexport function shadow(parse: (x: string)=>string) { return parse(\'s\'); }',
	'unused.ts': 'import {parse} from \'./left\';\nexport const saved = parse;\n// parse(\'comment only\')\nexport const text = \'parse(0)\';',
	'dynamic.ts': 'import * as left from \'./left\';\nimport * as right from \'./right\';\nexport function dynamic(side: boolean) {\n  const provider = side ? left : right;\n  return provider.parse(\'runtime\');\n}',
};

/** Real TypeScript language service with an in-memory project. Adapt its spans to the same
 * providers used by the workbench, without starting Electron or an extension host. */
function fixture(store: DisposableStore) {
	const root = URI.file('/call-graph');
	const texts = new Map(Object.entries(corpus).map(([file, text]) => [root.path + '/' + file, text]));
	const files = store.add(new Emitter<FileChangesEvent>());
	const changed = store.add(new Emitter<void>());
	const models = new Map<string, ITextModel>();
	const state = { version: 1, sessions: 0, leases: 0, trusted: true };
	const service = store.add(ts.createLanguageService({
		getCompilationSettings: () => ({
			strict: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
			target: ts.ScriptTarget.ES2022, types: [], noLib: true, allowJs: true, checkJs: true,
		}),
		getCurrentDirectory: () => root.path, getScriptFileNames: () => [...texts.keys()],
		getScriptVersion: () => String(state.version), getDefaultLibFileName: () => 'lib.d.ts',
		fileExists: file => texts.has(file), readFile: file => texts.get(file), directoryExists: dir => dir === root.path,
		getScriptSnapshot: file => texts.has(file) ? ts.ScriptSnapshot.fromString(texts.get(file)!) : undefined,
	}));
	const source = (path: string) => service.getProgram()!.getSourceFile(path)!;
	const offset = (file: string, at: IPosition) => source(file).getPositionOfLineAndCharacter(at.lineNumber - 1, at.column - 1);
	const range = (file: string, span: ts.TextSpan) => {
		const start = source(file).getLineAndCharacterOfPosition(span.start);
		const end = source(file).getLineAndCharacterOfPosition(span.start + span.length);
		return new Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1);
	};
	const item = (value: ts.CallHierarchyItem): CallHierarchyItem => ({
		_sessionId: 'session', _itemId: value.name, kind: SymbolKind.Function, name: value.name, uri: URI.file(value.file),
		range: range(value.file, value.span), selectionRange: range(value.file, value.selectionSpan),
	});
	const hierarchy: CallHierarchyProvider = {
		prepareCallHierarchy(model, at) {
			const value = service.prepareCallHierarchy(model.uri.path, offset(model.uri.path, at));
			if (!value) { return undefined; }
			state.sessions++;
			return { roots: (Array.isArray(value) ? value : [value]).map(item), dispose() { state.sessions--; } };
		},
		provideIncomingCalls(value) {
			return service.provideCallHierarchyIncomingCalls(value.uri.path, offset(value.uri.path, Range.getStartPosition(value.selectionRange)))
				.map(call => ({ from: item(call.from), fromRanges: call.fromSpans.map(span => range(call.from.file, span)) }));
		},
		provideOutgoingCalls() { return []; },
	};
	const definitionProvider = new LanguageFeatureRegistry<DefinitionProvider>();
	const referenceProvider = new LanguageFeatureRegistry<ReferenceProvider>();
	const selectors = ['typescript', 'javascript'];
	const registration = store.add(CallHierarchyProviderRegistry.register(selectors, hierarchy));
	const definition: DefinitionProvider = {
		provideDefinition(model, at) {
			const file = model.uri.path;
			return service.getDefinitionAtPosition(file, offset(file, at))?.map(link => ({
				uri: URI.file(link.fileName), range: range(link.fileName, link.contextSpan ?? link.textSpan),
				targetSelectionRange: range(link.fileName, link.textSpan),
			}));
		},
	};
	store.add(definitionProvider.register(selectors, definition));
	store.add(referenceProvider.register(selectors, {
		provideReferences(model, at) {
			const file = model.uri.path;
			return service.getReferencesAtPosition(file, offset(file, at))?.map(ref => ({ uri: URI.file(ref.fileName), range: range(ref.fileName, ref.textSpan) }));
		},
	}));
	function model(file: string) {
		if (!models.has(file)) {
			const getLineContent = (line: number) => texts.get(file)!.split('\n')[line - 1];
			models.set(file, upcastPartial<ITextModel>({
				uri: URI.file(file), getLanguageId: () => file.endsWith('.js') ? 'javascript' : 'typescript',
				isTooLargeForSyncing: () => false, getLineContent, validateRange: r => Range.lift(r),
				getValue: () => texts.get(file)!, getValueLength: () => texts.get(file)!.length,
				getValueInRange: r => getLineContent(r.startLineNumber).slice(r.startColumn - 1, r.endColumn - 1),
				onDidChangeContent: listener => changed.event(() => listener(upcastPartial({}))),
			}));
		}
		return models.get(file)!;
	}
	const target = model(root.path + '/left.ts');
	type Services = ConstructorParameters<typeof StudioCallGraph>;
	const graph = store.add(new StudioCallGraph(
		upcastPartial<Services[0]>({ getWorkspaceFolder: () => upcastPartial<IWorkspaceFolder>({ uri: root }), onDidChangeWorkspaceFolders: Event.None }),
		upcastPartial<Services[1]>({ isWorkspaceTrusted: () => state.trusted, onDidChangeTrust: Event.None }),
		upcastPartial<Services[2]>({ realpath: async uri => uri, onDidFilesChange: files.event }),
		upcastPartial<Services[3]>({ getModels: () => [target], onModelAdded: Event.None, onModelRemoved: Event.None, onModelLanguageChanged: Event.None }),
		upcastPartial<Services[4]>({
			async createModelReference(uri) {
				state.leases++;
				return { object: upcastPartial<IResolvedTextEditorModel>({ textEditorModel: model(uri.path) }), dispose() { state.leases--; } };
			},
		}),
		upcastPartial<Services[5]>({ definitionProvider, referenceProvider }),
	));
	const update = (name: string, text?: string) => {
		const file = root.path + '/' + name;
		const type = text === undefined ? FileChangeType.DELETED : texts.has(file) ? FileChangeType.UPDATED : FileChangeType.ADDED;
		if (text === undefined) { texts.delete(file); } else { texts.set(file, text); }
		state.version++;
		files.fire(new FileChangesEvent([{ resource: URI.file(file), type }], false));
	};
	return { graph, target, at: new Position(3, 17), hierarchy, definition, registration, update, changed, state };
}

suite('Studio incoming call graph', () => {
	let store: DisposableStore;
	let f: ReturnType<typeof fixture>;
	setup(() => { store = new DisposableStore(); f = fixture(store); });
	teardown(() => {
		store.dispose();
		assert.equal(f.state.sessions, 0);
		assert.equal(f.state.leases, 0);
	});

	test('resolves overloads, aliases, re-exports and namespace imports without counting text or same-name calls', async () => {
		const result = await f.graph.query(f.target, f.at);
		assert.equal(result.status, 'ready');
		assert.equal(result.target?.name, 'parse');
		assert.equal(result.target?.range.startLineNumber, 3);
		assert.deepEqual(result.calls.map(c => [c.name, c.range.startLineNumber, c.range.startColumn]), [
			['alias', 3, 13], ['alias', 4, 10], ['direct', 3, 13], ['direct', 4, 10], ['viaBarrel', 3, 10], ['viaNamespace', 3, 14],
		]);
		assert.equal(result.calls[4].languageId, 'javascript');
		assert.equal(new Set(result.calls.map(c => c.id)).size, 4);
		assert.deepEqual(result.unresolved.map(c => [c.name, c.reason]), [['dynamic', 'dynamic']]);
		assert.ok(result.references.some(ref => ref.uri.path.endsWith('/unused.ts')));
		assert.equal(result.truncated, false);
		const signature = await f.graph.query(f.target, new Position(1, 17));
		assert.deepEqual(signature.calls, result.calls);
		assert.deepEqual(signature.target, result.target);
	});

	test('the first signature reported for the second one must have the same implementation', async () => {
		const prepare = f.hierarchy.prepareCallHierarchy;
		f.hierarchy.prepareCallHierarchy = (model, at, token) => prepare(model, new Position(1, 17), token);
		const result = await f.graph.query(f.target, new Position(2, 19));
		assert.equal(result.calls.length, 6);
		assert.deepEqual(result.target?.range, new Range(3, 17, 3, 22));
	});

	test('accepts an implementation returned for either overload signature, never a same-name call', async () => {
		f.update('left.ts', declaration + '\nparse(1);');
		const prepare = f.hierarchy.prepareCallHierarchy;
		f.hierarchy.prepareCallHierarchy = (model, at, token) => prepare(model, f.at, token);
		for (const line of [1, 2, 3]) {
			const result = await f.graph.query(f.target, new Position(line, 18));
			assert.equal(result.status, 'ready');
			assert.deepEqual(result.target?.range, new Range(3, 17, 3, 22));
		}
		assert.equal((await f.graph.query(f.target, new Position(4, 2))).status, 'no-symbol');
	});

	test('retarget, deletion and rename publish only current edges and locations', async () => {
		let stale = 0;
		store.add(f.graph.onDidInvalidate(() => stale++));
		await f.graph.query(f.target, f.at);
		f.update('alias.ts', corpus['alias.ts'].replace('./left', './right'));
		assert.equal(stale, 1);
		assert.equal((await f.graph.query(f.target, f.at)).calls.length, 4);
		f.update('direct.ts');
		assert.equal(stale, 2);
		assert.equal((await f.graph.query(f.target, f.at)).calls.length, 2);
		f.update('renamed.ts', '// moved\n' + corpus['direct.ts'].replace('direct()', 'moved()'));
		const restored = await f.graph.query(f.target, f.at);
		assert.deepEqual(restored.calls.filter(c => c.name === 'moved').map(c => c.range.startLineNumber), [4, 5]);
		assert.ok(restored.calls.every(c => !c.uri.path.endsWith('/direct.ts')));
	});

	test('split conditional receivers and ambiguous or missing definitions are not confirmed edges', async () => {
		f.update('dynamic.ts', corpus['dynamic.ts'].replace('provider.parse(', 'provider.\n    parse('));
		const provide = f.definition.provideDefinition;
		f.definition.provideDefinition = (model, at, token) => {
			if (model.uri.path.endsWith('/alias.ts')) { return undefined; }
			if (model.uri.path.endsWith('/direct.ts')) {
				return [f.target.uri, URI.file('/call-graph/right.ts')].map(uri => ({ uri, range: new Range(3, 17, 3, 22) }));
			}
			return provide(model, at, token);
		};
		const result = await f.graph.query(f.target, f.at);
		assert.deepEqual(result.calls.map(c => c.name), ['viaBarrel', 'viaNamespace']);
		assert.deepEqual(result.unresolved.map(c => c.reason), ['unverified', 'unverified', 'ambiguous', 'ambiguous', 'dynamic']);
	});

	test('a stale reference list cannot reintroduce a caller that has already changed imports', async () => {
		const provide = f.definition.provideDefinition;
		f.definition.provideDefinition = (model, at, token) => model.uri.path.endsWith('/alias.ts')
			? [{ uri: URI.file('/call-graph/right.ts'), range: new Range(3, 17, 3, 22) }]
			: provide(model, at, token);
		const result = await f.graph.query(f.target, f.at);
		assert.equal(result.status, 'stale');
		assert.equal(result.calls.length + result.references.length, 0);
	});

	test('filters foreign, remote and sensitive caller locations before resolving models and limits work', async () => {
		const provide = f.hierarchy.provideIncomingCalls;
		f.hierarchy.provideIncomingCalls = async (target, token) => {
			const calls = await provide(target, token);
			assert.ok(calls);
			const extra = [URI.file('/elsewhere/alias.ts'), URI.parse('vscode-remote://host/call-graph/code.ts'), URI.file('/call-graph/.env.demo.ts')];
			return [...extra.map(uri => ({ ...calls[0], from: { ...calls[0].from, uri } })), ...calls, ...Array(128).fill(calls[0])];
		};
		const result = await f.graph.query(f.target, f.at);
		assert.equal(result.calls.length, 6);
		assert.equal(result.unresolved.length, 1);
		assert.equal(result.truncated, true);
		let stale = 0;
		store.add(f.graph.onDidInvalidate(() => stale++));
		f.registration.dispose();
		assert.equal(stale, 1);
	});

	test('distinguishes successful empty results from missing symbols, provider failures and unsupported targets', async () => {
		f.hierarchy.provideIncomingCalls = () => [];
		assert.equal((await f.graph.query(f.target, f.at)).status, 'empty');
		f.hierarchy.provideIncomingCalls = () => undefined;
		assert.equal((await f.graph.query(f.target, f.at)).status, 'failed');
		f.hierarchy.provideIncomingCalls = () => { throw new Error('private provider error'); };
		assert.deepEqual((await f.graph.query(f.target, f.at)).calls, []);
		f.hierarchy.prepareCallHierarchy = () => undefined;
		assert.equal((await f.graph.query(f.target, f.at)).status, 'no-symbol');
		f.state.trusted = false;
		assert.equal((await f.graph.query(f.target, f.at)).status, 'unsupported');
	});

	test('cancellation and edits release sessions even when the provider ignores cancellation', async () => {
		for (const cancelled of [true, false]) {
			const started = new DeferredPromise<void>(), pending = new DeferredPromise<[]>();
			f.hierarchy.provideIncomingCalls = async () => { await started.complete(); return pending.p; };
			const source = store.add(new CancellationTokenSource());
			const result = f.graph.query(f.target, f.at, source.token);
			await started.p;
			if (cancelled) { source.cancel(); } else { f.changed.fire(); }
			assert.equal((await result).status, cancelled ? 'cancelled' : 'stale');
			assert.equal(f.state.sessions, 0);
			await pending.complete([]);
		}
	});

	test('a missing language provider is distinct from a valid empty call list', async () => {
		f.registration.dispose();
		const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const query = f.graph.query(f.target, f.at);
			await clock.tickAsync(3100);
			assert.equal((await query).status, 'unavailable');
		} finally { clock.restore(); }
	});
});
