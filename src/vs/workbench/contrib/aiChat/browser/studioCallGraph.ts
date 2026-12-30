/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { disposableTimeout, raceCancellationError, timeout } from '../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableMap, DisposableStore, type IDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { isEqual, joinPath, relativePath } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';
import { Position } from '../../../../editor/common/core/position.js';
import { Range, type IRange } from '../../../../editor/common/core/range.js';
import { isLocationLink, type DefinitionProvider, type Location } from '../../../../editor/common/languages.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { syntaxChunkFile } from '../../../../platform/ai/browser/indexSyntax.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import { isWithinFileRoot, physicalFile } from '../../../../platform/ai/common/physicalFile.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { CallHierarchyProviderRegistry, type CallHierarchyItem } from '../../callHierarchy/common/callHierarchy.js';

export interface StudioCallLocation extends Location {
	/** Symbol identity. Multiple invocation ranges can share one caller. */
	readonly id: string;
	readonly root: URI;
	readonly languageId: string;
	readonly name: string;
	readonly reason?: 'dynamic' | 'ambiguous' | 'unverified';
}

export interface StudioCallGraphResult {
	readonly status: 'ready' | 'empty' | 'unsupported' | 'unavailable' | 'no-symbol' | 'failed' | 'stale' | 'cancelled';
	readonly target?: StudioCallLocation;
	readonly calls: readonly StudioCallLocation[];
	readonly unresolved: readonly StudioCallLocation[];
	readonly references: readonly Location[];
	readonly truncated: boolean;
}

const languages = new Set(['typescript', 'typescriptreact', 'javascript', 'javascriptreact']);
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const maxFiles = 48;
const maxSites = 128;
const maxReferences = 512;

function empty(status: StudioCallGraphResult['status']): StudioCallGraphResult {
	return { status, calls: [], unresolved: [], references: [], truncated: false };
}

function key(uri: URI, range: IRange): string {
	return JSON.stringify([uri.toString(), range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn]);
}

function location(root: URI, model: ITextModel, item: CallHierarchyItem, range: IRange, reason?: StudioCallLocation['reason']): StudioCallLocation {
	const languageId = model.getLanguageId();
	const id = JSON.stringify([root.toString(), languageId, key(item.uri, item.selectionRange)]);
	return { id, root, languageId, uri: item.uri, name: item.name, range, reason };
}

function validRange(model: ITextModel, range: IRange): boolean {
	return Range.isIRange(range) && Range.equalsRange(model.validateRange(range), range);
}

async function definitions(provider: DefinitionProvider, model: ITextModel, position: Position, token: CancellationToken): Promise<Location[]> {
	const result = await provider.provideDefinition(model, position, token);
	const locations = new Map<string, Location>();
	for (const link of Array.isArray(result) ? result : result ? [result] : []) {
		const range = isLocationLink(link) ? link.targetSelectionRange ?? link.range : link.range;
		locations.set(key(link.uri, range), { uri: link.uri, range });
	}
	return [...locations.values()];
}

/** Providers may prepare an implementation when invoked on a signature. Only
 * accept that redirect from a syntax-verified declaration name, never a use. */
