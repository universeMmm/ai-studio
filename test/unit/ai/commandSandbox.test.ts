/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { isWindows, OperatingSystem } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { FileChangesEvent, FileChangeType } from '../../../src/vs/platform/files/common/files.js';
import { Emitter } from '../../../src/vs/base/common/event.js';
import { InMemoryFileSystemProvider } from '../../../src/vs/platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { withAICommandSandbox } from '../../../src/vs/platform/ai/browser/commandSandbox.js';
import type { IStudioFileEdits, StudioEditReview } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { AICommandSandboxContext } from '../../../src/vs/platform/ai/common/commandSandbox.js';
import type { AIStudioCommandResult, AIStudioIpcRenderer } from '../../../src/vs/platform/ai/common/desktopIpc.js';
import { taskCommandBlock, TaskManager } from '../../../src/vs/platform/ai/common/taskManager.js';
import type { AIMessageContent, SubAgentType } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import type { CommandApprovalHandler, CommandApprovalScope } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import type { AICommandOptions } from '../../../src/vs/platform/ai/node/commandRunner.js';
import { windowsCommandPaths } from '../../../src/vs/platform/ai/node/windowsCommandSandbox.js';
import { DiffStore } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/diffStore.js';
import { createAgentDeps, createTestAgent } from './helpers/testMocks.js';

