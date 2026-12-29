/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { getBuiltInTools, withoutCommandOutputFile } from '../../../src/vs/platform/ai/common/aiTools.js';
import type { AIMessage, AITool } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { agentContextLimits } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { InputRecorder, readInputRecord } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { withSystemPrompt } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { reviewTeamConnections, teamInputOverview } from '../../../src/vs/platform/ai/common/teamModelInput.js';
import { memberAgentTool, memberMessageTool } from '../../../src/vs/platform/ai/common/teamSubagents.js';
import { reviewMemberTools } from '../../../src/vs/platform/ai/common/teamToolInput.js';
import { builtInPolicy } from '../../../src/vs/platform/ai/common/toolPolicyInput.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';

const baseline = {
	ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'b'.repeat(40),
	index: 'c'.repeat(64), fingerprint: 'd'.repeat(64), tracked: 4, staged: 1, changed: 2, ignored: 1,
} as const;
const profile = 'PRIVATE_PROFILE';
const task = 'PRIVATE_TASK';
const session = 'session';
const turn = 'turn';
const selection = { apiType: 'openai', endpoint: 'https://private.invalid/v1', modelId: 'PRIVATE_MODEL', contextWindowTokens: 64000 };
const group = (name: string, override = {}) => ({ vendor: 'ai-studio', name, settings: { [name]: { ...selection, ...override } } });
const first = group('PRIVATE_A');
const other = group('PRIVATE_B', { apiType: 'anthropic', endpoint: 'https://private.invalid/proxy' });
const groups = [first, other];

async function prepare(selected = groups, configuration?: TestConfigurationService) {
	const recorder = new InputRecorder(session, turn);
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.expectGitInputs(task, [], undefined, { text: task, version: 'e'.repeat(64), profile });
	const catalog = teamCatalog(selected);
	const grant = new AbortController();
	const team = catalog.bind(catalog.models.map((model, i) => ({ role: '成员 ' + (i + 1), model: model.id })), grant.signal, () => true, 'workspace', true, task);
	await recorder.expectTeam(team, configuration);
	const messages: AIMessage[] = [{ role: 'user', content: task }];
	const options = { ...agentContextLimits(selection.contextWindowTokens, 8000), contextWindowSource: 'model' as const };
	const send = (member: number, ordinal?: number, tools: AITool[] = []) => {
		const participant = team[member - 1];
		const agent = recorder.createDelegate(member, ordinal, participant);
		const kind = participant.label.apiType;
		const trace = new ModelRequestTrace(kind, agent.observe('chat', { messages, tools, options, taskWithRules: task }));
		const [system, user] = withSystemPrompt(messages);
		const payload = {
			stream: true, max_tokens: options.maxTokens, model: selection.modelId,
			tools: tools.length ? kind === 'anthropic' ? tools : tools.map(({ name, input_schema, description }) => ({
				type: 'function', function: { name, description, parameters: input_schema },
			})) : undefined,
			...kind === 'openai' ? { messages: [system, user] } : { messages: [user], system: [{ type: 'text', text: system.content }] },
		};
		const url = kind === 'openai' ? selection.endpoint + '/chat/completions' : 'https://private.invalid/proxy/v1/messages';
		return (overrides = {}, destination = url, retry = false, status = 200) => {
			if (retry) { trace.retry(); }
			trace.submitted(JSON.stringify({ ...payload, ...overrides }), destination);
			trace.response(status);
		};
	};
	const reload = () => {
		const raw = JSON.stringify(recorder.data);
		for (const model of catalog.models) { assert.ok(!raw.includes(model.id)); }
		assert.doesNotMatch(raw, /PRIVATE_|private\.invalid|chat\/completions|proxy\/v1/);
		const record = readInputRecord(JSON.parse(raw), session, turn);
		assert.ok(record);
		const info = teamInputOverview(record);
		assert.ok(info);
		return { record, info };
	};
	return { recorder, grant, send, reload, catalog };
}

