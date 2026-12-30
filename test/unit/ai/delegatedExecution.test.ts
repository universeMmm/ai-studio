/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { SubAgentManager } from '../../../src/vs/platform/ai/browser/subAgentManager.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import { resolveProjectModel } from '../../../src/vs/platform/ai/common/projectModel.js';
import { getBuiltInTools, withoutCommandOutputFile } from '../../../src/vs/platform/ai/common/aiTools.js';
import type { AIMessage, AIStreamCallbacks, SubAgentConfig } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { validateToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { createAgentDeps, createTestAgent, MockFileService } from './helpers/testMocks.js';

const root = URI.file('/tmp/test-workspace');
const child = (name: string): SubAgentConfig => ({
	name, prompt: name, description: 'Check the workspace', subagent_type: 'general-purpose', run_in_background: false, mode: 'default',
});

function fixture() {
	const files = new MockFileService();
	const deps = createAgentDeps({ fileService: files });
	const manager = new SubAgentManager(deps.aiModelService, deps.logService, files, deps.workspaceContextService,
		deps.configurationService, deps.indexService, deps.diffStore, deps.markerService, deps.fileEdits, deps.middlewareService);
	const paused = new DeferredPromise<void>();
	const control = new AgentExecution('session', 'turn', () => {
		if (control.snapshot.state === 'paused') { void paused.complete(); }
	});
	const stop = new AbortController();
	return { files, manager, model: deps.aiModelService, config: deps.configurationService, control, stop, paused, id: control.snapshot.id };
}

async function beforeEnd<T>(event: Promise<T>, run: Promise<unknown>): Promise<T> {
	return Promise.race([event, run.then(() => assert.fail('Delegated work ended before the expected checkpoint'))]);
}

suite('Delegated execution checkpoints', () => {
	test('project tool restrictions and root binding survive supplements and only tighten', async () => {
		const { files, control, id } = fixture();
		try {
			control.restrictProject(root);
			assert.throws(() => control.restrictProject(URI.file('/other')), /已选定其他项目/);
			const blocked = ['edit_file', 'mcp:workspace:format'];
			control.restrictTools(blocked);
			blocked.length = 0;
			assert.equal(control.pause(id), true);
			const paused = control.checkpoint(new AbortController().signal);
			assert.equal(control.resume(id, { text: 'continue' }), true);
			await paused;
			control.restrictTools(['run_command']);
			control.restrictTools([]);
			assert.equal(control.projectRoot, root);
			for (const tool of ['edit_file', 'mcp:workspace:format', 'run_command']) {
				assert.equal(control.permits(tool), false);
				assert.match(control.denial(tool, control.revision) ?? '', /项目配置/);
			}
			assert.equal(control.permits('write_file'), true);
			assert.equal(control.permits('read_file'), true);
		} finally { files.dispose(); }
	});

	test('child receives the project instructions and bound model but cannot dispatch a disabled tool', async () => {
		const { files, model, manager, control, config } = fixture();
		try {
			control.restrictProject(root);
			control.restrictTools(['write_file']);
			control.setProjectInstructions('Keep the selected project convention.');
			const endpoint = 'http://127.0.0.1:8111/v1';
			await config.updateValue('ai.modelId', 'base');
			await config.updateValue('ai.apiType', 'openai');
			await config.updateValue('ai.apiBase', endpoint);
			const { projectModel } = resolveProjectModel(config, [
				{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: { modelId: 'preferred', endpoint, apiType: 'openai', contextWindowTokens: 32000 } } },
			], 'preferred');
			assert.ok(projectModel);
			let count = 0;
			model.streamChat = (messages, tools, options, cb) => {
				assert.equal(options.projectModel, projectModel);
				assert.equal(options.model, 'preferred');
				assert.equal(options.maxContextTokens, 32000);
				assert.match(String(messages[0].content), /Keep the selected project convention\./);
				assert.equal(tools.some(tool => tool.name === 'write_file'), false);
				if (++count === 1) {
					cb.onToolUse('write_file', { path: 'injected.txt', content: 'unexpected' }, 'bad');
					cb.onDone('tool_use');
				} else {
					const response = messages.findLast(message => message.role === 'tool')?.content;
					assert.ok(Array.isArray(response));
					assert.match(String(response[0].content), /\[denied\].*项目配置/);
					cb.onToken('The project disallowed the write.');
					cb.onDone('end_turn');
				}
				return new AbortController();
			};
			const [result] = await manager.execute([child('bound')], { control, projectModel });
			assert.equal(result.status, 'completed', result.error);
			assert.equal(count, 2);
			assert.equal(await files.exists(URI.joinPath(root, 'injected.txt')), false);
		} finally { files.dispose(); }
	});

	test('project policy blocks worktree preparation before selecting a folder or requesting approval', async () => {
		const { files, manager, control } = fixture();
		try {
			control.restrictTools(['run_command']);
			let prompts = 0;
			const [result] = await manager.execute([{ ...child('worktree'), isolation: 'worktree' }], {
				control, approve: async () => { prompts++; return false; }, confirmTool: async () => { prompts++; return ''; },
			});
			assert.equal(result.status, 'error');
			assert.match(result.error ?? '', /项目配置/);
			assert.equal(prompts, 0);
		} finally { files.dispose(); }
	});

	test('command output is optional, typed and removable without modifying the original schema', () => {
		const command = getBuiltInTools().find(tool => tool.name === 'run_command');
		assert.ok(command);
		const restricted = withoutCommandOutputFile(command);
		assert.equal(Object.hasOwn(restricted.input_schema.properties, 'stdoutFile'), false);
		assert.equal(command.input_schema.properties.stdoutFile.type, 'string');
		const call = { id: 'cmd', name: command.name, input: { command: 'pwd' } };
		assert.equal(validateToolCall(call, command), undefined);
		assert.equal(validateToolCall(call, restricted), undefined);
		assert.equal(validateToolCall({ ...call, input: { command: 'pwd', stdoutFile: 'folder.txt' } }, command), undefined);
		assert.match(validateToolCall({ ...call, input: { command: 'pwd', stdoutFile: ['folder.txt'] } }, command) ?? '', /stdoutFile/);
	});

	for (const { mode, expected } of [
		{ mode: 'writable', expected: [true] },
		{ mode: 'verification', expected: [false, false] },
		{ mode: 'denied', expected: [false, false] },
		{ mode: 'project denied', expected: [false, false] },
		{ mode: 'revoked', expected: [true, false] },
		{ mode: 'restored', expected: [false, true] },
		{ mode: 'sandbox off', expected: [false, false] },
		{ mode: 'sandbox disabled during request', expected: [true, false] },
		{ mode: 'sandbox restored during request', expected: [false, true] },
	]) {
		test('command output follows delegated role, sandbox and write permission: ' + mode, async () => {
			const { files, model, manager, control, stop, config } = fixture();
			const offered: boolean[] = [];
			let confirmations = 0;
			let resultText = '';
			const setRule = (rule: 'allow' | 'deny') => config.updateValue(toolPermissionsSetting, { write_file: rule });
			const setSandbox = (value: 'required' | 'off') => config.updateValue('ai.commandSandbox', value);
			if (mode === 'denied' || mode === 'restored') { await setRule('deny'); }
			if (mode === 'project denied') { control.restrictTools(['write_file']); }
			if (mode === 'sandbox off' || mode === 'sandbox restored during request') { await setSandbox('off'); }
			const changePermission = async () => {
				if (mode === 'revoked') { await setRule('deny'); }
				if (mode === 'restored') { await setRule('allow'); }
				if (mode === 'sandbox disabled during request') { await setSandbox('off'); }
				if (mode === 'sandbox restored during request') { await setSandbox('required'); }
			};
			model.streamChat = (messages, tools, _options, cb) => {
				const command = tools.find(tool => tool.name === 'run_command');
				assert.ok(command);
				offered.push(Object.hasOwn(command.input_schema.properties, 'stdoutFile'));
				if (offered.length === 1 && mode !== 'writable') {
					void changePermission().then(() => {
						cb.onToolUse('run_command', { command: 'pwd', stdoutFile: 'forged.txt', delegate: 'general-purpose' }, 'attempt');
						cb.onDone('tool_use');
					}, error => cb.onError(error));
				} else {
					const response = messages.findLast(message => message.role === 'tool')?.content;
					if (Array.isArray(response)) { resultText = String(response[0].content); }
					cb.onToken('Checked the command output policy.');
					cb.onDone('end_turn');
				}
				return new AbortController();
			};
			try {
				const [result] = await manager.execute([{ ...child('inspect'), subagent_type: mode === 'verification' ? 'verification' : 'general-purpose' }], {
					control, signal: stop.signal, delegate: 'general-purpose',
					approve: async () => { confirmations++; return false; },
				});
				assert.equal(result.status, 'completed', result.error);
				assert.deepEqual(offered, expected);
				if (mode !== 'writable') { assert.match(resultText, /^\[denied\]/); }
				assert.equal(confirmations, 0);
				assert.equal(await files.exists(URI.joinPath(root, 'forged.txt')), false);
			} finally {
				stop.abort();
				files.dispose();
			}
		});
	}

	for (const readOnly of [true, false]) {
		test('the main task invalidates queued child operations on ' + (readOnly ? 'read-only' : 'supplement-only') + ' resume', async () => {
			const files = new MockFileService();
			const deps = createAgentDeps({ fileService: files });
			const agent = createTestAgent(deps);
			const paused = new DeferredPromise<void>();
			const listener = agent.onDidChangeExecution(() => {
				if (agent.execution?.state === 'paused') { void paused.complete(); }
			});
			const turns: { messages: AIMessage[]; tools: string[] }[] = [];
			deps.aiModelService.streamChat = (messages, tools, _options, cb) => {
				turns.push({ messages: structuredClone(messages), tools: tools.map(t => t.name) });
				switch (turns.length) {
					case 1:
						cb.onToolUse('Agent', { prompt: 'inspect', description: 'check project' }, 'child');
						cb.onDone('tool_use');
						break;
					case 2:
						cb.onToolUse('write_file', { path: 'first', content: 'saved' }, 'first');
						cb.onToolUse('write_file', { path: 'stale', content: 'invalid' }, 'stale');
						cb.onDone('tool_use');
						break;
					case 3:
						cb.onToolUse('write_file', { path: 'fresh', content: 'updated' }, 'fresh');
						cb.onDone('tool_use');
						break;
					default:
						cb.onToken(turns.length === 4 ? 'child done' : 'parent done');
						cb.onDone('end_turn');
				}
				return new AbortController();
			};
			const write = files.writeFile.bind(files);
			files.writeFile = async (uri, ...args) => {
				const result = await write(uri, ...args);
				if (uri.path === URI.joinPath(root, 'first').path) { agent.pause(agent.execution!.id); }
				return result;
			};
			const text = 'Use the revised requirement';
			const run = agent.run('delegate', { sessionId: 'session', requestId: 'turn' });
			try {
				await beforeEnd(paused.p, run);
				assert.equal(turns.length, 2);
				assert.equal((await files.readFile(URI.joinPath(root, 'first'))).value.toString(), 'saved');
				assert.equal(await files.exists(URI.joinPath(root, 'stale')), false);
				assert.equal(agent.resume(agent.execution!.id, { text, readOnly }), true);
				await run;
				assert.equal(agent.status, 'stopped');
				assert.equal(turns.length, 5);
				assert.deepEqual(turns[2].messages.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
				const results = turns[2].messages.at(-2)?.content;
				assert.ok(Array.isArray(results));
				assert.deepEqual(results.map(block => [block.tool_use_id, block.is_error]), [['first', false], ['stale', true]]);
				assert.match(String(results[1].content), /^\[denied\]/);
				for (const turn of turns.slice(2)) {
					assert.equal(turn.messages.filter(m => m.role === 'user' && String(m.content).includes(text)).length, 1);
					assert.equal(turn.tools.includes('write_file'), !readOnly);
					assert.ok(turn.tools.includes('read_file'));
				}
				assert.equal(await files.exists(URI.joinPath(root, 'stale')), false);
				assert.equal(await files.exists(URI.joinPath(root, 'fresh')), !readOnly);
			} finally {
				listener.dispose();
				agent.stop();
				await run;
				agent.dispose();
				files.dispose();
			}
		});
	}

	test('all live children must reach a checkpoint and each revisits its plain answer after a supplement', async () => {
		const { files, model, manager, control, stop, paused, id } = fixture();
		const pending = [new DeferredPromise<AIStreamCallbacks>(), new DeferredPromise<AIStreamCallbacks>()];
		const resumed: AIMessage[][] = [];
		let calls = 0;
		model.streamChat = (messages, _tools, _options, callbacks) => {
			const request = pending[calls++];
			if (request) { void request.complete(callbacks); }
			else {
				resumed.push(structuredClone(messages));
				callbacks.onToken('fresh answer');
				callbacks.onDone('end_turn');
			}
			return new AbortController();
		};
		const run = manager.execute([child('a'), child('b')], { control, signal: stop.signal });
		try {
			const [first, second] = await beforeEnd(Promise.all(pending.map(request => request.p)), run);
			assert.equal(control.pause(id), true);
			first.onToken('old answer');
			first.onDone('end_turn');
			await Promise.resolve();
			assert.equal(control.snapshot.state, 'pausing');
			second.onToken('old answer');
			second.onDone('end_turn');
			await beforeEnd(paused.p, run);
			assert.equal(resumed.length, 0);
			assert.equal(control.resume(id, { text: 'Check again' }), true);
			assert.deepEqual((await run).map(result => result.text), ['fresh answer', 'fresh answer']);
			assert.equal(resumed.length, 2);
			for (const messages of resumed) {
				assert.equal(messages.at(-1)?.content, 'Check again');
				assert.equal(messages.at(-2)?.role, 'assistant');
			}
			// No child remains registered to block the next parent checkpoint.
			assert.equal(control.pause(id), true);
			const parent = control.checkpoint(stop.signal);
			assert.equal(control.snapshot.state, 'paused');
			assert.equal(control.resume(id), true);
			await parent;
		} finally {
			stop.abort();
			await run;
			files.dispose();
		}
	});

	test('stop while paused releases the child without dispatching a pending write', async () => {
		const { files, model, manager, control, stop, paused, id } = fixture();
		model.streamChat = (_messages, _tools, _options, cb) => {
			control.pause(id);
			cb.onToolUse('write_file', { path: 'cancelled', content: 'never' }, 'one');
			cb.onDone('tool_use');
			return new AbortController();
		};
		const run = manager.execute([child('cancel')], { control, signal: stop.signal });
		try {
			await beforeEnd(paused.p, run);
			control.stop();
			stop.abort();
			assert.equal((await run)[0].status, 'aborted');
			assert.equal(await files.exists(URI.joinPath(root, 'cancelled')), false);
			assert.deepEqual(manager.getRunningAgents(), []);
		} finally {
			stop.abort();
			await run;
			files.dispose();
		}
	});

	test('a supplement during a child summary rebuilds the next chat and its tools before dispatch', async () => {
		const { files, model, manager, control, config, stop, paused, id } = fixture();
		files.setFile('/tmp/test-workspace/log.txt', 'log line\n'.repeat(500));
		await config.updateValue('ai.modelContextTokens', 16_000);
		const chats: { messages: AIMessage[]; tools: string[] }[] = [];
		let summaries = 0;
		model.streamChat = (messages, tools, _options, cb) => {
			if (!tools.length) {
				if (++summaries === 1) { control.pause(id); }
				cb.onToken('summary');
				cb.onDone('end_turn');
			} else {
				chats.push({ messages: structuredClone(messages), tools: tools.map(t => t.name) });
				if (!summaries) {
					cb.onToolUse('read_file', { path: 'log.txt' }, 'read-' + chats.length);
					cb.onDone('tool_use');
				} else {
					cb.onToken('updated answer');
					cb.onDone('end_turn');
				}
			}
			return new AbortController();
		};
		const run = manager.execute([child('inspect log')], { control, signal: stop.signal });
		try {
			await beforeEnd(paused.p, run);
			const before = chats.length;
			assert.ok(chats.at(-1)?.tools.includes('write_file'));
			assert.equal(control.resume(id, { text: 'review only', readOnly: true }), true);
			assert.equal((await run)[0].text, 'updated answer');
			assert.equal(chats.length, before + 1);
			const resumed = chats[before];
			assert.ok(!resumed.tools.includes('write_file'));
			assert.match(String(resumed.messages.at(-1)?.content), /review only/);
		} finally {
			stop.abort();
			await run;
			files.dispose();
		}
	});

	test('an approval that resolves after pause cannot create a worktree', async () => {
		const { files, manager, control, stop, id } = fixture();
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		const invocations: string[] = [];
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: {
			ipcRenderer: { invoke: async (channel: string) => { invocations.push(channel); throw new Error('Unexpected worktree operation'); } }
		} });
		try {
			const [result] = await manager.execute([{ ...child('worktree'), isolation: 'worktree' }], {
				control, signal: stop.signal,
				approve: async (_command, _cwd, signal) => {
					assert.equal(control.pause(id), true);
					assert.equal(signal?.aborted, true);
					return true;
				},
			});
			assert.equal(result.status, 'error');
			assert.match(result.error ?? '', /declined/);
			assert.deepEqual(invocations, []);
			assert.deepEqual(manager.getRunningAgents(), []);
		} finally {
			if (previous) { Object.defineProperty(globalThis, 'vscode', previous); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
			stop.abort();
			files.dispose();
		}
	});
});
