/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { submittedInlineInputs } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';

const text = 'PRIVATE_QUESTION';
const question = { text, version: 'a'.repeat(64) };
const image = { media_type: 'image/png', data: 'iVBORw0KGgo=' };
const replacement = 'iVBORw0KGgs=';
const bytes = (value: string) => new TextEncoder().encode(value).byteLength;

function prepare({ partial = false, bindImages = true, provider = 'openai' }: {
	partial?: boolean; bindImages?: boolean; provider?: 'openai' | 'anthropic';
} = {}) {
	const recorder = new InputRecorder('session', 'turn');
	recorder.data.baseline = {
		ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
		fingerprint: 'e'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0,
	};
	const code = 'PRIVATE_PASTE_甲\r\n📎';
	const paste = partial ? code.padEnd(24 * 1024 - bytes(code) + code.length, 'x') : code;
	const instruction = text + '\n\nPRIVATE_NAME\n' + paste + '\n\nPRIVATE_IMAGE';
	const versions = [
		{ variable: 1, kind: 'paste', bytes: bytes(paste), version: '1'.repeat(64), ...(partial && { partial: true as const }) },
		{ variable: 3, kind: 'image', bytes: 8, version: '2'.repeat(64) },
	] as const;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.source({ kind: 'paste', variable: 1, identity: 42, bytes: bytes(paste), treatment: partial ? 'truncated' : 'included' });
	recorder.source({ kind: 'image', variable: 2, identity: 43, treatment: 'omitted' });
	recorder.source({ kind: 'image', variable: 3, identity: 44, bytes: 8, treatment: 'included' });
	recorder.expectGitInputs(instruction, [], undefined, question, { versions, images: [image] });
	const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
	const user: AIMessage = { role: 'user', content: instruction };
	recorder.bindInstruction(user);
	user.content = [{ type: 'text', text: instruction }, { type: 'image', source: { type: 'base64', ...image } }];
	if (bindImages) { recorder.bindImages(user); }
	const request = { messages: [system, user], tools: [], options: { maxTokens: 128, maxContextTokens: 64000 } };
	const wire = (data = image.data, prompt = instruction) => {
		const part = provider === 'openai'
			? { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } }
			: { type: 'image', source: { type: 'base64', media_type: image.media_type, data } };
		const message = { role: 'user', content: [{ type: 'text', text: prompt }, part] };
		return JSON.stringify(provider === 'openai' ? { messages: [system, message] } : { system: SYSTEM_PROMPT, messages: [message] });
	};
	const observe = () => new ModelRequestTrace(provider, recorder.observe('chat', request));
	const reload = () => {
		const saved = JSON.stringify(recorder.data);
		assert.doesNotMatch(saved, /PRIVATE|iVBOR|base64|image\/png/);
		const restored = readInputRecord(JSON.parse(saved), 'session', 'turn');
		assert.ok(restored);
		return restored;
	};
	return { recorder, request, user, versions, instruction, wire, observe, reload };
}

