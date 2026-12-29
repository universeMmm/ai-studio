/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { loadAgentInstructions } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { reviewLocalRules } from '../../../src/vs/platform/ai/browser/localRuleReview.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord, type InputDocument, type InputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { localRuleLimits } from '../../../src/vs/platform/ai/common/localRuleInput.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { localRuleBinding, projectTemplateBinding, reviewInputCoverage } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService } from './helpers/testMocks.js';

const root = URI.file('/work/PRIVATE_项目');
const directory = URI.joinPath(root, '.ai-studio/rules');
const text = 'PRIVATE_QUESTION';
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
	fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };

suite('Local project rules in the submitted system message', () => {
	let files: MockFileService;
	const write = (name: string, body: string) => files.writeFile(URI.joinPath(directory, name), VSBuffer.fromString(body));
	setup(async () => {
		files = new MockFileService();
		await write('z_PRIVATE.md', 'PRIVATE_RULE_乙');
		await write('a_PRIVATE.md', '\uFEFF \r\n\tPRIVATE_RULE_甲\r\n📎  \n');
		await write('notes.txt', 'PRIVATE_NOTE');
	});
	teardown(() => files.dispose());

	async function prepare(change?: 'offset' | 'untrusted' | 'missing' | 'multi' | 'template' | 'legacy' | 'denied') {
		const native: InputDocument[] = [];
		const recorder = new InputRecorder('session', 'turn', docs => native.push(...docs));
		recorder.data.baseline = baseline;
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.expectGitInputs(text, [], undefined, change === 'missing' ? undefined : { text, version: 'a'.repeat(64) });
		const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
		const user: AIMessage = { role: 'user', content: text };
		if (change === 'template') {
			recorder.data.project = { root: hash(root.toString()), version: 1, model: 0, source: 'user', disabled: 0 };
		}
		const folders = change === 'multi' ? [root, URI.file('/work/elsewhere')] : [root];
		const { instructions } = await loadAgentInstructions(files, new NullLogService(), folders, change === 'legacy' ? undefined : {
			root, trusted: change !== 'untrusted', canVerifyLocalRules: () => change !== 'denied', ...(change === 'template' && {
				configUri: URI.joinPath(root, projectConfigPath), configDigest: '4'.repeat(64), configDisk: 42, promptTemplate: 'PRIVATE_RULE_乙',
			}),
		}, recorder, system);
		system.content = SYSTEM_PROMPT + (change === 'offset' ? ' ' : '') + instructions;
		const messages = [system, user];
		recorder.bindInstruction(user);
		await recorder.prepareGitContext(system);
		const observe = (provider: 'openai' | 'anthropic' = 'openai') =>
			new ModelRequestTrace(provider, recorder.observe('chat', { messages, tools: [], options }));
		const wire = JSON.stringify({ messages });
		const read = () => {
			const raw = JSON.stringify(recorder.data);
			assert.doesNotMatch(raw, /PRIVATE|\.ai-studio|## Project Rules|file:\/\//);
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

	test('a confirmed empty directory needs no synthetic source and detects the first rule without opening it', async () => {
		await files.del(URI.joinPath(directory, 'a_PRIVATE.md'));
		await files.del(URI.joinPath(directory, 'z_PRIVATE.md'));
		const { messages, send, native } = await prepare();
		assert.equal(messages[0].content, SYSTEM_PROMPT);
		const record = send();
		assert.equal(record.localRules?.v, 2);
		assert.equal(record.localRules?.attempt, record.question?.attempt);
		assert.deepEqual(record.localRules?.versions, []);
		assert.deepEqual(record.sources, [{ kind: 'instruction', treatment: 'included' }]);
		assert.deepEqual(native, []);
		const binding = localRuleBinding(record);
		assert.ok(binding);
		const compare = () => reviewLocalRules(binding, root, undefined, files, CancellationToken.None, () => true);
		let reads = 0;
		const read = files.readFile.bind(files);
		files.readFile = (...args) => { reads++; return read(...args); };
		assert.equal(await compare(), 'same');
		await write('first.md', 'PRIVATE_NEW');
		assert.equal(await compare(), 'different');
		await files.del(URI.joinPath(directory, 'first.md'));
		assert.equal(await compare(), 'same');
		assert.equal(reads, 0);
	});

	test('absence of the directory survives reload alongside other rules without claiming them', async () => {
		await files.del(URI.joinPath(root, '.ai-studio'), { recursive: true });
		await files.writeFile(URI.joinPath(root, 'AGENTS.md'), VSBuffer.fromString('PRIVATE_OTHER'));
		const { native, send } = await prepare('template');
		const record = send();
		const rules = localRuleBinding(record);
		assert.ok(rules);
		assert.equal(rules.entries.length, 0);
		assert.equal(rules.root, hash(root.toString()));
		assert.equal(projectTemplateBinding(record)?.source, 1);
		assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 1);
		const compare = () => reviewLocalRules(rules, root, native, files, CancellationToken.None, () => true);
		assert.equal(await compare(), 'same');
		assert.equal(await reviewLocalRules(rules, root, undefined, files, CancellationToken.None, () => true), 'unavailable');
		const redirected = native.map(doc => ({ ...doc, uri: URI.joinPath(directory, 'forged.md') }));
		assert.equal(await reviewLocalRules(rules, root, redirected, files, CancellationToken.None, () => true), 'unavailable');
		await files.createFolder(directory);
		assert.equal(await compare(), 'same');
		await write('first.md', 'PRIVATE_OTHER');
		assert.equal(await compare(), 'different');
		delete record.localRules;
		assert.equal(localRuleBinding(readInputRecord(record, 'session', 'turn')), undefined);
	});

	test('a failed listing, skipped candidate or disappearing file cannot become evidence of absence', async () => {
		const provider = files.getProvider('file')!;
		const list = provider.readdir.bind(provider);
		provider.readdir = async () => { throw new Error('denied'); };
		const failed = await prepare();
		assert.equal(failed.messages[0].content, SYSTEM_PROMPT);
		assert.equal(failed.send().localRules, undefined);
		provider.readdir = list;
		await files.del(directory, { recursive: true });
		await write('blank.md', '   ');
		assert.equal((await prepare()).send().localRules, undefined);
		const read = files.readFile.bind(files);
		files.readFile = async (...args) => {
			if (args[0].path.endsWith('/blank.md')) { await files.del(args[0]); }
			return read(...args);
		};
		assert.equal((await prepare()).send().localRules, undefined);
		assert.equal((await prepare()).send().localRules?.v, 2);
	});

	test('absence requires an authorized single project and the same successfully submitted system and question', async () => {
		await files.del(directory, { recursive: true });
		for (const change of ['legacy', 'multi', 'untrusted', 'missing', 'denied'] as const) {
			assert.equal((await prepare(change)).send().localRules, undefined, change);
		}
		const detached = await prepare();
		detached.messages[0] = { ...detached.messages[0] };
		assert.equal(detached.send().localRules, undefined);
		const changed = await prepare();
		assert.equal(changed.send(changed.wire.replace(text, text.toLowerCase())).localRules, undefined);
		const { observe, wire, messages, read } = await prepare();
		const trace = observe();
		trace.submitted(wire);
		trace.response(400);
		assert.equal(localRuleBinding(read()), undefined);
		trace.retry();
		trace.submitted(JSON.stringify({ messages: [{ ...messages[0], content: 'X' + SYSTEM_PROMPT.slice(1) }, messages[1]] }));
		trace.response(200);
		assert.equal(read().question?.attempt, 2);
		assert.equal(read().localRules, undefined);
	});

	test('rejects malformed absence records and checks the full scope before probing any path', async () => {
		await files.del(directory, { recursive: true });
		const saved = (await prepare()).send();
		const proof = saved.localRules!;
		const binding = localRuleBinding(saved)!;
		for (const change of [{ ...proof, root: null }, { ...proof, root: 1.5 }, { ...proof, path: 'added' },
			{ ...proof, v: 1 }, { ...proof, attempt: 2 }, { ...proof, versions: [{ source: 1, version: 'a'.repeat(64) }] }]) {
			assert.equal(readInputRecord({ ...saved, localRules: change }, 'session', 'turn'), undefined);
		}
		let lookups = 0;
		files.realpath = async uri => { lookups++; return uri; };
		for (const change of [{ repository: 'f'.repeat(64) }, { root: 0 }, { question: 'f'.repeat(64) }, { scope: 'f'.repeat(64) }]) {
			assert.equal(await reviewLocalRules({ ...binding, ...change }, root, undefined, files, CancellationToken.None, () => true), 'unavailable');
		}
		assert.equal(lookups, 0);
	});

	test('preserves the exact prompt and accounts for every contributing file without Git queries', async () => {
		const { messages, send, native } = await prepare();
		assert.ok(String(messages[0].content).endsWith('\n## Project Rules\n\n### a_PRIVATE\nPRIVATE_RULE_甲\r\n📎\n\n### z_PRIVATE\nPRIVATE_RULE_乙\n'));
		const record = send();
		assert.equal(record.gitContext, undefined);
		assert.equal(native.length, 2);
		assert.deepEqual(record.localRules?.versions.map(entry => entry.source), [1, 2]);
		assert.deepEqual(native[0].ranges, [{ startLineNumber: 2, startColumn: 2, endLineNumber: 3, endColumn: 3 }]);
		assert.equal(record.sources[1].bytes, Buffer.byteLength('PRIVATE_RULE_甲\r\n📎'));
		assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 0);
		const binding = localRuleBinding(record);
		assert.ok(binding);
		const compare = () => reviewLocalRules(binding, root, native, files, CancellationToken.None, () => true);
		assert.equal(await compare(), 'same');
		await write('z_PRIVATE.md', 'PRIVATE_RULE_乙 ');
		assert.equal(await compare(), 'different');
		await files.del(URI.joinPath(directory, 'a_PRIVATE.md'));
		assert.equal(await compare(), 'unavailable');
	});

	test('a separate system block, template and other rules never contribute evidence to the directory', async () => {
		await files.writeFile(URI.joinPath(root, 'AGENTS.md'), VSBuffer.fromString('PRIVATE_RULE_乙'));
		const { messages, observe, read, native } = await prepare('template');
		const trace = observe('anthropic');
		trace.submitted(JSON.stringify({ system: [{ type: 'text', text: messages[0].content }], messages: messages.slice(1) }));
		assert.equal(localRuleBinding(read()), undefined);
		trace.response(200);
		const record = read();
		assert.equal(projectTemplateBinding(record)?.source, 1);
		const binding = localRuleBinding(record);
		assert.ok(binding);
		assert.deepEqual(binding.entries.map(entry => entry.source), [2, 3]);
		assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 1);
		assert.equal(await reviewLocalRules(binding, root, native, files, CancellationToken.None, () => true), 'same');
		delete record.localRules;
		assert.ok(readInputRecord(record, 'session', 'turn'));
		assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 3);
	});

	test('does not claim a version for unscoped, untrusted, displaced, detached or substituted inputs', async () => {
		for (const change of ['legacy', 'multi', 'untrusted', 'missing', 'offset'] as const) {
			assert.equal((await prepare(change)).send().localRules, undefined, change);
		}
		const detached = await prepare();
		detached.messages[0] = { ...detached.messages[0] };
		assert.equal(detached.send().localRules, undefined);
		for (const [before, after] of [['RULE_乙', 'RULE_甲'], ['a_PRIVATE', 'b_PRIVATE'], [text, text.toLowerCase()]]) {
			const { send, wire } = await prepare();
			assert.equal(send(wire.replace(before, after)).localRules, undefined);
		}
	});

	test('cannot combine a failed submission with a changed retry or consume a cancelled or evicted receipt', async () => {
		const { observe, read, wire } = await prepare();
		const trace = observe();
		trace.submitted(wire);
		trace.response(400);
		assert.equal(localRuleBinding(read()), undefined);
		trace.retry();
		trace.submitted(wire.replace('RULE_甲', 'RULE_丙'));
		trace.response(200);
		assert.equal(read().question?.attempt, 2);
		assert.equal(read().localRules, undefined);
		const cancelled = await prepare();
		assert.ok(localRuleBinding(cancelled.send()));
		cancelled.recorder.cancel();
		assert.equal(localRuleBinding(cancelled.read()), undefined);
		const evicted = await prepare();
		assert.ok(evicted.send().localRules);
		for (let n = 0; n < 128; n++) { new ModelRequestTrace('openai', evicted.recorder.observe('chat')).failed(false); }
		assert.equal(evicted.read().localRules, undefined);
	});

	test('keeps the original prompt when the set is incomplete, undecodable or larger than the review budget', async () => {
		const skip = async () => {
			const { wire, send } = await prepare();
			assert.ok(wire.includes('PRIVATE_RULE_甲') && wire.includes('PRIVATE_RULE_乙'));
			const record = send();
			assert.ok(record.question);
			assert.equal(record.localRules, undefined);
		};
		await write('empty.md', '   \n');
		await skip();
		await files.writeFile(URI.joinPath(directory, 'empty.md'), VSBuffer.wrap(Uint8Array.of(0xff)));
		await skip();
		await write('empty.md', ' '.repeat(localRuleLimits.bytes) + 'text');
		await skip();
		await write('empty.md', 'text');
		for (let i = 3; i < localRuleLimits.files; i++) { await write(i + '.md', 'small'); }
		assert.equal((await prepare()).send().localRules?.versions.length, localRuleLimits.files);
		await write('extra.md', 'small');
		await skip();
	});

	test('rejects inconsistent, out-of-scope and unbounded receipt fields on reload', async () => {
		const saved = (await prepare()).send();
		const proof = saved.localRules!;
		const [a, b] = proof.versions;
		for (const change of [null, { ...proof, attempt: 2 }, { ...proof, scope: 'invalid' }, { ...proof, path: 'added' },
			...[[a, b, a], [b, a], [], [a, { ...b, source: 0 }], [a, { ...b, body: 'text' }], [a, { ...b, version: 'wrong' }]]
				.map(versions => ({ ...proof, versions }))]) {
			assert.equal(readInputRecord({ ...saved, localRules: change }, 'session', 'turn'), undefined);
		}
		for (const invalidate of [
			(r: InputRecord) => r.sources[2].root = 99,
			(r: InputRecord) => r.sources[2].document = 0,
			(r: InputRecord) => r.sources[1].bytes = 0,
			(r: InputRecord) => r.sources[2].count = 1,
			(r: InputRecord) => r.attempts[0].textBytes = 38,
			(r: InputRecord) => r.attempts[0].scope!.sources[2] = 'omitted',
		]) {
			const copy = structuredClone(saved);
			invalidate(copy);
			assert.equal(readInputRecord(copy, 'session', 'turn'), undefined);
		}
	});
});
