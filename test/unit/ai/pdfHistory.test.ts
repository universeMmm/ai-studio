/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { InputRecorder, type InputSource, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { compareRetryInputs } from '../../../src/vs/platform/ai/common/retryComparison.js';
import type { StudioPdfReceipt } from '../../../src/vs/platform/ai/common/studioPdf.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { matchesRetryPdfEntries, restoreRetrySources, retryEntries, retryNeedsReview, sameRetryVersion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioRetryDraft.js';
import { toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { createAgentDeps, createTestAgent, MockFileService } from './helpers/testMocks.js';

const marker = 'PRIVATE_PDF_BODY';
const file = URI.file('/project/' + marker + '.PDF');
const entry = { ...toFileVariableEntry(file), pdfRange: { start: 2, end: 2 } };
const pdf: StudioPdfReceipt = { range: entry.pdfRange, total: 3, pages: [{ page: 2, state: 'text' }] };
const source: InputSource = {
	kind: 'file', treatment: 'included', variable: 0, identity: hash(entry.id), resource: hash(file.toString()),
	disk: hash([file.toString(), 'v1']), bytes: 32, pdf,
};

function record(...sources: InputSource[]) {
	const recorder = new InputRecorder('session', 'question');
	for (const item of sources) { recorder.source(item); }
	return recorder.data;
}

suite('PDF page history and read-only retries', () => {
	test('copies only page states and opaque identities, including partially read and path-only PDFs', () => {
		const partial: InputSource = {
			...source, variable: 1, treatment: 'truncated',
			pdf: { range: { start: 1, end: 2 }, total: 3, pages: [{ page: 1, state: 'scan' }, { page: 2, state: 'text' }] },
		};
		const unavailable: InputSource = {
			...source, variable: 2, treatment: 'path', bytes: undefined, disk: undefined,
			pdf: { range: entry.pdfRange, pages: [], error: 'encrypted' },
		};
		const data = record(source, partial, unavailable);
		assert.equal(data.limited, false);
		assert.notEqual(data.sources[0].pdf?.range, entry.pdfRange);
		assert.notEqual(data.sources[0].pdf?.pages[0], pdf.pages[0]);
		assert.equal(readInputRecord(data, 'session', 'question'), data);
		const saved = JSON.stringify(data);
		assert.ok(!saved.includes(marker));
		assert.deepEqual(readInputRecord(JSON.parse(saved), 'session', 'question')?.sources.map(item => item.pdf), [pdf, partial.pdf, unavailable.pdf]);
	});

	test('rejects imported text, invalid boundaries, foreign source kinds and inconsistent treatments', () => {
		const data = record(source);
		for (const fields of [
			{ body: marker }, { kind: 'selection' }, { line: 1 }, { model: 3 }, { treatment: 'path' }, { bytes: 0 }, { bytes: 24 * 1024 + 1 },
			{ pdf: { ...pdf, text: marker } }, { pdf: { ...pdf, range: { start: 2, end: 3 } } },
			{ pdf: { ...pdf, pages: [{ page: 2, state: 'text', text: marker }] } },
			{ pdf: { ...pdf, pages: [{ page: 2, state: 'scan' }] } },
			{ pdf: { ...pdf, pages: [{ page: 2, state: 'truncated' }] } },
			{ pdf: { ...pdf, range: { ...entry.pdfRange, path: marker } } },
		]) {
			assert.equal(readInputRecord({ ...data, sources: [{ ...source, ...fields }] }, 'session', 'question'), undefined);
		}
		const withBody = { ...pdf, text: marker };
		const invalid = record({ ...source, pdf: withBody });
		assert.deepEqual(invalid.sources, []);
		assert.equal(invalid.limited, true);
		assert.ok(!JSON.stringify(invalid).includes(marker));
	});

	test('only a PDF with selected body text can carry a version in imported history', () => {
		const data = record(source);
		const saved = (item: unknown) => readInputRecord({ ...data, sources: [item] }, 'session', 'question');
		const pdfVersion = '1a'.repeat(32);
		assert.ok(saved({ ...source, pdfVersion }));
		for (const value of [null, 123, {}, [pdfVersion], '', marker, 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'z'.repeat(64)]) {
			assert.equal(saved({ ...source, pdfVersion: value }), undefined);
		}
		assert.equal(saved({ ...source, pdfVersion, pdf: undefined }), undefined);
		assert.equal(saved({ ...source, pdfVersion, treatment: 'path', bytes: 0, pdf: { ...pdf, pages: [{ page: 2, state: 'scan' }] } }), undefined);
		assert.equal(saved({ ...source, pdfVersion, treatment: 'path', bytes: 0, pdf: { range: pdf.range, error: 'invalid', pages: [] } }), undefined);
	});

	test('a versioned retry rejects lost or replaced proof while a legacy selection retains its original checks', () => {
		const pdfVersion = 'a'.repeat(64);
		const previous = { ...source, pdfVersion };
		const revived = readInputRecord(JSON.parse(JSON.stringify(record(previous))), 'session', 'question');
		assert.ok(revived);
		const original = revived.sources[0];
		assert.equal(original.pdfVersion, pdfVersion);
		assert.equal(sameRetryVersion(original, previous), true);
		assert.equal(retryNeedsReview({ entry, original }, previous), false);
		assert.equal(compareRetryInputs(revived, record(previous))[0].change, 'unchanged');
		for (const current of [source, { ...previous, pdfVersion: 'b'.repeat(64) }]) {
			assert.equal(sameRetryVersion(original, current), false);
			assert.equal(retryNeedsReview({ entry, original }, current), true);
			const [diff] = compareRetryInputs(revived, record(current));
			assert.equal(diff.change, 'changed');
			assert.ok(!JSON.stringify(diff).includes('pdfVersion'));
		}
		const legacy = readInputRecord(JSON.parse(JSON.stringify(record(source))), 'session', 'question');
		assert.ok(legacy);
		assert.equal(Object.hasOwn(legacy.sources[0], 'pdfVersion'), false);
		assert.equal(sameRetryVersion(legacy.sources[0], previous), true);
		assert.equal(compareRetryInputs(legacy, record(previous))[0].change, 'unchanged');
		assert.equal(sameRetryVersion(legacy.sources[0], { ...previous, disk: 123 }), false);
	});

	test('restores the reviewed range only and verifies the attachment before any retry read', () => {
		const request = { variableData: { variables: [{ ...entry, _meta: { body: marker } }] } };
		const rows = restoreRetrySources(request, record(source));
		assert.deepEqual(retryEntries(rows), [entry]);
		assert.equal(matchesRetryPdfEntries(retryEntries(rows), [source]), true);
		const restored = rows[0].entry;
		assert.ok(restored?.kind === 'file' && restored.pdfRange && restored.pdfRange !== entry.pdfRange);
		assert.equal(retryNeedsReview(rows[0], source), false);
		assert.equal(matchesRetryPdfEntries([entry], []), false);
		assert.equal(matchesRetryPdfEntries([], [source]), false);
		assert.equal(matchesRetryPdfEntries([entry], [source, source]), false);
		for (const changed of [
			{ ...entry, pdfRange: undefined }, { ...entry, pdfRange: { start: 1, end: 1 } },
			{ ...entry, value: URI.file('/project/another.pdf') }, { ...entry, id: 'other' },
		]) {
			assert.equal(matchesRetryPdfEntries([changed], [source]), false);
			const changedRows = restoreRetrySources({ ...request, attachedContext: [changed] }, record(source));
			assert.deepEqual(retryEntries(changedRows), []);
			assert.equal(retryNeedsReview(changedRows[0], source), true);
		}
		const noVersion = { ...source, disk: undefined };
		assert.equal(matchesRetryPdfEntries([entry], [noVersion]), false);
		assert.equal(retryNeedsReview({ entry, accepted: noVersion }, noVersion), true);
		const legacy = { ...source, pdf: undefined, treatment: 'path' as const, disk: undefined, bytes: undefined };
		assert.equal(matchesRetryPdfEntries([entry], [legacy]), false);
		assert.equal(matchesRetryPdfEntries([toFileVariableEntry(file)], [legacy]), true);
	});

	test('same identity, byte count and file version do not hide changed page scope or extraction state', () => {
		const changes: InputSource[] = [
			{ ...source, disk: 45 }, { ...source, resource: 31 }, { ...source, bytes: 34 },
			{ ...source, pdf: { ...pdf, range: { start: 1, end: 1 }, pages: [{ page: 1, state: 'text' }] } },
			{ ...source, treatment: 'truncated', pdf: { ...pdf, pages: [{ page: 2, state: 'truncated' }] } },
			{ ...source, treatment: 'path', bytes: undefined, pdf: { ...pdf, pages: [{ page: 2, state: 'empty' }] } },
			{ ...source, treatment: 'path', bytes: undefined, pdf: undefined },
		];
		assert.equal(sameRetryVersion(source, structuredClone(source)), true);
		for (const current of changes) {
			assert.equal(sameRetryVersion(source, current), false);
			assert.equal(retryNeedsReview({ entry, original: source }, current), true);
			assert.equal(retryNeedsReview({ entry, original: source, removed: true }, current), false);
		}
		const [diff] = compareRetryInputs(record(source), record(changes[3]));
		assert.equal(diff.change, 'changed');
		assert.deepEqual(diff.before?.pdf, pdf);
		assert.deepEqual(diff.after?.pdf, changes[3].pdf);
		assert.ok(!JSON.stringify(diff).includes(marker));
	});

	test('retains selected pages during tool continuation, then restores only regular text attachments', async () => {
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		const files = new MockFileService();
		const note = URI.file('/project/note.txt');
		const deps = createAgentDeps();
		const requests: string[] = [];
		const saved: string[] = [];
		const write = deps.fileService.writeFile.bind(deps.fileService);
		deps.fileService.writeFile = async (resource, data, options) => {
			saved.push(data.toString());
			return write(resource, data, options);
		};
		deps.contextService.buildContext = async input => [...input.memory.toMessages(), { role: 'user', content: input.instruction }];
		deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
			requests.push(JSON.stringify(messages));
			if (requests.length === 1) { callbacks.onToolUse('TaskList', {}, 'tasks'); callbacks.onDone('tool_use'); }
			else {
				if (requests.length === 2) { callbacks.onReasoning?.('HIDDEN_PDF_TEXT'); }
				callbacks.onToken('done');
				callbacks.onDone('end_turn');
			}
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			await files.writeFile(file, VSBuffer.fromString('%PDF-1.7\nUNREAD_FIRST_PAGE'));
			await files.writeFile(note, VSBuffer.fromString('SAVED_TEXT_ATTACHMENT'));
			const reads: unknown[] = [];
			const invoke = async (channel: string, _id: unknown, _data: unknown, range: unknown) => {
				reads.push([channel, range]);
				return { receipt: pdf, text: ['SELECTED_SECOND_PAGE'] };
			};
			Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
			const recorder = new InputRecorder('session', 'question');
			const mixed = await resolveStudioAttachments([entry, toFileVariableEntry(note)], files, CancellationToken.None,
				{ isDirty: () => false, getModel: () => null }, undefined, (item, uri, gitText) => {
					if (uri) { item.resource = hash(uri.toString()); }
					if (item.pdf) { assert.equal(gitText, undefined); }
					recorder.source(item);
				});
			assert.deepEqual(reads, [['vscode:ai-studio:pdf', entry.pdfRange]]);
			assert.equal(recorder.data.limited, false);
			assert.deepEqual(recorder.data.sources[0].pdf, pdf);
			const receipt = JSON.stringify(recorder.data);
			assert.doesNotMatch(receipt, /PRIVATE_PDF_BODY|SELECTED_SECOND_PAGE|UNREAD_FIRST_PAGE/);
			assert.ok(readInputRecord(JSON.parse(receipt), 'session', 'question'));
			assert.match(mixed.historyText!, /SAVED_TEXT_ATTACHMENT/);
			assert.doesNotMatch(mixed.historyText!, /PRIVATE_PDF_BODY|SELECTED_SECOND_PAGE|UNREAD_FIRST_PAGE/);
			await agent.run('question' + mixed.historyText, {
				sessionId: 'session', requestId: 'question', sourceUserMessage: 'question', requestInstruction: 'question' + mixed.text,
			});
			assert.equal(requests.length, 2);
			for (const request of requests) {
				assert.match(request, /第 2 页.*SELECTED_SECOND_PAGE/);
				assert.doesNotMatch(request, /UNREAD_FIRST_PAGE/);
			}
			assert.equal(saved.length, 1);
			assert.doesNotMatch(saved[0], /PRIVATE_PDF_BODY|SELECTED_SECOND_PAGE|HIDDEN_PDF_TEXT/);
			await agent.run('next', { sessionId: 'session', history: [{ requestId: 'question', userMessage: 'question', assistantMessage: 'done' }] });
			assert.match(requests[2], /SAVED_TEXT_ATTACHMENT/);
			assert.doesNotMatch(requests[2], /PRIVATE_PDF_BODY|SELECTED_SECOND_PAGE|HIDDEN_PDF_TEXT|第 2 页/);
		} finally {
			if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
			agent.dispose();
			files.dispose();
		}
	});
});
