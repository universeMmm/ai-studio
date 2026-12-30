/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** PDF text is opt-in. Persist only a 1-based inclusive range and a receipt,
 * never an extracted page, a path or a parser exception. */
export const maxStudioPdfPages = 20;
export const maxStudioPdfBytes = 16 * 1024 * 1024;
export const maxStudioPdfText = 24 * 1024;
export const maxStudioPdfDocuments = 4;

export interface StudioPdfRange { readonly start: number; readonly end: number }
const states = ['text', 'truncated', 'empty', 'scan', 'failed', 'budget'] as const;
const errors = {
	encrypted: '受保护的 PDF，无法读取',
	invalid: 'PDF 损坏或格式不支持',
	size: '文件超过 16 MiB',
	timeout: '读取超时',
	unavailable: 'PDF 读取器不可用',
	range: '页码超出范围',
	dirty: '文件有未保存的修改',
	limit: '本轮 PDF 读取数量已达上限',
};
export interface StudioPdfPage {
	readonly page: number;
	readonly state: typeof states[number];
}
export interface StudioPdfReceipt {
	readonly range: StudioPdfRange;
	readonly total?: number;
	readonly pages: readonly StudioPdfPage[];
	readonly error?: keyof typeof errors;
}
export interface StudioPdfResult {
	readonly receipt: StudioPdfReceipt;
	/** Aligned with receipt.pages. Unread pages have no text. */
	readonly text: readonly string[];
}

function pageNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 10_000_000;
}

export function isStudioPdfRange(input: unknown): input is StudioPdfRange {
	const range = input as StudioPdfRange | undefined;
	return !!range && typeof range === 'object' && !Array.isArray(range) && Object.keys(range).length === 2
		&& Object.hasOwn(range, 'start') && Object.hasOwn(range, 'end') && pageNumber(range.start)
		&& pageNumber(range.end) && range.end >= range.start && range.end - range.start < maxStudioPdfPages;
}

export function parseStudioPdfRange(input: string): StudioPdfRange | undefined {
	const match = /^([1-9]\d{0,7})(?:\s*[-–—至]\s*([1-9]\d{0,7}))?$/.exec(input.trim());
	if (!match) { return undefined; }
	const range = { start: Number(match[1]), end: Number(match[2] ?? match[1]) };
	return isStudioPdfRange(range) ? range : undefined;
}

export function formatStudioPdfRange(range: StudioPdfRange): string {
	return range.start === range.end ? `第 ${range.start} 页` : `第 ${range.start}–${range.end} 页`;
}

export function isStudioPdfReceipt(input: unknown): input is StudioPdfReceipt {
	const value = input as StudioPdfReceipt | undefined;
	if (!value || typeof value !== 'object' || Array.isArray(value) || !isStudioPdfRange(value.range)
		|| !Array.isArray(value.pages) || value.pages.length > maxStudioPdfPages
		|| Object.keys(value.pages).length !== value.pages.length
		|| Object.keys(value).some(key => !['range', 'pages', 'total', 'error'].includes(key))
		|| value.total !== undefined && !pageNumber(value.total)) { return false; }
	if (value.error !== undefined) {
		return typeof value.error === 'string' && Object.hasOwn(errors, value.error) && value.pages.length === 0
			&& (value.error === 'range' ? value.total !== undefined && value.range.end > value.total : value.total === undefined);
	}
	return value.total !== undefined && value.range.end <= value.total && value.pages.length === value.range.end - value.range.start + 1
		&& value.pages.every((item, index) => item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 2
			&& Object.hasOwn(item, 'page') && Object.hasOwn(item, 'state') && item.page === value.range.start + index && states.includes(item.state));
}

export function copyStudioPdfReceipt(receipt: StudioPdfReceipt): StudioPdfReceipt {
	const { range: { start, end }, total, error } = receipt;
	return { range: { start, end }, pages: receipt.pages.map(({ page, state }) => ({ page, state })),
		...(total !== undefined && { total }), ...(error && { error }) };
}

export function pdfFailure(range: StudioPdfRange, error: NonNullable<StudioPdfReceipt['error']>, total?: number): StudioPdfResult {
	return { receipt: { range, pages: [], error, ...(total !== undefined && { total }) }, text: [] };
}

export function isStudioPdfResult(input: unknown, range: StudioPdfRange, limit: number): input is StudioPdfResult {
	const result = input as StudioPdfResult | undefined;
	if (!result || !isStudioPdfReceipt(result.receipt) || !Array.isArray(result.text) || result.text.length !== result.receipt.pages.length
		|| result.receipt.range.start !== range.start || result.receipt.range.end !== range.end) { return false; }
	const encoder = new TextEncoder();
	for (const [index, page] of result.receipt.pages.entries()) {
		const text = result.text[index];
		if (typeof text !== 'string' || text.length > limit || !text.isWellFormed() || text.includes('\u0000')
			|| (page.state === 'text' || page.state === 'truncated' ? !text.trim() : text !== '')) { return false; }
		limit -= encoder.encode(text).length;
		if (limit < 0) { return false; }
	}
	return true;
}

const reasons = { truncated: '部分正文', empty: '空页', scan: '扫描页，需文字识别', failed: '读取失败', budget: '超出文本预算' };

export function studioPdfLabel(receipt: StudioPdfReceipt): string {
	const read = receipt.pages.filter(page => page.state === 'text' || page.state === 'truncated').length;
	const parts = [formatStudioPdfRange(receipt.range), '已读 ' + read + ' 页' + (receipt.total ? ' / 全文 ' + receipt.total + ' 页' : '')];
	if (receipt.error) { parts.push(errors[receipt.error]); }
	for (const state of states) {
		if (state === 'text') { continue; }
		const pages = receipt.pages.filter(page => page.state === state).map(page => page.page);
		if (pages.length) { parts.push('第 ' + pages.join('、') + ' 页' + reasons[state]); }
	}
	if (!read) { parts.push('仅路径'); }
	return parts.join(' · ');
}
