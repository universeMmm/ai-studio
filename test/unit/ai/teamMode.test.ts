/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import { teamCatalog, type TeamMember } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { matchesTeamRequest } from '../../../src/vs/platform/ai/common/teamCoordination.js';
import { planTeamTurn } from '../../../src/vs/platform/ai/common/teamTurn.js';

const noPreset = () => assert.fail('session mode must not consult a workspace preset');
const noPicker = async () => assert.fail('unambiguous assignments must not open a picker');
const goal = '给登录接口加限流，补充文档';

function fixture(count = 4) {
	const catalog = teamCatalog(Array.from({ length: count }, (_, i) => {
		const name = ['Claude', 'GPT', '松鼠', '开发 助手'][i] ?? '部署 ' + i;
		return { vendor: 'ai-studio', name, settings: {
			[name]: { apiType: i % 2 ? 'anthropic' : 'openai', modelId: 'id-' + i, endpoint: 'https://example.invalid/' + i },
		} };
	}));
	const { models } = catalog;
	const defaults = models.map(({ id }, i) => ({ role: '成员 ' + (i + 1), model: id }));
	const currentName = 'Claude';
	const options = { all: models, currentName, modeRoles: [] as readonly TeamMember[] };
	const plan = async (text: string, modeRoles: readonly TeamMember[] = []) => {
		const turn = await planTeamTurn(text, models, noPreset, noPicker, { ...options, modeRoles });
		assert.ok(turn?.members?.length);
		const controller = new AbortController();
		const team = catalog.bind(turn.members, controller.signal, () => true, 'here', true, text);
		assert.ok(matchesTeamRequest(text, team, turn.pipeline, turn.coordination, currentName), text);
		return { turn, team, controller };
	};
	return { catalog, models, defaults, currentName, options, plan };
}

