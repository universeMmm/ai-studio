/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { URI } from '../../../../src/vs/base/common/uri.js';
import { isUUID } from '../../../../src/vs/base/common/uuid.js';
import type { CommandApprovalRequest } from '../../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { StudioEditReview } from '../../../../src/vs/platform/ai/browser/studioFileEdits.js';
import type { DelegationRecord } from '../../../../src/vs/platform/ai/common/delegation.js';
import type { InputRecord, InputRecorder } from '../../../../src/vs/platform/ai/common/inputRecord.js';
import type { ModelTeam, TeamChoice } from '../../../../src/vs/platform/ai/common/modelTeam.js';
import { reviewTeamConnections, teamInputOverview } from '../../../../src/vs/platform/ai/common/teamModelInput.js';
import { reviewMemberTools } from '../../../../src/vs/platform/ai/common/teamToolInput.js';
import { builtInPolicy } from '../../../../src/vs/platform/ai/common/toolPolicyInput.js';
import type { IConfigurationService } from '../../../../src/vs/platform/configuration/common/configuration.js';
import type { NativeFileRequest } from '../../../../src/vs/platform/ai/common/nativeFileRequest.js';
import type { AICommandOptions, runAICommand } from '../../../../src/vs/platform/ai/node/commandRunner.js';
import { captureGitBaseline } from '../../../../src/vs/platform/ai/node/gitBaseline.js';
import { WorktreeGrants } from '../../../../src/vs/platform/ai/node/worktreeGrants.js';
import { operateWorkspaceFile } from '../../../../src/vs/platform/ai/node/workspaceFile.js';
import type { createTeamLoopback } from './teamLoopback.js';
import type { prepareTeamSkill } from './teamSkill.js';

export const isolatedTasks = [
	'nested tree declined', 'nested tree read', 'nested tree failed', 'nested tree edit declined',
	'nested tree verified', 'nested tree test declined', 'nested tree cancelled', 'nested tree committed', 'nested tree ignored',
] as const;

export type IsolatedTask = typeof isolatedTasks[number];

export function isIsolatedTask(scenario: string): scenario is IsolatedTask {
	return isolatedTasks.some(item => item === scenario);
}

export function fixtureGit(home: string) {
	return (cwd: string, ...args: string[]) => {
		assert.equal(dirname(cwd), home);
		return execFileSync('/usr/bin/git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false',
			'-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
			cwd, shell: false, timeout: 10_000, encoding: 'utf8', stdio: 'pipe',
			env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
				GIT_CEILING_DIRECTORIES: home, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
		});
	};
}

export const gitResearch = 'nested git research';

