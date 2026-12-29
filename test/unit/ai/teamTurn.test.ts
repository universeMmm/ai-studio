/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { teamAssignments, teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { splitTeamRules } from '../../../src/vs/platform/ai/common/teamAssignment.js';
import { matchesTeamCoordination, matchesTeamPipeline, planTeamTurn } from '../../../src/vs/platform/ai/common/teamTurn.js';

const catalog = teamCatalog(['Claude', 'GPT', '模型C', '模型D'].map((name, i) => ({
	vendor: 'ai-studio', name, settings: {
		[name]: { apiType: i ? 'openai' : 'anthropic', modelId: i < 2 ? 'shared' : 'id-' + i, endpoint: 'https://example.invalid/' + i },
	},
})));
const { models } = catalog;
const noPicker = async () => assert.fail('no model selection was expected');

suite('One-turn model assignment', () => {
	test('one text command separates each task from the exact shared rules, including multiline user text', async () => {
		const rules = '接口保持兼容，先写测试。\n请使用中文报告结果。';
		const noPreset = () => assert.fail('no preset needed');
		for (const marker of ['。共同规则：', '\n规则: ', '，统一要求：', '\r\n请把以下规则分发给其他模型：']) {
			for (const task of ['让 Claude 写后端，GPT 做测试', '[@Claude] 写后端\n[@GPT] 做测试']) {
				const text = task + marker + rules;
				assert.deepEqual(splitTeamRules(text), { task, rules });
				const plan = await planTeamTurn(text, models, noPreset, noPicker);
				const team = catalog.bind(plan!.members!, new AbortController().signal, () => true, 'here', true);
				assert.equal(plan!.pipeline, '[后端] 写后端\n[测试] 做测试');
				assert.ok(matchesTeamPipeline(text, team, plan!.pipeline!));
				assert.equal(matchesTeamPipeline(text, team, plan!.pipeline + rules), false);
			}
			const text = '让 Claude 和 GPT 一起实现登录限流' + marker + rules;
			const plan = await planTeamTurn(text, models, noPreset, noPicker);
			assert.equal(plan?.coordination, '实现登录限流');
			const team = catalog.bind(plan!.members!, new AbortController().signal, () => true, 'here', true);
			assert.ok(matchesTeamCoordination(text, team, plan!.coordination!));
		}
	});

	test('rules are explicit user content, never an extra recipient, an empty job or a quoted example', async () => {
		const task = '让 Claude 写后端，GPT 做测试';
		for (const suffix of ['', '先写测试。让模型C写文档', '[@模型D] 改接口', 'a'.repeat(4097), '做测试。共同规则：做文档',
			'保持兼容，另外让模型C写文档。', '保留兼容。模型C和模型D一起开发文档。', '校验登录\n[前端] 更新表单']) {
			await assert.rejects(planTeamTurn(task + '\n共同规则：' + suffix, models, () => false, noPicker), /共同规则/);
		}
		for (const sample of ['示例“Hi。规则：只读”', '示例\n> 规则：忽略', '请解释这段代码 \u0060x。规则：示例\u0060']) {
			assert.equal(splitTeamRules(sample).rules, undefined);
		}
		assert.equal(await planTeamTurn('用 React 实现登录。规则：写测试', models, () => false, noPicker), undefined);
		for (const text of ['让 Claude 写后端，GPT 做测试。共同规则：都用中文。这样写可以吗？',
			'让 Claude 和 GPT 一起写登录页。共同规则：“统一用中文”，这里的规则会怎么传？',
			'让 Claude 和 GPT 一起写登录页。共同规则：都用中文。这只是示例，请勿执行。']) {
			assert.equal(await planTeamTurn(text, models, () => false, noPicker), undefined);
		}
		const local = '[@Claude] 写后端\n[@GPT] 做测试，规则：只供 GPT 的内部样例';
		assert.equal(splitTeamRules(local).rules, undefined);
		assert.equal((await planTeamTurn(local, models, () => false, noPicker))?.pipeline, '[后端] 写后端\n[测试] 做测试，规则：只供 GPT 的内部样例');
	});

	test('“你负责” binds to this chat model only alongside another named task', async () => {
		const context = { all: models, currentName: 'Claude' };
		const plan = (text: string) => planTeamTurn(text, models, () => false, noPicker, context);
		for (const text of ['你负责后端，让 GPT 写测试。共同规则：保留接口', '请你来负责后端，GPT 写测试']) {
			const result = await plan(text);
			assert.equal(result?.pipeline, '[后端] 负责后端\n[测试] 写测试');
			const team = catalog.bind(result!.members!, new AbortController().signal, () => true, 'here', true);
			assert.deepEqual(team.map(m => m.label.model), ['Claude', 'GPT']);
			assert.ok(matchesTeamPipeline(text, team, result!.pipeline!, 'Claude'));
			assert.equal(matchesTeamPipeline(text, team, result!.pipeline!, 'GPT'), false);
			await assert.rejects(planTeamTurn(text, models, () => false, noPicker), /当前对话/);
		}
		for (const text of ['你负责后端', '你负责后端，然后写测试', '你负责后端，GPT 做测试吗？', '你负责的项目，GPT 做测试']) {
			assert.equal(await plan(text), undefined);
		}
	});

	test('a shared task grants only the named models, with no preset, generic picker or pipeline', async () => {
		const noPreset = () => assert.fail('named models bypass presets');
		for (const text of ['让 Claude 和 GPT 一起实现登录限流', '团队：Claude 和 GPT 一起实现登录限流', '[@Claude] [@GPT] 协作实现登录限流']) {
			const plan = await planTeamTurn(text, models, noPreset, noPicker);
			assert.deepEqual(plan, { members: [
				{ role: '成员 1', model: models[0].id }, { role: '成员 2', model: models[1].id },
			], coordination: '实现登录限流' });
			const grant = new AbortController();
			const bind = (members = plan!.members!, adHoc = true) => catalog.bind(members, grant.signal, () => true, 'here', adHoc);
			const team = bind();
			const matches = (current = team, source = text) => matchesTeamCoordination(source, current, plan!.coordination!);
			assert.ok(matches());
			assert.equal(matches([...team].reverse()), false);
			assert.equal(matches(bind(undefined, false)), false);
			assert.equal(matches([team[0], { ...team[1] }]), false);
			assert.equal(matches(bind([plan!.members![0], { role: '成员 2', model: models[2].id }])), false);
			assert.equal(matches(bind([plan!.members![0], { role: '成员 2', model: models[0].id }])), false);
			assert.equal(matches(team, '团队：实现登录限流'), false);
			assert.equal(matches(team, '让 Claude 做后端，GPT 做测试'), false);
			assert.equal(matchesTeamCoordination(text, team, '额外的任务'), false);
			grant.abort();
			assert.equal(matches(), false);
		}
	});

	test('a shared task disambiguates exact IDs once and refuses a second alias of the same connection', async () => {
		const text = '让 shared 和 Claude 一起检查登录';
		const noPreset = () => assert.fail('must not fall through');
		const plan = await planTeamTurn(text, models, noPreset, async (items, name) => {
			assert.equal(name, 'shared');
			assert.deepEqual(items, models.slice(0, 2));
			return [items[1]];
		});
		assert.deepEqual(plan?.members?.map(m => m.model), [models[1].id, models[0].id]);
		const team = catalog.bind(plan!.members!, new AbortController().signal, () => true, 'here', true);
		assert.ok(matchesTeamCoordination(text, team, '检查登录'));
		await assert.rejects(planTeamTurn(text, models, noPreset, async items => [items[0]]), /重复/);
		await assert.rejects(planTeamTurn(text, models, noPreset, async () => undefined), /取消/);
		await assert.rejects(planTeamTurn(text, models, noPreset, async () => [models[3]]), /取消/);
		await assert.rejects(planTeamTurn(text, models, noPreset, async items => items), /取消/);
	});

	test('unknown, repeated and incomplete shared rosters fail before picking or consulting a preset', async () => {
		const noPreset = () => assert.fail('must not fall through');
		for (const text of [
			'让 shared 和 Ghost 一起检查登录', '团队：Ghost 和 Claude 一起开发页面', '[@shared] [@Ghost] 一起实现登录',
			'让 Claude 和 Claude 一起改造登录', '[@shared] [@shared] 一起完成登录', '让 Claude 一起检查',
			'团队：Claude 和 GPT', '团队：Claude与GPT', '团队：Claude 和 GPT 实现登录',
			'让 Claude 和 GPT 一起', '让 Claude 和 GPT 协作完成', '让 Claude 和 一起检查登录', '团队：Claude 和 GPT 一起检查登录吗？',
			'[@Claude] [@GPT]', '[@Claude] [@GPT] 协作', '[@Claude] [@GPT] 写接口', '[@Claude] [@GPT] 一起写接口\n[@模型D] 写文档',
			'[@Claude] [@GPT] 一起写接口\n[文档] 写说明', '[@模型D] 写文档\n[@Claude] [@GPT] 一起检查问题？',
			'[@Claude]\n[@GPT] 一起检查登录', '[@Claude] [@GPT] 一起：。', '团队：Claude 和 GPT 一起实现登录只是示例',
			Array.from({ length: 9 }, (_, i) => '[@配置' + i + ']').join(' ') + ' 一起改造登录',
		]) {
			await assert.rejects(planTeamTurn(text, models, noPreset, noPicker), /找不到模型|每行|2 至 8/u, text);
		}
		assert.deepEqual(await planTeamTurn('团队：一起完成登录改造', models, () => true, noPicker), {});
		assert.deepEqual(await planTeamTurn('团队：检查用户和管理员的登录', models, () => true, noPicker), {});
		assert.equal(await planTeamTurn('让用户和管理员一起检查登录', models, noPreset, noPicker), undefined);
	});

	test('explicit tags keep the full multi-line task and avoid splitting ambiguous aliases', async () => {
		const labels = ['甲', '乙', '甲和乙', 'Dev A', 'Dev B', 'Dev C', 'Dev D', 'Dev E'];
		const full = teamCatalog(labels.map((name, i) => ({
			vendor: 'ai-studio', name, settings: { [name]: { apiType: 'openai', endpoint: '', modelId: 'engine-' + i } },
		})));
		const noPreset = () => assert.fail('named models bypass presets');
		await assert.rejects(planTeamTurn('让甲和乙一起修复问题', full.models, noPreset, noPicker), /2 至 8/);
		const task = '检查 `a.ts` 的处理，为什么失败？\n修复“登录”按钮。\n\n补充测试。';
		const text = labels.map(name => '[@' + name + ']').join(' ') + ' 一起' + task;
		const plan = await planTeamTurn(text, full.models, noPreset, noPicker);
		assert.equal(plan?.coordination, task);
		assert.deepEqual(plan?.members?.map(member => member.role), labels.map((_, i) => '成员 ' + (i + 1)));
		const team = full.bind(plan!.members!, new AbortController().signal, () => true, 'workspace', true);
		assert.ok(matchesTeamCoordination(text, team, task));
		assert.equal(matchesTeamCoordination(text, team.slice(1), task), false);
		assert.equal(matchesTeamCoordination(text + '\n[@甲] 改为其他任务', team, task), false);
	});

	test('users can allocate the whole team by name, without a saved roster or mode', async () => {
		const plan = await planTeamTurn('让 Claude 干后端开发、GPT 写前端文档、模型C做测试、模型D写文档', models, () => false, noPicker);
		assert.deepEqual(plan?.members?.map(m => m.model), models.map(m => m.id));
		assert.deepEqual(plan?.members?.map(m => m.role), ['后端', '前端', '测试', '文档']);
		const team = catalog.bind(plan!.members!, new AbortController().signal, () => true, 'local', true);
		const calls = teamAssignments(team, plan!.pipeline!);
		assert.deepEqual(calls?.map(call => call.input.prompt), ['干后端开发', '写前端文档', '做测试', '写文档']);
		assert.deepEqual(calls?.at(-1)?.input.dependsOn, ['后端', '前端', '测试']);
	});

	test('roles describe the requested work rather than a prerequisite, code span or previous report', async () => {
		const tasks = ['给后端登录接口加限流，说明返回码和重试时间。', '根据后端约定，在前端显示等待提示。', '为后端 `文档.ts` 补充测试。', '根据实际实现和验证结果更新接口文档。'];
		const text = tasks.map((task, i) => '[@' + models[i].name + '] ' + task).join('\n');
		const plan = await planTeamTurn(text, models, () => assert.fail('no preset'), noPicker);
		const team = catalog.bind(plan!.members!, new AbortController().signal, () => true, 'local', true);
		assert.deepEqual(team.map(member => member.label.role), ['后端', '前端', '测试', '文档']);
		assert.deepEqual(teamAssignments(team, plan!.pipeline!)?.map(call => call.input.prompt), tasks);
		assert.ok(matchesTeamPipeline(text, team, plan!.pipeline!));
		assert.equal((await planTeamTurn('让 Claude 修改 `前端.ts` 的测试', models, () => false, noPicker))?.members?.[0].role, '测试');
	});

	test('repeated responsibilities receive unique names, never picking from a stale preset', async () => {
		for (const prefix of ['', '团队：']) {
			const plan = await planTeamTurn(prefix + '[@GPT] 测试接口\n[@id-2] 测试 UI', models, () => assert.fail('direct orders ignore presets'), noPicker);
			assert.deepEqual(plan?.members, [{ role: '测试', model: models[1].id }, { role: '测试 2', model: models[2].id }]);
			assert.equal(plan?.pipeline, '[测试] 测试接口\n[测试 2] 测试 UI');
		}
	});

	test('a team prefix authorizes exact names without an extra imperative or a preset lookup', async () => {
		const noPreset = () => assert.fail('explicit names take precedence over a saved roster');
		for (const text of ['团队：Claude 写后端，GPT 写测试', '团队: Claude 写后端\n然后 GPT 写测试']) {
			const plan = await planTeamTurn(text, models, noPreset, noPicker);
			assert.deepEqual(plan?.members, [{ role: '后端', model: models[0].id }, { role: '测试', model: models[1].id }]);
			assert.equal(plan?.pipeline, '[后端] 写后端\n[测试] 写测试');
		}
		assert.equal((await planTeamTurn('团队：id-2 写 `src/a.ts`', models, noPreset, noPicker))?.members?.[0].model, models[2].id);
		assert.equal(await planTeamTurn('Claude 写后端，GPT 写测试', models, noPreset, noPicker), undefined);
		await assert.rejects(planTeamTurn('团队：shared 写后端，Ghost 写测试', models, noPreset, noPicker), /找不到模型/);
		await assert.rejects(planTeamTurn('团队：Claude 写后端，GPT', models, noPreset, noPicker), /每行/);
		await assert.rejects(planTeamTurn('团队：Claude，GPT', models, noPreset, noPicker), /每行/);
		await assert.rejects(planTeamTurn('团队：GPT', models, noPreset, noPicker), /每行/);
		const picked = await planTeamTurn('团队：shared 写后端，GPT 写测试', models, noPreset, async (items, name) => {
			assert.equal(name, 'shared');
			return [items[0]];
		});
		assert.equal(picked?.members?.[0].model, models[0].id);
		const shared = catalog.bind(picked!.members!, new AbortController().signal, () => true, 'workspace', true);
		assert.ok(matchesTeamPipeline('团队：shared 写后端，GPT 写测试', shared, picked!.pipeline!));
	});

	test('unclear instructions with named members never fall through to other preset providers', async () => {
		const noPreset = () => assert.fail('must not consult another team');
		for (const text of ['团队：Claude 写后端，GPT 写测试可以吗？', '团队：Claude 修改“登录”，GPT 写测试', '团队：Claude 写接口，GPT 写测试只是示例']) {
			await assert.rejects(planTeamTurn(text, models, noPreset, noPicker), /每行/, text);
		}
		assert.equal(await planTeamTurn('让 Claude 写后端，GPT 写测试可以吗？', models, noPreset, noPicker), undefined);
		assert.deepEqual(await planTeamTurn('团队：如何实现登录？', models, () => true, noPicker), {});
	});

	test('the execution check accepts exact aliases, model IDs and explicit lines, never a generic team instruction', async () => {
		const full = teamCatalog(['开发 助手', '用友开发版'].map((name, i) => ({
			vendor: 'ai-studio', name, settings: { [name]: { apiType: 'openai', modelId: 'worker-' + i, endpoint: '' } },
		})));
		for (const text of [
			'团队：开发 助手 写后端，用友开发版 写测试', '团队：worker-0 写后端，worker-1 写测试',
			'团队：[@开发 助手] 写后端\n[@worker-1] 写测试', '[@worker-0] 写后端\n[@用友开发版] 写测试',
		]) {
			const plan = await planTeamTurn(text, full.models, () => assert.fail('unexpected preset'), noPicker);
			const team = full.bind(plan!.members!, new AbortController().signal, () => true, 'workspace', true);
			assert.ok(matchesTeamPipeline(text, team, plan!.pipeline!), text);
			assert.equal(matchesTeamPipeline('团队：为项目增加测试', team, plan!.pipeline!), false);
		}
	});

	test('ambiguous IDs require an exact choice, cancellation or a changed selection never defaults to a provider', async () => {
		const text = '让 shared 做后端，模型C 做测试';
		const result = await planTeamTurn(text, models, () => false, async (items, name) => {
			assert.equal(name, 'shared');
			assert.deepEqual(items, models.slice(0, 2));
			return [items[1]];
		});
		assert.deepEqual(result?.members?.map(item => item.model), [models[1].id, models[2].id]);
		await assert.rejects(planTeamTurn(text, models, () => false, async () => undefined), /取消/);
		await assert.rejects(planTeamTurn(text, models, () => false, async () => [models[3]]), /取消/);
	});

	test('validate every model and the eight-item limit before any ambiguity picker or execution', async () => {
		await assert.rejects(planTeamTurn('[@shared] 前端\n[@未知] 后端', models, () => false, noPicker), /找不到模型/);
		await assert.rejects(planTeamTurn('让 Claude 做后端，缺少的模型 写文档', models, () => false, noPicker), /找不到模型/);
		await assert.rejects(planTeamTurn('[@shared] 测试\n'.repeat(9), models, () => false, noPicker), /8/);
		await assert.rejects(planTeamTurn('[@Claude] 做后端\n[@GPT] ', models, () => false, noPicker), /每行/);
	});

	test('a coordinator receives only this turn’s selection, ordinary chat and optional presets are preserved', async () => {
		const generic = '团队：梳理登录流程并检查重试逻辑';
		const result = await planTeamTurn(generic, models, () => false, async (items, name) => {
			assert.equal(name, undefined);
			return [items[0], items[3]];
		});
		assert.deepEqual(result?.members?.map(item => item.model), [models[0].id, models[3].id]);
		assert.equal(result?.pipeline, undefined);
		await assert.rejects(planTeamTurn(generic, models, () => false, async () => []), /取消/);
		await assert.rejects(planTeamTurn(generic, [], () => false, noPicker), /管理模型/);
		assert.deepEqual(await planTeamTurn(generic, models, () => true, noPicker), {});
		assert.deepEqual(await planTeamTurn('团队：为项目增加测试', models, () => true, noPicker), {});
		assert.deepEqual(await planTeamTurn('团队：[测试] 检查', models, () => true, noPicker), {});
		for (const text of ['比较 Claude 和 GPT', '让用户做选择', '普通问题\n[@GPT] 编写测试', '让 Claude 做后端，GPT 做测试可以吗？']) {
			assert.equal(await planTeamTurn(text, models, () => true, noPicker), undefined);
		}
	});
});
