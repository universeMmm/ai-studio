/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { OffsetRange } from '../../../src/vs/editor/common/core/ranges/offsetRange.js';
import { type InputRecord, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { submittedQuestion } from '../../../src/vs/platform/ai/common/startReview.js';
import { captureQuestion, checkQuestion } from '../../../src/vs/workbench/contrib/aiChat/browser/studioQuestion.js';
import type { IChatRequestModel } from '../../../src/vs/workbench/contrib/chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../../src/vs/workbench/contrib/chat/common/model/chatUri.js';
import type { IChatAgentData } from '../../../src/vs/workbench/contrib/chat/common/participants/chatAgents.js';
import { ChatRequestAgentPart, ChatRequestTextPart, reviveParsedChatRequest } from '../../../src/vs/workbench/contrib/chat/common/requestParser/chatParserTypes.js';

const prompt = '只看这一行 🦋  ';
const route = '@AIStudio';
function native(text = prompt, agent = 'ai-studio.chat') {
	const message = '  ' + text;
	return {
		text: route + message,
		parts: [
			new ChatRequestAgentPart(new OffsetRange(0, route.length), new Range(1, 1, 1, route.length + 1), upcastPartial<IChatAgentData>({ id: agent, name: 'AIStudio' })),
			new ChatRequestTextPart(new OffsetRange(route.length, route.length + message.length), new Range(1, route.length + 1, 1, route.length + message.length + 1), message),
		],
	};
}

function question(overrides: Partial<IChatRequestModel> = {}) {
	return upcastPartial<IChatRequestModel>({
		id: 'request', session: upcastPartial<IChatRequestModel['session']>({ sessionResource: LocalChatSessionUri.forSession('first') }),
		shouldBeBlocked: upcastPartial<IChatRequestModel['shouldBeBlocked']>({ get: () => false }), attempt: 0, message: native(), ...overrides,
	});
}

async function sample() {
	const request = question();
	const session = request.session.sessionResource.toString();
	const captured = await captureQuestion(request, prompt);
	assert.ok(captured);
	const coverage = { original: 0, summary: 0, omitted: 0 };
	const data: InputRecord = {
		v: 1, session: hash(session), request: hash(request.id), limited: false,
		baseline: { ok: true, kind: 'fingerprint', repository: '1'.repeat(64), commit: '2'.repeat(40), index: '3'.repeat(64),
			fingerprint: '4'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0 },
		sources: [{ kind: 'instruction', treatment: 'included' }],
		attempts: [{
			sequence: 1, purpose: 'chat', provider: 'openai', stage: 'response', status: 200, messages: 2,
			textBytes: 135, images: 0, toolResults: 0, tools: 0, scope: { sources: ['included'], history: coverage, toolResults: coverage },
		}],
		question: { v: 1, attempt: 1, version: captured.version },
	};
	const serialized = JSON.stringify(data);
	assert.ok(!serialized.includes(prompt) && !serialized.includes(route) && !serialized.includes(session));
	const record = readInputRecord(JSON.parse(serialized), session, request.id);
	assert.ok(record);
	Object.assign(request, { response: { isComplete: true, isCanceled: false, requestId: request.id, result: { metadata: { studioInput: record } } } });
	return { record, request };
}

suite('Local question versions at the beginning of a turn', () => {
	test('binds the raw native invocation and exact resolved selection separately from submitted expansion', async () => {
		const raw = '/user:summary "私有参数" ';
		const selection = { source: 'user', name: 'summary', versions: ['a'.repeat(40)] } as const;
		const expansion = { selection, instruction: 'PRIVATE_COMMAND[私有参数]', repository: '1'.repeat(64), root: 'file:///root', profile: 'private-id' };
		const original = question({ message: native(raw) });
		const captured = await captureQuestion(original, raw, expansion);
		assert.ok(captured?.slash);
		assert.equal(captured.text, expansion.instruction);
		assert.notEqual(captured.version, (await captureQuestion(original, raw))?.version);
		assert.equal(await captureQuestion(original, raw, { ...expansion, selection: { ...selection, versions: ['a'.repeat(40), 'b'.repeat(40)] } }), undefined);
		assert.equal(await captureQuestion(original, raw, { ...expansion, selection: { ...selection, source: 'project' } }), undefined);
		const { record } = await sample();
		record.sources.push({ kind: 'commands', count: 1, treatment: 'included' });
		record.attempts[0].scope!.sources.push('included');
		record.question = { v: 2, attempt: 1, slash: captured.slash, version: captured.version };
		const serialized = JSON.stringify(record);
		assert.doesNotMatch(serialized, /PRIVATE_COMMAND|private-id|私有参数|summary\"\s*:\s*\"|file:\/\//);
		const loaded = readInputRecord(JSON.parse(serialized), original.session.sessionResource.toString(), original.id);
		assert.ok(loaded);
		const metadata = { studioSlash: selection, studioInput: loaded };
		Object.assign(original, { response: { isComplete: true, requestId: original.id, result: { metadata } } });
		const check = await checkQuestion(original, loaded);
		assert.equal(check?.(), 'same');
		Object.assign(metadata, { studioSlash: { ...selection, versions: ['b'.repeat(40)] } });
		assert.equal(check?.(), 'unknown');
		assert.equal((await checkQuestion(original, loaded))?.(), 'different');
		Object.assign(metadata, { studioSlash: undefined });
		assert.equal((await checkQuestion(original, loaded))?.(), 'unknown');
		Object.assign(metadata, { studioSlash: selection });
		Object.assign(original, { message: native(raw.trimEnd()) });
		assert.equal(check?.(), 'different');
	});

	test('missing command metadata on an ordinary turn differs from a damaged or unexpected selection', async () => {
		const { record, request } = await sample();
		const metadata = request.response!.result!.metadata!;
		const check = await checkQuestion(request, record);
		assert.equal(check?.(), 'same');
		for (const studioSlash of [null, {}, { source: 'user', name: 'test', versions: ['a'.repeat(40)] }]) {
			Object.assign(metadata, { studioSlash });
			assert.equal(check?.(), 'unknown');
			assert.equal((await checkQuestion(request, record))?.(), 'unknown');
		}
		Object.assign(metadata, { studioSlash: undefined });
		assert.equal(check?.(), 'same');
	});

	test('uses the routed agent text, keeps trailing spaces, and verifies the independently revived display and prompt', async () => {
		const { record, request } = await sample();
		const message = reviveParsedChatRequest(JSON.parse(JSON.stringify(request.message)));
		assert.equal((await checkQuestion(question({ message, response: request.response }), record))?.(), 'same');
		assert.equal(await captureQuestion(request, request.message.text), undefined);
		assert.equal(await captureQuestion(request, prompt.trimEnd()), undefined);
		const other = native(prompt.replace('一', '二'));
		for (const edited of [{ ...message, text: other.text }, { ...message, parts: other.parts }, native(prompt.trimEnd())]) {
			assert.equal((await checkQuestion(question({ message: edited }), record))?.(), 'different');
		}
	});

	test('the same question cannot borrow evidence from a second turn, session or agent', async () => {
		const { record } = await sample();
		const other = upcastPartial<IChatRequestModel['session']>({ sessionResource: LocalChatSessionUri.forSession('second') });
		for (const different of [question({ id: 'next' }), question({ session: other })]) {
			assert.equal((await checkQuestion(different, record))?.(), 'different');
		}
		for (const invalid of [
			question({ isSystemInitiated: true }), question({ attempt: 1 }), question({ confirmation: 'ok' }),
			question({ session: upcastPartial<IChatRequestModel['session']>({ sessionResource: URI.file('/project') }) }), question({ message: native(prompt, 'other') }),
			question({ message: native('\uD83D') }), question({ message: native('   ') }),
		]) {
			assert.equal(await captureQuestion(invalid, prompt), undefined);
			assert.equal((await checkQuestion(invalid, record))?.(), 'unknown');
		}
	});

	test('detects a change during digest or host read, even if only the parsed text changed', async () => {
		const { record, request } = await sample();
		const original = request.message;
		const pending = checkQuestion(request, record);
		Object.assign(request, { message: native('changed') });
		const verify = await pending;
		assert.equal(verify?.(), 'different');
		Object.assign(request, { message: original });
		assert.equal(verify?.(), 'same');
		Object.assign(request, { message: { ...original, parts: native('changed').parts } });
		assert.equal(verify?.(), 'different');
		Object.assign(request, { message: original });
		const metadata = request.response!.result!.metadata!;
		Object.assign(metadata, { studioInput: { ...record, question: undefined } });
		assert.equal(verify?.(), 'unknown');
		Object.assign(metadata, { studioInput: record });
		record.cancelled = true;
		assert.equal(verify?.(), 'unknown');
	});

	test('an interrupted or detached native response supersedes a matching HTTP receipt', async () => {
		for (const patch of [{ isCanceled: true }, { isComplete: false }, { requestId: 'other' }, { agent: { id: 'other' } }, { shouldBeRemovedOnSend: { requestId: 'request' } }]) {
			const { record, request } = await sample();
			const verify = await checkQuestion(request, record);
			assert.equal(verify?.(), 'same');
			Object.assign(request.response!, patch);
			assert.equal(verify?.(), 'unknown');
			assert.equal((await checkQuestion(request, record))?.(), 'unknown');
		}
	});

	test('never labels legacy history, rejected, cancelled or incomplete submissions as a match', async () => {
		const { record, request } = await sample();
		for (const absent of [{ ...record, question: undefined }, { ...record, limited: true }, { ...record, cancelled: true },
			...([{ status: 500 }, { status: undefined }, { stage: 'submitted' }, { cancelled: true }, { delegate: 1 }, { purpose: 'summary' }] as const)
				.map(patch => ({ ...record, attempts: [{ ...record.attempts[0], ...patch }] }))]) {
			assert.equal(submittedQuestion(absent), undefined);
			assert.equal(await checkQuestion(request, absent), undefined);
		}
	});
});
