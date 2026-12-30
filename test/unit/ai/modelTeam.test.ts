/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import { type AgentRunOptions } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { AIStreamCallbacks } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { currentTeamBinding, teamAssignments, teamCatalog, teamRequest, validateTeam } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { planTeamTurn } from '../../../src/vs/platform/ai/common/teamTurn.js';
import { createAgentDeps, createTestAgent, MockAIModelService, MockFileService } from './helpers/testMocks.js';

const roles = ['后端', '前端', '测试', '文档'];
const groups = roles.map((role, i) => ({
	vendor: 'ai-studio', name: 'saved-' + i, settings: {
		['saved-' + i]: { modelId: 'same-id', apiType: i % 2 ? 'anthropic' : 'openai', endpoint: 'https://team' + i + '.invalid/v1?org=test', contextWindowTokens: 16384 + i },
	},
}));

function fixture() {
	const files = new MockFileService();
	const model = new MockAIModelService();
	const deps = createAgentDeps({ fileService: files, aiModelService: model });
	const agent = createTestAgent(deps);
	const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
	const catalog = teamCatalog(groups);
	const members = catalog.models.map((item, i) => ({ role: roles[i], model: item.id }));
	const grant = new AbortController();
	const team = catalog.bind(members, grant.signal, () => true);
	const run = (sourceUserMessage = '团队：完成登录功能', options?: AgentRunOptions) => agent.run(sourceUserMessage, {
		team, sessionId: 's', requestId: 'r', sourceUserMessage, project: { root, trusted: true, restrictRoot: true,
			config: { version: 1, disabledTools: ['web_fetch'] } }, ...options,
	});
	return { files, agent, model, root, grant, catalog, members, team, run };
}

function reply(cb: AIStreamCallbacks, text: string) {
	cb.onToken(text);
	cb.onDone('end_turn');
}