suite('Session team mode', () => {
	test('casual chat, discussion, and an explicit hold cannot grant a cross-model turn', async () => {
		const f = fixture();
		for (const text of [
			'你好！', '谢谢', '在团队模式下每一个模型都能开子代理吗？', '先别执行，给登录接口加限流',
			'只讨论方案，看看怎么做', '改登录界面，不要派发任务', 'Do not delegate. Explain the architecture.',
			'“Claude 负责后端，GPT 做测试”', '查看分工吗', '[@GPT] 修改前端，先别执行。',
		]) {
			assert.equal(await planTeamTurn(text, f.models, noPreset, noPicker, f.options), undefined, text);
			const team = f.catalog.bind(f.defaults, new AbortController().signal, () => true, 'here', true, text);
			assert.equal(matchesTeamRequest(text, team), false, text);
		}
		for (const text of ['给登录接口加限流，不要执行命令', '添加“先别执行”的提示', '实现按钮 “今晚继续吗？”']) {
			assert.deepEqual((await f.plan(text)).turn.members, f.defaults);
		}
		assert.equal((await f.plan('[@GPT] 如何改进登录？')).turn.members?.length, 1);
	});

	test('explicit session roles can be addressed by label, without interpreting incidental role words as assignments', async () => {
		const f = fixture();
		const roles = [{ role: '后端', model: f.models[1].id }, { role: '测试', model: f.models[0].id }];
		const { turn } = await f.plan('后端：实现登录限流，测试：补充用例', roles);
		assert.deepEqual(turn.members, roles);
		assert.equal(turn.pipeline, '[后端] 实现登录限流\n[测试] 补充用例');
		assert.deepEqual((await f.plan('测试：补充用例', roles)).turn.members, [roles[1]]);
		assert.equal((await f.plan('给登录流程补充测试', roles)).turn.pipeline, undefined);
		await assert.rejects(f.plan('GPT：更新接口', [{ role: 'GPT', model: f.models[0].id }]), /冲突/);
	});
	test('only an enabled mode offers an ordinary goal to the planner, with or without common rules', async () => {
		const f = fixture();
		for (const text of [goal, goal + '\n共同规则：遵循已有接口约定，回复使用中文。']) {
			assert.equal(await planTeamTurn(text, f.models, noPreset, noPicker, { all: f.models, currentName: f.currentName }), undefined);
			const { turn, team, controller } = await f.plan(text);
			assert.deepEqual(turn, { members: f.defaults });
			assert.equal(matchesTeamRequest(text + ' 改写', team), false);
			assert.equal(matchesTeamRequest(text, team, '[成员 1] 修改接口'), false);
			assert.equal(matchesTeamRequest(text, team, undefined, goal), false);
			assert.equal(matchesTeamRequest(text, [...team]), false);
			assert.equal(matchesTeamRequest(text, team.map(member => ({ ...member }))), false);
			controller.abort();
			assert.equal(matchesTeamRequest(text, team), false);
		}
	});

	test('planned roles stay bound to their deployments and generated names avoid reserved roles', async () => {
		const f = fixture();
		const roles = [{ role: '成员 1', model: f.models[2].id }, { role: '后端', model: f.models[1].id }];
		const { turn } = await f.plan(goal, roles);
		assert.deepEqual(turn.members?.map(member => member.model), f.models.map(model => model.id));
		const assigned = turn.members!.map(member => member.role);
		assert.equal(new Set(assigned).size, f.models.length);
		assert.deepEqual(assigned.slice(1), ['后端', '成员 1', '成员 4']);
		for (const invalid of [
			[roles[0], { role: '文档', model: roles[0].model }],
			[roles[0], { role: roles[0].role, model: roles[1].model }],
			[{ role: '测试', model: 'a'.repeat(40) }],
		]) { await assert.rejects(f.plan(goal, invalid), ExpectedError); }
	});

	test('the planner can use a catalog larger than eight without starting a fixed pipeline', async () => {
		const f = fixture(11);
		const { turn, team } = await f.plan(goal);
		assert.deepEqual(turn, { members: f.defaults });
		assert.equal(team.length, 11);
		assert.deepEqual(team.map(member => member.label.model), f.models.map(model => model.name));
		await assert.rejects(f.plan(f.models.slice(0, 9).map(model => model.name + '：检查接口').join('\n')), ExpectedError);
		const last = await f.plan('部署 10：检查接口');
		assert.deepEqual(last.turn.members?.map(member => member.model), [f.models[10].id]);
	});

	test('bare names select only the requested members and preserve the exact tasks', async () => {
		const f = fixture();
		for (const [text, pipeline] of [
			['Claude 负责后端，GPT 做测试', '[后端] 负责后端\n[测试] 做测试'],
			['后端交给 Claude，测试交给 GPT', '[后端] 后端\n[测试] 测试'],
			['Claude：后端开发\nGPT：测试', '[后端] 后端开发\n[测试] 测试'],
			['你负责后端，GPT 负责测试', '[后端] 负责后端\n[测试] 负责测试'],
			['让 Claude 负责后端，GPT 负责测试。请各自派两个子代理并行调研，再按顺序提交修改和测试。',
				'[后端] 负责后端。请各自派两个子代理并行调研，再按顺序提交修改和测试\n[测试] 负责测试。请各自派两个子代理并行调研，再按顺序提交修改和测试'],
			['Claude 负责后端，GPT 负责测试，各自并行调研，再按顺序提交修改和测试',
				'[后端] 负责后端。各自并行调研，再按顺序提交修改和测试\n[测试] 负责测试。各自并行调研，再按顺序提交修改和测试'],
		]) {
			const { turn, team, controller } = await f.plan(text);
			assert.deepEqual(turn, {
				members: [{ role: '后端', model: f.models[0].id }, { role: '测试', model: f.models[1].id }], pipeline,
			});
			assert.equal(matchesTeamRequest(text, team, undefined, undefined, f.currentName), false);
			assert.equal(matchesTeamRequest(text + '\n共同规则：另一个约定', team, pipeline, undefined, f.currentName), false);
			assert.equal(matchesTeamRequest(text, team, pipeline + ' 附加任务', undefined, f.currentName), false);
			if (text.startsWith('你')) { assert.equal(matchesTeamRequest(text, team, pipeline, undefined, '松鼠'), false); }
			controller.abort();
			assert.equal(matchesTeamRequest(text, team, pipeline, undefined, f.currentName), false);
		}
	});

	test('a single addressed model never expands to the planner, including with saved roles or common rules', async () => {
		const f = fixture();
		const text = 'GPT 负责测试\n共同规则：报告使用中文。';
		const { turn, team } = await f.plan(text, [{ role: '接口', model: f.models[0].id }]);
		assert.deepEqual(turn, { members: [{ role: '测试', model: f.models[1].id }], pipeline: '[测试] 负责测试' });
		assert.equal(matchesTeamRequest(text, team), false);
		assert.equal(matchesTeamRequest(text, [...team], turn.pipeline), false);
		const fake = f.catalog.bind(f.defaults, new AbortController().signal, () => true, 'here', true, text);
		assert.equal(matchesTeamRequest(text, fake), false);
		assert.equal(matchesTeamRequest(text, fake, turn.pipeline), false);
	});

	test('missing, excluded, stale or incomplete recipients cannot be replaced by the workspace roster', async () => {
		const f = fixture();
		for (const text of ['Ghost 负责测试', '后端交给 Claude，测试交给失效模型', 'GPT：', 'Claude 负责后端，补充文档']) {
			await assert.rejects(f.plan(text), ExpectedError);
		}
		await assert.rejects(planTeamTurn('GPT 负责测试', f.models.slice(2), noPreset, noPicker, f.options), ExpectedError);
		await assert.rejects(planTeamTurn(goal, f.models, noPreset, noPicker, { ...f.options, selected: ['missing'] }), ExpectedError);
		await assert.rejects(fixture(1).plan(goal), ExpectedError);
		const team = f.catalog.bind(f.defaults, new AbortController().signal, () => false, 'here', true, goal);
		assert.equal(matchesTeamRequest(goal, team), false);
	});
});
