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
import { loadProjectConfiguration } from '../../../src/vs/platform/ai/browser/projectConfiguration.js';
import { captureProjectSettings } from '../../../src/vs/platform/ai/browser/projectSettingsCapture.js';
import { reviewProjectSettings } from '../../../src/vs/platform/ai/browser/projectSettingsReview.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { projectConfigPath, type TurnProject } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { projectSettingsBinding } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { MockFileService, MockWorkspaceContextService } from './helpers/testMocks.js';

const folder = new MockWorkspaceContextService().getWorkspace().folders[0];
const root = folder.uri;
const uri = URI.joinPath(root, projectConfigPath);
const text = 'PRIVATE_QUESTION';
const raw = '\uFEFF' + JSON.stringify({ version: 1, preferredModelId: 'PRIVATE_MODEL', disabledTools: ['write_file'] });
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'b'.repeat(40), index: 'c'.repeat(64),
	fingerprint: 'd'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };

suite('Project configuration tied to the submitted question', () => {
	let files: MockFileService;
	const write = (value: string) => files.writeFile(uri, VSBuffer.fromString(value));
	setup(async () => {
		files = new MockFileService();
		await files.createFolder(root);
	});
	teardown(() => files.dispose());

	async function prepare(project: Partial<TurnProject>, current = () => true, question = true) {
		const recorder = new InputRecorder('session', 'turn');
		recorder.data.baseline = baseline;
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.expectGitInputs(text, [], undefined, question ? { text, version: 'e'.repeat(64) } : undefined);
		await captureProjectSettings(recorder, { trusted: true, root, ...project }, files, current);
		if (project.config) {
			recorder.data.project = { root: hash(root.toString()), version: 1, model: 0, source: 'project', disabled: project.config.disabledTools.length };
		}
		const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT + '\nPRIVATE_SYSTEM' };
		const user: AIMessage = { role: 'user', content: text };
		recorder.bindInstruction(user);
		await recorder.prepareGitContext(system);
		const messages = [system, user];
		const observe = (provider: 'openai' | 'anthropic' = 'openai') =>
			new ModelRequestTrace(provider, recorder.observe('chat', { messages, tools: [], options }));
		const read = () => {
			const serialized = JSON.stringify(recorder.data);
			assert.doesNotMatch(serialized, /PRIVATE|test-workspace|file:\/\/|config\.json|disabledTools|write_file/);
			assert.ok(!project.configDigest || !serialized.includes(project.configDigest));
			const record = readInputRecord(JSON.parse(serialized), 'session', 'turn');
			assert.ok(record);
			return record;
		};
		const wire = JSON.stringify({ messages });
		const send = (data = wire) => {
			const trace = observe();
			trace.submitted(data);
			trace.response(200);
			return read();
		};
		return { recorder, messages, observe, wire, read, send };
	}

	async function load(value = raw) {
		await write(value);
		const loaded = await loadProjectConfiguration(files, folder, CancellationToken.None);
		assert.ok(loaded);
		assert.equal(loaded.configDigest, createHash('sha256').update(value).digest('hex'));
		return loaded;
	}

	test('both transports bind the original raw bytes without inventing a prompt fragment or storing a model ID', async () => {
		for (const provider of ['openai', 'anthropic'] as const) {
			const loaded = await load();
			await write(raw.replace('MODEL', 'OTHER'));
			const { messages, observe, wire, read } = await prepare(loaded);
			const trace = observe(provider);
			trace.submitted(provider === 'openai' ? wire : JSON.stringify({ system: [{ type: 'text', text: messages[0].content }], messages: messages.slice(1) }));
			assert.equal(projectSettingsBinding(read()), undefined);
			trace.response(200);
			const record = read();
			assert.deepEqual(record.sources.map(source => source.kind), ['instruction']);
			const binding = projectSettingsBinding(record);
			assert.ok(binding?.present);
			const check = () => reviewProjectSettings(binding, files, folder, CancellationToken.None, () => true);
			assert.equal(await check(), 'different');
			for (const changed of [raw.slice(1), raw + '\n', raw.replace('write_file', 'read_file')]) {
				await write(changed);
				assert.equal(await check(), 'different');
			}
			await write(raw);
			assert.equal(await check(), 'same');
		}
	});

	test('proves absence without reading a new file, listing a directory or treating a missing root as absence', async () => {
		files.readFile = async () => assert.fail('unexpected content read');
		files.getProvider('file')!.readdir = async () => assert.fail('unexpected directory listing');
		const binding = projectSettingsBinding((await prepare({})).send());
		assert.ok(binding && !binding.present);
		const mixed = (await prepare({})).send();
		mixed.project = { root: binding.root, version: 0, model: 0, source: 'user', disabled: 0 };
		assert.equal(readInputRecord(mixed, 'session', 'turn'), undefined);
		await write('{');
		assert.equal(await reviewProjectSettings(binding, files, folder, CancellationToken.None, () => true), 'different');
		assert.equal((await prepare({})).send().projectSettings, undefined);
		assert.equal((await prepare({ root: URI.joinPath(root, 'missing') })).send().projectSettings, undefined);
	});

	test('requires the original question, same system identity, wire text and live permission on dispatch', async () => {
		const loaded = await load();
		assert.equal((await prepare(loaded, () => true, false)).send().projectSettings, undefined);
		for (const mode of ['identity', 'system', 'user', 'permission', 'throw', 'limited']) {
			let active = true;
			const { messages, recorder, wire, send } = await prepare(loaded, () => {
				if (!active && mode === 'throw') { throw new Error(); }
				return active;
			});
			if (mode === 'identity') { messages[0] = { ...messages[0] }; }
			if (mode === 'permission' || mode === 'throw') { active = false; }
			if (mode === 'limited') { recorder.data.limited = true; }
			assert.equal(send(mode === 'system' ? wire.replace('PRIVATE_SYSTEM', 'PRIVATE_ALTER1') : mode === 'user' ? wire.replace('QUESTION', 'CHANGED1') : wire).projectSettings, undefined, mode);
		}
	});

	test('a failed transport cannot contribute its settings to a later successful request', async () => {
		const { observe, read, wire } = await prepare(await load());
		const trace = observe();
		trace.submitted(wire);
		trace.response(400);
		assert.equal(projectSettingsBinding(read()), undefined);
		trace.retry();
		trace.submitted(wire.replace('PRIVATE_SYSTEM', 'PRIVATE_ALTER1'));
		trace.response(200);
		assert.equal(read().question?.attempt, 2);
		assert.equal(read().projectSettings, undefined);
		const cancelled = await prepare(await load());
		assert.ok(cancelled.send().projectSettings);
		cancelled.recorder.cancel();
		assert.equal(projectSettingsBinding(cancelled.read()), undefined);
		const evicted = await prepare(await load());
		assert.ok(evicted.send().projectSettings);
		for (let i = 0; i < 128; i++) { new ModelRequestTrace('openai', evicted.recorder.observe('chat')).failed(false); }
		assert.equal(evicted.read().projectSettings, undefined);
	});

	test('missing evidence, untrusted or restricted roots and separate template receipts do not issue settings', async () => {
		const loaded = await load();
		for (const change of [{ configDigest: undefined }, { configDisk: undefined }, { configUri: root }, { trusted: false }, { restrictRoot: true },
			{ configDigest: 'invalid' }, { config: undefined }, { config: { ...loaded.config, promptTemplate: 'PRIVATE' } }]) {
			assert.equal((await prepare({ ...loaded, ...change })).send().projectSettings, undefined);
		}
	});

	test('malformed, cross-root and cross-attempt metadata fail closed, legacy records gain no evidence', async () => {
		const record = (await prepare(await load())).send();
		const receipt = record.projectSettings!;
		assert.ok(receipt);
		const read = (projectSettings: unknown) => readInputRecord({ ...record, projectSettings }, 'session', 'turn');
		for (const patch of [{ attempt: 9 }, { present: false }, { scope: 'x'.repeat(64) }, { version: 0 }, { v: 2 }, { root: receipt.root + 1 }, { file: 'private' }]) {
			assert.equal(read({ ...receipt, ...patch }), undefined);
		}
		assert.ok(read(undefined));
		assert.equal(projectSettingsBinding(read(undefined)), undefined);
	});
});