suite('Member tools in read-only start review', () => {
	const config = (rules: Record<string, string> = {}, approval = 'unsafe') => new TestConfigurationService({
		'ai.toolPermissions': rules, 'ai.commandApproval': approval, 'ai.commandSandbox': 'required',
	});
	const all = getBuiltInTools();
	const read = all.find(tool => tool.name === 'read_file')!;
	const run = all.find(tool => tool.name === 'run_command')!;
	const restricted = withoutCommandOutputFile(run);
	const verify = (info: NonNullable<ReturnType<typeof teamInputOverview>>, rules = {}, approval?: string) =>
		reviewMemberTools(info, profile, builtInPolicy(config(rules, approval)));

	test('both transports, member-only schemas and restricted command definitions are verified without storing names or rules', async () => {
		const { send, reload, grant } = await prepare(groups, config());
		send(1, undefined, [read, memberAgentTool('general-purpose'), memberMessageTool()])();
		send(1, 1, [read, restricted])();
		send(2, undefined, [run, memberAgentTool('verification'), memberMessageTool()])();
		send(2, 1, [read])();
		grant.abort();
		const { info, record } = reload();
		assert.deepEqual(info.requests.map(r => r.memberTools?.definitions.length), [3, 2, 3, 1]);
		assert.deepEqual(info.requests.map(r => !!r.memberTools?.commands), [false, true, true, false]);
		assert.notEqual(info.requests[1].memberTools?.definitions[1], info.requests[2].memberTools?.definitions[0]);
		assert.doesNotMatch(JSON.stringify(record), /run_command|read_file|stdoutFile|SendMessage|unsafe|Agent|approval|PRIVATE/);
		assert.equal(await verify(info), 'same');
		assert.equal(await verify(info, { 'mcp:elsewhere': 'deny', write_file: 'deny' }), 'same');
		assert.equal(await verify(info, { Agent: 'deny' }), 'rulesChanged');
		assert.equal(await verify(info, {}, 'all'), 'commandsChanged');
		assert.equal(await verify(info, { run_command: 'confirm' }, 'all'), 'bothChanged');
		assert.equal(await verify(info, { read_file: 'deny' }), 'unavailable');
		assert.notEqual(await reviewMemberTools(info, 'other', builtInPolicy(config())), 'same');
		record.attempts[0].memberTools = undefined;
		assert.equal(await verify(info), 'same');
		assert.equal(await verify(teamInputOverview(record)!), 'unavailable');
	});

	test('unoffered commands have no bearing on a read-only assignment', async () => {
		const { send, reload } = await prepare(groups, config());
		send(1, undefined, [read, memberAgentTool('Explore')])();
		send(1, 1, [read])();
		const { info } = reload();
		assert.equal(await verify(info, { run_command: 'deny' }, 'all'), 'same');
		assert.equal(await verify(info, { read_file: 'confirm' }, 'all'), 'rulesChanged');
	});

	test('a changed wire definition, order or retry does not inherit another attempt’s tool proof', async () => {
		for (const tools of [[read, run], [restricted, read], [{ ...read, description: 'changed' }, restricted]]) {
			const { send, reload } = await prepare(groups, config());
			const submit = send(2, undefined, [read, restricted]);
			submit({ tools });
			const { record, info } = reload();
			assert.ok(record.attempts[0].memberConnection);
			assert.equal(record.attempts[0].memberTools, undefined);
			assert.equal(await verify(info), 'unavailable');
		}
		const { send, reload } = await prepare(groups, config());
		const submit = send(1, undefined, [read]);
		submit();
		submit({ tools: [{ type: 'function', function: { name: 'other' } }] }, undefined, true);
		const { record, info } = reload();
		assert.ok(record.attempts[0].memberTools);
		assert.equal(record.attempts[1].memberTools, undefined);
		assert.equal(await verify(info), 'unavailable');
	});

	test('a revoked route, duplicate tools or another delegation layer cannot acquire a fresh proof', async () => {
		const { send, reload, grant } = await prepare(groups, config());
		const parent = send(1, undefined, [read]);
		parent();
		send(1, 1, [read, memberAgentTool('Explore')])();
		send(1, 2, [read, memberMessageTool()])();
		send(1, 3, [read, read])();
		grant.abort();
		parent({}, undefined, true);
		const { record, info } = reload();
		assert.deepEqual(record.attempts.map(item => !!item.memberTools), [true, false, false, false, false]);
		assert.equal(record.attempts.at(-1)?.memberConnection, undefined);
		assert.equal(await verify(info), 'unavailable');
	});

	test('rechecks settings on dispatch and excludes unsuccessful, cancelled, unknown and malformed tool records', async () => {
		const configuration = config();
		const { send, reload } = await prepare(groups, configuration);
		const first = send(1, undefined, [run]);
		await configuration.setUserConfiguration('ai.commandApproval', 'all');
		first();
		send(2, undefined, [read])({}, undefined, false, 401);
		send(2, 1, [{ ...read, name: 'madeUpTool' }])();
		const { record, info } = reload();
		assert.deepEqual(record.attempts.map(item => !!item.memberTools), [false, true, false]);
		assert.ok(info.requests.every(item => !item.memberTools));
		assert.equal(await verify(info), 'unavailable');
		const prior = record.attempts[1];
		const receipt = prior.memberTools!;
		for (const memberTools of [{ ...receipt, extra: 'PRIVATE' }, { ...receipt, v: 2 }, { ...receipt, commands: '' },
			{ ...receipt, definitions: ['not a digest'] }, { ...receipt, definitions: [] }]) {
			assert.equal(readInputRecord({ ...record, attempts: [record.attempts[0], { ...prior, memberTools }] }, session, turn), undefined);
		}
		for (const patch of [{ cancelled: true }, { limited: true }, { retryOf: 15 }]) {
			assert.equal(await verify(teamInputOverview({ ...record, ...patch })!), 'unavailable');
		}
	});
});

