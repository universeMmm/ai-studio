/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AIModelService, ModelNotConfiguredError } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IAIKeychainService } from '../../../src/vs/platform/ai/browser/credentialService.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import type { AICredentialTarget } from '../../../src/vs/platform/ai/common/aiSecurityConfiguration.js';
import type { AIRequestOptions, AIRequestTraceEvent, AITool } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { issueTeamRoute, teamCatalog, type TeamModelRoute } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { planTeamTurn } from '../../../src/vs/platform/ai/common/teamTurn.js';
import { ModelConnectionError } from '../../../src/vs/platform/ai/common/modelTransport.js';
import { collectAgentTurn } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { ConfigurationTarget } from '../../../src/vs/platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { createAgentDeps, createTestAgent, MockFileService } from './helpers/testMocks.js';

const main = 'https://main.invalid/v1';
const modelId = 'shared-model';
const model = { apiType: 'openai', endpoint: 'https://first.invalid/team/v1', modelId } as const;
const other = { ...model, endpoint: 'https://second.invalid/custom' };
const reviewer = { ...model, apiType: 'anthropic' } as const;
const tool: AITool = { name: 'read_file', description: 'Read', input_schema: { type: 'object', properties: {}, required: [] } };
const openai = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
const anthropic = () => new Response([
	'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"a","name":"read_file","input":{"path":"x"}}}',
	'data: {"type":"content_block_stop","index":0}',
	'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
	'data: {"type":"message_stop"}',
].join('\n\n') + '\n\n');

function route(target: Parameters<typeof issueTeamRoute>[0], controller = new AbortController(), current = () => true) {
	return issueTeamRoute(target, controller.signal, current);
}

