/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { loadAgentInstructions } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { loadProjectConfiguration } from '../../../src/vs/platform/ai/browser/projectConfiguration.js';
import { reviewProjectTemplate, templateDocumentMatches } from '../../../src/vs/platform/ai/browser/projectTemplateReview.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord, type InputDocument, type InputSource } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { appendProjectMemory } from '../../../src/vs/platform/ai/common/projectMemoryContext.js';
import { projectTemplateBinding, reviewInputCoverage } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService, MockWorkspaceContextService } from './helpers/testMocks.js';

const folder = new MockWorkspaceContextService().getWorkspace().folders[0];
const root = folder.uri;
const uri = URI.joinPath(root, projectConfigPath);
const text = 'PRIVATE_QUESTION_甲';
const prompt = 'PRIVATE_TEMPLATE_甲\r\n“摘要” 📎';
const block = '\n\n## Project Template\n' + prompt + '\n';
const config = '\uFEFF' + JSON.stringify({ version: 1, promptTemplate: prompt, preferredModelId: 'PRIVATE_MODEL' });
const digest = createHash('sha256').update(config).digest('hex');
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
	fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };

suite('Project template in the submitted system message', () => {
	let files: MockFileService;
	const write = (value: string) => files.writeFile(uri, VSBuffer.fromString(value));
	setup(async () => {
		files = new MockFileService();
		await write(config);
	});
	teardown(() => files.dispose());

	async function prepare(change?: 'memory' | 'missing' | 'offset' | 'untrusted' | 'digest') {
		const loaded = await loadProjectConfiguration(files, folder, CancellationToken.None);
		assert.ok(loaded);
		assert.equal(loaded.configDigest, digest);
		const native: InputDocument[] = [];
		const recorder = new InputRecorder('session', 'turn', docs => native.push(...docs));
		recorder.data.baseline = baseline;
		recorder.data.project = { root: hash(root.toString()), version: 1, model: 0, source: 'user', disabled: 0 };
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.expectGitInputs(text, [], undefined, change === 'missing' ? undefined : { text, version: 'a'.repeat(64) });
		const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
		const user: AIMessage = { role: 'user', content: text };
		const { instructions } = await loadAgentInstructions(files, new NullLogService(), [root], {
			...loaded, root, trusted: change !== 'untrusted', promptTemplate: loaded.config.promptTemplate,
			configDigest: change === 'digest' ? undefined : loaded.configDigest,
		}, recorder, system);
		assert.equal(instructions, change === 'untrusted' ? '' : block);
		system.content = SYSTEM_PROMPT + (change === 'offset' ? ' ' : '') + instructions;
		const messages = [system, user];
		recorder.bindInstruction(user);
		if (change === 'memory') {
			assert.ok(appendProjectMemory({
				projectId: '1'.repeat(64), storeId: '2'.repeat(64), revision: '3'.repeat(64),
				entries: [{ id: 'entry', updatedAt: 1, text: 'PRIVATE_MEMORY' }],
			}, root, messages, [], options, recorder));
		}
		await recorder.prepareGitContext(system);
		const observe = (provider: 'openai' | 'anthropic' = 'openai') =>
			new ModelRequestTrace(provider, recorder.observe('chat', { messages, tools: [], options }));
		const wire = JSON.stringify({ messages });
		const read = () => {
			const raw = JSON.stringify(recorder.data);
			assert.doesNotMatch(raw, /PRIVATE|test-workspace|config\.json|promptTemplate|Project Template|file:\/\//);
			assert.ok(!raw.includes(digest));
			const record = readInputRecord(JSON.parse(raw), 'session', 'turn');
			assert.ok(record);
			return record;
		};
		const send = (data = wire) => {
			const trace = observe();
			trace.submitted(data);
			trace.response(200);
			return read();
		};
		return { messages, recorder, native, observe, wire, read, send };
	}

	test('both transports require a successful submission and count the exact UTF-8 block independently from memory', async () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			const { messages, observe, wire, read, native } = await prepare(provider === 'openai' ? undefined : 'memory');
			const trace = observe(provider);
			trace.submitted(provider === 'openai' ? wire : JSON.stringify({
				system: [{ type: 'text', text: messages[0].content }], messages: messages.slice(1),
			}));
			assert.equal(projectTemplateBinding(read()), undefined);
			trace.response(200);
			const record = read();
			const binding = projectTemplateBinding(record);
			assert.ok(binding);
			assert.equal(binding.bytes, Buffer.byteLength(block));
			assert.equal(binding.attempt, record.question?.attempt);
			assert.equal(binding.source, 1);
			assert.equal(record.gitContext, undefined);
			assert.equal(!!record.projectMemory, provider === 'anthropic');
			assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 0);
			assert.ok(templateDocumentMatches(binding, root, native));
			assert.ok(!templateDocumentMatches(binding, root, [{ ...native[0], uri: URI.joinPath(root, 'OTHER') }]));
			assert.ok(!templateDocumentMatches(binding, root, [{ ...native[0], ranges: [{ ...native[0].ranges[0], endColumn: 2 }] }]));
			assert.ok(!templateDocumentMatches(binding, root, undefined));
		}
	});

	test('missing proof, untrusted scope, displaced block, detached message and equal-size substitutions remain unverified', async () => {
		for (const change of ['missing', 'offset', 'untrusted', 'digest'] as const) {
			assert.equal((await prepare(change)).send().projectTemplate, undefined, change);
		}
		const detached = await prepare();
		detached.messages[0] = { ...detached.messages[0] };
		assert.equal(detached.send().projectTemplate, undefined);
		const { wire, send } = await prepare();
		assert.equal(send(wire.replace('TEMPLATE_甲', 'TEMPLATE_乙')).projectTemplate, undefined);
		assert.equal(send().projectTemplate, undefined);
	});

	test('a retry, cancellation or eviction cannot reuse a previous match', async () => {
		const { observe, wire, read } = await prepare();
		const trace = observe();
		trace.submitted(wire);
		trace.response(400);
		assert.equal(projectTemplateBinding(read()), undefined);
		trace.retry();
		trace.submitted(wire.replace('TEMPLATE_甲', 'TEMPLATE_乙'));
		trace.response(200);
		assert.equal(read().question?.attempt, 2);
		assert.equal(read().projectTemplate, undefined);
		const cancelled = await prepare();
		cancelled.send();
		cancelled.recorder.cancel();
		assert.equal(projectTemplateBinding(cancelled.read()), undefined);
		const evicted = await prepare();
		assert.ok(evicted.send().projectTemplate);
		for (let i = 0; i < 128; i++) { new ModelRequestTrace('openai', evicted.recorder.observe('chat')).failed(false); }
		assert.equal(evicted.read().projectTemplate, undefined);
	});

	test('matches exact configuration bytes, including non-template edits, and never reads when cancelled or no longer authorized', async () => {
		const binding = projectTemplateBinding((await prepare()).send());
		assert.ok(binding);
		const compare = () => reviewProjectTemplate(binding, files, folder, CancellationToken.None, () => true);
		assert.equal(await compare(), 'same');
		for (const value of [config.slice(1), config.replace('MODEL', 'OTHER'), config.replace('摘要', '要点')]) {
			await write(value);
			assert.equal(await compare(), 'different');
		}
		for (const value of ['{', '{"version":1}']) {
			await write(value);
			assert.equal(await compare(), 'unavailable');
		}
		await write(config);
		assert.equal(await compare(), 'same');
		const read = files.readFile.bind(files);
		let count = 0;
		files.readFile = (...args) => { count++; return read(...args); };
		assert.equal(await reviewProjectTemplate(binding, files, folder, CancellationToken.Cancelled, () => true), 'unavailable');
		assert.equal(await reviewProjectTemplate(binding, files, folder, CancellationToken.None, () => false), 'unavailable');
		assert.equal(await reviewProjectTemplate({ ...binding, root: binding.root + 1 }, files, folder, CancellationToken.None, () => true), 'unavailable');
		assert.equal(count, 0);
		assert.equal(await reviewProjectTemplate(binding, files, folder, CancellationToken.None, () => !count), 'unavailable');
		assert.equal(count, 1);
	});

	test('old rows remain unverified and malformed, detached or over-budget evidence is rejected', async () => {
		const saved = (await prepare('memory')).send();
		const proof = saved.projectTemplate;
		assert.ok(proof);
		const read = (record: unknown) => readInputRecord(record, 'session', 'turn');
		const legacy = structuredClone(saved);
		delete legacy.projectTemplate;
		delete legacy.sources[proof.source].bytes;
		assert.ok(read(legacy));
		assert.equal(reviewInputCoverage(legacy, baseline, []).automatic.included, 1);
		for (const projectTemplate of [null, { ...proof, text }, { ...proof, v: 2 }, { ...proof, source: 0 },
			{ ...proof, attempt: 2 }, { ...proof, version: 'PRIVATE' }, Object.create(proof)]) {
			assert.equal(read({ ...saved, projectTemplate }), undefined);
		}
		assert.equal(read({ ...saved, project: undefined }), undefined);
		for (const change of [{ document: undefined }, { root: undefined }, { disk: undefined }, { text }, { snippet: 1 },
			{ bytes: 0 }, { bytes: saved.attempts[0].textBytes - 1 }]) {
			const sources: InputSource[] = saved.sources.map((item, i) => i === proof.source ? { ...item, ...change } : item);
			assert.equal(read({ ...saved, sources }), undefined);
		}
		saved.attempts[0].scope!.sources[proof.source] = 'summary';
		assert.equal(read(saved), undefined);
	});
});
