/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { hash } from '../../../src/vs/base/common/hash.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AIMessage, AIRequestOptions, AITool } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { AnthropicProvider } from '../../../src/vs/platform/ai/common/anthropicProvider.js';
import { CustomProvider } from '../../../src/vs/platform/ai/common/customProvider.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { reviewModelInput } from '../../../src/vs/platform/ai/common/modelInput.js';
import type { ModelPlan } from '../../../src/vs/platform/ai/common/modelPlan.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { modelInputBinding, toolPolicyBinding } from '../../../src/vs/platform/ai/common/startReview.js';
import { builtInPolicy, reviewToolPolicy } from '../../../src/vs/platform/ai/common/toolPolicyInput.js';
import { getBuiltInTools, withoutCommandOutputFile } from '../../../src/vs/platform/ai/common/aiTools.js';
import { prepareBuiltIns, reviewBuiltIns, submittedBuiltIns } from '../../../src/vs/platform/ai/common/builtInInput.js';
import { getAgentTools } from '../../../src/vs/platform/ai/common/agentTools.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';

const text = 'PRIVATE_QUESTION 📎';
const root = URI.file('/PRIVATE_ROOT');
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'b'.repeat(40), index: 'c'.repeat(64),
	fingerprint: 'd'.repeat(64), tracked: 1, staged: 0, changed: 0, ignored: 0,
} as const;
const endpoint = 'https://fixture.invalid/PRIVATE_ROUTE/v1';
const options: AIRequestOptions = {
	model: 'PRIVATE_MODEL', maxTokens: 1024, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 64000,
};
const openai: ModelPlan = {
	provider: 'openai', url: endpoint + '/chat/completions', contextTokens: 64000, source: 'user', cache: false,
	fields: { model: options.model, max_tokens: 1024, temperature: 0, stream: true },
};
const anthropic: ModelPlan = {
	provider: 'anthropic', url: endpoint + '/messages', contextTokens: 64000, source: 'user', cache: true,
	fields: { model: options.model, max_tokens: 1024, temperature: 0, stream: true, thinking: { type: 'disabled' } },
};
const tools: AITool[] = [{
	name: 'PRIVATE_TOOL', description: 'PRIVATE_DESCRIPTION', input_schema: { type: 'object', properties: {}, required: [] },
}];

interface Fixture {
	readonly configuration?: TestConfigurationService;
	readonly catalog?: AITool[];
	readonly plan?: ModelPlan;
	readonly request?: Partial<AIRequestOptions>;
	readonly base?: string;
	readonly model?: string;
	readonly retry?: 400 | 422;
	readonly fail?: boolean;
	readonly cancel?: boolean;
	readonly unplanned?: boolean;
	readonly unauthorized?: boolean;
	readonly project?: 'project' | 'fallback';
}

async function prepare(fixture: Fixture = {}) {
	const recorder = new InputRecorder('session', 'turn');
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.expectGitInputs(text, [], undefined, { text, version: 'e'.repeat(64) });
	recorder.expectProjectSettings(root, fixture.project ? 'f'.repeat(64) : null, () => !fixture.unauthorized);
	if (fixture.project) {
		recorder.data.project = { root: hash(root.toString()), version: 1, source: fixture.project, model: hash(options.model), disabled: 0 };
	}
	if (!fixture.unplanned) { recorder.expectModel(fixture.plan ?? openai, fixture.configuration); }
	const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT + '\nPRIVATE_SYSTEM' };
	const user: AIMessage = { role: 'user', content: text };
	const messages = [system, user];
	recorder.bindInstruction(user);
	await recorder.prepareGitContext(system);
	return { recorder, messages };
}

/** Real provider serialization and transport. Capture the actual POST before
 * returning the canned response, without consulting the planning helper. */