export async function prepareTeamHistory(root: URI, input: InputRecorder, team: ModelTeam, instruction: string, signal: AbortSignal,
	configuration: IConfigurationService, source?: Awaited<ReturnType<typeof prepareTeamSkill>> | 'verification') {
	const verify = source === 'verification';
	const skill = verify ? undefined : source;
	const git = fixtureGit(dirname(root.fsPath));
	git(root.fsPath, 'init', '--quiet', '--template=', '--initial-branch=main');
	if (!verify) { await writeFile(join(root.fsPath, 'login.cjs'), 'exports.limit = 60;\n'); }
	git(root.fsPath, 'add', '--', 'login.cjs', ...verify ? ['login.test.cjs'] : skill ? [skill.relative] : []);
	git(root.fsPath, 'commit', '-qm', 'initial');
	const baseline = () => captureGitBaseline({ roots: [root], isCurrent: () => !signal.aborted }, signal);
	const before = await baseline();
	assert.ok(before.ok, JSON.stringify(before));
	input.data.baseline = before;
	const profile = 'PRIVATE_PROFILE';
	input.expectGitInputs(instruction, [], undefined, { text: instruction, version: '3'.repeat(64), profile });
	await input.expectTeam(team, configuration);
	return async (record: InputRecord, choices: readonly TeamChoice[], requests: Awaited<ReturnType<typeof createTeamLoopback>>['requests']) => {
		// Running the conversation creates its normal archive. Rechecking
		// connections must not append to it or introduce new files.
		const status = () => git(root.fsPath, 'status', '--porcelain', '--untracked-files=all');
		const initial = status();
		assert.match(initial, /^\?\? \.ai-studio\/history\/session-[0-9a-fTZ.-]+\.jsonl\n$/u);
		const archive = join(root.fsPath, initial.slice(3).trim());
		const contents = await readFile(archive);
		await skill?.verify(record, requests, contents.toString());
		const info = teamInputOverview(record);
		assert.ok(info);
		assert.deepEqual([info.tasks, info.children, info.included, info.unverified], verify ? [2, 1, 5, 0] : [2, 4, 8, 0]);
		assert.equal(new Set(info.requests.map(item => item.memberConnection)).size, 2);
		assert.equal(await reviewTeamConnections(info, profile, choices), 'same');
		const policy = builtInPolicy(configuration);
		assert.ok(policy);
		assert.ok(info.requests.every(item => item.memberTools));
		assert.equal(info.requests.filter(item => item.memberTools?.commands).length, verify ? 4 : 0);
		assert.doesNotMatch(JSON.stringify(info), /run_command|Agent|SendMessage|read_file|stdoutFile|node --test|PRIVATE|127\.0\.0\.1/);
		assert.equal(await reviewMemberTools(info, profile, policy), 'same');
		assert.equal(await reviewMemberTools(info, profile, { ...policy, approval: 'all' }), verify ? 'commandsChanged' : 'same');
		assert.equal(await reviewMemberTools(info, profile, { ...policy, rules: { ...policy.rules, Agent: 'deny' } }), 'rulesChanged');
		assert.equal(await reviewTeamConnections(info, profile, choices.slice(0, 2)), 'same');
		assert.equal(await reviewTeamConnections(info, profile, choices.slice(1)), 'absent');
		assert.equal(await reviewTeamConnections(info, profile, choices.map(choice => ({ ...choice, contextWindowTokens: 64000 }))), 'windowChanged');
		assert.deepEqual(await baseline(), before);
		assert.equal(status(), initial);
		assert.deepEqual(await readFile(archive), contents);
	};
}

/** Use the desktop grant service and a real temporary Git repository. Leave
 * the three versions of the original file distinguishable throughout. */
