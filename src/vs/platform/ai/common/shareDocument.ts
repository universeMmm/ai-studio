/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeBase64, VSBuffer } from '../../../base/common/buffer.js';
import type { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError, ExpectedError } from '../../../base/common/errors.js';
import { escape, removeAnsiEscapeCodes } from '../../../base/common/strings.js';
import { artifactDigest, validArtifactBytes } from './artifactVersions.js';
import { maxShareBytes, shareZip } from './shareZip.js';
import type { StudioShareFormat, StudioShareItem, StudioShareKind } from './studioShare.js';

export const deletedShareSource = '来源已删除';
export const maxSelectedBytes = 24 * 1024 * 1024;

export const shareLabels: Readonly<Record<StudioShareKind, string>> = {
	request: '提问', answer: '回答', status: '执行状态', plan: '计划', step: '执行步骤',
	check: '检查', diff: '文件差异', artifact: '任务产物', attachment: '附件', reference: '会话引用',
};

/** Apply to each visible field before preview, and again on serialization.
 * No Markdown, links, tool parameters, hidden model turns or live file handles. */
export function redactShareText(value: string): string {
	return removeAnsiEscapeCodes(value).replace(/\r\n?/g, '\n').replace(/[\p{Bidi_Control}\u200b-\u200d\ufeff]/gu, '')
		.replace(/[\p{Cc}]/gu, ch => ch === '\t' || ch === '\n' ? ch : '')
		.replace(/-----BEGIN [^-\n]{0,60}PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]{0,60}PRIVATE KEY-----|$)/gi, '[密钥已隐藏]')
		.replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '[内部内容已隐藏]')
		.replace(/\b(?:assistant[_-]?analysis|reasoning[_-]?content|private[_-]?reasoning|tool[_-]?input|system[_-]?prompt)(?:\\?["'])?\s*[:=].*/gi, '[内部字段已隐藏]')
		.replace(/(?:(?<![\w.-])[\w.-]{0,96}(?:access[_-]?key|api[_-]?key|secret|token|password|passphrase|passwd|authorization|cookie|credential)[\w.-]{0,96}|密码|口令|密钥|令牌|访问凭据)(?:\\?["'])?(?:\s*[:=：为是]|\s+is\b)\s*[^\n]*/gi, '[凭据已隐藏]')
		.replace(/\b(?:Bearer|Basic)\s+[^\s,'"]+|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w.=-]{6,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, '[凭据已隐藏]')
		.replace(/(?:[a-zA-Z][a-zA-Z\d+.-]{0,30}:\/\/|mailto:)[^\s<>"'，。；]+/gi, '[地址已隐藏]')
		.replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[邮箱已隐藏]')
		.replace(/(?:^|(?<=[\s"'(`=：:，；、]))(?:\.{1,2}|[\p{L}\d_.-]{1,120})[\\/](?=[\p{L}\d_.-])[^\s"'<>，。；|]+/gmu, '[路径已隐藏]')
		.replace(/(?:[a-zA-Z]:[\\/]|\\\\|~\/|(?<![\w<])\/(?![\s>]))[^\n\r\t"'<>，。；、：|]*/g, '[路径已隐藏]');
}

export function shareText(raw: string) {
	if (raw.length > 8 * 1024 * 1024) { throw new ExpectedError('正文超过 8 MiB，无法完整导出。'); }
	const text = redactShareText(raw);
	return { text, redacted: text !== raw, bytes: VSBuffer.fromString(text).byteLength };
}

interface RecordItem {
	readonly id: string;
	readonly turn: number;
	readonly kind: StudioShareKind;
	readonly label: string;
	readonly text?: string;
	readonly source?: string;
	readonly links?: string[];
	readonly file?: string;
	readonly bytes?: number;
	readonly sha256?: string;
}

const css = `
:root{color-scheme:light dark;--ink:#212326;--muted:#59616c;--line:#dcdfe4;--tint:#005ab9;--paper:#fff;--accent:#f3f6fb}
@media(prefers-color-scheme:dark){:root{--ink:#f1f2f4;--muted:#b1b6c0;--line:#373a40;--tint:#88bfff;--paper:#191a1d;--accent:#22262f}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.7 system-ui,-apple-system,sans-serif}
main{max-width:820px;margin:auto;padding:clamp(18px,5vw,48px);overflow-wrap:anywhere}
header{padding-bottom:22px;border-bottom:1px solid var(--line)}
header div{font-size:13px;letter-spacing:.05em;color:var(--tint);font-weight:600}
h1,h2,h3,p,pre{margin:0}h1{font-size:30px;letter-spacing:-.03em;margin-top:6px}
h2{font-size:21px;margin:30px 0 8px}h3{font-size:15px;font-weight:600}
article{padding:18px 0;border-bottom:1px solid var(--line);scroll-margin:20px}
article:target{outline:2px solid var(--tint);outline-offset:5px;border-radius:5px}
pre{white-space:pre-wrap;tab-size:4;margin-top:8px;font:inherit}
.diff pre,.artifact pre,.attachment pre{font:14px/1.65 ui-monospace,SFMono-Regular,monospace;background:var(--accent);padding:14px;border-radius:10px}
p,small{font-size:14px;color:var(--muted)}small{display:block;margin-top:10px}a{color:var(--tint)}a:focus-visible{outline:2px solid var(--tint)}
img{display:block;max-width:100%;max-height:80vh;margin:12px 0;object-fit:contain}
@media print{article{break-inside:avoid}h2,h3{break-after:avoid}}
`;

function article(item: RecordItem, byId: ReadonlyMap<string, RecordItem>, image?: VSBuffer): string {
	const links = (item.links ?? []).map(id => `<a href="#${id}">${escape(byId.get(id)!.label)}</a>`);
	const source = item.source ? '<p>' + escape(item.source) + '</p>' : '';
	const text = item.text !== undefined ? '<pre>' + escape(item.text) + '</pre>' : '';
	const picture = image ? '<img alt="已选图片" src="data:image/png;base64,' + encodeBase64(image) + '">' : '';
	return `<article id="${item.id}" class="${item.kind}"><h3>${escape(item.label)}</h3>${source}${text}${picture}${links.length ? '<small>相关记录　' + links.join(' · ') + '</small>' : ''}</article>`;
}

/** Each field comes from an allowlist. A reference carries a source line even
 * when its body is unchecked. The viewer is standalone and never runs scripts. */
export async function buildShareDocument(items: readonly StudioShareItem[], format: StudioShareFormat, token: CancellationToken): Promise<VSBuffer> {
	const included = items.filter(item => item.selected || item.kind === 'reference' && item.source);
	const ids = new Set(included.map(item => item.id));
	if (!ids.size) { throw new ExpectedError('请先选择要导出的内容。'); }
	if (ids.size !== included.length || ids.size > 8000) { throw new ExpectedError('记录数量或标识异常，请重新打开导出预览。'); }
	const files = new Map<string, VSBuffer>();
	const records: RecordItem[] = [];
	let total = 0;
	for (const item of included) {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (!/^item-[1-9]\d{0,6}$/.test(item.id) || !Object.hasOwn(shareLabels, item.kind) || !Number.isSafeInteger(item.turn) || item.turn < 1) {
			throw new ExpectedError('无法核对导出记录。');
		}
		const deleted = item.kind === 'reference' && item.source === deletedShareSource;
		const body = item.selected && !deleted;
		if (body && (item.issue || item.disabled)) { throw new ExpectedError('请先检查不可用的内容。'); }
		const label = deleted ? shareLabels.reference : redactShareText(item.label);
		const text = body && !item.image ? redactShareText(item.text) : undefined;
		const source = item.kind === 'reference' && item.source ? redactShareText(item.source) : undefined;
		const links = body ? item.links?.filter(link => ids.has(link) && link !== item.id) : undefined;
		const data = body && item.image?.data;
		if (data && (item.image?.mime !== 'image/png' || !validArtifactBytes('image', 'image/png', data))) { throw new ExpectedError('图片不是可用的 PNG 副本。'); }
		const bytes = data || VSBuffer.fromString(text ?? '');
		total += bytes.byteLength + VSBuffer.fromString(label + (source ?? '')).byteLength;
		if (total > maxSelectedBytes) { throw new ExpectedError('已选内容超过 24 MiB，请分批导出。'); }
		const file = body && (item.kind === 'artifact' || item.kind === 'attachment') ? 'files/' + item.id + (data ? '.png' : '.txt') : undefined;
		if (file) { files.set(file, bytes); }
		records.push({ id: item.id, turn: item.turn, kind: item.kind, label, text, source,
			...(links?.length && { links }), ...(file && { file, bytes: bytes.byteLength, sha256: await artifactDigest(bytes) }) });
	}
	const byId = new Map(records.map(item => [item.id, item]));
	const turns = new Set(records.map(item => item.turn));
	const pages = [`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width, initial-scale=1"><title>会话记录 · AI Studio</title><style>${css}</style></head><body><main><header><div>AI Studio　/　离线副本</div><h1>会话记录</h1><p>${turns.size} 轮对话 · ${records.length} 项记录</p></header>`];
	let turn = 0;
	for (const item of records) {
		if (turn !== item.turn) { turn = item.turn; pages.push(`<h2>第 ${turn} 轮</h2>`); }
		pages.push(article(item, byId, item.file?.endsWith('.png') ? files.get(item.file) : undefined));
	}
	pages.push('</main></body></html>');
	const html = VSBuffer.fromString(pages.join('\n'));
	if (html.byteLength > maxShareBytes) { throw new ExpectedError('可读记录超过 64 MiB，请分批导出。'); }
	if (token.isCancellationRequested) { throw new CancellationError(); }
	if (format === 'html') { return html; }
	files.set('index.html', html);
	files.set('manifest.json', VSBuffer.fromString(JSON.stringify({ format: 'ai-studio.share', version: 1, items: records }, undefined, 2)));
	return shareZip(files, token);
}
