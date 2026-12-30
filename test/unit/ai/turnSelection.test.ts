/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { ICodeEditor } from '../../../src/vs/editor/browser/editorBrowser.js';
import { OffsetRange } from '../../../src/vs/editor/common/core/ranges/offsetRange.js';
import { Selection } from '../../../src/vs/editor/common/core/selection.js';
import type { ICursorSelectionChangedEvent } from '../../../src/vs/editor/common/cursorEvents.js';
import { EditorType, type IModelChangedEvent } from '../../../src/vs/editor/common/editorCommon.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import { maxAttemptTextLength } from '../../../src/vs/platform/ai/common/attemptSelection.js';
import { maxGitInputPrefixBytes, type GitInputQuery } from '../../../src/vs/platform/ai/common/gitInput.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { captureGitBaseline, captureGitInputs } from '../../../src/vs/platform/ai/node/gitBaseline.js';
import { inspectTurnContents } from '../../../src/vs/platform/ai/node/turnContents.js';
import { gitInputAttachmentsMatch, gitInputCandidates, matchGitInput, reviewGitSources, verifyGitContext } from '../../../src/vs/workbench/contrib/aiChat/browser/studioGitInputs.js';
import { captureQuestion, checkQuestion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioQuestion.js';
import { canCompareTurn, originalSelection, watchTurnSelection } from '../../../src/vs/workbench/contrib/aiChat/browser/studioTurnSelection.js';
import { toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import type { IChatRequestModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';
import { ChatRequestTextPart } from '../../../src/vs/workbench/contrib/chat/common/requestParser/chatParserTypes.js';

const name = 'PRIVATE_选区.ts';
const question = 'PRIVATE_提问';
const context = 'PRIVATE_上下文';
const selected = '甲🌱乙';
const before = context + '\r\n+' + selected + '-\r\n' + selected + '\r\nPRIVATE_TAIL';
const initial = [2, 2, 2, 6] as const;
const proposed = [2, 1, 2, 7] as const;
type Interval = NonNullable<GitInputQuery['range']>;

function capture(root: URI, queries: readonly GitInputQuery[]) {
	return captureGitInputs({ roots: [root], isCurrent: () => true }, new AbortController().signal, queries);
}

async function submit(root: URI, automatic = true) {
	const file = URI.joinPath(root, name);
	const entries = [toFileVariableEntry(file, new Selection(...initial))];
	const candidates = await gitInputCandidates(root, entries);
	const { baseline, matches } = await capture(root, candidates.map(item => item.query));
	assert.ok(baseline.ok);
	const input = await matchGitInput(candidates, matches, 0, file, selected);
	assert.ok(input);
	const sessionResource = LocalChatSessionUri.forSession('private');
	const request = upcastPartial<IChatRequestModel>({
		id: 'turn', session: upcastPartial<IChatRequestModel['session']>({ sessionResource }),
		shouldBeBlocked: upcastPartial<IChatRequestModel['shouldBeBlocked']>({ get: () => false }), attempt: 0,
		message: { text: question, parts: [new ChatRequestTextPart(new OffsetRange(0, question.length), new Selection(1, 1, 1, question.length + 1), question)] },
	});
	const recorder = new InputRecorder(sessionResource.toString(), request.id);
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.source({ kind: 'selection', treatment: 'included', variable: 0, bytes: Buffer.byteLength(selected), line: 2, endLine: 2,
		identity: hash(entries[0].id), root: hash(root.toString()), resource: hash(file.toString()) });
	const system = { role: 'system', content: SYSTEM_PROMPT + (automatic ? context : '') } as const;
	const user = { role: 'user', content: question + '\n\n' + selected } as const;
	recorder.expectGitInputs(user.content, [input], (inputs, slots) => verifyGitContext(root, baseline, inputs, slots,
		queries => capture(root, queries)), await captureQuestion(request, question));
	if (automatic) {
		recorder.document({ kind: 'editor', treatment: 'included', model: 1, version: 1 }, file, root, new Selection(1, 1, 1, context.length + 1),
			system, { offset: SYSTEM_PROMPT.length, length: context.length });
	}
	recorder.bindInstruction(user);
	await recorder.prepareGitContext(system);
	const messages = [system, user];
	const trace = new ModelRequestTrace('openai', recorder.observe('chat', { messages, tools: [], options: { maxTokens: 1024, maxContextTokens: 64000 } }));
	trace.submitted(JSON.stringify({ messages }));
	trace.response(200);
	const record = readInputRecord(JSON.parse(JSON.stringify(recorder.data)), sessionResource.toString(), request.id);
	assert.ok(record?.question && record.gitInputs);
	assert.equal(!!record.gitContext, automatic);
	Object.assign(request, { response: { isComplete: true, isCanceled: false, requestId: request.id, result: { metadata: { studioInput: record } } } });
	assert.ok(await gitInputAttachmentsMatch(root, record, entries));
	const source = originalSelection(record, entries);
	assert.ok(source);
	return { record, request, source, file, entries };
}

function active(store: DisposableStore, file: URI, range: Interval = proposed, text = before) {
	const lifetime = store.add(new DisposableStore());
	const model = store.add(createTextModel(text, null, {}, file));
	const cursor = store.add(new Emitter<ICursorSelectionChangedEvent>());
	const change = store.add(new Emitter<IModelChangedEvent>());
	const switched = store.add(new Emitter<void>());
	const closed = store.add(new Emitter<void>());
	const state = { model, selections: [new Selection(...range)] };
	const editor = upcastPartial<ICodeEditor>({
		getEditorType: () => EditorType.ICodeEditor, getModel: () => state.model,
		getSelections: () => state.selections, getSelection: () => state.selections[0],
		onDidChangeCursorSelection: cursor.event, onDidChangeModel: change.event, onDidDispose: closed.event,
	});
	const editors = { activeTextEditorControl: editor as ICodeEditor | undefined, onDidActiveEditorChange: switched.event };
	return { editors, state, cursor, change, switched, closed, lifetime };
}

suite('Reviewing a submitted selection against the active editor', () => {
	let root: URI;
	let turn: Awaited<ReturnType<typeof submit>>;
	let store: DisposableStore;
	const allowed = () => true;

	suiteSetup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		root = URI.file(await realpath(await mkdtemp(join(tmpdir(), 'studio 临时选区-'))));
		const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
			cwd: root.fsPath, timeout: 5000, stdio: 'pipe',
			env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' },
		});
		git('init', '--quiet', '--template=');
		const path = join(root.fsPath, name);
		await writeFile(path, '\uFEFF' + before);
		await chmod(path, 0o644);
		git('add', '--', name);
		git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture');
		turn = await submit(root);
	});
	suiteTeardown(async () => { if (root) { await rm(root.fsPath, { recursive: true, force: true }); } });
	setup(() => { store = new DisposableStore(); });
	teardown(() => store.dispose());

	test('only rechecks and reads unambiguous single-selection tasks with a live grant', async () => {
		const { source, file, record } = await submit(root, false);
		assert.ok(canCompareTurn(record));
		assert.ok(!canCompareTurn(turn.record));
		for (const change of [{ stopped: { diskFiles: 0, editorFiles: 0 } }, { cancelled: true }, { limited: true }, { retryOf: 1 },
			{ attempts: [...record.attempts, ...record.attempts] }, { gitInputs: undefined },
			{ sources: [record.sources[0]] }, { question: undefined }]) {
			assert.ok(!canCompareTurn({ ...record, ...change }));
		}
		const { editors, lifetime, state } = active(store, file);
		const watch = watchTurnSelection(editors, root, source, lifetime, () => {})!;
		const { matches } = await capture(root, watch.queries);
		assert.ok(watch.eligible);
		const verified = matches.map(match => { assert.ok(match); return match; });
		assert.equal(await watch.read(verified, () => false), undefined);
		assert.equal(await watch.read(verified.slice(0, 2), allowed), undefined);
		assert.deepEqual(await watch.read(verified, allowed), { uri: file, path: name, before });
		const pending = watch.read(verified, allowed);
		state.selections = [new Selection(...initial)];
		assert.equal(await pending, undefined);
		const same = active(store, file, initial);
		const unchanged = watchTurnSelection(same.editors, root, source, same.lifetime, () => {})!;
		assert.ok(unchanged.eligible);
		assert.equal(await unchanged.read(verified, allowed), undefined);
		const sameMatches = [verified[0], verified[0], verified[2]];
		assert.deepEqual(await unchanged.read(sameMatches, allowed), { uri: file, path: name, before });
	});

	test('pins the submitted question and ordered explicit and automatic queries, including changes outside the Git fingerprint', async () => {
		const { file, record, request } = turn;
		const checked = await checkQuestion(request, record);
		assert.equal(checked?.(), 'same');
		const copy = structuredClone(record);
		const review = reviewGitSources(copy);
		assert.deepEqual(review.queries, [record.gitInputs!.versions[0].query, record.gitContext!.versions[0].query]);
		const { matches } = await capture(root, review.queries);
		assert.ok(review.current(record) && review.matches(matches));
		for (const changed of [matches.slice(1), [...matches].reverse(), [matches[0], null]]) { assert.ok(!review.matches(changed)); }
		assert.ok(!review.current({ ...record, cancelled: true }));
		assert.ok(!review.current({ ...record, baseline: undefined }));
		assert.ok(!review.current({ ...record, gitContext: undefined }));
		assert.ok(!review.current({ ...record, question: { ...record.question!, version: 'a'.repeat(64) } }));
		Object.assign(copy.gitInputs!.versions[0].query, { range: proposed });
		assert.ok(!review.current(copy));
		assert.deepEqual(review.queries[0].range, initial);
		const baseline = () => captureGitBaseline({ roots: [root], isCurrent: allowed }, new AbortController().signal);
		const index = join(root.fsPath, '.git', 'index');
		const original = await readFile(index);
		try {
			await chmod(file.fsPath, 0o600);
			assert.deepEqual(await baseline(), record.baseline);
			assert.ok(!review.matches((await capture(root, review.queries)).matches));
		} finally { await chmod(file.fsPath, 0o644); }
		assert.deepEqual(await readFile(index), original);
	});

	test('requires one complete selected attachment and a successful answer for the original turn', async () => {
		const { entries, record, file } = turn;
		for (const patch of [
			{ question: undefined }, { cancelled: true }, { limited: true }, { gitInputs: undefined },
			{ attempts: record.attempts.map(attempt => ({ ...attempt, status: 403 })) },
			{ sources: [...record.sources, { ...record.sources[1], variable: 1 }] },
			{ question: { ...record.question!, attempt: 2 } },
		]) {
			assert.equal(originalSelection({ ...record, ...patch }, entries), undefined);
		}
		for (const patch of [{ treatment: 'truncated' }, { bytes: 0 }, { bytes: maxGitInputPrefixBytes + 1 }]) {
			const changed = structuredClone(record);
			Object.assign(changed.sources[1], patch);
			assert.equal(originalSelection(changed, entries), undefined);
		}
		const foreign = [toFileVariableEntry(URI.joinPath(root, 'else.ts'), new Selection(...initial))];
		assert.ok(!await gitInputAttachmentsMatch(root, record, foreign));
		assert.equal(originalSelection(record, foreign), undefined);
		assert.equal(originalSelection(record, [{ ...foreign[0], id: entries[0].id }]), undefined);
		assert.equal(originalSelection(record, [{ ...entries[0], id: foreign[0].id }]), undefined);
		assert.equal(originalSelection(record, []), undefined);
		assert.equal(originalSelection(record, [toFileVariableEntry(file)]), undefined);
		assert.equal(originalSelection(record, [toFileVariableEntry(file, new Selection(...proposed))]), undefined);
	});

	test('pins explicit and automatic source metadata even if the saved Git queries are unchanged', () => {
		const { record, request } = turn;
		const explicit = record.sources.findIndex(item => item.variable === record.gitInputs!.versions[0].variable);
		const automatic = record.gitContext!.versions[0].source;
		for (const index of [explicit, automatic]) {
			const copy = structuredClone(record);
			const review = reviewGitSources(copy);
			assert.ok(review.current(record));
			const item = copy.sources[index];
			assert.ok(item.bytes && item.bytes > 1);
			item.bytes--;
			const restored = readInputRecord(copy, request.session.sessionResource.toString(), request.id);
			assert.ok(restored);
			assert.deepEqual(review.queries, reviewGitSources(restored).queries);
			assert.ok(!review.current(restored), item.kind);
		}
	});

	test('uses the same verified checkout for automatic context and both ranges, then drops the result if the question changes', async () => {
		const { source, file, record, request } = turn;
		const { editors, lifetime, cursor } = active(store, file);
		const watch = watchTurnSelection(editors, root, source, lifetime, () => assert.fail())!;
		const review = reviewGitSources(record);
		const queries = [...review.queries, ...watch.queries.slice(1)];
		const observation = await inspectTurnContents({ roots: [root], isCurrent: allowed }, new AbortController().signal, record.baseline, queries);
		assert.ok(observation.contents && review.matches(observation.matches.slice(0, review.queries.length)));
		const [original, automatic, current, full] = observation.matches;
		assert.ok(original && automatic && current && full);
		assert.equal(await watch.compare([original, automatic, full], allowed), undefined);
		const native = upcastPartial<IChatRequestModel>({ ...request, message: { ...request.message } });
		const questionState = await checkQuestion(native, record);
		const valid = () => questionState?.() === 'same' && review.current(record);
		cursor.fire(upcastPartial({}));
		assert.equal((await watch.compare([original, current, full], valid))?.relation, 'expanded');
		const checking = watch.compare([original, current, full], valid);
		Object.assign(native.message, { text: 'edited' });
		assert.equal(questionState?.(), 'different');
		assert.equal(await checking, undefined);
		assert.doesNotMatch(JSON.stringify(observation), /PRIVATE|甲|乙|🌱|file:\/\/|studio 临时选区/);
	});

	test('reports only relative positions and UTF-8 byte counts in all six cases, including CRLF and identical repeated text', async () => {
		const { source, file, record } = turn;
		const cases = [
			[initial, 'same', selected], [[3, 1, 3, 5], 'moved', selected],
			[proposed, 'expanded', '+' + selected + '-'], [[2, 3, 2, 5], 'reduced', '🌱'],
			[[2, 5, 3, 2], 'overlap', '乙-\r\n甲'], [[2, 6, 3, 1], 'separate', '-\r\n'],
		] as const;
		for (const [range, relation, text] of cases) {
			const { editors, lifetime } = active(store, file, range);
			const watch = watchTurnSelection(editors, root, source, lifetime, () => assert.fail());
			assert.ok(watch && !watch.tooLarge && watch.current());
			assert.deepEqual(watch.queries, [{ file: source.file, range: initial }, { file: source.file, range }, { file: source.file }]);
			const saved = await capture(root, watch.queries);
			assert.deepEqual(saved.baseline, record.baseline);
			const result = await watch.compare(saved.matches, allowed);
			assert.deepEqual(result, { relation, original: { range: initial, bytes: Buffer.byteLength(selected) }, current: { range, bytes: Buffer.byteLength(text) } });
			assert.doesNotMatch(JSON.stringify([record, result]), /PRIVATE|甲|乙|🌱|file:\/\/|studio 临时选区/);
			lifetime.dispose();
			assert.ok(!watch.current());
		}
	});

	test('requires all three Git bindings, the original file version and unchanged editor content beyond either range', async () => {
		const { source, file } = turn;
		const observe = (text: string, original = source) => {
			const { editors, lifetime } = active(store, file, proposed, text);
			return watchTurnSelection(editors, root, original, lifetime, () => assert.fail())!;
		};
		const watch = observe(before);
		const { matches } = await capture(root, watch.queries);
		const prefix = { bytes: maxGitInputPrefixBytes, binding: 'f'.repeat(64) };
		for (const i of [0, 1]) {
			const truncated = [...matches];
			truncated[i] = { ...matches[i]!, prefix };
			assert.equal(await watch.compare(truncated, allowed), undefined);
		}
		for (let i = 0; i < 3; i++) {
			const changed = [...matches];
			changed[i] = { ...matches[i]!, binding: 'a'.repeat(64) };
			assert.equal(await watch.compare(changed, allowed), undefined);
			changed[i] = null;
			assert.equal(await watch.compare(changed, allowed), undefined);
		}
		for (const original of [{ ...source, version: 'b'.repeat(64) }, { ...source, bytes: source.bytes - 1 }]) {
			assert.equal(await observe(before, original).compare(matches, allowed), undefined);
		}
		for (const text of [before.replace('TAIL', 'HEAD'), before.replace('甲', '丙'), before + '\0', before + '\uD800']) {
			assert.equal(await observe(text).compare(matches, allowed), undefined);
		}
		const large = observe(before.padEnd(maxAttemptTextLength + 1));
		assert.ok(large.tooLarge);
		assert.equal(await large.compare(matches, allowed), undefined);
	});

	test('refuses missing or ambiguous editor state and invalid positions', async () => {
		const { source, file } = turn;
		const observe = ({ editors, lifetime }: ReturnType<typeof active>) => watchTurnSelection(editors, root, source, lifetime, () => assert.fail());
		const absent = active(store, file);
		absent.editors.activeTextEditorControl = undefined;
		assert.equal(observe(absent), undefined);
		assert.equal(observe(active(store, URI.joinPath(root, 'other.ts'))), undefined);
		assert.equal(observe(active(store, file, [2, 2, 2, 2])), undefined);
		const multi = active(store, file);
		multi.state.selections.push(new Selection(...initial));
		assert.equal(observe(multi), undefined);
		const { matches } = await capture(root, observe(active(store, file))!.queries);
		for (const range of [[2, 4, 2, 6], [2, 2, 2, 8], [2, 1, 9, 2]] as const) {
			assert.equal(await observe(active(store, file, range))!.compare(matches, allowed), undefined);
		}
	});

	test('invalidates stale reads on scope loss or editor changes during hashing, and releases subscriptions on close', async () => {
		const { source, file } = turn;
		const { matches } = await capture(root, [{ file: source.file, range: initial }, { file: source.file, range: proposed }, { file: source.file }]);
		for (const action of ['deny', 'revoke', 'move', 'switch', 'edit', 'model', 'close', 'dispose']) {
			const { editors, lifetime, state, cursor, switched, closed, change } = active(store, file);
			let valid = action !== 'deny';
			let invalidated = 0;
			let reads = 0;
			const read = state.model.getValue.bind(state.model);
			state.model.getValue = () => { reads++; return read(); };
			const watch = watchTurnSelection(editors, root, source, lifetime, () => { invalidated++; lifetime.dispose(); })!;
			const pending = watch.compare(matches, () => valid);
			assert.equal(reads, valid ? 1 : 0, action);
			switch (action) {
				case 'revoke': valid = false; break;
				case 'move': state.selections = [new Selection(...initial)]; cursor.fire(upcastPartial({})); break;
				case 'switch': editors.activeTextEditorControl = undefined; switched.fire(); break;
				case 'edit': state.model.setValue(before + '!'); break;
				case 'model': state.model = store.add(createTextModel(before, null, {}, file)); change.fire(upcastPartial({})); break;
				case 'close': closed.fire(); break;
				case 'dispose': lifetime.dispose(); break;
			}
			assert.equal(await pending, undefined, action);
			assert.equal(invalidated, ['deny', 'revoke', 'dispose'].includes(action) ? 0 : 1, action);
			lifetime.dispose();
			assert.ok(!watch.current() && !cursor.hasListeners() && !switched.hasListeners() && !change.hasListeners() && !closed.hasListeners());
			state.model.setValue('closed');
			assert.equal(await watch.compare(matches, allowed), undefined);
		}
	});
});
