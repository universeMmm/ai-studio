/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { env } from '../../../src/vs/base/common/process.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { loadAgentInstructions } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord, type InputDocument } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { personalRuleLimit, personalRuleScope, personalRuleVersion } from '../../../src/vs/platform/ai/common/personalRuleInput.js';
import { compareSessionRule } from '../../../src/vs/platform/ai/common/sessionRuleInput.js';
import { localRuleBinding, personalRuleBinding, reviewInputCoverage, sessionRuleBinding, userMemoryBinding } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { userMemoryBlock } from '../../../src/vs/platform/ai/common/userMemoryInput.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService } from './helpers/testMocks.js';

// Only the lookup key mirrors the process environment. The provider is entirely in memory.
const home = URI.file((env.HOME || env.USERPROFILE)!);
const rule = URI.joinPath(home, '.ai-studio/AGENT.md');
const root = URI.file('/work/PRIVATE_项目');
const raw = '\uFEFF \r\n\tPRIVATE_RULE_甲\r\n📎  \n';
const profile = 'PRIVATE_PROFILE';
const text = 'PRIVATE_QUESTION';
const question = 'a'.repeat(64);
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
	fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };

suite('Personal rule in the submitted system message', () => {
	let files: MockFileService;
	setup(async () => {
		files = new MockFileService();
		await files.createFolder(root);
		await files.writeFile(rule, VSBuffer.fromString(raw));
	});
	teardown(() => files.dispose());

	async function prepare(change?: 'untrusted' | 'denied' | 'legacy' | 'multi' | 'noProfile' | 'noQuestion' | 'offset' | 'memory',
		canIncludePersonalRule?: () => boolean, sessionRules?: string) {
		const documents: InputDocument[] = [];
		const recorder = new InputRecorder('session', 'turn', docs => documents.push(...docs));
		recorder.data.baseline = baseline;
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.expectGitInputs(text, [], undefined, change === 'noQuestion' ? undefined : {
			text, version: question, profile: change === 'noProfile' ? undefined : profile,
		});
		const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
		const user: AIMessage = { role: 'user', content: text };
		const folders = change === 'multi' ? [root, URI.file('/work/second')] : [root];
		const { instructions } = await loadAgentInstructions(files, new NullLogService(), folders, change === 'legacy' ? undefined : {
			root, trusted: change !== 'untrusted', canVerifyLocalRules: () => change !== 'denied',
		}, recorder, system, canIncludePersonalRule && {
			allowed: canIncludePersonalRule, included: () => assert.fail('A denied or revoked rule entered the prompt'),
		}, sessionRules);
		system.content = SYSTEM_PROMPT + (change === 'offset' ? ' ' : '') + instructions;
		if (change === 'memory') {
			const memory = userMemoryBlock([{ type: 'feedback', name: 'PRIVATE_SUMMARY', description: raw.trim() }]);
			recorder.userMemory(1, memory, system.content.length, system);
			system.content += memory;
		}
		const messages = [system, user];
		recorder.bindInstruction(user);
		await recorder.prepareGitContext(system);
		const observe = (provider: 'openai' | 'anthropic' = 'openai') =>
			new ModelRequestTrace(provider, recorder.observe('chat', { messages, tools: [], options }));
		const wire = JSON.stringify({ messages });
		const reload = () => {
			const saved = JSON.stringify(recorder.data);
			assert.doesNotMatch(saved, /PRIVATE|📎|AGENT|CLAUDE|\.ai-studio|## Project Rules|file:\/\//);
			const record = readInputRecord(JSON.parse(saved), 'session', 'turn');
			assert.ok(record);
			return record;
		};
		const send = (data = wire) => {
			const trace = observe();
			trace.submitted(data);
			trace.response(200);
			return reload();
		};
		return { messages, recorder, documents, observe, wire, reload, send };
	}

	for (const rules of ['', '- PRIVATE_SESSION 规则\n']) {
		test('binds ' + (rules ? 'active' : 'empty') + ' session rules independently of global rules and history', async () => {
			const { send, documents } = await prepare(undefined, undefined, rules);
			const record = send();
			assert.deepEqual(documents, []);
			assert.equal(record.sessionRule?.source, rules ? 2 : null);
			assert.equal(record.sessionRule?.bytes, Buffer.byteLength(rules.trim()));
			assert.equal(record.sources.filter(source => source.sessionRule).length, rules ? 1 : 0);
			assert.ok(personalRuleBinding(record));
			assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 0);
			const binding = sessionRuleBinding(record);
			assert.ok(binding);
			assert.equal(await compareSessionRule(binding, profile, root, 'session', rules), 'same');
			assert.equal(await compareSessionRule(binding, profile, root, 'session', rules ? '' : '- 新规则\n'), 'different');
			assert.equal(await compareSessionRule(binding, profile, root, 'session', rules + '- 第二条\n'), 'different');
			assert.equal(await compareSessionRule(binding, profile, root, 'other', rules), 'unavailable');
			assert.equal(await compareSessionRule(binding, 'other', root, 'session', rules), 'unavailable');
			assert.equal(await compareSessionRule(binding, profile, URI.joinPath(root, 'sub'), 'session', rules), 'unavailable');
			for (const patch of [{ source: 1 }, { bytes: -1 }, { attempt: 99 }, { text: 'forged' }, { version: 'invalid' }]) {
				assert.equal(readInputRecord({ ...record, sessionRule: { ...record.sessionRule, ...patch } }, 'session', 'turn'), undefined);
			}
			delete record.sessionRule;
			assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, rules ? 1 : 0);
		});
	}

	test('a middleware rewrite or a mispositioned block cannot confirm session rules', async () => {
		const text = '- PRIVATE_SESSION 规则\n';
		const { send, wire } = await prepare(undefined, undefined, text);
		assert.equal(send(wire.replace('PRIVATE_SESSION', 'OTHER_SESSION')).sessionRule, undefined);
		assert.equal((await prepare('offset', undefined, text)).send().sessionRule, undefined);
		assert.equal((await prepare('noProfile', undefined, text)).send().sessionRule, undefined);
		assert.equal((await prepare('multi', undefined, text)).send().sessionRule, undefined);
		const untrusted = (await prepare('untrusted', undefined, text));
		assert.doesNotMatch(untrusted.wire, /PRIVATE_SESSION/);
		assert.equal(untrusted.send().sessionRule, undefined);
	});

	test('binds the submitted personal rule without publishing a home file reference', async () => {
		const { messages, send, documents } = await prepare();
		assert.ok(String(messages[0].content).startsWith(SYSTEM_PROMPT + '\n\n## Rule priority\n'));
		assert.ok(String(messages[0].content).endsWith('\n## Global Rules\n\n### AGENT.md (~/.ai-studio/AGENT.md)\nPRIVATE_RULE_甲\r\n📎\n'));
		const record = send();
		assert.deepEqual(documents, []);
		const scope = await personalRuleScope(baseline.repository, question, profile, root, home, 'AGENT.md');
		const version = await personalRuleVersion(scope, VSBuffer.fromString(raw));
		assert.ok(version);
		const bytes = Buffer.byteLength(raw.trim());
		assert.deepEqual(record.sources[1], { kind: 'rules', treatment: 'included', globalRule: true, bytes });
		assert.deepEqual(record.personalRule, { v: 1, attempt: 1, root: hash(root.toString()), source: 1, scope, version });
		assert.equal(record.question?.attempt, record.personalRule.attempt);
		assert.equal(record.gitContext, undefined);
		assert.deepEqual(localRuleBinding(record)?.entries, []);
		const binding = personalRuleBinding(record);
		assert.ok(binding);
		assert.equal(binding.repository, baseline.repository);
		assert.equal(binding.question, question);
		assert.equal(binding.bytes, bytes);
		assert.equal(binding.version, version);
		assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 0);
		assert.equal(readInputRecord(record, 'session', 'other'), undefined);
		assert.equal(readInputRecord(record, 'other', 'turn'), undefined);
		delete record.personalRule;
		assert.ok(readInputRecord(record, 'session', 'turn'));
		assert.equal(personalRuleBinding(record), undefined);
		assert.equal(reviewInputCoverage(record, baseline, []).automatic.included, 1);
	});

	test('legacy receipts keep the original scope and cannot be substituted for AGENT.md with the same bytes', async () => {
		const legacy = URI.joinPath(home, '.ai-studio/CLAUDE.md');
		await files.writeFile(legacy, VSBuffer.fromString(raw));
		const primary = await prepare();
		const first = primary.send().personalRule!;
		assert.equal(primary.wire.includes('CLAUDE.md'), false);
		await files.del(rule);
		const fallback = await prepare();
		const second = fallback.send().personalRule!;
		assert.equal(fallback.wire.includes('CLAUDE.md'), true);
		assert.equal(second.scope, await personalRuleScope(baseline.repository, question, profile, root, home, 'CLAUDE.md'));
		assert.notEqual(first.scope, second.scope);
		assert.notEqual(first.version, second.version);
	});

	test('separates identical project rules, a local file and a user summary even with a separate system block', async () => {
		const project = ['CLAUDE.md', '.ai-studio/rules/same.md', 'AGENTS.md'].map(name => URI.joinPath(root, name));
		for (const file of project) { await files.writeFile(file, VSBuffer.fromString(raw)); }
		const { messages, observe, reload, documents } = await prepare('memory');
		const trace = observe('anthropic');
		trace.submitted(JSON.stringify({ system: [{ type: 'text', text: messages[0].content }], messages: messages.slice(1) }));
		assert.equal(personalRuleBinding(reload()), undefined);
		trace.response(200);
		const record = reload();
		assert.deepEqual(documents.map(doc => doc.uri.toString()), project.map(uri => uri.toString()));
		assert.equal(personalRuleBinding(record)?.source, 1);
		assert.deepEqual(localRuleBinding(record)?.entries.map(entry => entry.source), [3]);
		assert.equal(userMemoryBinding(record)?.source, 5);
		const coverage = reviewInputCoverage(record, baseline, []).automatic;
		assert.equal(coverage.included, 2);
		assert.equal(coverage.partial, 0);
	});

	test('uses the original read even when no project rule can be verified and the home file changes before submission', async () => {
		// A blank candidate prevents both the versioned directory list and the empty-directory proof.
		await files.writeFile(URI.joinPath(root, '.ai-studio/rules/blank.md'), VSBuffer.fromString(' '));
		const readFile = files.readFile.bind(files);
		let reads = 0;
		files.readFile = (...args) => {
			if (args[0].path === rule.path) { reads++; }
			return readFile(...args);
		};
		const { send } = await prepare();
		await files.writeFile(rule, VSBuffer.fromString('changed'));
		const record = send();
		assert.equal(record.localRules, undefined);
		const receipt = record.personalRule;
		assert.ok(receipt);
		assert.equal(receipt.version, await personalRuleVersion(receipt.scope, VSBuffer.fromString(raw)));
		assert.equal(reads, 1);
	});

	test('versions include the original bytes even when trimming yields identical submitted text', async () => {
		const a = await prepare();
		await files.writeFile(rule, VSBuffer.fromString(raw.trim()));
		const b = await prepare();
		assert.equal(a.wire, b.wire);
		const first = a.send().personalRule!;
		const second = b.send().personalRule!;
		assert.equal(first.scope, second.scope);
		assert.notEqual(first.version, second.version);
		for (const scope of [
			personalRuleScope('f'.repeat(64), question, profile, root, home, 'AGENT.md'),
			personalRuleScope(baseline.repository, 'f'.repeat(64), profile, root, home, 'AGENT.md'),
			personalRuleScope(baseline.repository, question, 'other', root, home, 'AGENT.md'),
			personalRuleScope(baseline.repository, question, profile, URI.joinPath(root, 'other'), home, 'AGENT.md'),
			personalRuleScope(baseline.repository, question, profile, root, URI.joinPath(home, 'other'), 'AGENT.md'),
		]) {
			assert.notEqual(await scope, first.scope);
		}
	});

	test('a denied or untrusted project never probes the home rule and revocation during a read drops its content', async () => {
		let probes = 0, reads = 0;
		const realpath = files.realpath.bind(files);
		files.realpath = uri => {
			if (uri.path === home.path || uri.path === rule.path) { probes++; }
			return realpath(uri);
		};
		const readFile = files.readFile.bind(files);
		files.readFile = async (...args) => {
			const result = await readFile(...args);
			if (args[0].path === rule.path) { reads++; }
			return result;
		};
		const check = ({ messages, send }: Awaited<ReturnType<typeof prepare>>) => {
			assert.equal(messages[0].content, SYSTEM_PROMPT);
			const record = send();
			assert.ok(record.question);
			assert.equal(record.personalRule, undefined);
			assert.deepEqual(record.sources, [{ kind: 'instruction', treatment: 'included' }]);
		};
		check(await prepare('untrusted'));
		check(await prepare('denied'));
		check(await prepare(undefined, () => false));
		assert.equal(probes, 0);
		assert.equal(reads, 0);
		check(await prepare(undefined, () => reads === 0));
		assert.equal(reads, 1);
	});

	test('requires a single scoped project, profile, question and the original system message', async () => {
		for (const change of ['legacy', 'multi', 'noProfile', 'noQuestion', 'offset'] as const) {
			const { send, messages } = await prepare(change);
			assert.ok(String(messages[0].content).includes(raw.trim()), change);
			assert.equal(send().personalRule, undefined, change);
		}
		const detached = await prepare();
		detached.messages[0] = { ...detached.messages[0] };
		assert.equal(detached.send().personalRule, undefined);
		for (const [before, after] of [['PRIVATE_RULE_甲', 'PRIVATE_RULE_乙'], ['AGENT.md', 'SAMPLE.md'], [text, text.toLowerCase()]]) {
			const { send, wire } = await prepare();
			assert.equal(send(wire.replace(before, after)).personalRule, undefined);
		}
	});

	test('accepts only the successful matching attempt and drops cancelled or evicted receipts', async () => {
		for (const changed of [false, true]) {
			const { observe, wire, reload } = await prepare();
			const trace = observe();
			trace.submitted(wire);
			trace.response(422);
			assert.equal(personalRuleBinding(reload()), undefined);
			trace.retry();
			trace.submitted(changed ? wire.replace('PRIVATE_RULE_甲', 'PRIVATE_RULE_乙') : wire);
			trace.response(200);
			const record = reload();
			assert.equal(record.question?.attempt, 2);
			assert.equal(record.personalRule?.attempt, changed ? undefined : 2);
			assert.equal(!!personalRuleBinding(record), !changed);
		}
		const cancelled = await prepare();
		assert.ok(personalRuleBinding(cancelled.send()));
		cancelled.recorder.cancel();
		assert.equal(personalRuleBinding(cancelled.reload()), undefined);
		const evicted = await prepare();
		assert.ok(evicted.send().personalRule);
		for (let n = 0; n < 128; n++) { new ModelRequestTrace('openai', evicted.recorder.observe('chat')).failed(false); }
		assert.equal(evicted.reload().personalRule, undefined);
	});

	test('preserves prompt behavior for oversized or undecodable bytes without claiming a version', async () => {
		const boundary = ' '.repeat(personalRuleLimit - Buffer.byteLength(raw)) + raw;
		await files.writeFile(rule, VSBuffer.fromString(boundary));
		assert.ok((await prepare()).send().personalRule);
		for (const value of [VSBuffer.fromString(boundary + ' '), VSBuffer.wrap(Uint8Array.of(0xff, 0x41))]) {
			await files.writeFile(rule, value);
			const { send, messages } = await prepare();
			assert.ok(String(messages[0].content).endsWith(value.toString().trim() + '\n'));
			const record = send();
			assert.ok(record.question);
			assert.equal(record.personalRule, undefined);
		}
		await files.writeFile(rule, VSBuffer.fromString(' \t\n'));
		assert.equal((await prepare()).send().personalRule, undefined);
	});

	test('an observed missing or zero-byte file binds no personal text and never becomes an input document', async () => {
		await files.del(rule);
		const active = await prepare(undefined, undefined, '- PRIVATE_SESSION 规则\n');
		const sent = active.send();
		const binding = personalRuleBinding(sent);
		assert.equal(binding?.source, null);
		assert.equal(binding.bytes, 0);
		assert.equal(sent.personalRule?.v, 2);
		assert.equal(sent.sources.some(source => source.globalRule), false);
		assert.equal(sent.sessionRule?.source, 1);
		assert.deepEqual(active.documents, []);
		assert.equal(reviewInputCoverage(sent, baseline, []).automatic.included, 0);
		const { wire, send } = await prepare();
		await files.writeFile(rule, VSBuffer.fromString(raw));
		assert.equal(personalRuleBinding(send(wire))?.version, binding.version);
		const legacy = URI.joinPath(home, '.ai-studio/CLAUDE.md');
		await files.writeFile(legacy, VSBuffer.fromString(raw));
		await files.writeFile(rule, VSBuffer.alloc(0));
		const primary = (await prepare()).send();
		assert.equal(primary.personalRule?.v, 2);
		assert.notEqual(primary.personalRule.version, binding.version);
		await files.del(rule);
		assert.equal((await prepare()).send().personalRule?.v, 1);
		await files.writeFile(legacy, VSBuffer.alloc(0));
		const old = (await prepare()).send();
		assert.equal(old.personalRule?.v, 2);
		assert.notEqual(old.personalRule.version, primary.personalRule.version);
		for (const patch of [{ v: 1 }, { source: 1 }, { attempt: 2 }, { root: 1.5 }, { path: legacy.path }, { scope: '' }, { version: null }]) {
			assert.equal(readInputRecord({ ...sent, personalRule: { ...sent.personalRule, ...patch } }, 'session', 'turn'), undefined);
		}
	});

	test('a failed lookup, restricted project or unverified prompt never claims the global rule was missing', async () => {
		await files.del(rule);
		for (const change of ['legacy', 'multi', 'noProfile', 'noQuestion', 'untrusted', 'denied'] as const) {
			assert.equal((await prepare(change)).send().personalRule, undefined, change);
		}
		assert.equal((await prepare(undefined, () => false)).send().personalRule, undefined);
		const staging = await prepare();
		const changed = JSON.stringify({ messages: [{ role: 'system', content: 'unverified' }, staging.messages[1]] });
		assert.equal(staging.send(changed).personalRule, undefined);
		const stat = files.stat.bind(files);
		files.stat = async uri => {
			if (uri.path === rule.path) { throw new Error('unavailable'); }
			return stat(uri);
		};
		assert.equal((await prepare()).send().personalRule, undefined);
	});

	test('malformed or reassigned personal rule receipts cannot be reloaded', async () => {
		await files.writeFile(URI.joinPath(root, 'AGENTS.md'), VSBuffer.fromString(raw));
		const saved = (await prepare('memory')).send();
		const proof = saved.personalRule!;
		assert.equal(proof.v, 1);
		const reload = (data: unknown) => readInputRecord(data, 'session', 'turn');
		for (const patch of [{ v: 2 }, { source: 0 }, { source: 2 }, { source: 3 }, { attempt: 2 }, { root: 1.5 }, { root: proof.root + 1 },
			{ scope: 'invalid' }, { version: 'invalid' }, { path: 'injected' }]) {
			assert.equal(reload({ ...saved, personalRule: { ...proof, ...patch } }), undefined);
		}
		for (const patch of [{ bytes: 0 }, { bytes: personalRuleLimit + 1 }, { bytes: saved.attempts[0].textBytes },
			{ treatment: 'omitted' }, { document: 0 }, { disk: 1 }, { body: 'injected' }]) {
			const copy = structuredClone(saved);
			Object.assign(copy.sources[proof.source], patch);
			assert.equal(reload(copy), undefined);
		}
		const omitted = structuredClone(saved);
		omitted.attempts[0].scope!.sources[proof.source] = 'omitted';
		assert.equal(reload(omitted), undefined);
		const duplicated = structuredClone(saved);
		duplicated.sources.push({ ...duplicated.sources[proof.source] });
		duplicated.attempts[0].scope!.sources.push('included');
		assert.equal(reload(duplicated), undefined);
		const overBudget = structuredClone(saved);
		overBudget.attempts[0].textBytes = overBudget.sources[proof.source].bytes! + overBudget.sources[saved.userMemory!.source].bytes! - 1;
		assert.equal(reload(overBudget), undefined);
	});
});