suite('Independent team model transports', () => {
	let config: TestConfigurationService;
	let extensions: StudioLLMProviderService;
	let service: AIModelService;
	let originalFetch: typeof globalThis.fetch;
	let lookup: (target: AICredentialTarget) => Promise<string | undefined>;
	let respond: (url: string) => Promise<Response>;
	const changes = new Map<string, Emitter<void>>();
	const reads: AICredentialTarget[] = [];
	const requests: { url: string; headers: Headers; signal: AbortSignal; body: Record<string, unknown> }[] = [];
	const key = (target: AICredentialTarget) => target.provider + '@' + new URL(target.origin).hostname;

	setup(async () => {
		config = new TestConfigurationService({ 'ai.apiType': 'openai', 'ai.apiBase': main, 'ai.modelId': 'principal' });
		extensions = new StudioLLMProviderService();
		lookup = async target => key(target);
		respond = async url => url.endsWith('/messages') ? anthropic() : openai();
		originalFetch = globalThis.fetch;
		globalThis.fetch = async (url, options) => {
			requests.push({ url: String(url), headers: new Headers(options?.headers), signal: options!.signal!, body: JSON.parse(String(options?.body)) });
			return respond(String(url));
		};
		service = new AIModelService(config, new NullLogService(), upcastPartial<IAIKeychainService>({
			onDidChangeApiKey: Event.None,
			apiKeyChanges: target => {
				const id = key(target);
				if (!changes.has(id)) { changes.set(id, new Emitter<void>()); }
				return changes.get(id)!.event;
			},
			getApiKey: async target => {
				assert.ok(target);
				reads.push(target);
				return lookup(target);
			},
		}), extensions);
		await Event.toPromise(service.onDidChangeConnectionState);
		assert.equal(service.connectionState, 'configured');
		reads.length = 0;
	});

	teardown(() => {
		service.dispose();
		extensions.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
		for (const change of changes.values()) { change.dispose(); }
		changes.clear();
		requests.length = 0;
		globalThis.fetch = originalFetch;
	});

	function send(teamModel?: TeamModelRoute, overrides?: Partial<AIRequestOptions>, controller = new AbortController()) {
		return collectAgentTurn(service, [{ role: 'user', content: 'review' }], [tool], {
			teamModel, model: teamModel?.modelId ?? 'principal', connection: service.connection, temperature: 0, maxTokens: 1000,
			maxContextTokens: 8000, thinking: false, cacheSystemPrompt: true, ...overrides,
		}, controller.signal);
	}

	test('runs four explicit assignments through real delegates and providers before one tool-free coordinator summary', async () => {
		const members = [
			{ role: '后端', task: '设计服务', report: 'API_READY', apiType: 'openai', modelId: 'service' },
			{ role: '前端', task: '实现页面', report: 'UI_READY', apiType: 'anthropic', modelId: 'page' },
			{ role: '测试', task: '验证功能', report: 'TEST_READY', apiType: 'openai', modelId: 'checks' },
			{ role: '文档', task: '编写说明', report: 'DOC_READY', apiType: 'anthropic', modelId: 'guide' },
		].map(item => ({ ...item, endpoint: 'https://' + item.modelId + '.invalid/v1' }));
		const catalog = teamCatalog(members.map(({ role, apiType, modelId, endpoint }) => ({
			vendor: 'ai-studio', name: role, settings: { [role]: { apiType, modelId, endpoint } },
		})));
		const team = catalog.bind(catalog.models.map(choice => ({ role: choice.name, model: choice.id })), new AbortController().signal, () => true);
		const instruction = '团队：\n' + members.map(member => '[' + member.role + '] ' + member.task).join('\n');
		const summary = '四项职责已完成。';
		respond = async url => {
			const text = members.find(item => url.startsWith(item.endpoint + '/'))?.report ?? summary;
			const events = url.endsWith('/messages') ? [
				{ type: 'content_block_delta', delta: { type: 'text_delta', text } }, { type: 'message_stop' },
			] : [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }];
			return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
		};
		const files = new MockFileService();
		const deps = createAgentDeps({ aiModelService: service, configurationService: config, fileService: files });
		const agent = createTestAgent(deps);
		try {
			const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
			await files.createFolder(root);
			await agent.run(instruction, {
				team, sourceUserMessage: instruction, project: { root, trusted: true, restrictRoot: true },
				sessionId: 'four-roles', requestId: 'explicit-pipeline',
			});
			assert.deepEqual(agent.delegations.map(row => [row.member?.role, row.member?.modelId, row.status, row.text, row.dependsOn]),
				members.map((item, index) => [item.role, item.modelId, 'completed', item.report, members.slice(0, index).map(peer => peer.role)]));
			assert.equal(agent.lastResult?.status, 'success');
			assert.equal(agent.lastResult.finalMessage, summary);
			assert.equal(requests.length, 5);
			assert.deepEqual(reads, members.map(item => ({ provider: item.apiType, origin: new URL(item.endpoint).origin })));
			for (const [index, member] of members.entries()) {
				const { headers, body, url } = requests[index];
				const claude = member.apiType === 'anthropic';
				const credential = member.apiType + '@' + new URL(member.endpoint).hostname;
				assert.equal(url, member.endpoint + (claude ? '/messages' : '/chat/completions'));
				assert.equal(headers.get('Authorization'), claude ? null : 'Bearer ' + credential);
				assert.equal(headers.get('x-api-key'), claude ? credential : null);
				assert.equal(body.model, member.modelId);
				assert.equal(Array.isArray(body.system), claude);
				assert.ok(Array.isArray(body.tools) && body.tools.some(t => (claude ? t.name : t.function.name) === 'SendMessage'));
				assert.ok(Array.isArray(body.messages));
				const prompt = body.messages.find(message => message.role === 'user').content;
				assert.ok(prompt.startsWith(member.task));
				const reports = members.slice(0, index).map(peer => ({ task: peer.role, role: peer.role, report: peer.report, truncated: false }));
				if (index) { assert.ok(prompt.endsWith(JSON.stringify(reports))); }
				else { assert.equal(prompt, member.task); }
				assert.ok(!JSON.stringify(body).includes(credential));
			}
			const coordinator = requests[4];
			assert.equal(coordinator.url, main + '/chat/completions');
			assert.equal(coordinator.headers.get('Authorization'), 'Bearer openai@main.invalid');
			assert.equal(coordinator.body.model, 'principal');
			assert.equal(coordinator.body.tools, undefined);
			assert.ok(Array.isArray(coordinator.body.messages));
			const results = coordinator.body.messages.filter(message => message.role === 'tool');
			assert.equal(results.length, 4);
			for (const [index, member] of members.entries()) { assert.ok(results[index].content.includes(member.report)); }
		} finally {
			agent.dispose();
			files.dispose();
		}
	});

	test('a direct assignment with no preset recovers the same named deployment after credential repair, without resending the first task', async () => {
		const catalog = teamCatalog([
			{ vendor: 'ai-studio', name: 'Claude', settings: { Claude: reviewer } },
			{ vendor: 'ai-studio', name: 'GPT', settings: { GPT: other } },
			{ vendor: 'ai-studio', name: 'Unused', settings: { Unused: model } },
		]);
		const source = '让 Claude 做后端，GPT 做测试';
		const plan = await planTeamTurn(source, catalog.models, () => false, async () => assert.fail('saved names are unique'));
		const grant = new AbortController();
		const team = catalog.bind(plan!.members!, grant.signal, () => true, 'workspace', true);
		const files = new MockFileService();
		const deps = createAgentDeps({ aiModelService: service, configurationService: config, fileService: files });
		const agent = createTestAgent(deps);
		try {
			const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
			await files.createFolder(root);
			const project = { root, trusted: true, restrictRoot: true };
			const sessionId = 'plain';
			respond = async url => url.startsWith(other.endpoint) ? new Response('', { status: 401 })
				: url.endsWith('/messages') ? new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"BACKEND_READY"}}\n\ndata: {"type":"message_stop"}\n\n') : openai();
			await agent.run(source, { sessionId, project, requestId: 'initial', sourceUserMessage: source, team, teamPipeline: plan!.pipeline });
			grant.abort();
			assert.deepEqual(requests.map(r => r.url), [reviewer.endpoint + '/messages', other.endpoint + '/chat/completions', main + '/chat/completions']);
			assert.deepEqual(agent.delegations.map(row => [row.status, row.retryable]), [['completed', false], ['error', true]]);
			const delegationRetry = { sourceRequestId: 'initial', id: agent.delegations[1].id };
			const target = agent.delegationRetryTarget(sessionId, delegationRetry);
			assert.equal(target?.assignment?.model, catalog.models[1].id);
			const restored = catalog.bind([target!.assignment!], new AbortController().signal, () => true, 'workspace', true);
			lookup = async () => 'repaired';
			respond = async () => openai();
			await agent.run('重试团队任务「测试」', { project, team: restored, sessionId, requestId: 'second', delegationRetry, systemInitiated: true });
			assert.equal(requests.length, 4);
			assert.equal(requests[3].url, other.endpoint + '/chat/completions');
			assert.equal(requests[3].headers.get('Authorization'), 'Bearer repaired');
			assert.match(JSON.stringify(requests[3].body.messages), /BACKEND_READY/);
			assert.equal(agent.delegations.at(-1)?.status, 'completed');
			assert.equal(service.connectionState, 'configured');
		} finally {
			agent.dispose();
			files.dispose();
		}
	});

	test('isolates concurrent same-name targets by origin and provider, including wire tools and traces', async () => {
		const initial = service.connection;
		const trace: AIRequestTraceEvent[] = [];
		const [first, second, third] = await Promise.all([
			send(route(model)), send(route(other)), send(route(reviewer), { onRequestTrace: event => trace.push(event) }),
		]);
		assert.equal(first.text, 'ok');
		assert.equal(second.text, 'ok');
		assert.equal(third.calls[0].name, 'read_file');
		assert.deepEqual(third.calls[0].input, { path: 'x' });
		assert.deepEqual(trace.map(event => [event.provider, event.stage]), [['anthropic', 'submitted'], ['anthropic', 'response']]);
		assert.deepEqual(requests.map(request => [
			request.url, request.body.model, request.headers.get('Authorization'), request.headers.get('x-api-key'), request.body.tools,
		]), [
			[model.endpoint + '/chat/completions', modelId, 'Bearer openai@first.invalid', null, [{ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input_schema } }]],
			[other.endpoint + '/chat/completions', modelId, 'Bearer openai@second.invalid', null, requests[0].body.tools],
			[reviewer.endpoint + '/messages', modelId, null, 'anthropic@first.invalid', [tool]],
		]);
		assert.equal(service.hasChatResponse, false);
		assert.equal(service.connection, initial);
		assert.equal(service.currentModelId, 'principal');
		await send();
		assert.equal(requests[3].url, main + '/chat/completions');
		assert.equal(requests[3].headers.get('Authorization'), 'Bearer openai@main.invalid');
		assert.equal(service.hasChatResponse, true);
	});

	test('rejects copied, stale, conflicting and mismatched routes before reading credentials', async () => {
		const approved = route(model);
		const cancelled = new AbortController();
		const stale = route(model, cancelled);
		cancelled.abort();
		for (const candidate of [{ ...approved }, stale, route(model, undefined, () => false)]) {
			await assert.rejects(send(candidate), ModelNotConfiguredError);
		}
		for (const overrides of [{ model: 'principal' }, { projectModel: { modelId } }, { singleTextComparison: true }, { connection: {} }]) {
			await assert.rejects(send(approved, overrides), ModelNotConfiguredError);
		}
		assert.deepEqual(reads, []);
		assert.deepEqual(requests, []);
	});

	test('uses each protocol default for an empty base and rejects malformed bases before key lookup', async () => {
		for (const endpoint of ['file:///invalid', 'https://user:pass@first.invalid', 'https://first.invalid/#untrusted']) {
			await assert.rejects(send(route({ ...model, endpoint })), ModelNotConfiguredError);
		}
		assert.deepEqual(reads, []);
		await send(route({ ...model, endpoint: '' }));
		await send(route({ ...reviewer, endpoint: '' }));
		assert.deepEqual(requests.map(r => r.url), ['https://api.openai.com/v1/chat/completions', 'https://api.anthropic.com/v1/messages']);
		assert.deepEqual(reads, [
			{ provider: 'openai', origin: 'https://api.openai.com' }, { provider: 'anthropic', origin: 'https://api.anthropic.com' },
		]);
	});

	test('never falls back on missing credentials or HTTP failures and preserves verified chat health', async () => {
		await send();
		const initial = service.connection;
		lookup = async () => undefined;
		await assert.rejects(send(route(reviewer)), ModelNotConfiguredError);
		lookup = async () => { throw new Error('private keychain details'); };
		await assert.rejects(send(route(reviewer)), error => error instanceof ModelNotConfiguredError && !error.message.includes('private'));
		lookup = async target => key(target);
		respond = async () => new Response('', { status: 401 });
		await assert.rejects(send(route(reviewer)), ModelConnectionError);
		assert.deepEqual(requests.map(r => r.url), [main + '/chat/completions', reviewer.endpoint + '/messages']);
		assert.equal(service.connection, initial);
		assert.equal(service.connectionState, 'configured');
		assert.equal(service.hasChatResponse, true);
	});

	test('rechecks permission after asynchronous key lookup and stops waiting on key rotation', async () => {
		const pending = new DeferredPromise<string>();
		lookup = () => pending.p;
		let current = true;
		const stale = send(route(model, undefined, () => current));
		const rotated = send(route(other));
		current = false;
		changes.get('openai@second.invalid')!.fire();
		await assert.rejects(rotated, ModelNotConfiguredError);
		await pending.complete('old');
		await assert.rejects(stale, ModelNotConfiguredError);
		assert.deepEqual(requests, []);
	});

	test('a member can run while the main credential is loading and another member is revoked', async () => {
		const primary = new DeferredPromise<string>();
		const first = new DeferredPromise<Response>();
		const started = new DeferredPromise<void>();
		lookup = async target => target.origin === 'https://main.invalid' ? primary.p : key(target);
		changes.get('openai@main.invalid')!.fire();
		assert.equal(service.connectionState, 'unconfigured');
		respond = async url => {
			if (url.startsWith(model.endpoint)) { void started.complete(); return first.p; }
			return openai();
		};
		const revoked = send(route(model));
		await started.p;
		const independent = send(route(other));
		changes.get('openai@first.invalid')!.fire();
		await assert.rejects(revoked, ModelNotConfiguredError);
		assert.equal((await independent).text, 'ok');
		assert.equal(requests[0].signal.aborted, true);
		assert.equal(requests[1].signal.aborted, false);
		assert.equal(service.connectionState, 'unconfigured');
		await first.complete(openai());
		const ready = Event.toPromise(service.onDidChangeConnectionState);
		await primary.complete('next-main-key');
		await ready;
		assert.equal(service.connectionState, 'configured');
		assert.equal(service.hasChatResponse, false);
	});

	test('revocation, key rotation, caller cancellation and disposal abort active transports', async () => {
		for (const reason of ['route', 'key', 'caller', 'dispose']) {
			const started = new DeferredPromise<void>();
			const pending = new DeferredPromise<Response>();
			respond = () => { void started.complete(); return pending.p; };
			const authorization = new AbortController();
			const caller = new AbortController();
			const sending = send(route(model, authorization), {}, caller);
			await started.p;
			const { signal } = requests.at(-1)!;
			assert.equal(signal.aborted, false);
			if (reason === 'route') { authorization.abort(); }
			if (reason === 'key') { changes.get('openai@first.invalid')!.fire(); }
			if (reason === 'caller') { caller.abort(); }
			if (reason === 'dispose') { service.dispose(); }
			await assert.rejects(sending, reason === 'caller' ? { name: 'AbortError' } : ModelNotConfiguredError);
			assert.equal(signal.aborted, true);
			await pending.complete(openai());
		}
		assert.equal(requests.length, 4);
	});

	test('a local keyless grant is restricted to its exact provider and path and expires during streaming', async () => {
		const local = { ...model, endpoint: 'http://127.0.0.1:8000/approved' };
		const setting = 'ai.keylessEndpoint';
		await config.setUserConfiguration(setting, { provider: 'openai', endpoint: local.endpoint });
		lookup = async () => undefined;
		await assert.rejects(send(route({ ...local, endpoint: local.endpoint + '/another' })), ModelNotConfiguredError);
		await assert.rejects(send(route({ ...local, apiType: 'anthropic' })), ModelNotConfiguredError);
		const pending = new DeferredPromise<Response>();
		respond = () => pending.p;
		const sending = send(route(local));
		assert.equal(requests.length, 1);
		assert.equal(reads.length, 2);
		assert.equal(requests[0].headers.get('Authorization'), null);
		await config.setUserConfiguration(setting, undefined);
		config.onDidChangeConfigurationEmitter.fire({
			source: ConfigurationTarget.USER_LOCAL, affectedKeys: new Set([setting]), change: { keys: [setting], overrides: [] },
			affectsConfiguration: key => key === setting,
		});
		await assert.rejects(sending, ModelNotConfiguredError);
		assert.equal(requests[0].signal.aborted, true);
		await pending.complete(openai());
	});
});