suite('Inline attachment versions in the original submitted instruction', () => {
	test('both protocols retain only delivered paste and image versions including an exact UTF-8 prefix', () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			for (const partial of [false, true]) {
				const { versions, wire, observe, reload } = prepare({ provider, partial });
				const trace = observe();
				trace.submitted(wire());
				assert.deepEqual(submittedInlineInputs(reload()), []);
				trace.response(200);
				const restored = reload();
				assert.deepEqual(restored.inlineInputs, { v: 1, attempt: 1, versions });
				assert.equal(restored.question?.attempt, 1);
				assert.deepEqual(submittedInlineInputs(restored), versions);
			}
		}
	});

	test('a compatibility retry cannot carry over image evidence from another submission', () => {
		for (const replaced of [false, true]) {
			const { versions, wire, observe, reload } = prepare();
			const trace = observe();
			trace.submitted(wire(replaced ? image.data : replacement));
			trace.response(422);
			assert.deepEqual(submittedInlineInputs(reload()), []);
			trace.retry();
			trace.submitted(wire(replaced ? replacement : image.data));
			trace.response(200);
			const restored = reload();
			assert.equal(restored.question?.attempt, 2);
			assert.equal(restored.inlineInputs?.attempt, 2);
			assert.deepEqual(submittedInlineInputs(restored), replaced ? [versions[0]] : versions);
			assert.equal(readInputRecord({ ...restored, inlineInputs: { ...restored.inlineInputs, attempt: 1 } }, 'session', 'turn'), undefined);
		}
	});

	test('image counts cannot replace provenance and a different user message cannot prove any attachment', () => {
		for (const stage of ['unbound', 'assembly', 'detached', 'text', 'delegate']) {
			const { recorder, request, user, instruction, versions, wire, observe, reload } = prepare({ bindImages: stage !== 'unbound' });
			if (stage === 'assembly') {
				assert.ok(Array.isArray(user.content) && user.content[1].source);
				user.content[1].source.data = replacement;
			}
			if (stage === 'detached') { request.messages[1] = { ...user }; }
			const trace = stage === 'delegate' ? new ModelRequestTrace('openai', recorder.createDelegate().observe('chat', request)) : observe();
			trace.submitted(wire(image.data, stage === 'text' ? instruction.replace('甲', '乙') : instruction));
			trace.response(200);
			assert.deepEqual(submittedInlineInputs(reload()), stage === 'unbound' || stage === 'assembly' ? [versions[0]] : [], stage);
			if (stage !== 'text') { continue; }
			const followUp = observe();
			followUp.submitted(wire());
			followUp.response(200);
			assert.deepEqual(submittedInlineInputs(reload()), []);
		}
	});

	test('cancelled, failed and evicted attempts never justify a comparison', () => {
		for (const stage of ['cancel', 'failed', 'response', 'evict']) {
			const { recorder, wire, observe, reload } = prepare();
			const trace = observe();
			trace.submitted(wire());
			if (stage === 'cancel') { recorder.cancel(); }
			if (stage === 'failed') { trace.failed(false); }
			if (stage === 'response') { trace.response(503); }
			if (stage === 'evict') {
				trace.response(200);
				for (let i = 0; i < 128; i++) {
					const later = observe();
					later.submitted(wire());
					later.response(200);
				}
				assert.equal(recorder.data.inlineInputs, undefined);
			}
			assert.deepEqual(submittedInlineInputs(reload()), [], stage);
		}
	});

	test('legacy records survive, detached proofs and malformed inline receipts are rejected', () => {
		const { versions: [paste, picture], wire, observe, reload } = prepare();
		const trace = observe();
		trace.submitted(wire());
		trace.response(200);
		const record = reload();
		const receipt = record.inlineInputs;
		assert.ok(receipt);
		const legacy = readInputRecord({ ...record, inlineInputs: undefined }, 'session', 'turn');
		assert.ok(legacy);
		assert.deepEqual(submittedInlineInputs(legacy), []);
		for (const inlineInputs of [null, [], { ...receipt, v: 2 }, { ...receipt, attempt: 0 }, { ...receipt, data: image.data },
			{ ...receipt, versions: [] }, { ...receipt, versions: [paste, paste] }, { ...receipt, versions: [picture, { ...paste, variable: 3 }] }]) {
			assert.equal(readInputRecord({ ...record, inlineInputs }, 'session', 'turn'), undefined);
		}
		for (const version of [{ ...paste, version: 'F'.repeat(64) }, { ...paste, version: '1'.repeat(63) },
			{ ...paste, partial: true }, { ...paste, kind: 'file' }, { ...paste, bytes: paste.bytes + 1 }, { ...paste, text },
			{ ...picture, partial: true }, { ...picture, variable: 2 }, { ...picture, variable: -1 }, { ...picture, bytes: 0 }]) {
			assert.equal(readInputRecord({ ...record, inlineInputs: { ...receipt, versions: [version] } }, 'session', 'turn'), undefined);
		}
		const [instruction, pasted, omitted, attached] = record.sources;
		const [attempt] = record.attempts;
		for (const change of [
			{ question: undefined }, { baseline: undefined }, { attempts: [{ ...attempt, images: 0 }] },
			{ sources: [instruction, { ...pasted, identity: undefined }, omitted, attached] },
			{ sources: [instruction, pasted, omitted, { ...attached, kind: 'paste' }] },
			{ sources: [instruction, pasted, { ...omitted, variable: 1 }, attached] },
			{ attempts: [{ ...attempt, scope: { ...attempt.scope, sources: ['included', 'omitted', 'omitted', 'included'] } }] },
		]) {
			assert.equal(readInputRecord({ ...record, ...change }, 'session', 'turn'), undefined);
		}
	});

	test('imported proofs respect individual, aggregate and actual transport limits even with matching source counts', () => {
		const { wire, observe, reload } = prepare();
		const trace = observe();
		trace.submitted(wire());
		trace.response(200);
		const record = reload();
		const [attempt] = record.attempts;
		const check = (kind: 'image' | 'paste', size: number, count: number, textBytes = 100_000) => {
			const versions = Array.from({ length: count }, (_, variable) => ({
				variable, kind, bytes: size, version: variable.toString(16).padStart(64, '0'),
			}));
			const sources = [record.sources[0], ...versions.map(({ variable, bytes }) => ({ kind, variable, bytes, identity: variable, treatment: 'included' }))];
			const scope = { ...attempt.scope, sources: sources.map(() => 'included') };
			return readInputRecord({
				...record, sources, attempts: [{ ...attempt, scope, textBytes, images: kind === 'image' ? count : 0 }],
				inlineInputs: { v: 1, attempt: 1, versions },
			}, 'session', 'turn');
		};
		const kb = 1024;
		const mb = kb * kb;
		const full = check('paste', 24 * kb, 2);
		assert.ok(full);
		for (const kind of ['file', 'selection', 'paste', 'excerpt']) {
			// A valid paste receipt cannot borrow the allowance of a file with
			// no receipt. Session references have a separate budget.
			const extra = { kind, variable: 2, identity: 3, bytes: 1, treatment: 'included' };
			const prior = full.attempts[0];
			const scope = { ...prior.scope, sources: [...prior.scope!.sources, 'included'] };
			const candidate: unknown = { ...full, sources: [...full.sources, extra], attempts: [{ ...prior, scope }] };
			assert.equal(!!readInputRecord(candidate, 'session', 'turn'), kind === 'excerpt', kind);
		}
		assert.equal(check('paste', 24 * kb + 1, 1), undefined);
		assert.equal(check('paste', 17 * kb, 3), undefined);
		assert.equal(check('paste', 128, 2, 255), undefined);
		assert.ok(check('image', 5 * mb, 4));
		assert.ok(check('image', mb, 10));
		assert.equal(check('image', 5 * mb + 1, 1), undefined);
		assert.equal(check('image', 5 * mb, 5), undefined);
		assert.equal(check('image', mb, 11), undefined);
	});
});
