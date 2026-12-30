/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { OperatingSystem } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { SubAgentConfig } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { teamCommandReceipt, TeamToolResults } from '../../../src/vs/platform/ai/common/teamToolResults.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { createAgentDeps, createTestAgent, MockFileService, testFileEdits } from './helpers/testMocks.js';

const owner = { sessionId: 'session', requestId: 'request' };
const task: SubAgentConfig = { delegationId: 'id', name: 'worker', description: 'check', subagent_type: 'general-purpose', mode: 'default', run_in_background: false };
type Call = [name: string, input: Record<string, unknown>];
const command = (command: string, stdoutFile?: string): Call => ['run_command', { command, ...(stdoutFile && { stdoutFile }) }];
const write = (path: string, content: string): Call => ['write_file', { path, content }];
const edit = (path: string, from: string, to: string): Call => ['edit_file', { path, old_string: from, new_string: to }];
const falseClaim = '全部完成，所有测试通过。';

async function fixture() {
	const files = new MockFileService();
	const state = { reviews: [] as boolean[], approvals: [] as boolean[], exits: [] as number[], launches: 0, sandbox: true, worktree: '' };
	const deps = createAgentDeps({ fileService: files, fileEdits: { ...testFileEdits, review: async () => state.reviews.shift() ?? false } });
	await deps.configurationService.updateValue(toolPermissionsSetting, { write_file: 'confirm', edit_file: 'confirm', run_command: 'confirm' });
	const manager = new SubAgentManager(deps.aiModelService, deps.logService, files, deps.workspaceContextService,
		deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService);
	const root = deps.workspaceContextService.getWorkspace().folders[0].uri;
	await files.createFolder(root);
	const control = new AgentExecution(owner.sessionId, owner.requestId, () => { });
	control.restrictProject(root);
	const catalog = teamCatalog([{ vendor: 'ai-studio', name: 'one', settings: { one: { apiType: 'openai', endpoint: 'https://member.invalid/v1', modelId: 'worker' } } }]);
	const roster = catalog.bind(['测试', '文档'].map(role => ({ role, model: catalog.models[0].id })), new AbortController().signal, () => true);
	const original = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
	// Run the production executor and policy code, with no command process or desktop.
	Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
		async invoke(channel: string, options?: { command: string; args: string[] }) {
			if (channel === 'vscode:ai-studio:sandboxContext') {
				if (!state.sandbox) { throw new Error('no sandbox'); }
				return { appRoot: '/app', execPath: '/app/node', userHome: '/home', tempDir: '/tmp/command', os: OperatingSystem.Macintosh, arch: 'arm64', shell: '/bin/sh' };
			}
			assert.equal(channel, 'vscode:ai-studio:exec');
			if (options?.command === 'git') {
				if (options.args[1] === 'add') {
					state.worktree = options.args[3];
					await files.createFolder(URI.file(state.worktree));
				}
				return { exitCode: 0, stdout: options.args.includes('status') ? '?? a.ts' : 'initial', stderr: '' };
			}
			state.launches++;
			const exitCode = state.exits.shift();
			assert.notEqual(exitCode, undefined);
			return { exitCode, stdout: 'secret-output', stderr: 'private-diagnostic' };
		},
	} } });
	const run = async (steps: Call[], ordinary = false, isolated = false) => {
		let step = 0;
		deps.aiModelService.streamChat = (_messages, _tools, _options, cb) => {
			const next = steps[step++];
			if (next) { cb.onToolUse(next[0], next[1], 'call-' + step); cb.onDone('tool_use'); }
			else { cb.onToken(falseClaim); cb.onDone('end_turn'); }
			return new AbortController();
		};
		const [result] = await manager.execute([isolated ? { ...task, isolation: 'worktree' } : task], {
			...owner, control, teamMember: ordinary ? undefined : roster[0], approve: async () => state.approvals.shift() ?? true,
		});
		assert.equal(result.toolCalls, steps.length, result.error);
		assert.equal(result.teamRetryable, undefined);
		return result;
	};
	const dispose = () => {
		if (original) { Object.defineProperty(globalThis, 'vscode', original); }
		else { Reflect.deleteProperty(globalThis, 'vscode'); }
		files.dispose();
	};
	return { run, state, deps, root, roster, files, control, dispose };
}

