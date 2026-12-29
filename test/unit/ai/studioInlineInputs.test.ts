/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { checkInlineInputs, InlineInputCapture } from '../../../src/vs/workbench/contrib/aiChat/browser/studioInlineInputs.js';
import { IChatRequestVariableEntry, OmittedState } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import type { IChatRequestModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';

const paste = (code = 'PRIVATE_甲\r\n📎', id = 'selection') => ({
	kind: 'paste' as const, id, name: 'PRIVATE_PASTE', code, value: 'PRIVATE_WRAPPER', copiedFrom: undefined,
	language: 'text', pastedLines: '2 lines', fileName: 'PRIVATE_NAME',
});
const image = (id = 'attachment') => ({
	kind: 'image' as const, id, name: 'PRIVATE_IMAGE', mimeType: 'image/gif', omittedState: OmittedState.Partial,
	value: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
});

function request(variables: IChatRequestVariableEntry[], session = 'local', id = 'turn') {
	return upcastPartial<IChatRequestModel>({
		id, session: upcastPartial<IChatRequestModel['session']>({ sessionResource: LocalChatSessionUri.forSession(session) }),
		variableData: { variables },
	});
}

async function submitted(variables: IChatRequestVariableEntry[]) {
	const model = request(variables);
	const session = model.session.sessionResource.toString();
	const capture = new InlineInputCapture(session, model.id);
	const recorder = new InputRecorder(session, model.id);
	recorder.data.baseline = {
		ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
		fingerprint: 'e'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0,
	};
	recorder.source({ kind: 'instruction', treatment: 'included' });
	const attachments = await resolveStudioAttachments(variables, {
		realpath: async () => assert.fail('Unexpected file lookup'),
		readFile: async () => assert.fail('Unexpected file access'),
	}, CancellationToken.None, undefined, undefined, (source, _uri, _included, content) => {
		if (content) { capture.add(source, content); }
		recorder.source(source);
	});
	const inline = await capture.finish();
	const text = 'PRIVATE_QUESTION';
	const instruction = text + attachments.text;
	recorder.expectGitInputs(instruction, [], undefined, { text, version: 'a'.repeat(64) }, inline);
	const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
	const user: AIMessage = { role: 'user', content: [{ type: 'text', text: instruction }, ...attachments.images] };
	recorder.bindInstruction(user);
	recorder.bindImages(user);
	const trace = new ModelRequestTrace('anthropic', recorder.observe('chat', {
		messages: [system, user], tools: [], options: { maxContextTokens: 128000, maxTokens: 128 },
	}));
	trace.submitted(JSON.stringify({ system: SYSTEM_PROMPT, messages: [user] }));
	trace.response(200);
	const serialized = JSON.stringify(recorder.data);
	assert.doesNotMatch(serialized, /PRIVATE|iVBOR|image\/png|base64/);
	const record = readInputRecord(JSON.parse(serialized), session, model.id);
	assert.ok(record);
	return { record, model, inline, attachments };
}

suite('Review of native paste and image attachments', () => {
	test('checks the selected code and resized image after native export and revival', async () => {
		const entries = [paste(), image()];
		const { record, inline, attachments } = await submitted(entries);
		assert.deepEqual(inline?.images, [{ media_type: 'image/png', data: 'iVBORw0KGgo=' }]);
		assert.doesNotMatch(attachments.text, /PRIVATE_WRAPPER/);
		assert.ok(attachments.text.includes(paste().code));
		assert.deepEqual(record.inlineInputs?.versions.map(item => item.kind), ['paste', 'image']);
		const revived = entries.map(entry => IChatRequestVariableEntry.fromExport(JSON.parse(JSON.stringify(IChatRequestVariableEntry.toExport(entry)))));
		assert.ok(revived[1].value instanceof Uint8Array);
		const review = await checkInlineInputs(request(revived), record);
		assert.deepEqual([...review!.matches], [[0, 'same'], [1, 'same']]);
		assert.ok(review?.current());
	});

	test('the first recognized ID owns its ordinal even when omitted; a duplicate cannot stand in for it', async () => {
		const entries: IChatRequestVariableEntry[] = [
			{ ...image('ignored'), omittedState: OmittedState.ImageLimitExceeded }, paste('ignored', 'ignored'),
			paste(), paste('shadow'), image(),
		];
		const { model, record } = await submitted(entries);
		assert.deepEqual(record.inlineInputs?.versions.map(item => item.variable), [2, 4]);
		const review = await checkInlineInputs(model, record);
		assert.deepEqual([...review!.matches], [[2, 'same'], [4, 'same']]);
		entries[0] = { ...paste(), omittedState: OmittedState.Full };
		assert.equal(review?.current(), false);
		assert.equal((await checkInlineInputs(model, record))?.matches.get(2), 'unavailable');
	});

	test('same-size replacements during the digest invalidate a pending result and change only that attachment', async () => {
		for (const variable of [0, 1]) {
			const picture = image();
			const entries = [paste(), picture];
			const { model, record } = await submitted(entries);
			const pending = checkInlineInputs(model, record);
			if (variable === 0) { entries[0] = paste(paste().code.replace('甲', '乙')); }
			else { picture.value[7] ^= 1; }
			const result = await pending;
			assert.equal(result?.current(), false);
			const updated = await checkInlineInputs(model, record);
			assert.equal(updated?.matches.get(variable), 'different');
			assert.equal(updated?.matches.get(1 - variable), 'same');
		}
	});

	test('truncation excludes the unsent tail and preserves the CRLF and UTF-8 boundaries', async () => {
		const head = 'x'.repeat(24 * 1024 - 1);
		const entries = [paste(head + '\r\nPRIVATE_AFTER'), paste(head + '📎PRIVATE_AFTER', 'other')];
		const { model, record, attachments } = await submitted(entries);
		assert.doesNotMatch(attachments.text, /PRIVATE_AFTER|📎|\r/);
		assert.deepEqual(record.inlineInputs?.versions.map(item => [item.bytes, item.partial]), [[head.length, true], [head.length, true]]);
		const review = await checkInlineInputs(model, record);
		assert.deepEqual([...review!.matches], [[0, 'same'], [1, 'same']]);
		entries[0] = paste(head + 'edited tail');
		entries[1] = paste(head + 'more', 'other');
		assert.equal(review?.current(), true);
		assert.deepEqual([...(await checkInlineInputs(model, record))!.matches], [[0, 'same'], [1, 'same']]);
		entries[0] = paste('y' + head.slice(1) + 'edited tail');
		assert.equal(review?.current(), false);
		assert.equal((await checkInlineInputs(model, record))?.matches.get(0), 'different');
	});

	test('a missing native value never consults references, a URL, the clipboard or the paste wrapper', async () => {
		const { record } = await submitted([paste(), image()]);
		let reads = 0;
		const variables: IChatRequestVariableEntry[] = [paste(), { ...image(), value: undefined }];
		Reflect.deleteProperty(variables[0], 'code');
		for (const entry of variables) {
			Object.defineProperty(entry, 'references', { get() { reads++; throw new Error('Unexpected reference lookup'); } });
		}
		const review = await checkInlineInputs(request(variables), record);
		assert.deepEqual([...review!.matches], [[0, 'unavailable'], [1, 'unavailable']]);
		assert.equal(reads, 0);
		variables[1] = { ...image(), value: 'https://fixture.invalid/photo.png' };
		assert.equal((await checkInlineInputs(request(variables), record))?.matches.get(1), 'unavailable');
	});

	test('the receipt belongs to one session, request and native attachment label', async () => {
		const entries = [paste(), image()];
		const { model, record } = await submitted(entries);
		for (const other of [request(entries, 'other'), request(entries, 'local', 'later')]) {
			assert.deepEqual([...(await checkInlineInputs(other, record))!.matches], [[0, 'different'], [1, 'different']]);
		}
		const review = await checkInlineInputs(model, record);
		entries[0] = { ...paste(), name: 'another title' };
		assert.equal(review?.current(), false);
		assert.equal((await checkInlineInputs(model, record))?.matches.get(0), 'different');
		delete record.inlineInputs;
		assert.equal(await checkInlineInputs(model, record), undefined);
	});

	test('fully omitted inputs produce no inline proof', async () => {
		const { model, record, inline } = await submitted([
			{ ...paste(), omittedState: OmittedState.Full }, { ...image(), omittedState: OmittedState.ImageLimitExceeded },
		]);
		assert.equal(inline, undefined);
		assert.equal(await checkInlineInputs(model, record), undefined);
	});
});