suite('AI command sandbox policy', () => {
	const globals = globalThis as typeof globalThis & { vscode?: { ipcRenderer?: AIStudioIpcRenderer } };
	const root = URI.file('/workspace');
	let previous: typeof globals.vscode;
	let files: FileService;
	let provider: InMemoryFileSystemProvider;
	let context: AICommandSandboxContext;
	const log = new NullLogService();
	setup(async () => {
		files = new FileService(log); provider = new InMemoryFileSystemProvider(); files.registerProvider('file', provider);
		files.realpath = async uri => uri;
		await files.createFolder(root);
		context = { appRoot: '/app', execPath: '/app/node', userHome: '/home', tempDir: '/tmp/command', os: OperatingSystem.Macintosh, arch: 'arm64', shell: '/bin/sh' };
		previous = globals.vscode;
		globals.vscode = { ipcRenderer: { invoke: async <T>(channel: string) => { assert.equal(channel, 'vscode:ai-studio:sandboxContext'); return context as T; } } };
	});
	teardown(() => { globals.vscode = previous; files.dispose(); provider.dispose(); });

	test('automatic commands receive read-only workspace access and a blocked network', async () => {
		await withAICommandSandbox('pwd', root.fsPath, [root], files, log, undefined, true, async (command, args, sandboxConfig) => {
			assert.equal(command, '/bin/sh'); assert.ok(args[1].includes('sandbox-runtime'));
			assert.ok(sandboxConfig);
			const directory = await files.resolve(URI.file(context.tempDir));
			const config = JSON.parse((await files.readFile(directory.children![0].resource)).value.toString());
			assert.deepEqual(config.network.allowedDomains, []);
			assert.ok(config.filesystem.allowRead.includes(root.fsPath));
			assert.ok(!config.filesystem.allowWrite.includes(root.fsPath));
		});
		assert.equal(await files.exists(URI.file(context.tempDir)), false);
	});

	suite('Explicit command output file', () => {
		const workspace = isWindows ? URI.file('//fixture/workspace/project') : root;
		const roots = ['甲', '乙'].map((name, index) => new WorkspaceFolder({ name, index, uri: URI.joinPath(workspace, name + ' project') }));
		const relative = 'reports/result.txt';
		const sibling = URI.joinPath(roots[0].uri, relative);
		const target = URI.joinPath(roots[1].uri, relative);
		const original = 'original\r\n';
		const output = '报告 🌍\r\nsecond line\r\n\r\n';
		const sessionId = 'chat', requestId = 'turn';
		const limit = 1024 * 1024;
		const read = async (resource = target) => (await files.readFile(resource)).value.toString();
		const write = (resource: URI, text: string) => files.writeFile(resource, VSBuffer.fromString(text));
		let deps: ReturnType<typeof createAgentDeps>;
		let changes: DiffStore;
		let folders: WorkspaceFolder[];
		let abort: AbortController;
		let control: AgentExecution;
		let reply: AIStudioCommandResult;
		let approval: boolean;
		let approveReview: boolean;
		let editor: { value: string; version: number } | undefined;
		let reviews: StudioEditReview[];
		let questions: string[][];
		let approvals: { command: string; cwd: string; scope?: CommandApprovalScope }[];
		let launches: AICommandOptions[];
		let sandbox: { network: { allowedDomains: string[] }; filesystem: { allowRead: string[]; allowWrite: string[]; denyRead: string[]; denyWrite: string[] } };
		type Stage = 'approval' | 'execution' | 'review';
		let during: (stage: Stage) => Promise<void>;

		setup(async () => {
			folders = [...roots];
			for (const folder of roots) { await files.createFolder(URI.joinPath(folder.uri, 'reports')); }
			await write(target, original);
			await write(sibling, 'untouched');
			changes = new DiffStore(files, log);
			abort = new AbortController();
			control = new AgentExecution(sessionId, requestId, () => { });
			reply = { stdout: output, stderr: 'private diagnostic', exitCode: 0 };
			approval = true;
			approveReview = false;
			editor = undefined;
			reviews = [];
			questions = [];
			approvals = [];
			launches = [];
			during = async () => { };
			const fileEdits: IStudioFileEdits = {
				_serviceBrand: undefined, useNative: false,
				isDirty: uri => !!editor && uri.toString() === target.toString(),
				dirtyDocument: async uri => {
					const current = editor;
					if (!current || uri.toString() !== target.toString()) { return undefined; }
					return {
						...current, uri, id: 'draft', eol: '\r\n', isCurrent: () => editor === current,
						apply: value => {
							assert.equal(editor, current);
							editor = { value, version: current.version + 1 };
							return () => { editor = current; };
						},
					};
				},
				review: async request => {
					reviews.push({ ...request });
					await during('review');
					return approveReview;
				},
			};
			deps = createAgentDeps({ fileService: files, diffStore: changes, fileEdits });
			deps.workspaceContextService.getWorkspace = () => ({ id: 'fixture', folders });
			globals.vscode = { ipcRenderer: { invoke: async <T>(channel: string, options?: unknown) => {
				if (channel === 'vscode:ai-studio:sandboxContext') { return context as T; }
				if (channel === 'vscode:ai-studio:cancelExec') { return undefined as T; }
				assert.equal(channel, 'vscode:ai-studio:exec');
				launches.push(options as AICommandOptions);
				const directory = await files.resolve(URI.file(context.tempDir));
				sandbox = JSON.parse((await files.readFile(directory.children![0].resource)).value.toString());
				await during('execution');
				return reply as T;
			} } };
		});

		teardown(() => changes.dispose());

		const run = (stdoutFile: unknown = relative, options: { command?: string; delegate?: SubAgentType; isolated?: boolean; noApproval?: boolean } = {}) => {
			const tool = new ToolExecutor(files, log, changes, deps.indexService, deps.markerService, deps.workspaceContextService,
				deps.configurationService, abort.signal, undefined, undefined, undefined, async question => {
					questions.push(question.options.map(option => option.label));
					return '乙';
				}, undefined, undefined, options.isolated ? roots[1].uri.fsPath : undefined,
				{ sessionId, requestId, control, delegate: options.delegate }, deps.fileEdits);
			const approve: CommandApprovalHandler = async (command, cwd, _signal, scope) => {
				approvals.push({ command, cwd, scope });
				await during('approval');
				return approval;
			};
			return tool.executeCall('run_command', { command: options.command ?? 'pwd', stdoutFile }, undefined, options.noApproval ? undefined : approve);
		};

		async function unchanged(expected = original) {
			assert.equal(await read(), expected);
			assert.equal(await read(sibling), 'untouched');
			assert.equal(changes.groups.length, 0);
			assert.equal(changes.taskHistory.get(sessionId, requestId), undefined);
			assert.equal(await files.exists(URI.file(context.tempDir)), false);
		}

		test('the project write restriction blocks direct and delegated command output before any approval', async () => {
			control.restrictTools(['write_file']);
			assert.equal((await run()).outcome, 'denied');
			assert.equal((await run(relative, { delegate: 'general-purpose' })).outcome, 'denied');
			assert.deepEqual([questions, approvals, launches], [[], [], []]);
			await unchanged();
		});

		test('the sandbox configuration and output approval are confined to the selected project', async function () {
			if (isWindows) { this.skip(); } // The Windows fixture uses UNC roots, outside local project configuration.
			control.restrictProject(roots[1].uri);
			const result = await run();
			assert.equal(result.outcome, 'success', result.text);
			assert.equal(questions.length, 0);
			assert.equal(approvals.length, 1);
			assert.equal(approvals[0].cwd, roots[1].uri.fsPath);
			assert.equal(approvals[0].scope?.stdoutFile, target.fsPath);
			assert.ok(sandbox.filesystem.allowRead.includes(roots[1].uri.fsPath));
			assert.ok(!sandbox.filesystem.allowRead.includes(roots[0].uri.fsPath));
			assert.ok(sandbox.filesystem.denyRead.includes(roots[0].uri.fsPath));
			assert.ok(sandbox.filesystem.denyWrite.includes(roots[0].uri.fsPath));
			assert.equal(await read(sibling), 'untouched');
			assert.equal(await read(), output);
		});

		test('project write permission revoked while reviewing a command prevents dispatch', async () => {
			during = async stage => { if (stage === 'approval') { control.restrictTools(['write_file']); } };
			assert.equal((await run()).outcome, 'denied');
			assert.equal(approvals.length, 1);
			assert.equal(launches.length, 0);
			await unchanged();
		});

		test('watcher notes distinguish identical files across duplicate root aliases without granting undo', async () => {
			folders = roots.map(({ index, uri }) => new WorkspaceFolder({ name: '项目', index, uri }));
			const tool = new ToolExecutor(files, log, changes, deps.indexService, deps.markerService, deps.workspaceContextService,
				deps.configurationService, abort.signal, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { sessionId, requestId });
			during = async () => {
				await write(sibling, 'changed in A');
				await write(target, 'changed in B');
			};
			await tool.executeCall('run_command', { command: 'echo ordinary > example.txt' }, undefined, async () => true);
			const notes = changes.taskHistory.listUnverified()[0]?.unverified.join('\n');
			assert.ok(notes);
			assert.ok(notes.includes('项目（甲 project） / ' + relative), notes);
			assert.ok(notes.includes('项目（乙 project） / ' + relative), notes);
			assert.doesNotMatch(notes, /workspace|ordinary|example/);
			assert.equal(changes.taskHistory.hasFiles(sessionId, requestId), false);
		});

		test('a command without an output target never turns watcher events into an undo or reveals sensitive paths', async () => {
			const events = new Emitter<FileChangesEvent>();
			const emit = (resources: URI[]) => events.fire(new FileChangesEvent(resources.map((resource, index) =>
				({ resource, type: [FileChangeType.ADDED, FileChangeType.UPDATED, FileChangeType.DELETED][index % 3] })), isWindows));
			const tool = new ToolExecutor(files, log, changes, deps.indexService, deps.markerService, deps.workspaceContextService,
				deps.configurationService, abort.signal, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { sessionId, requestId });
			const originalEvent = files.onDidFilesChange;
			const recorded = () => changes.taskHistory.listUnverified()[0]?.unverified;
			try {
				Object.defineProperty(files, 'onDidFilesChange', { value: events.event, configurable: true });
				during = async () => {
					emit([sibling, target, target, URI.joinPath(workspace, 'outside.txt'), ...['.env', '.ai-studio/cache', '.git/config', 'hidden\u202e.txt']
						.map(path => URI.joinPath(roots[1].uri, path))]);
					emit(Array.from({ length: 50 }, (_, index) => URI.joinPath(roots[0].uri, index + '.txt')));
				};
				const command = { command: 'echo ordinary > example.txt' };
				assert.equal((await tool.executeCall('run_command', command, undefined, async () => false)).outcome, 'denied');
				assert.equal(recorded(), undefined);
				reply.exitCode = 3;
				assert.equal((await tool.executeCall('run_command', command, undefined, async () => true)).outcome, 'error');
				const notes = recorded();
				assert.ok(notes);
				assert.equal(notes.length, 13);
				assert.match(notes[0], /无法逐项核实/);
				assert.match(notes[1], /甲 \/ reports\/result.txt/);
				assert.match(notes[2], /乙 \/ reports\/result.txt/);
				assert.doesNotMatch(notes.join(' '), /\.env|cache|\.git|outside|hidden|ordinary|example/);
				assert.equal(new Set(notes).size, notes.length);
				assert.equal(changes.taskHistory.hasFiles(sessionId, requestId), false);
				assert.equal(changes.groups.length, 0);
				assert.equal(events.hasListeners(), false);
			} finally {
				Object.defineProperty(files, 'onDidFilesChange', { value: originalEvent });
				events.dispose();
			}
		});

		for (const sandboxOff of [true, false]) {
			test('restoring ' + (sandboxOff ? 'sandbox' : 'file permission') + ' mid-turn does not authorize a previously hidden output', async () => {
				const setAllowed = (allowed: boolean) => sandboxOff
					? deps.configurationService.updateValue('ai.commandSandbox', allowed ? 'required' : 'off')
					: deps.configurationService.updateValue(toolPermissionsSetting, { write_file: allowed ? 'allow' : 'deny' });
				await setAllowed(false);
				const agent = createTestAgent(deps);
				const offered: boolean[] = [];
				const listener = agent.onDidRequestCommandApproval(event => {
					approvals.push(event);
					agent.respondToCommandApproval(event.requestId, false);
				});
				deps.aiModelService.streamChat = (_messages, tools, _options, callbacks) => {
					const command = tools.find(tool => tool.name === 'run_command');
					assert.ok(command);
					offered.push(Object.hasOwn(command.input_schema.properties, 'stdoutFile'));
					if (offered.length === 1) {
						void setAllowed(true).then(() => {
							callbacks.onToolUse('run_command', { command: 'pwd', stdoutFile: relative, outputExists: false }, 'forged');
							callbacks.onDone('tool_use');
						}, error => callbacks.onError(error));
					} else {
						callbacks.onToken('Done');
						callbacks.onDone('end_turn');
					}
					return new AbortController();
				};
				try {
					await agent.run('Check');
					assert.deepEqual(offered, [false, true]);
					assert.equal(agent.steps.find(step => step.type === 'tool_result')?.outcome, 'denied');
					assert.deepEqual(agent.steps.find(step => step.type === 'tool_use')?.toolInput, { command: 'pwd' });
					assert.deepEqual(approvals, []);
					assert.deepEqual(launches, []);
					await unchanged();
				} finally { listener.dispose(); agent.dispose(); }
			});
		}

		test('requires explicit approval even for an allowed safe command and writes only the selected sibling after read-only execution', async () => {
			await deps.configurationService.updateValue('ai.commandApproval', 'none');
			await deps.configurationService.updateValue(toolPermissionsSetting, { run_command: 'allow', write_file: 'allow' });
			const result = await run(sibling.fsPath);
			assert.equal(result.outcome, 'success', result.text);
			assert.deepEqual(questions, [['甲/' + relative, '乙/' + relative]]);
			assert.equal(approvals.length, 1);
			assert.equal(approvals[0].command, 'pwd');
			assert.equal(approvals[0].cwd, roots[1].uri.fsPath);
			assert.equal(approvals[0].scope?.stdoutFile, target.fsPath);
			assert.equal(approvals[0].scope?.outputExists, true);
			assert.equal(approvals[0].scope?.sandbox, 'required');
			assert.deepEqual(approvals[0].scope?.writeRoots, []);
			assert.equal(launches.length, 1);
			assert.equal(launches[0].cwd, roots[1].uri.fsPath);
			assert.equal(launches[0].shell, false);
			assert.equal(launches[0].requireUtf8, true);
			assert.equal(launches[0].maxBuffer, limit);
			assert.ok(launches[0].sandboxConfig);
			assert.deepEqual(sandbox.network.allowedDomains, []);
			for (const folder of roots) {
				assert.ok(sandbox.filesystem.allowRead.includes(folder.uri.fsPath));
				assert.ok(sandbox.filesystem.denyWrite.includes(folder.uri.fsPath));
				assert.ok(!sandbox.filesystem.allowWrite.includes(folder.uri.fsPath));
			}
			assert.equal(await files.exists(URI.file(context.tempDir)), false);
			assert.equal(await read(sibling), 'untouched');
			assert.equal(await read(), output);
			assert.doesNotMatch(result.text, /报告|private diagnostic/);
			assert.equal(reviews.length, 0);
			assert.equal(changes.groups.length, 1);
			const [group] = changes.groups;
			assert.deepEqual([group.sessionId, group.chatMessageId], [sessionId, requestId]);
			const [hunk] = group.hunks;
			assert.deepEqual([hunk.filePath, hunk.workspaceRoot, hunk.relativePath], [target.fsPath, roots[1].uri.fsPath, relative]);
			assert.deepEqual([hunk.origin, hunk.kind, hunk.status, hunk.originalText, hunk.modifiedText], ['command', 'write', 'applied', original, output]);
			const snapshot = changes.taskHistory.get(sessionId, requestId);
			assert.ok(snapshot?.complete);
			assert.equal(snapshot.files.length, 1);
			assert.equal(snapshot.files[0].disk?.toString(), original);
			assert.equal(snapshot.files[0].hunkId, hunk.id);
		});

		test('a general-purpose delegate can create one new file with a reversible command record', async () => {
			const created = URI.joinPath(roots[1].uri, 'reports/new.txt');
			const result = await run('reports/new.txt', { delegate: 'general-purpose', command: 'node --version' });
			assert.equal(result.outcome, 'success', result.text);
			assert.equal(approvals[0].scope?.stdoutFile, created.fsPath);
			assert.equal(approvals[0].scope?.outputExists, false);
			assert.equal(await read(created), output);
			assert.equal(await files.exists(URI.joinPath(roots[0].uri, 'reports/new.txt')), false);
			const [hunk] = changes.getAllAppliedHunks();
			assert.deepEqual([hunk.origin, hunk.kind], ['command', 'create']);
			const snapshot = changes.taskHistory.get(sessionId, requestId);
			assert.ok(snapshot?.complete);
			assert.equal(snapshot.files[0].filePath, created.fsPath);
			assert.equal(snapshot.files[0].disk, undefined);
		});

		test('a refusal or absent approval UI never starts the command', async () => {
			approval = false;
			assert.equal((await run()).outcome, 'denied');
			assert.equal((await run(relative, { noApproval: true })).outcome, 'denied');
			assert.equal(approvals.length, 1);
			assert.equal(launches.length, 0);
			await unchanged();
		});

		test('command approval cannot stand in for a configured write confirmation on a clean file', async () => {
			await deps.configurationService.updateValue(toolPermissionsSetting, { write_file: 'confirm' });
			assert.equal((await run()).outcome, 'denied');
			assert.deepEqual([approvals.length, launches.length, reviews.length], [1, 1, 1]);
			assert.deepEqual([reviews[0].dirty, reviews[0].before, reviews[0].after], [false, original, output]);
			await unchanged();
		});

		test('rejects disallowed roles, isolation, missing write permission and a disabled sandbox before asking', async () => {
			assert.equal((await run(relative, { delegate: 'verification' })).outcome, 'denied');
			assert.equal((await run(relative, { delegate: 'general-purpose', isolated: true })).outcome, 'denied');
			await deps.configurationService.updateValue(toolPermissionsSetting, { write_file: 'deny' });
			assert.equal((await run()).outcome, 'denied');
			await deps.configurationService.updateValue(toolPermissionsSetting, { write_file: 'allow' });
			await deps.configurationService.updateValue('ai.commandSandbox', 'off');
			assert.equal((await run()).outcome, 'denied');
			assert.deepEqual([questions.length, approvals.length, launches.length], [0, 0, 0]);
			await unchanged();
		});

		test('rejects protected paths and existing non-text data before command approval', async () => {
			for (const invalid of [null, [], '', ' reports/file.txt', '../file.txt', '.git/config', '.ai-studio/history', '.env', 'image.png']) {
				assert.equal((await run(invalid)).outcome, 'denied');
			}
			for (const byte of [0, 255]) {
				const binary = VSBuffer.wrap(Uint8Array.of(65, byte));
				await files.writeFile(target, binary);
				assert.equal((await run()).outcome, 'denied');
				assert.ok((await files.readFile(target)).value.equals(binary));
			}
			assert.deepEqual([approvals.length, launches.length, changes.groups.length], [0, 0, 0]);
		});

		test('refuses empty, binary, malformed, oversized, truncated and unsuccessful output without returning either stream', async () => {
			for (const invalid of [
				{ stdout: '' }, { stdout: 'private\0bytes' }, { stdout: 'private\ud800' },
				{ stdout: '界'.repeat(Math.ceil(limit / 3)) }, { stdout: 'private', stdoutTruncated: true },
				{ stdout: 'private', exitCode: 1 }, { stdout: '', exitCode: -1 },
			]) {
				reply = { stderr: 'private diagnostic', exitCode: 0, ...invalid };
				const result = await run();
				assert.equal(result.outcome, 'error', result.text);
				assert.doesNotMatch(result.text, /private|界/);
				await unchanged();
			}
			assert.deepEqual([approvals.length, launches.length], [7, 7]);
		});

		test('accepts exactly one MiB of UTF-8 without losing the BOM or normalizing mixed line endings', async () => {
			const prefix = '\uFEFF项目\n🌍\r\n';
			reply.stdout = prefix + 'a'.repeat(limit - VSBuffer.fromString(prefix).byteLength);
			const result = await run();
			assert.equal(result.outcome, 'success', result.text);
			const disk = (await files.readFile(target)).value;
			assert.equal(disk.byteLength, limit);
			assert.ok(disk.equals(VSBuffer.fromString(reply.stdout)));
		});

		for (const stage of ['approval', 'execution']) {
			test('preserves a new occupant of a previously absent path during ' + stage, async () => {
				const created = URI.joinPath(roots[1].uri, 'reports/new.txt');
				during = async current => {
					if (stage === current) { await write(created, 'user created'); }
				};
				const result = await run('reports/new.txt');
				assert.equal(result.outcome, 'denied', result.text);
				assert.equal(approvals[0].scope?.outputExists, false);
				assert.equal(launches.length, stage === 'approval' ? 0 : 1);
				assert.equal(await read(created), 'user created');
				await unchanged();
			});

			for (const change of ['write permission', 'command permission', 'workspace', 'file', 'sandbox', 'pause', 'stop']) {
				test('invalidates the destination when ' + change + ' changes during ' + stage, async () => {
					during = async current => {
						if (stage !== current) { return; }
						switch (change) {
							case 'write permission': await deps.configurationService.updateValue(toolPermissionsSetting, { write_file: 'deny' }); break;
							case 'command permission': await deps.configurationService.updateValue(toolPermissionsSetting, { run_command: 'deny' }); break;
							case 'workspace': folders = [roots[0]]; break;
							case 'file': await write(target, 'new user version'); break;
							case 'sandbox': await deps.configurationService.updateValue('ai.commandSandbox', 'off'); break;
							case 'pause': control.pause(control.snapshot.id); break;
							case 'stop': control.stop(); abort.abort(); break;
						}
					};
					const result = await run();
					assert.equal(result.outcome, change === 'stop' ? 'cancelled' : 'denied', result.text);
					assert.equal(launches.length, stage === 'approval' ? 0 : 1);
					if (stage === 'execution') { assert.doesNotMatch(result.text, /命令未运行/); }
					await unchanged(change === 'file' ? 'new user version' : original);
				});
			}
		}

		for (const accept of [false, true]) {
			test('a dirty editor requires a separate review and keeps disk intact on ' + (accept ? 'acceptance' : 'refusal'), async () => {
				editor = { value: 'original draft\r\n', version: 3 };
				approveReview = accept;
				const result = await run();
				assert.equal(result.outcome, accept ? 'success' : 'denied', result.text);
				assert.deepEqual([approvals.length, launches.length, reviews.length], [1, 1, 1]);
				assert.deepEqual([reviews[0].uri.fsPath, reviews[0].before, reviews[0].after, reviews[0].dirty], [target.fsPath, 'original draft\r\n', output, true]);
				assert.equal(await read(), original);
				assert.equal(editor.value, accept ? output : 'original draft\r\n');
				if (!accept) { await unchanged(); return; }
				assert.equal(result.editorOnly, true);
				const [hunk] = changes.getAllAppliedHunks();
				assert.deepEqual([hunk.origin, hunk.editorModel], ['command', 'draft']);
				const snapshot = changes.taskHistory.get(sessionId, requestId);
				assert.ok(snapshot?.complete);
				assert.equal(snapshot.files[0].disk?.toString(), original);
				assert.equal(snapshot.files[0].editor?.value, 'original draft\r\n');
			});
		}

		test('approval of an obsolete draft cannot replace a later user edit', async () => {
			editor = { value: 'draft', version: 3 };
			approveReview = true;
			during = async stage => { if (stage === 'review') { editor = { value: 'new draft', version: 4 }; } };
			assert.equal((await run()).outcome, 'denied');
			assert.equal(reviews.length, 1);
			assert.equal(editor.value, 'new draft');
			await unchanged();
		});
	});

	test('missing Linux prerequisites prevent execution and clean temporary state', async () => {
		context.os = OperatingSystem.Linux;
		context.dependencies = { bubblewrapInstalled: false, socatInstalled: false };
		let executed = false;
		await assert.rejects(withAICommandSandbox('echo hello', root.fsPath, [root], files, log, undefined, false, async () => { executed = true; }), /bubblewrap/);
		assert.equal(executed, false); assert.equal(await files.exists(URI.file(context.tempDir)), false);
	});

	test('Linux sets Electron node mode on the sandbox runtime after changing directory', async () => {
		context.os = OperatingSystem.Linux;
		context.dependencies = { bubblewrapInstalled: true, socatInstalled: true };
		await withAICommandSandbox('pwd', root.fsPath, [root], files, log, undefined, true, async (_command, args) => {
			assert.match(args[1], /^cd '[^']+'; ELECTRON_RUN_AS_NODE=1 PATH=.*sandbox-runtime/);
		});
	});

	async function unavailableSandbox() {
		context.os = OperatingSystem.Linux;
		context.dependencies = { bubblewrapInstalled: false, socatInstalled: true };
		const channels: string[] = [];
		globals.vscode = { ipcRenderer: { invoke: async <T>(channel: string) => { channels.push(channel); return context as T; } } };
		// The in-memory file provider has a single / root and no drive letters.
		const workspace = isWindows ? URI.file('//fixture/workspace/project') : root;
		await files.createFolder(workspace);
		const deps = createAgentDeps({ fileService: files });
		const fixtureWorkspace = deps.workspaceContextService.getWorkspace();
		fixtureWorkspace.folders[0] = new WorkspaceFolder({ name: 'workspace', index: 0, uri: workspace });
		deps.workspaceContextService.getWorkspace = () => fixtureWorkspace;
		return { channels, workspace, deps };
	}

	test('unavailable sandbox preserves edits and keeps tasks requiring test results blocked', async () => {
		const { channels, workspace, deps } = await unavailableSandbox();
		const changes = new DiffStore(files, log);
		const tasks = new TaskManager();
		const tools = new ToolExecutor(files, log, changes, deps.indexService, deps.markerService, deps.workspaceContextService,
			deps.configurationService, undefined, tasks);
		try {
			const edit = await tools.executeCall('write_file', { path: 'result.txt', content: 'edited' });
			assert.equal(edit.outcome, 'success', edit.text);
			const test = tasks.create('Run tests', 'Keep the task description');
			tasks.update(test.id, { status: 'in_progress' });
			const summary = tasks.create('List changes', '');
			const dependent = tasks.create('Publish test results', '', undefined, [], [test.id]);
			const result = await tools.executeCall('run_command', { command: 'npm test', taskId: test.id }, undefined, async () => true);
			assert.equal(result.outcome, 'error');
			assert.equal(result.code, 'studio.commandNotRun');
			assert.match(result.text, /测试未运行.*bubblewrap/);
			assert.equal(taskCommandBlock(test)?.message, result.text);
			assert.equal(test.description, 'Keep the task description');
			assert.equal(test.status, 'pending');
			assert.match(await tools.execute('TaskList', {}), /测试未运行.*bubblewrap/);
			assert.equal((await tools.executeCall('TaskUpdate', { id: test.id, status: 'completed' })).outcome, 'error');
			assert.equal((await tools.executeCall('TaskUpdate', { id: dependent.id, status: 'in_progress' })).outcome, 'error');
			assert.equal((await tools.executeCall('run_command', { command: 'pwd', taskId: dependent.id })).outcome, 'denied');
			assert.deepEqual(channels, ['vscode:ai-studio:sandboxContext']);
			assert.equal(await files.exists(URI.file(context.tempDir)), false);

			assert.deepEqual(tasks.getAvailable().map(t => t.id), [summary.id]);
			const [hunk] = changes.getAllAppliedHunks();
			assert.equal(hunk.filePath, URI.joinPath(workspace, 'result.txt').fsPath);
			const read = await tools.executeCall('read_file', { path: hunk.filePath });
			assert.equal(read.outcome, 'success', read.text);
			assert.match(read.text, /edited/);
			await tools.executeCall('TaskUpdate', { id: summary.id, status: 'completed', description: hunk.filePath });
			assert.equal(tasks.get(summary.id)?.status, 'completed');
			assert.equal(tasks.get(summary.id)?.description, hunk.filePath);
			assert.equal((await tools.executeCall('run_command', { command: 'pwd', taskId: summary.id })).outcome, 'denied');
			assert.equal(summary.status, 'completed');
			assert.equal(taskCommandBlock(summary), undefined);
			const report = await tools.executeCall('TaskGet', { id: test.id });
			assert.match(report.text, /测试未运行.*bubblewrap/);
			assert.equal(tasks.get(dependent.id)?.status, 'pending');
			assert.ok(!tasks.getAvailable().includes(dependent));
		} finally { changes.dispose(); }
	});

	test('only an actual retry clears a command block and process output cannot forge it', async () => {
		const { deps } = await unavailableSandbox();
		const tasks = new TaskManager();
		const task = tasks.create('Run tests', 'npm test');
		const tools = new ToolExecutor(files, log, deps.diffStore, deps.indexService, deps.markerService, deps.workspaceContextService, deps.configurationService, undefined, tasks);
		const run = (command: string) => tools.executeCall('run_command', { command, taskId: task.id }, undefined, async () => true);
		const missing = await run('echo test');
		assert.match(missing.text, /命令未运行.*bubblewrap/);
		assert.doesNotMatch(missing.text, /测试未运行/);
		assert.ok(!JSON.stringify(task.metadata).includes('echo test'));
		const unbound = await tools.executeCall('run_command', { command: 'npm test' }, undefined, async () => true);
		assert.match(unbound.text, /测试未运行/);
		assert.equal(taskCommandBlock(task)?.message, missing.text);
		const compound = await tools.executeCall('run_command', { command: 'echo ready && npm test' }, undefined, async () => true);
		assert.match(compound.text, /命令未运行/);
		assert.doesNotMatch(compound.text, /测试未运行/);

		context.dependencies = { bubblewrapInstalled: true, socatInstalled: true };
		let exitCode = 0;
		globals.vscode = { ipcRenderer: { invoke: async <T>(channel: string) => {
			if (channel === 'vscode:ai-studio:sandboxContext') { return context as T; }
			assert.equal(channel, 'vscode:ai-studio:exec');
			return { exitCode, stdout: '', stderr: missing.text } as T;
		} } };
		assert.equal((await run('pwd')).outcome, 'success');
		assert.equal(taskCommandBlock(task)?.message, missing.text);
		assert.equal((await run('echo test')).outcome, 'success');
		assert.equal(taskCommandBlock(task), undefined);
		exitCode = 1;
		const failed = await run('npm test');
		assert.equal(failed.outcome, 'error');
		assert.equal(failed.code, undefined);
		assert.equal(taskCommandBlock(task), undefined);
	});

	test('approval refusal, unknown IDs and completion during approval never record a sandbox failure', async () => {
		const { deps, channels } = await unavailableSandbox();
		const tasks = new TaskManager();
		const task = tasks.create('Check', '');
		const tools = new ToolExecutor(files, log, deps.diffStore, deps.indexService, deps.markerService, deps.workspaceContextService, deps.configurationService, undefined, tasks);
		const run = (taskId: string, approve: () => Promise<boolean>) => tools.executeCall('run_command', { command: 'npm test', taskId }, undefined, approve);
		const declined = await run(task.id, async () => false);
		assert.equal(declined.outcome, 'denied');
		assert.equal(declined.code, undefined);
		assert.equal((await run('missing', async () => true)).outcome, 'denied');
		const stale = await run(task.id, async () => {
			tasks.update(task.id, { status: 'completed' });
			return true;
		});
		assert.equal(stale.outcome, 'denied');
		assert.equal(task.status, 'completed');
		assert.equal(taskCommandBlock(task), undefined);
		assert.deepEqual(channels, []);
	});

	test('agent forwards the trusted pre-launch status to the activity step and reports the reason to the model', async () => {
		const { deps, channels } = await unavailableSandbox();
		const agent = createTestAgent(deps);
		const listener = agent.onDidRequestCommandApproval(event => agent.respondToCommandApproval(event.requestId, true));
		let turn = 0;
		let result: AIMessageContent | undefined;
		deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
			turn++;
			if (turn === 1) { callbacks.onToolUse('TaskCreate', { subject: 'Verify', description: 'Check changes' }, 'create'); }
			if (turn === 2) { callbacks.onToolUse('run_command', { command: 'node --test', taskId: agent.tasks[0].id }, 'verify'); }
			if (turn === 3) {
				result = (messages.at(-1)?.content as AIMessageContent[])[0];
				callbacks.onToken('Done');
			}
			callbacks.onDone(turn < 3 ? 'tool_use' : 'end_turn');
			return new AbortController();
		};
		try {
			await agent.run('Verify the changes');
			const step = agent.steps.find(item => item.type === 'tool_result' && item.toolCallId === 'verify');
			assert.equal(step?.code, 'studio.commandNotRun');
			assert.equal(step?.outcome, 'error');
			assert.equal(step?.content, taskCommandBlock(agent.tasks[0])?.message);
			assert.equal(result?.is_error, true);
			assert.match(String(result?.content), /测试未运行.*bubblewrap/);
			assert.deepEqual(channels, ['vscode:ai-studio:sandboxContext']);
		} finally { listener.dispose(); agent.dispose(); }
	});

	test('cancellation before wrapping never invokes the command and cleans its directory', async () => {
		await files.createFolder(URI.file(context.tempDir));
		const controller = new AbortController(); controller.abort();
		await assert.rejects(withAICommandSandbox('echo hello', root.fsPath, [root], files, log, controller.signal, false, async () => assert.fail('must not execute')), { name: 'AbortError' });
		assert.equal(await files.exists(URI.file(context.tempDir)), false);
	});

	test('Windows excludes drive roots, private profiles, temp, system ACL changes and unrelated SDK paths', () => {
		const paths = ['C:\\', 'C:\\Users', 'C:\\Users\\user\\bin', 'C:\\Windows\\System32', 'D:\\Temp', 'D:\\Tools', 'D:\\Tools\\..', 'E:\\Other'];
		const result = windowsCommandPaths(paths, paths.slice(0, -1).join(';') + ';.;;\\\\server\\dir;C:foo', 'C:\\Windows', ['c:\\Users\\USER', 'D:\\temp\\files']);
		assert.deepEqual(result.tools, ['C:\\Windows\\System32', 'D:\\Tools']);
		assert.deepEqual(result.readonlyPaths, ['D:\\Tools']);
	});

	test('missing or rejected Windows launch proof never dispatches a user command and still removes scratch data', async () => {
		context.os = OperatingSystem.Windows;
		for (const reason of [undefined, 'unsupported', 'missing', 'launch'] as const) {
			context.windowsLaunch = reason && { ready: false, reason, code: '0x80070002' };
			await files.createFolder(URI.file(context.tempDir));
			await assert.rejects(withAICommandSandbox('echo hello', root.fsPath, [root], files, log, undefined, false,
				async () => assert.fail('must not run')), reason === 'unsupported' ? /不支持/ : reason === 'missing' ? /找不到/ : /未能启动/);
			assert.equal(await files.exists(URI.file(context.tempDir)), false);
		}
	});

	for (const version of ['0.4.0-alpha', '0.5.0-alpha'] as const) {
		test('Windows MXC uses block-by-default networking and no profile startup on ' + version, async () => {
			context.windowsLaunch = { ready: true, version };
			context.os = OperatingSystem.Windows; context.shell = 'powershell.exe';
			context.windowsPolicy = { readonlyPaths: ['C:\\Windows'], readwritePaths: [] }; context.windowsEnvironment = ['PATH=C:\\Windows'];
			await withAICommandSandbox('echo hello', root.fsPath, [root], files, log, undefined, false, async (command, args) => {
				assert.equal(command, 'powershell.exe'); assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
				const directory = await files.resolve(URI.file(context.tempDir));
				const config = JSON.parse((await files.readFile(directory.children![0].resource)).value.toString());
				assert.equal(config.version, version);
				assert.deepEqual(config.network, { defaultPolicy: 'block', enforcementMode: 'capabilities' });
				const container = version === '0.4.0-alpha' ? config.appContainer : config.processContainer;
				assert.deepEqual(container.capabilities, []);
				assert.equal(container.name, config.containerId);
				assert.deepEqual(config.ui, { disable: true, clipboard: 'none', injection: false });
				assert.deepEqual(config.lifecycle, { destroyOnExit: true, preservePolicy: false });
				assert.match(config.containerId, /^ai-studio-[a-f\d-]+$/);
				assert.match(config.process.commandLine, /-NoProfile -NonInteractive -EncodedCommand /);
				assert.equal(Buffer.from(config.process.commandLine.split(' ').at(-1), 'base64').toString('utf16le'), 'echo hello');
				assert.ok(config.filesystem.readwritePaths.every((path: string) => /workspace|tmp[\\/]command/.test(path)));
			});
		});
	}
});
