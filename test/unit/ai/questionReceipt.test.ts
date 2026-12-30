/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { readSlashCommands } from '../../../src/vs/platform/ai/common/slashCommands.js';
import { reviewSlashInput, slashInput } from '../../../src/vs/platform/ai/common/slashInput.js';
import { slashSelectionForGroup } from '../../../src/vs/platform/ai/common/slashSelection.js';
import { reviewInputCoverage, slashInputBinding } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

const text = 'PRIVATE_甲\r\n📎\n\n第二段  ';
const version = 'a'.repeat(64);
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
	fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 100, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 64000 };

function setup(content = text) {
	const recorder = new InputRecorder('session', 'turn');
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	const user: AIMessage = { role: 'user', content };
	const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
	const messages = [system, user];
	const request = { messages, tools: [], options };
	const observe = () => new ModelRequestTrace('openai', recorder.observe('chat', request));
	const reload = () => {
		const persisted = JSON.stringify(recorder.data);
		assert.doesNotMatch(persisted, /PRIVATE|第二段|AGENTS\.md/);
		const value = readInputRecord(JSON.parse(persisted), 'session', 'turn');
		assert.ok(value);
		return value;
	};
	return { recorder, user, system, messages, request, observe, reload };
}

suite('Question versions in submitted user messages', () => {
	const root = 'file:///private-project';
	const profile = 'profile-one';
	const commands = readSlashCommands({ report: { prompt: 'PRIVATE_甲$ARGUMENTS', description: 'selected' } });
	const raw = '/report 📎';
	const expanded = 'PRIVATE_甲📎';
	async function slash(origin: 'user' | 'project', change?: 'detached' | 'replaced' | 'cancelled' | 'retry' | 'omitted') {
		const { recorder, messages, user, observe, reload } = setup(expanded);
		if (origin === 'project') { recorder.data.project = { root: 7, version: 1, model: 1, source: 'user', disabled: 0 }; }
		const receipt = await slashInput(baseline.repository, version, root, profile, origin, expanded);
		recorder.source({ kind: 'commands', treatment: change === 'omitted' ? 'omitted' : 'included', count: 1 },
			change === 'detached' ? { ...user } : undefined);
		recorder.bindInstruction(user);
		recorder.expectGitInputs(expanded, [], undefined, { text: expanded, version, slash: receipt });
		const trace = observe();
		const body = JSON.stringify({ messages });
		if (change === 'retry') {
			trace.submitted(body);
			trace.response(422);
			trace.retry();
		}
		trace.submitted(change === 'replaced' ? body.replace('甲', '乙') : body);
		if (change === 'cancelled') { recorder.cancel(); }
		trace.response(200);
		return reload();
	}

	test('the resolved invocation and its exact submitted expansion require the same successful user message', async () => {
		for (const change of ['detached', 'replaced', 'omitted', 'cancelled'] as const) {
			assert.equal(slashInputBinding(await slash('user', change)), undefined, change);
		}
		const saved = await slash('project', 'retry');
		assert.equal(saved.question?.attempt, 2);
		const binding = slashInputBinding(saved);
		assert.ok(binding);
		assert.equal(binding.bytes, Buffer.byteLength(expanded));
		assert.equal(binding.origin, 'project');
		assert.doesNotMatch(JSON.stringify(saved), /private-project|profile-one|report|selected|📎/);
		assert.equal(reviewInputCoverage(saved, baseline, []).automatic.included, 0);
		const legacy = readInputRecord({ ...saved, question: undefined }, 'session', 'turn');
		assert.ok(legacy);
		assert.equal(slashInputBinding(legacy), undefined);
		assert.equal(reviewInputCoverage(legacy, baseline, []).automatic.included, 1);
	});

	test('declines damaged, ambiguous, unsupported and oversized slash receipts on reload', async () => {
		const saved = await slash('project');
		const q = saved.question;
		assert.ok(q?.v === 2);
		for (const patch of [{ bytes: 0 }, { bytes: saved.attempts[0].textBytes + 1 }, { version: 'x' }, { origin: 'other' }, { prompt: 'leak' }]) {
			assert.equal(readInputRecord({ ...saved, question: { ...q, slash: { ...q.slash, ...patch } } }, 'session', 'turn'), undefined);
		}
		for (const patch of [{ project: undefined }, { question: { v: 1, version, attempt: 1 } }, { question: { ...q, attempt: 2 } },
			{ sources: [saved.sources[0], { ...saved.sources[1], count: 2 }] }]) {
			assert.equal(readInputRecord({ ...saved, ...patch }, 'session', 'turn'), undefined);
		}
	});

	test('compares the selected command, its owner, repository and expansion only while the reference remains valid', async () => {
		for (const origin of ['user', 'project'] as const) {
			const binding = slashInputBinding(await slash(origin));
			assert.ok(binding);
			const marker = slashSelectionForGroup([{ source: origin, name: 'report', command: commands.report, root: origin === 'project' ? root : undefined }]);
			const valid = () => true;
			const read = async () => commands;
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile, read, valid), 'same');
			assert.equal(await reviewSlashInput(binding, raw + 'x', marker, root, profile, read, valid), 'different');
			assert.equal(await reviewSlashInput(binding, raw, marker, root + '2', profile, read, valid), 'different');
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile + '2', read, valid), origin === 'user' ? 'different' : 'same');
			assert.equal(await reviewSlashInput({ ...binding, repository: 'b'.repeat(63) + '9' }, raw, marker, root, profile, read, valid), 'different');
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile, async () => ({}), valid), 'unavailable');
			const renamed = async () => ({ report: { ...commands.report, description: 'changed' } });
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile, renamed, valid), 'definitionChanged');
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile, async () =>
				({ report: { ...commands.report, prompt: 'PRIVATE_乙$ARGUMENTS' } }), valid), 'different');
			assert.equal(await reviewSlashInput(binding, raw + '"', marker, root, profile, async () =>
				({ report: { ...commands.report, arguments: 'split' } }), valid), 'unavailable');
			let checks = 0;
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile, renamed, () => ++checks < 3), 'unavailable');
			let reads = 0;
			const count = async () => { reads++; return commands; };
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile, count, () => false), 'unavailable');
			assert.equal(await reviewSlashInput(binding, raw, undefined, root, profile, count, valid), 'unavailable');
			assert.equal(await reviewSlashInput(binding, raw, { ...marker, versions: Array(1) }, root, profile, count, valid), 'unavailable');
			const other = origin === 'user' ? 'project' : 'user';
			assert.equal(await reviewSlashInput(binding, raw, { ...marker, source: other }, root, profile, count, valid), 'unavailable');
			assert.equal(await reviewSlashInput(binding, '/' + other + ':report', marker, root, profile, count, valid), 'unavailable');
			assert.equal(await reviewSlashInput(binding, '/other', marker, root, profile, count, valid), 'unavailable');
			assert.equal(reads, 0);
			assert.equal(await reviewSlashInput(binding, raw, marker, root, profile, count, () => reads === 0), 'unavailable');
			assert.equal(reads, 1);
		}
	});

	test('the built-in serializers bind a standalone question, including the OpenAI compatibility retry', async () => {
		const previous = globalThis.fetch;
		const log = new NullLogService();
		const endpoint = 'https://fixture.invalid/v1';
		const providers = [new CustomProvider(endpoint, 'fixture', 'fixture', log), new AnthropicProvider('fixture', 'fixture', endpoint, log)];
		try {
			for (const provider of providers) {
				const { recorder, user, messages, request, reload } = setup();
				recorder.expectGitInputs(text, [], undefined, { text, version });
				recorder.bindInstruction(user);
				const openAI = provider.id === 'openai';
				const bodies: string[] = [];
				globalThis.fetch = async (_, init) => {
					bodies.push(String(init?.body));
					if (openAI && bodies.length === 1) { return new Response('unknown stream_options', { status: 422 }); }
					return new Response(openAI
						? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
						: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
				};
				const onRequestTrace = recorder.observe('chat', request);
				const answer = await collectAgentTurn(provider, messages, [], { ...options, onRequestTrace }, new AbortController().signal);
				assert.equal(answer.text, 'OK');
				assert.equal(bodies.length, openAI ? 2 : 1);
				for (const body of bodies) {
					assert.ok(body.includes(JSON.stringify(text)) && !body.includes(version));
				}
				const saved = reload();
				assert.deepEqual(saved.question, { v: 1, attempt: bodies.length, version });
				assert.equal(saved.attempts.at(-1)?.status, 200);
				assert.equal(saved.gitInputs, undefined);
				assert.equal(saved.gitContext, undefined);
			}
		} finally {
			globalThis.fetch = previous;
			providers.forEach(provider => provider.dispose());
			log.dispose();
		}
	});

	test('the question, explicit file and automatic rule use the same main submission, separate from a delegate', async () => {
		const instruction = text + '\n\nPRIVATE_FILE';
		const { recorder, system, user, request, messages, observe, reload } = setup(instruction);
		const file = '1'.repeat(64);
		const rule = 'PRIVATE_RULE';
		const root = URI.file('/fixture');
		recorder.source({ kind: 'file', variable: 0, root: 1, resource: 2, bytes: 12, treatment: 'included' });
		recorder.expectGitInputs(instruction, [{ variable: 0, version: '2'.repeat(64), query: { file } }], async () => [
			{ source: 2, version: '3'.repeat(64), query: { file: '4'.repeat(64), range: [1, 1, 1, rule.length + 1] } },
		], { text, version });
		system.content = SYSTEM_PROMPT + '\n' + rule;
		recorder.document({ kind: 'rules', treatment: 'included', disk: 1 }, URI.joinPath(root, 'AGENTS.md'), root,
			{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: rule.length + 1 }, system,
			{ offset: SYSTEM_PROMPT.length + 1, length: rule.length });
		recorder.bindInstruction(user);
		await recorder.prepareGitContext(system);
		const material = '\n\nPRIVATE_SESSION';
		recorder.appendSessionMaterial(material);
		user.content = instruction + material;
		const body = JSON.stringify({ messages });
		const delegate = new ModelRequestTrace('openai', recorder.createDelegate().observe('chat', request));
		delegate.submitted(body);
		delegate.response(200);
		assert.equal(reload().question, undefined);
		const trace = observe();
		trace.submitted(body);
		trace.response(400);
		trace.retry();
		trace.submitted(body);
		trace.response(200);
		const saved = reload();
		assert.deepEqual(saved.question, { v: 1, attempt: 3, version });
		assert.equal(saved.gitInputs?.attempt, 3);
		assert.equal(saved.gitContext?.attempt, 3);
		assert.equal(readInputRecord({ ...saved, question: { ...saved.question, attempt: 2 } }, 'session', 'turn'), undefined);
	});

	test('rejects rewritten commands, missing boundaries, invalid text and an unavailable original checkout', () => {
		for (const [question, content] of [['', ''], ['  ', '  '], ['\uD800', '\uD800'], [text, 'prefix' + text], [text, text + '\nextra'], [text, text + '!']]) {
			const { recorder, user, messages, observe, reload } = setup(content);
			recorder.expectGitInputs(content, [], undefined, { text: question, version });
			recorder.bindInstruction(user);
			observe().submitted(JSON.stringify({ messages }));
			assert.equal(reload().question, undefined);
		}
		for (const change of ['commands', 'dirty', 'duplicate', 'invalidVersion', 'late', 'cancel']) {
			const { recorder, user, messages, observe, reload } = setup();
			if (change === 'commands') { recorder.source({ kind: 'commands', treatment: 'included' }); }
			if (change === 'duplicate') { recorder.source({ kind: 'instruction', treatment: 'included' }); }
			if (change === 'dirty') { recorder.data.baseline = { ok: false, reason: 'dirty' }; }
			recorder.expectGitInputs(text, [], undefined, { text, version: change === 'invalidVersion' ? 'PRIVATE_INVALID' : version });
			recorder.bindInstruction(user);
			if (change === 'late') {
				recorder.appendSessionMaterial('suffix');
				user.content = text + 'suffix';
			}
			const trace = observe();
			if (change === 'cancel') { recorder.cancel(); }
			trace.submitted(JSON.stringify({ messages }));
			trace.response(200);
			assert.equal(reload().question, undefined, change);
		}
	});

	test('a matching history item, equal byte totals or a later call cannot stand in for the original user message', () => {
		const changed = text.replace('甲', '乙');
		for (const stage of ['wire', 'assembly', 'identity', 'extension']) {
			const { recorder, user, messages, request, observe, reload } = setup();
			recorder.expectGitInputs(text, [], undefined, { text, version });
			recorder.bindInstruction(user);
			messages.splice(1, 0, { role: 'user', content: text }, { role: 'assistant', content: 'OK' });
			const wire = structuredClone(messages);
			if (stage === 'assembly') { user.content = changed; }
			if (stage === 'wire') { wire.at(-1)!.content = changed; }
			if (stage === 'identity') { messages[messages.length - 1] = { ...user }; }
			const trace = stage === 'extension' ? new ModelRequestTrace('extension', recorder.observe('chat', request), 'ai.fixture.extension.provider/model') : observe();
			trace.submitted(JSON.stringify({ messages: wire }));
			trace.response(stage === 'extension' ? undefined : 200);
			assert.equal(reload().question, undefined, stage);
			if (stage === 'extension') { continue; }
			user.content = text;
			const later = observe();
			later.submitted(JSON.stringify({ messages }));
			later.response(200);
			assert.equal(reload().question, undefined);
		}
	});

	test('history accepts legacy records and rejects polluted, detached or ambiguous receipts', () => {
		const { recorder, user, messages, observe, reload } = setup();
		recorder.expectGitInputs(text, [], undefined, { text, version });
		recorder.bindInstruction(user);
		const trace = observe();
		trace.submitted(JSON.stringify({ messages }));
		trace.response(200);
		const saved = reload();
		const receipt = saved.question;
		assert.ok(receipt);
		assert.ok(readInputRecord({ ...saved, question: undefined }, 'session', 'turn'));
		for (const question of [null, [], { ...receipt, v: 2 }, { ...receipt, text }, { ...receipt, attempt: 2 },
			{ ...receipt, version: version.toUpperCase() }, { ...receipt, version: version.slice(1) }, Object.create(receipt)]) {
			assert.equal(readInputRecord({ ...saved, question }, 'session', 'turn'), undefined);
		}
		assert.equal(readInputRecord({ ...saved, baseline: undefined }, 'session', 'turn'), undefined);
		assert.equal(readInputRecord(saved, 'session', 'other'), undefined);
		saved.attempts[0].scope!.sources[0] = 'omitted';
		assert.equal(readInputRecord(saved, 'session', 'turn'), undefined);
	});
});