suite('Team connection versions in read-only start review', () => {
	test('separate member and child requests use the same selected connections without reauthorizing them', async () => {
		const { send, reload, grant, catalog } = await prepare();
		send(1)();
		send(2)();
		send(2, 1)();
		send(1, 1)();
		grant.abort();
		const { info, record } = reload();
		assert.deepEqual([info.tasks, info.children, info.included, info.requests.length], [2, 2, 4, 4]);
		assert.equal(record.attempts[0].memberConnection, record.attempts[3].memberConnection);
		assert.notEqual(record.attempts[0].memberConnection, record.attempts[1].memberConnection);
		assert.equal(await reviewTeamConnections(info, profile, catalog.models), 'same');
		assert.equal(await reviewTeamConnections(info, profile, teamCatalog([other, first, group('unused')]).models), 'same');
		assert.equal(await reviewTeamConnections(info, profile, teamCatalog(groups, [catalog.models[0].id]).models), 'absent');
		assert.equal(await reviewTeamConnections(info, 'another', catalog.models), 'absent');
		assert.equal(await reviewTeamConnections(info, profile, []), 'absent');
		for (const replacement of [group('PRIVATE_C'), group('PRIVATE_A', { modelId: 'PRIVATE_OTHER' }),
			group('PRIVATE_A', { apiType: 'anthropic' }), group('PRIVATE_A', { endpoint: 'https://private.invalid/v2' })]) {
			assert.equal(await reviewTeamConnections(info, profile, teamCatalog([replacement, other]).models), 'absent');
		}
		assert.equal(await reviewTeamConnections(info, profile, teamCatalog([group('PRIVATE_A', { contextWindowTokens: 32000 }), other]).models), 'windowChanged');
	});

	test('an open review retains an independent copy of the submitted window', async () => {
		const { send, reload, catalog } = await prepare();
		send(1)();
		const { info, record } = reload();
		record.attempts[0].budget!.contextTokens = 32000;
		assert.equal(await reviewTeamConnections(info, profile, catalog.models), 'same');
		assert.equal(await reviewTeamConnections(teamInputOverview(record)!, profile, catalog.models), 'windowChanged');
		assert.equal(await reviewTeamConnections(info, '\ud800', catalog.models), 'unknown');
	});

	test('a provider retry must match its own destination, model and limit to contribute a version', async () => {
		for (const [fields, url] of [[{}, 'https://private.invalid/v2/chat/completions'],
			[{ model: 'PRIVATE_WRONG' }], [{ max_tokens: 2000 }], [{ max_completion_tokens: 8000 }], [{ stream: false }]] as const) {
			const { send, reload, catalog } = await prepare();
			const request = send(1);
			request();
			request(fields, url, true);
			const { info, record } = reload();
			assert.ok(record.attempts[0].memberConnection);
			assert.equal(record.attempts[1].memberConnection, undefined);
			assert.equal(await reviewTeamConnections(info, profile, catalog.models), 'unknown');
		}
		const { send, reload } = await prepare([group('PRIVATE_A', { endpoint: 'https://private.invalid/v1?deployment=x' })]);
		send(1)();
		assert.equal(reload().record.attempts[0].memberConnection, undefined);
	});

	test('reject inconsistent actor versions and avoid positive results for incomplete histories', async () => {
		const { send, reload, catalog } = await prepare();
		send(1)();
		send(1, 1)();
		const { record } = reload();
		const [parent, child] = record.attempts;
		for (const patch of [{ memberConnection: 'PRIVATE' }, { memberConnection: 'f'.repeat(64) }, { budget: undefined }, { purpose: 'summary' }]) {
			assert.equal(readInputRecord({ ...record, attempts: [parent, { ...child, ...patch }] }, session, turn), undefined);
		}
		for (const patch of [{ limited: true }, { cancelled: true }]) {
			const info = teamInputOverview({ ...record, ...patch })!;
			assert.equal(await reviewTeamConnections(info, profile, catalog.models), 'unknown');
		}
		for (const patch of [{ request: 99 }, { session: 999 }, { baseline: { ...baseline, repository: 'b'.repeat(64) } }]) {
			const info = teamInputOverview({ ...record, ...patch })!;
			assert.equal(await reviewTeamConnections(info, profile, catalog.models), 'absent');
		}
	});
});
