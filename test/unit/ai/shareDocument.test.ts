/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { isCancellationError } from '../../../src/vs/base/common/errors.js';
import { buildShareDocument, deletedShareSource, maxSelectedBytes, redactShareText } from '../../../src/vs/platform/ai/common/shareDocument.js';
import { maxShareBytes, shareZip } from '../../../src/vs/platform/ai/common/shareZip.js';
import type { StudioShareItem } from '../../../src/vs/platform/ai/common/studioShare.js';

const token = CancellationToken.None;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const image = { mime: 'image/png', data: VSBuffer.wrap(png) };

function item(number: number, fields: Partial<StudioShareItem> = {}): StudioShareItem {
	return { id: 'item-' + number, turn: 1, kind: 'answer', label: '回答', selected: true, text: '已完成', ...fields };
}

// Decode the two ZIP32 tables independently of the production writer. Require
// that every output byte belongs to a known entry, header or end record.
function unpack(raw: VSBuffer) {
	const bytes = Buffer.from(raw.buffer);
	const end = bytes.length - 22;
	assert.equal(bytes.readUInt32LE(end), 0x06054b50);
	assert.equal(bytes.readUInt32LE(end + 4), 0);
	const count = bytes.readUInt16LE(end + 10);
	assert.equal(bytes.readUInt16LE(end + 8), count);
	assert.equal(bytes.readUInt16LE(end + 20), 0);
	const start = bytes.readUInt32LE(end + 16);
	assert.equal(start + bytes.readUInt32LE(end + 12), end);
	const files = new Map<string, Buffer>();
	let central = start;
	let local = 0;
	for (let index = 0; index < count; index++) {
		assert.equal(bytes.readUInt32LE(central), 0x02014b50);
		assert.equal(bytes.readUInt32LE(central + 42), local);
		assert.equal(bytes.readUInt32LE(local), 0x04034b50);
		assert.equal(bytes.readUInt16LE(local + 6), 0); // No encryption or data descriptor.
		assert.equal(bytes.readUInt16LE(local + 8), 0); // STORE
		assert.equal(bytes.readUInt16LE(local + 10), 0);
		assert.equal(bytes.readUInt16LE(local + 12), 0x21);
		const length = bytes.readUInt32LE(local + 18);
		assert.equal(bytes.readUInt32LE(local + 22), length);
		const nameSize = bytes.readUInt16LE(local + 26);
		assert.equal(bytes.readUInt16LE(local + 28), 0);
		assert.deepEqual(bytes.subarray(central + 6, central + 32), bytes.subarray(local + 4, local + 30));
		assert.equal(bytes.readUInt16LE(central + 32), 0);
		const path = bytes.toString('utf8', local + 30, local + 30 + nameSize);
		assert.equal(bytes.toString('utf8', central + 46, central + 46 + nameSize), path);
		assert.ok(!files.has(path));
		const offset = local + 30 + nameSize;
		const contents = bytes.subarray(offset, offset + length);
		assert.equal(crc32(contents), bytes.readUInt32LE(local + 14));
		files.set(path, contents);
		local = offset + length;
		central += 46 + nameSize;
	}
	assert.equal(local, start);
	assert.equal(central, end);
	return files;
}

