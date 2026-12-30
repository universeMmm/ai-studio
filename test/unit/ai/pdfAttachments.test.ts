/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { isCancellationError } from '../../../src/vs/base/common/errors.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { InputSource } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { isStudioPdfRange, isStudioPdfReceipt, isStudioPdfResult, maxStudioPdfBytes, maxStudioPdfText, parseStudioPdfRange, pdfFailure, studioPdfLabel } from '../../../src/vs/platform/ai/common/studioPdf.js';
import type { IFileService } from '../../../src/vs/platform/files/common/files.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { sameRetryVersion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioRetryDraft.js';
import { toFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { pdfSelectionTarget, revisePdfSelection } from '../../../src/vs/workbench/contrib/chat/common/attachments/studioFileSelection.js';

const range = { start: 2, end: 3 };
const receipt = { range, pages: [{ page: 2, state: 'text' }, { page: 3, state: 'empty' }], total: 7 } as const;
const entry = (name = 'sample.pdf') => ({ ...toFileVariableEntry(URI.file('/project/' + name)), pdfRange: range });
const timer = pdfFailure(range, 'timeout');

function fixture(value = VSBuffer.fromString('%PDF-1.7\nPRIVATE')) {
	const reads: number[] = [];
	const files = {
		realpath: async (uri: URI) => uri,
		readFile: async (_uri: URI, options: { length: number }) => {
			reads.push(options.length);
			return { value, etag: 'etag' };
		},
	} as unknown as IFileService;
	return { files, reads };
}

suite('PDF selection and attachment limits', () => {
	let previous: PropertyDescriptor | undefined;
	const bridge = (invoke: (...args: unknown[]) => Promise<unknown>) =>
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
	setup(() => { previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode'); });
	teardown(() => {
		if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
	});

	test('allows one contiguous interval of up to twenty pages, without accepting suffixes', () => {
		assert.deepEqual(parseStudioPdfRange(' 4 '), { start: 4, end: 4 });
		assert.deepEqual(parseStudioPdfRange('2 至 21'), { start: 2, end: 21 });
		assert.deepEqual(parseStudioPdfRange('2–3'), range);
		for (const value of ['-1', '0', '1.1', '1e2', '2,3', '1-21', '3-2', '', '2-3 text', '10000001']) {
			assert.equal(parseStudioPdfRange(value), undefined);
		}
		assert.ok(!isStudioPdfRange({ ...range, path: 'other' }));
	});

	test('editing a range does not mutate drafts or reattach a removed entry', () => {
		const file = entry();
		assert.equal(pdfSelectionTarget(file), file);
		assert.equal(pdfSelectionTarget(entry('a.txt')), undefined);
		assert.equal(revisePdfSelection(file, [], range), undefined);
		assert.equal(revisePdfSelection(file, [file], { start: 0, end: 1 }), undefined);
		const next = revisePdfSelection(file, [file], undefined);
		assert.ok(next && !next.pdfRange && next.id === file.id);
		assert.deepEqual(file.pdfRange, range);
	});

	test('rejects wrong page order, invented page states, excess text and hidden text for unread pages', () => {
		assert.ok(isStudioPdfResult({ receipt, text: ['字', ''] }, range, 3));
		assert.ok(isStudioPdfResult(timer, range, 3));
		assert.match(studioPdfLabel(timer.receipt), /读取超时.*仅路径/);
		assert.ok(!isStudioPdfReceipt({ ...receipt, pages: [...receipt.pages].reverse() }));
		assert.ok(!isStudioPdfReceipt({ ...receipt, pages: [{ page: 2, state: 'ocr' }, receipt.pages[1]] }));
		assert.ok(!isStudioPdfReceipt({ ...receipt, error: 'size' }));
		assert.ok(!isStudioPdfResult({ receipt, text: ['字', ''] }, range, 2));
		assert.ok(!isStudioPdfResult({ receipt, text: ['x', 'PRIVATE'] }, range, 15));
		assert.ok(!isStudioPdfResult({ receipt, text: ['x', ''] }, { start: 1, end: 2 }, 15));
	});

	test('disallows stale range metadata on non-PDF paths and sends no data for dirty documents', async () => {
		const { files, reads } = fixture();
		const sources: InputSource[] = [];
		bridge(async () => assert.fail('unexpected parser call'));
		const result = await resolveStudioAttachments([entry('a.txt'), entry()], files, CancellationToken.None,
			{ getModel: () => null, isDirty: () => true }, undefined, source => sources.push(source));
		assert.equal(sources[0].treatment, 'omitted');
		assert.equal(sources[1].pdf?.error, 'dirty');
		assert.doesNotMatch(result.text, /a\.txt|PRIVATE/);
		assert.equal(reads.length, 0);
	});

	test('limits documents before opening a fifth file and never retains parser text in normal history', async () => {
		const { files, reads } = fixture();
		const sources: InputSource[] = [];
		const calls: unknown[][] = [];
		bridge(async (...args) => {
			calls.push(args);
			return { receipt, text: ['SELECTED', ''] };
		});
		const result = await resolveStudioAttachments(Array.from({ length: 5 }, (_, i) => entry(i + '.pdf')), files, CancellationToken.None,
			undefined, undefined, source => sources.push(source));
		assert.equal(calls.length, 4);
		assert.ok(calls.every(([channel, , data, selected, limit]) => channel === 'vscode:ai-studio:pdf' && data instanceof Uint8Array
			&& selected === range && Number(limit) < maxStudioPdfText));
		assert.deepEqual(reads, Array(4).fill(maxStudioPdfBytes + 1));
		assert.equal(sources[4].pdf?.error, 'limit');
		assert.equal(sources[0].treatment, 'truncated');
		assert.equal(result.historyText, '');
		assert.match(result.text, /\[第 2 页\]\nSELECTED/);
		assert.doesNotMatch(result.text, /PRIVATE|\[第 3 页\]/);
	});

	test('without a Git baseline, equal etags and lengths cannot hide a changed PDF or changed page text', async () => {
		const resolve = async (lastByte: number, body: string) => {
			const { files } = fixture(VSBuffer.wrap(Uint8Array.from([...Buffer.from('%PDF-1.7\n'), 0, lastByte])));
			bridge(async () => ({ receipt, text: [body, ''] }));
			const sources: InputSource[] = [];
			await resolveStudioAttachments([entry()], files, CancellationToken.None, { getModel: () => null, isDirty: () => false },
				undefined, source => sources.push(source));
			assert.match(sources[0].pdfVersion!, /^[0-9a-f]{64}$/);
			assert.equal(sources[0].treatment, 'truncated');
			assert.ok(Number.isSafeInteger(sources[0].disk));
			return sources[0];
		};
		const original = await resolve(255, '甲');
		const identical = await resolve(255, '甲');
		assert.equal(identical.pdfVersion, original.pdfVersion);
		assert.ok(sameRetryVersion(original, identical));
		for (const changed of [await resolve(254, '甲'), await resolve(255, '乙')]) {
			assert.deepEqual({ ...changed, pdfVersion: original.pdfVersion }, original);
			assert.notEqual(changed.pdfVersion, original.pdfVersion);
			assert.equal(sameRetryVersion(original, changed), false);
		}
	});

	test('the version covers the native ID, physical page range and unread page states even for identical text', async () => {
		const { files } = fixture();
		const resolve = async (id: string, last: 'empty' | 'scan' | 'absent') => {
			const pages = last === 'absent' ? [receipt.pages[0]] : [receipt.pages[0], { page: 3, state: last }];
			const pdfRange = { start: 2, end: pages.length + 1 };
			bridge(async () => ({ receipt: { range: pdfRange, total: 7, pages }, text: pages.map(page => page.page === 2 ? 'PRIVATE_PAGE' : '') }));
			const sources: InputSource[] = [];
			await resolveStudioAttachments([{ ...entry(), id, pdfRange }], files, CancellationToken.None,
				{ getModel: () => null, isDirty: () => false }, undefined, source => sources.push(source));
			assert.match(sources[0].pdfVersion!, /^[0-9a-f]{64}$/);
			return sources[0];
		};
		const original = await resolve('Aa', 'empty');
		const changedId = await resolve('BB', 'empty');
		// The existing 32-bit attachment identity is equal for these two IDs.
		assert.equal(original.identity, changedId.identity);
		for (const changed of [changedId, await resolve('Aa', 'scan'), await resolve('Aa', 'absent')]) {
			assert.equal(changed.bytes, original.bytes);
			assert.notEqual(changed.pdfVersion, original.pdfVersion);
		}
	});

	test('a late parser result cannot be published after cancellation', async () => {
		const { files } = fixture();
		const started = new DeferredPromise<unknown>();
		const late = new DeferredPromise<unknown>();
		const task = new CancellationTokenSource();
		const cancelled: unknown[] = [];
		bridge(async (channel, id) => {
			if (channel === 'vscode:ai-studio:cancelExec') { cancelled.push(id); return; }
			await started.complete(id);
			return late.p;
		});
		const sources: InputSource[] = [];
		try {
			const pending = resolveStudioAttachments([entry()], files, task.token, undefined, undefined, source => sources.push(source));
			const id = await started.p;
			task.cancel();
			await assert.rejects(pending, isCancellationError);
			await late.complete({ receipt, text: ['LATE', ''] });
			assert.deepEqual(cancelled, [id]);
			assert.deepEqual(sources, []);
		} finally { task.dispose(true); }
	});
});
