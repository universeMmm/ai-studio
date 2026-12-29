/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { OffsetRange } from '../../../src/vs/editor/common/core/ranges/offsetRange.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { IModelService } from '../../../src/vs/editor/common/services/model.js';
import { ITextModelService } from '../../../src/vs/editor/common/services/resolverService.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import { inputDocumentIdentity, inputModelIdentity, type InputRecord, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { IConfigurationService } from '../../../src/vs/platform/configuration/common/configuration.js';
import { IFileService } from '../../../src/vs/platform/files/common/files.js';
import { InstantiationService } from '../../../src/vs/platform/instantiation/common/instantiationService.js';
import { ServiceCollection } from '../../../src/vs/platform/instantiation/common/serviceCollection.js';
import { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { cursorScope } from '../../../src/vs/workbench/contrib/aiChat/browser/studioGitInputs.js';
import { checkInspectorDocument } from '../../../src/vs/workbench/contrib/aiChat/browser/studioInputLocation.js';
import { captureQuestion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioQuestion.js';
import { IChatService } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';
import type { IChatRequestModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';
import { ChatRequestTextPart } from '../../../src/vs/workbench/contrib/chat/common/requestParser/chatParserTypes.js';
import { IWorkingCopyService } from '../../../src/vs/workbench/services/workingCopy/common/workingCopyService.js';

const root = URI.file('/project');
const file = URI.joinPath(root, 'source.ts');
const question = 'Review this';
const body = 'PRIVATE\r\n🌱甲\r\nNOT_SELECTED';
const point = new Range(2, 3, 2, 3);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const baseline = {
	ok: true, kind: 'fingerprint', repository: digest('repo'), commit: 'a'.repeat(40), index: digest('index'),
	fingerprint: digest('saved'), sourceIdentity: digest('identity'), tracked: 1, staged: 0, changed: 0, ignored: 0,
} as const;

interface Scenario {
	readonly legacy?: boolean;
	readonly original?: Range;
	readonly column?: number;
	readonly text?: string;
	readonly dirty?: boolean;
	readonly denied?: boolean;
	readonly wrongRequest?: boolean;
	readonly importedScope?: boolean;
	readonly cachedPath?: boolean;
	readonly changed?: boolean;
	readonly missing?: boolean;
	readonly duringRead?: 'range' | 'version' | 'model' | 'receipt' | 'trust';
	readonly duringResolve?: 'permission' | 'dirty' | 'document' | 'model' | 'deleted';
}

// Use the actual inspector, local question verification, IPC validation and
// Monaco text model. Only the checkout read and desktop services are simulated.
async function locate(options: Scenario = {}) {
	const store = new DisposableStore();
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
	try {
		const sessionResource = LocalChatSessionUri.forSession('cursor');
		const blocked = { get: () => false };
		const request = upcastPartial<IChatRequestModel>({
			id: 'request', session: upcastPartial<IChatRequestModel['session']>({ sessionResource }),
			shouldBeBlocked: upcastPartial<IChatRequestModel['shouldBeBlocked']>(blocked), attempt: 0,
			message: { text: question, parts: [new ChatRequestTextPart(new OffsetRange(0, question.length), new Range(1, 1, 1, question.length + 1), question)] },
		});
		const submitted = await captureQuestion(request, question);
		assert.ok(submitted);
		const target = options.duringResolve === 'model' ? URI.joinPath(root, 'elsewhere.ts') : file;
		const model = store.add(createTextModel(options.text ?? body, null, {}, target));
		const column = options.column ?? point.startColumn;
		const range = new Range(2, column, 2, column);
		const path = file.fsPath;
		const cached = { ...file.toJSON(), fsPath: path + '.elsewhere' };
		const uri = options.cachedPath ? URI.revive(cached) : file;
		if (options.cachedPath) { assert.notEqual(uri.fsPath, path); }
		const document = { uri, version: options.legacy ? model.getVersionId() : 19, ranges: [range] };
		const query = { file: digest('source.ts'), cursor: [2, column] as const };
		const version = digest('coordinate-' + column);
		const modelId = options.legacy ? inputModelIdentity(model.id) : 123;
		const scope = await cursorScope(options.importedScope ? digest('other turn') : submitted.version, 1, file, modelId, document.version, query, version);
		const none = { original: 0, summary: 0, omitted: 0 };
		const record: InputRecord = {
			v: 1, limited: false, session: hash(sessionResource.toString()), request: hash(request.id), baseline,
			sources: [{ kind: 'instruction', treatment: 'included' }, {
				kind: 'editor', treatment: 'path', model: modelId, version: document.version,
				root: hash(root.toString()), resource: hash(file.toString()), document: 0, identity: inputDocumentIdentity(file, range), line: 2, endLine: 2,
			}],
			attempts: [{
				purpose: 'chat', sequence: 1, provider: 'openai', stage: 'response', status: 200, messages: 2, textBytes: 216,
				images: 0, toolResults: 0, tools: 0, scope: { sources: ['included', 'path'], history: none, toolResults: none },
			}],
			question: { v: 1, attempt: 1, version: submitted.version },
			...(!options.legacy && { gitContext: { v: 1, attempt: 1, versions: [{ source: 1, query, version, cursorScope: scope }] } }),
		};
		assert.ok(readInputRecord(record, sessionResource.toString(), request.id));
		Object.assign(request, {
			variableData: { variables: [] },
			response: {
				requestId: request.id, isComplete: true, isCanceled: false, shouldBeBlocked: blocked,
				response: { value: [] }, usedContext: { documents: [document] }, result: { metadata: { studioInput: record } },
			},
		});
		if (options.wrongRequest) { Object.assign(request, { id: 'other' }); }

		let resolves = 0, disposed = 0;
		const calls: unknown[][] = [];
		let denied = options.denied, dirty = options.dirty, deleted = false;
		const trust = store.add(new Emitter<boolean>());
		const session = { getRequests: () => [request], onDidDispose: Event.None, onDidChange: Event.None };
		const folder = { uri: root };
		const services = new ServiceCollection(
			[IChatService, { getSession: () => session, isLocalSessionDeleted: () => deleted, onDidDisposeSession: Event.None }],
			[IWorkspaceContextService, {
				getWorkspace: () => ({ id: 'workspace', folders: [folder] }), getWorkspaceFolder: () => folder,
				isInsideWorkspace: () => true, onDidChangeWorkspaceFolders: Event.None,
			}],
			[IWorkspaceTrustManagementService, { isWorkspaceTrusted: () => true, onDidChangeTrust: trust.event }],
			[IConfigurationService, { inspect: () => ({ userLocalValue: { read_file: denied ? 'deny' : 'allow' } }), onDidChangeConfiguration: Event.None }],
			[IWorkingCopyService, { isDirty: () => dirty, dirtyWorkingCopies: dirty ? [{ resource: file }] : [], onDidChangeDirty: Event.None }],
			[IFileService, { onDidFilesChange: Event.None, realpath: async (uri: URI) => uri }],
			[IModelService, { getModel: () => model }],
			[ITextModelService, { createModelReference: async () => {
				resolves++;
				if (options.duringResolve === 'permission') { denied = true; }
				if (options.duringResolve === 'dirty') { dirty = true; }
				if (options.duringResolve === 'document') { document.uri = URI.joinPath(root, 'wrong.ts'); }
				if (options.duringResolve === 'deleted') { deleted = true; }
				return { object: { textEditorModel: model }, dispose: () => { disposed++; } };
			} }],
		);
		const instantiation = store.add(new InstantiationService(services, true));
		const invoke = async (channel: string, ...args: unknown[]) => {
			if (channel === 'vscode:ai-studio:cancelExec') { return; }
			calls.push([channel, args[3], args[4]]);
			if (options.duringRead === 'range') { document.ranges = [new Range(2, 4, 2, 4)]; }
			if (options.duringRead === 'version') { document.version++; }
			if (options.duringRead === 'model') { record.sources[1].model = modelId + 1; }
			if (options.duringRead === 'receipt') { delete record.gitContext; }
			if (options.duringRead === 'trust') { trust.fire(false); }
			const current = options.changed ? digest('changed version') : version;
			return { baseline, matches: [options.missing ? null : { file: query.file, version: current, binding: digest(current + '\0' + body) }] };
		};
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
		const lifetime = store.add(new DisposableStore());
		const result = await instantiation.invokeFunction(checkInspectorDocument, request, record, record.sources[1], uri, options.original ?? range, lifetime, markdown => markdown.value);
		assert.equal(disposed, lifetime.isDisposed ? resolves : 0);
		lifetime.dispose();
		assert.equal(disposed, resolves);
		for (const call of calls) { assert.deepEqual(call, ['vscode:ai-studio:gitBaseline', [query], baseline.repository]); }
		return { result, reads: calls.length, resolves };
	} finally {
		if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		store.dispose();
	}
}

suite('Inspector navigation to the submitted editor cursor', () => {
	test('reopens an exact empty position after the original editor was closed, never selecting the file', async () => {
		const { result, reads, resolves } = await locate();
		assert.equal(reads, 1);
		assert.equal(resolves, 1);
		assert.deepEqual(result, { selection: point });
		assert.deepEqual((await locate({ column: 4 })).result, { selection: new Range(2, 4, 2, 4) });
	});
	test('checks the whole saved text, the corresponding model and the UTF-16 position', async () => {
		for (const options of [{ text: body + 'changed elsewhere' }, { column: 2 }, { column: 99 }, { duringResolve: 'model' }] as const) {
			const { result, resolves } = await locate(options);
			assert.equal(resolves, 1);
			assert.ok(!result || result.warning, JSON.stringify(options));
		}
	});
	test('does not query Git with a receipt from another turn or a revived URI pointing to a different local file', async () => {
		for (const options of [{ importedScope: true }, { cachedPath: true }]) {
			const { result, reads, resolves } = await locate(options);
			assert.equal(reads, 0);
			assert.equal(resolves, 0);
			assert.ok(!result || result.warning);
		}
	});
	test('denies stale controls, dirty copies, another turn and changed or unavailable host records before resolving the model', async () => {
		for (const options of [{ original: new Range(2, 1, 2, 3) }, { wrongRequest: true }, { denied: true }, { dirty: true }, { changed: true }, { missing: true }] as const) {
			const { result, resolves } = await locate(options);
			assert.equal(resolves, 0);
			assert.ok(!result || result.warning, JSON.stringify(options));
		}
	});
	test('invalidates native document and permission changes during either asynchronous read', async () => {
		for (const duringRead of ['range', 'version', 'model', 'receipt', 'trust'] as const) {
			const { result, resolves } = await locate({ duringRead });
			assert.equal(resolves, 0);
			assert.ok(!result || result.warning, duringRead);
		}
		for (const duringResolve of ['permission', 'dirty', 'document', 'deleted'] as const) {
			const { result } = await locate({ duringResolve });
			assert.ok(!result || result.warning, duringResolve);
		}
	});
	test('retains the live-model fallback only for old editor records with no cursor receipt', async () => {
		assert.deepEqual(await locate({ legacy: true }), { result: { selection: point }, reads: 0, resolves: 0 });
	});
});
