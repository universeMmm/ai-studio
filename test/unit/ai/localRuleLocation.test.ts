/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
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
import { loadAgentInstructions } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { loadProjectConfiguration } from '../../../src/vs/platform/ai/browser/projectConfiguration.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord, type InputDocument } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { IConfigurationService } from '../../../src/vs/platform/configuration/common/configuration.js';
import { FileChangesEvent, FileChangeType, IFileService } from '../../../src/vs/platform/files/common/files.js';
import { InstantiationService } from '../../../src/vs/platform/instantiation/common/instantiationService.js';
import { ServiceCollection } from '../../../src/vs/platform/instantiation/common/serviceCollection.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { IWorkspaceContextService, type IWorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { checkInspectorDocument } from '../../../src/vs/workbench/contrib/aiChat/browser/studioInputLocation.js';
import { captureQuestion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioQuestion.js';
import { IChatService } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';
import type { IChatRequestModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';
import { ChatRequestTextPart } from '../../../src/vs/workbench/contrib/chat/common/requestParser/chatParserTypes.js';
import { IWorkingCopyService } from '../../../src/vs/workbench/services/workingCopy/common/workingCopyService.js';
import { MockFileService } from './helpers/testMocks.js';

const root = URI.file('/work/project');
const config = URI.joinPath(root, '.ai-studio/config.json');
const rule = URI.joinPath(root, '.ai-studio/rules/a.md');
const sibling = URI.joinPath(root, '.ai-studio/rules/b.md');
const original = '\uFEFF\r\n  🌱甲\r\n  第二行   \r\n';
const range = new Range(2, 3, 3, 6);
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'b'.repeat(40), index: 'c'.repeat(64),
	fingerprint: 'd'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0,
} as const;

interface Scenario {
	readonly settings?: 'absent' | 'present' | 'template';
	readonly disabled?: boolean;
	readonly atStart?: 'range' | 'denied' | 'different' | 'added' | 'deleted' | 'incomplete' | 'question' | 'cached' | 'scope' | 'partial' | 'legacy'
		| 'configChanged' | 'configDirty' | 'configDeleted' | 'noGroup';
	readonly atBaseline?: 'scope' | 'repository' | 'receipt' | 'reference' | 'configReceipt' | 'templateReference';
	readonly atResolve?: 'denied' | 'dirty' | 'deleted' | 'sibling' | 'uri' | 'config';
	readonly text?: string;
}

// Capture real ordered rule inputs, revive the record and inspect a new
// Monaco model. Only the desktop services and Git observation are mocked.
async function locate({ settings, disabled, atStart, atBaseline, atResolve, text = original }: Scenario = {}) {
	const store = new DisposableStore();
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
	try {
		const files = store.add(new MockFileService());
		const write = (uri: URI, value: string) => files.writeFile(uri, VSBuffer.fromString(value));
		await write(rule, original);
		await write(sibling, 'second rule');
		const folder = upcastPartial<IWorkspaceFolder>({ uri: root });
		const raw = JSON.stringify({ version: 1, promptTemplate: settings === 'template' ? 'Review carefully' : undefined, disabledTools: disabled ? ['read_file'] : [] });
		if (settings && settings !== 'absent') { await write(config, raw); }
		const loaded = await loadProjectConfiguration(files, folder, CancellationToken.None);
		const sessionResource = LocalChatSessionUri.forSession('rules');
		const blocked = { get: () => false };
		const question = 'Review this';
		const request = upcastPartial<IChatRequestModel>({
			id: 'request', session: upcastPartial<IChatRequestModel['session']>({ sessionResource }),
			shouldBeBlocked: upcastPartial<IChatRequestModel['shouldBeBlocked']>(blocked), attempt: 0,
			message: { text: question, parts: [new ChatRequestTextPart(new OffsetRange(0, question.length), new Range(1, 1, 1, question.length + 1), question)] },
		});
		const documents: InputDocument[] = [];
		const recorder = new InputRecorder(sessionResource.toString(), request.id, docs => documents.push(...docs));
		recorder.data.baseline = baseline;
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.expectGitInputs(question, [], undefined, await captureQuestion(request, question));
		if (loaded) {
			recorder.data.project = { root: hash(root.toString()), version: 1, model: 1, source: 'user', disabled: loaded.config.disabledTools.length };
		}
		if (settings && settings !== 'template') { recorder.expectProjectSettings(root, loaded?.configDigest ?? null, () => true); }
		const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
		const user: AIMessage = { role: 'user', content: question };
		system.content = SYSTEM_PROMPT + (await loadAgentInstructions(files, new NullLogService(), [root], {
			root, trusted: true, promptTemplate: loaded?.config.promptTemplate, configUri: loaded?.configUri,
			configDisk: loaded?.configDisk, configDigest: loaded?.configDigest,
		}, recorder, system)).instructions;
		recorder.bindInstruction(user);
		await recorder.prepareGitContext(system);
		const messages = [system, user];
		const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };
		const trace = new ModelRequestTrace('openai', recorder.observe('chat', { messages, tools: [], options }));
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		const record = readInputRecord(JSON.parse(JSON.stringify(recorder.data)), sessionResource.toString(), request.id);
		assert.equal(record?.localRules?.versions.length, 2);
		assert.ok(record?.localRules);
		if (settings === 'template') { assert.ok(record.projectTemplate); }
		else if (settings) { assert.equal(record.projectSettings?.present, settings === 'present'); }
		const source = record.sources[record.localRules.versions[0].source];
		const document = documents[source.document!];
		Object.assign(request, {
			variableData: { variables: [] },
			response: {
				requestId: request.id, isComplete: true, isCanceled: false, shouldBeBlocked: blocked,
				response: { value: [] }, usedContext: { documents }, result: { metadata: { studioInput: record } },
			},
		});
		if (atStart === 'different') { await write(sibling, 'second rule '); }
		if (atStart === 'added') { await write(URI.joinPath(root, '.ai-studio/rules/c.md'), 'added'); }
		if (atStart === 'deleted') { await files.del(sibling); }
		if (atStart === 'configChanged') { await write(config, raw + ' '); }
		if (atStart === 'configDeleted') { await files.del(config); }
		if (atStart === 'incomplete') { record.attempts[0].status = 400; }
		if (atStart === 'question') { Object.assign(request.message, { text: question + '?' }); }
		if (atStart === 'cached') { documents[0].uri = URI.revive({ ...rule.toJSON(), fsPath: root.fsPath }); }
		if (atStart === 'scope') { Object.assign(record.localRules, { scope: 'f'.repeat(64) }); }
		if (atStart === 'partial') { Object.assign(record.localRules, { versions: record.localRules.versions.slice(1) }); }
		if (atStart === 'noGroup') { delete record.localRules; }
		if (atStart === 'legacy') {
			delete record.localRules;
			for (const source of record.sources) { delete source.bytes; }
		}

		let denied = atStart === 'denied', dirty = false, deleted = false;
		const changed = store.add(new Emitter<FileChangesEvent>());
		const session = { getRequests: () => [request], onDidDispose: Event.None, onDidChange: Event.None };
		const model = store.add(createTextModel(text, null, {}, atResolve === 'uri' ? sibling : rule));
		let reads = 0, configReads = 0, baselines = 0, resolves = 0, disposed = 0;
		const services = new ServiceCollection(
			[IChatService, { getSession: () => session, isLocalSessionDeleted: () => deleted, onDidDisposeSession: Event.None }],
			[IWorkspaceContextService, {
				getWorkspace: () => ({ id: 'workspace', folders: [folder] }), getWorkspaceFolder: () => folder,
				isInsideWorkspace: () => true, onDidChangeWorkspaceFolders: Event.None,
			}],
			[IWorkspaceTrustManagementService, { isWorkspaceTrusted: () => true, onDidChangeTrust: Event.None }],
			[IConfigurationService, { inspect: () => ({ userLocalValue: { read_file: denied ? 'deny' : 'allow' } }), onDidChangeConfiguration: Event.None }],
			[IWorkingCopyService, {
				isDirty: (uri: URI) => dirty || (atStart === 'configDirty' && uri.toString() === config.toString()), dirtyWorkingCopies: [], onDidChangeDirty: Event.None,
			}],
			[IFileService, {
				onDidFilesChange: changed.event, getProvider: files.getProvider.bind(files), realpath: files.realpath.bind(files),
				resolve: files.resolve.bind(files), stat: files.stat.bind(files),
				readFile: (...args: Parameters<IFileService['readFile']>) => {
					if (args[0].toString() === config.toString()) { configReads++; } else { reads++; }
					return files.readFile(...args);
				},
			}],
			[IModelService, { getModel: () => model }],
			[ITextModelService, { createModelReference: async () => {
				resolves++;
				if (atResolve === 'denied') { denied = true; }
				if (atResolve === 'dirty') { dirty = true; }
				if (atResolve === 'deleted') { deleted = true; }
				if (atResolve === 'sibling') { changed.fire(new FileChangesEvent([{ type: FileChangeType.UPDATED, resource: sibling }], false)); }
				if (atResolve === 'config') { changed.fire(new FileChangesEvent([{ type: FileChangeType.ADDED, resource: config }], false)); }
				return { object: { textEditorModel: model }, dispose: () => { disposed++; } };
			} }],
		);
		const instantiation = store.add(new InstantiationService(services, true));
		const invoke = async (channel: string) => {
			if (channel === 'vscode:ai-studio:cancelExec') { return; }
			baselines++;
			if (atBaseline === 'receipt') { delete record.localRules; }
			if (atBaseline === 'configReceipt') { delete record.projectSettings; delete record.projectTemplate; }
			if (atBaseline === 'templateReference') { documents[0].uri = rule; }
			if (atBaseline === 'reference') { documents[1].uri = rule; }
			if (atBaseline === 'scope') { Object.assign(record.localRules!, { scope: 'f'.repeat(64) }); }
			return { baseline: atBaseline === 'repository' ? { ...baseline, repository: 'e'.repeat(64) } : baseline, matches: [] };
		};
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
		const lifetime = store.add(new DisposableStore());
		const selection = atStart === 'range' ? new Range(2, 2, 3, 6) : range;
		const result = await instantiation.invokeFunction(checkInspectorDocument, request, record, source, document.uri, selection, lifetime, markdown => markdown.value);
		lifetime.dispose();
		assert.equal(disposed, resolves);
		return { result, baselines, reads, configReads, resolves };
	} finally {
		if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		store.dispose();
	}
}

