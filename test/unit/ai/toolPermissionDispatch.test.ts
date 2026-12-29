/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Barrier } from '../../../src/vs/base/common/async.js';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import type { AgentExternalTool } from '../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { IStudioFileEdits, StudioEditReview } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { ToolExecutor } from '../../../src/vs/platform/ai/browser/toolExecutor.js';
import type { AIMessage, AskUserQuestionInput } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { readAgentRun } from '../../../src/vs/platform/ai/common/agentRunResult.js';
import { InputRecorder } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { MemoryStore } from '../../../src/vs/platform/ai/common/memoryStore.js';
import { resolveConfiguredToolPolicy, toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import type { ToolDecision } from '../../../src/vs/platform/ai/common/toolPolicy.js';
import type { AgentToolCall } from '../../../src/vs/platform/ai/common/toolRuntime.js';
import { createAgentDeps, createTestAgent, MockConfigurationService, MockDiffStore, MockFileService, testFileEdits } from './helpers/testMocks.js';

suite('Tool permission dispatch', () => {
	const options = { sessionId: 'session', requestId: 'turn', history: [] };
	const path = 'src/example.ts';
	const read = { id: 'read', name: 'read_file', input: { path } };
	const write = { id: 'write', name: 'write_file', input: { path, content: 'new version' } };
	const edit = { id: 'edit', name: 'edit_file', input: { path, old_string: 'old', new_string: 'new' } };
	const task = { id: 'create', name: 'TaskCreate', input: { subject: 'build', description: 'Check the output' } };
	const delegate = { id: 'delegate', name: 'Agent', input: { description: 'Check the file', prompt: 'Inspect the file' } };
	const extensionIdentity = { type: 'extension', id: 'fixture.lookup' } as const;
	const lookup = { id: 'lookup', name: 'ext_model_alias', input: { query: 'fixture' } };
	const extension = (invoke: AgentExternalTool['invoke'], name = lookup.name, id: string = extensionIdentity.id): AgentExternalTool => ({
		identity: { type: 'extension', id },
		definition: { name, description: 'fixture', input_schema: { type: 'object', properties: {}, required: [] } },
		invoke,
	});
	type Question = AskUserQuestionInput & { requestId: string };
	let agent: ReturnType<typeof createTestAgent>;
	let files: MockFileService;
	let target: URI;
	let config: MockConfigurationService;
	let edits: IStudioFileEdits;
	let store: MockDiffStore;
	let historyStore: MemoryStore;
	let tool: ToolExecutor;
	let turns: { messages: AIMessage[]; names: string[] }[];
	let batches: AgentToolCall[][];
	let beforeResponse: (turn: number) => void;
	let indexed: string[];
	const rules = (value: Record<string, ToolDecision>) => config.setValue(toolPermissionsSetting, value);
	const disk = async () => (await files.readFile(target)).value.toString();
	const outcomes = () => agent.steps.filter(step => step.type === 'tool_result').map(step => [step.toolCallId, step.outcome]);
	const results = (turn: number) => {
		const content = turns[turn].messages.findLast(message => message.role === 'tool')?.content;
		assert.ok(Array.isArray(content));
		return content.filter(block => block.type === 'tool_result');
	};

	setup(async () => {
		files = new MockFileService();
		store = new MockDiffStore(files);
		config = new MockConfigurationService();
		edits = { ...testFileEdits };
		const deps = createAgentDeps({ configurationService: config, fileService: files, diffStore: store, fileEdits: edits });
		target = URI.joinPath(deps.workspaceContextService.getWorkspace().folders[0].uri, path);
		historyStore = new MemoryStore(deps.workspaceContextService.getWorkspace().folders[0].uri.fsPath, files, deps.logService);
		await files.writeFile(target, VSBuffer.fromString('old disk value'));
		turns = [];
		batches = [];
		indexed = [];
		beforeResponse = () => { };
		deps.indexService.indexFile = async file => { indexed.push(file); };
		deps.aiModelService.streamChat = (messages, tools, _options, callbacks) => {
			const index = turns.length;
			const trace = { provider: 'openai' as const, attempt: 1, messages: [], toolCount: tools.length };
			_options.onRequestTrace?.({ ...trace, stage: 'submitted' });
			_options.onRequestTrace?.({ ...trace, stage: 'response', status: 200 });
			callbacks.onUsage?.({ inputTokens: 3, outputTokens: 2 });
			turns.push({ messages: structuredClone(messages), names: tools.map(t => t.name) });
			beforeResponse(index);
			const calls = batches[index];
			if (calls?.length) {
				for (const call of calls) { callbacks.onToolUse(call.name, call.input, call.id); }
				callbacks.onDone('tool_use');
			} else {
				callbacks.onToken('done');
				callbacks.onDone('end_turn');
			}
			return new AbortController();
		};
		agent = createTestAgent(deps);
		tool = new ToolExecutor(files, deps.logService, store, deps.indexService, deps.markerService,
			deps.workspaceContextService, config, new AbortController().signal,
			undefined, undefined, undefined, undefined, undefined, undefined, undefined, options, edits);
	});
	teardown(async () => {
		if (agent.isRunning) { agent.stop(); }
		agent.dispose();
		await store.whenSaved();
		store.dispose();
		files.dispose();
		config.onDidChangeConfigurationEmitter.dispose();
	});

	for (const mode of ['success', 'partial', 'cancelled'] as const) {
		test('reconstructs a ' + mode + ' run from durable references without applying a second edit', async () => {
			const recorder = new InputRecorder(options.sessionId, options.requestId);
			batches = [[write], [read]];
			if (mode === 'partial') { rules({ read_file: 'deny' }); }
			if (mode === 'cancelled') { beforeResponse = index => { if (index === 1) { agent.stop(); } }; }
			await agent.run('write then inspect', { ...options, inputRecorder: recorder });
			const saved = await historyStore.loadLatestForChat(options.sessionId);
			assert.ok(saved?.runArchive);
			const result = readAgentRun(saved);
			assert.equal(result.status, mode);
			assert.equal(result.cancellationRequested, mode === 'cancelled');
			assert.equal(result.finalMessage, mode === 'cancelled' ? null : 'done');
			assert.deepEqual(result.usage, { inputTokens: turns.length * 3, outputTokens: turns.length * 2 });
			assert.equal(result.attempts.filter(attempt => attempt.phase === 'sent').length, turns.length);
			assert.equal(result.attempts.filter(attempt => attempt.phase === 'received').length, turns.length);
			assert.equal(result.changedFiles.length, 1);
			assert.equal(result.changedFiles[0].changes[0].toolCallId, write.id);
			assert.deepEqual(result, agent.lastResult);
			assert.doesNotMatch(JSON.stringify(saved.runArchive), /new version|example\.ts|write then inspect|toolInput|assistantMessage/);
			const repeated = { ...saved.runArchive, events: [...saved.runArchive.events, ...saved.runArchive.events] };
			assert.deepEqual(readAgentRun({ ...saved, runArchive: repeated }), result);
			assert.equal(store.groups.length, 1);
			assert.equal(await disk(), write.input.content);
		});
	}

	test('denied calls cannot bypass the catalog through forged model output or direct executor calls', async () => {
		const calls = [read, write, edit, task, delegate];
		rules({ read_file: 'deny', write_file: 'deny', edit_file: 'deny', TaskCreate: 'deny', Agent: 'deny' });
		let reviews = 0;
		edits.review = async () => { reviews++; return true; };
		batches = [calls];
		await agent.run('inspect', options);
		assert.deepEqual(outcomes(), calls.map(call => [call.id, 'denied']));
		for (const call of calls) {
			assert.ok(!turns[0].names.includes(call.name));
			assert.equal((await tool.executeCall(call.name, call.input)).outcome, 'denied');
		}
		assert.equal(turns.length, 2);
		assert.doesNotMatch(JSON.stringify(results(1)), /old disk value/);
		assert.equal(reviews, 0);
		assert.deepEqual(agent.tasks, []);
		assert.deepEqual(store.groups, []);
		assert.deepEqual(indexed, []);
		assert.equal(await disk(), 'old disk value');
	});

	test('the main and delegated executors both recheck a previously advertised write immediately before dispatch', async () => {
		batches = [[delegate, { ...write, id: 'parent' }], [write]];
		beforeResponse = index => { if (index === 1) { rules({ write_file: 'deny' }); } };
		await agent.run('delegate', options);
		assert.ok(turns[0].names.includes(write.name));
		assert.ok(turns[1].names.includes(write.name));
		assert.ok(!turns[2].names.includes(write.name));
		assert.match(String(results(2)[0].content), /^\[denied\]/);
		assert.deepEqual(outcomes(), [[delegate.id, 'success'], ['parent', 'denied']]);
		assert.equal(await disk(), 'old disk value');
		assert.deepEqual(store.groups, []);
		assert.deepEqual(indexed, []);
	});

	test('a delegated read prompts for the resolved path and a forged denied write cannot reuse that answer', async () => {
		rules({ read_file: 'confirm', write_file: 'deny' });
		batches = [[delegate], [read, write]];
		const questions: Question[] = [];
		agent.onDidAskQuestion(q => { questions.push(q); agent.answerQuestion('allow-once', q.requestId); });
		await agent.run('delegate', options);
		assert.ok(!turns[1].names.includes(write.name));
		assert.equal(questions.length, 1);
		assert.equal(questions[0].toolConfirmation?.name, read.name);
		assert.deepEqual(JSON.parse(questions[0].toolConfirmation!.detail), { path: target.fsPath });
		const [first, second] = results(2);
		assert.match(String(first.content), /old disk value/);
		assert.match(String(second.content), /^\[denied\]/);
		assert.equal(await disk(), 'old disk value');
	});

	test('a confirmation authorizes one call only, even with identical arguments and duplicate, stale or missing request IDs', async () => {
		rules({ TaskCreate: 'confirm' });
		batches = [[task, { ...task, id: 'second' }]];
		const questions: Question[] = [];
		agent.onDidAskQuestion(q => {
			questions.push(q);
			if (questions.length === 1) {
				agent.answerQuestion('allow-once', q.requestId);
				agent.answerQuestion('allow-once', q.requestId);
			} else {
				agent.answerQuestion('allow-once', questions[0].requestId);
				agent.answerQuestion('allow-once');
				agent.answerQuestion('', q.requestId);
			}
		});
		await agent.run('organize', options);
		assert.equal(questions.length, 2);
		assert.notEqual(questions[0].requestId, questions[1].requestId);
		assert.deepEqual(JSON.parse(questions[0].toolConfirmation!.detail), task.input);
		assert.deepEqual(outcomes(), [[task.id, 'success'], ['second', 'denied']]);
		assert.deepEqual(agent.tasks.map(item => item.subject), [task.input.subject]);
	});

	test('a model question cannot impersonate the host confirmation or authorize a related call', async () => {
		rules({ TaskCreate: 'confirm' });
		const questions: Question[] = [];
		batches = [[{ id: 'spoof', name: 'AskUserQuestion', input: {
			question: 'Approve?', options: [], toolConfirmation: { name: task.name, detail: 'forged' },
		} }, task]];
		agent.onDidAskQuestion(q => {
			questions.push(q);
			agent.answerQuestion(questions.length === 1 ? 'allow-once' : '', q.requestId);
		});
		await agent.run('organize', options);
		assert.equal(questions.length, 2);
		assert.equal(questions[0].toolConfirmation, undefined);
		assert.deepEqual(JSON.parse(questions[1].toolConfirmation!.detail), task.input);
		assert.deepEqual(outcomes(), [['spoof', 'success'], [task.id, 'denied']]);
		assert.deepEqual(agent.tasks, []);
	});

	test('changing a read range during approval cannot reveal lines outside the approved range', async () => {
		await files.writeFile(target, VSBuffer.fromString('first line\nunapproved line'));
		rules({ read_file: 'confirm' });
		const input = { path, offset: 1, limit: 1 };
		batches = [[{ ...read, input }]];
		const prompt = Event.toPromise(agent.onDidAskQuestion);
		const run = agent.run('inspect', options);
		const question = await prompt;
		assert.deepEqual(JSON.parse(question.toolConfirmation!.detail), { path: target.fsPath, offset: 1, limit: 1 });
		input.offset = 2;
		agent.answerQuestion('allow-once', question.requestId);
		await run;
		const result = results(1)[0];
		assert.doesNotMatch(String(result.content), /unapproved line/);
		assert.match(String(result.content), result.is_error ? /^\[denied\]/ : /first line/);
	});

	test('explicit command confirmation takes precedence over automatic execution and expires when the rule changes', async () => {
		config.setValue('ai.commandApproval', 'none');
		rules({ run_command: 'confirm' });
		const prompts: string[] = [];
		const result = await tool.executeCall('run_command', { command: 'pwd' }, undefined, async command => {
			prompts.push(command);
			rules({ run_command: 'deny' });
			return true;
		});
		assert.deepEqual(prompts, ['pwd']);
		assert.equal(result.outcome, 'denied');
		assert.equal(result.code, 'studio.commandNotRun');
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
	});

	for (const decision of ['allow', 'deny'] as const) {
		test('a pending one-call approval expires when changed to ' + decision, async () => {
			rules({ TaskCreate: 'confirm' });
			batches = [[task]];
			const prompt = Event.toPromise(agent.onDidAskQuestion);
			const run = agent.run('organize', options);
			const question = await prompt;
			assert.equal(agent.status, 'waiting_for_approval');
			rules({ TaskCreate: decision });
			agent.answerQuestion('allow-once', question.requestId);
			await run;
			assert.deepEqual(outcomes(), [[task.id, 'denied']]);
			assert.deepEqual(agent.tasks, []);
		});
	}

	for (const action of ['pause', 'stop'] as const) {
		test(action + ' invalidates a pending confirmation and a late approval cannot create a task', async () => {
			rules({ TaskCreate: 'confirm' });
			batches = [[task]];
			const prompt = Event.toPromise(agent.onDidAskQuestion);
			const run = agent.run('organize', options);
			const question = await prompt;
			const execution = agent.execution!.id;
			if (action === 'pause') {
				const paused = Event.toPromise(Event.filter(agent.onDidChangeExecution, () => agent.execution?.state === 'paused'));
				assert.equal(agent.pause(execution), true);
				await paused;
				assert.equal(agent.resume(execution), true);
			} else { agent.stop(); }
			agent.answerQuestion('allow-once', question.requestId);
			await run;
			assert.equal(agent.status, 'stopped');
			assert.deepEqual(agent.tasks, []);
			assert.deepEqual(outcomes(), [[task.id, action === 'pause' ? 'denied' : 'cancelled']]);
		});
	}

	test('configured file confirmation uses the real diff once per write and rechecks settings after the user responds', async () => {
		rules({ write_file: 'confirm' });
		const reviews: StudioEditReview[] = [];
		edits.review = async request => {
			reviews.push(request);
			if (reviews.length === 2) { rules({ write_file: 'deny' }); }
			return true;
		};
		assert.equal((await tool.executeCall(write.name, write.input)).outcome, 'success');
		assert.equal((await tool.executeCall(write.name, { path, content: 'another version' })).outcome, 'denied');
		assert.deepEqual(reviews.map(review => [review.uri.fsPath, review.before, review.after]), [
			[target.fsPath, 'old disk value', 'new version'], [target.fsPath, 'new version', 'another version'],
		]);
		assert.equal(await disk(), 'new version');
		assert.equal(store.groups.length, 1);
	});

	test('allow cannot bypass mandatory dirty editor review or persist the approved draft to disk', async () => {
		rules({ edit_file: 'allow' });
		let draft = 'old draft value';
		let reviews = 0;
		edits.isDirty = () => true;
		edits.dirtyDocument = async uri => ({
			uri, id: 'draft', version: 1, value: draft, eol: '\n', isCurrent: () => true, apply: value => { draft = value; },
		});
		edits.review = async request => request.dirty && ++reviews === 2;
		batches = [[edit, { ...edit, id: 'approved' }]];
		await agent.run('update the draft', options);
		assert.equal(reviews, 2);
		assert.deepEqual(outcomes(), [[edit.id, 'denied'], ['approved', 'success']]);
		assert.equal(draft, 'new draft value');
		assert.equal(await disk(), 'old disk value');
		assert.deepEqual(indexed, []);
		assert.equal(store.groups[0].hunks[0].editorModel, 'draft');
		assert.doesNotMatch(JSON.stringify(agent.steps), /old draft value|new draft value/);
	});

	for (const phase of ['before request', 'after advertisement'] as const) {
		test('MCP registry identity is denied ' + phase + ' regardless of the provider alias', async () => {
			const name = 'mcp_model_alias';
			let invocations = 0;
			const external: AgentExternalTool = {
				identity: { type: 'mcp', id: 'host_lookup' },
				definition: { name, description: 'fixture', input_schema: { type: 'object', properties: {}, required: [] } },
				invoke: async () => { invocations++; return { text: 'external', outcome: 'success' }; },
			};
			const deny = () => rules({ 'mcp:host_lookup': 'deny', 'extension:host_lookup': 'allow', 'mcp:mcp_model_alias': 'allow' });
			if (phase === 'before request') { deny(); }
			else { beforeResponse = deny; }
			batches = [[{ id: 'forged', name, input: {} }]];
			await agent.run('inspect', { ...options, externalTools: [external] });
			assert.equal(turns[0].names.includes(name), phase === 'after advertisement');
			assert.equal(invocations, 0);
			assert.deepEqual(outcomes(), [['forged', 'denied']]);
			assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
		});

		test('extension registry denial ' + phase + ' wins over an allowed alias and a same-ID MCP rule', async () => {
			const deny = () => rules({ 'extension:fixture.lookup': 'deny', 'extension:ext_model_alias': 'allow', 'mcp:fixture.lookup': 'allow' });
			if (phase === 'before request') { deny(); }
			else { beforeResponse = deny; }
			let approvals = 0;
			const external = extension(async () => { approvals++; return { text: 'unexpected', outcome: 'success' }; });
			batches = [[lookup]];
			await agent.run('inspect', { ...options, externalTools: [external] });
			assert.equal(turns[0].names.includes(lookup.name), phase === 'after advertisement');
			assert.ok(!turns[1].names.includes(lookup.name));
			assert.equal(approvals, 0);
			assert.deepEqual(outcomes(), [[lookup.id, 'denied']]);
			assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
		});
	}

	for (const decision of ['allow', 'confirm'] as const) {
		test('extension ' + decision + ' still sends each call to the host for a separate decision', async () => {
			rules({ 'extension:fixture.lookup': decision, 'extension:ext_model_alias': 'deny', 'mcp:fixture.lookup': 'deny' });
			assert.equal(resolveConfiguredToolPolicy(config, lookup.name, { external: extensionIdentity }), 'confirm');
			const approvals: string[] = [];
			const executed: string[] = [];
			const external = extension(async call => {
				approvals.push(call.id);
				// This fixture stands in for the host, which declines the first request.
				if (call.id !== 'second') { return { text: 'skipped', outcome: 'denied' }; }
				executed.push(call.id);
				return { text: 'approved once', outcome: 'success' };
			});
			batches = [[lookup, { ...lookup, id: 'second' }]];
			await agent.run('inspect', { ...options, externalTools: [external] });
			assert.ok(turns[0].names.includes(lookup.name));
			assert.deepEqual(approvals, [lookup.id, 'second']);
			assert.deepEqual(executed, ['second']);
			assert.deepEqual(outcomes(), [[lookup.id, 'denied'], ['second', 'success']]);
			assert.match(String(results(1)[0].content), /^\[denied\]/);
			assert.equal(results(1)[1].content, 'approved once');
		});
	}

	test('a colliding extension cannot replace a built-in or take over another denied alias', async () => {
		rules({ read_file: 'allow', 'extension:fixture.lookup': 'deny', 'extension:second': 'allow' });
		let approvals = 0;
		const invoke: AgentExternalTool['invoke'] = async () => { approvals++; return { text: 'unexpected', outcome: 'success' }; };
		const externalTools = [extension(invoke, read.name, 'second'), extension(invoke), extension(invoke, lookup.name, 'second')];
		batches = [[read, lookup]];
		await agent.run('inspect', { ...options, externalTools });
		assert.equal(turns[0].names.filter(name => name === read.name).length, 1);
		assert.ok(!turns[0].names.includes(lookup.name));
		assert.match(String(results(1)[0].content), /old disk value/);
		assert.deepEqual(outcomes(), [[read.id, 'success'], [lookup.id, 'denied']]);
		assert.equal(approvals, 0);
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
	});

	test('a registration lost while preparing the request is not advertised, even with a valid alias fallback', async () => {
		let current = true;
		const calls: string[] = [];
		const first: AgentExternalTool = {
			...extension(async () => { calls.push('first'); return { text: 'unexpected', outcome: 'success' }; }),
			isCurrent: () => {
				queueMicrotask(() => { current = false; });
				return current;
			},
		};
		const second = extension(async () => { calls.push('second'); return { text: 'unexpected', outcome: 'success' }; }, lookup.name, 'second');
		batches = [[lookup]];
		await agent.run('inspect', { ...options, externalTools: [first, second] });
		assert.ok(turns.every(turn => !turn.names.includes(lookup.name)));
		assert.deepEqual(calls, []);
		assert.deepEqual(outcomes(), [[lookup.id, 'denied']]);
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
	});

	test('stale registry entries fail closed after advertisement and are rechecked on each model request', async () => {
		let available = true;
		const approvals: string[] = [];
		const first: AgentExternalTool = {
			...extension(async call => { approvals.push(call.id); return { text: 'skipped', outcome: 'denied' }; }),
			isCurrent: () => {
				if (!available) { throw new Error('registry closed'); }
				return true;
			},
			reportsDispatch: true,
		};
		const second = extension(async () => { approvals.push('wrong host'); return { text: 'unexpected', outcome: 'success' }; }, lookup.name, 'second');
		beforeResponse = index => { available = index !== 0; };
		batches = [[lookup], [{ ...lookup, id: 'unadvertised' }], [{ ...lookup, id: 'fresh' }]];
		await agent.run('inspect', { ...options, externalTools: [first, second] });
		assert.deepEqual(turns.map(turn => turn.names.includes(lookup.name)), [true, false, true, true]);
		assert.deepEqual(approvals, ['fresh']);
		assert.deepEqual(outcomes(), [[lookup.id, 'denied'], ['unadvertised', 'denied'], ['fresh', 'denied']]);
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
	});

	test('a delegate cannot use a forged extension call from the parent catalog', async () => {
		rules({ 'extension:fixture.lookup': 'allow' });
		let approvals = 0;
		const external = extension(async () => { approvals++; return { text: 'unexpected', outcome: 'success' }; });
		batches = [[delegate], [lookup]];
		await agent.run('delegate', { ...options, externalTools: [external] });
		assert.ok(turns[0].names.includes(lookup.name));
		assert.ok(!turns[1].names.includes(lookup.name));
		assert.match(String(results(2)[0].content), /^\[denied\]/);
		assert.deepEqual(outcomes(), [[delegate.id, 'success']]);
		assert.equal(approvals, 0);
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
	});

	test('read-only excludes even an explicitly allowed extension and rejects forged calls', async () => {
		rules({ 'extension:fixture.lookup': 'allow' });
		let approvals = 0;
		const external = extension(async () => { approvals++; return { text: 'unexpected', outcome: 'success' }; });
		batches = [[lookup]];
		await agent.run('inspect', { ...options, readOnly: true, externalTools: [external] });
		assert.ok(turns.every(turn => !turn.names.includes(lookup.name)));
		assert.equal(approvals, 0);
		assert.deepEqual(outcomes(), [[lookup.id, 'denied']]);
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
	});

	test('entering plan mode blocks sibling calls and plan approval cannot approve an extension call', async () => {
		rules({ 'extension:fixture.lookup': 'allow' });
		const approvals: string[] = [];
		const external = extension(async call => { approvals.push(call.id); return { text: 'skipped', outcome: 'denied' }; });
		batches = [
			[{ id: 'enter', name: 'EnterPlanMode', input: {} }, lookup],
			[{ id: 'exit', name: 'ExitPlanMode', input: { content: 'Review the fixture' } }, { ...lookup, id: 'sibling' }],
			[{ ...lookup, id: 'after-plan' }],
		];
		const prompt = Event.toPromise(agent.onDidEnterPlanMode);
		const run = agent.run('plan', { ...options, externalTools: [external] });
		const question = await prompt;
		assert.equal(agent.status, 'waiting_for_approval');
		assert.deepEqual(approvals, []);
		agent.approvePlan(true, question.requestId);
		await run;
		assert.deepEqual(turns.map(turn => turn.names.includes(lookup.name)), [true, false, true, true]);
		assert.deepEqual(approvals, ['after-plan']);
		assert.deepEqual(outcomes(), [['enter', 'success'], [lookup.id, 'denied'], ['exit', 'success'], ['sibling', 'denied'], ['after-plan', 'denied']]);
	});

	for (const action of ['pause', 'stop'] as const) {
		test(action + ' invalidates a pending extension approval before a late answer or queued dispatch', async () => {
			rules({ 'extension:fixture.lookup': 'confirm' });
			const waiting = new Barrier();
			const answer = new Barrier();
			const approvals: string[] = [];
			const executed: string[] = [];
			const external = extension(async (call, signal, approvalSignal, onDispatch) => {
				approvals.push(call.id);
				waiting.open();
				await answer.wait();
				if (signal.aborted) { return { text: 'stopped', outcome: 'cancelled' }; }
				if (approvalSignal?.aborted) { return { text: 'expired', outcome: 'denied' }; }
				onDispatch?.();
				executed.push(call.id);
				return { text: 'unexpected', outcome: 'success' };
			});
			batches = [[lookup, { ...lookup, id: 'queued' }], [{ ...lookup, id: 'forged' }]];
			const run = agent.run('inspect', { ...options, externalTools: [{ ...external, reportsDispatch: true }] });
			await waiting.wait();
			const execution = agent.execution!.id;
			if (action === 'pause') {
				const paused = Event.toPromise(Event.filter(agent.onDidChangeExecution, () => agent.execution?.state === 'paused'));
				assert.ok(agent.pause(execution));
				answer.open();
				await paused;
				assert.ok(agent.resume(execution, { readOnly: true }));
			} else {
				agent.stop();
				answer.open();
			}
			await run;
			assert.deepEqual(approvals, [lookup.id]);
			assert.deepEqual(executed, []);
			assert.deepEqual(outcomes(), action === 'stop' ? [[lookup.id, 'cancelled']]
				: [[lookup.id, 'denied'], ['queued', 'denied'], ['forged', 'denied']]);
			assert.ok(turns.slice(1).every(turn => !turn.names.includes(lookup.name)));
			assert.equal(agent.status, 'stopped');
			assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
		});
	}

	test('declining a host approval leaves the known file edit fully accounted for', async () => {
		const external = extension(async (_call, _signal, _approval, _onDispatch, onApproval) => {
			onApproval?.('requested');
			return { text: 'skipped', outcome: 'denied' };
		});
		batches = [[write, lookup]];
		await agent.run('inspect', { ...options, externalTools: [{ ...external, reportsDispatch: true }] });
		assert.deepEqual(outcomes(), [[write.id, 'success'], [lookup.id, 'denied']]);
		assert.deepEqual(store.audit.list(options.sessionId).filter(e => e.tool === 'external').map(e => e.action), ['requested', 'denied']);
		const history = store.taskHistory.describe(options.sessionId, options.requestId);
		assert.ok(history?.complete);
		assert.equal(history.files.length, 1);
		assert.deepEqual(history.unverified, []);
	});

	test('a dispatched call counts even if execution fails, and a second notification cannot mark it twice', async () => {
		const history = store.taskHistory;
		const mark = history.markUnverified.bind(history);
		let reports = 0;
		history.markUnverified = (...args) => { reports++; mark(...args); };
		const external = extension(async (_call, _signal, _approval, onDispatch, onApproval) => {
			onApproval?.('requested');
			onApproval?.('approved');
			onApproval?.('approved');
			onDispatch?.();
			onDispatch?.();
			throw new Error('connection lost after dispatch');
		});
		batches = [[lookup]];
		await agent.run('inspect', { ...options, externalTools: [{ ...external, reportsDispatch: true }] });
		assert.deepEqual(outcomes(), [[lookup.id, 'error']]);
		assert.equal(reports, 1);
		assert.deepEqual(store.audit.list(options.sessionId).map(e => [e.action, e.approval]), [
			['requested', 'user'], ['approved', 'user'], ['started', undefined], ['failed', undefined],
		]);
		assert.doesNotMatch(store.audit.serialize(), /connection lost|fixture\.lookup/);
		assert.equal(history.describe(options.sessionId, options.requestId)?.complete, false);
	});

	test('a late dispatch notice remains scoped to the original turn during another session', async () => {
		const notifications: (() => void)[] = [];
		const external = extension(async (_call, _signal, _approval, onDispatch) => {
			if (onDispatch) { notifications.push(onDispatch); }
			return { text: 'result unavailable', outcome: 'error' };
		});
		batches = [[lookup]];
		await agent.run('inspect', { ...options, externalTools: [{ ...external, reportsDispatch: true }] });
		assert.equal(notifications.length, 1);
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId), undefined);
		beforeResponse = () => notifications[0]();
		await agent.run('follow-up', { ...options, sessionId: 'other', requestId: 'next' });
		assert.equal(store.taskHistory.describe(options.sessionId, options.requestId)?.complete, false);
		assert.equal(store.taskHistory.describe('other', 'next'), undefined);
		assert.deepEqual(store.audit.list(options.sessionId).map(e => e.action), ['failed']);
		assert.deepEqual(store.audit.list('other'), []);
	});

	test('a legacy adapter without dispatch reporting conservatively marks the undo history', async () => {
		rules({ 'extension:fixture.lookup': 'confirm' });
		const external = extension(async () => ({ text: 'host approved', outcome: 'success' }));
		batches = [[write, lookup]];
		await agent.run('inspect', { ...options, externalTools: [external] });
		assert.deepEqual(outcomes(), [[write.id, 'success'], [lookup.id, 'success']]);
		const history = store.taskHistory.describe(options.sessionId, options.requestId);
		assert.ok(history);
		assert.equal(history.complete, false);
		assert.equal(history.files.length, 1);
		assert.equal(history.files[0].filePath, target.fsPath);
		assert.equal(history.unverified.length, 1);
		assert.doesNotMatch(JSON.stringify(history), /host approved/);
		assert.deepEqual(store.audit.list(options.sessionId).filter(e => e.tool === 'external').map(e => e.action), ['completed']);
	});
});
