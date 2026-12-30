/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { DelegationRecord } from '../../../../src/vs/platform/ai/common/delegation.js';
import type { TeamRequester } from '../../../../src/vs/platform/ai/common/teamSubagents.js';
import type { createTeamLoopback } from './teamLoopback.js';

export const verificationTasks = [
	'verify member success', 'verify member info', 'verify member report', 'verify member denied check', 'verify member failed check',
	'verify child success', 'verify child info', 'verify child denied check', 'verify child failed check',
] as const;
export const gitVerification = 'verify child git success';
type VerificationTask = typeof verificationTasks[number] | typeof gitVerification;

export function isVerificationTask(value: string): value is VerificationTask {
	return value === gitVerification || verificationTasks.some(scenario => scenario === value);
}

/** Assign one check to an Anthropic-compatible member, with a dependent
 * OpenAI-compatible reviewer. The scripted reports claim success regardless
 * of the real host result. A verified child needs only one approval and run. */
export function planVerification(scenario: VerificationTask, loop: Awaited<ReturnType<typeof createTeamLoopback>>, command: string) {
	const child = scenario.startsWith('verify child');
	const success = scenario.endsWith('success');
	const query = scenario.endsWith('info');
	const report = scenario.endsWith('report');
	const denied = scenario.endsWith('denied check');
	const test = { name: 'check', subagent_type: 'verification', description: '验证接口', prompt: '运行登录测试' };
	const reviewer = { name: 'review', subagent_type: 'Explore', description: '核对报告', prompt: '核对前序结果', dependsOn: ['check'], member: '成员 1' };
	const claimed = '已通过并完成核对。';
	loop.enqueue('coordinator', { tools: [
		{ tool: 'Agent', input: { ...test, member: '成员 2' } },
		{ tool: 'Agent', input: reviewer },
	] }, { text: claimed });
	if (child) { loop.enqueue('view', { tool: 'Agent', input: { ...test, name: 'private', prompt: '执行登录测试' } }); }
	if (!report) { loop.enqueue('view', { tool: 'run_command', input: { command } }); }
	if (child) { loop.enqueue('view', { text: 'PRIVATE_SUCCESS' }); }
	loop.enqueue('view', { text: 'TESTS_PASSED' });
	loop.enqueue('api', { text: 'REVIEWED' });
	return {
		members: success ? ['view', 'api'] : ['view'],
		check(rows: readonly DelegationRecord[], visible: string, approvals: readonly string[], requesters: readonly (TeamRequester | undefined)[],
			runs: readonly { exitCode: number; stdout: string; stderr: string }[]) {
			const [member, review] = rows;
			assert.deepEqual(rows.map(r => r.status), success ? ['completed', 'completed'] : ['error', 'blocked'], JSON.stringify(rows));
			assert.equal(visible, success ? claimed : '');
			assert.equal(member.children?.length, child ? 1 : 0);
			assert.equal(member.teamVerificationUnconfirmed, report || query ? true : undefined);
			assert.equal(member.teamCommandNotRun, denied ? 'test' : undefined);
			assert.deepEqual(approvals, report ? [] : [command]);
			assert.deepEqual(requesters, report ? [] : [{ memberTask: 1, role: '成员 2', model: '模型B', ...(child && { ordinal: 1 }) }]);
			assert.equal(runs.length, denied || report ? 0 : 1);
			const receipt = runs.length ? [{
				kind: query ? 'inspection' : process.platform === 'win32' ? 'command' : 'test', exitCode: runs[0].exitCode,
			}] : undefined;
			assert.deepEqual(member.commands, child ? undefined : receipt);
			if (child) {
				const nested = member.children![0];
				assert.equal(nested.status, member.status);
				assert.equal(nested.teamVerificationUnconfirmed, member.teamVerificationUnconfirmed);
				assert.deepEqual(nested.commands, receipt);
			}
			assert.equal(review.commands, undefined);
			if (report || query) { assert.match(member.teamToolFailure!, /验证命令/); }
			if (runs.length && !query) {
				assert.equal(runs[0].exitCode === 0, success);
				assert.match(runs[0].stdout + runs[0].stderr, success ? /LIMIT_CHECK_PASSED/ : /ERR_ASSERTION/);
			}
			const handoff = loop.requests.filter(request => request.model === 'api');
			assert.equal(handoff.length, success ? 1 : 0);
			if (success) {
				assert.match(JSON.stringify(handoff[0].body.messages), /TESTS_PASSED/);
				assert.doesNotMatch(JSON.stringify(handoff[0].body.messages), /PRIVATE_SUCCESS|LIMIT_CHECK_PASSED/);
			} else {
				assert.doesNotMatch(JSON.stringify(loop.requests.at(-1)?.body.messages), /TESTS_PASSED|PRIVATE_SUCCESS/);
			}
		},
	};
}
