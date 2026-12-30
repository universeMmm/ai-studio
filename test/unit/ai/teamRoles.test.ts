/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import { teamCatalog } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { planTeamRoles } from '../../../src/vs/platform/ai/common/teamRoles.js';

function choice(name: string, modelId: string) {
	return { vendor: 'ai-studio', name, settings: { [name]: { apiType: 'openai', endpoint: 'https://fixture.invalid/v1', modelId } } };
}

suite('Session model responsibilities', () => {
	const { models } = teamCatalog([choice('Claude', 'claude-3'), choice('GPT', 'gpt-4.1'), choice('开发 助手', 'one')]);
	const [claude, gpt, dev] = models;

	test('only an explicit planning command updates or clears the roles', () => {
		for (const text of [
			'', 'Claude 负责后端，GPT 负责测试', '让 Claude 负责后端，GPT 负责测试', '职责说明：Claude=后端',
			'请介绍分工：Claude 负责后端', '“职责：Claude=后端”', '> 分工：Claude 负责后端', '清空分工吗？',
			'清空分工后实现登录', '团队：分工：Claude 负责后端', '[@Claude] 修改职责：测试',
		]) { assert.equal(planTeamRoles(text, models), undefined, text); }
		assert.deepEqual(planTeamRoles('  清空分工\n', []), []);
	});

	test('assigns exact aliases or model IDs in order, including partial plans', () => {
		const expected = [{ model: claude.id, role: '后端' }, { model: gpt.id, role: '测试' }];
		for (const text of [
			'分工：Claude 负责后端，GPT 负责测试', '职责：Claude=后端，GPT=测试',
			'职责: claude-3 = 后端,\n gpt-4.1 = 测试。', '分工：Claude负责后端\r\nGPT负责测试',
		]) { assert.deepEqual(planTeamRoles(text, models), expected); }
		assert.deepEqual(planTeamRoles('职责：开发 助手=API 设计', models), [{ model: dev.id, role: 'API 设计' }]);
		assert.deepEqual(planTeamRoles('职责：GPT=测试负责人，Claude=文档编写', models), [
			{ model: gpt.id, role: '测试负责人' }, { model: claude.id, role: '文档编写' },
		]);
		assert.deepEqual(planTeamRoles('分工：你负责后端开发、Claude负责测试工程师', models, 'GPT'), [
			{ model: gpt.id, role: '后端开发' }, { model: claude.id, role: '测试工程师' },
		]);
	});

	test('refuses ambiguous, missing or repeated choices without falling back to another deployment', () => {
		const shared = teamCatalog([choice('Alpha', 'same'), choice('Beta', 'same'), choice('Gamma', 'Alpha')]).models;
		for (const text of ['分工：same 负责后端', '职责：Alpha=后端']) {
			assert.throws(() => planTeamRoles(text, shared), ExpectedError);
		}
		assert.deepEqual(planTeamRoles('职责：你=后端', shared, 'Alpha'), [{ model: shared[0].id, role: '后端' }]);
		for (const name of [undefined, 'same', 'alpha', 'Ghost']) {
			assert.throws(() => planTeamRoles('职责：你=后端', shared, name), ExpectedError);
		}
		for (const text of [
			'职责：Claude=后端，Ghost=测试', '分工：claude 负责后端', '职责：GPT Plus=测试',
			'职责：Claude=后端，claude-3=测试', '分工：你负责后端，Claude负责测试', '职责：Claude=QA，GPT=qa',
		]) { assert.throws(() => planTeamRoles(text, models, 'Claude'), ExpectedError, text); }
	});

	test('malformed plans, unsafe labels and concrete tasks always reject the entire command', () => {
		for (const text of [
			'分工：', '职责：Claude', '分工：负责后端', '职责：GPT=', '职责：GPT=测试，',
			'分工：Claude 负责后端 GPT 负责测试', '分工：Claude 负责后端，检查登录功能',
			'分工：Claude 负责后端，GPT 负责测试登录接口', '职责：Claude=实现登录', '职责：GPT=写测试',
			'分工：Claude 负责后端并修复登录', '职责：GPT=前端\n[@Claude] 更新文档', '职责：GPT=fix login',
			'职责：Claude=parent', '职责：GPT=后端？', '职责：GPT=测试\u200b', '职责：Claude=' + '甲'.repeat(25),
		]) { assert.throws(() => planTeamRoles(text, models), ExpectedError, text); }
	});

	test('a session may have responsibilities for every model beyond the manual preset limit', () => {
		const all = teamCatalog(Array.from({ length: 12 }, (_, index) => choice('Worker ' + index, 'shared'))).models;
		const text = '职责：' + all.map(({ name }, i) => name + '=成员 ' + (i + 1)).join('，');
		assert.deepEqual(planTeamRoles(text, all), all.map(({ id }, i) => ({ model: id, role: '成员 ' + (i + 1) })));
	});
});