async function send(fixture: Fixture = {}) {
	const { plan = openai, base = endpoint, model = options.model } = fixture;
	const request = { ...options, ...fixture.request };
	const { recorder, messages } = await prepare(fixture);
	const log = new NullLogService();
	const isOpenAI = plan.provider === 'openai';
	const provider = isOpenAI ? new CustomProvider(base, 'PRIVATE_KEY', model, log)
		: new AnthropicProvider('PRIVATE_KEY', model, base, log);
	const calls: { url: string; fields: Record<string, unknown>; cache: boolean; usage: boolean }[] = [];
	const previous = globalThis.fetch;
	try {
		globalThis.fetch = async (url, init) => {
			const body = JSON.parse(String(init?.body));
			const { messages, tools, system, stream_options, ...fields } = body;
			assert.ok(messages && tools && (isOpenAI || system));
			const headers = new Headers(init?.headers);
			assert.ok(headers.get(isOpenAI ? 'authorization' : 'x-api-key')?.includes('PRIVATE_KEY'));
			calls.push({ url: String(url), fields, cache: headers.has('anthropic-beta'), usage: !!stream_options });
			if (calls.length === 1 && fixture.retry) { return new Response('unsupported stream_options', { status: fixture.retry }); }
			if (fixture.fail) { return new Response('rejected', { status: 503 }); }
			return new Response(isOpenAI
				? 'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n'
				: 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
		};
		const catalog = fixture.catalog ?? tools;
		const onRequestTrace = recorder.observe('chat', { messages, tools: catalog, options: request });
		const pending = collectAgentTurn(provider, messages, catalog, { ...request, onRequestTrace }, new AbortController().signal);
		if (fixture.cancel) { recorder.cancel(); }
		if (fixture.fail) { await assert.rejects(pending); }
		else { assert.equal((await pending).text, 'OK'); }
	} finally {
		globalThis.fetch = previous;
		provider.dispose();
		log.dispose();
	}
	assert.equal(calls.length, fixture.retry ? 2 : 1);
	const reload = () => {
		const serialized = JSON.stringify(recorder.data);
		assert.doesNotMatch(serialized, /PRIVATE|fixture\.invalid|deepseek\.com|gpt-5|claude-opus|Bearer|api-key|chat\/completions|reasoning_effort|output_config/);
		const record = readInputRecord(JSON.parse(serialized), 'session', 'turn');
		assert.ok(record);
		return record;
	};
	const saved = reload();
	return { saved, recorder, reload, calls, binding: modelInputBinding(saved) };
}

suite('Local permission settings on a submitted request', () => {
	const catalog = [...getBuiltInTools(), ...getAgentTools()];
	const config = (additional = {}) => new TestConfigurationService({
		'ai.commandApproval': 'unsafe', 'ai.commandSandbox': 'required', 'ai.toolPermissions': { edit_file: 'confirm' }, ...additional,
	});
	const proof = (configuration = config()) => builtInPolicy(configuration);

	test('the two production serializers match the same complete built-in catalog without saving names or settings', async () => {
		for (const plan of [openai, anthropic]) {
			const { saved } = await send({ plan, configuration: config(), catalog });
			const binding = toolPolicyBinding(saved);
			assert.ok(binding);
			assert.equal(await reviewToolPolicy(binding, proof()), 'same');
			assert.equal(await reviewToolPolicy(binding, proof(config({ 'ai.toolPermissions': {
				'extension:PRIVATE': 'allow', edit_file: 'confirm', 'mcp:PRIVATE': 'deny',
			} }))), 'same');
			assert.deepEqual(Object.keys(saved.toolPolicy!).sort(), ['attempt', 'builtIns', 'commands', 'rules', 'v']);
			assert.ok(binding.builtIns);
			assert.equal(binding.builtIns.definitions.length, catalog.length);
			assert.equal(await reviewBuiltIns(binding.repository, binding.question, binding.builtIns), 'same');
			assert.doesNotMatch(JSON.stringify(saved), /read_file|edit_file|NotebookEdit|unsafe|confirm|commandSandbox/);
			assert.equal(await reviewToolPolicy(binding, proof(config({ 'ai.commandApproval': 'none' }))), 'commandsChanged');
			assert.equal(await reviewToolPolicy(binding, proof(config({ 'ai.commandSandbox': 'off' }))), 'commandsChanged');
			assert.equal(await reviewToolPolicy(binding, proof(config({ 'ai.toolPermissions': { Agent: 'deny' } }))), 'rulesChanged');
			assert.equal(await reviewToolPolicy(binding, proof(config({ 'ai.toolPermissions': {}, 'ai.commandApproval': 'all' }))), 'bothChanged');
			assert.equal(await reviewToolPolicy(binding, proof(config({ 'ai.toolPermissions': { read_file: 'deny' } }))), 'unavailable');
			assert.equal(await reviewToolPolicy(binding, proof(config({ 'ai.commandApproval': 'unknown' }))), 'unavailable');
			assert.equal(await reviewToolPolicy({ ...binding, repository: 'f'.repeat(64) }, proof()), 'bothChanged');
			assert.equal(await reviewToolPolicy({ ...binding, question: 'a'.repeat(64) }, proof()), 'bothChanged');
		}
	});

	test('only the submitted static definitions are checked, independently of the base prompt and the effective policy', async () => {
		const command = catalog.find(tool => tool.name === 'run_command')!;
		const sendOne = async (tool: AITool) => toolPolicyBinding((await send({ configuration: config(), catalog: [tool] })).saved);
		const full = await sendOne(command);
		const restricted = await sendOne(withoutCommandOutputFile(command));
		assert.ok(full?.builtIns && restricted?.builtIns);
		const { repository, question, builtIns } = full;
		assert.equal(builtIns.definitions.length, 1);
		assert.notDeepEqual(restricted.builtIns.definitions, builtIns.definitions);
		assert.equal(await reviewBuiltIns(repository, question, restricted.builtIns), 'same');
		const prompt = '0'.repeat(64), definitions = ['1'.repeat(64)];
		assert.equal(await reviewBuiltIns(repository, question, { ...builtIns, prompt }), 'promptChanged');
		assert.equal(await reviewBuiltIns(repository, question, { ...builtIns, definitions }), 'toolsChanged');
		assert.equal(await reviewBuiltIns(repository, question, { prompt, definitions }), 'bothChanged');
		assert.equal(await reviewBuiltIns('f'.repeat(64), question, builtIns), 'bothChanged');
		assert.equal(await reviewBuiltIns(repository, 'f'.repeat(64), builtIns), 'bothChanged');
		assert.equal(await reviewBuiltIns(repository, '', builtIns), 'unavailable');
		assert.equal(await reviewToolPolicy(full, proof()), 'same');
	});

	test('dynamic descriptions and a partial or embedded base prompt never qualify as shipped definitions', async () => {
		const tool = catalog.find(tool => tool.name === 'Skill')!;
		const changed = { ...tool, description: tool.description + '\nPRIVATE_SKILL' };
		const { saved } = await send({ configuration: config(), catalog: [catalog[0], changed] });
		assert.equal(saved.toolPolicy?.v, 1);
		assert.equal(toolPolicyBinding(saved)?.builtIns, undefined);
		const prepared = await prepareBuiltIns(baseline.repository, 'e'.repeat(64));
		assert.ok(submittedBuiltIns(prepared, SYSTEM_PROMPT, [tool]));
		for (const system of [undefined, [], SYSTEM_PROMPT.slice(0, -1), 'extra' + SYSTEM_PROMPT, SYSTEM_PROMPT + 'extra']) {
			assert.equal(submittedBuiltIns(prepared, system, [tool]), undefined);
		}
	});

	test('a changed or unsupported catalog cannot borrow a proof, even across a successful retry', async () => {
		const configuration = config();
		const tool = catalog.find(tool => tool.name === 'read_file')!;
		for (const change of ['name', 'description', 'schema', 'system', 'length', 'policy', 'identical']) {
			const { recorder, messages } = await prepare({ configuration });
			const trace = new ModelRequestTrace('openai', recorder.observe('chat', { messages, tools: [tool], options }));
			const entry = { name: tool.name, description: tool.description, parameters: tool.input_schema };
			const original = { messages, ...openai.fields, tools: [{ type: 'function', function: entry }] };
			trace.submitted(JSON.stringify({ ...original, stream_options: { include_usage: true } }), openai.url);
			assert.equal(recorder.data.toolPolicy?.attempt, 1);
			trace.response(400);
			assert.equal(toolPolicyBinding(recorder.data), undefined);
			trace.retry();
			if (change === 'name') { entry.name = 'write_file'; }
			if (change === 'schema') { entry.parameters = { ...entry.parameters, required: [] }; }
			if (change === 'description') { entry.description += 'PRIVATE'; }
			if (change === 'system' || change === 'length') {
				original.messages[0] = { role: 'system', content: SYSTEM_PROMPT + (change === 'system' ? '\nPRIVATE_ALTER1' : '\nDIFFERENT_SUFFIX') };
			}
			if (change === 'policy') { await configuration.setUserConfiguration('ai.commandApproval', 'all'); }
			trace.submitted(JSON.stringify(original), openai.url);
			trace.response(200);
			if (change === 'length') {
				// Changed byte totals invalidate the whole second scope. Earlier
				// receipts still describe the rejected attempt and cannot be used.
				assert.equal(recorder.data.attempts[1].scope, undefined);
				assert.equal(recorder.data.question?.attempt, 1);
				assert.equal(toolPolicyBinding(recorder.data), undefined);
				continue;
			}
			assert.equal(recorder.data.question?.attempt, 2);
			assert.equal(recorder.data.modelInput?.attempt, change === 'system' ? undefined : 2);
			assert.equal(recorder.data.toolPolicy?.attempt, change === 'identical' ? 2 : undefined, change);
			assert.equal(!!toolPolicyBinding(recorder.data), change === 'identical');
			assert.equal(!!toolPolicyBinding(recorder.data)?.builtIns, change === 'identical');
		}
	});

	test('external, duplicate and denied tools never produce a built-in-only verdict', async () => {
		for (const items of [tools, [catalog[0], catalog[0]], [catalog[0], ...tools], [catalog.find(tool => tool.name === 'web_fetch')!]]) {
			const { saved } = await send({ configuration: config({ 'ai.toolPermissions': { web_fetch: 'deny' } }), catalog: items });
			assert.ok(saved.modelInput);
			assert.equal(saved.toolPolicy, undefined);
		}
	});

	test('incomplete, evicted and malformed records cannot authorize a comparison, and legacy reads stay unversioned', async () => {
		for (const failure of [{ fail: true }, { cancel: true }, { unauthorized: true }, { unplanned: true }]) {
			assert.equal(toolPolicyBinding((await send({ ...failure, configuration: config(), catalog })).saved), undefined);
		}
		const { saved, recorder, reload } = await send({ configuration: config(), catalog, retry: 422 });
		assert.equal(saved.toolPolicy?.attempt, 2);
		const read = (toolPolicy: unknown) => readInputRecord({ ...saved, toolPolicy }, 'session', 'turn');
		assert.ok(saved.toolPolicy?.v === 2);
		const { builtIns, attempt, commands, rules } = saved.toolPolicy;
		const legacy = { v: 1, attempt, commands, rules };
		assert.equal(toolPolicyBinding(read(legacy))?.builtIns, undefined);
		assert.equal(toolPolicyBinding(read(legacy))?.rules, rules);
		assert.equal(read({ ...legacy, v: 2 }), undefined);
		for (const input of [undefined, null, [], { ...builtIns, prompt: 'bad' }, { ...builtIns, name: 'read_file' },
			{ ...builtIns, definitions: [] }, { ...builtIns, definitions: Array(catalog.length).fill(builtIns.prompt) },
			{ ...builtIns, definitions: builtIns.definitions.slice(1) }, { ...builtIns, definitions: ['bad', ...builtIns.definitions.slice(1)] }]) {
			assert.equal(read({ ...saved.toolPolicy, builtIns: input }), undefined);
		}
		for (const change of [{ rules: 'bad' }, { commands: '' }, { v: 1 }, { v: 3 }, { attempt: 1 }, { names: ['read_file'] }]) {
			assert.equal(read({ ...saved.toolPolicy, ...change }), undefined);
		}
		assert.equal(readInputRecord({ ...saved, modelInput: undefined }, 'session', 'turn'), undefined);
		assert.equal(read(null), undefined);
		assert.ok(read(undefined));
		assert.equal(toolPolicyBinding(read(undefined)), undefined);
		for (let i = 0; i < 128; i++) { new ModelRequestTrace('openai', recorder.observe('chat')).failed(false); }
		assert.equal(reload().toolPolicy, undefined);
	});
});

suite('Submitted chat model and generation options', () => {
	test('both built-ins bind the real POST without retaining model, address, credential, tool or prompt', async () => {
		for (const plan of [openai, anthropic]) {
			const { saved, calls, binding } = await send({ plan, base: endpoint + '///' });
			assert.deepEqual(calls, [{ url: plan.url, fields: plan.fields, cache: plan.cache, usage: plan === openai }]);
			assert.ok(binding && saved.modelInput);
			assert.deepEqual(Object.keys(saved.modelInput).sort(), ['attempt', 'parameters', 'route', 'v']);
			assert.equal(saved.modelInput.v, 1);
			assert.equal(saved.modelInput.attempt, saved.question?.attempt);
			assert.match(saved.modelInput.route, /^[a-f0-9]{64}$/);
			assert.match(saved.modelInput.parameters, /^[a-f0-9]{64}$/);
			assert.equal(await reviewModelInput(binding, plan), 'same');
			assert.equal(await reviewModelInput(binding, undefined), 'unavailable');
		}
	});

	test('provider normalization is verified on the serialized request, including endpoint aliases', async () => {
		const deepSeek = 'https://api.deepseek.com/PRIVATE_ROUTE/v1';
		const cases: ModelPlan[] = [
			{ ...openai, fields: { model: 'gpt-5', stream: true, max_completion_tokens: 1024, reasoning_effort: 'high' } },
			{ ...openai, url: deepSeek + '/chat/completions', fields: { model: options.model, stream: true, max_tokens: 1024, thinking: { type: 'enabled' }, reasoning_effort: 'high' } },
			{ ...anthropic, fields: { model: 'claude-opus-4-7', stream: true, max_tokens: 1024, thinking: { type: 'disabled' }, output_config: { effort: 'high' } } },
		];
		for (const plan of cases) {
			const model = String(plan.fields.model);
			const { calls, binding } = await send({
				plan, model, base: plan.url.startsWith(deepSeek) ? deepSeek : endpoint, request: { model, reasoningEffort: 'high' },
			});
			assert.deepEqual(calls[0].fields, plan.fields);
			assert.ok(binding);
			assert.equal(await reviewModelInput(binding, plan), 'same');
		}
	});

	test('400 and 422 compatibility retries bind the successful attempt and ignore only the removed usage extension', async () => {
		for (const retry of [400, 422] as const) {
			const { calls, binding, saved } = await send({ retry });
			assert.deepEqual(calls.map(c => c.usage), [true, false]);
			assert.deepEqual(calls.map(c => c.fields), [openai.fields, openai.fields]);
			assert.deepEqual(saved.attempts.map(a => a.status), [retry, 200]);
			assert.equal(saved.question?.attempt, 2);
			assert.equal(saved.modelInput?.attempt, 2);
			assert.ok(binding);
			assert.equal(await reviewModelInput(binding, openai), 'same');
			assert.equal(modelInputBinding((await send({ retry, fail: true })).saved), undefined);
		}
	});

	test('changed final URL, query, actual model, output settings or cache header leave the question independently verifiable', async () => {
		const variants: Fixture[] = [
			{ base: endpoint.replace('ROUTE', 'OTHER') }, { base: endpoint + '?token=PRIVATE_QUERY' },
			{ base: endpoint + '?token=PRIVATE_QUERY', plan: { ...openai, url: openai.url + '?token=PRIVATE_QUERY' } },
			{ model: 'PRIVATE_OTHER' }, { request: { maxTokens: 1025 } }, { request: { temperature: 0.2 } },
			{ plan: anthropic, request: { cacheSystemPrompt: false } }, { plan: anthropic, request: { thinking: true } },
			{ plan: { ...openai, contextTokens: 32000 } }, { unplanned: true }, { unauthorized: true },
		];
		for (const fixture of variants) {
			const { saved, binding } = await send(fixture);
			assert.ok(saved.question);
			assert.equal(saved.modelInput, undefined, JSON.stringify(fixture));
			assert.equal(binding, undefined);
		}
	});

	test('status errors, cancellation, eviction and incomplete traces cannot authorize comparison', async () => {
		for (const fixture of [{ fail: true }, { cancel: true }]) {
			assert.equal((await send(fixture)).binding, undefined);
		}
		const { recorder, reload, binding } = await send();
		assert.ok(binding);
		for (let i = 0; i < 128; i++) { new ModelRequestTrace('openai', recorder.observe('chat')).failed(false); }
		assert.equal(reload().modelInput, undefined);
	});

	test('a rejected POST cannot lend the route or generation settings to a different second attempt', async () => {
		for (const change of ['url', 'missing', 'model', 'system', 'usage', 'extra']) {
			const { recorder, messages } = await prepare();
			const trace = new ModelRequestTrace('openai', recorder.observe('chat', { messages, tools: [], options }));
			const original = { messages, ...openai.fields, stream_options: { include_usage: true } };
			trace.submitted(JSON.stringify(original), openai.url);
			assert.equal(recorder.data.modelInput?.attempt, 1);
			assert.equal(modelInputBinding(recorder.data), undefined);
			trace.response(400);
			trace.retry();
			const payload = JSON.stringify({
				messages, ...openai.fields, model: change === 'model' ? 'PRIVATE_OTHER' : options.model,
				...(change === 'usage' && { stream_options: original.stream_options }), ...(change === 'extra' && { top_p: 0.8 }),
			});
			trace.submitted(change === 'system' ? payload.replace('PRIVATE_SYSTEM', 'PRIVATE_ALTER1') : payload,
				change === 'missing' ? undefined : change === 'url' ? openai.url.replace('ROUTE', 'OTHER') : openai.url);
			trace.response(200);
			assert.equal(recorder.data.question?.attempt, 2);
			assert.equal(recorder.data.modelInput, undefined, change);
			assert.equal(modelInputBinding(recorder.data), undefined);
		}
	});

	test('project override and fallback remain distinct even when they resolve to the same wire model', async () => {
		for (const project of ['project', 'fallback'] as const) {
			const plan = { ...openai, source: project };
			const { binding } = await send({ plan, project });
			assert.ok(binding);
			assert.equal(await reviewModelInput(binding, plan), 'same');
			assert.equal(await reviewModelInput(binding, openai), 'modelChanged');
			assert.equal((await send({ plan })).binding, undefined);
			assert.equal((await send({ project })).binding, undefined);
		}
	});

	test('compares route selection and effective generation options independently', async () => {
		const { binding } = await send();
		assert.ok(binding);
		const compare = (patch: Partial<ModelPlan>) => reviewModelInput(binding, { ...openai, ...patch });
		assert.equal(await compare({ url: openai.url.replace('ROUTE', 'OTHER') }), 'modelChanged');
		assert.equal(await compare({ fields: { ...openai.fields, model: 'PRIVATE_OTHER' } }), 'modelChanged');
		assert.equal(await compare({ source: 'fallback' }), 'modelChanged');
		assert.equal(await compare({ contextTokens: 32000 }), 'parametersChanged');
		assert.equal(await compare({ fields: { ...openai.fields, max_tokens: 2048 } }), 'parametersChanged');
		assert.equal(await compare({ fields: { ...openai.fields, temperature: 0.3 } }), 'parametersChanged');
		assert.equal(await compare({ fields: { ...openai.fields, model: 'PRIVATE_OTHER', max_tokens: 2048 } }), 'bothChanged');
		assert.equal(await compare(anthropic), 'bothChanged');
		assert.equal(await compare({ url: openai.url + '?token=PRIVATE_QUERY' }), 'unavailable');
		assert.equal(await compare({ url: openai.url.replace('fixture.invalid', 'user:PRIVATE_KEY@fixture.invalid') }), 'unavailable');
		assert.equal(await compare({ fields: { ...openai.fields, messages: [] } }), 'unavailable');
		assert.equal(await compare({ fields: { ...openai.fields, max_completion_tokens: 1024 } }), 'unavailable');
		assert.equal(await compare({ fields: { ...openai.fields, max_tokens: 0 } }), 'unavailable');
	});

	test('malformed or cross-attempt receipts are rejected on reload and older turns gain no inferred proof', async () => {
		const { saved } = await send();
		const receipt = saved.modelInput;
		assert.ok(receipt);
		const read = (modelInput: unknown) => readInputRecord({ ...saved, modelInput }, 'session', 'turn');
		for (const patch of [{ v: 2 }, { attempt: 2 }, { route: 'x'.repeat(64) }, { parameters: receipt.parameters.slice(1) }, { url: openai.url }]) {
			assert.equal(read({ ...receipt, ...patch }), undefined);
		}
		assert.equal(read(Object.create(receipt)), undefined);
		assert.equal(read(null), undefined);
		assert.equal(readInputRecord({ ...saved, question: undefined }, 'session', 'turn'), undefined);
		assert.equal(readInputRecord({ ...saved, projectSettings: undefined }, 'session', 'turn'), undefined);
		assert.ok(read(undefined));
		assert.equal(modelInputBinding(read(undefined)), undefined);
	});
});
