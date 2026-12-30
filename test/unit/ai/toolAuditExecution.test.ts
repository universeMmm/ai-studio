/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { isWindows, OperatingSystem } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import type { AICommandSandboxContext } from '../../../src/vs/platform/ai/common/commandSandbox.js';
import type { AIStudioIpcRenderer } from '../../../src/vs/platform/ai/common/desktopIpc.js';
import type { NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { auditKey, type AuditEvent } from '../../../src/vs/platform/ai/common/toolAudit.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { createAgentDeps, MockAIModelService, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

suite('Local audit of tool execution', () => {
	const root = URI.file(isWindows ? '//fixture/workspace/canary-root' : '/fixture/canary-root');
	const path = 'canary-parser.ts';
	const uri = URI.joinPath(root, path);
	const turn = { sessionId: 'canary-session', requestId: 'canary-request' };
	const callId = 'canary-call';
	const original = 'canary-original';
	const success = { stdout: 'canary-output', stderr: 'canary-diagnostics', exitCode: 0 };
	const globals = globalThis as typeof globalThis & { vscode?: { ipcRenderer?: AIStudioIpcRenderer } };
	let previous: typeof globals.vscode;
	let files: MockFileService;
	let store: MockDiffStore;
	let model: MockAIModelService;
	let dependencies: ReturnType<typeof createAgentDeps>;
	let manager: SubAgentManager;
	let tool: ToolExecutor;
	let abort: AbortController;
	let native: boolean;
	let allow: boolean;
	let review: boolean;
	let sandbox: AICommandSandboxContext;
	let dispatch: () => typeof success;
	let dispatched: string[];
	const events = (filePath?: string) => store.audit.list(turn.sessionId, filePath);
	const actions = (records: readonly AuditEvent[] = events()) => records.map(e => e.action + (e.approval ? '/' + e.approval : ''));
	const last = () => events().at(-1)?.action;
	const run = (name: string, input: Record<string, unknown>) => tool.executeCall(name, input, undefined, async () => allow, callId);
	const expectCommit = (name: string) => {
		const [hunk] = store.groups[0].hunks;
		const records = events(uri.fsPath);
		assert.deepEqual(records, events());
		assert.equal(new Set(records.map(e => e.operation)).size, 1);
		assert.ok(records.every(e => e.tool === name && e.call === auditKey(callId) && e.request === auditKey(turn.requestId)
			&& e.scope === 'workspace' && !e.delegated));
		const commit = records.find(e => e.action === 'committed');
		assert.equal(commit?.file, auditKey(uri.fsPath));
		assert.equal(commit?.hunk, auditKey(hunk.id));
		assert.equal(store.audit.serialize().includes(hunk.id), false);
	};

	setup(async () => {
		files = new MockFileService();
		await files.writeFile(uri, VSBuffer.fromString(original));
		store = new MockDiffStore(files);
		model = new MockAIModelService();
		native = false;
		allow = review = true;
		abort = new AbortController();
		const edits = { ...testFileEdits, get useNative() { return native; }, review: async () => review };
		dependencies = createAgentDeps({ fileService: files, diffStore: store, aiModelService: model, fileEdits: edits });
		const { logService, workspaceContextService, indexService, configurationService, markerService } = dependencies;
		workspaceContextService.getWorkspace = () => ({ id: 'fixture', folders: [new WorkspaceFolder({ name: 'canary-root', index: 0, uri: root })] });
		manager = new SubAgentManager(model, logService, files, workspaceContextService, configurationService, indexService, store, markerService, edits, dependencies.middlewareService);
		const control = new AgentExecution(turn.sessionId, turn.requestId, () => { });
		tool = new ToolExecutor(files, logService, store, indexService, markerService, workspaceContextService, configurationService,
			abort.signal, undefined, manager, undefined, async () => allow ? 'allow-once' : 'decline', undefined, undefined, undefined,
			{ ...turn, control, approveDelete: async () => allow }, edits);
		sandbox = { appRoot: '/app', execPath: '/app/node', userHome: '/home', tempDir: '/tmp/command', os: OperatingSystem.Macintosh, arch: 'arm64', shell: '/bin/sh' };
		dispatched = [];
		dispatch = () => success;
		previous = globals.vscode;
		globals.vscode = { ipcRenderer: { invoke: async <T>(channel: string, options?: unknown) => {
			if (channel === 'vscode:ai-studio:sandboxContext') { return sandbox as T; }
			if (channel === 'vscode:ai-studio:cancelExec') { return undefined as T; }
			if (channel === 'vscode:ai-studio:workspaceFile') {
				const request = options as NativeFileRequest;
				if (request.operation === 'probeParent') { return { ok: true, parentIdentity: 'canary-parent' } as T; }
				if (request.operation === 'remove') {
					dispatched.push('remove/' + last());
					await files.del(uri);
				} else { assert.equal(request.operation, 'read'); }
				return { ok: true, identity: 'canary-identity', version: 'canary-version', bytes: VSBuffer.fromString(original).buffer } as T;
			}
			assert.equal(channel, 'vscode:ai-studio:exec');
			dispatched.push('command/' + last());
			return dispatch() as T;
		} } };
	});
	teardown(() => {
		globals.vscode = previous;
		const encoded = store.audit.serialize();
		store.dispose();
		files.dispose();
		assert.doesNotMatch(encoded, /canary/);
	});

	test('concurrent reads with the same model call ID have distinct operations and file histories', async () => {
		const other = URI.joinPath(root, 'canary-other.ts');
		await files.writeFile(other, VSBuffer.fromString('canary-other-body'));
		await dependencies.configurationService.updateValue(toolPermissionsSetting, { read_file: 'confirm' });
		const results = await Promise.all([run('read_file', { path }), run('read_file', { path: 'canary-other.ts' })]);
		for (const result of results) { assert.equal(result.outcome, 'success', result.text); }
		assert.equal(new Set(events().map(e => e.operation)).size, 2);
		for (const target of [uri, other]) {
			const records = events(target.fsPath);
			assert.deepEqual(actions(records), ['requested/user', 'approved/user', 'started', 'completed']);
			assert.equal(records[0].file, undefined);
			assert.equal(records[1].file, auditKey(target.fsPath));
			assert.equal(new Set(records.map(e => e.operation)).size, 1);
		}
	});

	test('a declined read and a policy-denied write never expose their targets or start', async () => {
		allow = false;
		await dependencies.configurationService.updateValue(toolPermissionsSetting, { read_file: 'confirm', write_file: 'deny' });
		assert.equal((await run('read_file', { path })).outcome, 'denied');
		assert.equal((await run('write_file', { path, content: 'canary-replacement' })).outcome, 'denied');
		assert.deepEqual(actions(), ['requested/user', 'denied', 'denied']);
		assert.deepEqual(events(uri.fsPath), []);
	});

	test('approved native reads cannot start without a desktop file bridge', async () => {
		native = true;
		globals.vscode = undefined;
		assert.equal((await run('read_file', { path })).outcome, 'denied');
		assert.deepEqual(actions(), ['approved/policy', 'denied']);
	});

	test('a policy-approved write links its recorded hunk and a later no-op never reports a new write', async () => {
		const input = { path, content: 'canary-replacement' };
		const result = await run('write_file', input);
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(actions(), ['approved/policy', 'started', 'committed', 'completed']);
		expectCommit('write_file');
		assert.equal((await run('write_file', input)).outcome, 'success');
		assert.deepEqual(actions(events().slice(4)), ['completed']);
	});

	test('edit review is a separate approval and a refused edit has no commit', async () => {
		await dependencies.configurationService.updateValue(toolPermissionsSetting, { edit_file: 'confirm' });
		const input = { path, old_string: original, new_string: 'canary-new' };
		const result = await run('edit_file', input);
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(actions(), ['requested/review', 'approved/review', 'started', 'committed', 'completed']);
		expectCommit('edit_file');
		review = false;
		assert.equal((await run('edit_file', { path, old_string: input.new_string, new_string: original })).outcome, 'denied');
		assert.deepEqual(actions(events().slice(5)), ['requested/review', 'denied']);
		assert.equal(store.groups.length, 1);
	});

	test('a failure registering the change is not recorded as a commit, and the original file is preserved', async () => {
		globals.vscode = undefined; // Use the in-memory file provider for rollback as well.
		store.addGroup = () => { throw new Error('canary-storage-error'); };
		assert.equal((await run('write_file', { path, content: 'canary-replacement' })).outcome, 'error');
		assert.deepEqual(actions(), ['approved/policy', 'started', 'failed']);
		assert.equal((await files.readFile(uri)).value.toString(), original);
	});

	for (const named of [true, false]) {
		test('a deletion records ' + (named ? 'a named instruction' : 'one-time approval') + ' only after verified preflight', async () => {
			native = true;
			if (named) { await tool.prepareNamedDeletions('删除 ' + path); }
			assert.deepEqual(actions(), []);
			const result = await run('delete_file', { path });
			assert.equal(result.outcome, 'success', result.text);
			assert.deepEqual(dispatched, ['remove/started']);
			assert.deepEqual(actions(), [...(named ? ['approved/explicit'] : ['requested/user', 'approved/user']), 'started', 'committed', 'completed']);
			expectCommit('delete_file');
		});
	}

	test('a missing sandbox after approval has a distinct not-run outcome and no dispatch', async () => {
		sandbox.os = OperatingSystem.Linux;
		sandbox.dependencies = { bubblewrapInstalled: false, socatInstalled: false };
		await dependencies.configurationService.updateValue('ai.commandApproval', 'always');
		const result = await run('run_command', { command: 'echo canary-command' });
		assert.equal(result.code, 'studio.commandNotRun', result.text);
		assert.deepEqual(actions(), ['requested/user', 'approved/user', 'notRun']);
		assert.deepEqual(dispatched, []);
	});

	test('ordinary commands identify the workspace scope without treating the cwd as a file', async () => {
		assert.equal((await run('run_command', { command: 'pwd' })).outcome, 'success');
		await dependencies.configurationService.updateValue('ai.commandApproval', 'always');
		assert.equal((await run('run_command', { command: 'pwd' })).outcome, 'success');
		assert.deepEqual(actions(), ['approved/policy', 'started', 'completed', 'requested/user', 'approved/user', 'started', 'completed']);
		assert.ok(events().every(e => e.scope === 'workspace' && e.file === undefined && e.hunk === undefined));
		assert.deepEqual(events(root.fsPath), []);
	});

	test('a user approval that expires during the dialog never becomes a command launch', async () => {
		await dependencies.configurationService.updateValue('ai.commandApproval', 'always');
		const result = await tool.executeCall('run_command', { command: 'pwd' }, undefined, async () => {
			assert.deepEqual(actions(), ['requested/user']);
			await dependencies.configurationService.updateValue(toolPermissionsSetting, { run_command: 'deny' });
			return true;
		}, callId);
		assert.equal(result.outcome, 'denied');
		assert.deepEqual(actions(), ['requested/user', 'approved/user', 'denied']);
		assert.deepEqual(dispatched, []);
	});

	test('command approval, launch and optional output review belong to the same call', async () => {
		await dependencies.configurationService.updateValue(toolPermissionsSetting, { write_file: 'confirm' });
		const result = await run('run_command', { command: 'echo canary-command', stdoutFile: path });
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(actions(), ['requested/user', 'approved/user', 'started', 'requested/review', 'approved/review', 'committed', 'completed']);
		assert.deepEqual(dispatched, ['command/started']);
		assert.equal((await files.readFile(uri)).value.toString(), success.stdout);
		expectCommit('run_command');
	});

	test('refusing an output review preserves the dispatch and leaves the destination untouched', async () => {
		review = false;
		await dependencies.configurationService.updateValue(toolPermissionsSetting, { write_file: 'confirm' });
		const result = await run('run_command', { command: 'pwd', stdoutFile: path });
		assert.equal(result.outcome, 'denied', result.text);
		assert.deepEqual(actions(), ['requested/user', 'approved/user', 'started', 'requested/review', 'denied']);
		assert.equal((await files.readFile(uri)).value.toString(), original);
	});

	test('failed and cancelled command dispatches have one accurate terminal event each', async () => {
		dispatch = () => ({ ...success, exitCode: 1 });
		assert.equal((await run('run_command', { command: 'pwd' })).outcome, 'error');
		dispatch = () => { abort.abort(); return success; };
		assert.equal((await run('run_command', { command: 'pwd' })).outcome, 'cancelled');
		assert.deepEqual(actions(), ['approved/policy', 'started', 'failed', 'approved/policy', 'started', 'cancelled']);
		assert.deepEqual(dispatched, ['command/started', 'command/started']);
	});

	test('delegated execution and invalid output requests keep their own results and attribution', async () => {
		model.setScript([
			{ type: 'tool_use', toolName: 'read_file', toolInput: { path } },
			{ type: 'tool_use', toolName: 'run_command', toolInput: { command: 'pwd', stdoutFile: path } },
			{ type: 'text', text: 'done' },
		]);
		const [result] = await manager.execute([{ subagent_type: 'verification', description: 'canary-description', mode: 'default', run_in_background: false }], turn);
		assert.equal(result.status, 'completed', result.error);
		assert.deepEqual(actions(), ['approved/policy', 'started', 'completed', 'denied']);
		assert.ok(events().every(e => e.delegated && e.scope === 'workspace'));
		assert.equal(events().at(-1)?.tool, 'run_command');
		assert.deepEqual(dispatched, []);
	});

	test('an isolated write never claims a committed change to the parent file', async () => {
		const { logService, indexService, markerService, workspaceContextService, configurationService, fileEdits } = dependencies;
		const isolated = URI.file(root.fsPath + '_wt_canary');
		await files.createFolder(isolated);
		const child = new ToolExecutor(files, logService, store, indexService, markerService, workspaceContextService,
			configurationService, abort.signal, undefined, manager, undefined, undefined, undefined, undefined, isolated.fsPath,
			{ ...turn, delegate: 'general-purpose' }, fileEdits);
		const result = await child.executeCall('write_file', { path, content: 'canary-child' }, undefined, undefined, callId);
		assert.equal(result.outcome, 'success', result.text);
		assert.deepEqual(actions(events(URI.joinPath(isolated, path).fsPath)), ['approved/policy', 'started', 'completed']);
		assert.ok(events().every(e => e.scope === 'isolated' && e.delegated));
		assert.deepEqual(events(uri.fsPath), []);
		assert.equal(store.groups.length, 0);
	});

	for (const mode of ['denied', 'failed', 'completed'] as const) {
		test('worktree creation is ' + mode + ' independently of later sub-agent work and cleanup', async () => {
			native = true;
			let target = '';
			let creationId = '';
			model.setScript([{ type: 'text', text: 'done' }]);
			globals.vscode = { ipcRenderer: { invoke: async <T>(channel: string, arg?: unknown, id?: unknown) => {
				if (channel === 'vscode:ai-studio:createWorktree') {
					dispatched.push('create/' + last());
					creationId = String(id);
					if (mode === 'failed') { throw new Error('canary-create-error'); }
					return (arg + '_wt_' + creationId) as T;
				}
				if (channel === 'vscode:ai-studio:releaseWorktree') { return true as T; }
				assert.equal(channel, 'vscode:ai-studio:exec');
				const { args } = arg as { args: string[] };
				return { ...success, stdout: args[0] === 'rev-parse' ? 'canary-initial' : '', stderr: '' } as T;
			} } };
			const [result] = await manager.execute([{ subagent_type: 'Explore', description: 'canary-description', isolation: 'worktree', mode: 'default', run_in_background: false }], {
				...turn, approve: async (_command, _cwd, _signal, scope) => {
					target = scope?.worktreePath ?? '';
					return mode !== 'denied';
				},
			});
			assert.equal(result.status, mode === 'completed' ? 'completed' : 'error', result.error);
			assert.ok(target.startsWith(root.fsPath + '_wt_'));
			assert.ok(events().every(e => e.delegated && e.scope === 'isolated' && e.tool === 'worktree' && e.file === undefined));
			if (mode === 'denied') {
				assert.deepEqual(actions(), ['requested/user', 'denied']);
				assert.deepEqual(dispatched, []);
			} else {
				assert.deepEqual(actions(), ['requested/user', 'approved/user', 'started', mode]);
				assert.deepEqual(dispatched, ['create/started']);
				assert.ok(events().every(e => e.call === auditKey(creationId)));
			}
		});
	}
});
