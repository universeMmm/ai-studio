/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AIStreamCallbacks, AITool, SubAgentType } from '../../../src/vs/platform/ai/common/aiTypes.js';
import type { DelegationRecord } from '../../../src/vs/platform/ai/common/delegation.js';
import { currentTeamBinding, teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { memberTaskFailure } from '../../../src/vs/platform/ai/common/teamCoordination.js';
import { planTeamTurn } from '../../../src/vs/platform/ai/common/teamTurn.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { createAgentDeps, createTestAgent, MockFileService, testFileEdits } from './helpers/testMocks.js';

const rule = '保留原有登录接口。';
const goal = '给登录接口加限流并补用例\n共同规则：' + rule;
const pipeline = 'Claude 负责实现接口，GPT 负责补充文档\n共同规则：' + rule;
const unexpected = () => assert.fail('session team must not need a picker or preset');
const falseClaim = '都已成功完成。';

async function fixture(source = goal) {
	const files = new MockFileService();
	const reviews: string[] = [];
	const decisions: boolean[] = [];
	const deps = createAgentDeps({ fileService: files, fileEdits: {
		...testFileEdits, review: async change => { reviews.push(change.uri.path); return decisions.shift() ?? false; },
	} });
	const agent = createTestAgent(deps);
	const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
	await files.createFolder(root);
	await deps.configurationService.updateValue(toolPermissionsSetting, { write_file: 'allow', edit_file: 'allow' });
	const catalog = teamCatalog(['Claude', 'GPT'].map((name, i) => ({
		vendor: 'ai-studio', name, settings: {
			[name]: { modelId: 'same', apiType: i ? 'openai' : 'anthropic', endpoint: 'https://team' + i + '.invalid/v1', contextWindowTokens: 16384 + i },
		},
	})));
	const grant = new AbortController();
	const turn = await planTeamTurn(source, catalog.models, unexpected, unexpected, { all: catalog.models, modeRoles: [] });
	assert.ok(turn?.members);
	const team = catalog.bind(turn.members, grant.signal, () => true, 'here', true, source);
	const visible: string[] = [];
	const run = () => agent.run(source, {
		team, teamPipeline: turn.pipeline, teamCoordination: turn.coordination, sessionId: 's', requestId: 'r',
		sourceUserMessage: source, project: { root, restrictRoot: true, trusted: true, config: { version: 1, disabledTools: ['web_fetch'] } },
		onTextDelta: text => visible.push(text),
	});
	const dispose = () => { grant.abort(); agent.dispose(); files.dispose(); };
	return { run, agent, team, grant, root, files, model: deps.aiModelService, reviews, decisions, visible, dispose, deps, catalog };
}

function reply(cb: AIStreamCallbacks, text: string) {
	cb.onToken(text);
	cb.onDone('end_turn');
}

function child(name: string, type: SubAgentType = 'Explore', extra?: Record<string, unknown>) {
	return { name, subagent_type: type, description: '检查 ' + name, prompt: 'private-' + name, ...extra };
}

function batch(cb: AIStreamCallbacks, ...jobs: Record<string, unknown>[]) {
	jobs.forEach((job, i) => cb.onToolUse('Agent', job, 'id-' + i));
	cb.onDone('tool_use');
}

function member(index = 1, type: SubAgentType = 'general-purpose') {
	return { ...child('task' + index, type), prompt: 'member-only-' + index, member: '成员 ' + index };
}

function names(tools: AITool[]) { return tools.map(tool => tool.name); }

suite('Private sub-agents in session team mode', () => {
	let f: Awaited<ReturnType<typeof fixture>>;
	teardown(() => f?.dispose());

	test('two providers with the same model ID share four slots and keep same-named private research separate', async () => {
		f = await fixture();
		const waiting: { cb: AIStreamCallbacks; report: string }[] = [];
		const requests: { model: number; prompt: string; tools: string[]; endpoint: string | undefined }[] = [];
		const parents: string[] = [];
		let summary = '';
		let planned = false;
		const started = new DeferredPromise<void>();
		const finish = () => { for (const { cb, report } of waiting.splice(0)) { reply(cb, report); } };
		f.model.streamChat = (messages, tools, options, cb) => {
			const i = f.team.findIndex(item => item.route === options.teamModel);
			if (!options.teamModel) {
				if (planned) { summary = JSON.stringify(messages); reply(cb, 'summary'); }
				else { planned = true; batch(cb, member(1, 'Explore'), member(2, 'Plan')); }
			} else if (names(tools).includes('Agent')) {
				if (messages.length === 2) { batch(cb, child('scan'), child('notes', 'Plan'), child('links')); }
				else { parents[i] = JSON.stringify(messages); reply(cb, 'public-' + i); }
			} else {
				const prompt = String(messages[1].content);
				requests.push({ model: i, prompt, tools: names(tools), endpoint: currentTeamBinding(options.teamModel)?.endpoint });
				waiting.push({ cb, report: 'secret-' + i + '-' + prompt.split('\n')[0] });
				if (waiting.length === 4) { void started.complete(); }
				else if (started.isSettled) { finish(); }
			}
			return new AbortController();
		};
		const run = f.run();
		await Promise.race([started.p, run]);
		assert.equal(waiting.length, 4, JSON.stringify(f.agent.delegations));
		assert.deepEqual(f.agent.delegations.map(row => row.children?.map(item => item.status)), [['running', 'running'], ['running', 'running']]);
		finish();
		await run;
		assert.equal(f.agent.lastResult?.status, 'success');
		assert.equal(requests.length, 6);
		for (const { model, prompt, tools, endpoint } of requests) {
			assert.equal(endpoint, 'https://team' + model + '.invalid/v1');
			assert.equal(prompt.split(rule).length, 2);
			assert.doesNotMatch(prompt, /member-only|secret-|补用例/);
			assert.ok(!tools.some(name => ['Agent', 'SendMessage', 'write_file', 'run_command', 'web_fetch'].includes(name)));
		}
		for (const [i, row] of f.agent.delegations.entries()) {
			assert.deepEqual(row.children?.map(task => [task.name, task.status]), ['scan', 'notes', 'links'].map(name => [name, 'completed']));
			assert.ok(row.children?.every(task => task.member?.model === row.member?.model && !task.retryable && !task.children && task.cwd === f.root.fsPath));
			assert.match(parents[i], new RegExp('secret-' + i + '-private-scan'));
			assert.doesNotMatch(parents[i], new RegExp('secret-' + (1 - i)));
			assert.match(summary, new RegExp('public-' + i));
		}
		assert.doesNotMatch(summary, /secret-/);
	});

	test('private dependencies use only the requested reports and do not bind to another member', async () => {
		f = await fixture(pipeline);
		const prompts: string[] = [];
		let handed = '';
		f.model.streamChat = (messages, tools, options, cb) => {
			if (!options.teamModel) { reply(cb, 'summary'); }
			else if (options.teamModel === f.team[1].route) { handed = String(messages[1].content); reply(cb, 'docs'); }
			else if (!names(tools).includes('Agent')) {
				prompts.push(String(messages[1].content));
				reply(cb, 'confidential-' + prompts.length);
			} else if (messages.length === 2) {
				batch(cb, child('A'), child('B'), child('C', 'Plan', { dependsOn: ['B'] }));
			} else { reply(cb, 'member-summary'); }
			return new AbortController();
		};
		await f.run();
		assert.equal(f.agent.lastResult?.status, 'success', JSON.stringify(f.agent.delegations));
		assert.equal(prompts.length, 3);
		assert.match(prompts[2], /confidential-2/);
		assert.doesNotMatch(prompts[2], /confidential-1/);
		assert.match(handed, /member-summary/);
		assert.doesNotMatch(handed, /confidential-/);
		assert.deepEqual(f.agent.delegations[0].children?.[2].dependsOn, ['B']);
	});

	test('declining a private edit blocks its dependent test, the next member, and any unverified success claim', async () => {
		f = await fixture(pipeline);
		const workers: string[] = [];
		f.model.streamChat = (messages, tools, options, cb) => {
			if (!options.teamModel) { reply(cb, falseClaim); }
			else if (names(tools).includes('Agent')) {
				if (messages.length === 2) {
					batch(cb, child('update', 'general-purpose'), child('check', 'verification', { dependsOn: ['update'] }));
				} else { reply(cb, falseClaim); }
			} else if (messages.length === 2) {
				workers.push(String(messages[1].content));
				cb.onToolUse('write_file', { path: 'app.ts', content: 'change' }, 'write');
				cb.onDone('tool_use');
			} else { reply(cb, falseClaim); }
			return new AbortController();
		};
		await f.run();
		const file = URI.joinPath(f.root, 'app.ts');
		assert.deepEqual(f.reviews, [file.path]);
		assert.equal(await f.files.exists(file), false);
		assert.equal(workers.length, 1);
		assert.deepEqual(f.agent.delegations.map(task => task.status), ['error', 'blocked']);
		const [first] = f.agent.delegations;
		assert.deepEqual(first.children?.map(task => task.status), ['error', 'blocked']);
		assert.match(first.teamToolFailure!, /子代理 1.*写入未获允许/);
		assert.equal(f.agent.lastResult?.status, 'failed');
		assert.deepEqual(f.visible, []);
		assert.ok(!JSON.stringify(f.agent.steps).includes(falseClaim));
	});

	test('member cannot override provider, permissions, addressing, isolation, ownership or lifetime', async () => {
		f = await fixture();
		const rejected = [
			{ member: '成员 2' }, { model: 'different' }, { endpoint: 'https://other.invalid' }, { mode: 'bypassPermissions' },
			{ isolation: 'worktree' }, { cwd: 'sibling' }, { run_in_background: true }, { taskId: 'active' }, { name: '*' },
			{ dependsOn: ['task1'] }, { dependsOn: [1] }, { prompt: '  ' }, { subagent_type: 'verification' }, { subagent_type: 'general-purpose' },
		];
		const requested: string[][] = [];
		let planned = false;
		let childCalls = 0;
		f.model.streamChat = (messages, tools, options, cb) => {
			if (!options.teamModel && !planned) { planned = true; batch(cb, member(1, 'Explore')); }
			else if (!options.teamModel) { reply(cb, falseClaim); }
			else if (!names(tools).includes('Agent')) { childCalls++; reply(cb, 'unexpected'); }
			else if (messages.length === 2) {
				const schema = tools.find(tool => tool.name === 'Agent')!.input_schema;
				requested.push(Object.keys(schema.properties).sort(), schema.properties.subagent_type.enum!);
				batch(cb, ...rejected.map((extra, i) => child('private' + i, 'Explore', extra)));
			} else { reply(cb, falseClaim); }
			return new AbortController();
		};
		await f.run();
		assert.deepEqual(requested, [['dependsOn', 'description', 'name', 'prompt', 'subagent_type'], ['Explore', 'Plan']]);
		assert.equal(childCalls, 0);
		const [row] = f.agent.delegations;
		assert.equal(row.children?.length, rejected.length);
		assert.ok(row.children.every(item => !item.member && !item.retryable && ['denied', 'error', 'blocked'].includes(item.status)));
		assert.equal(f.agent.lastResult?.status, 'failed');
	});

	for (const tool of ['Agent', 'SendMessage']) {
		test('private workers cannot issue ' + tool + ' or evade a verification parent’s tool limits', async () => {
			f = await fixture();
			let planned = false;
			const workers: string[][] = [];
			f.model.streamChat = (messages, tools, options, cb) => {
				if (!options.teamModel && !planned) { planned = true; batch(cb, member(1, 'verification')); }
				else if (!options.teamModel || messages.length > 2) { reply(cb, falseClaim); }
				else if (names(tools).includes('Agent')) { batch(cb, child('scan')); }
				else {
					workers.push(names(tools));
					cb.onToolUse(tool, tool === 'Agent' ? child('third') : { to: 'task1', summary: 'hidden', message: 'private' }, 'abuse');
					cb.onDone('tool_use');
				}
				return new AbortController();
			};
			await f.run();
			assert.equal(workers.length, 1);
			assert.ok(workers[0].includes('read_file'));
			assert.ok(!workers[0].some(name => ['run_command', 'write_file', 'web_search', 'search_pattern', 'Agent', 'SendMessage'].includes(name)));
			assert.equal(f.agent.delegations[0].messages, 0);
			assert.equal(f.agent.delegations[0].children?.[0].status, 'error');
			assert.match(f.agent.delegations[0].teamToolFailure!, /子代理不能继续委派/);
			assert.equal(f.agent.lastResult?.status, 'failed');
		});
	}

	test('name collisions stay local and a repeat cannot replace a completed report', async () => {
		f = await fixture();
		let count = 0;
		f.model.streamChat = (messages, tools, options, cb) => {
			if (!options.teamModel && count === 0) { batch(cb, member()); }
			else if (!options.teamModel || messages.length > 2) { reply(cb, falseClaim); }
			else if (names(tools).includes('Agent')) { batch(cb, child('research'), child('research')); }
			else { count++; reply(cb, 'actual'); }
			return new AbortController();
		};
		await f.run();
		assert.equal(count, 1);
		const [row] = f.agent.delegations;
		assert.deepEqual(row.children?.map(item => item.status), ['completed', 'blocked']);
		assert.equal(row.children?.[0].text, 'actual');
		assert.equal(row.status, 'error');
	});

	test('a pause reaches both leaves, and resuming read-only invalidates the pending edit', async () => {
		f = await fixture();
		const paused = new DeferredPromise<void>();
		const ready = new DeferredPromise<void>();
		const leaves: AIStreamCallbacks[] = [];
		const seen: string[][] = [];
		const subscription = f.agent.onDidChangeExecution(() => {
			if (f.agent.execution?.state === 'paused') { void paused.complete(); }
		});
		let planned = false;
		f.model.streamChat = (messages, tools, options, cb) => {
			if (!options.teamModel && !planned) { planned = true; batch(cb, member()); }
			else if (options.teamModel && messages.length === 2 && names(tools).includes('Agent')) {
				batch(cb, child('left'), child('right', 'Plan'), child('pending', 'general-purpose'));
			} else if (options.teamModel && messages.length === 2) {
				leaves.push(cb);
				if (leaves.length === 2) { void ready.complete(); }
			} else {
				if (JSON.stringify(messages).includes('仅检查接口')) { seen.push(names(tools)); }
				reply(cb, falseClaim);
			}
			return new AbortController();
		};
		try {
			const run = f.run();
			await Promise.race([ready.p, run]);
			const id = f.agent.execution!.id;
			assert.equal(f.agent.pause(id), true);
			reply(leaves[0], 'left');
			await Promise.resolve();
			assert.equal(f.agent.execution?.state, 'pausing');
			reply(leaves[1], 'right');
			await Promise.race([paused.p, run]);
			assert.equal(f.agent.execution?.state, 'paused');
			assert.equal(f.agent.resume(id, { readOnly: true, text: '仅检查接口' }), true);
			await run;
			assert.equal(leaves.length, 2);
			assert.ok(seen.length >= 3);
			assert.ok(seen.every(tools => !tools.some(name => ['write_file', 'run_command', 'Agent'].includes(name))));
			assert.deepEqual(f.agent.delegations[0].children?.map(task => task.status), ['completed', 'completed', 'denied']);
			assert.deepEqual(f.reviews, []);
		} finally { subscription.dispose(); }
	});

	for (const stop of ['cancel', 'revoke']) {
		test(stop + ' aborts active private requests, discards pending work and ignores late completions', async () => {
			f = await fixture();
			const ready = new DeferredPromise<void>();
			const pending: { cb: AIStreamCallbacks; controller: AbortController }[] = [];
			f.model.streamChat = (_messages, tools, options, cb) => {
				const controller = new AbortController();
				if (!options.teamModel) { batch(cb, member()); }
				else if (names(tools).includes('Agent')) {
					batch(cb, child('one'), child('two'), child('queued', 'general-purpose'));
				} else {
					pending.push({ cb, controller });
					if (pending.length === 2) { void ready.complete(); }
				}
				return controller;
			};
			const run = f.run();
			await Promise.race([ready.p, run]);
			assert.equal(pending.length, 2);
			if (stop === 'cancel') { f.agent.stop(); } else { f.grant.abort(); }
			await run;
			assert.ok(pending.every(item => item.controller.signal.aborted));
			for (const { cb } of pending) { reply(cb, 'late-success'); }
			const [row] = f.agent.delegations;
			assert.equal(row.status, 'aborted');
			assert.deepEqual(row.children?.map(task => task.status), ['aborted', 'aborted']);
			assert.doesNotMatch(JSON.stringify(row), /late-success|queued/);
			assert.equal(f.agent.isRunning, false);
			assert.deepEqual(f.reviews, []);
		});
	}

	test('the same members outside a live session grant have no delegation capability', async () => {
		f = await fixture();
		const requested: string[][] = [];
		const team = f.catalog.bind(f.catalog.models.map((model, i) => ({ role: '成员 ' + (i + 1), model: model.id })), f.grant.signal, () => true);
		let called = false;
		f.model.streamChat = (_messages, tools, options, cb) => {
			if (options.teamModel) { requested.push(names(tools)); reply(cb, 'member'); }
			else if (!called) { called = true; batch(cb, member()); }
			else { reply(cb, 'combined'); }
			return new AbortController();
		};
		const source = '团队：实现登录';
		await f.agent.run(source, { team, sessionId: 's', requestId: 'r', sourceUserMessage: source, project: { root: f.root, trusted: true, restrictRoot: true } });
		assert.equal(requested.length, 1);
		assert.ok(requested[0].includes('SendMessage') && !requested[0].includes('Agent'));
		assert.equal(f.agent.delegations[0].children, undefined);
	});

	test('a real failure takes precedence over an inconclusive sibling or a skipped command', () => {
		const member = { role: '测试', model: '模型', modelId: 'test', apiType: 'openai' } as const;
		const base: DelegationRecord = {
			id: 'private', type: 'verification', status: 'error', name: 'not for handoff', description: '', member,
			dependsOn: [], retryable: false, messages: 0,
		};
		const unconfirmed = { ...base, teamToolFailure: '只查询了信息。', teamVerificationUnconfirmed: true as const };
		const denied = { ...base, teamToolFailure: '命令未获允许。', teamCommandNotRun: 'test' as const };
		const failed = { ...base, teamToolFailure: '测试失败（退出码 1）。' };
		for (const other of [unconfirmed, denied]) {
			assert.deepEqual(memberTaskFailure(member, [other, failed]), { teamToolFailure: '子代理 2 · 测试失败（退出码 1）。' });
			assert.deepEqual(memberTaskFailure(member, [failed, other]), { teamToolFailure: '子代理 1 · 测试失败（退出码 1）。' });
		}
		assert.equal(memberTaskFailure(member, [unconfirmed, { ...base, status: 'blocked' }])?.teamVerificationUnconfirmed, true);
		assert.equal(memberTaskFailure(member, [denied, { ...base, status: 'blocked' }])?.teamCommandNotRun, 'test');
	});

	for (const research of [false, true]) {
		test('a verification member must produce a check before releasing a handoff' + (research ? ' even after private research' : ''), async () => {
			f = await fixture();
			let planned = false;
			const launches: string[] = [];
			f.model.streamChat = (messages, tools, options, cb) => {
				if (!options.teamModel && !planned) {
					planned = true;
					batch(cb, member(1, 'verification'), { ...member(2), dependsOn: ['task1'] });
				} else if (options.teamModel && messages.length === 2) {
					launches.push(String(messages[1].content).split('\n')[0]);
					if (research && names(tools).includes('Agent')) { batch(cb, child('inspect')); }
					else { reply(cb, falseClaim); }
				} else { reply(cb, falseClaim); }
				return new AbortController();
			};
			await f.run();
			const [verification, handoff] = f.agent.delegations;
			assert.equal(verification.status, 'error');
			assert.equal(verification.teamVerificationUnconfirmed, true);
			assert.match(verification.teamToolFailure!, /验证命令/);
			assert.equal(handoff.status, 'blocked');
			assert.deepEqual(launches, research ? ['member-only-1', 'private-inspect'] : ['member-only-1']);
			assert.deepEqual(f.visible, []);
			assert.ok(!JSON.stringify(f.agent.steps).includes(falseClaim));
		});
	}

	test('a verification child that reports success without running a command cannot unlock the next step', async () => {
		f = await fixture(pipeline);
		let launches = 0;
		f.model.streamChat = (messages, tools, options, cb) => {
			if (options.teamModel && messages.length === 2 && names(tools).includes('Agent')) {
				batch(cb, child('verify', 'verification'), child('publish', 'general-purpose', { dependsOn: ['verify'] }));
			} else {
				if (options.teamModel && messages.length === 2) { launches++; }
				reply(cb, falseClaim);
			}
			return new AbortController();
		};
		await f.run();
		assert.equal(launches, 1);
		assert.deepEqual(f.agent.delegations.map(row => row.status), ['error', 'blocked']);
		assert.deepEqual(f.agent.delegations[0].children?.map(row => row.status), ['error', 'blocked']);
		assert.match(f.agent.delegations[0].teamToolFailure!, /验证命令/);
		assert.ok(!JSON.stringify(f.agent.steps).includes(falseClaim));
	});

	test('a member in a worktree lends the same directory to its worker and alone decides cleanup', async () => {
		f = await fixture();
		f.decisions.push(true);
		const git: string[][] = [];
		const old = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		let worktree = '';
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
			async invoke(channel: string, options: { command: string; args: string[] }) {
				assert.equal(channel, 'vscode:ai-studio:exec');
				assert.equal(options.command, 'git');
				git.push(options.args);
				if (options.args[1] === 'add') {
					worktree = options.args[3];
					await f.files.createFolder(URI.file(worktree));
				}
				return { exitCode: 0, stdout: options.args.includes('status') ? '?? worker.ts' : 'head', stderr: '' };
			},
		} } });
		const approvals: string[] = [];
		const listener = f.agent.onDidRequestCommandApproval(request => {
			approvals.push(request.kind);
			f.agent.respondToCommandApproval(request.requestId, request.kind === 'worktree');
		});
		let planned = false;
		f.model.streamChat = (messages, tools, options, cb) => {
			if (!options.teamModel && !planned) { planned = true; batch(cb, { ...member(), isolation: 'worktree' }); }
			else if (!options.teamModel || messages.length > 2) { reply(cb, 'report'); }
			else if (names(tools).includes('Agent')) { batch(cb, child('edit', 'general-purpose')); }
			else {
				cb.onToolUse('write_file', { path: 'worker.ts', content: 'from child' }, 'write');
				cb.onDone('tool_use');
			}
			return new AbortController();
		};
		try {
			await f.run();
			assert.deepEqual(approvals, ['worktree']);
			assert.ok(worktree);
			const [parent] = f.agent.delegations;
			assert.equal(parent.status, 'completed', JSON.stringify(parent));
			assert.equal(parent.worktree?.status, 'kept');
			assert.equal(parent.children?.[0].cwd, worktree);
			assert.equal(parent.children?.[0].worktree, undefined);
			assert.equal(git.filter(args => args.includes('status')).length, 1);
			assert.equal(git.some(args => args.includes('remove')), false);
			const path = URI.joinPath(URI.file(worktree), 'worker.ts');
			assert.deepEqual(f.reviews, [path.path]);
			assert.equal((await f.files.readFile(path)).value.toString(), 'from child');
			assert.equal(await f.files.exists(URI.joinPath(f.root, 'worker.ts')), false);
			assert.equal(f.deps.diffStore.groups.length, 0);
		} finally {
			listener.dispose();
			if (old) { Object.defineProperty(globalThis, 'vscode', old); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});

	test('a one-call grant for the member cannot authorize its own independent Agent call', async () => {
		f = await fixture();
		await f.deps.configurationService.updateValue(toolPermissionsSetting, { Agent: 'confirm' });
		const prompts: string[] = [];
		const subscription = f.agent.onDidAskQuestion(question => {
			prompts.push(question.toolConfirmation?.detail ?? '');
			f.agent.answerQuestion(prompts.length === 1 ? 'allow-once' : '', question.requestId);
		});
		let calls = 0;
		f.model.streamChat = (messages, _tools, options, cb) => {
			if (!options.teamModel && !calls) { batch(cb, member()); }
			else if (options.teamModel && messages.length === 2) { calls++; batch(cb, child('scan')); }
			else { reply(cb, falseClaim); }
			return new AbortController();
		};
		try {
			await f.run();
			assert.equal(prompts.length, 2);
			assert.match(prompts[0], /member-only-1/);
			assert.match(prompts[1], /private-scan/);
			assert.equal(calls, 1);
			assert.equal(f.agent.delegations[0].children?.[0].status, 'denied');
			assert.equal(f.agent.lastResult?.status, 'failed');
		} finally { subscription.dispose(); }
	});
});
