/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { type AgentSkill, TurnSkills } from '../../../src/vs/platform/ai/common/agentSkills.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { projectSkillScope, projectSkillVersion } from '../../../src/vs/platform/ai/common/projectSkillInput.js';
import { projectSkillsBinding, reviewInputCoverage } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';

const root = URI.file('/work/PRIVATE_PROJECT');
const profile = 'PRIVATE_PROFILE';
const question = 'PRIVATE_QUESTION';
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
	fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };

async function prepare(change?: 'quote' | 'wrongBytes' | 'noUser' | 'noProof' | 'mixed' | 'legacy') {
	const recorder = new InputRecorder('s', 'r');
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	if (change !== 'legacy') { recorder.expectGitInputs(question, [], undefined, { text: question, version: 'a'.repeat(64), profile }); }
	const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
	const user: AIMessage = { role: 'user', content: question };
	const messages = [system, user];
	if (change !== 'noUser') { recorder.bindInstruction(user); }
	const text = 'PRIVATE_SKILL_中文\r\none\n';
	const selected = ['.agents', '.github'].map((dir, i): AgentSkill => ({
		name: 'same', source: 'project · ' + dir + '/skills/same', scope: i && change === 'mixed' ? 'user' : 'project',
		uri: URI.joinPath(root, dir, 'skills/same/SKILL.md'), manual: true, automatic: false, description: '', selected: true,
		load: async (_token, compare) => {
			if (!i || change !== 'noProof') {
				compare?.(root, VSBuffer.fromString('\uFEFF' + (i && change === 'wrongBytes' ? text.replace('one', 'two') : text)));
			}
			return text;
		},
	}));
	const skills = new TurnSkills(selected);
	for (const id of skills.manual) {
		const invocation = skills.invocation(id, 'manual', 'id', { recorder, messages, options, tools: [] })!;
		const signal = new AbortController().signal;
		await invocation.run(signal, signal, () => true);
	}
	if (change === 'quote') { system.content = ' ' + system.content; }
	await recorder.prepareGitContext(system);
	const open = (provider: 'openai' | 'anthropic' = 'openai') => {
		const trace = new ModelRequestTrace(provider, recorder.observe('chat', { messages, options, tools: [] }));
		const wire = JSON.stringify(provider === 'openai' ? { messages } : { system: [{ type: 'text', text: system.content }], messages: [user] });
		return { trace, wire };
	};
	const read = () => {
		const raw = JSON.stringify(recorder.data);
		assert.doesNotMatch(raw, /PRIVATE|file:\/\/|SKILL\.md|## Skill|中文/);
		const record = readInputRecord(JSON.parse(raw), 's', 'r');
		assert.ok(record);
		return record;
	};
	return { open, read, text, selected };
}

suite('Project skills in the first verified chat request', () => {
	for (const provider of ['openai', 'anthropic'] as const) {
		test(provider + ' binds both same-name skills to the actual ordered blocks and raw sources', async () => {
			const { open, read, selected, text } = await prepare();
			const { trace, wire } = open(provider);
			trace.submitted(wire);
			assert.equal(projectSkillsBinding(read()), undefined);
			trace.response(200);
			const record = read();
			const binding = projectSkillsBinding(record)!;
			assert.deepEqual(binding.entries.map(entry => entry.source), [1, 2]);
			const [first, second] = binding.entries;
			const scope = await projectSkillScope(binding, profile, root, selected[0].uri, first);
			assert.equal(scope, first.scope);
			assert.notEqual(scope, second.scope);
			assert.notEqual(scope, await projectSkillScope(binding, profile, root, selected[1].uri, first));
			assert.notEqual(scope, await projectSkillScope(binding, 'other', root, selected[0].uri, first));
			assert.equal(first.version, await projectSkillVersion(scope, VSBuffer.fromString('\uFEFF' + text)));
			assert.notEqual(first.version, await projectSkillVersion(scope, VSBuffer.fromString(text)));
			assert.equal(reviewInputCoverage(record, baseline, []).unverified.length, 0);
			assert.equal(projectSkillsBinding({ ...record, cancelled: true }), undefined);
		});
	}

	test('requires fresh transport evidence on a compatibility retry', async () => {
		for (const reverse of [true, false]) {
			const { open, read } = await prepare();
			const { trace, wire } = open();
			const other = wire.replace('one\\n', 'two\\n');
			assert.notEqual(wire, other);
			trace.submitted(reverse ? other : wire);
			trace.response(400);
			assert.equal(projectSkillsBinding(read()), undefined);
			trace.retry();
			trace.submitted(reverse ? wire : other);
			trace.response(200);
			const record = read();
			assert.equal(record.projectSkills?.attempt, reverse ? 2 : undefined);
			assert.equal(projectSkillsBinding(record)?.entries.length, reverse ? 2 : undefined);
		}
	});

	test('a displaced block, missing project file or missing original instruction cannot certify the remaining files', async () => {
		for (const change of ['quote', 'wrongBytes', 'noUser', 'noProof', 'legacy'] as const) {
			const { open, read } = await prepare(change);
			const { trace, wire } = open();
			trace.submitted(wire);
			trace.response(200);
			const record = read();
			assert.equal(record.projectSkills, undefined, change);
			assert.ok(reviewInputCoverage(record, baseline, []).unverified.some(group => group.kind === 'skill' && group.count === 2));
		}
	});

	test('personal skill bodies remain outside the project check', async () => {
		const { open, read } = await prepare('mixed');
		const { trace, wire } = open();
		trace.submitted(wire);
		trace.response(200);
		const record = read();
		assert.equal(projectSkillsBinding(record)?.entries.length, 1);
		assert.ok(reviewInputCoverage(record, baseline, []).unverified.some(group => group.kind === 'skill' && group.count === 1));
	});

	test('rejects foreign fields, partial groups, duplicate identities and detached receipts on reload', async () => {
		const { open, read } = await prepare();
		const { trace, wire } = open();
		trace.submitted(wire);
		trace.response(200);
		const record = read();
		const { versions } = record.projectSkills!;
		for (const patch of [{ attempt: 42 }, { uri: root }, { versions: versions.slice(1) }, { versions: [...versions].reverse() },
			{ versions: versions.map(item => ({ ...item, scope: 'bad' })) }, { versions: versions.map(item => ({ ...item, text: 'bad' })) }]) {
			assert.equal(readInputRecord({ ...record, projectSkills: { ...record.projectSkills, ...patch } }, 's', 'r'), undefined);
		}
		for (const patch of [{ bytes: 0 }, { identity: record.sources[1].identity }, { variable: 2 },
			{ skill: { ...record.sources[2].skill, mode: 'automatic' } }, { skill: { ...record.sources[2].skill, scope: 'plugin' } }]) {
			const sources = record.sources.map((source, i) => i === 2 ? { ...source, ...patch } : source);
			assert.equal(readInputRecord({ ...record, sources }, 's', 'r'), undefined);
		}
	});
});