suite('Offline share document', () => {
	test('redacts local paths, network locations, credentials and private fields before sharing', () => {
		for (const sample of [
			'/Users/PRIVATE_SAMPLE/result.txt', 'C:\\Users\\PRIVATE_SAMPLE\\report.md', '\\\\fileserver\\PRIVATE_SAMPLE\\report',
			'src/PRIVATE_SAMPLE/report.ts', '../docs/PRIVATE_SAMPLE.md', 'output\\PRIVATE_SAMPLE.csv', '路径：src/PRIVATE_SAMPLE',
			'~/PRIVATE_SAMPLE/inputs', 'file:///Users/PRIVATE_SAMPLE', 'https://example.org/?access=PRIVATE_SAMPLE', 'PRIVATE_SAMPLE@example.org',
			'Authorization: Bearer PRIVATE_SAMPLE', 'X-Api-Key = PRIVATE_SAMPLE', 'Cookie: PRIVATE_SAMPLE', '{"password":"PRIVATE_SAMPLE"}',
			'令牌为 PRIVATE_SAMPLE', '访问凭据：PRIVATE_SAMPLE', 'sk-PRIVATE_SAMPLE', 'ghp_PRIVATE_SAMPLE',
			'-----BEGIN PRIVATE KEY-----\nPRIVATE_SAMPLE\n-----END PRIVATE KEY-----',
			'<think>PRIVATE_SAMPLE</think>', '<analysis>\nPRIVATE_SAMPLE\n</analysis>', 'reasoning_content: PRIVATE_SAMPLE',
			'system_prompt=PRIVATE_SAMPLE', 'tool_input: PRIVATE_SAMPLE', 'pass\u200bword=PRIVATE_SAMPLE',
			'pass\u0000word=PRIVATE_SAMPLE', 'pass\u001b[31mword\u001b[0m: PRIVATE_SAMPLE', 'token is PRIVATE_SAMPLE',
			'{\\"password\\":\\"PRIVATE_SAMPLE\\"}', '{\\"tool_input\\":\\"PRIVATE_SAMPLE\\"}',
		]) {
			const clean = redactShareText('开始\r\n' + sample + '\r\n结束');
			assert.doesNotMatch(clean, /PRIVATE_SAMPLE/, sample);
			assert.ok(clean.startsWith('开始\n') && clean.endsWith('\n结束'), sample);
			assert.equal(redactShareText(clean), clean);
		}
		assert.equal(redactShareText('普通文本\t1 + 2 = 3\r\n下一行'), '普通文本\t1 + 2 = 3\n下一行');
	});

	test('preserves long unbroken text while still redacting the following line', () => {
		const value = 'A'.repeat(128 * 1024);
		assert.equal(redactShareText(value + '\nsecret: PRIVATE_SAMPLE'), value + '\n[凭据已隐藏]');
	});

	test('shares selected fields only, preserving turn order and only links to included records', async () => {
		const items = [
			item(1, { kind: 'request', label: '问题', text: '检查构建', links: ['item-1', 'item-2', 'item-3', 'item-9'] }),
			item(2, { selected: false, text: 'HIDDEN_ANSWER', label: 'HIDDEN_LABEL' }),
			{ ...item(3, { turn: 2, kind: 'status', label: '状态', text: '已取消' }), modelPrivate: 'HIDDEN_MODEL' },
			item(4, { turn: 3, kind: 'attachment', label: 'HIDDEN_FILE', image, selected: false }),
		];
		const archive = await buildShareDocument(items, 'zip', token);
		assert.doesNotMatch(archive.toString(), /HIDDEN_|data:image/);
		const files = unpack(archive);
		assert.deepEqual([...files.keys()].sort(), ['index.html', 'manifest.json']);
		const html = files.get('index.html')!.toString();
		assert.deepEqual(files.get('index.html'), Buffer.from((await buildShareDocument(items, 'html', token)).buffer));
		assert.match(html, /第 1 轮[\s\S]*检查构建[\s\S]*第 2 轮[\s\S]*已取消/);
		assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]), ['#item-3']);
		assert.deepEqual(JSON.parse(files.get('manifest.json')!.toString()), {
			format: 'ai-studio.share', version: 1, items: [
				{ id: 'item-1', turn: 1, kind: 'request', label: '问题', text: '检查构建', links: ['item-3'] },
				{ id: 'item-3', turn: 2, kind: 'status', label: '状态', text: '已取消' },
			]
		});
	});

	test('unchecked, included and permanently deleted references have different frozen contents', async () => {
		const ref = item(1, { kind: 'reference', label: 'ORIGINAL_TITLE', source: '来源 A', text: 'SOURCE_BODY', links: ['item-2'] });
		const answer = item(2, { text: 'OWN_ANSWER' });
		const omitted = await buildShareDocument([{ ...ref, selected: false }, answer], 'zip', token);
		assert.match(omitted.toString(), /来源 A/);
		assert.doesNotMatch(omitted.toString(), /SOURCE_BODY/);
		const frozen = await buildShareDocument([ref, answer], 'zip', token);
		const deleted = await buildShareDocument([{ ...ref, source: deletedShareSource, image, disabled: true }, answer], 'zip', token);
		assert.doesNotMatch(deleted.toString(), /ORIGINAL_TITLE|来源 A|SOURCE_BODY|data:image|files\//);
		for (const bytes of unpack(deleted).values()) {
			assert.match(bytes.toString(), /来源已删除/);
			assert.match(bytes.toString(), /OWN_ANSWER/);
		}
		assert.match(frozen.toString(), /SOURCE_BODY/);
		assert.doesNotMatch(frozen.toString(), /来源已删除/);
	});

	test('encodes markup as plain text and prevents external or active HTML content', async () => {
		const input = item(1, { kind: 'reference', source: '<svg> PRIVATE_SAMPLE@example.org', label: '</h3><script>run()</script>',
			text: '</pre><img src="https://example.org/PRIVATE_SAMPLE"><iframe></iframe>\n密码: PRIVATE_SAMPLE' });
		const html = (await buildShareDocument([input], 'html', token)).toString();
		assert.match(html, /default-src 'none'/);
		assert.match(html, /img-src data:/);
		assert.match(html, /base-uri 'none'/);
		assert.match(html, /&lt;script&gt;run\(\)&lt;\/script&gt;/);
		assert.match(html, /&lt;img/);
		assert.doesNotMatch(html, /PRIVATE_SAMPLE|<\/?(?:script|svg|img|iframe|object|form)\b|<[^>]*\s(?:href|src)=/i);
	});

	test('bundles selected raster and UTF-8 copies with generated names and digests of exported bytes', async () => {
		const items = [
			item(1, { kind: 'attachment', image, text: 'ORIGINAL_METADATA', label: '图表' }),
			item(2, { kind: 'artifact', label: '报告 v1', text: '标题\r\n令牌: PRIVATE_SAMPLE' }),
			item(3, { kind: 'artifact', label: '报告 v2', text: '未选版本', selected: false }),
		];
		const zip = await buildShareDocument(items, 'zip', token);
		assert.doesNotMatch(zip.toString(), /ORIGINAL_METADATA|PRIVATE_SAMPLE|未选版本/);
		const files = unpack(zip);
		assert.deepEqual([...files.keys()].sort(), ['files/item-1.png', 'files/item-2.txt', 'index.html', 'manifest.json']);
		assert.deepEqual(files.get('files/item-1.png'), png);
		assert.equal(files.get('files/item-2.txt')!.toString(), redactShareText(items[1].text));
		const html = files.get('index.html')!.toString();
		assert.ok(html.includes('data:image/png;base64,' + png.toString('base64')));
		const manifest = JSON.parse(files.get('manifest.json')!.toString());
		for (const entry of manifest.items) {
			const body = files.get(entry.file)!;
			assert.equal(entry.bytes, body.length);
			assert.equal(entry.sha256, createHash('sha256').update(body).digest('hex'));
		}
	});

	test('refuses empty, unresolved, malformed and duplicate choices', async () => {
		for (const choices of [
			[], [item(1, { selected: false })], [item(1, { issue: 'missing' })], [item(1, { disabled: true })],
			[item(1), item(1)], [item(1, { turn: 0 })], [item(1, { id: 'item-1" tabindex="0' })],
			[item(1, { kind: 'attachment', image: { mime: 'image/png', data: VSBuffer.fromString('<svg/>') } })],
			[item(1, { kind: 'artifact', image: { ...image, mime: 'image/svg+xml' } })],
		]) { await assert.rejects(buildShareDocument(choices, 'zip', token)); }
	});

	test('rejects unsafe ZIP paths, excessive entries and output exceeding the total byte budget', async () => {
		const empty = VSBuffer.fromString('');
		for (const name of ['../index.html', '/index.html', 'files/report.txt', 'files/item-1.svg', 'files/../index.html', 'files/item-2.png?other']) {
			await assert.rejects(shareZip(new Map([[name, empty]]), token), /名称/);
		}
		const files = new Map<string, VSBuffer>();
		for (let n = 1; n <= 8193; n++) { files.set('files/item-' + n + '.txt', empty); }
		await assert.rejects(shareZip(files, token), /过多/);
		const full = VSBuffer.wrap(new Uint8Array(maxShareBytes - 1));
		await assert.rejects(shareZip(new Map([['manifest.json', full]]), token), /64 MiB/);
		const chunk = ' '.repeat(maxSelectedBytes / 24);
		const selected = Array.from({ length: 25 }, (_, i) => item(i + 1, { text: chunk }));
		await assert.rejects(buildShareDocument(selected, 'html', token), /24 MiB/);
	});

	test('cancellation before serialization or during ZIP checksumming returns no partial document', async () => {
		await assert.rejects(buildShareDocument([item(1)], 'html', CancellationToken.Cancelled), isCancellationError);
		await assert.rejects(shareZip(new Map(), CancellationToken.Cancelled), isCancellationError);
		const source = new CancellationTokenSource();
		try {
			const reading = shareZip(new Map([['files/item-1.txt', VSBuffer.wrap(new Uint8Array(2 * 1024 * 1024))]]), source.token);
			source.cancel();
			await assert.rejects(reading, isCancellationError);
		} finally { source.dispose(); }
	});

	test('cancelling during the final attachment digest also stops standalone HTML', async () => {
		const source = new CancellationTokenSource();
		try {
			const result = buildShareDocument([item(1, { kind: 'attachment' })], 'html', source.token);
			source.cancel();
			await assert.rejects(result, isCancellationError);
		} finally { source.dispose(); }
	});
});
