/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { ICodeEditor } from '../../../src/vs/editor/browser/editorBrowser.js';
import { Selection } from '../../../src/vs/editor/common/core/selection.js';
import { EditorType } from '../../../src/vs/editor/common/editorCommon.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { ConversationMemory } from '../../../src/vs/platform/ai/common/conversationMemory.js';
import { maxGitInputs, selectGitInput, type GitInputQuery } from '../../../src/vs/platform/ai/common/gitInput.js';
import { InputRecorder, readInputRecord, type InputDocument } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { reviewGitContext, submittedGitContext, submittedGitInputs } from '../../../src/vs/platform/ai/common/startReview.js';
import type { TurnBaseline } from '../../../src/vs/platform/ai/common/turnBaseline.js';
import type { IUserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import type { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { captureInitialGitInputs, gitContextDocumentsMatch, reviewGitSources, verifyGitContext } from '../../../src/vs/workbench/contrib/aiChat/browser/studioGitInputs.js';
import { StudioEditorContext } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/studioEditorContext.js';
import { toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import type { IEditorService } from '../../../src/vs/workbench/services/editor/common/editorService.js';
import { createAgentDeps, createTestAgent, MockFileService, MockWorkspaceContextService } from './helpers/testMocks.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const workspace = new MockWorkspaceContextService();
const root = workspace.getWorkspace().folders[0].uri;
const session = 'CONTEXT_PRIVATE_SESSION', request = 'CONTEXT_PRIVATE_REQUEST';
const instruction = 'CONTEXT_PRIVATE_INSTRUCTION';
const selection = '甲'.repeat(199);
const documents = [
	{ path: 'AGENTS.md', text: '\uFEFF \t\r\n  PRIVATE_ROOT\r\n第二行🙂 \t\r\n', range: [2, 3, 3, 6] },
	{ path: 'src/AGENTS.md', text: '   PRIVATE_NESTED \t\n\n', range: [1, 4, 1, 18] },
	{ path: 'src/private.ts', text: 'head\r\n  ' + selection + '🙂UNSENT', range: [2, 3, 2, 202] },
] as const;
const queries = documents.map(({ path, range }) => ({ file: digest(path), range }));
const baseline = {
	ok: true, kind: 'fingerprint', repository: digest('repo'), commit: 'a'.repeat(40), index: digest('index'),
	fingerprint: digest('saved'), sourceIdentity: digest('identity'), tracked: 3, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { maxContextTokens: 64000, maxTokens: 1024 };

// Substitute only the host's file inventory and opaque revisions. Resolve the
// recorded UTF-16 range against independently held UTF-8 source content.
function hostMatch({ file, range, cursor }: GitInputQuery) {
	const doc = documents.find(item => digest(item.path) === file);
	if (doc && cursor) {
		const version = digest(doc.text + JSON.stringify(cursor));
		return { file, version, binding: digest(version + '\0' + doc.text) };
	}
	if (!doc || !range) { return null; }
	const text = selectGitInput(doc.text.replace(/^\uFEFF/, ''), range);
	if (text === undefined) { return null; }
	const version = digest(doc.text + JSON.stringify(range));
	return { file, version, binding: digest(version + '\0' + text) };
}

type Recheck = Parameters<typeof verifyGitContext>[4];
async function assemble({ recheck, explicit = 0, start = baseline, empty = false, position = empty, change }: {
	recheck?: Recheck; explicit?: number; start?: TurnBaseline; empty?: boolean;
	position?: boolean; change?: 'moved' | 'edited' | 'language' | 'header' | 'missing' | 'unbound' | 'multiple';
} = {}) {
	const files = new MockFileService();
	const uri = URI.joinPath(root, documents[2].path);
	const model = createTextModel(documents[2].text, null, {}, uri);
	let column = 3;
	const select = () => new Selection(2, column, 2, position ? column : model.getLineMaxColumn(2));
	const control = upcastPartial<ICodeEditor>({
		getEditorType: () => EditorType.ICodeEditor, getModel: () => model, getSelection: select,
		getSelections: () => change === 'multiple' ? [select(), select()] : [select()],
	});
	const editors = upcastPartial<IEditorService>({ activeTextEditorControl: control });
	const editor = new StudioEditorContext(editors);
	const context = new AIContextService(editor, files, new NullLogService(), upcastPartial<IWorkspaceContextService>(workspace),
		upcastPartial<IUserMemoryStore>({ list: async () => [] }));
	try {
		for (const doc of documents) {
			if (!empty || doc.path === documents[2].path) { await files.writeFile(URI.joinPath(root, doc.path), VSBuffer.fromString(doc.text)); }
		}
		// The internal rule and configuration are visible to this request but
		// cannot consume the tracked source lookup budget.
		await files.writeFile(URI.joinPath(root, '.ai-studio/rules/local.md'), VSBuffer.fromString('PRIVATE_LOCAL'));
		const native: InputDocument[] = [];
		const recorder = new InputRecorder(session, request, documents => native.push(...documents));
		recorder.data.baseline = start;
		recorder.source({ kind: 'instruction', treatment: 'included' });
		const versions = Array.from({ length: explicit }, (_, variable) => {
			recorder.source({ kind: 'file', treatment: 'included', variable, bytes: 1, resource: variable, root: 1 });
			return { variable, query: { file: digest('file-' + variable) }, version: digest('version-' + variable) };
		});
		const calls: { queries: readonly GitInputQuery[]; repository: string }[] = [];
		const initialCalls: (readonly GitInputQuery[])[] = [];
		const initial = await captureInitialGitInputs(root, [], () => editors, async queries => {
			initialCalls.push(queries);
			return { baseline: start, matches: queries.map(query => change === 'missing' ? null : hostMatch(query)) };
		});
		if (change === 'moved') { column++; }
		if (change === 'edited') { model.setValue(documents[2].text + '!'); }
		if (change === 'language') { model.setLanguage('typescript'); }
		const user = instruction + 'x'.repeat(explicit);
		recorder.expectGitInputs(user, versions, (inputs, slots) => verifyGitContext(root, start, inputs, slots, async (batch, repository) => {
			calls.push({ queries: batch, repository });
			return recheck ? recheck(batch, repository) : { baseline, matches: batch.map(hostMatch) };
		}, initial.cursor), position && change !== 'unbound' ? { text: user, version: digest(user) } : undefined);
		const memory = new ConversationMemory();
		memory.addTurn(user, 'PRIVATE_ROOT');
		const messages = await context.buildContext({
			instruction: user, inputRecorder: recorder, memory, topK: 5, project: {
				root, target: uri, trusted: true, promptTemplate: 'PRIVATE_TEMPLATE\nPRIVATE_ROOT',
				configUri: URI.joinPath(root, '.ai-studio/config.json'), configDisk: 7,
			},
		});
		if (change === 'header') {
			messages[0].content = String(messages[0].content).replace('line 2, col 3', 'line 2, col 4');
		}
		await recorder.prepareGitContext(messages[0]);
		await recorder.prepareGitContext(messages[0]);
		const observe = (provider: 'openai' | 'anthropic' = 'openai') =>
			new ModelRequestTrace(provider, recorder.observe('chat', { messages, tools: [], options }));
		const reload = () => {
			const persisted = JSON.stringify(recorder.data);
			assert.doesNotMatch(persisted, /PRIVATE|AGENTS\.md|private\.ts|UNSENT|file:\/\/|binding|第二行|甲/);
			const record = readInputRecord(JSON.parse(persisted), session, request);
			assert.ok(record);
			return record;
		};
		const send = () => {
			const trace = observe();
			trace.submitted(JSON.stringify({ messages }));
			trace.response(200);
			const record = reload();
			assert.equal(record.attempts.at(-1)?.status, 200);
			return record;
		};
		return { recorder, initialCalls, calls, messages, observe, reload, send, native };
	} finally {
		context.dispose();
		model.dispose();
		files.dispose();
	}
}

suite('Tracked system sources in the submitted request', () => {
	test('stopping the agent cancels the in-flight system read and ignores a late, otherwise valid match', async () => {
		const files = new MockFileService();
		await files.writeFile(URI.joinPath(root, documents[0].path), VSBuffer.fromString(documents[0].text));
		const deps = createAgentDeps({ fileService: files });
		const context = new AIContextService({ _serviceBrand: undefined, readActiveEditor: () => undefined }, files,
			deps.logService, deps.workspaceContextService, upcastPartial<IUserMemoryStore>({ list: async () => [] }));
		const recorder = new InputRecorder(session, request);
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.data.baseline = baseline;
		const started = new DeferredPromise<void>();
		const late = new DeferredPromise<void>();
		let cancellations = 0;
		let requests = 0;
		recorder.expectGitInputs(instruction, [], (inputs, slots, token) => verifyGitContext(root, baseline, inputs, slots, async batch => {
			const listener = token.onCancellationRequested(() => cancellations++);
			try {
				await started.complete();
				await late.p;
				return { baseline, matches: batch.map(hostMatch) };
			} finally { listener.dispose(); }
		}));
		deps.aiModelService.streamChat = () => { requests++; throw new Error('unexpected model request'); };
		const agent = createTestAgent({ ...deps, contextService: context });
		try {
			const turn = agent.run(instruction, { inputRecorder: recorder });
			await Promise.race([started.p, turn]);
			assert.ok(started.isSettled);
			agent.stop();
			assert.equal(cancellations, 1);
			await late.complete();
			await turn;
			assert.equal(requests, 0);
			assert.equal(recorder.data.cancelled, true);
			assert.equal(recorder.data.gitContext, undefined);
			assert.equal(recorder.data.sources.find(s => s.kind === 'rules')?.bytes, undefined);
			assert.deepEqual(recorder.data.attempts, []);
		} finally {
			if (!late.isSettled) { await late.complete(); }
			agent.dispose();
			context.dispose();
			files.dispose();
		}
	});

	test('binds trimmed root and nested rules and a clipped editor selection in one read, independent of template and history', async () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			const { calls, messages, observe, reload } = await assemble();
			const system = messages[0].content;
			assert.ok(typeof system === 'string');
			assert.match(system, /PRIVATE_TEMPLATE\nPRIVATE_ROOT.*PRIVATE_LOCAL.*PRIVATE_ROOT\r\n第二行🙂\n.*PRIVATE_NESTED\n.*Selection: 甲{199}\n/s);
			assert.doesNotMatch(system, /UNSENT|�/);
			assert.deepEqual(calls, [{ queries, repository: baseline.repository }]);
			const trace = observe(provider);
			trace.submitted(JSON.stringify(provider === 'openai' ? { messages } : {
				system: [{ type: 'text', text: system }], messages: messages.slice(1),
			}));
			assert.deepEqual(submittedGitContext(reload()), []);
			trace.response(200);
			const restored = reload();
			assert.deepEqual(submittedGitInputs(restored), []);
			const verified = submittedGitContext(restored);
			assert.deepEqual(verified.map(item => item.query), queries);
			assert.deepEqual(verified.map(item => restored.sources[item.source].bytes),
				[Buffer.byteLength('PRIVATE_ROOT\r\n第二行🙂'), Buffer.byteLength('PRIVATE_NESTED'), Buffer.byteLength(selection)]);
			assert.deepEqual(reviewGitContext(restored, baseline, queries.map(hostMatch)).map(item => [item.kind, item.state, item.truncated]),
				[['rules', 'same', false], ['rules', 'same', false], ['editor', 'same', true]]);
		}
	});

	test('rejects a mismatched reference, same-line path substitution or changed column in restored sources', async () => {
		const { send, native } = await assemble();
		const saved = send();
		const receipt = saved.gitContext!;
		assert.ok(await gitContextDocumentsMatch(root, saved, native));
		assert.ok(!await gitContextDocumentsMatch(root, saved, undefined));
		assert.ok(!await gitContextDocumentsMatch(URI.joinPath(root, 'other'), saved, native));
		const [one, two] = receipt.versions;
		const substitute = (query: GitInputQuery) => ({
			...saved, gitContext: { ...receipt, versions: [{ ...two, query, version: one.version }] },
		});
		// Keep the original lines, columns and source index. Change the file key only.
		const swapped = substitute({ ...two.query, file: one.query.file });
		assert.ok(readInputRecord(swapped, session, request));
		assert.ok(!await gitContextDocumentsMatch(root, swapped, native));
		assert.ok(!await gitContextDocumentsMatch(root, substitute({ ...two.query, range: [1, 3, 1, 17] }), native));
		const index = saved.sources[two.source].document!;
		const wrongReference = [...native];
		wrongReference[index] = { ...native[index], uri: URI.joinPath(root, 'CLAUDE.md') };
		assert.ok(!await gitContextDocumentsMatch(root, saved, wrongReference));
		wrongReference[index] = { ...native[index], ranges: [...native[index].ranges, ...native[index].ranges] };
		assert.ok(!await gitContextDocumentsMatch(root, saved, wrongReference));
	});

	test('equal byte counts, repeated rule text and identical historical instructions cannot replace the original message pair', async () => {
		for (const change of ['system', 'history', 'detached']) {
			const { messages, observe, reload } = await assemble();
			assert.equal(messages[1].content, messages.at(-1)?.content);
			if (change === 'history') { [messages[1], messages[3]] = [messages[3], messages[1]]; }
			if (change === 'detached') { messages[0] = { ...messages[0] }; }
			const trace = observe();
			const wire = JSON.stringify({ messages });
			const payload = change === 'system' ? wire.replace('PRIVATE_NESTED', 'PRIVATE_EDITED') : wire;
			if (change === 'system') { assert.notEqual(payload, wire); }
			assert.equal(Buffer.byteLength(payload), Buffer.byteLength(wire));
			trace.submitted(payload);
			trace.response(200);
			assert.equal(reload().gitContext, undefined, change);
		}
	});

	test('a compatibility retry with altered system text retains only the matching explicit input', async () => {
		const { observe, messages, reload } = await assemble({ explicit: 1 });
		const trace = observe();
		const wire = JSON.stringify({ messages });
		trace.submitted(wire);
		trace.response(400);
		assert.deepEqual(submittedGitContext(reload()), []);
		trace.retry();
		trace.submitted(wire.replace('PRIVATE_NESTED', 'PRIVATE_EDITED'));
		trace.response(200);
		const restored = reload();
		assert.equal(restored.gitInputs?.attempt, 2);
		assert.equal(restored.gitContext, undefined);
	});

	test('changed or unavailable baselines and denied reads leave chat and explicit evidence intact', async () => {
		for (const recheck of [
			async batch => ({ baseline: { ...baseline, sourceIdentity: digest('new identity') }, matches: batch.map(hostMatch) }),
			async batch => ({ baseline: { ...baseline, fingerprint: digest('new bytes') }, matches: batch.map(hostMatch) }),
			async () => ({ matches: [] }),
			async () => ({ baseline: { ok: false, reason: 'permission' }, matches: [] }),
			async () => { throw new Error('Read unavailable'); },
			async batch => ({ baseline, matches: batch.map(hostMatch).reverse() }),
		] satisfies Recheck[]) {
			const { calls, send } = await assemble({ explicit: 1, recheck });
			assert.equal(calls.length, 1);
			const restored = send();
			assert.equal(restored.gitContext, undefined);
			assert.equal(submittedGitInputs(restored).length, 1);
		}
	});

	test('untracked or changed fragments never borrow matches from another source in the same batch', async () => {
		const { send } = await assemble({ recheck: async batch => ({
			baseline, matches: [null, { ...hostMatch(batch[1])!, binding: digest('different text') }, hostMatch(batch[2])],
		}) });
		const record = send();
		assert.deepEqual(submittedGitContext(record).map(entry => entry.query), [queries[2]]);
	});

	test('a cursor-only prompt records a position, never a selection or a full-file attachment', async () => {
		const { send, calls, initialCalls, native, messages } = await assemble({ empty: true });
		assert.match(String(messages[0].content), /Cursor: line 2, col 3\n/);
		assert.doesNotMatch(String(messages[0].content), /Selection: |UNSENT|甲/);
		const record = send();
		assert.deepEqual(calls, [], 'a position must not trigger another checkout read');
		const verified = submittedGitContext(record);
		assert.equal(verified.length, 1);
		assert.deepEqual(verified[0].query, { file: digest(documents[2].path), cursor: [2, 3] });
		assert.deepEqual(initialCalls, [[verified[0].query]]);
		const { source } = verified[0];
		assert.equal(record.sources[source].treatment, 'path');
		assert.equal(record.sources[source].bytes, undefined);
		assert.equal(record.attempts[0].scope?.sources[source], 'path');
		assert.equal(record.question?.attempt, record.gitContext?.attempt);
		assert.deepEqual(reviewGitContext(record, baseline, [hostMatch(verified[0].query)]),
			[{ kind: 'editor', source, state: 'same', line: 2, endLine: 2, cursorColumn: 3, truncated: false }]);
		const saved = reviewGitSources(record);
		const other = structuredClone(record);
		other.sources[source].model = 123;
		assert.ok(!saved.current(other));
		assert.ok(await gitContextDocumentsMatch(root, record, native));
	});

	test('a missing, ambiguous or changed cursor cannot become a selection or trigger a fresh lookup', async () => {
		for (const change of ['moved', 'edited', 'language', 'header', 'missing', 'unbound', 'multiple'] as const) {
			const { send, calls, initialCalls } = await assemble({ empty: true, change });
			const saved = send();
			assert.equal(saved.gitContext, undefined, change);
			assert.equal(saved.sources.find(item => item.kind === 'editor')?.bytes, undefined);
			assert.deepEqual(calls, [], change);
			assert.equal(initialCalls[0].length, change === 'multiple' ? 0 : 1, change);
		}
	});

	test('a wire edit or compatibility retry cannot reuse a position from a different prompt', async () => {
		const { messages, observe, reload } = await assemble({ empty: true });
		const trace = observe();
		const payload = JSON.stringify({ messages });
		trace.submitted(payload);
		trace.response(400);
		assert.deepEqual(submittedGitContext(reload()), []);
		trace.retry();
		const altered = payload.replace('line 2, col 3', 'line 2, col 4');
		assert.notEqual(altered, payload);
		trace.submitted(altered);
		trace.response(200);
		assert.equal(reload().gitContext, undefined);
	});

	test('cursor evidence binds the original request, document identity, empty range and source treatment', async () => {
		const { send, native } = await assemble({ empty: true });
		const saved = send();
		const entry = saved.gitContext!.versions[0];
		const index = saved.sources[entry.source].document!;
		const invalid = (record: unknown) => assert.equal(readInputRecord(record, session, request), undefined);
		invalid({ ...saved, question: undefined });
		for (const mutation of [{ bytes: 0 }, { bytes: 1 }, { model: undefined }, { version: undefined }, { treatment: 'included' }, { endLine: 3 }, { snippet: 123 }]) {
			const record = structuredClone(saved);
			Object.assign(record.sources[entry.source], mutation);
			invalid(record);
		}
		for (const change of ['question', 'scope', 'column', 'file', 'model'] as const) {
			const record = structuredClone(saved);
			if (change === 'question') { Object.assign(record.question!, { version: digest('another request') }); }
			if (change === 'scope') { Object.assign(record.gitContext!.versions[0], { cursorScope: digest('other') }); }
			if (change === 'column') { Object.assign(record.gitContext!.versions[0].query, { cursor: [2, 4] }); }
			if (change === 'file') { Object.assign(record.gitContext!.versions[0].query, { file: digest('other.ts') }); }
			if (change === 'model') { record.sources[entry.source].model = 1234; }
			assert.ok(!await gitContextDocumentsMatch(root, record, native), change);
		}
		const documents = [...native];
		documents[index] = { ...native[index], ranges: [new Selection(2, 3, 2, 4)] };
		assert.ok(!await gitContextDocumentsMatch(root, saved, documents));
		const match = hostMatch(entry.query)!;
		assert.equal(reviewGitContext(saved, baseline, [{ ...match, version: digest('new file') }])[0].state, 'different');
		assert.equal(reviewGitContext(saved, baseline, [null])[0].state, 'unavailable');
	});

	test('the initial query batch never reads an unrelated editor or displaces an explicit attachment', async () => {
		const entries = Array.from({ length: maxGitInputs }, (_, n) => toFileVariableEntry(URI.joinPath(root, n + '.ts')));
		let inspected = 0;
		const calls: (readonly GitInputQuery[])[] = [];
		const unavailable = () => { inspected++; throw new Error('No active text editor'); };
		const lookup = async (queries: readonly GitInputQuery[]) => {
			calls.push(queries);
			return { baseline, matches: queries.map(() => null) };
		};
		const full = await captureInitialGitInputs(root, entries, unavailable, lookup);
		assert.ok(full.verifier && !full.cursor);
		assert.deepEqual(calls[0], entries.map((_, n) => ({ file: digest(n + '.ts') })));
		await captureInitialGitInputs(undefined, entries, unavailable, lookup);
		assert.deepEqual(calls[1], []);
		assert.equal(inspected, 0);
		const result = await captureInitialGitInputs(root, entries.slice(0, 1), unavailable, lookup);
		assert.ok(result.verifier && !result.cursor);
		assert.deepEqual(calls[2], [{ file: digest('0.ts') }]);
		assert.equal(inspected, 1);
		const replay = await captureInitialGitInputs(root, entries.slice(0, 1), undefined, lookup);
		assert.ok(replay.verifier && !replay.cursor);
		assert.deepEqual(calls[3], calls[2]);
	});

	test('verified rules and explicit files keep their slots ahead of the cursor', async () => {
		for (const explicit of [0, maxGitInputs - 2, maxGitInputs] as const) {
			const { calls, send } = await assemble({ position: true, explicit });
			const saved = send();
			const automatic = submittedGitContext(saved);
			assert.equal(submittedGitInputs(saved).length, explicit);
			assert.deepEqual(calls.map(c => c.queries), explicit === maxGitInputs ? [] : [queries.slice(0, 2)]);
			assert.equal(automatic.length, Math.min(3, maxGitInputs - explicit));
			assert.equal(automatic.some(item => !!item.query.cursor), explicit === 0);
		}
	});

	test('no second read without extra text, a valid start or free slots, and one bounded batch otherwise', async () => {
		for (const settings of [{ empty: true, change: 'unbound' }, { start: { ok: false, reason: 'dirty' } }, { explicit: maxGitInputs }] as const) {
			const { calls, send } = await assemble(settings);
			assert.deepEqual(calls, []);
			assert.equal(send().gitContext, undefined);
		}
		const { calls, send } = await assemble({ explicit: maxGitInputs - 1 });
		assert.deepEqual(calls, [{ queries: queries.slice(0, 1), repository: baseline.repository }]);
		const record = send();
		assert.equal(submittedGitInputs(record).length, maxGitInputs - 1);
		assert.deepEqual(submittedGitContext(record).map(entry => entry.query), [queries[0]]);
	});
});