async function overloadRoot(model: ITextModel, at: Position, roots: CallHierarchyItem[], provider: DefinitionProvider, token: CancellationToken): Promise<CallHierarchyItem | undefined> {
	if (!model.getLanguageId().startsWith('typescript') || model.getValueLength() > 100 * 1024) { return undefined; }
	const match = /^(\s*(?:(?:export|default|declare|abstract|public|private|protected|static|override)\s+)*(?:function\s+)?)([\p{L}_$][\p{L}\p{N}_$]*)\s*(?=[(<])/u.exec(model.getLineContent(at.lineNumber));
	if (!match || at.column <= match[1].length || at.column > match[1].length + match[2].length + 1) { return undefined; }
	const definitionsAtName = await definitions(provider, model, at, token);
	if (definitionsAtName.length !== 1 || !isEqual(definitionsAtName[0].uri, model.uri)) { return undefined; }
	const candidates = roots.filter(root => isEqual(root.uri, model.uri) && root.name === match[2] && validRange(model, root.selectionRange));
	let item = candidates.find(root => Range.equalsRange(root.selectionRange, definitionsAtName[0].range));
	if (!item && candidates.length === 1) {
		// The bundled TS extension can return the first signature for the
		// second one. Both names must resolve to the same implementation.
		const root = candidates[0];
		const resolved = await definitions(provider, model, Range.getStartPosition(root.selectionRange), token);
		if (resolved.length === 1 && isEqual(resolved[0].uri, model.uri) && Range.equalsRange(resolved[0].range, definitionsAtName[0].range)) {
			item = root;
		}
	}
	if (!item || token.isCancellationRequested) { return undefined; }
	const name = item.name;
	const controller = new AbortController();
	const subscription = token.onCancellationRequested(() => controller.abort());
	try {
		const chunks = await syntaxChunkFile(model.uri.fsPath, model.getValue(), model.getLanguageId(), controller.signal);
		if (chunks?.some(c => c.startLine === at.lineNumber && c.name === name && (c.kind === 'function' || c.kind === 'method'))) { return item; }
	} finally { subscription.dispose(); }
	return undefined;
}

/** Two modules with identical exports can collapse to one type in TS. A
 * conditional receiver can then have exactly one reported definition. Only
 * accept qualified calls through a verified, immutable namespace import. */
async function dynamicReceiver(model: ITextModel, range: IRange, provider: DefinitionProvider, token: CancellationToken): Promise<boolean> {
	const prefix = model.getLineContent(range.startLineNumber).slice(0, range.startColumn - 1);
	if (!/\.\s*$/.test(prefix)) {
		// Do not turn a split member access, computed property or a receiver
		// hidden by trivia into an apparently direct invocation.
		if (/(?:\[\s*['"]?|\*\/)\s*$/.test(prefix)) { return true; }
		if (!prefix.trim() && range.startLineNumber > 1) {
			const previous = model.getLineContent(range.startLineNumber - 1).trimEnd();
			return !previous || /(?:\.|\[|\*\/|\/\/.*)$/.test(previous);
		}
		return false;
	}
	const receiver = /([\p{L}\p{N}_$]+)\s*\.\s*$/u.exec(prefix);
	if (!receiver || /[.\]]\s*$/.test(prefix.slice(0, receiver.index))) { return true; }
	const sites = await definitions(provider, model, new Position(range.startLineNumber, receiver.index + 1), token);
	if (sites.length !== 1 || !isEqual(sites[0].uri, model.uri) || !validRange(model, sites[0].range)) { return true; }
	const declaration = sites[0].range;
	return model.getValueInRange(declaration) !== receiver[1]
		|| !/^\s*import\s+\*\s+as\s+$/.test(model.getLineContent(declaration.startLineNumber).slice(0, declaration.startColumn - 1));
}

/** Query-scoped graph. No source, provider handle or inferred relationship is persisted. */
export class StudioCallGraph extends Disposable {
	private readonly invalidated = this._register(new Emitter<void>());
	readonly onDidInvalidate = this.invalidated.event;
	private readonly watchers = this._register(new DisposableStore());
	private current?: CancellationTokenSource;

	constructor(
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IFileService private readonly files: IFileService,
		@IModelService private readonly models: IModelService,
		@ITextModelService private readonly resolver: ITextModelService,
		@ILanguageFeaturesService private readonly features: ILanguageFeaturesService,
	) { super(); }

	override dispose(): void {
		this.current?.cancel();
		super.dispose();
	}

	private readonly invalidate = () => {
		this.current?.cancel();
		this.watchers.clear();
		this.invalidated.fire();
	};

	private watch(root: URI): void {
		const invalidate = this.invalidate;
		const relevant = (uri: URI) => isWithinFileRoot(uri, root) && (sourceFile.test(uri.path) || /\/(?:tsconfig[^/]*|jsconfig|package)\.json$/i.test(uri.path));
		const listeners = this.watchers.add(new DisposableMap<ITextModel, IDisposable>());
		const add = (model: ITextModel) => {
			if (relevant(model.uri)) { listeners.set(model, model.onDidChangeContent(invalidate)); }
		};
		this.models.getModels().forEach(add);
		this.watchers.add(this.models.onModelAdded(add));
		this.watchers.add(this.models.onModelRemoved(model => listeners.deleteAndDispose(model)));
		this.watchers.add(this.models.onModelLanguageChanged(({ model }) => { if (relevant(model.uri)) { invalidate(); } }));
		this.watchers.add(this.workspace.onDidChangeWorkspaceFolders(invalidate));
		this.watchers.add(this.trust.onDidChangeTrust(invalidate));
		this.watchers.add(this.files.onDidFilesChange(event => {
			if (event.rawAdded.some(relevant) || event.rawUpdated.some(relevant)
				|| event.rawDeleted.some(uri => isWithinFileRoot(uri, root) || isWithinFileRoot(root, uri))) { invalidate(); }
		}));
	}

	async query(model: ITextModel, position: Position, token = CancellationToken.None): Promise<StudioCallGraphResult> {
		this.current?.cancel();
		this.watchers.clear();
		if (token.isCancellationRequested) { return empty('cancelled'); }
		const root = this.workspace.getWorkspaceFolder(model.uri)?.uri;
		if (!root || root.scheme !== Schemas.file || root.authority || !this.trust.isWorkspaceTrusted()
			|| !languages.has(model.getLanguageId()) || !this.inScope(root, model.uri)) { return empty('unsupported'); }

		const request = this.current = new CancellationTokenSource(token);
		const leases = new DisposableStore();
		let timedOut = false;
		disposableTimeout(() => { timedOut = true; request.cancel(); }, 20000, leases);
		this.watch(root);
		try {
			const result = await raceCancellationError(this.resolve(root, model, position, request.token, leases), request.token);
			if (!request.token.isCancellationRequested) { return result; }
		} catch {
			if (!request.token.isCancellationRequested) { return empty('failed'); }
		} finally {
			if (this.current === request) { this.current = undefined; }
			leases.dispose();
			request.dispose();
		}
		return empty(token.isCancellationRequested ? 'cancelled' : timedOut ? 'failed' : 'stale');
	}

	private inScope(root: URI, uri: URI): boolean {
		if (uri.scheme !== Schemas.file || uri.authority || uri.query || uri.fragment || !sourceFile.test(uri.path)
			|| !isEqual(this.workspace.getWorkspaceFolder(uri)?.uri, root) || !isWithinFileRoot(uri, root)) { return false; }
		const relative = relativePath(root, uri);
		return !!relative && !relative.startsWith('../') && !uri.path.includes('\\') && !isSensitiveFile(relative);
	}

	private async resolve(root: URI, model: ITextModel, position: Position, token: CancellationToken, leases: DisposableStore): Promise<StudioCallGraphResult> {
		const retain = <T extends IDisposable>(value: T): T => {
			if (leases.isDisposed || token.isCancellationRequested) { value.dispose(); throw new Error('Stale call graph'); }
			return leases.add(value);
		};
		// Opening the first JS/TS file activates the bundled language extension asynchronously.
		const ready = () => CallHierarchyProviderRegistry.has(model) && this.features.referenceProvider.has(model) && this.features.definitionProvider.has(model);
		for (let attempt = 0; !ready() && attempt < 30; attempt++) { await timeout(100, token); }
		if (!ready()) { return empty('unavailable'); }
		const provider = CallHierarchyProviderRegistry.ordered(model)[0];
		const references = this.features.referenceProvider.ordered(model)[0];
		const targetDefinitions = this.features.definitionProvider.ordered(model)[0];
		if (token.isCancellationRequested) { return empty('stale'); }
		this.watchers.add(CallHierarchyProviderRegistry.onDidChange(() => {
			if (!CallHierarchyProviderRegistry.all(model).includes(provider)) { this.invalidate(); }
		}));
		const canonicalRoot = await physicalFile(this.files, root);
		if (!canonicalRoot) { return empty('unsupported'); }
		let truncated = false;
		const checked = new Map<string, boolean>();
		const permitted = async (uri: URI) => {
			if (!this.inScope(root, uri)) { return false; }
			const key = uri.toString();
			if (!checked.has(key)) {
				if (checked.size >= maxFiles) { truncated = true; return false; }
				const real = await physicalFile(this.files, uri);
				checked.set(key, !!real && isEqual(real, joinPath(canonicalRoot, relativePath(root, uri)!)));
			}
			return checked.get(key);
		};
		if (!await permitted(model.uri)) { return empty('unsupported'); }
		const prepared = await provider.prepareCallHierarchy(model, position, token);
		if (!prepared) { return empty('no-symbol'); }
		const session = retain(prepared);
		const item = session.roots.find(entry => isEqual(entry.uri, model.uri) && Range.containsPosition(entry.selectionRange, position))
			?? await overloadRoot(model, position, session.roots, targetDefinitions, token);
		if (!item || !validRange(model, item.selectionRange)) { return empty('no-symbol'); }
		const declaration = await definitions(targetDefinitions, model, Range.getStartPosition(item.selectionRange), token);
		const canonical = declaration.length === 1 && isEqual(declaration[0].uri, model.uri) && validRange(model, declaration[0].range)
			&& model.getValueInRange(declaration[0].range) === item.name ? declaration[0].range : item.selectionRange;
		const target = location(root, model, { ...item, selectionRange: canonical }, canonical);
		// Calling the provider directly preserves undefined and failure separately from [].
		const incoming = await provider.provideIncomingCalls(item, token);
		if (!incoming || token.isCancellationRequested) { return empty('failed'); }

		// TS binds invocations to individual overload signatures. Their own definitions
		// resolve to a common implementation. A name alone is never a symbol match.
		const targetKey = key(target.uri, target.range);
		const resolved = new Map<string, string | undefined>([[key(item.uri, item.selectionRange), targetKey]]);
		const implementation = async (value: Location) => {
			if (!isEqual(value.uri, model.uri) || !validRange(model, value.range)) { return undefined; }
			const id = key(value.uri, value.range);
			if (!resolved.has(id)) {
				const defs = await definitions(targetDefinitions, model, Range.getStartPosition(value.range), token);
				resolved.set(id, defs.length === 1 && isEqual(defs[0].uri, model.uri) ? key(defs[0].uri, defs[0].range) : undefined);
			}
			return resolved.get(id);
		};
		const calls: StudioCallLocation[] = [], unresolved: StudioCallLocation[] = [];
		const seen = new Set<string>();
		const otherTargets = new Set<string>();
		const models = new Map([[model.uri.toString(), model]]);
		let count = 0;
		outer: for (const { from, fromRanges } of incoming.slice(0, maxSites)) {
			if (token.isCancellationRequested) { return empty('stale'); }
			if (!await permitted(from.uri)) { continue; }
			let source = models.get(from.uri.toString());
			if (!source) {
				source = retain(await this.resolver.createModelReference(from.uri)).object.textEditorModel;
				models.set(from.uri.toString(), source);
			}
			if (!languages.has(source.getLanguageId()) || !isEqual(source.uri, from.uri)) { continue; }
			const definition = this.features.definitionProvider.ordered(source)[0];
			for (const range of fromRanges) {
				if (token.isCancellationRequested) { return empty('stale'); }
				if (++count > maxSites) { truncated = true; break outer; }
				const id = key(from.uri, range);
				if (seen.has(id) || !validRange(source, range)) { continue; }
				seen.add(id);
				let reason: StudioCallLocation['reason'];
				if (!definition) { reason = 'unverified'; }
				else if (await dynamicReceiver(source, range, definition, token)) { reason = 'dynamic'; }
				else {
					const defs = await definitions(definition, source, Range.getStartPosition(range), token);
					if (!defs.length) { reason = 'unverified'; }
					else if (defs.length !== 1) { reason = 'ambiguous'; }
					else if (key(defs[0].uri, defs[0].range) !== targetKey && await implementation(defs[0]) !== targetKey) {
						otherTargets.add(id);
						continue;
					}
				}
				(reason ? unresolved : calls).push(location(root, source, from, range, reason));
			}
		}
		// Resolving a caller may bring a changed file into the language
		// service. Read references last, after those model updates. A site
		// bound to another target cannot belong to this same snapshot.
		if (token.isCancellationRequested) { return empty('stale'); }
		const refs = await references.provideReferences(model, Range.getStartPosition(target.range), { includeDeclaration: false }, token);
		if (!refs) { return empty('failed'); }
		const unique = new Map<string, Location>();
		for (const { uri, range } of refs.slice(0, maxReferences)) {
			if (token.isCancellationRequested) { return empty('stale'); }
			if (!await permitted(uri)) { continue; }
			const id = key(uri, range);
			if (otherTargets.has(id)) { return empty('stale'); }
			unique.set(id, { uri, range });
		}
		const sort = (a: Location, b: Location) => a.uri.toString().localeCompare(b.uri.toString()) || Range.compareRangesUsingStarts(a.range, b.range);
		return {
			status: calls.length || unresolved.length ? 'ready' : 'empty',
			target, calls: calls.sort(sort), unresolved: unresolved.sort(sort),
			references: [...unique.values()].sort(sort), truncated: truncated || incoming.length > maxSites || refs.length > maxReferences,
		};
	}
}
