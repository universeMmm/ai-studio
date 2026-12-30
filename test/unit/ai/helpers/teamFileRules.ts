/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CancellationToken } from '../../../../src/vs/base/common/cancellation.js';
import { type DisposableStore, toDisposable } from '../../../../src/vs/base/common/lifecycle.js';
import { env } from '../../../../src/vs/base/common/process.js';
import { hasKey } from '../../../../src/vs/base/common/types.js';
import type { URI } from '../../../../src/vs/base/common/uri.js';
import type { IAIAgentService } from '../../../../src/vs/platform/ai/browser/aiAgentService.js';
import { AIContextService } from '../../../../src/vs/platform/ai/browser/aiContextService.js';
import { reviewRootRule } from '../../../../src/vs/platform/ai/browser/localRuleReview.js';
import { startPersonalRuleReview } from '../../../../src/vs/platform/ai/browser/personalRuleReview.js';
import { openRuleFile } from '../../../../src/vs/platform/ai/browser/ruleChange.js';
import { type InputDocument, InputRecorder, readInputRecord } from '../../../../src/vs/platform/ai/common/inputRecord.js';
import type { ModelTeam } from '../../../../src/vs/platform/ai/common/modelTeam.js';
import type { TurnProject } from '../../../../src/vs/platform/ai/common/projectConfiguration.js';
import { ruleIntent, ruleLabels, type RuleTarget } from '../../../../src/vs/platform/ai/common/ruleRequest.js';
import { compareSessionRule } from '../../../../src/vs/platform/ai/common/sessionRuleInput.js';
import { personalRuleBinding, rootRuleBinding, sessionRuleBinding } from '../../../../src/vs/platform/ai/common/startReview.js';
import { teamInputOverview } from '../../../../src/vs/platform/ai/common/teamModelInput.js';
import { UserMemoryStore } from '../../../../src/vs/platform/ai/common/userMemoryStore.js';
import { captureGitBaseline } from '../../../../src/vs/platform/ai/node/gitBaseline.js';
import type { IConfigurationService } from '../../../../src/vs/platform/configuration/common/configuration.js';
import type { IFileService } from '../../../../src/vs/platform/files/common/files.js';
import type { ILogService } from '../../../../src/vs/platform/log/common/log.js';
import type { IWorkspaceContextService } from '../../../../src/vs/platform/workspace/common/workspace.js';
import { teamRuleSessions } from './teamRuleConversation.js';
import { type createTeamLoopback, loopbackUserPrompts } from './teamLoopback.js';
import { fixtureGit } from './teamWorktree.js';

export const fileRuleTeams = ['nested rules files openai', 'nested rules files anthropic'] as const;
export type FileRuleTeam = typeof fileRuleTeams[number];

/** Only the test home and project exist for these requests. The normal file
 * IPC handlers operate on the two real AGENT.md files. */
