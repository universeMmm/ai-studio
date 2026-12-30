/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { ConversationMemory } from '../../../src/vs/platform/ai/common/conversationMemory.js';
import { gitInputPrefixVersionKey, maxGitInputPrefixBytes, maxGitInputs, type GitInputMatch, type GitInputQuery, type GitInputVersion } from '../../../src/vs/platform/ai/common/gitInput.js';
import { InputRecorder, readInputRecord, type InputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { reviewGitInputs, submittedGitInputs } from '../../../src/vs/platform/ai/common/startReview.js';
import type { IUserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import type { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { gitInputCandidates, GitInputVerifier, matchGitInput } from '../../../src/vs/workbench/contrib/aiChat/browser/studioGitInputs.js';
import { OmittedState, toFileVariableEntry, type IChatRequestVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { MockFileService, MockWorkspaceContextService } from './helpers/testMocks.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const session = 'RECEIPT_PRIVATE_SESSION', request = 'RECEIPT_PRIVATE_REQUEST';
const workspace = new MockWorkspaceContextService();
const root = workspace.getWorkspace().folders[0].uri;
const paths = ['src/RECEIPT_PRIVATE_选区.ts', 'RECEIPT_PRIVATE_NOTE.md'];
const [file, note] = paths.map(path => URI.joinPath(root, path));
const range = new Range(2, 3, 3, 2);
const selected = '甲\r\n乙';
const saved = 'RECEIPT_PRIVATE_PREFIX\r\n🙂' + selected + 'RECEIPT_PRIVATE_SUFFIX';
const whole = 'RECEIPT_PRIVATE_BODY';
const baseline = {
	ok: true, kind: 'fingerprint', repository: digest('repo'), commit: 'a'.repeat(40), index: digest('index'),
	fingerprint: digest('saved'), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { maxContextTokens: 64_000, maxTokens: 1024 };

// Substitute the host's opaque versions only. Use its real binding format so
// an edited, shortened or differently decoded selection cannot match.
const matches: GitInputMatch[] = [selected, whole].map((text, index) => {
	const version = digest('host-revision-' + index);
	return { file: digest(paths[index]), version, binding: digest(version + '\0' + text) };
});
const versions: GitInputVersion[] = [
	{ variable: 0, query: { file: matches[0].file, range: [2, 3, 3, 2] }, version: matches[0].version },
	{ variable: 1, query: { file: matches[1].file }, version: matches[1].version },
];

type Recheck = Parameters<GitInputVerifier['finish']>[0];
async function assemble({ selection = range, source = saved, body = whole, dirty = false, history = false, original = matches } = {},
	leading: readonly IChatRequestVariableEntry[] = [], recheck: Recheck = async () => ({ matches: [] })) {
	const recorder = new InputRecorder(session, request);
	recorder.source({ kind: 'instruction', treatment: 'included' });
	const entries = [...leading, toFileVariableEntry(file, selection), toFileVariableEntry(note)];
	const candidates = await gitInputCandidates(root, entries);
	recorder.data.baseline = baseline;
	const files = new MockFileService();
	const editor = { _serviceBrand: undefined, readActiveEditor: () => assert.fail('excluded editor must not be read') };
	const context = new AIContextService(editor, files, new NullLogService(), upcastPartial<IWorkspaceContextService>(workspace),
		upcastPartial<IUserMemoryStore>({ list: async () => [] }));
	try {
		await files.writeFile(file, VSBuffer.fromString(source));
		await files.writeFile(note, VSBuffer.fromString(body));
		const verifier = new GitInputVerifier(candidates, { baseline, matches: original });
		const attachments = await resolveStudioAttachments(entries, files, CancellationToken.None,
			{ isDirty: () => dirty, getModel: () => null }, undefined, (source, uri, text) => {
				const folder = uri && workspace.getWorkspaceFolder(uri);
				if (uri && folder) {
					source.root = hash(folder.uri.toString());
					source.resource = hash(uri.toString());
					if (text !== undefined) { verifier.add(source, uri, text); }
				}
				recorder.source(source);
			});
		const instruction = 'RECEIPT_PRIVATE_QUESTION' + attachments.text;
		recorder.expectGitInputs(instruction, await verifier.finish(recheck));
		const memory = new ConversationMemory();
		if (history) { memory.addTurn(instruction, 'RECEIPT_PRIVATE_REPLY'); }
		const messages = await context.buildContext({ instruction, inputRecorder: recorder, memory, topK: 5, excludeActiveEditor: true });
		assert.equal(messages.at(-1)?.content, instruction);
		return { recorder, messages, instruction };
	} finally {
		context.dispose();
		files.dispose();
	}
}

function observe(recorder: InputRecorder, messages: AIMessage[]) {
	return new ModelRequestTrace('openai', recorder.observe('chat', { messages, tools: [], options }));
}

function reload(record: InputRecord) {
	const restored = readInputRecord(JSON.parse(JSON.stringify(record)), session, request);
	assert.ok(restored);
	return restored;
}

suite('Receipts for tracked attachments in the submitted instruction', () => {
	test('selects only explicit, local, non-sensitive files inside the original root, within the lookup budget', async () => {
		const prompt = { ...toFileVariableEntry(note), kind: 'promptFile' as const, value: note, modelDescription: '', automaticallyAdded: false, isRoot: true };
		const entries = [
			toFileVariableEntry(URI.joinPath(root, '..', paths[0])), toFileVariableEntry(URI.joinPath(root, '.env')),
			toFileVariableEntry(file.with({ fragment: 'part' })), toFileVariableEntry(file.with({ scheme: 'untitled' })),
			{ ...prompt, id: 'auto', automaticallyAdded: true }, { ...prompt, id: 'child', isRoot: false }, toFileVariableEntry(file, new Range(1, 1, 1, 1)),
			toFileVariableEntry(file, range), prompt,
		];
		assert.deepEqual(await gitInputCandidates(undefined, entries), []);
		assert.deepEqual(await gitInputCandidates(root.with({ authority: 'remote' }), entries), []);
		const found = await gitInputCandidates(root, entries);
		assert.deepEqual(found.map(item => [item.variable, item.query]), [[7, versions[0].query], [8, versions[1].query]]);
		const excess = Array.from({ length: maxGitInputs + 1 }, (_, i) => toFileVariableEntry(URI.joinPath(root, i + '.ts')));
		assert.deepEqual((await gitInputCandidates(root, excess)).map(item => item.variable), Array.from({ length: maxGitInputs }, (_, i) => i));
	});

	test('omitted and invalid selections cannot exhaust the lookup budget before a submitted attachment', async () => {
		const leading = Array.from({ length: maxGitInputs }, (_, i) => ({
			...toFileVariableEntry(URI.joinPath(root, 'omitted-' + i + '.ts')),
			omittedState: i % 2 ? OmittedState.Full : OmittedState.ImageLimitExceeded,
		}));
		const entries = [...leading, toFileVariableEntry(file, new Range(1, 1, 1, 1))];
		const { recorder, messages } = await assemble({}, entries);
		const trace = observe(recorder, messages);
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		const restored = reload(recorder.data);
		assert.deepEqual(submittedGitInputs(restored), versions.map(item => ({ ...item, variable: item.variable + entries.length })));
		assert.equal(restored.sources.filter(source => source.treatment === 'omitted').length, entries.length);
	});

	test('reserves lookups for eligible originals, respecting shared IDs, deferred skills and host file types', async () => {
		const skill = URI.joinPath(root, 'sKiLl.md');
		const selection = toFileVariableEntry(file, range);
		const duplicate = toFileVariableEntry(note);
		const entries = [
			{ ...duplicate, omittedState: OmittedState.Full }, duplicate,
			{ ...toFileVariableEntry(skill), kind: 'promptFile' as const, value: skill, modelDescription: '', automaticallyAdded: false, isRoot: true },
			toFileVariableEntry(URI.joinPath(root, 'archive.ZIP')), toFileVariableEntry(URI.joinPath(root, 'module.wasm')),
			toFileVariableEntry(file, new Range(1, 1, 1, 4 * 1024 * 1024 + 2)),
			{ ...selection, omittedState: OmittedState.Partial }, selection,
		];
		assert.deepEqual((await gitInputCandidates(root, entries)).map(item => [item.variable, item.query]), [[6, versions[0].query]]);
	});

	test('rejects the wrong variable, URI, match order, line endings or same-size selection', async () => {
		const candidates = await gitInputCandidates(root, [toFileVariableEntry(file, range), toFileVariableEntry(note)]);
		assert.deepEqual(await matchGitInput(candidates, matches, 0, file, selected), versions[0]);
		assert.equal(await matchGitInput(candidates, matches, 1, file, selected), undefined);
		assert.equal(await matchGitInput(candidates, matches, 0, note, selected), undefined);
		assert.equal(await matchGitInput(candidates, [...matches].reverse(), 0, file, selected), undefined);
		assert.equal(await matchGitInput(candidates, [null, null], 0, file, selected), undefined);
		assert.equal(await matchGitInput(candidates, matches, 0, file, selected.replace('\r\n', '\n')), undefined);
		assert.equal(await matchGitInput(candidates, matches, 0, file, selected.replace('甲', '丙')), undefined);
	});

	test('PDF pages are never a whole-file Git input, including same-length text and imported receipts', async () => {
		const pdfRange = { start: 1, end: 1 };
		const pdf = toFileVariableEntry(URI.joinPath(root, 'document.PDF'));
		const entries = [pdf, { ...pdf, id: 'pages', pdfRange }, { ...toFileVariableEntry(note), id: 'wrong-extension', pdfRange }, toFileVariableEntry(note)];
		assert.deepEqual((await gitInputCandidates(root, entries)).map(item => [item.variable, item.query]), [
			[1, { file: digest('document.PDF'), pdf: pdfRange }], [3, versions[1].query]
		]);
		const { recorder, messages } = await assemble();
		const trace = observe(recorder, messages);
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		const record = reload(recorder.data);
		assert.ok(record.gitInputs);
		const text = record.sources.find(item => item.variable === 1)!;
		text.pdf = { range: pdfRange, total: 2, pages: [{ page: 1, state: 'text' }] };
		assert.ok(readInputRecord({ ...record, gitInputs: undefined }, session, request));
		assert.equal(readInputRecord(record, session, request), undefined);
	});

	test('persists only versions and opaque queries after assembly, then checks fresh evidence independently on reload', async () => {
		const { recorder, messages, instruction } = await assemble();
		assert.ok(instruction.includes(selected) && instruction.includes(whole));
		assert.doesNotMatch(instruction, /RECEIPT_PRIVATE_PREFIX|RECEIPT_PRIVATE_SUFFIX/);
		const trace = observe(recorder, messages);
		trace.submitted(JSON.stringify({ messages }));
		assert.deepEqual(submittedGitInputs(recorder.data), []);
		trace.response(200);
		const record = reload(recorder.data);
		assert.deepEqual(record.gitInputs, { v: 1, attempt: 1, versions });
		assert.deepEqual(submittedGitInputs(record), versions);
		const stored = JSON.stringify(record);
		for (const marker of ['RECEIPT_PRIVATE', root.fsPath, '甲', '乙', 'binding', ...matches.map(match => match.binding), ...[selected, whole, instruction].map(digest)]) {
			assert.ok(!stored.includes(marker));
		}
		const states = (first: string, second = first) => [
			{ variable: 0, selection: true, state: first }, { variable: 1, selection: false, state: second },
		];
		assert.deepEqual(reviewGitInputs(record, baseline, matches), states('same'));
		assert.deepEqual(reviewGitInputs(record, baseline, [{ ...matches[0], version: digest('replacement') }, null]), states('different', 'unavailable'));
		assert.deepEqual(reviewGitInputs(record, baseline, [...matches].reverse()), states('unknown'));
		assert.deepEqual(reviewGitInputs(record, baseline, [matches[0]]), states('unknown'));
		assert.deepEqual(reviewGitInputs(record, { ...baseline, repository: digest('other') }, matches), states('unknown'));
		assert.deepEqual(reviewGitInputs(record, { ok: false, reason: 'scope' }, matches), states('unknown'));
		assert.equal(JSON.stringify(record), stored);
	});

	test('never promotes an unsubmitted request, failed transport, HTTP error or cancellation to a verified input', async () => {
		for (const failure of ['before', 'transport', 'http', 'cancel', 'after']) {
			const { recorder, messages } = await assemble();
			const trace = observe(recorder, messages);
			if (failure === 'before') {
				trace.failed(false);
				assert.equal(recorder.data.gitInputs, undefined);
			} else {
				trace.submitted(JSON.stringify({ messages }));
				if (failure === 'transport') { trace.failed(false); }
				if (failure === 'http') { trace.response(403); }
				if (failure === 'after') { trace.response(200); }
				if (failure === 'cancel' || failure === 'after') { recorder.cancel(); trace.response(200); }
			}
			const record = reload(recorder.data);
			assert.deepEqual(submittedGitInputs(record), [], failure);
			assert.deepEqual(reviewGitInputs(record, baseline, matches), [], failure);
		}
	});

	test('a byte-count match or an identical historical turn cannot replace the current user instruction', async () => {
		for (const substitute of ['text', 'history']) {
			const { recorder, messages, instruction } = await assemble({ history: true });
			assert.equal(messages[1].content, instruction);
			if (substitute === 'history') { messages[messages.length - 1] = messages[1]; }
			const trace = observe(recorder, messages);
			const wire = structuredClone(messages);
			if (substitute === 'text') {
				const changed = instruction.replace('甲', '丙');
				assert.notEqual(changed, instruction);
				assert.equal(Buffer.byteLength(changed), Buffer.byteLength(instruction));
				wire[wire.length - 1].content = changed;
			}
			trace.submitted(JSON.stringify({ messages: wire }));
			trace.response(200);
			assert.ok(recorder.data.attempts[0].scope);
			assert.equal(reload(recorder.data).gitInputs, undefined);
		}
	});

	test('forwarded transport statistics and a later chat request cannot certify the initial message', async () => {
		const { recorder, messages } = await assemble();
		const payload = JSON.stringify({ messages });
		const notify = recorder.observe('chat', { messages, tools: [], options });
		// The counts match, but the provider did not receive the registered listener.
		const forwarded = new ModelRequestTrace('openai', event => notify(event));
		forwarded.submitted(payload);
		forwarded.response(200);
		assert.ok(recorder.data.attempts[0].scope);
		const later = observe(recorder, messages);
		later.submitted(payload);
		later.response(200);
		assert.equal(reload(recorder.data).gitInputs, undefined);
	});

	test('only intact, in-range, saved sources qualify after attachment resolution', async () => {
		for (const changes of [{ selection: new Range(99, 1, 99, 3) }, { source: saved.replace('甲', '丙') }]) {
			const { recorder, messages } = await assemble(changes);
			const trace = observe(recorder, messages);
			trace.submitted(JSON.stringify({ messages }));
			trace.response(200);
			assert.deepEqual(submittedGitInputs(reload(recorder.data)), [versions[1]]);
		}
		for (const changes of [{ body: whole.repeat(2048) }, { dirty: true }]) {
			const { recorder, messages } = await assemble(changes);
			const trace = observe(recorder, messages);
			trace.submitted(JSON.stringify({ messages }));
			trace.response(200);
			assert.deepEqual(submittedGitInputs(reload(recorder.data)), changes.dirty ? [] : [versions[0]]);
		}
	});

	function clipped(match: GitInputMatch, content: string) {
		const bytes = Buffer.byteLength(content);
		const version = digest(gitInputPrefixVersionKey(match.version, bytes));
		const binding = digest(version + '\0' + content);
		return {
			initial: { ...match, prefix: { bytes, binding } },
			current: { file: match.file, version, binding },
		};
	}

	test('matches only whole UTF-8 characters at the per-file limit without a second read or storing fragment text', async () => {
		// This emoji would straddle the 24 KiB boundary.
		const bytes = maxGitInputPrefixBytes - 3;
		const text = '甲'.repeat(bytes / 3);
		const body = text + '🙂RECEIPT_PRIVATE_TAIL';
		const { initial, current } = clipped(matches[1], text);
		let reads = 0;
		const { recorder, messages, instruction } = await assemble({ body, original: [matches[0], initial] }, [], async () => {
			reads++;
			return { matches: [] };
		});
		assert.equal(reads, 0);
		assert.ok(instruction.endsWith(text));
		assert.ok(!instruction.includes('\uFFFD') && !instruction.includes('RECEIPT_PRIVATE_TAIL'));
		const trace = observe(recorder, messages);
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		const persisted = reload(recorder.data);
		assert.deepEqual(submittedGitInputs(persisted), [
			versions[0], { variable: 1, query: { file: current.file, prefixBytes: bytes }, version: current.version },
		]);
		assert.deepEqual(reviewGitInputs(persisted, baseline, [matches[0], current])[1], {
			variable: 1, selection: false, state: 'same', prefixBytes: bytes,
		});
		const stored = JSON.stringify(persisted);
		for (const marker of [current.binding, initial.binding, initial.version, digest(text), 'RECEIPT_PRIVATE', '甲', 'binding']) {
			assert.ok(!stored.includes(marker));
		}
	});

	test('a same-size substitution at assembly or on the wire never certifies a prefix', async () => {
		const originalText = 'T'.repeat(maxGitInputPrefixBytes);
		const different = 'U'.repeat(maxGitInputPrefixBytes);
		const { initial } = clipped(matches[1], originalText);
		for (const stage of ['assembly', 'submitted', 'dirty']) {
			let reads = 0;
			const { recorder, messages, instruction } = await assemble({
				body: (stage === 'assembly' ? different : originalText) + '!', original: [matches[0], initial], dirty: stage === 'dirty',
			}, [], async () => { reads++; return { matches: [] }; });
			const trace = observe(recorder, messages);
			const wire = structuredClone(messages);
			if (stage === 'submitted') { wire[wire.length - 1].content = instruction.replace(originalText, different); }
			trace.submitted(JSON.stringify({ messages: wire }));
			trace.response(200);
			assert.equal(reads, 0);
			assert.deepEqual(submittedGitInputs(reload(recorder.data)), stage === 'assembly' ? [versions[0]] : [], stage);
		}
	});

	test('checks shorter prefixes together against the original versions, including a BOM and a selection', async () => {
		const entries = [toFileVariableEntry(file, range), toFileVariableEntry(note)];
		const candidates = await gitInputCandidates(root, entries);
		const parts = ['甲\r\n', 'H'.repeat(maxGitInputPrefixBytes - 3)];
		const current = parts.map((text, i) => clipped(matches[i], text).current);
		const expected = versions.map(({ variable, query }, i) => ({
			variable, query: { ...query, prefixBytes: Buffer.byteLength(parts[i]) }, version: current[i].version,
		}));
		const verifier = new GitInputVerifier(candidates, { baseline, matches });
		verifier.add({ kind: 'selection', variable: 0, treatment: 'truncated', bytes: 5 }, file, parts[0]);
		verifier.add({ kind: 'file', variable: 1, treatment: 'truncated', bytes: maxGitInputPrefixBytes - 3 }, note, parts[1]);
		const calls: { queries: readonly GitInputQuery[]; repository: string }[] = [];
		const read: Recheck = async (queries, repository) => { calls.push({ queries, repository }); return { baseline, matches: current }; };
		assert.deepEqual(await verifier.finish(read), expected);
		assert.deepEqual(await verifier.finish(read), []);
		assert.deepEqual(calls, [{ queries: expected.map(entry => entry.query), repository: baseline.repository }]);
	});

	test('failed, stale or crossed follow-up reads cannot replace the start or discard an independent full proof', async () => {
		const text = 'H'.repeat(maxGitInputPrefixBytes - 3);
		const body = '\uFEFF' + text + 'RECEIPT_PRIVATE_TAIL';
		const { current } = clipped(matches[1], text);
		const responses = [
			{ baseline: { ...baseline, index: digest('other') }, matches: [current] },
			{ baseline: { ...baseline, fingerprint: digest('later') }, matches: [current] },
			{ baseline: { ok: false, reason: 'permission' } as const, matches: [] },
			{ baseline, matches: [{ ...current, version: digest('replaced') }] },
			{ baseline, matches: [{ ...current, binding: digest('wrong') }] },
			{ baseline, matches: [{ ...current, file: matches[0].file }] },
			{ baseline, matches: [current, current] },
			{ baseline, matches: [null] },
			undefined,
		];
		for (const response of responses) {
			let reads = 0;
			const { recorder, messages, instruction } = await assemble({ body }, [], async () => {
				reads++;
				if (!response) { throw new Error('revoked'); }
				return response;
			});
			assert.ok(instruction.endsWith(text));
			assert.equal(reads, 1);
			const trace = observe(recorder, messages);
			trace.submitted(JSON.stringify({ messages }));
			trace.response(200);
			const persisted = reload(recorder.data);
			assert.deepEqual(persisted.baseline, baseline);
			assert.deepEqual(submittedGitInputs(persisted), [versions[0]]);
		}
	});

	test('tracks the successful retry by timeline sequence and never uses a delegate as proof', async () => {
		const { recorder, messages } = await assemble();
		const payload = JSON.stringify({ messages });
		const delegated = new ModelRequestTrace('openai', recorder.createDelegate().observe('chat', { messages, tools: [], options }));
		delegated.submitted(payload);
		delegated.response(200);
		assert.equal(recorder.data.gitInputs, undefined);
		const trace = observe(recorder, messages);
		trace.submitted(payload);
		trace.response(400);
		assert.deepEqual(submittedGitInputs(recorder.data), []);
		trace.retry();
		trace.submitted(payload);
		trace.response(200);
		assert.deepEqual(reload(recorder.data).gitInputs, { v: 1, attempt: 3, versions });
	});

	test('rejects an omitted instruction, inconsistent combined attachment size or an ambiguous variable in recorded history', async () => {
		const { recorder, messages } = await assemble();
		const trace = observe(recorder, messages);
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		const record = reload(recorder.data);
		assert.deepEqual(submittedGitInputs(record), versions);
		const omitted = structuredClone(record);
		omitted.attempts[0].scope!.sources[0] = 'omitted';
		const tooSmall = structuredClone(record);
		// Each attachment would fit separately, but the request cannot contain both.
		tooSmall.attempts[0].textBytes = Buffer.byteLength(selected + whole) - 1;
		const duplicate = structuredClone(record);
		duplicate.sources.push({ ...duplicate.sources[1], resource: hash(note.toString()) });
		duplicate.attempts[0].scope!.sources.push('included');
		for (const invalid of [omitted, tooSmall, duplicate]) {
			assert.equal(readInputRecord(invalid, session, request), undefined);
		}
	});

	test('rejects polluted receipts and cross-turn records but leaves old history readable without inventing a match', async () => {
		const { recorder, messages } = await assemble();
		const trace = observe(recorder, messages);
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		const record = reload(recorder.data);
		const receipt = record.gitInputs!;
		const first = receipt.versions[0];
		assert.equal(readInputRecord(record, session, 'other-request'), undefined);
		assert.equal(readInputRecord(record, 'other-session', request), undefined);
		for (const gitInputs of [
			{ ...receipt, attempt: 2 }, { ...receipt, v: 2 }, { ...receipt, text: selected },
			{ ...receipt, versions: [] }, { ...receipt, versions: [first, first] },
			{ ...receipt, versions: [{ ...first, binding: matches[0].binding }] },
			{ ...receipt, versions: [{ ...first, query: { ...first.query, path: paths[0] } }] },
			{ ...receipt, versions: [{ ...first, query: { ...first.query, range: [1, 1, 2, 1] } }] },
			{ ...receipt, versions: [{ ...first, variable: 99 }] }, { ...receipt, versions: [{ ...first, version: selected }] },
		]) {
			assert.equal(readInputRecord({ ...record, gitInputs }, session, request), undefined);
		}
		const old = reload({ ...record, gitInputs: undefined });
		assert.deepEqual(submittedGitInputs(old), []);
		assert.deepEqual(reviewGitInputs(old, baseline, matches), []);
		assert.deepEqual(submittedGitInputs(reload({ ...record, limited: true })), []);
	});
});
