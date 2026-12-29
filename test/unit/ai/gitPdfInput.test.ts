/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { parse, stringify } from '../../../src/vs/base/common/marshalling.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import type { GitInputReceipt } from '../../../src/vs/platform/ai/common/gitInput.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { slashInput } from '../../../src/vs/platform/ai/common/slashInput.js';
import { reviewInputCoverage, submittedGitInputs } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { bindPdfScopes, gitInputAttachmentsMatch, gitInputCandidates, GitInputVerifier, matchGitInput, watchPdfSelection } from '../../../src/vs/workbench/contrib/aiChat/browser/studioGitInputs.js';
import { IChatRequestVariableEntry, OmittedState, toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { MockFileService } from './helpers/testMocks.js';

const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const root = URI.file('/tmp/PRIVATE_ROOT');
const path = 'PRIVATE_附件.PDF';
const uri = URI.joinPath(root, path);
const file = toFileVariableEntry(uri);
const range = { start: 2, end: 3 };
const entry = { ...file, pdfRange: range };
const raw = Uint8Array.from([...Buffer.from('%PDF-1.7\nPRIVATE_ORIGINAL'), 0, 0xff]);
const query = { file: digest(path), pdf: range };
const version = digest('host-version');
const match = { file: query.file, version, binding: digest(version + '\0' + digest(raw)) };
const baseline = {
	ok: true, kind: 'fingerprint', repository: digest('repo'), commit: 'c'.repeat(40), index: digest('index'),
	fingerprint: digest('saved'), tracked: 1, staged: 0, changed: 0, ignored: 0,
} as const;

async function assemble(mode: 'full' | 'partial' | 'scan' | 'dirty' | 'lateDirty' | 'changed' | 'command' = 'full') {
	const bytes = Uint8Array.from(raw);
	if (mode === 'changed') { bytes[bytes.length - 1] = 0xfe; }
	const calls: unknown[][] = [];
	const invoke = async (...args: unknown[]) => {
		calls.push(args);
		const first = mode === 'scan' ? 'scan' : 'text';
		const last = mode === 'partial' ? 'truncated' : mode === 'scan' ? 'empty' : 'text';
		return {
			receipt: { range, total: 4, pages: [{ page: 2, state: first }, { page: 3, state: last }] },
			text: mode === 'scan' ? ['', ''] : ['PRIVATE_PAGE_甲', 'PRIVATE_PAGE_乙'],
		};
	};
	Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
	const files = new MockFileService();
	try {
		await files.writeFile(uri, VSBuffer.wrap(bytes));
		const candidates = await gitInputCandidates(root, [entry]);
		const verifier = new GitInputVerifier(candidates, { baseline, matches: [match] });
		const recorder = new InputRecorder('session', 'turn');
		recorder.data.baseline = baseline;
		recorder.source({ kind: 'instruction', treatment: 'included' });
		const result = await resolveStudioAttachments([entry], files, CancellationToken.None, {
			getModel: () => null, isDirty: () => mode === 'dirty' || (mode === 'lateDirty' && calls.length > 0),
		}, undefined, (source, resource, text, inline, pdfDigest) => {
			assert.equal(resource?.toString(), uri.toString());
			assert.equal(text, undefined);
			assert.equal(inline, undefined);
			assert.equal(pdfDigest, source.bytes ? digest(bytes) : undefined);
			source.root = hash(root.toString());
			source.resource = hash(uri.toString());
			if (pdfDigest) { verifier.addPdf(source, uri, pdfDigest); }
			recorder.source(source);
		});
		assert.equal(calls.length, mode === 'dirty' ? 0 : 1);
		if (calls.length) {
			const [channel, , data, pages] = calls[0];
			assert.equal(channel, 'vscode:ai-studio:pdf');
			assert.deepEqual(data, bytes);
			assert.deepEqual(pages, range);
		}
		assert.equal(result.historyText, '');
		let reads = 0;
		const verified = await verifier.finish(async () => { reads++; return { matches: [] }; });
		assert.equal(reads, 0);
		const question = { text: 'PRIVATE_QUESTION', version: digest('question') };
		const versions = await bindPdfScopes(verified, recorder.data.sources, [entry], question.version);
		const instruction = question.text + result.text;
		const slash = mode === 'command' ? await slashInput(baseline.repository, question.version, root.toString(), 'profile', 'user', question.text) : undefined;
		if (slash) { recorder.source({ kind: 'commands', treatment: 'included', count: 1 }); }
		recorder.expectGitInputs(instruction, versions, undefined, { ...question, slash });
		const user: AIMessage = { role: 'user', content: instruction };
		recorder.bindInstruction(user);
		const messages: AIMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }, user];
		const trace = new ModelRequestTrace('openai', recorder.observe('chat', {
			messages, tools: [], options: { maxTokens: 128, maxContextTokens: 64000 },
		}));
		const reload = () => {
			const saved = JSON.stringify(recorder.data);
			for (const marker of ['PRIVATE', 'binding', 'pdfDigest', digest(bytes), match.binding, Buffer.from(bytes).toString('base64')]) {
				assert.ok(!saved.includes(marker));
			}
			const value = readInputRecord(JSON.parse(saved), 'session', 'turn');
			assert.ok(value);
			return value;
		};
		return { versions, trace, wire: JSON.stringify({ messages }), reload, calls };
	} finally { files.dispose(); }
}

