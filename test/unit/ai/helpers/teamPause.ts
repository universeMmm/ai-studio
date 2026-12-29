/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import type { IAIAgentService } from '../../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { InputRecord } from '../../../../src/vs/platform/ai/common/inputRecord.js';
import { type createTeamLoopback, loopbackUserPrompts } from './teamLoopback.js';

const first = 'PRIVATE_UPDATE_1 先检查登录接口';
const second = 'PRIVATE_UPDATE_2 仅核对边界条件';
const updates = [first, '只读\n' + second];

/** Four real HTTP streams park twice. Both owners are awaiting their children
 * and must receive the two revisions together on their next generation. */
export function pauseResearch(agent: IAIAgentService, loop: Awaited<ReturnType<typeof createTeamLoopback>>) {
	const transitions: string[] = [];
	const recipients: boolean[] = [];
	let resumed = 0;
	const subscription = agent.onDidChangeExecution(() => {
		const execution = agent.execution;
		if (!execution) { return; }
		transitions.push(execution.state);
		if (execution.state === 'paused') {
			recipients.push(!!execution.team);
			const next = ++resumed === 1 ? { text: first } : { text: second, readOnly: true };
			if (!agent.resume(execution.id, next)) { agent.stop(); }
		}
	});
	return {
		dispose: () => subscription.dispose(),
		pause: () => {
			const id = agent.execution?.id;
			assert.ok(id && agent.pause(id));
		},
		verify(record: InputRecord) {
			assert.deepEqual(transitions.filter(value => value === 'pausing' || value === 'paused'), ['pausing', 'paused', 'pausing', 'paused']);
			assert.equal(resumed, 2);
			assert.deepEqual(recipients, [true, true]);
			assert.equal(record.sources.filter(item => item.kind === 'supplement').length, 2);
			assert.equal(loop.requests.length, 18);
			assert.equal(record.attempts.length, loop.requests.length);
			assert.equal(record.attempts.filter(item => item.memberTask && item.pauseUpdate).length, 10);
			const submitted = (first: number, last = first) => ({ first, last, state: 'included' });
			assert.deepEqual(record.attempts.filter(item => !item.delegate).map(item => item.pauseUpdate), [undefined, submitted(1, 2)]);
			assert.deepEqual(agent.lastResult?.timeline.flatMap(event => event.type === 'attempt' && event.revision
				? [[event.index, event.phase, event.revision]] : []), [[18, 'sent', 2]]);
			for (const [index, name] of ['api', 'view'].entries()) {
				const attempts = record.attempts.filter(attempt => attempt.memberTask === index + 1);
				const actor = (child?: number) => attempts.filter(attempt => attempt.memberChild === child).map(attempt => attempt.pauseUpdate);
				assert.deepEqual(actor(), [undefined, submitted(1, 2)]);
				for (const child of [1, 2]) { assert.deepEqual(actor(child), [undefined, submitted(1), submitted(2)]); }
				const workers = loop.requests.filter(item => item.model === name);
				assert.equal(workers.length, 8);
				assert.ok(workers.every(item => item.authorized && item.provider === (index ? 'anthropic' : 'openai')));
				assert.ok(attempts.every(item => item.provider === (index ? 'anthropic' : 'openai') && item.status === 200));
				for (const [i, worker] of workers.entries()) {
					const prompts = loopbackUserPrompts(worker);
					assert.deepEqual(prompts.slice(1), updates.slice(0, i < 3 ? 0 : i < 5 ? 1 : 2));
					if (i >= 5) { assert.doesNotMatch(JSON.stringify(worker.body.tools ?? []), /"name":"(?:Agent|write_file|edit_file|run_command)"/); }
					assert.ok(!JSON.stringify(worker.body.messages).includes('private-' + (index ? 'api' : 'view')));
				}
				const report = JSON.stringify(workers.at(-1)!.body.messages);
				assert.ok(report.includes('PRIVATE_A_' + name) && report.includes('PRIVATE_B_' + name));
			}
			const main = loop.requests.filter(item => item.model === 'coordinator');
			assert.equal(main.length, 2);
			assert.deepEqual(loopbackUserPrompts(main[1]).slice(-2), updates);
			assert.doesNotMatch(JSON.stringify(main[1].body.messages), /PRIVATE_[AB]_|PRIVATE_DRAFT_|private-/);
			assert.match(JSON.stringify(main[1].body.messages), /REPORT_api.*REPORT_view/);
		},
	};
}
