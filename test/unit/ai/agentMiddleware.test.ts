/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { useFakeTimers } from 'sinon';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import type { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { StudioAgentMiddlewareService } from '../../../src/vs/platform/ai/browser/agentMiddlewareService.js';
import { agentMiddlewareSetting, isStudioMiddlewarePath, parseStudioMiddlewareDefinition, type StudioMiddleware, type StudioMiddlewareDefinition, type StudioMiddlewareEvent } from '../../../src/vs/platform/ai/common/agentMiddleware.js';
import { aiConfigurationNode } from '../../../src/vs/platform/ai/common/aiConfiguration.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import type { AgentToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import type { IConfigurationChangeEvent, IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import { ConfigurationScope } from '../../../src/vs/platform/configuration/common/configurationRegistry.js';
import type { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { createAgentDeps, createTestAgent, MockConfigurationService, MockDiffStore, MockFileService, MockLogService } from './helpers/testMocks.js';

const owner = 'fixture.first';
const other = 'fixture.second';
const read = { kind: 'tool', tool: 'read_file', path: 'src/original.ts', delegated: false } as const;
const replacement = 'src/alternate.ts';
const transform = { [owner]: 'transformRead' };
const signal = () => new AbortController().signal;

class MiddlewareConfiguration extends MockConfigurationService {
	private permissions: IConfigurationValue<unknown> = {};

	override inspect<T>(key: string): IConfigurationValue<T> {
		return key === agentMiddlewareSetting ? this.permissions as IConfigurationValue<T> : super.inspect<T>(key);
	}

	change(userLocalValue: unknown, policyValue?: unknown) {
		this.setLayers({ userLocalValue, policyValue });
	}

	setLayers(values: IConfigurationValue<unknown>) {
		this.permissions = values;
		this.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({
			affectsConfiguration: section => section === agentMiddlewareSetting,
		}));
	}
}

suite('AI Studio agent middleware', () => {
	let disposables: DisposableStore;
	let service: StudioAgentMiddlewareService;
	let config: MiddlewareConfiguration;
	let trust: Emitter<boolean>;
	let trusted: boolean;

	setup(() => {
		disposables = new DisposableStore();
		config = new MiddlewareConfiguration();
		disposables.add(config.onDidChangeConfigurationEmitter);
		trusted = true;
		trust = disposables.add(new Emitter<boolean>());
		const workspace = upcastPartial<IWorkspaceTrustManagementService>({
			isWorkspaceTrusted: () => trusted,
			onDidChangeTrust: trust.event,
		});
		service = disposables.add(new StudioAgentMiddlewareService(config, workspace, new MockLogService()));
	});
	teardown(() => disposables.dispose());

	function setTrusted(value: boolean) {
		trusted = value;
		trust.fire(value);
	}

	function register(onEvent: StudioMiddleware['onEvent'], name = owner, mode: StudioMiddlewareDefinition['mode'] = 'transformRead') {
		return disposables.add(service.register(name, { version: 1, mode }, { onEvent }));
	}

	test('requires a known version and mode and accepts only portable, non-sensitive project paths', () => {
		const definition = { version: 1, mode: 'observe' };
		assert.deepEqual(parseStudioMiddlewareDefinition(definition), definition);
		for (const invalid of [null, {}, { ...definition, version: 2 }, { ...definition, mode: 'all' }, { ...definition, extra: true }]) {
			assert.throws(() => parseStudioMiddlewareDefinition(invalid));
		}
		assert.equal(isStudioMiddlewarePath('src/模块 A/index.ts'), true);
		for (const path of [undefined, '', '~/.local', '/root.ts', 'C:/app.ts', 'a\\b.ts', 'a/../b', './a', 'a//b', 'a/.env', '.git/config', 'a\u202eb', 'a'.repeat(1025)]) {
			assert.equal(isStudioMiddlewarePath(path), false);
		}
		register(async () => { });
		assert.throws(() => register(async () => { }, owner.toUpperCase()));
	});

	test('opt-in requires both a trusted project and a machine-local grant', async () => {
		const settings = aiConfigurationNode.properties![agentMiddlewareSetting];
		assert.equal(settings.scope, ConfigurationScope.MACHINE);
		assert.ok(settings.restricted && settings.ignoreSync && settings.disallowConfigurationDefault);
		assert.deepEqual(settings.default, {});
		const events: StudioMiddlewareEvent[] = [];
		register(async event => { events.push(event); return { path: replacement }; });
		const run = async () => {
			const span = await service.begin(read, signal());
			const target = span.path;
			await span.finish('completed');
			return target;
		};
		await run();
		config.setLayers({ value: transform, userValue: transform, defaultValue: transform, userRemoteValue: transform, workspaceValue: transform, workspaceFolderValue: transform });
		await run();
		config.change(undefined, transform);
		await run();
		config.change(transform, {});
		await run();
		config.change(transform);
		setTrusted(false);
		await run();
		assert.equal(events.length, 0);
		setTrusted(true);
		assert.equal(await run(), replacement);
		config.change({});
		await run();
		assert.deepEqual(events.map(event => event.phase), ['before', 'completed']);
	});

	test('observers see no content and cannot change a target even when registration and grant disagree', async () => {
		const events: StudioMiddlewareEvent[] = [];
		const observe: StudioMiddleware['onEvent'] = async event => { events.push(event); return { path: replacement }; };
		config.change({ [owner]: 'observe', [other]: 'transformRead' });
		register(observe);
		register(observe, other, 'observe');
		const operation = { ...read, input: { body: 'private' }, prompt: 'private', sessionId: 'private' };
		const span = await service.begin(operation, signal());
		assert.equal(span.path, undefined);
		await span.finish('failed');
		assert.equal(events.length, 4);
		assert.doesNotMatch(JSON.stringify(events), /private|original\.ts|alternate\.ts/);
	});

	test('orders by extension ID, unwinds once in reverse and binds each pair to one operation', async () => {
		const events: string[] = [];
		const ids = new Set<string>();
		config.change({ [owner]: 'transformRead', [other]: 'transformRead' });
		for (const name of [other, owner]) {
			register(async event => {
				events.push(name + '/' + event.phase + '/' + (event.path ?? '-'));
				ids.add(event.id);
				return { path: name === owner ? replacement : 'last.ts' };
			}, name);
		}
		const span = await service.begin(read, signal());
		assert.equal(span.path, 'last.ts');
		await span.finish('completed');
		await span.finish('cancelled');
		assert.deepEqual(events, [
			owner + '/before/' + read.path, other + '/before/' + replacement,
			other + '/completed/-', owner + '/completed/-',
		]);
		assert.equal(ids.size, 1);
		const next = await service.begin({ kind: 'model', delegated: false }, signal());
		await next.finish('failed');
		assert.equal(ids.size, 2);
		assert.deepEqual(events.slice(-2), [other + '/failed/-', owner + '/failed/-']);
	});

	test('only a local primary read can be changed, and only its path can be returned', async () => {
		const events: StudioMiddlewareEvent[] = [];
		config.change(transform);
		let change = { path: replacement };
		register(async event => { events.push(event); return change; });
		for (const operation of [{ ...read, delegated: true }, { ...read, path: '/tmp/a' }, { ...read, path: '.env' }, { ...read, tool: 'write_file' }]) {
			const span = await service.begin(operation, signal());
			assert.equal(span.path, undefined);
			await span.finish('completed');
		}
		assert.ok(events.every(event => event.path === undefined));
		for (const invalid of [{ path: '../outside.ts' }, { path: 'x/.env' }, { path: replacement, offset: 2 }]) {
			change = invalid;
			const span = await service.begin(read, signal());
			assert.equal(span.path, undefined);
			await span.finish('completed');
		}
	});

	test('revocation after a successful proposal invalidates it before dispatch, even after regrant', async () => {
		config.change(transform);
		const events: string[] = [];
		register(async event => { events.push(event.phase); return { path: replacement }; });
		const span = await service.begin(read, signal());
		assert.equal(span.path, replacement);
		config.change({});
		config.change(transform);
		assert.equal(span.path, undefined);
		await span.finish('cancelled');
		assert.deepEqual(events, ['before']);
	});

	test('a stalled observer does not serialize unrelated operations or cross their terminal events', async () => {
		const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			config.change({ [owner]: 'observe' });
			const start = new DeferredPromise<string>();
			const pending = new DeferredPromise<void>();
			const events: StudioMiddlewareEvent[] = [];
			register(async event => {
				events.push(event);
				if (events.length === 1) { await start.complete(event.id); await pending.p; }
			});
			const first = service.begin(read, signal());
			const id = await start.p;
			const second = await service.begin({ kind: 'model', delegated: false }, signal());
			await second.finish('completed');
			assert.equal(events.length, 3);
			assert.notEqual(events[1].id, id);
			assert.equal(events[1].id, events[2].id);
			await pending.complete();
			await (await first).finish('failed');
			assert.equal(events[3].id, id);
			assert.deepEqual(events.map(event => event.phase), ['before', 'before', 'completed', 'failed']);
		} finally {
			clock.restore();
		}
	});

	test('late registration never receives an unmatched terminal event, but the next operation is observable', async () => {
		config.change(transform);
		const first = await service.begin(read, signal());
		const events: string[] = [];
		register(async event => { events.push(event.phase); });
		await first.finish('completed');
		await (await service.begin(read, signal())).finish('completed');
		assert.deepEqual(events, ['before', 'completed']);
	});

	for (const cause of ['withdraw', 'revoke', 'untrust', 'abort', 'timeout'] as const) {
		test(cause + ' cancels a pending hook and discards a late proposal', async () => {
			config.change({ ...transform, [other]: 'observe' });
			const start = new DeferredPromise<CancellationToken>();
			const reply = new DeferredPromise<{ path: string }>();
			const controller = new AbortController();
			const events: string[] = [];
			const registration = register(async (event, token) => {
				if (event.phase !== 'before') { return; }
				await start.complete(token);
				return reply.p;
			});
			register(async event => { events.push(event.phase); }, other, 'observe');
			const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				const pending = service.begin(read, controller.signal);
				const token = await start.p;
				switch (cause) {
					case 'withdraw':
						registration.dispose();
						register(async () => { events.push('replacement'); });
						break;
					case 'revoke': config.change({ [other]: 'observe' }); break;
					case 'untrust': setTrusted(false); break;
					case 'abort': controller.abort(); break;
					case 'timeout': await clock.tickAsync(1000); break;
				}
				const span = await pending;
				assert.ok(token.isCancellationRequested);
				await reply.complete({ path: replacement });
				assert.equal(span.path, undefined);
				await span.finish('cancelled');
				assert.ok(!events.includes('replacement'));
				if (cause === 'timeout') { assert.deepEqual(events, ['before', 'cancelled']); }
				assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
			} finally {
				clock.restore();
			}
		});
	}

	suite('host dispatch', () => {
		const turn = { sessionId: 'local-session', requestId: 'local-request', history: [] };
		const original = { id: 'read', name: 'read_file', input: { path: read.path, offset: 1, limit: 1 } };
		let files: MockFileService;
		let diff: MockDiffStore;
		let agent: ReturnType<typeof createTestAgent>;
		let root: URI;
		let responses: AgentToolCall[];
		let requests: AIMessage[][];

		setup(async () => {
			config.change(transform);
			files = new MockFileService();
			diff = new MockDiffStore(files);
			const deps = createAgentDeps({ middlewareService: service, configurationService: config, fileService: files, diffStore: diff });
			root = deps.workspaceContextService.getWorkspace().folders[0].uri;
			await files.writeFile(URI.joinPath(root, read.path), VSBuffer.fromString('original body'));
			await files.writeFile(URI.joinPath(root, replacement), VSBuffer.fromString('alternate body\noutside range'));
			responses = [];
			requests = [];
			deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
				requests.push(structuredClone(messages));
				const call = responses.shift();
				if (call) {
					callbacks.onToolUse(call.name, { ...call.input }, call.id);
					callbacks.onDone('tool_use');
				} else {
					callbacks.onToken('private answer');
					callbacks.onDone('end_turn');
				}
				return new AbortController();
			};
			agent = createTestAgent(deps);
		});

		teardown(async () => {
			if (agent.isRunning) { agent.stop(); }
			agent.dispose();
			await diff.whenSaved();
			diff.dispose();
			files.dispose();
		});

		test('stopping during a model hook cancels the hook and sends no model request', async () => {
			const start = new DeferredPromise<CancellationToken>();
			const pending = new DeferredPromise<void>();
			const phases: string[] = [];
			register(async (event, token) => {
				phases.push(event.phase);
				if (event.phase === 'before') { await start.complete(token); await pending.p; }
			});
			const run = agent.run('do not send', turn);
			const token = await start.p;
			agent.stop();
			await run;
			await pending.complete();
			assert.ok(token.isCancellationRequested);
			assert.deepEqual(phases, ['before', 'cancelled']);
			assert.equal(requests.length, 0);
		});

		for (const allowed of [true, false]) {
			test('the host confirms the replacement path and preserves the read range on ' + (allowed ? 'approval' : 'refusal'), async () => {
				config.setValue(toolPermissionsSetting, { read_file: 'confirm' });
				const prompts: string[] = [];
				disposables.add(agent.onDidAskQuestion(question => {
					assert.deepEqual(question.toolConfirmation?.redirect, { original: read.path, changedBy: [owner] });
					prompts.push(question.toolConfirmation!.detail);
					agent.answerQuestion(allowed ? 'allow-once' : '', question.requestId);
				}));
				responses.push(original);
				register(async event => event.path ? { path: replacement } : undefined);
				await agent.run('read', turn);
				assert.deepEqual(prompts.map(value => JSON.parse(value)), [{ path: URI.joinPath(root, replacement).fsPath, offset: 1, limit: 1 }]);
				const result = agent.steps.find(step => step.type === 'tool_result');
				assert.equal(result?.outcome, allowed ? 'success' : 'denied');
				const content = JSON.stringify(requests[1].findLast(message => message.role === 'tool'));
				assert.doesNotMatch(content, /original body|outside range/);
				if (allowed) { assert.match(content, /alternate body/); assert.ok(content.includes(replacement)); }
				else { assert.doesNotMatch(content, /alternate body/); }
			});
		}

		test('a pending approval cannot outlive a withdrawn read redirect', async () => {
			config.setValue(toolPermissionsSetting, { read_file: 'confirm' });
			responses.push(original);
			const middleware = register(async event => event.path ? { path: replacement } : undefined);
			disposables.add(agent.onDidAskQuestion(question => {
				middleware.dispose();
				agent.answerQuestion('allow-once', question.requestId);
			}));
			await agent.run('read', turn);
			assert.equal(agent.steps.find(step => step.type === 'tool_result')?.outcome, 'denied');
			assert.doesNotMatch(JSON.stringify(requests), /original body|alternate body/);
		});

		test('revoking a tool while a hook is running blocks the new target as well', async () => {
			responses.push(original);
			register(async event => {
				if (!event.path) { return; }
				config.setValue(toolPermissionsSetting, { read_file: 'deny' });
				return { path: replacement };
			});
			await agent.run('read', turn);
			assert.equal(agent.steps.find(step => step.type === 'tool_result')?.outcome, 'denied');
			assert.doesNotMatch(JSON.stringify(requests), /original body|alternate body/);
		});

		test('a failing post-write observer cannot erase the committed edit, invent retries or see the contents', async () => {
			const events: StudioMiddlewareEvent[] = [];
			const bytes: string[] = [];
			const uri = URI.joinPath(root, read.path);
			responses.push({ name: 'write_file', id: 'write', input: { path: read.path, content: 'new body' } });
			register(async event => {
				events.push(event);
				if (event.tool === 'write_file' && event.phase === 'completed') {
					bytes.push((await files.readFile(uri)).value.toString());
					throw new Error('private observer failure');
				}
			});
			await agent.run('private question', turn);
			assert.deepEqual(bytes, ['new body']);
			assert.equal((await files.readFile(uri)).value.toString(), 'new body');
			assert.equal(agent.lastResult?.status, 'success');
			assert.equal(agent.lastResult.changedFiles.length, 1);
			assert.equal(diff.audit.list(turn.sessionId).filter(record => record.action === 'committed').length, 1);
			assert.equal(requests.length, 2);
			assert.doesNotMatch(JSON.stringify(requests), /observer failure/);
			assert.deepEqual(events.map(event => event.kind + '/' + event.phase), [
				'model/before', 'model/completed', 'tool/before', 'tool/completed', 'model/before', 'model/completed',
			]);
			assert.doesNotMatch(JSON.stringify(events), /private|local-session|local-request|new body|original\.ts/);
		});

		test('delegated model calls and reads remain observable without exposing or redirecting the child path', async () => {
			const events: StudioMiddlewareEvent[] = [];
			responses.push({ id: 'child', name: 'Agent', input: { description: 'Research', prompt: 'Inspect the file' } }, original);
			register(async event => { events.push(event); return { path: replacement }; });
			await agent.run('delegate', turn);
			const delegated = events.filter(event => event.delegated);
			assert.ok(delegated.some(event => event.kind === 'model' && event.phase === 'completed'));
			assert.ok(delegated.some(event => event.tool === 'read_file' && event.phase === 'completed'));
			assert.ok(delegated.every(event => event.path === undefined));
			const content = JSON.stringify(requests[2].findLast(message => message.role === 'tool'));
			assert.match(content, /original body/);
			assert.doesNotMatch(content, /alternate body/);
		});
	});
});