export async function prepareTeamWorktree(scenario: IsolatedTask, root: URI, loop: Awaited<ReturnType<typeof createTeamLoopback>>,
	helper: string, signal: AbortSignal, cancel: () => void) {
	const source = root.fsPath;
	const home = dirname(source);
	const sender = new EventEmitter();
	const scope = { sender, workspace: 'team-fixture', roots: [root], isCurrent: () => !signal.aborted };
	const branch = 'login.cjs';
	const original = 'exports.version = "COMMITTED_INPUT";\n';
	const index = 'exports.version = "STAGED_SOURCE_ONLY";\n';
	const saved = 'exports.version = "SAVED_SOURCE_ONLY";\n';
	const edited = 'exports.version = "WORKER_OUTPUT";\n';
	const check = 'require("node:assert/strict").equal(require("./login.cjs").version, "WORKER_OUTPUT");\n';
	const git = fixtureGit(home);
	git(source, 'init', '--quiet', '--template=', '--initial-branch=main');
	await writeFile(join(source, '.gitignore'), 'cache.txt\n');
	await writeFile(join(source, branch), original);
	await writeFile(join(source, 'login.test.cjs'), check);
	git(source, 'add', '--', '.');
	git(source, 'commit', '-qm', 'initial');
	const head = git(source, 'rev-parse', 'HEAD');
	await writeFile(join(source, branch), index);
	git(source, 'add', '--', branch);
	await writeFile(join(source, branch), saved);

	const declined = scenario === 'nested tree declined';
	const reading = scenario === 'nested tree read' || scenario === 'nested tree ignored' || scenario === 'nested tree failed';
	const verify = scenario === 'nested tree verified' || scenario === 'nested tree test declined';
	const wrote = !declined && !reading && scenario !== 'nested tree edit declined';
	const committed = scenario === 'nested tree committed';
	const ignored = scenario === 'nested tree ignored';
	const retained = wrote || ignored;
	const successful = scenario === 'nested tree read' || scenario === 'nested tree verified' || committed || ignored;
	const events: string[] = [];
	let target = '';
	let granted = false;
	let approvedTest = false;
	let released = false;
	const runGit: typeof runAICommand = async ({ command, args, cwd, shell }, abort) => {
		abort.throwIfAborted();
		assert.ok(granted && target && command === 'git' && shell === false && args && cwd);
		if (cwd === source) {
			if (args[0] === 'rev-parse') { assert.deepEqual(args, ['rev-parse', '--show-toplevel']); }
			else { assert.deepEqual(args, released ? ['worktree', 'remove', target] : ['worktree', 'add', '--detach', target, 'HEAD']); }
		} else {
			assert.equal(cwd, target);
			if (args.includes('status')) {
				assert.ok(released);
				assert.deepEqual(args, ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
					'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none']);
			} else { assert.deepEqual(args, ['rev-parse', 'HEAD']); }
		}
		return { stdout: git(cwd, ...args), stderr: '', exitCode: 0 };
	};
	const grants = new WorktreeGrants(runGit);
	loop.enqueue('coordinator', { tool: 'Agent', input: {
		member: '成员 2', name: 'tree', description: '在独立目录执行', prompt: '核对项目', isolation: 'worktree',
		subagent_type: reading ? 'Explore' : 'general-purpose',
	} }, { text: 'TREE_SUMMARY' });
	loop.enqueue('view', { tool: 'Agent', input: {
		name: 'worker', description: '核对接口', prompt: 'private-tree', subagent_type: reading ? 'Explore' : 'general-purpose',
	} });
	loop.enqueue('view', { tool: 'read_file', input: { path: branch } });
	if (!reading) { loop.enqueue('view', { tool: 'write_file', input: { path: branch, content: edited } }); }
	loop.enqueue('view', scenario === 'nested tree failed' ? { status: 401 } : {
		text: 'PRIVATE_RESULT', beforeReply: async () => {
			assert.ok(target && await grants.lookup(scope, target));
			// Simulate a concurrent user commit or ignored file before cleanup.
			if (committed) { git(target, 'commit', '-qam', 'keep work'); }
			if (ignored) { await writeFile(join(target, 'cache.txt'), 'retained'); }
			if (scenario === 'nested tree cancelled') { cancel(); }
		},
	});
	if (verify) {
		loop.enqueue('view', { tool: 'Agent', input: {
			name: 'verify', description: '测试隔离目录', prompt: 'private-check', subagent_type: 'verification', dependsOn: ['worker'],
		} }, { tool: 'run_command', input: { command: 'node --test' } }, { text: 'TESTS_PASSED' });
	}
	loop.enqueue('view', { text: 'MEMBER_REPORT' });

	return {
		get cwd() { return target; },
		dispose: () => { sender.emit('destroyed'); },
		approve(event: CommandApprovalRequest) {
			events.push(event.kind);
			if (event.kind === 'worktree') {
				const path = event.worktreePath;
				if (!path || target || event.cwd !== source || !path.startsWith(source + '_wt_')
					|| event.teamRequester?.memberTask !== 1 || event.teamRequester.ordinal !== undefined || event.teamRequester.model !== '模型B' || event.teamRequester.role !== '成员 2'
					|| !isUUID(path.slice(source.length + 4)) || event.command !== 'git worktree add --detach ' + JSON.stringify(path) + ' HEAD') { return false; }
				target = path;
				granted = !declined;
				return granted;
			}
			approvedTest = verify && !released && event.cwd === target && event.command === 'node --test' && event.sandbox === 'required'
				&& event.teamRequester?.ordinal === 2 && event.teamRequester.memberTask === 1 && event.teamRequester.model === '模型B' && event.teamRequester.role === '成员 2'
				&& event.writeRoots?.length === 1 && event.writeRoots[0] === target && scenario === 'nested tree verified';
			return approvedTest;
		},
		review(item: StudioEditReview) {
			events.push('edit');
			return granted && !released && item.teamRequester?.ordinal === 1 && item.teamRequester.memberTask === 1 && item.teamRequester.model === '模型B' && item.teamRequester.role === '成员 2'
				&& item.uri.fsPath === join(target, branch) && item.before === original && item.after === edited && wrote;
		},
		async invoke(channel: string, value: unknown, id?: string) {
			if (channel === 'vscode:ai-studio:createWorktree') {
				assert.ok(granted && value === source && id && target === source + '_wt_' + id);
				return grants.create(scope, source, id, signal);
			}
			if (channel === 'vscode:ai-studio:releaseWorktree') {
				assert.ok(!released && value === target && await grants.lookup(scope, target));
				released = grants.release(sender, target);
				return released;
			}
			if (channel === 'vscode:ai-studio:exec') { return runGit(value as AICommandOptions, signal); }
			assert.equal(channel, 'vscode:ai-studio:workspaceFile');
			const request = value as NativeFileRequest;
			const grant = await grants.lookup(scope, request.root);
			assert.ok(grant && grant.root.fsPath === target);
			return operateWorkspaceFile([grant.root], request, helper, AbortSignal.any([signal, grant.signal]));
		},
		async beforeRun() {
			assert.ok(approvedTest && !released && await grants.lookup(scope, target));
			assert.equal(await readFile(join(target, branch), 'utf8'), edited);
			assert.equal(await readFile(join(target, 'login.test.cjs'), 'utf8'), check);
		},
		async verify(rows: readonly DelegationRecord[], visible: string, exits: number[]) {
			assert.equal(rows.length, 1);
			const [member] = rows;
			const detail = JSON.stringify({ events, member });
			assert.ok(target, detail);
			assert.equal(member.status === 'completed', successful, detail);
			assert.equal(member.retryable, false);
			if (scenario === 'nested tree cancelled') { assert.equal(member.status, 'aborted', detail); }
			if (declined) { assert.equal(member.children?.length ?? 0, 0, detail); }
			assert.equal(visible, successful ? 'TREE_SUMMARY' : '', detail);
			assert.deepEqual(events, ['worktree', ...declined || reading ? [] : ['edit'], ...verify ? ['command'] : []], detail);
			assert.equal(git(source, 'rev-parse', 'HEAD'), head);
			assert.equal(git(source, 'show', ':' + branch), index);
			assert.equal(await readFile(join(source, branch), 'utf8'), saved);
			assert.equal(released, !declined, detail);
			assert.equal(await grants.lookup(scope, target), undefined);
			assert.equal(sender.listenerCount('destroyed'), 0);
			const trees = git(source, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree '));
			assert.deepEqual(trees, ['worktree ' + source, ...retained ? ['worktree ' + target] : []], detail);
			if (declined) { assert.equal(member.worktree, undefined); return; }
			assert.equal(member.worktree?.status, retained ? 'kept' : 'removed', detail);
			assert.equal(member.worktree?.path, target);
			assert.equal(member.children?.length, verify ? 2 : 1);
			const states = member.children?.map(child => child.status);
			assert.deepEqual(states, verify ? ['completed', approvedTest ? 'completed' : 'error']
				: [successful ? 'completed' : scenario === 'nested tree cancelled' ? 'aborted' : 'error'], detail);
			for (const child of member.children ?? []) {
				assert.equal(child.cwd, target);
				assert.equal(child.member?.model, member.member?.model);
				assert.equal(child.worktree, undefined);
			}
			assert.deepEqual(exits, scenario === 'nested tree verified' ? [0] : []);
			if (verify) { assert.deepEqual(member.children?.[1].commands, approvedTest ? [{ kind: 'test', exitCode: 0 }] : undefined); }
			const workers = loop.requests.filter(request => request.model === 'view');
			const wire = JSON.stringify(workers.map(request => request.body.messages));
			assert.match(wire, /COMMITTED_INPUT/);
			assert.ok(workers.every(request => JSON.stringify(request.body.system).includes(target)));
			assert.doesNotMatch(wire, /STAGED_SOURCE_ONLY|SAVED_SOURCE_ONLY/);
			assert.ok(workers.every(request => request.provider === 'anthropic' && request.authorized));
			assert.doesNotMatch(JSON.stringify(loop.requests.filter(request => request.model === 'coordinator')), /PRIVATE_RESULT|COMMITTED_INPUT/);
			if (retained) {
				assert.match(member.worktree?.reason ?? '', committed ? /提交已变化/ : /文件改动或新增文件/);
				assert.equal(await readFile(join(target, branch), 'utf8'), wrote ? edited : original);
				if (ignored) { assert.equal(await readFile(join(target, 'cache.txt'), 'utf8'), 'retained'); }
				if (committed) { assert.notEqual(git(target, 'rev-parse', 'HEAD'), head); }
			} else { await assert.rejects(readFile(join(target, branch)), { code: 'ENOENT' }); }
		},
	};
}
