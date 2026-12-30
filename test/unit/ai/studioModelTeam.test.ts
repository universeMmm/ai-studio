/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { currentTeamBinding, issueTeamRoute, teamAssignment, teamCatalog, teamMemberIdentity } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { matchesTeamRequest } from '../../../src/vs/platform/ai/common/teamCoordination.js';
import { isStudioTeamDraft, studioTeamRoute } from '../../../src/vs/workbench/contrib/chat/common/chatService/studioTeamRoute.js';
import { IConfigurationService, type IConfigurationChangeEvent, type IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import { InstantiationService } from '../../../src/vs/platform/instantiation/common/instantiationService.js';
import { ServiceCollection } from '../../../src/vs/platform/instantiation/common/serviceCollection.js';
import { InMemoryStorageService, IStorageService, StorageScope, StorageTarget } from '../../../src/vs/platform/storage/common/storage.js';
import { IWorkspaceContextService, type IWorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { createStudioModelTeam, StudioTeamToolAccess } from '../../../src/vs/workbench/contrib/aiChat/browser/studioModelTeam.js';
import { ILanguageModelsConfigurationService, type ILanguageModelsProviderGroup } from '../../../src/vs/workbench/contrib/chat/common/languageModelsConfiguration.js';
import { type DidChangeUserDataProfileEvent, IUserDataProfileService } from '../../../src/vs/workbench/services/userDataProfile/common/userDataProfile.js';

suite('Studio workspace model team', () => {
	let lifetime: DisposableStore;
	setup(() => { lifetime = new DisposableStore(); });
	teardown(() => lifetime.dispose());

	const profile = (id: string) => upcastPartial<DidChangeUserDataProfileEvent['profile']>({ id });

	function fixture(id = 'project') {
		const storage = lifetime.add(new InMemoryStorageService());
		const workspace = { id, folders: [upcastPartial<IWorkspaceFolder>({ uri: URI.file('/' + id) })] };
		const state = { trusted: true, policy: '', profile: profile('main'), agent: 'allow' };
		const model = { apiType: 'openai', modelId: 'shared-id', endpoint: 'https://first.invalid/v1', apiKey: 'never-store', contextWindowTokens: 16384 };
		const groups: ILanguageModelsProviderGroup[] = [
			{ vendor: 'ai-studio', name: 'Alpha', settings: { Alpha: model } },
			{ vendor: 'ai-studio', name: 'Beta', settings: { Beta: { ...model, apiType: 'anthropic', endpoint: 'https://second.invalid/v1' } } },
		];
		const profiles = lifetime.add(new Emitter<DidChangeUserDataProfileEvent>());
		const trust = lifetime.add(new Emitter<boolean>());
		const settings = lifetime.add(new Emitter<IConfigurationChangeEvent>());
		const models = lifetime.add(new Emitter<readonly ILanguageModelsProviderGroup[]>());
		const services = new ServiceCollection();
		services.set(IStorageService, storage);
		services.set(IWorkspaceContextService, upcastPartial<IWorkspaceContextService>({
			getWorkspace: () => workspace, onDidChangeWorkspaceFolders: Event.None,
		}));
		services.set(IWorkspaceTrustManagementService, upcastPartial<IWorkspaceTrustManagementService>({
			isWorkspaceTrusted: () => state.trusted, onDidChangeTrust: trust.event,
		}));
		services.set(IUserDataProfileService, upcastPartial<IUserDataProfileService>({
			get currentProfile() { return state.profile; }, onDidChangeCurrentProfile: profiles.event,
		}));
		services.set(IConfigurationService, upcastPartial<IConfigurationService>({
			inspect: <T>(key: string) => ({ policyValue: state.policy === key ? 'locked' : undefined,
				userLocalValue: key === 'ai.toolPermissions' ? { Agent: state.agent } : undefined } as IConfigurationValue<T>),
			onDidChangeConfiguration: settings.event,
		}));
		services.set(ILanguageModelsConfigurationService, upcastPartial<ILanguageModelsConfigurationService>({
			getLanguageModelsProviderGroups: () => groups, onDidChangeLanguageModelGroups: models.event,
		}));
		const instantiation = lifetime.add(new InstantiationService(services, true));
		const team = instantiation.invokeFunction(createStudioModelTeam);
		const members = team.read().models.map(({ id: model, name }) => ({ role: name === 'Alpha' ? '调研' : '审查', model }));
		return { team, members, storage, workspace, state, model, groups, profiles, trust, settings, models };
	}

	test('workspace selection is local to the project and profile, contains only deployment IDs and never becomes a required roster', () => {
		const { team, storage, members, state } = fixture();
		assert.equal(team.workspaceModels().selected, undefined);
		assert.deepEqual(team.read().models, team.workspaceModels().models);
		team.saveWorkspaceModels([members[0].model]);
		const keys = storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE);
		assert.equal(keys.length, 1);
		assert.deepEqual(storage.getObject(keys[0], StorageScope.WORKSPACE), [members[0].model]);
		assert.deepEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.USER), []);
		assert.deepEqual(team.read().members, []);
		assert.deepEqual(team.read().models.map(m => m.name), ['Alpha']);
		assert.equal(team.workspaceModels().models.length, 2);
		assert.equal(fixture('another').team.workspaceModels().selected, undefined);
		state.profile = profile('another');
		assert.equal(team.workspaceModels().selected, undefined);
		state.profile = profile('main');
		assert.throws(() => team.saveWorkspaceModels([members[0].model, members[0].model]));
		assert.throws(() => team.saveWorkspaceModels(['invalid']));
		team.saveWorkspaceModels([]);
		assert.deepEqual(team.read().models, []);
		storage.store(keys[0], 'not-json', StorageScope.WORKSPACE, StorageTarget.MACHINE);
		assert.deepEqual(team.read().models, []);
		team.saveWorkspaceModels(undefined);
		assert.equal(team.read().models.length, 2);
		state.trusted = false;
		assert.throws(() => team.saveWorkspaceModels([]), /受信任/);
		assert.deepEqual(team.workspaceModels().models, []);
	});

	test('the exact workspace list can coordinate without roles and cannot silently shrink after a deployment changes', async () => {
		const { team, members, groups, models } = fixture();
		const noPicker = async () => assert.fail('no picker required');
		const text = '团队：实现登录限流\n共同规则：保留原有接口。';
		team.saveWorkspaceModels(members.map(m => m.model));
		const plan = await team.fromChat(text, true, noPicker);
		assert.equal(plan?.coordination, '实现登录限流');
		const recipients = plan!.bind(lifetime);
		assert.deepEqual(recipients.map(m => m.label.model), ['Alpha', 'Beta']);
		assert.ok(matchesTeamRequest(text, recipients, undefined, plan?.coordination));
		assert.equal(matchesTeamRequest(text, [...recipients], undefined, plan?.coordination), false);
		assert.equal(matchesTeamRequest('团队：其他任务', recipients, undefined, plan?.coordination), false);
		const signals = recipients.map(m => currentTeamBinding(m.route)!.signal);
		groups.pop();
		models.fire(groups);
		assert.ok(signals.every(s => s.aborted));
		await assert.rejects(team.fromChat(text, true, noPicker), /重新选择/);
		team.saveWorkspaceModels([]);
		await assert.rejects(team.fromChat(text, true, noPicker), /为空/);
	});

	test('workspace changes revoke active, pending, ambiguous and retry routes, including named assignments', async () => {
		const { team, members } = fixture();
		const noPicker = async () => assert.fail('no picker required');
		const original = (await team.fromChat('让 Alpha 写后端，Beta 做测试', true, noPicker))!;
		const routes = original.bind(lifetime);
		const signal = currentTeamBinding(routes[0].route)!.signal;
		const retry = team.prepare(members[1].role, members);
		await assert.rejects(team.fromChat('让 shared-id 写测试', true, async choices => {
			team.saveWorkspaceModels([members[0].model]);
			return [choices[1]];
		}), /已变化/);
		assert.ok(signal.aborted);
		assert.throws(() => retry(lifetime));
		assert.throws(() => original.bind(lifetime));
		assert.throws(() => team.save(members));
		for (const text of ['让 Beta 写测试', '让 Alpha 和 Beta 一起写测试', '[@Alpha] 写接口\n[@Beta] 写测试']) {
			await assert.rejects(team.fromChat(text, true, noPicker), /未加入工作区/);
		}
		const single = await team.fromChat('让 shared-id 写测试', true, noPicker);
		assert.deepEqual(single!.bind(lifetime).map(m => m.label.model), ['Alpha']);
		team.saveWorkspaceModels(undefined);
		assert.equal(currentTeamBinding(routes[0].route), undefined);
	});

	test('team submissions bypass participant detection only for local core chat and do not capture ordinary prose', () => {
		const { groups } = fixture();
		for (const text of ['用 React 实现登录', '让用户做选择', '让 Alpha 写前端吗？']) {
			assert.equal(isStudioTeamDraft(text, () => groups), false);
		}
		for (const text of ['让 Alpha 写前端', '让 Alpha 和 Beta 一起做登录', '团队：开发登录', '[@Alpha] 设计前端']) {
			assert.ok(isStudioTeamDraft(text, () => groups));
		}
		const local = URI.parse('vscode-chat-session://local/b25l');
		const location = 'panel' as Parameters<typeof studioTeamRoute>[1];
		const agent = upcastPartial<NonNullable<Parameters<typeof studioTeamRoute>[2]>>({ id: 'ai-studio.chat', isCore: true });
		const options = { studioTeamSubmission: {}, noCommandDetection: false };
		const route = studioTeamRoute(local, location, agent, options);
		assert.equal(route?.options.noCommandDetection, true);
		assert.equal(route?.options.agentIdSilent, 'ai-studio.chat');
		assert.equal(route?.options.studioTeamSubmission, options.studioTeamSubmission);
		assert.equal(studioTeamRoute(URI.parse('remote://local/b25l'), location, agent, options), undefined);
		assert.equal(studioTeamRoute(local, location, undefined, options), undefined);
		assert.equal(studioTeamRoute(local, location, { ...agent, isCore: false }, options), undefined);
		for (const patch of [{ agentIdSilent: 'another' }, { agentId: 'another' }, { attempt: 1 }, { isSystemInitiated: true }, { studioTeamSubmission: undefined }]) {
			assert.equal(studioTeamRoute(local, location, agent, { ...options, ...patch }), undefined);
		}
	});

	test('the chat Agent group and the Studio Agent flag can each prevent delegation', () => {
		const access = new StudioTeamToolAccess();
		// ChatSelectedTools expands a disabled agent group into the entry for RunSubagentTool.Id.
		const disabled: Record<string, boolean>[] = [{ runSubagent: false }, { Agent: false }, { runSubagent: false, Agent: true }, { runSubagent: true, Agent: false }];
		for (const tools of disabled) {
			assert.equal(access.authorize({ requestId: 'disabled', userSelectedTools: tools }, lifetime), undefined);
		}
		assert.ok(access.authorize({ requestId: 'default' }, lifetime));
		assert.ok(access.authorize({ requestId: 'enabled', userSelectedTools: { runSubagent: true, Agent: true, other: false } }, lifetime));
	});

	test('revocation cancels all active routes for this request only and cannot revive a stopped assignment', async () => {
		const { team } = fixture();
		const access = new StudioTeamToolAccess();
		const draft = '[@Alpha] 做后端\n[@Beta] 写文档';
		const choose = async () => assert.fail('no picker for explicitly named models');
		await assert.rejects(team.fromChat(draft, false, choose), /不能排队/);
		const bind = async (requestId: string) => {
			const plan = await team.fromChat(draft, true, choose);
			const routes = access.authorize({ requestId, userSelectedTools: { runSubagent: true } }, lifetime);
			assert.ok(routes && plan);
			return plan.bind(routes);
		};
		const first = await bind('first');
		const other = await bind('other');
		const signals = first.map(member => currentTeamBinding(member.route)!.signal);
		assert.equal(signals.length, 2);
		access.setRequestTools('first', { runSubagent: true, unrelated: false });
		access.setRequestTools('other', { Agent: false });
		assert.ok(other.every(member => !currentTeamBinding(member.route)));
		assert.ok(signals.every(signal => !signal.aborted));
		access.setRequestTools('first', { runSubagent: false });
		access.setRequestTools('first', { runSubagent: true });
		assert.ok(signals.every(signal => signal.aborted));
		assert.ok(first.every(member => !currentTeamBinding(member.route)));
		assert.equal(lifetime.isDisposed, false, 'keep progress and cancellation handling alive');
	});

	test('a retry uses the latest chat tool selection and releases its listener with the request', () => {
		const { team, members } = fixture();
		const access = new StudioTeamToolAccess();
		const requestId = 'retry';
		const retry = team.prepare(members[0].role, [members[0]]);
		assert.equal(access.authorize({ requestId, userSelectedTools: { runSubagent: false } }, lifetime), undefined);
		const turn = lifetime.add(new DisposableStore());
		const [member] = retry(access.authorize({ requestId }, turn)!);
		const signal = currentTeamBinding(member.route)!.signal;
		turn.dispose();
		assert.ok(signal.aborted);
		assert.equal(access.authorize({ requestId }, turn), undefined);
		assert.ok(access.authorize({ requestId }, lifetime));
	});

	test('stores only role and deployment references on this machine in this workspace', () => {
		const { team, members, storage } = fixture();
		assert.equal(members.length, 2);
		team.save(members);
		const keys = storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE);
		assert.equal(keys.length, 1);
		assert.deepEqual(storage.getObject(keys[0], StorageScope.WORKSPACE), members);
		assert.doesNotMatch(storage.get(keys[0], StorageScope.WORKSPACE)!, /https:|shared-id|never-store/);
		assert.deepEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.USER), []);
		assert.deepEqual(team.read().members, members);
		assert.deepEqual(fixture('other').team.read().members, []);
		const bound = team.prepare()(lifetime);
		assert.deepEqual(bound.map(({ route }) => currentTeamBinding(route)?.endpoint), ['https://first.invalid/v1', 'https://second.invalid/v1']);
		assert.doesNotMatch(JSON.stringify(bound), /https:|never-store/);
		team.save([]);
		assert.deepEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE), []);
		assert.ok(bound.every(({ route }) => !currentTeamBinding(route)));
	});

	test('direct assignments snapshot the requested models without reading or saving a preset', () => {
		const { team, members, storage } = fixture();
		assert.throws(() => team.prepare(), /让 模型名 做任务/);
		storage.getObject = () => { throw new Error('unexpected preset read'); };
		const requested = members.map(member => ({ ...member, endpoint: 'never-copy', apiKey: 'never-copy' }));
		const pending = team.prepare(undefined, requested);
		requested[0].model = members[1].model;
		requested[1].role = '变更';
		requested.pop();
		const bound = pending(lifetime);
		assert.deepEqual(bound.map(teamAssignment), members);
		assert.deepEqual(bound.map(({ label }) => label.apiType), ['openai', 'anthropic']);
		assert.ok(bound.every(member => Object.isFrozen(teamAssignment(member))));
		assert.doesNotMatch(JSON.stringify(bound.map(teamAssignment)), /https:|never-copy|shared-id|never-store/);
		assert.deepEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE), []);
	});

	test('resolves a submitted draft with two providers even when reading any preset would fail', async () => {
		const { team, storage } = fixture();
		storage.getObject = () => { throw new Error('unexpected preset read'); };
		const noPicker = async () => assert.fail('no choice required');
		for (const text of ['让 Alpha 做后端，Beta 写测试', '团队：[@Alpha] 做后端\n[@Beta] 写测试']) {
			const plan = await team.fromChat(text, true, noPicker);
			assert.equal(plan?.pipeline, '[后端] 做后端\n[测试] 写测试');
			const bound = plan!.bind(lifetime);
			assert.deepEqual(bound.map(m => m.label.model), ['Alpha', 'Beta']);
			assert.deepEqual(bound.map(m => m.label.apiType), ['openai', 'anthropic']);
			assert.ok(bound.every(m => teamAssignment(m)));
			await assert.rejects(team.fromChat(text, false, noPicker), /不能排队/);
		}
		assert.equal(await team.fromChat('让用户做选择', true, noPicker), undefined);
		assert.deepEqual(storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE), []);
	});

	test('a joint task needs only this submission and two current provider connections', async () => {
		const { team, storage, members, models, groups } = fixture();
		team.save([members[0]]);
		storage.getObject = () => { throw new Error('the old roster must not be read'); };
		const noPicker = async () => assert.fail('no picker for exact assignments');
		for (const text of [
			'让 Beta 和 Alpha 一起完成登录改造', '团队：Beta、Alpha 协作完成登录改造', '[@Beta] [@Alpha] 一起完成登录改造',
		]) {
			await assert.rejects(team.fromChat(text, false, noPicker), /不能排队/);
			const plan = await team.fromChat(text, true, noPicker);
			assert.equal(plan?.pipeline, undefined);
			assert.equal(plan?.coordination, '完成登录改造');
			const bound = plan!.bind(lifetime);
			assert.deepEqual(bound.map(member => [member.label.model, member.label.apiType]), [['Beta', 'anthropic'], ['Alpha', 'openai']]);
			assert.deepEqual(bound.map(teamAssignment), [
				{ role: '成员 1', model: members[1].model }, { role: '成员 2', model: members[0].model },
			]);
			const signals = bound.map(member => currentTeamBinding(member.route)!.signal);
			const removed = groups.pop()!;
			models.fire(groups);
			assert.ok(signals.every(signal => signal.aborted));
			groups.push(removed);
			models.fire(groups);
			assert.ok(bound.every(member => !currentTeamBinding(member.route)));
		}
	});

	test('named team orders override a stored preset only for the submitted turn', async () => {
		const { team, members } = fixture();
		team.save([members[0]]);
		const noPicker = async () => assert.fail('no choice required');
		const text = '团队：Beta 写后端，Alpha 写测试';
		await assert.rejects(team.fromChat(text, false, noPicker), /不能排队/);
		const plan = await team.fromChat(text, true, noPicker);
		assert.equal(plan?.pipeline, '[后端] 写后端\n[测试] 写测试');
		assert.deepEqual(plan!.bind(lifetime).map(teamAssignment), [
			{ role: '后端', model: members[1].model }, { role: '测试', model: members[0].model },
		]);
		await assert.rejects(team.fromChat('团队：Beta 写后端，Ghost 写测试', true, noPicker), /找不到模型/);
		assert.deepEqual(team.read().members, [members[0]]);
		for (const task of ['团队：检查登录流程', '团队：[调研] 检查登录流程']) {
			const preset = await team.fromChat(task, true, noPicker);
			assert.equal(preset?.pipeline, undefined);
			assert.deepEqual(preset!.bind(lifetime).map(member => member.label.role), ['调研']);
		}
	});

	test('the picker is gesture gated, tolerates unrelated preset edits and rejects deployment changes while open', async () => {
		const { team, members, groups, models } = fixture();
		const text = '[@shared-id] 测试';
		await assert.rejects(team.fromChat(text, false, async () => assert.fail('no picker for replay')), /不能排队/);
		const plan = await team.fromChat(text, true, async (choices, name) => {
			assert.equal(name, 'shared-id');
			team.save([members[0]]);
			return [choices[1]];
		});
		assert.equal(plan!.bind(lifetime)[0].label.model, 'Beta');
		await assert.rejects(team.fromChat(text, true, async choices => {
			models.fire(groups);
			return [choices[0]];
		}), /已变化/);
		const preset = await team.fromChat('团队：用 Python 实现后端', true, async () => assert.fail('existing preset'));
		assert.equal(preset!.bind(lifetime)[0].label.role, '调研');
		team.save([]);
		const once = await team.fromChat('团队：准备发布说明', true, async choices => [choices[1]]);
		assert.equal(once!.bind(lifetime)[0].label.model, 'Beta');
		assert.deepEqual(team.read().members, []);
	});

	test('only a live direct assignment can supply the reference for a new single-role grant', () => {
		const { team, members, groups, models } = fixture();
		const turn = lifetime.add(new DisposableStore());
		const pending = team.prepare(undefined, members);
		team.save(members);
		const [member] = pending(turn);
		const id = teamMemberIdentity(member);
		const selected = teamAssignment(member);
		assert.ok(id && selected);
		assert.equal(teamAssignment({ ...member }), undefined);
		const [preset] = team.prepare()(lifetime);
		assert.equal(teamAssignment(preset), undefined);
		assert.notEqual(teamMemberIdentity(preset), id);
		team.save([members[1]]);
		team.save([]);
		assert.equal(teamMemberIdentity(member), id);
		turn.dispose();
		assert.equal(teamAssignment(member), undefined);
		const retry = team.prepare('调研', [selected])(lifetime);
		assert.equal(retry.length, 1);
		assert.notEqual(retry[0].route, member.route);
		groups.pop();
		models.fire(groups);
		assert.equal(teamMemberIdentity(retry[0]), id);
		assert.deepEqual(teamAssignment(retry[0]), selected);
		assert.throws(() => team.prepare('审查', [selected]));
	});

	test('invalid explicit assignments never fall back to a saved team', () => {
		const { team, members } = fixture();
		team.save(members);
		assert.throws(() => team.prepare(undefined, []));
		assert.throws(() => team.prepare(undefined, Array(2)));
		assert.throws(() => team.prepare(undefined, [members[0], members[0]]));
		assert.throws(() => team.prepare(undefined, [{ ...members[0], model: 'unknown' }]));
		assert.throws(() => team.prepare(undefined, [{ ...members[0], model: '0'.repeat(40) }]));
		assert.throws(() => team.prepare('调研', [members[1]]));
		assert.equal(team.prepare()(lifetime).length, 2);
	});

	test('direct grants recheck trust, policy, permissions, profile, workspace and exact deployment', () => {
		for (const change of ['trust', 'policy', 'permission', 'profile', 'workspace', 'endpoint', 'window', 'removal']) {
			const { team, members, state, workspace, model, groups, models } = fixture();
			const pending = team.prepare(undefined, members);
			const bound = team.prepare(undefined, members)(lifetime);
			const { signal } = currentTeamBinding(bound[0].route)!;
			switch (change) {
				case 'trust': state.trusted = false; break;
				case 'policy': state.policy = 'ai.modelName'; break;
				case 'permission': state.agent = 'deny'; break;
				case 'profile': state.profile = profile('another'); break;
				case 'workspace': workspace.id = 'another'; break;
				case 'endpoint': model.endpoint += '/other'; models.fire(groups); break;
				case 'window': model.contextWindowTokens = 32768; models.fire(groups); break;
				case 'removal': groups.pop(); models.fire(groups); break;
			}
			assert.throws(() => pending(lifetime), change);
			assert.ok(bound.every(member => !teamAssignment(member) && !teamMemberIdentity(member)), change);
			assert.ok(signal.aborted, change);
			if (['trust', 'policy', 'permission', 'endpoint', 'removal'].includes(change)) {
				assert.throws(() => team.prepare(undefined, members), change);
			}
		}
	});

	test('profile changes revoke active routes and never carry members between profiles', () => {
		const { team, members, profiles, state } = fixture();
		team.save(members);
		const prepared = team.prepare();
		const [{ route }] = team.prepare()(lifetime);
		const { signal } = currentTeamBinding(route)!;
		const change = (id: string) => {
			const previous = state.profile;
			state.profile = profile(id);
			profiles.fire({ previous, profile: state.profile, join() {} });
		};
		change('work');
		assert.ok(signal.aborted);
		assert.throws(() => prepared(lifetime));
		assert.deepEqual(team.read().members, []);
		assert.throws(() => team.prepare());
		team.save([members[0]]);
		change('main');
		assert.deepEqual(team.read().members, members);
		assert.equal(currentTeamBinding(route), undefined);
	});

	test('no folder, lost trust and administrative model policies block reading, changing and using the team', () => {
		const { team, members, workspace, state, trust } = fixture();
		team.save(members);
		const [{ route }] = team.prepare()(lifetime);
		const blocked = () => {
			assert.deepEqual(team.read(), { available: false, models: [], members: [] });
			assert.throws(() => team.save([]));
			assert.throws(() => team.prepare());
			assert.equal(currentTeamBinding(route), undefined);
		};
		const root = workspace.folders.pop()!;
		blocked();
		workspace.folders.push(root);
		for (const key of ['ai.apiBase', 'ai.apiType', 'ai.modelId', 'ai.modelName']) {
			state.policy = key;
			blocked();
		}
		state.policy = '';
		state.trusted = false;
		trust.fire(false);
		blocked();
		state.trusted = true;
		trust.fire(true);
		assert.deepEqual(team.read().members, members);
		assert.equal(currentTeamBinding(route), undefined);
	});

	test('rechecks workspace, roots, membership and exact deployment during preparation and dispatch', () => {
		for (const change of ['workspace', 'roots', 'membership', 'endpoint', 'removal']) {
			const { team, members, workspace, model, groups } = fixture();
			team.save(members);
			const pending = team.prepare();
			const bound = team.prepare()(lifetime);
			switch (change) {
				case 'workspace': workspace.id = 'other'; break;
				case 'roots': workspace.folders[0] = upcastPartial<IWorkspaceFolder>({ uri: URI.file('/other') }); break;
				case 'membership': team.save([members[1]]); break;
				case 'endpoint': model.endpoint += '/different'; break;
				case 'removal': groups.pop(); break;
			}
			assert.throws(() => pending(lifetime), change);
			assert.ok(bound.every(({ route }) => !currentTeamBinding(route)), change);
		}
	});

	test('a stale model reference requires reselection even if the replacement keeps its name and model ID', () => {
		const { team, members, model } = fixture();
		team.save(members);
		model.endpoint += '/replacement';
		assert.throws(() => team.prepare());
		assert.throws(() => team.save(members));
		const { models, members: stale } = team.read();
		assert.deepEqual(stale, members);
		assert.notEqual(models[0].id, members[0].model);
		team.save([{ ...members[0], model: models[0].id }, members[1]]);
		const [replacement] = team.prepare()(lifetime);
		assert.equal(currentTeamBinding(replacement.route)?.endpoint, model.endpoint);
	});

	test('only a live catalog-issued participant can identify a member for a new grant', () => {
		const { team, members } = fixture();
		team.save(members);
		const turn = lifetime.add(new DisposableStore());
		const [original] = team.prepare()(turn);
		const id = teamMemberIdentity(original);
		assert.ok(id);
		assert.doesNotMatch(id, /first|shared-id|调研|never-store/);
		assert.ok(Object.isFrozen(original) && Object.isFrozen(original.route) && Object.isFrozen(original.label));
		assert.equal(teamMemberIdentity({ ...original }), undefined);
		assert.equal(teamMemberIdentity({ ...original, label: { ...original.label, role: '伪造' } }), undefined);
		const route = issueTeamRoute(currentTeamBinding(original.route)!, new AbortController().signal, () => true);
		assert.equal(teamMemberIdentity({ ...original, route }), undefined);
		assert.doesNotMatch(JSON.stringify(original), new RegExp(id));
		turn.dispose();
		assert.equal(teamMemberIdentity(original), undefined);
		const [replacement] = team.prepare('调研')(lifetime);
		assert.notEqual(replacement.route, original.route);
		assert.equal(teamMemberIdentity(replacement), id);
	});

	test('a retry binds only its original role and ignores stale, missing or removed peers', () => {
		const { team, members, groups, models, model } = fixture();
		team.save(members);
		const originalId = teamMemberIdentity(team.prepare()(lifetime)[0]);
		assert.ok(originalId);
		const pending = team.prepare('调研');
		groups.pop();
		models.fire(groups);
		assert.throws(() => team.prepare());
		assert.throws(() => team.prepare('审查'));
		const retry = pending(lifetime);
		assert.equal(retry.length, 1);
		assert.equal(teamMemberIdentity(retry[0]), originalId);
		team.save([members[0]]);
		model.apiKey = 'rotated';
		models.fire(groups);
		assert.equal(teamMemberIdentity(retry[0]), originalId);
		assert.equal(teamMemberIdentity(team.prepare('调研')(lifetime)[0]), originalId);
		team.save([{ ...members[0], role: '原型' }]);
		assert.equal(teamMemberIdentity(retry[0]), undefined);
		assert.throws(() => team.prepare('调研'));
		assert.notEqual(teamMemberIdentity(team.prepare('原型')(lifetime)[0]), originalId);
	});

	test('the identity binds the exact endpoint, API type, deployment, configuration name, scope and context window', () => {
		const { model } = fixture();
		const identity = (row = model, name = 'Alpha', scope = 'saved') => {
			const catalog = teamCatalog([{ vendor: 'ai-studio', name, settings: { [name]: row } }]);
			const [member] = catalog.bind([{ role: '调研', model: catalog.models[0].id }], new AbortController().signal, () => true, scope);
			const result = teamMemberIdentity(member);
			assert.ok(result);
			return result;
		};
		const id = identity();
		assert.equal(identity({ ...model, apiKey: 'rotated' }), id);
		for (const row of [
			{ endpoint: model.endpoint + '/other' }, { endpoint: model.endpoint + '?group=other' }, { apiType: 'anthropic' },
			{ modelId: 'replacement' }, { contextWindowTokens: 32768 }, { contextWindowTokens: 0 },
		]) {
			assert.notEqual(identity({ ...model, ...row }), id);
		}
		assert.notEqual(identity(model, 'Other'), id);
		assert.notEqual(identity(model, 'Alpha', 'other'), id);
	});

	test('a new workspace, root or profile cannot reproduce a previous grant even with the same roster', () => {
		const { team, members, state, workspace } = fixture();
		team.save(members);
		const identity = () => {
			const value = teamMemberIdentity(team.prepare('调研')(lifetime)[0]);
			assert.ok(value);
			return value;
		};
		const id = identity();
		workspace.id = 'another-workspace';
		assert.notEqual(identity(), id);
		workspace.id = 'project';
		workspace.folders[0] = upcastPartial<IWorkspaceFolder>({ uri: URI.file('/other') });
		assert.notEqual(identity(), id);
		workspace.folders[0] = upcastPartial<IWorkspaceFolder>({ uri: URI.file('/project') });
		assert.equal(identity(), id);
		state.profile = profile('other-profile');
		team.save(members);
		assert.notEqual(identity(), id);
	});

	test('an ambiguous or case-changed role never silently changes the selected model', () => {
		const { team, members, storage } = fixture();
		const row = { ...members[0], role: 'Review' };
		team.save([row]);
		assert.throws(() => team.prepare('review'));
		const [member] = team.prepare('Review')(lifetime);
		const key = storage.keys(StorageScope.WORKSPACE, StorageTarget.MACHINE)[0];
		storage.store(key, [row, { ...members[1], role: ' review ' }], StorageScope.WORKSPACE, StorageTarget.MACHINE);
		assert.equal(teamMemberIdentity(member), undefined);
		assert.throws(() => team.prepare('Review'));
	});

	test('observing a silent change to the selected window revokes a retry even if the setting is restored', () => {
		const { team, members, model } = fixture();
		team.save(members);
		const pending = team.prepare('调研');
		const [member] = team.prepare('调研')(lifetime);
		const { signal } = currentTeamBinding(member.route)!;
		const id = teamMemberIdentity(member);
		model.contextWindowTokens = 32768;
		assert.throws(() => pending(lifetime));
		assert.equal(teamMemberIdentity(member), undefined);
		model.contextWindowTokens = 16384;
		assert.ok(signal.aborted);
		assert.equal(teamMemberIdentity(member), undefined);
		assert.equal(teamMemberIdentity(team.prepare('调研')(lifetime)[0]), id);
	});

	test('a live single-member retry stops on loss of trust, delegation permission, target authorization or lifetime', () => {
		for (const reason of ['trust', 'policy', 'permission', 'target', 'lifetime']) {
			const { team, members, state, groups, model, trust, settings, models } = fixture();
			team.save(members);
			const turn = lifetime.add(new DisposableStore());
			const [member] = team.prepare('调研')(turn);
			const { signal } = currentTeamBinding(member.route)!;
			const notify = (key: string) => settings.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: setting => setting === key }));
			switch (reason) {
				case 'trust': state.trusted = false; trust.fire(false); break;
				case 'policy': state.policy = 'ai.apiBase'; notify(state.policy); break;
				case 'permission': state.agent = 'confirm'; notify('ai.toolPermissions'); break;
				case 'target': model.endpoint += '?other'; models.fire(groups); break;
				case 'lifetime': turn.dispose(); break;
			}
			assert.ok(signal.aborted, reason);
			assert.equal(teamMemberIdentity(member), undefined);
		}
	});

	test('a changed delegation rule invalidates active grants, even with no event or a rapid restoration', () => {
		const { team, members, settings, state } = fixture();
		team.save(members);
		const [{ route }] = team.prepare()(lifetime);
		const { signal } = currentTeamBinding(route)!;
		const notify = () => settings.fire(upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: setting => setting === 'ai.toolPermissions' }));
		notify();
		assert.ok(!signal.aborted);
		state.agent = 'deny';
		assert.equal(currentTeamBinding(route), undefined);
		assert.throws(() => team.prepare());
		notify();
		state.agent = 'allow';
		notify();
		assert.ok(signal.aborted);
		assert.equal(currentTeamBinding(route), undefined);
	});

	test('model edits, local connection settings or disposal abort the whole team, unrelated settings do not', () => {
		for (const reason of ['ai.apiBase', 'ai.keylessEndpoint', 'catalog', 'dispose']) {
			const { team, members, settings, groups, models } = fixture();
			const run = lifetime.add(new DisposableStore());
			team.save(members);
			const routes = team.prepare()(run).map(({ route }) => route);
			const signals = routes.map(route => currentTeamBinding(route)!.signal);
			const notify = (key: string) => settings.fire(upcastPartial<IConfigurationChangeEvent>({
				affectsConfiguration: setting => setting === key,
			}));
			notify('editor.fontSize');
			assert.ok(signals.every(signal => !signal.aborted));
			if (reason === 'dispose') { run.dispose(); }
			else if (reason === 'catalog') { models.fire(groups); }
			else { notify(reason); }
			assert.ok(signals.every(signal => signal.aborted), reason);
			assert.ok(routes.every(route => !currentTeamBinding(route)), reason);
			assert.equal(team.prepare()(lifetime).length, 2);
		}
	});
});
