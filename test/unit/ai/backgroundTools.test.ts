/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import { getAgentTools } from '../../../src/vs/platform/ai/common/agentTools.js';
import type { SubAgentConfig } from '../../../src/vs/platform/ai/common/aiTypes.js';
import type { BackgroundTask, BackgroundTaskTools } from '../../../src/vs/platform/ai/common/backgroundTasks.js';
import { DelegationRun } from '../../../src/vs/platform/ai/common/delegation.js';
import type { ISubAgentManager } from '../../../src/vs/platform/ai/common/subAgentManager.js';
import { TaskManager } from '../../../src/vs/platform/ai/common/taskManager.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { executeToolBatch, toolResult, validateToolCall, type AgentToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { createAgentDeps, MockConfigurationService, MockFileService } from './helpers/testMocks.js';

const owner = { sessionId: 'parent', requestId: 'first' };
const agent = (id: string, fields: Record<string, unknown> = {}): AgentToolCall => ({
	id, name: 'Agent', input: { name: id, description: 'inspect', prompt: 'private prompt', subagent_type: 'Explore', ...fields },
});
const launch = (id: string, fields: Record<string, unknown> = {}) => agent(id, { run_in_background: true, ...fields });
const task: BackgroundTask = {
	...owner, id: 'worker', name: 'worker', status: 'waiting', toolCalls: 2, edits: 1, startedAt: 1, type: 'Explore',
	description: 'private description', prompt: 'private prompt', cwd: '/private/project', model: 'private model', provider: 'private provider',
	approvals: [{ id: 'decision', kind: 'command', command: 'private command', cwd: '/private/project', scope: { sandbox: 'required', kind: 'command' } }],
};

