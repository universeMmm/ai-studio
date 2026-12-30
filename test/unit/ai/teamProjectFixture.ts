/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DeferredPromise, raceTimeout } from '../../../src/vs/base/common/async.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AIModelService } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import type { IAIKeychainService } from '../../../src/vs/platform/ai/browser/credentialService.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import { type InputAttempt, InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { planTeamTurn } from '../../../src/vs/platform/ai/common/teamTurn.js';
import { teamResearchInstruction, type TeamRequester } from '../../../src/vs/platform/ai/common/teamSubagents.js';
import { runAICommand, type AICommandOptions } from '../../../src/vs/platform/ai/node/commandRunner.js';
import { createAICommandSandboxContext } from '../../../src/vs/platform/ai/node/commandSandbox.js';
import { isNativeAIFileAvailable, nativeFileHelperName } from '../../../src/vs/platform/ai/node/nativeFile.js';
import { operateGlobalRule, operateWorkspaceFile } from '../../../src/vs/platform/ai/node/workspaceFile.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { type IWorkspaceContextService, WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { StudioToolProgress } from '../../../src/vs/workbench/contrib/aiChat/browser/studioToolProgress.js';
import type { IChatToolInvocation } from '../../../src/vs/workbench/contrib/chat/common/chatService/chatService.js';
import { createTestAgent, MockAIContextService, MockDiffStore, MockWorkspaceContextService, testFileEdits } from './helpers/testMocks.js';
import { createTeamLoopback, loopbackUserPrompts } from './helpers/teamLoopback.js';
import { pauseResearch } from './helpers/teamPause.js';
import { prepareTeamRules, teamRuleCase, teamRuleCases } from './helpers/teamRules.js';
import { runTeamRuleConversation } from './helpers/teamRuleConversation.js';
import { type FileRuleTeam, fileRuleTeams, prepareFileRuleTeam } from './helpers/teamFileRules.js';
import { isSkillResearch, prepareTeamSkill, type SkillResearch } from './helpers/teamSkill.js';
import { prepareTeamUndo } from './helpers/teamUndo.js';
import { gitVerification, isVerificationTask, planVerification, verificationTasks } from './helpers/teamVerification.js';
import { type DraftTask, isDraftTask, prepareTeamDraft, teamEditor } from './helpers/teamDraft.js';
import { gitResearch, isIsolatedTask, type IsolatedTask, prepareTeamHistory, prepareTeamWorktree } from './helpers/teamWorktree.js';

// The providers are scripted. The two HTTP servers, streaming adapters,
// native file operations, audit, approvals and sandboxed test runner are live.
const windows = process.platform === 'win32';
const backend = 'exports.retryAfter = attempts => attempts >= 3 ? 60 : 0;\n';
const frontend = 'exports.label = attempts => exports.retryAfter(attempts) ? "稍后重试" : "登录";\n';
const guide = '连续失败三次后，请等待 60 秒再登录。\n';
const commonRule = '共同规则：遵循已有接口约定，回复使用中文。';
const check = (value: number) => [
	'const assert = require("node:assert/strict");',
	'const { retryAfter, label } = require("./login.cjs");',
	'assert.equal(retryAfter(2), 0);',
	'assert.equal(retryAfter(3), ' + value + ');',
	'assert.equal(label(2), "登录");',
	'assert.equal(label(3), "稍后重试");',
	'console.log("LIMIT_CHECK_PASSED");', '',
].join('\n');

export const scenarios = [
	'success', 'named IDs', 'denied edit', 'denied check', 'missing sandbox', 'failed check', 'fixed check', 'connection repair', 'revoke during review',
	'shared task', 'shared repair', 'shared failed check', 'shared messages', 'current chat', 'shared workspace',
	'dynamic plan', 'dynamic replan', 'dynamic idle', 'dynamic failed check',
	'nested success', 'nested mixed undo', 'nested denied edit', 'nested denied check', 'nested failed check', 'nested research', 'nested dynamic research',
	'nested paused research', 'nested self research', 'nested planner research', 'nested echo', 'nested pwd',
	'nested version', 'nested masked check',
	'nested delete approved', 'nested delete denied', 'nested delete changed', 'nested delete revoked',
	'nested output approved', 'nested output command denied', 'nested output denied', 'nested output changed',
	...verificationTasks, ...teamRuleCases,
] as const;

const goal = '给登录接口加限流，补测试和文档';
const roster = ['成员 1', '成员 2', '成员 3', '成员 4', '成员 5'];
const summary = '已整理本轮结果。';

// Keep the next assignment off the wire until the actual tool result arrives.
// A preliminary review can add a UI edit before the same tester runs the checks.
function queueDynamicPlan({ enqueue }: Awaited<ReturnType<typeof createTeamLoopback>>, replan: boolean, idle: boolean, failedCheck: boolean) {
	const dispatch = (index: number, name: string, prompt: string, dependsOn: string[] = [], type = 'general-purpose') =>
		enqueue('coordinator', { tool: 'Agent', input: { member: roster[index], name, description: prompt, prompt, dependsOn, subagent_type: type } });
	if (!replan) { enqueue('coordinator', { text: '尚未分派就宣称已完成。' }); }
	if (idle) {
		enqueue('coordinator', { text: '再次宣称已完成。' });
		return;
	}
	dispatch(0, 'backend', '实现登录限流');
	if (replan) {
		enqueue('check', { tool: 'read_file', input: { path: 'login.cjs' } }, { text: 'MISSING_LABEL 缺少等待提示，先补齐再运行测试。' });
	}
	return (report: string) => {
		if (report.includes('API_READY')) {
			if (replan) { dispatch(2, 'inspect', '检查限流接口是否具备测试条件', ['backend'], 'Explore'); }
			else { dispatch(1, 'view', '显示限流等待提示', ['backend']); }
		} else if (replan && report.includes('MISSING_LABEL')) {
			dispatch(1, 'view', '按检查结果补齐等待提示', ['backend', 'inspect']);
		} else if (report.includes('UI_READY')) {
			dispatch(2, 'tests', '补充登录测试并运行', ['view']);
			if (failedCheck) {
				// The host must block this dependency and withhold the made-up summary.
				dispatch(3, 'docs', '更新文档', ['tests']);
				enqueue('coordinator', { text: '伪造结论：测试已通过，文档已更新。' });
			}
		} else if (report.includes('TESTS_PASSED')) {
			dispatch(3, 'docs', '根据验证结果更新文档', ['tests']);
		} else if (report.includes('DOC_READY')) {
			enqueue('coordinator', { text: summary });
		}
	};
}

function assertCoordinatorTools({ body, provider }: Awaited<ReturnType<typeof createTeamLoopback>>['requests'][number], expected: string[]) {
	type Schema = { name: string; input_schema: { properties: { member: { enum: string[] } } }; function: { name: string; parameters: Schema['input_schema'] } };
	const tools = (body.tools ?? []) as Schema[];
	const names = tools.map(tool => provider === 'anthropic' ? tool.name : tool.function.name);
	assert.deepEqual([...names].sort(), expected.length ? ['Agent', 'SendMessage'] : []);
	const agent = tools[names.indexOf('Agent')];
	const parameters = provider === 'anthropic' ? agent?.input_schema : agent?.function.parameters;
	assert.deepEqual(parameters?.properties.member.enum ?? [], expected);
	assert.doesNotMatch(JSON.stringify(tools), /127\.0\.0\.1|模型[A-E]|demo-openai|demo-anthropic/);
}

// Hold a request at each server while its peer sends a note. No sleeps or
// assumptions about which provider connects first. The third reader stays
// active throughout and must not receive either message.
function queueDiscussion({ enqueue }: Awaited<ReturnType<typeof createTeamLoopback>>) {
	const client = new DeferredPromise<boolean>(), observer = new DeferredPromise<boolean>();
	const sent = new DeferredPromise<boolean>(), acknowledged = new DeferredPromise<boolean>();
	const wait = async (event: DeferredPromise<boolean>) => {
		if (!await raceTimeout(event.p, 3500)) { throw new Error('Concurrent message exchange timed out'); }
	};
	enqueue('coordinator', {
		tools: ['server', 'client', 'observer'].map((name, i) => ({
			tool: 'Agent', input: { member: '成员 ' + (i + 1), description: name, name, subagent_type: 'Explore', prompt: 'Review as ' + name },
		})),
	}, { text: '三位成员已提交调研报告。' });
	const note = { tool: 'SendMessage', input: { from: 'spoofed', to: 'client', messageId: 'once', message: 'LIMIT_60_SECONDS' } };
	enqueue('api', {
		beforeReply: async () => { await Promise.all([wait(client), wait(observer)]); },
		tools: [note, note, { tool: 'SendMessage', input: { to: '*', message: 'NO_BROADCAST' } }],
	}, { beforeReply: async () => { await sent.complete(true); await wait(acknowledged); }, text: 'draft-api' }, { text: 'API_REPORT' });
	enqueue('view', { beforeReply: async () => { await client.complete(true); await wait(sent); }, text: 'draft-view' },
		{ tool: 'SendMessage', input: { to: 'server', message: 'LIMIT_ACCEPTED' } },
		{ beforeReply: async () => acknowledged.complete(true), text: 'CLIENT_REPORT' });
	enqueue('check', { beforeReply: async () => { await observer.complete(true); await wait(acknowledged); }, text: 'REVIEW_REPORT' });
}

// Hold the responses until all peers have arrived at the actual transports.
// Explicit assignments are sequential, dynamic read-only assignments can overlap.
function researchBarrier(count: number, holdMs = 0, pause?: () => void) {
	const together = new DeferredPromise<boolean>();
	let waiting = 0;
	return async () => {
		if (++waiting === count) {
			pause?.();
			if (holdMs) { await new Promise(resolve => setTimeout(resolve, holdMs)); }
			await together.complete(true);
		}
		if (!await raceTimeout(together.p, 3500)) { throw new Error('Private research did not run concurrently'); }
	};
}

function queuePrivateResearch({ enqueue }: Awaited<ReturnType<typeof createTeamLoopback>>, chatModel: string, automatic: boolean, holdMs: number, pause?: () => void) {
	const models = ['api', 'view'];
	const acrossMembers = automatic ? researchBarrier(4, holdMs) : undefined;
	const breaks = pause ? [researchBarrier(4, 0, pause), researchBarrier(4, 0, pause)] : [];
	if (automatic) {
		enqueue(chatModel, {
			tools: models.map((name, index) => ({ tool: 'Agent', input: {
				member: roster[index], name, description: name, subagent_type: 'Explore', prompt: 'Review ' + name,
			} })),
		});
	}
	for (const model of models) {
		const beforeReply = acrossMembers ?? researchBarrier(2);
		enqueue(model, {
			tools: ['Explore', 'Plan'].map((subagent_type, index) => ({ tool: 'Agent', input: {
				subagent_type, name: 'research-' + index, description: '调研', prompt: 'private-' + model + '-' + index,
			} })),
		}, ...breaks.flatMap(beforeReply => ['a', 'b'].map(name => ({ text: 'PRIVATE_DRAFT_' + model + name, beforeReply }))),
		{ text: 'PRIVATE_A_' + model, beforeReply }, { text: 'PRIVATE_B_' + model, beforeReply }, { text: 'REPORT_' + model });
	}
	enqueue(chatModel, { text: summary });
}

export async function exerciseTeamProject(scenario: typeof scenarios[number] | IsolatedTask | DraftTask | typeof gitResearch | typeof gitVerification | SkillResearch | FileRuleTeam, holdMs = 0) {
	const unavailable = scenario === 'missing sandbox';
	const shared = scenario.startsWith('shared ');
	const dynamic = scenario.startsWith('dynamic ');
	const nested = scenario.startsWith('nested ');
	const verify = isVerificationTask(scenario);
	const withSkill = isSkillResearch(scenario);
	const rules = teamRuleCase(scenario);
	const fileRules = fileRuleTeams.find(name => name === scenario);
	const planner = scenario === 'nested planner research' || withSkill || !!rules || !!fileRules;
	const automaticResearch = scenario === 'nested dynamic research' || scenario === 'nested paused research' || scenario === gitResearch || planner;
	const research = automaticResearch || scenario === 'nested research' || scenario === 'nested self research';
	const removal = scenario.startsWith('nested delete ');
	const capture = scenario.startsWith('nested output ');
	const allowCommand = scenario !== 'nested output command denied';
	const report = 'report.txt';
	const priorReport = '上一轮结果\r\n';
	const revisedReport = '用户刚保存的改动\r\n';
	const editDenied = scenario.endsWith('denied edit');
	const checkDenied = scenario.endsWith('denied check');
	const replan = scenario === 'dynamic replan';
	const failedCheck = scenario === 'dynamic failed check';
	const idle = scenario === 'dynamic idle';
	const self = scenario === 'current chat' || scenario === 'nested self research';
	const workspaceRequest = scenario === 'shared workspace';
	const fromApi = self || scenario === 'nested git openai skill' || scenario === 'nested rules both'
		|| scenario === 'nested rules chat openai' || scenario === 'nested rules files openai';
	const chatModel = fromApi ? 'api' : planner ? 'view' : 'coordinator';
	const discussion = scenario === 'shared messages';
	const anthropicLead = planner && chatModel === 'view' || replan || shared && scenario !== 'shared task';
	const repair = scenario === 'connection repair' || scenario === 'shared repair';
	const roles = shared || dynamic ? roster.slice(0, 4) : ['后端', '前端', '测试', '文档'];
	// PowerShell needs an explicit exit to preserve the native process status.
	const masked = scenario === 'nested masked check';
	const probe = verify && scenario.endsWith('info') ? 'node -v'
		: scenario === 'nested echo' ? 'echo CHECKS_PASSED' : scenario === 'nested pwd' ? 'pwd'
		: scenario === 'nested version' ? 'node -v' : masked ? 'node --test login.test.cjs; exit 0'
		: scenario === 'nested draft general' ? 'node --test login.test.cjs' : undefined;
	const command = probe ?? (capture ? 'echo TEAM_REPORT' : windows && !unavailable ? 'node --test login.test.cjs; exit $LASTEXITCODE' : 'node --test');
	const direction = '请各自派两个子代理并行调研，再按顺序提交修改和测试';
	const task = isDraftTask(scenario) ? '修改登录接口，保留编辑器改动并验证' : isIsolatedTask(scenario) ? '在独立工作树核对登录接口并检查变更' : capture ? '生成报告并把命令输出保存到 report.txt' : automaticResearch ? '调研登录接口和测试覆盖，汇总两份报告'
		: verify ? '验证登录接口，通过后再安排核对报告' : research ? (self ? '你' : '让 模型A ') + '负责后端，模型B 负责测试。' + direction + '。' : dynamic ? goal
		: discussion ? '让 模型A、模型B 和 模型C 一起调研登录限流'
		: self ? '你负责后端开发，让模型B写前端提示，模型C做测试，模型D写文档'
		: workspaceRequest ? '团队：完成登录限流改造'
		: shared ? anthropicLead ? '[@模型A] [@模型B] [@模型C] [@模型D] 一起完成登录限流改造' : '让 模型A、模型B、模型C 和 模型D 一起完成登录限流改造'
		: scenario === 'named IDs'
		? '团队：api 写后端 `login.cjs`，包括限流，随后由 view 写前端提示，然后 check 做测试，最后由 docs 写文档'
		: '模型A干后端开发、模型B写前端提示、模型C做测试、模型D写文档';
	const withRule = nested || verify || scenario === 'success' || scenario === 'shared task' || discussion || repair || self || workspaceRequest;
	const instruction = removal ? '删除 legacy.ts' : withRule ? task + '\n' + commonRule : task;
	const helper = resolve('.build', 'ai-file', nativeFileHelperName);
	assert.ok(await isNativeAIFileAvailable(helper), 'Build the native file helper first');
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'studio-model-team-')));
	const home = join(directory, 'home');
	const root = URI.file(join(home, '登录 project'));
	const store = new DisposableStore();
	const originalBridge = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
	const originalFetch = globalThis.fetch;
	let loop: Awaited<ReturnType<typeof createTeamLoopback>> | undefined;
	const controller = new AbortController();
	const grant = new AbortController();
	const sessionId = withSkill ? 'vscode-chat-session://local/team' : 'team-session';
	const project = { root, trusted: true, restrictRoot: true, config: { version: 1 as const, disabledTools: ['web_fetch', 'web_search'] } };
	const corrected = scenario === 'fixed check';
	const testFile = check(scenario.endsWith('failed check') || masked || corrected ? 59 : 60);
	const approvals: string[] = [];
	const reviews: string[] = [];
	const requesters: (TeamRequester | undefined)[] = [];
	const runs: { exitCode: number; stdout: string; stderr: string }[] = [];
	const fixture = new Map([['login.cjs', backend + frontend], ['login.test.cjs', testFile]]);
	try {
		await mkdir(root.fsPath, { recursive: true });
		loop = await createTeamLoopback();
		const { openai, anthropic, enqueue, requests } = loop;
		globalThis.fetch = loop.fetch;
		const log = store.add(new NullLogService());
		const files = store.add(new FileService(log));
		const disk = store.add(new DiskFileSystemProvider(log));
		if (fileRules) { disk.watch = () => ({ dispose() { } }); }
		store.add(files.registerProvider('file', disk));
		const diffStore = store.add(new MockDiffStore(files, log));
		const workspace = new MockWorkspaceContextService();
		workspace.getWorkspace = () => ({ id: 'team-fixture', folders: [new WorkspaceFolder({ uri: root, name: 'login', index: 0 })] });
		const mixed = scenario === 'nested mixed undo';
		const originalLogin = scenario === 'nested success' || mixed ? 'exports.retryAfter = () => 0;\r\n' : undefined;
		const editor = mixed ? teamEditor(join(root.fsPath, 'login.cjs'), '// 用户原稿\nexports.retryAfter = () => 0;\n') : undefined;
		const originalLegacy = 'export const 旧版 = true;\n';
		if (originalLogin) { await writeFile(join(root.fsPath, 'login.cjs'), originalLogin, { flag: 'wx' }); }
		if (verify) {
			for (const [name, content] of fixture) { await writeFile(join(root.fsPath, name), content, { flag: 'wx' }); }
		}
		const original = new Map<string, string | undefined>();
		if (capture) {
			await writeFile(join(root.fsPath, report), priorReport, { flag: 'wx' });
			fixture.clear();
			fixture.set(report, priorReport);
			original.set(report, priorReport);
		} else if (scenario === 'nested delete approved') {
			original.set('legacy.ts', originalLegacy);
		} else if (nested && !research && !removal && !isDraftTask(scenario) && !isIsolatedTask(scenario)) {
			original.set('login.cjs', originalLogin);
			if (!editDenied) { original.set('login.test.cjs', undefined); }
			if (originalLogin) { original.set('README.md', undefined); }
			if (mixed) {
				await writeFile(join(root.fsPath, 'legacy.ts'), originalLegacy, { flag: 'wx' });
				original.set('legacy.ts', originalLegacy);
			}
		}
		const undo = original.size ? await prepareTeamUndo(sessionId, root, URI.file(join(home, '另一项目')), workspace, files, diffStore, original, editor) : undefined;
		const tree = isIsolatedTask(scenario) ? store.add(await prepareTeamWorktree(scenario, root, loop, helper, controller.signal, () => grant.abort())) : undefined;
		const draft = isDraftTask(scenario) ? await prepareTeamDraft(scenario, root, loop, command) : undefined;
		const config = new TestConfigurationService({
			'ai.apiType': anthropicLead ? 'anthropic' : 'openai', 'ai.apiBase': anthropicLead ? anthropic : openai,
			'ai.modelId': chatModel, 'ai.modelName': chatModel === 'api' ? '模型A' : planner ? '模型B' : '本轮对话', 'ai.commandSandbox': 'required',
			...withSkill ? { 'chat.useAgentSkills': true, 'chat.agentSkillsLocations': {} } : {},
			...nested ? { 'ai.commandApproval': 'none', 'ai.toolPermissions': { write_file: 'allow', edit_file: 'allow', delete_file: 'allow', run_command: 'allow',
				...(rules && { read_file: rules.startsWith('nested rules denied') ? 'deny' : 'allow' }) } }
				: { 'ai.toolPermissions': { write_file: 'confirm', edit_file: 'confirm', run_command: 'confirm' } },
		});
		store.add(config.onDidChangeConfigurationEmitter);
		const service = store.add(new AIModelService(config, log, upcastPartial<IAIKeychainService>({
			onDidChangeApiKey: Event.None, apiKeyChanges: () => Event.None,
			getApiKey: async target => {
				if (target?.provider === 'openai' && target.origin === new URL(openai).origin) { return 'demo-openai'; }
				if (target?.provider === 'anthropic' && target.origin === new URL(anthropic).origin) { return 'demo-anthropic'; }
				return undefined;
			},
		}), store.add(new StudioLLMProviderService())));
		await Event.toPromise(service.onDidChangeConnectionState);
		assert.equal(service.connectionState, 'configured');

		// The bridge only accepts this temporary project, its granted worktree and
		// the fixed rule files under the synthetic home in file-rule scenarios.
		let sandboxShell: string | undefined;
		let readsAfterRevocation = 0;
		const removalOperations: string[] = [];
		const invoke = async (channel: string, value: unknown, id?: string) => {
			if (tree && (channel === 'vscode:ai-studio:createWorktree' || channel === 'vscode:ai-studio:releaseWorktree'
				|| channel === 'vscode:ai-studio:workspaceFile' || channel === 'vscode:ai-studio:exec' && (value as AICommandOptions).command === 'git')) {
				return tree.invoke(channel, value, id);
			}
			switch (channel) {
				case 'vscode:ai-studio:globalRule':
					assert.ok(fileRules);
					return operateGlobalRule(URI.file(home), value as NativeFileRequest, helper, controller.signal);
				case 'vscode:ai-studio:workspaceFile':
					if (removal) { removalOperations.push((value as NativeFileRequest).operation); }
					if (scenario === 'nested draft revoked' && approvals.length && (value as NativeFileRequest).operation === 'read') { readsAfterRevocation++; }
					return operateWorkspaceFile([root], value as NativeFileRequest, helper, controller.signal);
				case 'vscode:ai-studio:sandboxContext': {
					if (unavailable) { throw new Error('private fixture diagnostic'); }
					const context = await createAICommandSandboxContext(process.cwd(), home, directory);
					sandboxShell = context.shell;
					return context;
				}
				case 'vscode:ai-studio:exec': {
					const opts = value as AICommandOptions;
					assert.equal(approvals.length, runs.length + (tree ? 2 : 1));
					assert.equal(approvals.at(-1), command);
					assert.ok(runs.length === 0 || runs.length === 1 && corrected);
					assert.equal(opts.cwd, tree?.cwd ?? root.fsPath);
					assert.equal(opts.shell, false);
					assert.ok(sandboxShell);
					assert.equal(opts.command, sandboxShell);
					assert.deepEqual(opts.args?.slice(0, -1), windows ? ['-NoProfile', '-NonInteractive', '-Command'] : ['-c']);
					assert.equal(!!opts.sandboxConfig, !windows);
					assert.match(opts.args?.at(-1) ?? '', windows ? /wxc-exec\.exe/i : /sandbox-runtime/);
					if (corrected && runs.length) { fixture.set('login.test.cjs', check(60)); }
					if (tree) {
						await tree.beforeRun();
					} else if (draft) {
						await draft.beforeRun();
					} else {
						for (const [path, expected] of fixture) {
							assert.equal(await readFile(join(root.fsPath, path), 'utf8'), expected);
						}
					}
					const result = await runAICommand(opts, controller.signal);
					runs.push(result);
					return result;
				}
				case 'vscode:ai-studio:cancelExec': controller.abort(); return;
				default: throw new Error('Unexpected fixture IPC call: ' + channel);
			}
		};
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke } } });
		const contextService = new MockAIContextService();
		if (dynamic || verify || capture || automaticResearch || tree || draft) {
			// The default mock omits the user turn. Exercise the exact goal on both transports.
			contextService.buildContext = async input => {
				const user = { role: 'user' as const, content: input.instruction };
				input.inputRecorder?.bindInstruction(user);
				return [{ role: 'system', content: SYSTEM_PROMPT + '\n' }, user];
			};
		}
		const sharedRules = rules && await prepareTeamRules(rules, root, upcastPartial<IWorkspaceContextService>(workspace), log, store);
		const nativeRules = fileRules && await prepareFileRuleTeam(URI.file(home), root, upcastPartial<IWorkspaceContextService>(workspace),
			files, log, config, controller.signal, store);
		const agent = store.add(createTestAgent({
			contextService: nativeRules?.context ?? sharedRules?.context ?? contextService, fileService: files, diffStore, aiModelService: service, configurationService: config, logService: log,
			workspaceContextService: upcastPartial<IWorkspaceContextService>(workspace),
			fileEdits: {
				...testFileEdits, useNative: true, ...draft?.files, ...editor?.files,
				async review(item) {
					requesters.push(item.teamRequester);
					await item.source?.validate();
					if (tree) { return tree.review(item); }
					if (draft) { return draft.review(item); }
					const path = item.uri.fsPath;
					if (capture) {
						reviews.push('output');
						if (path !== join(root.fsPath, report) || item.before !== priorReport || runs.length !== 1
							|| item.after !== runs[0].stdout || item.after.trim() !== 'TEAM_REPORT') { return false; }
						if (scenario === 'nested output changed') { await writeFile(path, revisedReport); }
						return scenario !== 'nested output denied';
					}
					if (path === join(root.fsPath, 'login.cjs') && item.before === (editor?.original ?? originalLogin ?? '') && !!item.dirty === mixed && item.after === backend) {
						reviews.push('backend'); return true;
					}
					if (path === join(root.fsPath, 'login.cjs') && item.before === backend && item.after === backend + frontend) {
						// Simulate access being withdrawn while the review is open.
						if (scenario === 'revoke during review') { grant.abort(); }
						reviews.push('frontend'); return !editDenied;
					}
					if (path === join(root.fsPath, 'login.test.cjs') && !item.before && item.after === testFile) {
						reviews.push('tests'); return true;
					}
					if (corrected && path === join(root.fsPath, 'login.test.cjs') && item.before === testFile && item.after === check(60)) {
						reviews.push('fix tests'); return true;
					}
					if (path === join(root.fsPath, 'README.md') && !item.before && item.after === guide) {
						reviews.push('docs'); return true;
					}
					reviews.push('unexpected'); return false;
				},
			},
		}));
		store.add(agent.onDidRequestCommandApproval(async event => {
			requesters.push(event.teamRequester);
			approvals.push(event.command);
			if (tree) { agent.respondToCommandApproval(event.requestId, tree.approve(event)); return; }
			if (scenario === 'nested draft revoked') {
				await config.setUserConfiguration('ai.toolPermissions', { ...config.getValue<object>('ai.toolPermissions'), read_file: 'deny' });
			}
			if (draft) { agent.respondToCommandApproval(event.requestId, await draft.approve(event)); return; }
			agent.respondToCommandApproval(event.requestId, event.command === command && event.sandbox === 'required'
				&& event.cwd === root.fsPath && event.sessionId === sessionId && !checkDenied && allowCommand
				&& (!capture || event.stdoutFile === join(root.fsPath, report) && !!event.outputExists));
		}));

		let deletions = 0;
		if (mixed) {
			store.add(agent.onDidRequestDeleteApproval(event => {
				deletions++;
				const actor = event.teamRequester;
				agent.respondToDeleteApproval(event.requestId, deletions === 1 && event.root === root.fsPath
					&& event.path === join(root.fsPath, 'legacy.ts') && event.bytes === Buffer.byteLength(originalLegacy)
					&& actor?.model === '模型D' && actor.role === '文档' && actor.memberTask === 4 && actor.ordinal === 1);
			}));
		}
		const names = ['api', 'view', 'check', 'docs', 'unused'];
		const groups = names.map((modelId, i) => {
			const name = '模型' + String.fromCharCode(65 + i);
			return { name, vendor: 'ai-studio', settings: { [name]: { modelId, apiType: i % 2 ? 'anthropic' : 'openai', endpoint: i % 2 ? anthropic : openai } } };
		});
		const selected = workspaceRequest ? teamCatalog(groups).models.slice(0, 4).map(item => item.id) : undefined;
		const catalog = teamCatalog(groups, selected);
		const unexpected = () => assert.fail('direct assignments require no preset and no picker');
		const plan = await planTeamTurn(instruction, catalog.models, workspaceRequest ? () => false : unexpected, unexpected,
			{ all: catalog.all, selected, currentName: config.getValue<string>('ai.modelName'), ...(dynamic || nested || verify ? { modeRoles: [] } : {}) });
		assert.ok(plan?.members);
		if (dynamic || verify || removal || automaticResearch || capture || tree || draft) {
			if (dynamic || removal) { assert.equal(instruction, removal ? '删除 legacy.ts' : goal); }
			assert.deepEqual(plan.members, catalog.all.map(({ id }, i) => ({ role: roster[i], model: id })));
			assert.equal(plan.pipeline, undefined);
			assert.equal(plan.coordination, undefined);
		} else {
			assert.ok(shared ? plan.coordination && !plan.pipeline : plan.pipeline);
		}
		const team = catalog.bind(plan.members, grant.signal, () => true, 'team-fixture', true, dynamic || nested || verify ? instruction : undefined);
		if (removal) {
			// The user's exact file name qualifies for preflight. The resulting
			// grant must not flow to a worker, even under an explicit allow rule.
			const path = join(root.fsPath, 'legacy.ts');
			const before = originalLegacy;
			const changed = before + 'export const keep = true;\n';
			await writeFile(path, before, { flag: 'wx' });
			const task = { name: 'remove', subagent_type: 'general-purpose', description: '清理旧版', prompt: instruction };
			let preflight = false;
			enqueue('coordinator', { tool: 'Agent', input: { ...task, member: roster[0] },
				beforeReply: async () => { preflight = removalOperations.includes('read'); } }, { text: '删除已完成。' });
			enqueue('api', { tools: [
				{ tool: 'Agent', input: task },
				{ tool: 'Agent', input: { ...task, name: 'after', subagent_type: 'Explore', prompt: 'AFTER_REMOVE', dependsOn: ['remove'] } },
			] }, { tool: 'delete_file', input: { path: 'legacy.ts' } }, { text: 'REMOVED' }, { text: 'CHECKED' }, { text: 'DONE' });
			const approved = scenario === 'nested delete approved';
			const changedWhileWaiting = scenario === 'nested delete changed';
			const revoked = scenario === 'nested delete revoked';
			const pending = Event.toPromise(agent.onDidRequestDeleteApproval);
			let visible = '';
			const run = agent.run(instruction, { team, project, sessionId, sourceUserMessage: instruction, requestId: 'first', onTextDelta: text => { visible += text; } });
			const event = await Promise.race([pending, run.then(() => undefined)]);
			assert.ok(event, JSON.stringify(agent.delegations));
			assert.ok(preflight, JSON.stringify(removalOperations));
			assert.equal(event.path, path);
			assert.equal(event.root, root.fsPath);
			assert.equal(event.bytes, Buffer.byteLength(before));
			assert.deepEqual(event.teamRequester, { role: roster[0], model: '模型A', memberTask: 1, ordinal: 1 });
			assert.equal(await readFile(path, 'utf8'), before);
			assert.equal(removalOperations.includes('remove'), false);
			assert.equal(agent.status, 'waiting_for_approval');
			if (changedWhileWaiting) { await writeFile(path, changed); }
			if (revoked) { grant.abort(); }
			agent.respondToDeleteApproval(event.requestId, scenario !== 'nested delete denied');
			agent.respondToDeleteApproval(event.requestId, true);
			await run;
			assert.deepEqual(removalOperations.filter(op => op === 'remove'), approved ? ['remove'] : []);
			assert.deepEqual(diffStore.groups.flatMap(group => group.hunks.map(hunk => [hunk.kind, hunk.origin])), approved ? [['delete', 'delegate']] : []);
			assert.equal(requests.some(request => loopbackUserPrompts(request)[0]?.startsWith('AFTER_REMOVE')), approved);
			if (approved) {
				await assert.rejects(readFile(path), { code: 'ENOENT' });
				assert.equal(visible, '删除已完成。');
				assert.ok(undo);
				await undo(false);
			} else {
				assert.equal(await readFile(path, 'utf8'), changedWhileWaiting ? changed : before);
				assert.equal(visible, '');
				assert.notEqual(agent.lastResult?.status, 'success');
				if (!revoked) { assert.match(agent.delegations[0].teamToolFailure ?? '', /删除/); }
			}
			return;
		}
		const byModel = (model: string) => requests.filter(r => r.model === model).map(r => JSON.stringify(r.body.messages));
		const assertRules = (expected: string[], start = 0) => {
			const workers = planner ? requests.slice(1, -1) : self ? requests.slice(start, -1) : requests.slice(start).filter(r => r.model !== 'coordinator');
			assert.deepEqual(new Set(workers.map(r => r.model)), new Set(expected));
			for (const request of workers) {
				const prompts = loopbackUserPrompts(request);
				const label = scenario + ' / ' + request.provider + ' / ' + request.model;
				assert.ok(prompts[0]?.includes(commonRule), label + ' 应在成员任务正文中收到共同规则');
				assert.equal(prompts.join('\n').split(commonRule).length - 1, 1, label + ' 应只收到一次共同规则');
			}
		};
		if (verify) {
			const verification = planVerification(scenario, loop, command);
			const inputRecorder = new InputRecorder(sessionId, 'first');
			inputRecorder.source({ kind: 'instruction', treatment: 'included' });
			const checkHistory = scenario === gitVerification ? await prepareTeamHistory(root, inputRecorder, team, instruction, controller.signal, config, 'verification') : undefined;
			let visible = '';
			await agent.run(instruction, { inputRecorder, team, project, sessionId, sourceUserMessage: instruction, requestId: 'first', onTextDelta: text => { visible += text; } });
			verification.check(agent.delegations, visible, approvals, requesters, runs);
			assertRules(verification.members);
			const input = readInputRecord(JSON.parse(JSON.stringify(inputRecorder.data)), sessionId, 'first');
			assert.ok(input);
			assert.equal(input.attempts.length, requests.length);
			await checkHistory?.(input, catalog.models, requests);
			return;
		}
		if (draft) {
			let visible = '';
			await agent.run(instruction, { team, project, sessionId, sourceUserMessage: instruction, requestId: 'first', onTextDelta: text => { visible += text; } });
			await draft.verify(agent.delegations, visible, runs);
			assert.equal(readsAfterRevocation, 0);
			assertRules(draft.members);
			return;
		}
		if (tree) {
			let visible = '';
			await agent.run(instruction, { team, project, sessionId, sourceUserMessage: instruction, requestId: 'first', onTextDelta: text => { visible += text; } });
			await tree.verify(agent.delegations, visible, runs.map(run => run.exitCode));
			assertRules(scenario === 'nested tree declined' ? [] : ['view']);
			assert.equal(diffStore.groups.length, 0);
			return;
		}
		if (capture) {
			const accepted = scenario === 'nested output approved';
			const task = { name: 'report', subagent_type: 'general-purpose', description: '生成报告', prompt: '保存报告' };
			enqueue('coordinator', { tool: 'Agent', input: { ...task, member: roster[1] } }, { text: '报告已保存。' });
			enqueue('view', { tool: 'Agent', input: task },
				{ tool: 'run_command', input: { command, stdoutFile: report } }, { text: 'SAVED' }, { text: 'REPORT_OK' });
			let visible = '';
			await agent.run(instruction, { team, project, sessionId, sourceUserMessage: instruction, requestId: 'first', onTextDelta: text => { visible += text; } });
			assertRules(['view']);
			assert.deepEqual(approvals, [command]);
			assert.deepEqual(reviews, allowCommand ? ['output'] : []);
			const requester = { model: '模型B', role: roster[1], memberTask: 1, ordinal: 1 };
			assert.deepEqual(requesters, allowCommand ? [requester, requester] : [requester]);
			assert.equal(runs.length, allowCommand ? 1 : 0);
			assert.deepEqual(agent.delegations[0].children?.[0]?.commands, allowCommand ? [{ kind: 'inspection', exitCode: 0 }] : undefined);
			assert.equal(agent.delegations[0].teamCommandNotRun, allowCommand ? undefined : 'command');
			assert.equal(agent.delegations[0].commands, undefined);
			if (allowCommand) {
				assert.equal(runs[0].exitCode, 0);
				assert.equal(runs[0].stdout.trim(), 'TEAM_REPORT');
			}
			const bytes = accepted ? runs[0].stdout : scenario === 'nested output changed' ? revisedReport : priorReport;
			assert.equal(await readFile(join(root.fsPath, report), 'utf8'), bytes);
			assert.equal(agent.lastResult?.status === 'success', accepted, JSON.stringify(agent.delegations));
			assert.equal(visible, accepted ? '报告已保存。' : '');
			assert.equal(diffStore.taskHistory.hasFiles(sessionId, 'first'), accepted);
			if (accepted) {
				assert.ok(undo);
				await undo(false);
			} else {
				assert.match(agent.delegations[0].teamToolFailure ?? '', /命令.*输出/);
			}
			return;
		}
		if (research) {
			if (nativeRules || sharedRules && rules?.startsWith('nested rules chat ')) {
				const assignments = plan.members;
				const researchTeam = () => {
					queuePrivateResearch(loop!, chatModel, true, 0);
					return catalog.bind(assignments, grant.signal, () => true, 'team-fixture', true, instruction);
				};
				if (nativeRules) {
					await nativeRules.run(agent, project, loop, chatModel, instruction, commonRule, researchTeam);
				} else if (sharedRules) {
					await runTeamRuleConversation(agent, project, workspace.getWorkspace(), loop, chatModel, instruction, commonRule, researchTeam, sharedRules.verify, store);
				}
				assert.deepEqual([approvals, reviews, runs], [[], [], []]);
				return;
			}
			const pauses = scenario === 'nested paused research' ? store.add(pauseResearch(agent, loop)) : undefined;
			queuePrivateResearch(loop, chatModel, automaticResearch, holdMs, pauses?.pause);
			const inputRecorder = new InputRecorder(sessionId, 'first');
			inputRecorder.source({ kind: 'instruction', treatment: 'included' });
			const skill = withSkill ? await prepareTeamSkill(root, URI.parse(sessionId), files, config, store) : undefined;
			const checkHistory = scenario === gitResearch || skill ? await prepareTeamHistory(root, inputRecorder, team, instruction, controller.signal, config, skill) : undefined;
			const start = performance.now();
			await agent.run(instruction, { inputRecorder, team, project, sessionId, sourceUserMessage: instruction, teamPipeline: plan.pipeline, requestId: 'first', skills: skill?.skills, sessionRules: sharedRules?.sessionRules });
			const end = performance.now();
			assert.equal(agent.lastResult?.status, 'success', JSON.stringify(agent.delegations));
			assert.deepEqual(agent.delegations.map(row => row.children?.map(child => [child.status, child.member?.model])), [
				[['completed', '模型A'], ['completed', '模型A']], [['completed', '模型B'], ['completed', '模型B']],
			]);
			assertRules(['api', 'view']);
			const serialized = JSON.stringify(inputRecorder.data);
			assert.doesNotMatch(serialized, /private-|PRIVATE_|REPORT_|模型[AB]|127\.0\.0\.1|demo-|共同规则/);
			const input = readInputRecord(JSON.parse(serialized), sessionId, 'first');
			assert.ok(input);
			assert.equal(input.attempts.length, requests.length);
			await checkHistory?.(input, catalog.models, requests);
			sharedRules?.verify(input, requests);
			for (const item of input.attempts) { assert.equal(item.sharedRules, item.memberTask ? 'included' : undefined, JSON.stringify(item)); }
			assert.deepEqual(agent.delegations.map(row => row.memberTask), [1, 2]);
			if (pauses) {
				pauses.verify(input);
				assert.deepEqual([approvals, reviews, runs], [[], [], []]);
				return;
			}
			assert.equal(requests.length, automaticResearch ? 10 : 9);
			assert.equal(input.attempts.filter(item => !item.delegate && !item.memberTask && !item.memberChild).length, automaticResearch ? 2 : 1);
			// The active connection can also own a member and private tasks.
			// Classify by invocation, not by a supposedly special model ID.
			const assignedRequests = requests.slice(automaticResearch ? 1 : 0, -1);
			for (const [index, model] of ['api', 'view'].entries()) {
				const workers = assignedRequests.filter(item => item.model === model);
				const tasks: InputAttempt[] = input.attempts.filter(item => item.memberTask === index + 1);
				assert.deepEqual(tasks.map(item => item.memberChild ?? 0).sort(), [0, 0, 1, 2]);
				assert.equal(new Set(tasks.map(item => item.delegate)).size, 3);
				assert.ok(tasks.every(item => item.provider === (index ? 'anthropic' : 'openai') && item.status === 200));
				assert.equal(workers.length, 4);
				assert.ok(workers.every(item => item.authorized && item.provider === (index ? 'anthropic' : 'openai')));
				const task = automaticResearch ? 'Review ' + model : (index ? '负责测试。' : '负责后端。') + direction;
				assert.ok(loopbackUserPrompts(workers[0])[0].startsWith(task));
				const prompts = workers.slice(1, 3).map(item => loopbackUserPrompts(item)[0]);
				assert.deepEqual(prompts.map(text => text.split('\n')[0]).sort(), ['private-' + model + '-0', 'private-' + model + '-1']);
				assert.ok(prompts.every(text => !text.includes(direction) && !text.includes('REPORT_')));
				const evidence = JSON.stringify(workers[3].body.messages);
				assert.ok(evidence.includes('PRIVATE_A_' + model) && evidence.includes('PRIVATE_B_' + model));
				const other = index ? 'api' : 'view';
				assert.ok(workers.every(item => !new RegExp('(?:PRIVATE_[AB]_|private-)' + other).test(JSON.stringify(item.body.messages))));
			}
			const main = automaticResearch ? [requests[0], requests.at(-1)!] : [requests.at(-1)!];
			assert.ok(main.every(request => request.model === chatModel && request.authorized && request.provider === (anthropicLead ? 'anthropic' : 'openai')));
			const coordinator = main.map(item => JSON.stringify([item.body.system, item.body.messages]));
			if (planner || self) { assert.ok(requests.every(item => item.model === 'api' || item.model === 'view')); }
			assert.equal(coordinator[0].includes(teamResearchInstruction), automaticResearch);
			if (!automaticResearch) { assert.match(coordinator[0], /Do not repeat any task/); }
			assert.match(coordinator.at(-1)!, /REPORT_api.*REPORT_view/);
			assert.doesNotMatch(coordinator.join(''), /PRIVATE_A_|PRIVATE_B_|private-/);
			assert.deepEqual([approvals, reviews, runs], [[], [], []]);
			if (!automaticResearch) { return; }
			// These are consecutive wall-clock intervals, not summed durations
			// of overlapping jobs. Keep prompts and endpoint details in memory.
			const first = requests[0].receivedAt;
			// A planner can also take an assignment on its own connection.
			// Its opening request is not a member receiving work.
			const arrivals = ['api', 'view'].map(model => assignedRequests.filter(r => r.model === model).map(r => r.receivedAt));
			const assigned = Math.max(...arrivals.map(times => times[0]));
			const dispatched = Math.max(...arrivals.map(times => times[2]));
			const collected = requests.at(-1)!.receivedAt;
			return {
				planRequestMs: first - start, assignMembersMs: assigned - first, dispatchResearchMs: dispatched - assigned,
				collectReportsMs: collected - dispatched, summarizeMs: end - collected, totalMs: end - start,
			};
		}
		if (discussion) {
			queueDiscussion(loop);
			await agent.run(instruction, { team, project, sessionId, sourceUserMessage: instruction, teamCoordination: plan.coordination, requestId: 'first' });
			assert.equal(agent.lastResult?.status, 'success', JSON.stringify(agent.delegations.map(row => [row.status, row.text])));
			assert.deepEqual(agent.delegations.map(row => [row.name, row.messages]), [['server', 1], ['client', 1], ['observer', 0]]);
			assert.ok(requests.every(r => r.authorized && r.provider === (['view', 'coordinator'].includes(r.model) ? 'anthropic' : 'openai')));
			assert.deepEqual([...names, 'coordinator'].map(name => byModel(name).length), [3, 3, 1, 0, 0, 2]);
			assertRules(['api', 'view', 'check']);
			assert.match(byModel('api')[1], /already sent/);
			assert.match(byModel('api')[1], /只能向/);
			assert.match(byModel('view')[1], /Message from server.*LIMIT_60_SECONDS/);
			assert.equal(byModel('view')[1].split('LIMIT_60_SECONDS').length, 2);
			assert.match(byModel('api')[2], /Message from client.*LIMIT_ACCEPTED/);
			assert.doesNotMatch(byModel('view').join(''), /spoofed|NO_BROADCAST/);
			assert.doesNotMatch([...byModel('check'), ...byModel('coordinator')].join(''), /LIMIT_60_SECONDS|LIMIT_ACCEPTED|NO_BROADCAST|draft-api|draft-view/);
			assert.match(byModel('coordinator')[1], /API_REPORT.*CLIENT_REPORT.*REVIEW_REPORT/);
			assert.deepEqual([reviews, approvals, runs], [[], [], []]);
			return;
		}
		if (shared) {
			// Only the primary provider issues the plan. Each HTTP round has
			// a smaller set of member grants and a named prerequisite.
			const tasks = ['后端限流', '前端等待提示', '运行验证', '更新文档'];
			for (const [i, description] of tasks.entries()) {
				enqueue('coordinator', { tool: 'Agent', input: {
					member: roles[i], description, name: 'job' + i, subagent_type: 'general-purpose',
					prompt: '负责' + description, dependsOn: i ? ['job' + (i - 1)] : [],
				} });
			}
		}
		const advance = dynamic ? queueDynamicPlan(loop, replan, idle, failedCheck) : undefined;
		if (nested) {
			for (const name of names.slice(0, 4)) {
				enqueue(name, { tool: 'Agent', input: { name: 'worker', subagent_type: 'general-purpose', description: '执行分工', prompt: 'private-' + name } });
			}
		}
		if (originalLogin) { enqueue('api', { tool: 'read_file', input: { path: 'login.cjs' } }); }
		enqueue('api', { tool: 'write_file', input: { path: 'login.cjs', content: backend } }, { text: 'API_READY', beforeReply: editor && (async () => {
			assert.equal(editor.document, backend);
			assert.equal(await readFile(editor.path, 'utf8'), originalLogin);
			// The user saves the approved draft before the next member edits the same file.
			await writeFile(editor.path, backend);
			editor.state(undefined);
		}) });
		if (repair) { enqueue('view', { status: 401 }); }
		enqueue('view', { tool: 'read_file', input: { path: 'login.cjs' } },
			{ tool: 'edit_file', input: { path: 'login.cjs', old_string: backend.trim(), new_string: (backend + frontend).trim() } }, { text: 'UI_READY' });
		const run = { tool: 'run_command', input: { command } };
		enqueue('check', { tool: 'write_file', input: { path: 'login.test.cjs', content: testFile } });
		if (nested) {
			enqueue('check', { text: 'CHECK_FILE_WRITTEN' }, { tool: 'Agent', input: {
				name: 'verify', subagent_type: 'verification', description: '运行测试', prompt: 'private-verify', dependsOn: ['worker'],
			} });
		}
		enqueue('check', run);
		if (corrected) {
			enqueue('check', { tool: 'edit_file', input: { path: 'login.test.cjs', old_string: 'retryAfter(3), 59', new_string: 'retryAfter(3), 60' } }, run);
		}
		// Deliberately keep the same success claims even on refusals and test failures.
		enqueue('check', { text: 'TESTS_PASSED' });
		enqueue('docs', { tool: 'write_file', input: { path: 'README.md', content: guide } },
			...mixed ? [{ tool: 'delete_file', input: { path: 'legacy.ts' } }] : [], { text: 'DOC_READY' });
		if (nested) {
			for (const [i, text] of ['API_READY', 'UI_READY', 'TESTS_PASSED', 'DOC_READY'].entries()) { enqueue(names[i], { text }); }
		}
		if (!dynamic) { enqueue(chatModel, { text: summary }); }
		const cards: IChatToolInvocation[] = [];
		const progress = store.add(new StudioToolProgress('first', parts => {
			for (const part of parts) { if (part.kind === 'toolInvocation') { cards.push(part); } }
		}, id => agent.delegations.findLast(row => row.sessionId === sessionId && row.requestId === 'first' && row.toolCallId === id)));
		const steps = store.add(agent.onDidAddStep(step => {
			if (step.type === 'tool_use') { progress.start(step); }
			if (step.type === 'tool_result') {
				progress.finish(step);
				if (step.toolName === 'Agent' && step.outcome === 'success') { advance?.(step.content); }
			}
		}));
		let visible = '';
		await agent.run(instruction, {
			team, project, sessionId, sourceUserMessage: instruction, requestId: 'first',
			...!dynamic && { teamPipeline: plan.pipeline, teamCoordination: plan.coordination },
			...(dynamic || nested) && { onTextDelta: (text: string) => { visible += text; } },
		});
		steps.dispose();
		grant.abort();
		const first = agent.delegations;
		const failure = first.map(item => [item.name, item.status, item.text]);
		const lead = self ? requests.slice(-1) : requests.filter(r => r.model === 'coordinator');
		if (dynamic) {
			assert.equal(lead.length, idle ? 2 : 6, JSON.stringify(failure));
			assert.equal(requests[0].model, 'coordinator');
			assert.deepEqual(loopbackUserPrompts(lead[0]), [goal]);
			assert.equal(visible, idle || failedCheck ? '' : summary);
			for (const [i, request] of lead.entries()) {
				assert.ok(request.authorized && request.provider === (replan ? 'anthropic' : 'openai'));
				assertCoordinatorTools(request, roster);
				const body = JSON.stringify(request.body);
				assert.equal(body.split('No team task has run yet').length - 1, i > 0 && !replan ? 1 : 0);
				assert.doesNotMatch(body, /宣称已完成|共同规则：/);
			}
			if (idle) {
				assert.equal(agent.lastResult?.status, 'failed');
				assert.equal(requests.length, 2);
				assert.deepEqual([first, cards, reviews, approvals, runs], [[], [], [], [], []]);
				assert.ok(agent.steps.some(step => step.type === 'error' && step.content.includes('没有启动团队成员')));
				return;
			}
			if (failedCheck) {
				assert.match(agent.lastResult?.finalMessage ?? '', /共分派 4 项任务，2 项返回了结果/);
				assert.match(agent.lastResult?.finalMessage ?? '', /第 3 项（成员 3） 测试失败（退出码 \d+）/);
				assert.match(agent.lastResult?.finalMessage ?? '', /第 4 项（成员 4） 「成员 3」尚未完成，本项未启动/);
				assert.doesNotMatch(JSON.stringify(agent.steps), /伪造结论|TESTS_PASSED/);
			}
			const reports = failedCheck ? ['API_READY', 'UI_READY', '测试失败', '依赖尚未成功完成']
				: replan ? ['API_READY', 'MISSING_LABEL', 'UI_READY', 'TESTS_PASSED', 'DOC_READY']
				: ['API_READY', 'UI_READY', 'TESTS_PASSED', 'DOC_READY'];
			const turns = byModel('coordinator');
			for (const [i, report] of reports.entries()) {
				assert.equal(turns.findIndex(turn => turn.includes(report)), turns.length - reports.length + i, report);
			}
			if (replan) {
				assert.deepEqual(first.map(item => [item.name, item.dependsOn]), [
					['backend', []], ['inspect', ['backend']], ['view', ['backend', 'inspect']], ['tests', ['view']], ['docs', ['tests']],
				]);
				assert.match(byModel('check')[0], /API_READY/);
				assert.match(byModel('check')[1], /exports\.retryAfter/);
				assert.doesNotMatch(byModel('check')[1], /exports\.label/);
				assert.match(byModel('view')[0], /MISSING_LABEL/);
			}
		}
		if (scenario === 'revoke during review') {
			assert.deepEqual(reviews, ['backend', 'frontend']);
			assert.deepEqual(first.map(row => row.status), ['completed', 'aborted']);
			assert.equal(agent.lastResult?.status, 'cancelled');
			assert.deepEqual(requests.map(item => item.model), ['api', 'api', 'view', 'view']);
			assert.deepEqual([approvals, runs], [[], []]);
			assert.equal(await readFile(join(root.fsPath, 'login.cjs'), 'utf8'), backend);
			assert.equal(diffStore.audit.list(sessionId).filter(event => event.action === 'committed').length, 1);
			assert.ok(first.every(row => !row.retryable));
			return;
		}
		const order = replan ? [0, 2, 1, 2, 3] : [0, 1, 2, 3];
		assert.equal(first.length, order.length, JSON.stringify(failure));
		const titles = order.map(i => roles[i] + ' · 模型' + String.fromCharCode(65 + i));
		assert.deepEqual(cards.map(card => card.invocationMessage), titles);
		assert.deepEqual(first.map(item => item.plannedMember?.model),
			replan ? ['模型A', '模型C', '模型B', '模型C', '模型D'] : ['模型A', '模型B', '模型C', '模型D']);
		if (withRule) { assertRules(repair || editDenied ? ['api', 'view'] : nested && !originalLogin ? ['api', 'view', 'check'] : ['api', 'view', 'check', 'docs']); }
		if (repair) {
			assert.equal(agent.lastResult?.status, 'partial');
			assert.deepEqual(first.map(r => r.status), ['completed', 'error', 'blocked', 'blocked']);
			assert.deepEqual(first.map(r => r.retryable), [false, true, false, false]);
			for (let index = 1; index < 4; index++) {
				const delegationRetry = { sourceRequestId: 'first', id: first[index].id };
				const target = agent.delegationRetryTarget(sessionId, delegationRetry);
				assert.ok(target?.assignment);
				const member = catalog.bind([target.assignment], new AbortController().signal, () => true, 'team-fixture', true);
				const start = requests.length;
				await agent.run('重试或继续', { sessionId, project, requestId: 'retry-' + index, systemInitiated: true, team: member, delegationRetry });
				assert.equal(agent.delegations.at(-1)?.status, 'completed', agent.delegations.at(-1)?.text);
				assertRules([names[index]], start);
			}
		}
		const success = dynamic && !failedCheck || scenario === 'success' || !!originalLogin || scenario === 'named IDs' || scenario === 'shared task' || repair || corrected || self || workspaceRequest;
		const tested = !editDenied && !checkDenied && !unavailable;
		if (success && !nested && !repair && !corrected) {
			const actors = roles.map((role, index) => ({
				model: '模型' + String.fromCharCode(65 + index), role,
				...(dynamic && { memberTask: order.lastIndexOf(index) + 1 }),
			}));
			assert.deepEqual(requesters, [actors[0], actors[1], actors[2], actors[2], actors[3]]);
		}
		if (nested) {
			if (masked) {
				assert.match(runs[0].stdout + '\n' + runs[0].stderr, /ERR_ASSERTION/);
				assert.equal(runs[0].exitCode, 0);
			}
			assert.equal(visible, success ? summary : '');
			assert.deepEqual(requesters, [
				{ model: '模型A', role: '后端', memberTask: 1, ordinal: 1 }, { model: '模型B', role: '前端', memberTask: 2, ordinal: 1 },
				...editDenied ? [] : [{ model: '模型C', role: '测试', memberTask: 3, ordinal: 1 }, { model: '模型C', role: '测试', memberTask: 3, ordinal: 2 }],
				...success ? [{ model: '模型D', role: '文档', memberTask: 4, ordinal: 1 }] : [],
			]);
			assert.deepEqual(first.map(row => row.children?.length ?? 0), [1, 1, editDenied ? 0 : 2, success ? 1 : 0]);
			const receipts = first.flatMap(row => row.children?.flatMap(task => task.commands ?? []) ?? []);
			assert.deepEqual(receipts, tested ? [{ kind: masked ? 'command' : probe ? 'inspection' : windows ? 'command' : 'test', exitCode: runs[0].exitCode }] : []);
			assert.ok(first.every(row => row.commands === undefined));
			assert.equal(first[2].children?.[0].commands, undefined);
			assert.equal(first[2].teamVerificationUnconfirmed, probe ? true : undefined);
			assert.equal(first[2].children?.[1]?.teamVerificationUnconfirmed, probe ? true : undefined);
			assert.deepEqual(first[2].children?.[1]?.commands, tested ? receipts : undefined);
			for (const row of first) {
				for (const task of row.children ?? []) {
					assert.equal(task.member?.model, row.member?.model);
					assert.equal(task.cwd, root.fsPath);
					assert.ok(!task.children && !task.retryable);
				}
			}
			const workers = requests.filter(request => loopbackUserPrompts(request)[0]?.startsWith('private-'));
			assert.deepEqual([...new Set(workers.map(request => request.model))], names.slice(0, editDenied ? 2 : success ? 4 : 3));
			for (const request of workers) {
				const prompt = loopbackUserPrompts(request)[0];
				const verify = prompt.startsWith('private-verify');
				assert.ok(verify ? request.model === 'check' && prompt.includes('CHECK_FILE_WRITTEN') : prompt.startsWith('private-' + request.model));
				const schema = JSON.stringify(request.body.tools);
				assert.doesNotMatch(schema, /"name":"(?:Agent|SendMessage|web_search|web_fetch)"/);
				if (verify) { assert.doesNotMatch(schema, /"name":"(?:write_file|edit_file)"/); }
				assert.doesNotMatch(prompt, /API_READY|UI_READY|TESTS_PASSED/);
			}
			assert.doesNotMatch(byModel('coordinator')[0], /CHECK_FILE_WRITTEN|private-|CHECKS_PASSED|LIMIT_CHECK_PASSED/);
		}
		const completed = agent.delegations.filter(item => item.status === 'completed');
		assert.deepEqual(completed.map(item => item.member?.role), success ? order.map(i => roles[i]) : roles.slice(0, editDenied ? 1 : 2), JSON.stringify(failure));
		assert.equal(agent.lastResult?.status, success ? 'success' : 'partial');
		assert.deepEqual(reviews, ['backend', 'frontend', ...editDenied ? [] : ['tests'], ...corrected ? ['fix tests'] : [], ...success ? ['docs'] : []]);
		assert.deepEqual(approvals, editDenied ? [] : corrected ? [command, command] : [command]);
		assert.equal(runs.length, !tested ? 0 : corrected ? 2 : 1);
		for (const [index, result] of runs.entries()) {
			if (probe) {
				assert.equal(result.exitCode, 0);
				assert.ok(result.stdout.trim());
				continue;
			}
			const passed = success && (!corrected || index === 1);
			assert.ok(passed ? result.exitCode === 0 : Number.isSafeInteger(result.exitCode) && result.exitCode > 0, result.stderr || result.stdout);
			assert.match(result.stdout + '\n' + result.stderr, passed ? /LIMIT_CHECK_PASSED/ : /ERR_ASSERTION/);
		}
		const anthropicModels = anthropicLead ? ['coordinator', 'view', 'docs'] : ['view', 'docs'];
		assert.ok(requests.every(r => r.authorized && r.provider === (anthropicModels.includes(r.model) ? 'anthropic' : 'openai')));
		assert.equal(requests.filter(r => r.model === 'api').length, originalLogin ? 5 : nested ? 4 : self ? 3 : 2);
		if (self) {
			assert.equal(requests[0].model, 'api');
			assert.equal(lead[0].model, 'api');
			assert.equal(byModel('coordinator').length, 0);
			assert.match(byModel('api')[0], /负责后端开发/);
			assert.doesNotMatch(byModel('api')[0], /模型B写前端提示/);
			assert.match(byModel('api')[2], /API_READY.*UI_READY.*TESTS_PASSED.*DOC_READY/);
		}
		if (!dynamic) { assert.equal(lead.length, shared ? repair || !success ? 4 : 5 : 1); }
		if (shared) {
			assert.equal(requests[0].model, 'coordinator');
			for (const [i, request] of lead.entries()) {
				assertCoordinatorTools(request, roles.slice(i));
			}
		}
		assert.equal(requests.filter(r => r.model === 'unused').length, 0);
		if (scenario === 'named IDs') {
			assert.match(byModel('api')[0], /写后端 `login\.cjs`，包括限流/);
			assert.doesNotMatch(byModel('api')[0], /写前端提示|随后由 view/);
		}
		assert.match(byModel('view').at(-1)!, /API_READY/);
		if (!editDenied) { assert.match(byModel('check')[replan ? 2 : 0], /UI_READY/); }
		if (success) {
			assert.match(byModel('docs')[0], /TESTS_PASSED/);
			assert.equal(await readFile(join(root.fsPath, 'README.md'), 'utf8'), guide);
			if (mixed) {
				assert.equal(deletions, 1);
				await assert.rejects(readFile(join(root.fsPath, 'legacy.ts')), { code: 'ENOENT' });
			}
		} else {
			assert.equal(byModel('docs').length, 0);
			assert.equal(first.at(-1)?.blockedByRole, roles[editDenied ? 1 : 2]);
			const reason = first[editDenied ? 1 : 2].teamToolFailure;
			assert.equal(first[editDenied ? 1 : 2].teamCommandNotRun, checkDenied || unavailable ? 'test' : undefined);
			assert.ok(reason);
			assert.match(reason, probe ? /验证命令/ : editDenied ? /写入未获允许/ : tested ? /测试失败/ : unavailable ? /测试未运行 · 无法从桌面进程取得沙箱环境/ : /未获允许|未执行/);
			assert.doesNotMatch(byModel('coordinator')[0], /private fixture diagnostic/);
			if (tested && !probe) { assert.ok(reason.includes('退出码 ' + runs[0].exitCode + '）')); }
			assert.equal(cards[editDenied ? 1 : 2].toJSON().pastTenseMessage, titles[editDenied ? 1 : 2] + ' · ' + reason);
			assert.equal(cards[3].toJSON().pastTenseMessage, titles[3] + ' · 未启动，「' + roles[editDenied ? 1 : 2] + '」未完成');
			assert.ok(byModel('coordinator').at(-1)!.includes(reason), '主模型应收到宿主记录的失败原因');
			assert.doesNotMatch(byModel('coordinator').at(-1)!, editDenied ? /UI_READY/ : /TESTS_PASSED/);
			await assert.rejects(readFile(join(root.fsPath, 'README.md')), { code: 'ENOENT' });
			assert.equal(first.at(-1)?.status, 'blocked');
		}
		assert.equal(await readFile(join(root.fsPath, 'login.cjs'), 'utf8'), editDenied ? backend : backend + frontend);
		const hunks = diffStore.groups.flatMap(group => group.hunks);
		assert.ok(hunks.every(hunk => hunk.origin === 'delegate' && (hunk.kind === 'delete' ? hunk.restoreParent : hunk.fileIdentity)));
		assert.deepEqual(hunks.filter(hunk => hunk.kind === 'delete').map(hunk => hunk.relativePath), mixed ? ['legacy.ts'] : []);
		const edits = hunks.filter(hunk => hunk.relativePath === 'login.cjs');
		assert.equal(edits.length, editDenied ? 1 : 2);
		assert.equal(new Set(edits.map(hunk => hunk.fileIdentity)).size, 1);
		const audit = diffStore.audit.list(sessionId).filter(event => event.delegated);
		assert.equal(audit.filter(event => event.action === 'notRun').length, unavailable ? 1 : 0);
		assert.equal(audit.filter(event => event.action === 'committed').length, corrected || mixed ? 5 : success ? 4 : editDenied ? 1 : 3);
		assert.equal(audit.filter(event => event.action === 'denied').length, editDenied || checkDenied ? 1 : 0);
		assert.ok(agent.delegations.every(r => !r.retryable));
		if (nested) {
			assert.ok(undo);
			await undo(tested && (!probe || masked || scenario === 'nested version'), checkDenied);
		}
		return;
	} finally {
		controller.abort();
		globalThis.fetch = originalFetch;
		if (originalBridge) { Object.defineProperty(globalThis, 'vscode', originalBridge); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		store.dispose();
		await loop?.close();
		await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
}