suite('Private task command observations', () => {
	test('only a known process exit is evidence, without retaining the command or output', () => {
		for (const code of [undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
			assert.equal(teamCommandReceipt('node --test', code), undefined);
		}
		for (const input of [undefined, {}, 1, '', '   ']) { assert.equal(teamCommandReceipt(input, 0), undefined); }
		assert.deepEqual(teamCommandReceipt('./ci/check --path private-project', 2), { kind: 'command', exitCode: 2 });
	});

	test('only exact test invocations receive the approval service’s test label', () => {
		for (const cmd of ['  npm\t test ', 'node --test', 'python3 -m pytest', 'go test ./...', 'cargo test']) {
			assert.deepEqual(teamCommandReceipt(cmd, 1), { kind: 'test', exitCode: 1 });
		}
		for (const cmd of ['npm run build', 'npm run lint', 'make check', 'node ./custom-check.cjs', 'node --test && other']) {
			assert.deepEqual(teamCommandReceipt(cmd, 0), { kind: 'command', exitCode: 0 });
		}
	});

	const observe = (tracker: TeamToolResults, command: string) =>
		tracker.record({ id: 'verify', name: 'run_command', input: { command } }, { outcome: 'success', exitCode: 0 });

	test('a zero exit for information, a shell chain or a nested interpreter is not a verification result', () => {
		for (const value of ['node -v', 'npm -v', 'python3 -V', 'git diff', 'git ls-files', 'go version', 'pytest -h', 'npm test --help --silent',
			'node --test || true', 'node --test; exit 0', 'node --test\nprintf done', 'npm test | tail', 'bash -c true', 'node -p true',
			'python -c "print(0)"', 'echo PASS && npm test', 'sh -c "npm test || true"',
			'/usr/bin/node -v', '"/Applications/Node JS/node" -v', '"/bin/echo" OK', '/usr/bin/git status --short',
			'/usr/bin/python3 -c true', 'node "-v"', 'env node -v', '   # no check', 'date', 'npm run', 'git -C . status',
			'node --test --test-only --help', 'cmd.exe /c echo PASS', 'npm.cmd -v', 'Get-Date', 'npx --version']) {
			const tracker = new TeamToolResults(undefined);
			const receipt = observe(tracker, value);
			assert.equal(receipt?.exitCode, 0);
			assert.match(tracker.verificationFailure!, /验证命令/, value);
			assert.equal(tracker.failure, undefined);
			assert.equal(tracker.commandNotRun, undefined);
		}
	});

	test('a direct project check, build, lint or test remains available with arguments and verbose flags', () => {
		for (const value of ['node --test login.test.cjs', 'pytest -v', 'npm run lint', 'yarn build', 'cargo test -v',
			'./ci/check --path project', 'git diff --check', 'tsc --noEmit', 'node ./custom-check.cjs']) {
			const tracker = new TeamToolResults(undefined);
			observe(tracker, value);
			assert.equal(tracker.verificationFailure, undefined, value);
		}
	});

	test('the native PowerShell exit suffix applies only to a single invocation on Windows', () => {
		const suffix = '; exit $LASTEXITCODE';
		const tracker = new TeamToolResults(undefined, true);
		for (const value of ['node -v', 'node --test; echo OK', 'npm test | echo OK']) {
			observe(tracker, value + suffix);
			assert.ok(tracker.verificationFailure);
		}
		observe(tracker, 'node --test tests.cjs' + suffix);
		assert.equal(tracker.verificationFailure, undefined);
		const posix = new TeamToolResults(undefined, false);
		observe(posix, 'node --test tests.cjs' + suffix);
		assert.ok(posix.verificationFailure);
	});

	test('querying information after a direct check keeps its result, a new compound test requires another direct check', () => {
		const tracker = new TeamToolResults(undefined);
		assert.ok(tracker.verificationFailure);
		observe(tracker, 'npm run build');
		observe(tracker, 'git status');
		assert.equal(tracker.verificationFailure, undefined);
		observe(tracker, 'node --test; exit 0');
		assert.match(tracker.verificationFailure!, /单独运行/);
		observe(tracker, 'node --test');
		assert.equal(tracker.verificationFailure, undefined);
	});

	test('printing a verdict or reading location and version cannot qualify as a check', () => {
		for (const cmd of ['Echo npm test', 'printf PASS', 'pwd', '  git \tstatus -s', 'node --version', 'npm test --help',
			'Get-Location', 'Write-Output "passed"', 'ls', 'true', 'exit 0']) {
			assert.deepEqual(teamCommandReceipt(cmd, 0), { kind: 'inspection', exitCode: 0 });
		}
	});
});

suite('Model team tool results', () => {
	let f: Awaited<ReturnType<typeof fixture>>;
	setup(async () => { f = await fixture(); });
	teardown(() => f.dispose());

	test('a false success report after a failed command cannot start the next member', async () => {
		const { deps, state, roster, root } = f;
		state.exits.push(1);
		const agent = createTestAgent(deps);
		let attempts = 0;
		let downstream = 0;
		const summaries: string[] = [];
		deps.aiModelService.streamChat = (messages, _tools, options, cb) => {
			if (options.teamModel === roster[0].route && !attempts++) {
				cb.onToolUse('run_command', { command: 'node --test' }, 'test');
				cb.onDone('tool_use');
			} else {
				if (!options.teamModel) { summaries.push(JSON.stringify(messages)); }
				if (options.teamModel === roster[1].route) { downstream++; }
				cb.onToken(options.teamModel ? falseClaim : 'summary');
				cb.onDone('end_turn');
			}
			return new AbortController();
		};
		const approval = agent.onDidRequestCommandApproval(e => agent.respondToCommandApproval(e.requestId, e.command === 'node --test'));
		try {
			const sourceUserMessage = '团队：\n[测试] 验证接口\n[文档] 记录结果';
			await agent.run(sourceUserMessage, { ...owner, sourceUserMessage, team: roster, project: { root, trusted: true, restrictRoot: true } });
			assert.equal(state.launches, 1);
			assert.equal(attempts, 2);
			assert.equal(downstream, 0);
			assert.deepEqual(agent.delegations.map(row => [row.status, row.retryable]), [['error', false], ['blocked', false]]);
			assert.match(agent.delegations[0].text ?? '', /测试失败.*退出码 1/);
			assert.equal(summaries.length, 1);
			assert.doesNotMatch(summaries[0], /secret-output|private-diagnostic|全部完成/);
		} finally { approval.dispose(); agent.dispose(); }
	});

	test('a denied file review survives a different write or a no-op against the original target', async () => {
		const path = 'private-file.ts';
		f.files.setFile(URI.joinPath(f.root, path).fsPath, 'original');
		f.state.reviews.push(false, true);
		const result = await f.run([write(path, 'proposed'), write('other.ts', 'done'), write(path, 'original')]);
		assert.equal(result.status, 'error');
		assert.equal(result.text, '');
		assert.equal(result.error, '文件写入未获允许。');
		assert.equal(result.teamToolFailure, result.error);
		assert.equal((await f.files.readFile(URI.joinPath(f.root, path))).value.toString(), 'original');
		assert.equal(f.deps.diffStore.groups.length, 1);
	});

	test('an actual approved edit to the same file can repair a refused write', async () => {
		f.files.setFile(URI.joinPath(f.root, 'a.ts').fsPath, 'original');
		f.state.reviews.push(false, true);
		const result = await f.run([write('a.ts', 'proposed'), edit('./a.ts', 'original', 'repaired')]);
		assert.equal(result.status, 'completed', result.error);
		assert.equal((await f.files.readFile(URI.joinPath(f.root, 'a.ts'))).value.toString(), 'repaired');
	});

	test('repair in an isolated checkout never adds a change to the parent workspace', async () => {
		f.state.reviews.push(false, true);
		const result = await f.run([write('a.ts', 'denied'), write('a.ts', 'repaired')], false, true);
		assert.equal(result.status, 'completed', result.error);
		assert.equal((await f.files.readFile(URI.joinPath(URI.file(f.state.worktree), 'a.ts'))).value.toString(), 'repaired');
		assert.equal(await f.files.exists(URI.joinPath(f.root, 'a.ts')), false);
		assert.equal(f.deps.diffStore.groups.length, 0);
	});

	test('two target failures are independent and a project-disabled write is also an error', async () => {
		f.state.reviews.push(true);
		const result = await f.run([edit('a.ts', 'absent', 'new'), edit('b.ts', 'absent', 'new'), write('a.ts', 'repaired')]);
		assert.equal(result.error, '文件写入失败。');
		f.control.restrictTools(['write_file']);
		assert.equal((await f.run([write('secret.ts', 'lost')])).error, '文件写入未获允许。');
	});

	test('only the same successful command repairs the failure and stderr never enters the report', async () => {
		for (const test of ['npm test', 'node --test', 'node verify.cjs']) {
			f.state.exits.push(1, 0);
			const failed = await f.run([command(test), command('pwd')]);
			assert.equal(failed.error, '测试失败（退出码 1）。');
			assert.equal(failed.teamToolFailure, failed.error);
			assert.equal(failed.teamCommandNotRun, undefined);
			assert.equal(failed.text, '');
			f.state.exits.push(1, 0);
			assert.equal((await f.run([command(test), command(test)])).status, 'completed');
		}
		assert.equal(f.state.launches, 12);
	});

	test('a refusal cannot inherit the last exit code and a missing sandbox never counts as a run', async () => {
		f.state.approvals.push(true, false);
		f.state.exits.push(0);
		const denied = await f.run([command('node --test'), command('node --test')]);
		assert.equal(denied.status, 'error');
		assert.equal(denied.error, '命令未获允许，未执行。');
		assert.equal(denied.teamCommandNotRun, 'test');
		f.state.sandbox = false;
		const unavailable = await f.run([command('npm test')]);
		assert.equal(unavailable.error, '测试未运行 · 无法从桌面进程取得沙箱环境');
		assert.equal(unavailable.teamCommandNotRun, 'test');
		assert.equal((await f.run([command('pwd')])).teamCommandNotRun, 'command');
		assert.equal((await f.run([write('secret.ts', 'lost'), command('npm test')])).teamCommandNotRun, undefined);
		assert.equal(f.state.launches, 1);
	});

	test('a successful command with a different stdout destination cannot repair a refused capture', async () => {
		f.state.reviews.push(false, true);
		f.state.exits.push(0, 0);
		const result = await f.run([command('node verify.cjs', 'a.txt'), command('node verify.cjs', 'b.txt')]);
		assert.equal(result.status, 'error');
		assert.equal(result.error, '命令或输出写入未获允许。');
		assert.equal(result.teamCommandNotRun, undefined);
		assert.equal(f.state.launches, 2);
	});

	test('direct searches tolerate a no-match status but errors, denials and failed tests still count', async () => {
		f.state.exits.push(1, 1, 1, 2);
		assert.equal((await f.run([command('rg missing'), command('git grep missing'), command('grep missing a.ts')])).status, 'completed');
		assert.equal((await f.run([command('rg broken')])).status, 'error');
		f.state.approvals.push(false);
		assert.equal((await f.run([command('rg denied')])).status, 'error');
		f.state.exits.push(1, 1);
		assert.equal((await f.run([command('npm test'), command('rg missing')])).status, 'error');
	});

	test('an absent read followed by creation and an undeliverable message do not block a member', async () => {
		f.state.reviews.push(true);
		const result = await f.run([['read_file', { path: 'new.ts' }], write('new.ts', 'created'), ['SendMessage', { to: 'nobody', message: 'hello' }]]);
		assert.equal(result.status, 'completed', result.error);
		assert.equal((await f.files.readFile(URI.joinPath(f.root, 'new.ts'))).value.toString(), 'created');
	});

	test('ordinary delegates keep their existing final answer semantics', async () => {
		f.state.exits.push(1);
		const result = await f.run([write('denied.ts', 'denied'), command('npm test')], true);
		assert.equal(result.status, 'completed');
		assert.equal(result.text, falseClaim);
		assert.equal(result.teamToolFailure, undefined);
	});
});
