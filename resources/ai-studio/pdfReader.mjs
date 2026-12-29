/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// This module runs in a disposable, sandboxed Chromium renderer. Only the
// host-supplied bytes, selected page interval and packaged PDF.js assets exist
// at this origin. No viewer, embedded actions, form filling or rendering.
import { getDocument, GlobalWorkerOptions, OPS } from './build/pdf.min.mjs';

GlobalWorkerOptions.workerSrc = new URL('./build/pdf.worker.min.mjs', import.meta.url).href;

const images = new Set([OPS.paintImageXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObject,
	OPS.paintInlineImageXObjectGroup, OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat]);
const encoder = new TextEncoder();

async function readPage(page, limit) {
	const reader = page.streamTextContent().getReader();
	const buffer = new Uint8Array(limit);
	let size = 0;
	let truncated = false;
	try {
		outer: while (true) {
			const { done, value } = await reader.read();
			if (done) { break; }
			for (const item of value.items) {
				if (typeof item.str !== 'string') { continue; }
				const part = item.str.replaceAll('\0', '') + (item.hasEOL ? '\n' : '');
				const { read, written } = encoder.encodeInto(part, buffer.subarray(size));
				size += written;
				if (read < part.length) { truncated = true; break outer; }
			}
		}
	} finally {
		// A worker that already closed its stream has no sink left to send a
		// cancellation acknowledgement. Do not block the page on that reply.
		if (truncated) { void reader.cancel(new Error('Text budget reached')).catch(() => {}); }
		reader.releaseLock();
	}
	const text = new TextDecoder().decode(buffer.subarray(0, size)).trim();
	if (text) { return { text, state: truncated ? 'truncated' : 'text' }; }
	if (truncated) { return { text: '', state: 'budget' }; }
	// Only inspect graphics operators on textless pages. A blank sheet is
	// different from an image that would require OCR.
	const ops = await page.getOperatorList();
	return { state: ops.fnArray.some(op => images.has(op)) ? 'scan' : 'empty', text: '' };
}

async function extract() {
	const { range, limit } = await (await fetch('./selection')).json();
	const data = new Uint8Array(await (await fetch('./document')).arrayBuffer());
	const failure = (error, total) => ({ receipt: { range, error, pages: [], ...(total && { total }) }, text: [] });
	const task = getDocument({
		data, disableFontFace: true, useSystemFonts: false, enableXfa: false, useWasm: false,
		disableAutoFetch: true, disableStream: true, disableRange: true, stopAtErrors: true, verbosity: 0,
		maxImageSize: 16 * 1024 * 1024, useWorkerFetch: true,
		cMapUrl: new URL('./cmaps/', import.meta.url).href, cMapPacked: true,
		standardFontDataUrl: new URL('./standard_fonts/', import.meta.url).href,
	});
	try {
		const document = await task.promise;
		if (await document.getPermissions() !== null) { return failure('encrypted'); }
		const total = document.numPages;
		if (range.end > total) { return failure('range', total); }
		let remaining = limit;
		const pages = [], text = [];
		for (let number = range.start; number <= range.end; number++) {
			let page;
			let result = { state: 'budget', text: '' };
			if (remaining > 0) {
				try {
					page = await document.getPage(number);
					result = await readPage(page, remaining);
				} catch { result = { state: 'failed', text: '' }; }
				finally { page?.cleanup(); }
			}
			pages.push({ page: number, state: result.state });
			text.push(result.text);
			remaining -= encoder.encode(result.text).length;
		}
		return { receipt: { range, total, pages }, text };
	} catch (error) {
		return failure(error?.name === 'PasswordException' ? 'encrypted' : 'invalid');
	} finally { await task.destroy(); }
}

globalThis.studioPdfResult = extract();