suite('Inspector navigation to a submitted local rule', () => {
	test('rechecks the whole group and reveals only the trimmed BOM/CRLF rule in a fresh model', async () => {
		for (const settings of [undefined, 'absent', 'present', 'template'] as const) {
			assert.deepEqual(await locate({ settings }), {
				result: { selection: range }, baselines: 1, reads: 2, configReads: settings === 'present' || settings === 'template' ? 1 : 0, resolves: 1,
			}, settings);
		}
	});
	test('never opens a newly added configuration or reads rules after config drift or project denial', async () => {
		for (const settings of [undefined, 'absent', 'present', 'template'] as const) {
			const present = settings === 'present' || settings === 'template';
			const cases: Scenario[] = [{ atStart: 'configChanged' }, { atStart: 'configDirty' }];
			if (present) { cases.push({ atStart: 'configDeleted' }, { disabled: true }); }
			for (const options of cases) {
				const { result, reads, configReads, resolves } = await locate({ settings, ...options });
				assert.ok(result?.warning, JSON.stringify({ settings, ...options }));
				assert.equal(reads + resolves, 0);
				assert.equal(configReads, present && (options.atStart === 'configChanged' || options.disabled) ? 1 : 0);
			}
		}
	});
	test('pins the policy before repository verification and watches for changes through editor resolution', async () => {
		for (const settings of ['absent', 'present', 'template'] as const) {
			const unproven = await locate({ settings, atStart: 'noGroup' });
			assert.ok(!unproven.result || unproven.result.warning);
			assert.equal(unproven.baselines + unproven.reads + unproven.configReads + unproven.resolves, 0);
			const checks: Scenario['atBaseline'][] = ['configReceipt', 'repository'];
			if (settings === 'template') { checks.push('templateReference'); }
			for (const atBaseline of checks) {
				const { result, baselines, reads, configReads, resolves } = await locate({ settings, atBaseline });
				assert.ok(!result || result.warning);
				assert.equal(baselines, 1);
				assert.equal(reads + configReads + resolves, 0);
			}
			const { result, resolves } = await locate({ settings, atResolve: 'config' });
			assert.equal(resolves, 1);
			assert.ok(!result || result.warning);
		}
	});
	test('requires original references, question, permissions and a successful submission before reading', async () => {
		for (const atStart of ['range', 'cached', 'question', 'denied', 'incomplete', 'scope', 'partial'] as const) {
			const { result, reads, resolves, baselines } = await locate({ atStart });
			assert.ok(!result || result.warning, atStart);
			assert.equal(reads + resolves + baselines, 0, atStart);
		}
	});
	test('changes to another rule and added or deleted files stop navigation before model resolution', async () => {
		for (const atStart of ['different', 'added', 'deleted'] as const) {
			const { result, resolves } = await locate({ atStart });
			assert.ok(result?.warning, atStart);
			assert.equal(resolves, 0, atStart);
		}
	});
	test('does not fall back to the old etag if a reference, receipt or repository changes during verification', async () => {
		for (const atBaseline of ['reference', 'scope', 'receipt', 'repository'] as const) {
			const { result, reads, resolves, baselines } = await locate({ atBaseline });
			assert.ok(!result || result.warning, atBaseline);
			assert.equal(baselines, 1, atBaseline);
			assert.equal(reads + resolves, 0, atBaseline);
		}
	});
	test('rejects edited models and late policy, session or directory changes', async () => {
		for (const options of [{ text: original.slice(1) }, { text: original + ' ' },
			...(['denied', 'dirty', 'deleted', 'uri', 'sibling'] as const).map(atResolve => ({ atResolve }))]) {
			const { result, resolves } = await locate(options);
			assert.ok(!result || result.warning, JSON.stringify(options));
			assert.equal(resolves, 1);
		}
	});
	test('old rule references still use the original disk identity check', async () => {
		assert.deepEqual(await locate({ atStart: 'legacy' }), { result: { selection: range }, baselines: 0, reads: 0, configReads: 0, resolves: 0 });
	});
});