export async function prepareFileRuleTeam(home: URI, root: URI, workspace: IWorkspaceContextService, files: IFileService,
	log: ILogService, configuration: IConfigurationService, signal: AbortSignal, store: DisposableStore) {
	const original = env.HOME;
	env.HOME = home.fsPath;
	store.add(toDisposable(() => {
		if (original === undefined) { delete env.HOME; }
		else { env.HOME = original; }
	}));
	const git = fixtureGit(home.fsPath);
	git(root.fsPath, 'init', '--quiet', '--template=', '--initial-branch=main');
	await writeFile(join(root.fsPath, 'login.cjs'), 'exports.limit = 60;\n', { flag: 'wx' });
	git(root.fsPath, 'add', '--', 'login.cjs');
	git(root.fsPath, 'commit', '-qm', 'initial');
	const folder = workspace.getWorkspace().folders[0];
	const current = () => !signal.aborted && env.HOME === home.fsPath && folder.uri.toString() === root.toString();
	const context = store.add(new AIContextService({ _serviceBrand: undefined, readActiveEditor: () => undefined },
		files, log, workspace, new UserMemoryStore(files, log)));
	const { original: resource, profile, snapshot } = teamRuleSessions(workspace.getWorkspace(), store);
	const sessionId = resource.toString();
	const paths = { global: join(home.fsPath, '.ai-studio', 'AGENT.md'), project: join(root.fsPath, 'AGENT.md') };

	const run = async (agent: IAIAgentService, project: TurnProject, loop: Awaited<ReturnType<typeof createTeamLoopback>>, model: string,
		instruction: string, commonRule: string, prepareResearch: () => ModelTeam) => {
		const globalA = 'PRIVATE_GLOBAL_甲';
		const globalB = 'PRIVATE_GLOBAL_乙';
		const declined = 'PRIVATE_GLOBAL_拒绝';
		const projectA = 'PRIVATE_PROJECT_甲';
		const projectB = 'PRIVATE_PROJECT_乙';
		const session = 'PRIVATE_SESSION_当前';
		const markers = [globalA, globalB, declined, projectA, projectB, session];
		let turn = 0;
		const change = async (scope: RuleTarget, input: { before?: string; after?: string }, approve = true) => {
			const message = (!input.before ? '增加' : !input.after ? '删除' : '修改') + ruleLabels[scope] + '：'
				+ (input.before && input.after ? '把' + input.before + '改为' + input.after : input.after ?? input.before);
			const request = ruleIntent(message);
			assert.ok(request && hasKey(request, { action: true }) && request.scope === scope);
			const start = loop.requests.length;
			const requestId = 'rule-' + ++turn;
			const inputRecorder = new InputRecorder(sessionId, requestId);
			const previous = snapshot();
			const text = (value?: string) => value ? '- ' + value + '\n' : '';
			let reviews = 0;
			loop.enqueue(model, { tool: 'ProposeRuleChange', input });
			await agent.run(message, {
				sessionId, requestId, project, sourceUserMessage: message, inputRecorder, history: [],
				ruleChange: {
					request, current: () => current() && previous.current(),
					open: async (token, check) => scope === 'session' ? previous : openRuleFile(files, { useNative: true, isDirty: () => false },
						scope === 'global' ? { home } : { home, project: root }, token, check),
					confirm: async review => {
						reviews++;
						assert.equal(agent.status, 'waiting_for_approval');
						assert.equal(review.location, scope === 'session' ? previous.location : paths[scope]);
						assert.deepEqual([review.before, review.after], [input.before, input.after]);
						if (!input.before && scope !== 'session') {
							await assert.rejects(readFile(paths[scope]), { code: 'ENOENT' });
						} else {
							assert.equal(scope === 'session' ? snapshot().value : await readFile(paths[scope], 'utf8'), text(input.before));
						}
						return approve;
					},
				},
			});
			assert.equal(agent.lastResult?.status, 'success', JSON.stringify(agent.steps));
			assert.equal(reviews, 1);
			assert.equal(scope === 'session' ? snapshot().value : await readFile(paths[scope], 'utf8'), text(approve ? input.after : input.before));
			assert.equal(loop.requests.length, start + 1);
			const sent = loop.requests[start];
			assert.equal(sent.model, model);
			assert.deepEqual(loopbackUserPrompts(sent), [request.body]);
			assert.ok(Array.isArray(sent.body.tools));
			assert.deepEqual(sent.body.tools.map(entry => entry.function?.name ?? entry.name), ['ProposeRuleChange']);
			for (const marker of markers) {
				assert.equal(JSON.stringify(sent.body).includes(marker), marker === input.after || marker === input.before);
			}
			assert.doesNotMatch(JSON.stringify(inputRecorder.data), /PRIVATE_|共同规则/);
		};

		const research = async (global: string, local: string, sessionText: string) => {
			const start = loop.requests.length;
			const requestId = 'research-' + ++turn;
			const documents: InputDocument[] = [];
			const inputRecorder = new InputRecorder(sessionId, requestId, items => documents.push(...items));
			const baseline = await captureGitBaseline({ roots: [root], isCurrent: current }, signal);
			assert.ok(baseline.ok);
			inputRecorder.data.baseline = baseline;
			inputRecorder.source({ kind: 'instruction', treatment: 'included' });
			inputRecorder.expectGitInputs(instruction, [], undefined, {
				text: instruction, version: createHash('sha256').update(instruction).digest('hex'), profile,
			});
			const team = prepareResearch();
			await inputRecorder.expectTeam(team, configuration);
			await agent.run(instruction, { sessionId, requestId, project, inputRecorder, sourceUserMessage: instruction,
				history: [], sessionRules: snapshot().value, team });
			assert.equal(agent.lastResult?.status, 'success', JSON.stringify(agent.steps));
			assert.deepEqual(agent.delegations.map(row => row.children?.map(child => child.status)),
				[['completed', 'completed'], ['completed', 'completed']]);
			const sent = loop.requests.slice(start);
			assert.equal(sent.length, 10);
			assert.equal(sent[0].model, model);
			assert.equal(sent.at(-1)?.model, model);
			const active = [global, local, sessionText].filter(Boolean);
			for (const request of sent) {
				const messages = request.body.messages;
				assert.ok(Array.isArray(messages));
				const system = request.provider === 'openai' ? messages.filter(item => item.role === 'system').map(item => item.content).join('\n')
					: Array.isArray(request.body.system) ? request.body.system.map(item => item.text).join('\n') : '';
				assert.deepEqual(markers.filter(marker => system.includes(marker)).sort((a, b) => system.indexOf(a) - system.indexOf(b)), active);
				for (const marker of markers) { assert.equal(JSON.stringify(request.body).split(marker).length - 1, Number(active.includes(marker))); }
			}
			for (const request of sent.slice(1, -1)) {
				assert.equal(loopbackUserPrompts(request).join('\n').split(commonRule).length - 1, 1);
			}
			const saved = JSON.stringify(inputRecorder.data);
			assert.doesNotMatch(saved, /PRIVATE_|共同规则|REPORT_|AGENT\.md|127\.0\.0\.1|file:\/\//);
			const record = readInputRecord(JSON.parse(saved), sessionId, requestId);
			assert.ok(record);
			const overview = teamInputOverview(record);
			assert.ok(overview);
			assert.deepEqual([overview.tasks, overview.children, overview.included, overview.unverified], [2, 4, 8, 0]);
			const scope = local ? 'all' : global ? 'globalSession' : sessionText ? 'session' : undefined;
			for (const attempt of record.attempts) {
				assert.deepEqual(attempt.memberRules, attempt.memberTask && scope ? { scope, state: 'included' } : undefined);
			}
			const personal = personalRuleBinding(record);
			const primary = rootRuleBinding(record);
			const sessionRule = sessionRuleBinding(record);
			assert.ok(personal && primary?.v === 3 && primary.additional && sessionRule, JSON.stringify(record));
			const check = async (expected: string[]) => {
				const before = loop.requests.length;
				const review = startPersonalRuleReview({ binding: personal, files, configuration, folder, profile,
					current, invalidate: () => assert.fail('unexpected invalidation'), isDirty: () => false });
				try {
					assert.deepEqual([
						await review.compare(CancellationToken.None),
						await reviewRootRule(primary, root, profile, sessionId, documents, files, CancellationToken.None, current),
						await compareSessionRule(sessionRule, profile, root, sessionId, snapshot().value),
					], expected);
					assert.equal(loop.requests.length, before);
				} finally { review.dispose(); }
			};
			await check(['same', 'same', 'same']);
			return check;
		};

		const empty = await research('', '', '');
		await change('global', { after: globalA });
		await change('project', { after: projectA });
		await change('session', { after: session });
		await empty(['different', 'different', 'different']);
		const all = await research(globalA, projectA, session);
		await change('global', { before: globalA, after: declined }, false);
		await all(['same', 'same', 'same']);
		await change('project', { before: projectA, after: projectB });
		await all(['same', 'different', 'same']);
		const changedProject = await research(globalA, projectB, session);
		await change('global', { before: globalA, after: globalB });
		await change('project', { before: projectB });
		await changedProject(['different', 'different', 'same']);
		const changedGlobal = await research(globalB, '', session);
		await change('global', { before: globalB });
		await changedGlobal(['different', 'same', 'same']);
		await research('', '', session);
		assert.equal(loop.requests.length, 58);
		// Five work turns are archived. Management requests stay in their own
		// chat and must not appear in the project's history as previous turns.
		const directory = join(root.fsPath, '.ai-studio', 'history');
		const archives = (await readdir(directory)).filter(name => name.endsWith('.jsonl'));
		assert.equal(archives.length, 5);
		for (const name of archives) {
			const archive = await readFile(join(directory, name), 'utf8');
			assert.ok(!markers.some(marker => archive.includes(marker)));
			assert.doesNotMatch(archive, /ProposeRuleChange|修改全局规则|增加项目规则|删除全局规则/);
		}
	};
	return { context, run };
}
