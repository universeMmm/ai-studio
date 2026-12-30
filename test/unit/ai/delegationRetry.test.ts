/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Event } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AgentRunOptions } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { DelegationRetry } from '../../../src/vs/platform/ai/common/delegation.js';
import type { TurnProject } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { createAgentDeps, createTestAgent, MockAIModelService, MockFileService } from './helpers/testMocks.js';

const sessionId = 'delegation-session';
const requestId = 'original-request';

function fixture() {
	const files = new MockFileService();
	const model = new MockAIModelService();
	const deps = createAgentDeps({ fileService: files, aiModelService: model });
	const agent = createTestAgent(deps);
	const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
	const written = URI.joinPath(root, 'created.ts');
	const project: TurnProject = {
		root, target: URI.joinPath(root, 'source.ts'), trusted: true, restrictRoot: true,
		config: { version: 1, disabledTools: ['web_fetch'] },
	};
	const requests: { name: string; tools: string[] }[] = [];
	const seen = new Set<string>();
	const jobs = [
		{ name: 'ok', subagent_type: 'Explore' },
		{ name: 'research', subagent_type: 'Explore' },
		{ name: 'design', subagent_type: 'Plan', dependsOn: ['ok'] },
		{ name: 'writer', subagent_type: 'general-purpose' },
	];
	model.streamChat = (messages, tools, _options, cb) => {
		const child = jobs.find(job => messages.some(m => m.role === 'user' && m.content === 'inspect ' + job.name));
		const name = child?.name ?? 'parent';
		const first = !seen.has(name);
		seen.add(name);
		requests.push({ name, tools: tools.map(t => t.name) });
		if (!child && first) {
			for (const job of jobs) {
				cb.onToolUse('Agent', { ...job, description: job.name, prompt: 'inspect ' + job.name }, 'call-' + job.name);
			}
			cb.onDone('tool_use');
		} else if (name === 'writer' && first) {
			// A parent retry must never repeat a write committed before the child failed.
			cb.onToolUse('write_file', { path: 'created.ts', content: 'committed' }, 'create');
			cb.onDone('tool_use');
		} else if (name === 'writer' || child && first && name !== 'ok') {
			cb.onError(new Error('failure in ' + name));
		} else {
			cb.onToken('answer from ' + name);
			cb.onDone('end_turn');
		}
		return new AbortController();
	};
	const handle = (name: string): DelegationRetry => {
		const row = agent.delegations.find(item => item.name === name && item.requestId === requestId);
		assert.ok(row);
		return { id: row.id, sourceRequestId: requestId };
	};
	let sequence = 0;
	return {
		agent, files, model, project, requests, handle, deps, written,
		async start() {
			await files.createFolder(root);
			await agent.run('delegate all', { sessionId, requestId, project });
			assert.deepEqual(agent.delegations.map(row => [row.name, row.status, row.retryable]), [
				['ok', 'completed', false], ['research', 'error', true], ['design', 'error', true], ['writer', 'error', false],
			]);
			assert.equal((await files.readFile(written)).value.toString(), 'committed');
			requests.length = 0;
		},
		retry(delegationRetry: DelegationRetry, overrides: AgentRunOptions = {}) {
			return agent.run('retry one child', { sessionId, requestId: 'retry-' + ++sequence, project, delegationRetry, ...overrides });
		},
		dispose() { agent.dispose(); files.dispose(); },
	};
}