suite('Tracked PDF page selections in submitted instructions', () => {
	let previous: PropertyDescriptor | undefined;
	setup(() => { previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode'); });
	teardown(() => {
		if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
	});

	test('only a local, explicit page range can request a PDF version', async () => {
		const candidates = await gitInputCandidates(root, [entry]);
		assert.deepEqual(candidates.map(item => item.query), [query]);
		for (const other of [file, { ...entry, pdfRange: { start: 0, end: 3 } }, { ...entry, pdfRange: { start: 1, end: 21 } },
			{ ...entry, value: URI.joinPath(root, 'other.md') }, { ...entry, value: uri.with({ fragment: 'page=2' }) },
			{ ...entry, value: URI.joinPath(root, '..', path) }, { ...entry, omittedState: OmittedState.Full }]) {
			assert.deepEqual(await gitInputCandidates(root, [other]), []);
		}
		assert.deepEqual(await gitInputCandidates(root, [file, entry]), []);
		const pages = Array.from({ length: 5 }, (_, i) => ({ ...toFileVariableEntry(URI.joinPath(root, i + '.pdf')), pdfRange: range }));
		assert.deepEqual((await gitInputCandidates(root, pages)).map(item => item.variable), [0, 1, 2, 3]);
	});

	test('even a text value equal to the byte digest is ineligible for a PDF query', async () => {
		const candidates = await gitInputCandidates(root, [entry]);
		assert.equal(await matchGitInput(candidates, [match], 0, uri, digest(raw)), undefined);
		const verifier = new GitInputVerifier(candidates, { baseline, matches: [match] });
		verifier.add({ kind: 'file', variable: 0, treatment: 'included', bytes: 64 }, uri, digest(raw));
		assert.deepEqual(await verifier.finish(async () => ({ matches: [] })), []);
	});

	test('a tracked PDF and a command share the submitted budget and reject corrupt command receipts without throwing', async () => {
		const { versions, trace, wire, reload } = await assemble('command');
		trace.submitted(wire);
		trace.response(200);
		const saved = reload();
		assert.deepEqual(submittedGitInputs(saved), versions);
		const question = saved.question;
		assert.ok(question?.v === 2);
		for (const slash of [undefined, null, {}, { ...question.slash, bytes: null }, { ...question.slash, bytes: saved.attempts[0].textBytes }]) {
			const data = JSON.parse(JSON.stringify({ ...saved, question: { ...question, slash } }));
			assert.equal(readInputRecord(data, 'session', 'turn'), undefined);
		}
	});

	test('a full or partially read selection identifies the original file without another parser call', async () => {
		for (const mode of ['full', 'partial'] as const) {
			const { versions, trace, wire, reload, calls } = await assemble(mode);
			assert.match(wire, /PRIVATE_PAGE_甲/);
			assert.ok(!wire.includes(digest(raw)));
			assert.match(versions[0].pdfScope!, /^[0-9a-f]{64}$/);
			assert.deepEqual(versions, [{ variable: 0, query, version, pdfScope: versions[0].pdfScope }]);
			trace.submitted(wire);
			assert.deepEqual(submittedGitInputs(reload()), []);
			trace.response(200);
			const saved = reload();
			assert.deepEqual(submittedGitInputs(saved), versions);
			assert.equal(saved.sources[1].treatment, mode === 'partial' ? 'truncated' : 'included');
			const pdfVersion = saved.sources[1].pdfVersion;
			assert.ok(pdfVersion && /^[0-9a-f]{64}$/.test(pdfVersion));
			assert.ok(!wire.includes(pdfVersion));
			for (const [current, state] of [[match, 'same'], [{ ...match, version: digest('replacement') }, 'different'], [null, 'unavailable']] as const) {
				const [item] = reviewInputCoverage(saved, baseline, [current]).items;
				assert.equal(item.kind, 'pdf');
				assert.deepEqual(item.pdf, { range, partial: mode === 'partial' });
				assert.equal(item.state, state);
				assert.equal(item.prefixBytes, undefined);
			}
			assert.equal(calls.length, 1);
		}
	});

	test('dirty files, late edits and pages without text stay path-only', async () => {
		for (const mode of ['dirty', 'lateDirty', 'scan'] as const) {
			const { versions, trace, wire, reload } = await assemble(mode);
			assert.deepEqual(versions, []);
			assert.doesNotMatch(wire, /PRIVATE_PAGE/);
			trace.submitted(wire);
			trace.response(200);
			const saved = reload();
			assert.equal(saved.sources[1].treatment, 'path');
			assert.ok(!Object.hasOwn(saved.sources[1], 'pdfVersion'));
			assert.equal(saved.gitInputs, undefined);
		}
	});

	test('identical page text cannot certify a same-length binary replacement', async () => {
		const { versions, trace, wire, reload } = await assemble('changed');
		assert.match(wire, /PRIVATE_PAGE_甲/);
		assert.deepEqual(versions, []);
		trace.submitted(wire);
		trace.response(200);
		const saved = reload();
		assert.ok(saved.question);
		assert.match(saved.sources[1].pdfVersion!, /^[0-9a-f]{64}$/);
		assert.equal(saved.gitInputs, undefined);
	});

	test('a same-size wire substitution invalidates the original page evidence', async () => {
		const { trace, wire, reload } = await assemble();
		trace.submitted(wire.replace('PRIVATE_PAGE_甲', 'PRIVATE_PAGE_丙'));
		trace.response(200);
		assert.equal(reload().gitInputs, undefined);
	});

	test('the original pages survive revival and must still be selected before review', async () => {
		const { trace, wire, reload, calls } = await assemble();
		trace.submitted(wire);
		trace.response(200);
		const saved = reload();
		assert.ok(saved.gitInputs);
		const restored = IChatRequestVariableEntry.fromExport(parse(stringify(IChatRequestVariableEntry.toExport(entry))));
		assert.ok(restored.kind === 'file');
		assert.ok(await gitInputAttachmentsMatch(root, saved, [restored]));
		for (const other of [file, { ...restored, id: 'another' }, { ...restored, pdfRange: { start: 1, end: 2 } },
			{ ...restored, value: URI.joinPath(root, 'other', path) }, { ...restored, omittedState: OmittedState.Full }]) {
			assert.equal(await gitInputAttachmentsMatch(root, saved, [other]), false);
		}
		assert.equal(await gitInputAttachmentsMatch(root, saved, []), false);
		assert.ok(await gitInputAttachmentsMatch(root, saved, [restored]));
		assert.equal(calls.length, 1);
	});

	test('rejects swapped turn, page status, submitted size and file proof before project reads', async () => {
		const { trace, wire, reload } = await assemble();
		trace.submitted(wire);
		trace.response(200);
		const saved = reload();
		const entries = [{ ...entry, pdfRange: { ...range } }];
		const check = watchPdfSelection(saved, () => saved, () => entries);
		assert.ok(check?.());
		entries[0].pdfRange.end = 2;
		assert.equal(check?.(), false);
		entries[0].pdfRange.end = 3;
		assert.ok(check?.());
		for (const edit of [
			() => Object.assign(saved.sources[1], { bytes: saved.sources[1].bytes! - 1 }),
			() => Object.assign(saved.sources[1], { pdfVersion: digest('other-page-content') }),
			() => Object.assign(saved.sources[1].pdf!, { total: 7 }),
			() => Object.assign(saved.gitInputs!.versions[0], { version: digest('swapped') }),
			() => Object.assign(saved.question!, { version: digest('other-turn') }),
		]) {
			edit();
			assert.equal(check?.(), false);
			assert.ok(readInputRecord(saved, 'session', 'turn'));
			assert.equal(await gitInputAttachmentsMatch(root, saved, entries), false);
			Object.assign(saved, reload());
			assert.ok(check?.());
		}
		assert.equal(await gitInputAttachmentsMatch(root, saved, entries), true);
	});

	test('receipt validation checks page scope and the same successful compatibility attempt as the question', async () => {
		const { trace, wire, reload } = await assemble();
		trace.submitted(wire);
		trace.response(422);
		assert.deepEqual(submittedGitInputs(reload()), []);
		trace.retry();
		trace.submitted(wire);
		trace.response(200);
		const saved = reload();
		assert.equal(saved.question?.attempt, 2);
		const receipt = saved.gitInputs;
		assert.ok(receipt && receipt.attempt === 2);
		const [item] = receipt.versions;
		for (const changed of [{ file: query.file }, { ...query, pdf: { start: 2, end: 2 } }, { ...query, prefixBytes: 12 }]) {
			const gitInputs: GitInputReceipt = { ...receipt, versions: [{ ...item, query: changed }] };
			assert.equal(readInputRecord({ ...saved, gitInputs }, 'session', 'turn'), undefined);
		}
		assert.equal(readInputRecord({ ...saved, gitInputs: { ...receipt, attempt: 1 } }, 'session', 'turn'), undefined);
		assert.equal(readInputRecord({ ...saved, question: undefined }, 'session', 'turn'), undefined);
		const sources = [saved.sources[0], { ...saved.sources[1], pdfVersion: undefined }];
		assert.equal(readInputRecord({ ...saved, sources }, 'session', 'turn'), undefined);
		const legacy = readInputRecord({ ...saved, sources, question: undefined, gitInputs: undefined }, 'session', 'turn');
		assert.ok(legacy);
		assert.deepEqual(submittedGitInputs(legacy), []);
	});

	test('imported records respect all selected documents, shared text limits and malformed context data', async () => {
		const { trace, wire, reload } = await assemble();
		trace.submitted(wire);
		trace.response(200);
		const saved = reload();
		assert.ok(saved.gitInputs);
		for (const versions of [{}, [null]]) {
			const gitContext = { v: 1, attempt: 1, versions };
			assert.equal(readInputRecord({ ...saved, gitContext }, 'session', 'turn'), undefined);
		}
		const [instruction, source] = saved.sources;
		const [attempt] = saved.attempts;
		const imported = (count: number, bytes: number) => {
			const sources = [instruction, ...Array.from({ length: count }, (_, variable) => ({ ...source, variable, bytes }))];
			const scope = { ...attempt.scope, sources: sources.map(item => item.treatment) };
			return readInputRecord({ ...saved, sources, attempts: [{ ...attempt, textBytes: 100000, scope }] }, 'session', 'turn');
		};
		assert.ok(imported(4, 12 * 1024));
		assert.equal(imported(4, 12 * 1024 + 1), undefined);
		assert.equal(imported(5, 100), undefined);
	});

	test('a legacy page attachment cannot displace an existing sixteenth text proof on reload', async () => {
		const { trace, wire, reload } = await assemble();
		trace.submitted(wire);
		trace.response(200);
		const saved = reload();
		const notes = Array.from({ length: 16 }, (_, i) => toFileVariableEntry(URI.joinPath(root, i + '.md')));
		const versions = [{ variable: 16, version: digest('old-text'), query: { file: digest('15.md') } }];
		const sources = [...saved.sources, ...notes.map((item, i) => ({
			kind: 'file', variable: i + 1, treatment: 'included', bytes: 1,
			root: hash(root.toString()), identity: hash(item.id), resource: hash(URI.joinPath(root, item.name).toString()),
		}))];
		const [attempt] = saved.attempts;
		const scope = { ...attempt.scope, sources: sources.map(item => item.treatment) };
		const legacy = readInputRecord({ ...saved, sources, attempts: [{ ...attempt, scope }], gitInputs: { v: 1, attempt: 1, versions } }, 'session', 'turn');
		assert.ok(legacy);
		assert.ok(await gitInputAttachmentsMatch(root, legacy, [entry, ...notes]));
	});
});