suite('Cross-provider workspace collaboration', () => {
	let f: ReturnType<typeof fixture>;
	setup(async () => {
		f = fixture();
		await f.files.createFolder(f.root);
	});
	teardown(() => {
		f.agent.dispose();
		f.files.dispose();
	});

	async function shared(source = '让 saved-0 和 saved-1 一起实现登录限流') {
		const unexpected = () => assert.fail('shared task should not resolve a preset or ask for members');
		const plan = await planTeamTurn(source, f.catalog.models, unexpected, unexpected);
		assert.ok(plan?.members && plan.coordination && !plan.pipeline);
		const team = f.catalog.bind(plan.members, f.grant.signal, () => true, 'shared', true);
		const visible: string[] = [];
		return { source, team, visible, options: { team, teamCoordination: plan.coordination, onTextDelta: (value: string) => visible.push(value) } };
	}

	function delegate(cb: AIStreamCallbacks, index: number, name: string, dependsOn: string[] = []) {
		cb.onToolUse('Agent', { member: '成员 ' + index, name, description: 'work ' + name, prompt: 'do ' + name, subagent_type: 'general-purpose', dependsOn }, 'id-' + name);
	}

	test('a jointly named request cannot use a different member, task, preset, mode, or re-ordered grant', async () => {
		const { source, team, options } = await shared('团队：saved-0 和 saved-1 一起实现登录限流');
		let calls = 0;
		f.model.streamChat = () => { calls++; throw new Error('unexpected dispatch'); };
		for (const extra of [
			{ team: [...team].reverse() }, { team: f.team }, { team: undefined }, { teamCoordination: '做其他工作' },
			{ teamCoordination: undefined }, { teamPipeline: '[成员 1] 写接口' }, { systemInitiated: true }, { readOnly: true },
		]) {
			await assert.rejects(f.run(source, { ...options, ...extra }), /无法启动|重新点名/);
		}
		await assert.rejects(f.run('普通聊天', options), /无法启动/);
		assert.equal(calls, 0);
	});

	test('the coordinator can fill an omitted assignment once without replaying anyone or streaming a premature claim', async () => {
		const { source, team, options, visible } = await shared();
		const parents: { prompt: string; roles: string[]; tools: string[] }[] = [];
		const workers: string[] = [];
		f.model.streamChat = (messages, tools, request, cb) => {
			if (request.teamModel) {
				const index = team.findIndex(member => member.route === request.teamModel);
				workers.push(team[index].label.model);
				if (index === 1) { assert.match(JSON.stringify(messages), /api-ready/); }
				reply(cb, index ? 'checked' : 'api-ready');
			} else {
				const schema = tools.find(tool => tool.name === 'Agent')?.input_schema;
				assert.ok(!schema || schema.required.filter(key => key === 'member').length === 1);
				parents.push({ prompt: JSON.stringify(messages), tools: tools.map(tool => tool.name), roles: schema?.properties.member.enum ?? [] });
				switch (parents.length) {
					case 1: cb.onToken('premature'); delegate(cb, 1, 'api'); cb.onDone('tool_use'); break;
					case 2: reply(cb, 'false-success'); break;
					case 3: delegate(cb, 2, 'check', ['api']); cb.onDone('tool_use'); break;
					default: reply(cb, 'final-summary');
				}
			}
			return new AbortController();
		};
		await f.run(source, options);
		assert.deepEqual(workers, ['saved-0', 'saved-1']);
		assert.deepEqual(parents.map(p => p.roles), [['成员 1', '成员 2'], ['成员 2'], ['成员 2'], []]);
		assert.ok(parents.every(p => p.tools.every(name => name === 'Agent' || name === 'SendMessage')));
		assert.match(parents[2].prompt, /unassigned roles/);
		assert.doesNotMatch(JSON.stringify(parents), /premature|false-success|team0\.invalid|saved-2/);
		assert.equal(visible.join(''), 'final-summary');
		assert.equal(f.agent.lastResult?.status, 'success');
		assert.equal(f.agent.lastResult?.finalMessage, 'final-summary');
	});

	for (const scenario of ['none', 'one', 'repeat', 'failed', 'substitute']) {
		test('authoritative team outcome with incomplete coordination: ' + scenario, async () => {
			const { source, options, visible } = await shared('[@saved-0] [@saved-1] 一起实现登录限流');
			let workers = 0, parent = 0;
			f.model.streamChat = (messages, tools, request, cb) => {
				if (request.teamModel) {
					workers++;
					if (scenario === 'failed') { cb.onError(new Error('offline')); }
					else { reply(cb, 'first-report'); }
				} else if (++parent === 1 && scenario !== 'none') {
					if (scenario === 'substitute') {
						cb.onToolUse('write_file', { path: 'not-allowed.ts', content: 'substitute' }, 'write');
					} else {
						delegate(cb, 1, 'first');
						if (scenario === 'repeat') { delegate(cb, 1, 'duplicate'); }
						if (scenario === 'failed') { delegate(cb, 2, 'blocked', ['first']); }
					}
					cb.onDone('tool_use');
				} else { reply(cb, 'false-success'); }
				return new AbortController();
			};
			await f.run(source, options);
			const partial = scenario === 'one' || scenario === 'repeat';
			assert.equal(workers, partial || scenario === 'failed' ? 1 : 0);
			assert.equal(f.agent.lastResult?.status, partial ? 'partial' : 'failed');
			assert.match(f.agent.lastResult?.finalMessage ?? '', scenario === 'failed' ? /成员 2（saved-1） .*未启动/ : /成员 2（saved-1） 未分配任务/);
			assert.equal(await f.files.exists(URI.joinPath(f.root, 'not-allowed.ts')), false);
			assert.deepEqual(visible, []);
			assert.doesNotMatch(JSON.stringify(f.agent.steps), /false-success/);
			if (scenario === 'failed') { assert.deepEqual(f.agent.delegations.map(row => row.status), ['error', 'blocked']); }
			if (scenario === 'none') { assert.equal(parent, 2); }
		});
	}

	test('accepts only explicit foreground requests, validates all names before work and rejects replay or revoked bindings', async () => {
		assert.equal(teamRequest('普通问题\n团队：不要启用'), undefined);
		assert.equal(teamRequest(' 团队: 测试 '), '测试');
		assert.equal(teamAssignments(f.team, '分析需求'), undefined);
		for (const invalid of ['[后端] 开发\n[前端]   ', '[后端] 一\n[后端] 二', '[文档] 说明\n[未配置] 测试', '[测试] ok\nunknown']) {
			assert.throws(() => teamAssignments(f.team, invalid));
		}
		for (const options of [{ readOnly: true }, { systemInitiated: true }, { project: undefined }, { sessionId: undefined }]) {
			await assert.rejects(f.run(undefined, options), /无法启动/);
		}
		await assert.rejects(f.run('普通会话'), /无法启动/);
		f.grant.abort();
		await assert.rejects(f.run(), /无法启动/);
		assert.deepEqual(f.agent.delegations, []);
	});

	test('resolves only exact saved configurations and keeps deployment details out of routes', () => {
		assert.throws(() => validateTeam([f.members[0], f.members[0]], f.catalog.models));
		for (const role of ['parent', ' ', '*', '后端\n助手', 'x'.repeat(25)]) {
			assert.throws(() => validateTeam([{ ...f.members[0], role }], f.catalog.models));
		}
		const changed = structuredClone(groups);
		changed[0].settings['saved-0'].endpoint += '&changed=true';
		assert.throws(() => validateTeam(f.members, teamCatalog(changed).models));
		assert.equal(teamCatalog([...groups, groups[0]]).models.length, 3);
		assert.equal(teamCatalog([{ ...groups[0], name: 'fake', vendor: 'other' }]).models.length, 0);
		assert.equal(currentTeamBinding({ ...f.team[0].route }), undefined);
		assert.doesNotMatch(JSON.stringify(f.team), /\.invalid|org=test/);
		assert.equal(currentTeamBinding(f.team[0].route)?.endpoint, 'https://team0.invalid/v1?org=test');
	});

	test('routes tools by role, commits a real in-memory edit, and hands reports only to named dependants', async () => {
		const seen: { role?: string; prompt: string; window?: number; tools: string[] }[] = [];
		f.model.streamChat = (messages, tools, options, cb) => {
			const role = f.team.find(item => item.route === options.teamModel)?.label.role;
			const first = !seen.some(row => row.role === role);
			seen.push({ role, prompt: JSON.stringify(messages), window: options.maxContextTokens, tools: tools.map(t => t.name) });
			if (!role && first) {
				const tool = tools.find(t => t.name === 'Agent');
				assert.deepEqual(tool?.input_schema.properties.member.enum, roles);
				assert.ok(tool?.input_schema.required.includes('member'));
				assert.doesNotMatch(JSON.stringify([tools, messages]), /saved-|\.invalid/);
				for (const [i, member] of roles.entries()) {
					const dependsOn = i === 2 ? ['job0'] : i === 3 ? ['job1', 'job2'] : [];
					cb.onToolUse('Agent', { name: 'job' + i, description: member, member, prompt: 'work-' + i, dependsOn,
						subagent_type: i === 2 ? 'verification' : 'general-purpose' }, 'call' + i);
				}
				cb.onDone('tool_use');
			} else if (role === '后端' && first) {
				cb.onToolUse('write_file', { path: 'handler.ts', content: 'export const result = 1;' }, 'write');
				cb.onDone('tool_use');
			} else {
				reply(cb, role ? 'report-' + role : '汇总');
			}
			return new AbortController();
		};
		await f.run();
		assert.deepEqual(seen.map(item => item.role), [undefined, '后端', '后端', '前端', '测试', '文档', undefined]);
		assert.equal((await f.files.readFile(URI.joinPath(f.root, 'handler.ts'))).value.toString(), 'export const result = 1;');
		assert.deepEqual(f.agent.delegations.map(row => [row.member?.role, row.member?.model, row.status]), roles.map((role, i) => [role, 'saved-' + i, 'completed']));
		assert.equal(seen[4].window, 16386);
		assert.ok(!seen[4].tools.includes('write_file') && seen[4].tools.includes('run_command'));
		assert.ok(seen.slice(1, -1).every(row => !row.tools.includes('web_fetch') && !row.tools.includes('Agent')));
		assert.doesNotMatch(seen[3].prompt, /report-/);
		assert.match(seen[4].prompt, /report-后端/);
		assert.doesNotMatch(seen[4].prompt, /report-前端|export const/);
		assert.match(seen[5].prompt, /report-前端/);
		assert.match(seen[5].prompt, /report-测试/);
		assert.doesNotMatch(seen[5].prompt, /report-后端/);
		for (const role of roles) { assert.ok(seen.at(-1)?.prompt.includes('report-' + role)); }
	});

	test('two live members exchange addressed text once and cannot broadcast or spoof their sender', async () => {
		let waiting: AIStreamCallbacks | undefined;
		let sent = false;
		let planned = false;
		let sentResults = '';
		let received = '';
		f.model.streamChat = (messages, tools, options, cb) => {
			if (!options.teamModel && !planned) {
				planned = true;
				for (const member of ['前端', '后端']) {
					cb.onToolUse('Agent', { member, name: member, description: member, prompt: member, subagent_type: 'Explore' }, member);
				}
				cb.onDone('tool_use');
			} else if (options.teamModel === f.team[1].route && !sent) {
				waiting = cb;
			} else if (options.teamModel === f.team[0].route && !sent) {
				sent = true;
				assert.ok(tools.some(tool => tool.name === 'SendMessage'));
				for (const [i, to] of ['前端', '前端', '*', '后端'].entries()) {
					cb.onToolUse('SendMessage', { from: 'spoof', to, messageId: 'stable', message: 'contract-v3' }, 'msg' + i);
				}
				cb.onDone('tool_use');
			} else if (options.teamModel === f.team[0].route) {
				sentResults = JSON.stringify(messages.at(-1));
				reply(waiting!, 'initial');
				reply(cb, 'sent');
			} else {
				if (options.teamModel) { received = JSON.stringify(messages); }
				reply(cb, 'done');
			}
			return new AbortController();
		};
		await f.run();
		assert.match(sentResults, /already sent/);
		assert.match(sentResults, /只能向/);
		assert.match(received, /Message from 后端/);
		assert.doesNotMatch(received, /spoof/);
		assert.deepEqual(f.agent.delegations.map(row => [row.status, row.messages]), [['completed', 1], ['completed', 0]]);
	});

	test('manual assignment preserves prior work, blocks downstream requests on failure and disallows silent fallback', async () => {
		const seen: (string | undefined)[] = [];
		f.model.streamChat = (messages, tools, options, cb) => {
			const role = f.team.find(item => item.route === options.teamModel)?.label.role;
			seen.push(role);
			if (role === '前端') { cb.onError(new Error('member failed')); }
			else { reply(cb, 'summary'); }
			return new AbortController();
		};
		await f.run('团队：\n[后端] 修改接口\n[前端] 联调\n[测试] 测试\n[文档] 写文档');
		assert.deepEqual(seen, ['后端', '前端', undefined]);
		assert.deepEqual(f.agent.delegations.map(row => row.status), ['completed', 'error', 'blocked', 'blocked']);
		assert.deepEqual(f.agent.delegations.map(row => row.retryable), [false, true, false, false]);
		const failed = { id: f.agent.delegations[1].id, sourceRequestId: 'r' };
		assert.equal(f.agent.delegationRetryTarget('s', failed)?.member?.role, '前端');
		assert.equal(f.agent.delegationRetryTarget('s', failed)?.assignment, undefined);
		assert.equal(f.agent.delegationRetryTarget('s', failed, f.team), undefined);
	});

	test('a named team request executes only its exact ordered tasks and leaves the coordinator a summary', async () => {
		const source = '团队：saved-1 写后端，saved-0 写测试';
		const plan = await planTeamTurn(source, f.catalog.models, () => true, async () => assert.fail('unexpected picker'));
		const team = f.catalog.bind(plan!.members!, f.grant.signal, () => true, 'workspace', true);
		const teamPipeline = plan!.pipeline!;
		const seen: string[] = [];
		f.model.streamChat = (messages, tools, options, cb) => {
			seen.push(team.find(item => item.route === options.teamModel)?.label.model ?? 'summary');
			reply(cb, 'ok');
			return new AbortController();
		};
		await assert.rejects(f.run('团队：请检查登录流程', { team, teamPipeline }), /无法启动/);
		await assert.rejects(f.run(source, { team: [...team].reverse(), teamPipeline }), /无法启动/);
		await assert.rejects(f.run(source, { team, teamPipeline: teamPipeline.replace('写测试', '删除文件') }), /无法启动/);
		assert.deepEqual(seen, []);
		await f.run(source, { team, teamPipeline });
		assert.deepEqual(seen, ['saved-1', 'saved-0', 'summary']);
	});

	test('a plain-language assignment uses no preset and recovers one item at a time without repeating successful work', async () => {
		const source = '让 saved-0 做后端，saved-1 做前端，saved-2 做测试，saved-3 写文档';
		const plan = await planTeamTurn(source, f.catalog.models, () => false, async () => assert.fail('unique models need no picker'));
		assert.deepEqual(plan?.members, f.members);
		const bind = (members = plan!.members!, catalog = f.catalog, scope = 'original') =>
			catalog.bind(members, new AbortController().signal, () => true, scope, true);
		const team = f.catalog.bind(f.members, f.grant.signal, () => true, 'original', true);
		const seen: string[] = [];
		const prompts: string[] = [];
		f.model.streamChat = (messages, tools, options, cb) => {
			const endpoint = options.teamModel && currentTeamBinding(options.teamModel)?.endpoint;
			seen.push(endpoint ?? 'coordinator');
			prompts.push(JSON.stringify(messages));
			if (seen.length === 2) { cb.onError(new Error('offline')); }
			else { reply(cb, 'result-' + seen.length); }
			return new AbortController();
		};
		await assert.rejects(f.run('普通消息', { team, teamPipeline: plan?.pipeline }), /无法启动/);
		await assert.rejects(f.run(source, { team: f.team, teamPipeline: plan?.pipeline }), /无法启动/);
		await assert.rejects(f.run(source, { team, teamPipeline: plan?.pipeline, systemInitiated: true }), /无法启动/);
		await f.run(source, { team, teamPipeline: plan?.pipeline });
		f.grant.abort();
		assert.deepEqual(seen, ['https://team0.invalid/v1?org=test', 'https://team1.invalid/v1?org=test', 'coordinator']);
		assert.deepEqual(f.agent.delegations.map(row => row.status), ['completed', 'error', 'blocked', 'blocked']);
		const retry = (index: number) => ({ sourceRequestId: 'r', id: f.agent.delegations[index].id });
		assert.equal(f.agent.delegationRetryTarget('s', retry(2)), undefined);
		assert.equal(f.agent.delegationRetryTarget('s', retry(1), bind([f.members[0]])), undefined);
		assert.equal(f.agent.delegationRetryTarget('s', retry(1), bind([f.members[1]], f.catalog, 'another')), undefined);
		const changed = structuredClone(groups);
		changed[1].settings['saved-1'].endpoint += '&changed=true';
		const other = teamCatalog(changed);
		const replaced = bind([{ role: '前端', model: other.models[1].id }], other);
		assert.equal(f.agent.delegationRetryTarget('s', retry(1), replaced), undefined);
		await assert.rejects(f.run('retry', { requestId: 'bad', team: replaced, delegationRetry: retry(1), systemInitiated: true }), /已变化/);
		for (const i of [1, 2, 3]) {
			const delegationRetry = retry(i);
			const target = f.agent.delegationRetryTarget('s', delegationRetry);
			assert.deepEqual(target?.assignment, f.members[i]);
			assert.deepEqual(target?.sourceRequests, ['r', ...Array.from({ length: i - 1 }, (_, j) => 'again' + (j + 1))]);
			assert.deepEqual(f.agent.delegations.filter(item => item.retryable).map(item => item.id), [delegationRetry.id]);
			const fresh = bind([target!.assignment!]);
			assert.ok(f.agent.delegationRetryTarget('s', delegationRetry, fresh));
			await f.run('继续任务', { requestId: 'again' + i, delegationRetry, team: fresh, systemInitiated: true });
			assert.equal(f.agent.delegations.at(-1)?.status, 'completed', f.agent.delegations.at(-1)?.text);
			assert.equal(f.agent.delegationRetryTarget('s', delegationRetry), undefined);
			assert.equal(seen.length, 3 + i);
			assert.equal(seen.at(-1), 'https://team' + i + '.invalid/v1?org=test');
			assert.match(prompts.at(-1)!, /result-1/);
			assert.doesNotMatch(prompts.at(-1)!, /offline|result-3/);
		}
		assert.match(prompts.at(-1)!, /result-4/);
		assert.match(prompts.at(-1)!, /result-5/);
		assert.ok(f.agent.delegations.every(row => !row.retryable));
		assert.doesNotMatch(JSON.stringify(f.agent.delegations), /\.invalid|org=test/);
	});

	test('ordinary chat cannot select a team by tool argument and still supports normal delegation', async () => {
		let requests = 0;
		f.model.streamChat = (messages, tools, options, cb) => {
			assert.equal(options.teamModel, undefined);
			if (++requests === 1) {
				assert.equal(tools.find(t => t.name === 'Agent')?.input_schema.properties.member, undefined);
				cb.onToolUse('Agent', { member: '后端', name: 'fake', description: 'work', prompt: 'work' }, 'forged');
				cb.onToolUse('Agent', { name: 'normal', description: 'work', prompt: 'work' }, 'normal');
				cb.onDone('tool_use');
			} else { reply(cb, 'normal'); }
			return new AbortController();
		};
		await f.run('普通问题', { team: undefined });
		assert.equal(requests, 3);
		assert.deepEqual(f.agent.delegations.map(row => row.status), ['denied', 'completed']);
	});

	test('revocation stops active and queued members without leaking a task to the main model', async () => {
		const started = Promise.withResolvers<void>();
		const child = new AbortController();
		let calls = 0;
		let summaries = 0;
		f.model.streamChat = (_messages, _tools, options, cb) => {
			if (options.teamModel) { calls++; started.resolve(); return child; }
			summaries++;
			reply(cb, 'stopped');
			return new AbortController();
		};
		const work = f.run('团队：\n[后端] 实现\n[测试] 检查');
		await started.promise;
		f.grant.abort();
		await work;
		assert.equal(child.signal.aborted, true);
		assert.equal(calls, 1);
		assert.equal(summaries, 0);
		assert.deepEqual(f.agent.delegations.map(row => row.status), ['aborted']);
	});

	test('revoking the team while the coordinator is streaming also aborts the parent', async () => {
		const started = Promise.withResolvers<void>();
		const parent = new AbortController();
		f.model.streamChat = () => { started.resolve(); return parent; };
		const work = f.run();
		await started.promise;
		f.grant.abort();
		await work;
		assert.ok(parent.signal.aborted);
		assert.equal(f.agent.status, 'stopped');
		assert.deepEqual(f.agent.delegations, []);
	});
});