suite('Targeted retry through the parent agent', () => {
	let f: ReturnType<typeof fixture>;
	setup(async () => { f = fixture(); await f.start(); });
	teardown(() => f.dispose());

	test('only the failed research request runs, preserving successful siblings, committed edits and their original results', async () => {
		const { agent, files, requests, project, written, handle, retry } = f;
		const source = handle('research');
		const results = agent.delegations.map(row => [row.id, row.status, row.text]);
		assert.deepEqual(agent.delegationRetryTarget(sessionId, source), { root: project.root, target: project.target });
		assert.equal(agent.delegationRetryTarget(sessionId, handle('ok')), undefined);
		assert.equal(agent.delegationRetryTarget(sessionId, handle('writer')), undefined);
		await assert.rejects(retry(handle('ok')), /无法单独重试/);
		await assert.rejects(retry(handle('writer')), /无法单独重试/);
		await retry(source);
		assert.deepEqual(requests.map(r => r.name), ['research']);
		assert.deepEqual(agent.delegations.slice(0, results.length).map(row => [row.id, row.status, row.text]), results);
		const last = agent.delegations.at(-1)!;
		assert.notEqual(last.id, source.id);
		assert.notEqual(last.requestId, source.sourceRequestId);
		assert.equal(last.retryOf, source.id);
		assert.equal(last.text, 'answer from research');
		assert.equal(last.status, 'completed');
		assert.equal(last.retryable, false);
		assert.equal(agent.delegationRetryTarget(sessionId, source), undefined);
		await assert.rejects(retry(source), /无法单独重试/);
		assert.equal(requests.length, 1);
		assert.equal((await files.readFile(written)).value.toString(), 'committed');
	});

	test('a second retry keeps all prior project limits and does not re-run a successful prerequisite', async () => {
		const { handle, retry, project, requests, agent } = f;
		await retry(handle('research'), { project: { ...project, config: { version: 1, disabledTools: ['search_content'] } } });
		const plan = handle('design');
		await retry(plan, { project: { ...project, config: { version: 1, disabledTools: ['web_search'] } } });
		assert.deepEqual(requests.map(r => r.name), ['research', 'design']);
		assert.equal(agent.delegations.at(-1)?.retryOf, plan.id);
		assert.equal(agent.delegations.at(-1)?.status, 'completed');
		for (const request of requests) {
			assert.ok(request.tools.includes('read_file'));
			assert.ok(!request.tools.includes('write_file') && !request.tools.includes('run_command'));
			assert.ok(!request.tools.includes('web_fetch') && !request.tools.includes('search_content'));
		}
		assert.ok(!requests[1].tools.includes('web_search'));
		assert.ok(requests[0].tools.includes('web_search'));
	});

	test('a handle cannot be moved to another parent, model, endpoint, project, target or workspace', async () => {
		const { project, handle, retry, agent, requests, model, deps } = f;
		const source = handle('design');
		assert.equal(agent.delegationRetryTarget('different', source), undefined);
		assert.equal(agent.delegationRetryTarget(sessionId, { ...source, sourceRequestId: 'different' }), undefined);
		await assert.rejects(retry({ ...source, id: 'different' }), /无法单独重试/);
		await assert.rejects(retry({ ...source, sourceRequestId: 'different' }), /无法单独重试/);
		for (const changed of [
			{ sessionId: 'different' }, { readOnly: true }, { project: { ...project, trusted: false } },
			{ project: { ...project, root: URI.file('/other') } }, { project: { ...project, restrictRoot: false } },
			{ project: { ...project, target: URI.joinPath(project.root!, 'other.ts') } },
		]) {
			await assert.rejects(retry(source, changed), /无法单独重试/);
		}
		const previous = model.currentModelId;
		model.currentModelId = 'new-model';
		await assert.rejects(retry(source), /无法单独重试/);
		model.currentModelId = previous;
		await deps.configurationService.updateValue('ai.apiBase', 'https://other.invalid/v1');
		await assert.rejects(retry(source), /无法单独重试/);
		await deps.configurationService.updateValue('ai.apiBase', '');
		const workspace = deps.workspaceContextService.getWorkspace();
		deps.workspaceContextService.getWorkspace = () => ({ ...workspace, folders: [] });
		await assert.rejects(retry(source), /无法单独重试/);
		assert.equal(requests.length, 0);
		assert.equal(agent.delegations.length, 4);
		assert.equal(agent.isRunning, false);
	});

	for (const policy of ['project', 'user', 'declined confirmation']) {
		test('checks the current Agent rule before retrying under ' + policy, async () => {
			const { agent, project, handle, retry, requests, deps } = f;
			const questions: string[] = [];
			agent.onDidAskQuestion(q => {
				questions.push(q.toolConfirmation?.name ?? '');
				agent.answerQuestion('', q.requestId);
			});
			const source = handle('research');
			if (policy === 'project') {
				await retry(source, { project: { ...project, config: { version: 1, disabledTools: ['Agent'] } } });
			} else {
				await deps.configurationService.updateValue(toolPermissionsSetting, { Agent: policy === 'user' ? 'deny' : 'confirm' });
				await retry(source);
			}
			assert.deepEqual(questions, policy === 'declined confirmation' ? ['Agent'] : []);
			assert.equal(requests.length, 0);
			assert.equal(agent.delegations.at(-1)?.retryOf, source.id);
			assert.equal(agent.delegations.at(-1)?.status, 'denied');
			assert.equal(agent.status, 'error');
		});
	}

	test('approval is bound to a single retry and a changed rule supersedes an outstanding confirmation', async () => {
		const { agent, deps, handle, requests, retry } = f;
		await deps.configurationService.updateValue(toolPermissionsSetting, { Agent: 'confirm' });
		const ask = async (name: string) => {
			const question = Event.toPromise(agent.onDidAskQuestion);
			const run = retry(handle(name));
			const prompt = await Promise.race([question, run.then(() => assert.fail('retry ended without confirmation'))]);
			assert.equal(prompt.toolConfirmation?.name, 'Agent');
			assert.equal(JSON.parse(prompt.toolConfirmation.detail).name, name);
			return { id: prompt.requestId, run };
		};
		const first = await ask('research');
		assert.equal(requests.length, 0);
		agent.answerQuestion('allow-once', first.id);
		await first.run;
		assert.deepEqual(requests.map(row => row.name), ['research']);
		const second = await ask('design');
		assert.notEqual(first.id, second.id);
		agent.answerQuestion('allow-once', first.id);
		await deps.configurationService.updateValue(toolPermissionsSetting, { Agent: 'deny' });
		agent.answerQuestion('allow-once', second.id);
		await second.run;
		assert.deepEqual(requests.map(row => row.name), ['research']);
		assert.equal(agent.delegations.at(-1)?.status, 'denied');
	});
});
