/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { timeout } from '../../../base/common/async.js';
import { VSBuffer, writeUInt16LE } from '../../../base/common/buffer.js';
import type { CancellationToken } from '../../../base/common/cancellation.js';
import { CancellationError, ExpectedError } from '../../../base/common/errors.js';

const table = Uint32Array.from({ length: 256 }, (_, i) => {
	let value = i;
	for (let bit = 0; bit < 8; bit++) { value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; }
	return value;
});

export const maxShareBytes = 64 * 1024 * 1024;

/** A bounded ZIP32 STORE writer for the sandboxed workbench. Entry names are
 * generated locally. No workspace filenames, timestamps, permissions or host paths. */
export async function shareZip(files: ReadonlyMap<string, VSBuffer>, token: CancellationToken): Promise<VSBuffer> {
	if (files.size > 8192) { throw new ExpectedError('已选文件过多，请分批导出。'); }
	const payload: VSBuffer[] = [];
	const directory: VSBuffer[] = [];
	let offset = 0, size = 0, processed = 0;
	for (const [path, data] of files) {
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (!/^(?:index\.html|manifest\.json|files\/item-[1-9]\d{0,6}\.(?:txt|png))$/.test(path)) { throw new ExpectedError('分享包条目名称无效。'); }
		const name = VSBuffer.fromString(path);
		if (offset + size + data.byteLength + 98 + name.byteLength * 2 > maxShareBytes) { throw new ExpectedError('分享包超过 64 MiB，请减少所选内容。'); }
		let crc = 0xffffffff;
		for (let i = 0; i < data.byteLength; i++) {
			crc = (crc >>> 8) ^ table[(crc ^ data.buffer[i]) & 0xff];
			if (++processed === 1024 * 1024) {
				processed = 0;
				await timeout(0, token);
			}
		}
		const local = VSBuffer.wrap(new Uint8Array(30));
		local.writeUInt32LE(0x04034b50, 0);
		writeUInt16LE(local.buffer, 20, 4);
		writeUInt16LE(local.buffer, 0x21, 12); // 1980-01-01
		local.writeUInt32LE((crc ^ 0xffffffff) >>> 0, 14);
		local.writeUInt32LE(data.byteLength, 18);
		local.writeUInt32LE(data.byteLength, 22);
		writeUInt16LE(local.buffer, name.byteLength, 26);
		const central = VSBuffer.wrap(new Uint8Array(46));
		central.writeUInt32LE(0x02014b50, 0);
		writeUInt16LE(central.buffer, 20, 4);
		central.set(local.slice(4), 6);
		central.writeUInt32LE(offset, 42);
		directory.push(central, name);
		payload.push(local, name, data);
		offset += local.byteLength + name.byteLength + data.byteLength;
		size += central.byteLength + name.byteLength;
	}
	const end = VSBuffer.wrap(new Uint8Array(22));
	end.writeUInt32LE(0x06054b50, 0);
	writeUInt16LE(end.buffer, files.size, 8);
	writeUInt16LE(end.buffer, files.size, 10);
	end.writeUInt32LE(size, 12);
	end.writeUInt32LE(offset, 16);
	if (token.isCancellationRequested) { throw new CancellationError(); }
	return VSBuffer.concat([...payload, ...directory, end]);
}