suite('Background task tool dispatch', () => {
	let files: MockFileService;
	let configuration: MockConfigurationService;
	let tasks: TaskManager;
	let control: AgentExecution;
	let delegations: DelegationRun;
	let tools: BackgroundTaskTools;
	let background: SubAgentConfig[];
	let foreground: SubAgentConfig[];
	let queries: Parameters<BackgroundTaskTools['query']>[];
	let decisions: string[];
	let allow: boolean;

	setup(() => {
		files = new MockFileService();
		configuration = new MockConfigurationService();
		tasks = new TaskManager();
		control = new AgentExecution(owner.sessionId, owner.requestId, () => { });
		delegations = new DelegationRun(owner, tasks, () => { });
		background = [];
		foreground = [];
		queries = [];
		decisions = [];
		allow = true;
		tools = {
			start(config) {
				background.push(config);
				return { ...task, id: config.delegationId!, name: config.name!, status: 'running' };
			},
			async query(...args) {
				queries.push(args);
				return task;
			},
		};
	});

	teardown(() => {
		files.dispose();
		configuration.onDidChangeConfigurationEmitter.dispose();
	});

	function executor(options: { unbound?: boolean; delegate?: 'Plan' } = {}) {
		const deps = createAgentDeps({ fileService: files, configurationService: configuration });
		const manager = upcastPartial<ISubAgentManager>({
			async execute(configs) {
				foreground.push(...configs);
				return configs.map(config => ({ name: config.name!, status: 'completed', text: 'done', toolCalls: 0 }));
			},
		});
		return new ToolExecutor(files, deps.logService, deps.diffStore, deps.indexService, deps.markerService, deps.workspaceContextService,
			configuration, undefined, tasks, manager, undefined, async question => {
				decisions.push(question.toolConfirmation!.name);
				return allow ? 'allow-once' : '';
			}, undefined, undefined, undefined, { ...owner, control, delegations, delegate: options.delegate, backgroundTasks: options.unbound ? undefined : tools });
	}

	function run(calls: AgentToolCall[], dispatch = executor()) {
		return executeToolBatch(calls, async (call, blocked) => {
			const result = blocked ? { text: blocked, outcome: 'denied' as const } : await dispatch.executeCall(call.name, call.input, undefined, undefined, call.id);
			delegations.finish(call, result.outcome, result.text);
			return toolResult(call.id, result.text, result.outcome);
		}, new AbortController().signal, undefined, delegations);
	}

	test('the schema distinguishes a boolean launch, limits actions and keeps the foreground parallel default', () => {
		const schema = (name: string) => getAgentTools().find(tool => tool.name === name)!;
		assert.equal(validateToolCall(launch('ok'), schema('Agent')), undefined);
		assert.match(validateToolCall(launch('bad', { run_in_background: 'true' }), schema('Agent'))!, /boolean/);
		assert.ok(validateToolCall({ id: 'call', name: 'BackgroundTask', input: { action: 'approve', id: task.id } }, schema('BackgroundTask')));
		assert.equal(delegations.groupEnd([agent('one'), agent('two', { run_in_background: false }), launch('three')], 0), 2);
	});

	test('a launch returns the host ID without creating a completed child or satisfying dependent work', async () => {
		const [first, receipt, dependent, duplicate] = await run([
			agent('first', { run_in_background: false }), launch('long', { dependsOn: ['first'], delegationId: 'forged', mode: 'bypassPermissions' }),
			agent('later', { dependsOn: ['long'] }), launch('again', { name: 'long' }),
		]);
		assert.equal(first.is_error, false);
		assert.equal(receipt.is_error, false);
		assert.deepEqual(foreground.map(item => item.name), ['first']);
		assert.equal(background.length, 1);
		assert.equal(background[0].mode, 'default');
		assert.notEqual(background[0].delegationId, 'forged');
		assert.ok(background[0].delegationId && background[0].delegationId !== 'long');
		assert.deepEqual(JSON.parse(String(receipt.content)), { id: background[0].delegationId, name: 'long', status: 'running', toolCalls: 2, edits: 1 });
		assert.equal(dependent.is_error, true);
		assert.equal(duplicate.is_error, true);
		assert.deepEqual(delegations.records.map(item => item.status), ['completed', 'blocked', 'blocked']);
		assert.equal(delegations.identity('long'), undefined);
	});

	test('pending prerequisites, unavailable scopes and task graph links do not start background jobs', async () => {
		const task = tasks.create('linked', 'foreground');
		const [missing, linked] = await run([launch('missing', { dependsOn: ['none'] }), launch('linked', { taskId: task.id })]);
		assert.equal(missing.is_error, true);
		assert.match(String(linked.content), /taskId/);
		assert.equal(task.status, 'pending');
		assert.equal(task.owner, undefined);
		assert.equal((await run([launch('unbound')], executor({ unbound: true })))[0].is_error, true);
		assert.equal((await run([launch('nested')], executor({ delegate: 'Plan' })))[0].is_error, true);
		assert.equal((await executor().executeCall('Agent', launch('direct').input)).outcome, 'denied');
		assert.equal(background.length, 0);
		assert.equal(foreground.length, 0);
	});

	test('a failed start remains a failed foreground dispatch, without a fake receipt', async () => {
		tools.start = () => { throw new Error('offline'); };
		const [result] = await run([launch('failure')]);
		assert.equal(result.is_error, true);
		assert.deepEqual(delegations.records.map(item => item.status), ['error']);
	});

	test('a launch never delivers a receipt from a different parent request', async () => {
		tools.start = config => ({ ...task, id: config.delegationId!, requestId: 'other', text: 'private answer' });
		const [result] = await run([launch('wrong')]);
		assert.equal(result.is_error, true);
		assert.doesNotMatch(String(result.content), /private answer/);
		assert.deepEqual(delegations.records.map(item => item.status), ['denied']);
	});

	test('get, wait and stop return only model-safe fields, including across requests in the same session', async () => {
		const dispatch = executor();
		for (const action of ['get', 'wait', 'stop']) {
			const result = await dispatch.executeCall('BackgroundTask', { action, id: task.id, ...(action === 'wait' && { timeoutMs: 10 }) });
			assert.equal(result.outcome, 'success');
			assert.deepEqual(JSON.parse(result.text), { id: task.id, name: task.name, status: 'waiting', toolCalls: 2, edits: 1 });
		}
		assert.deepEqual(queries, [[task.id, 'get', undefined], [task.id, 'wait', 10], [task.id, 'stop', undefined]]);
		tools.query = async () => ({ ...task, requestId: 'earlier', status: 'completed', text: 'answer' });
		const result = await dispatch.executeCall('BackgroundTask', { action: 'get', id: task.id });
		assert.equal(JSON.parse(result.text).text, 'answer');
		assert.doesNotMatch(result.text, /private|earlier|decision/);
	});

	test('model actions cannot provide an owner, accept approval, restart, or bypass the original session', async () => {
		const dispatch = executor();
		for (const input of [
			{ action: 'approve' }, { action: 'restart' }, { action: 'get', sessionId: 'other' },
			{ action: 'stop', id: '' }, { action: 'stop', timeoutMs: 10 }, { action: 'wait', timeoutMs: -1 }, { action: 'wait', timeoutMs: 0.5 },
		]) {
			assert.equal((await dispatch.executeCall('BackgroundTask', { id: task.id, ...input })).outcome, 'error');
		}
		const query = { action: 'stop', id: task.id };
		assert.equal((await executor({ delegate: 'Plan' }).executeCall('BackgroundTask', query)).outcome, 'denied');
		assert.equal((await executor({ unbound: true }).executeCall('BackgroundTask', query)).outcome, 'denied');
		assert.equal(queries.length, 0);
		for (const wrong of [{ ...task, sessionId: 'other' }, { ...task, id: 'other' }]) {
			tools.query = async () => wrong;
			const result = await dispatch.executeCall('BackgroundTask', { action: 'get', id: task.id });
			assert.equal(result.outcome, 'denied');
			assert.doesNotMatch(result.text, /private/);
		}
	});

	test('the host enforces tool permissions before dispatch, and rechecks access after waiting', async () => {
		configuration.setValue(toolPermissionsSetting, { Agent: 'confirm', BackgroundTask: 'confirm' });
		allow = false;
		const dispatch = executor();
		assert.equal((await run([launch('blocked')], dispatch))[0].is_error, true);
		assert.equal((await dispatch.executeCall('BackgroundTask', { action: 'stop', id: task.id })).outcome, 'denied');
		assert.deepEqual(decisions, ['Agent', 'BackgroundTask']);
		assert.equal(background.length + queries.length, 0);
		configuration.setValue(toolPermissionsSetting, {});
		const taskState = new DeferredPromise<BackgroundTask>();
		tools.query = () => taskState.p;
		const pending = dispatch.executeCall('BackgroundTask', { id: task.id, action: 'wait' });
		configuration.setValue(toolPermissionsSetting, { BackgroundTask: 'deny' });
		await taskState.complete({ ...task, text: 'private answer' });
		const result = await pending;
		assert.equal(result.outcome, 'denied');
		assert.doesNotMatch(result.text, /private/);
	});
});
