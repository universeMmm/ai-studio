/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import type { TeamChoice } from '../../../src/vs/platform/ai/common/modelTeam.js';
import { isTeamAssignment, parseTeamAssignment, parseTeamCoordination, parseTeamModeAssignment, validateTeamRules } from '../../../src/vs/platform/ai/common/teamAssignment.js';
import { planTeamTurn } from '../../../src/vs/platform/ai/common/teamTurn.js';

function choice(name: string, modelId = name): TeamChoice {
	return { id: 'id-' + name, name, modelId, origin: 'https://provider.invalid', apiType: 'openai' };
}

const claude = choice('Claude', 'claude-3');
const gpt = choice('GPT', 'gpt-4.1');
const models = [claude, gpt, choice('开发 助手'), choice('松鼠')];

suite('Explicit team mode assignments', () => {
	test('unprefixed orders, reverse orders and colon labels preserve task and recipient order only in team mode', () => {
		for (const [input, prompts] of [
			['Claude 负责后端，GPT 做测试', ['负责后端', '做测试']],
			['Claude负责后端、GPT做测试。', ['负责后端', '做测试']],
			['后端交给 Claude，测试交给 GPT', ['后端', '测试']],
			['请把后端交给Claude；然后将测试交给GPT', ['后端', '测试']],
			['用 Python 写后端交给 Claude， 请 GPT 做测试', ['用 Python 写后端', '做测试']],
			['Claude：后端开发\nGPT：测试', ['后端开发', '测试']],
			['Claude: 写 `fn(a,b)`\r\n测试交给 GPT', ['写 `fn(a,b)`', '测试']],
			['Claude 负责检查“登录，重试”按钮，GPT：测试', ['负责检查“登录，重试”按钮', '测试']],
		] as const) {
			assert.equal(parseTeamAssignment(input, models), undefined, input);
			if (!input.startsWith('用')) { assert.equal(isTeamAssignment(input), false, input); }
			for (const suffix of ['', '\n共同规则：遵循已有接口约定，回复使用中文。']) {
				assert.deepEqual(parseTeamModeAssignment(input + suffix, models), [
					{ name: 'Claude', prompt: prompts[0], choices: [claude] },
					{ name: 'GPT', prompt: prompts[1], choices: [gpt] },
				], input);
			}
		}
	});

	test('only a collective research suffix is attached to each assigned member', () => {
		for (const direction of ['请各自派两个子代理并行调研，再按顺序提交修改和测试', '各自并行调研', '每个模型都开 2 个子代理', '分别先并行调研，修改和测试按序审批']) {
			const draft = 'Claude 负责后端，GPT 负责测试。' + direction + '。\n共同规则：不要改接口';
			assert.deepEqual(parseTeamModeAssignment(draft, models), [
				{ name: 'Claude', prompt: '负责后端', choices: [claude], direction },
				{ name: 'GPT', prompt: '负责测试', choices: [gpt], direction },
			]);
		}
		for (const tail of ['各自并行调研，Ghost 负责文档', '各自并行调研，修改和测试交给松鼠',
			'各自并行调研，复制 private.txt', '各自开两个子代理，顺便写文档', '“各自并行调研”', '各自并行调研吗？']) {
			assert.throws(() => parseTeamModeAssignment('Claude 负责后端，GPT 负责测试。' + tail, models), ExpectedError, tail);
		}
		assert.throws(() => parseTeamModeAssignment('Claude 负责后端，Ghost 负责测试，各自并行调研', models), ExpectedError);
		assert.throws(() => parseTeamModeAssignment('Claude 负责后端，各自并行调研', models), ExpectedError);
		assert.equal(parseTeamModeAssignment('完成登录开发，各自并行调研', models), undefined);
	});

	test('a single assignment retains exact catalog candidates and a pronoun only resolves to the active configuration', () => {
		assert.deepEqual(parseTeamModeAssignment('GPT 负责测试', models), [{ name: 'GPT', prompt: '负责测试', choices: [gpt] }]);
		const other = choice('另一个连接', 'gpt-4.1');
		assert.deepEqual(parseTeamModeAssignment('检查交给 gpt-4.1', [...models, other]), [
			{ name: 'gpt-4.1', prompt: '检查', choices: [gpt, other] },
		]);
		assert.deepEqual(parseTeamModeAssignment('开发 助手 写文档，松鼠：测试', models)?.map(item => item.choices), [[models[2]], [models[3]]]);
		const catalog = [...models, choice('你'), choice('相同 ID', 'Claude')];
		assert.deepEqual(parseTeamModeAssignment('你负责后端，GPT 负责测试', catalog, 'Claude'), [
			{ name: '你', prompt: '负责后端', choices: [claude] },
			{ name: 'GPT', prompt: '负责测试', choices: [gpt] },
		]);
		assert.deepEqual(parseTeamModeAssignment('GPT：文档，测试交给你', catalog, 'Claude')?.[1].choices, [claude]);
		assert.deepEqual(parseTeamModeAssignment('[@你] 文档', catalog, 'Claude')?.[0].choices, [catalog[4]]);
		assert.throws(() => parseTeamModeAssignment('你负责后端，GPT 负责测试', catalog), ExpectedError);
	});

	test('malformed, partial, missing or ambiguous orders cannot fall back to a whole-team broadcast', () => {
		for (const text of [
			'Claude 负责后端，Ghost 负责测试', '后端交给 Ghost', 'Ghost：做测试', 'GPT Plus 负责审核',
			'Ghost 实现登录', '未知助手 写测试', '[@Ghost] 做测试', '让 Missing 实现登录',
			'Claude 负责后端，GPT', 'Claude：后端\n测试交给', 'Claude 负责后端，补充文档', '后端交给Claude交给GPT',
			'Claude 负责后端 GPT 做测试', 'Claude：后端 GPT：做测试', 'Claude 写接口然后让 Ghost 写文档',
			'Claude 做后端 Ghost 做测试', 'Claude 写登录和Ghost做测试',
			'Claude 负责，GPT 负责测试', 'Claude：', '交给 GPT', 'GPT：\u200b', '开发 助手 负责后端，陌生：做测试',
			'GPT 负责测试吗？', 'Claude 负责后端，GPT 负责测试。共同规则：使用中文。这样写对吗？',
			'GPT 负责测试\n共同规则：', 'GPT 负责测试\n共同规则：使用中文。让 Claude 写文档',
		]) {
			assert.throws(() => parseTeamModeAssignment(text, models), ExpectedError, text);
		}
	});

	test('reverse and labelled assignments cannot be swallowed into a broadcast rule', () => {
		for (const tail of ['测试交给 GPT', '测试交给你', 'GPT：测试', '开发 助手: 文档', '- 松鼠：检查', '随后由 gpt-4.1：测试']) {
			const rules = '遵循已有接口约定。\n' + tail;
			assert.throws(() => validateTeamRules(rules, models), ExpectedError, tail);
			assert.throws(() => parseTeamModeAssignment('Claude 负责后端\n共同规则：' + rules, models), ExpectedError, tail);
		}
		validateTeamRules('报告格式：中文。保留“GPT：测试”的提示语，检查 `测试交给 GPT` 按钮。', models);
	});

	test('ordinary goals and quoted examples remain available for automatic planning', () => {
		for (const text of [
			'给登录接口加限流，补充文档', '检查登录接口，修复错误，补充测试。', '实现登录限流\n共同规则：保持现有接口',
			'目标：实现登录限流，补充文档', '请核对 `GPT：测试` 是否显示正确', '“Claude 负责后端，GPT 做测试”',
			'检查“把后端交给 Claude”按钮', '参考 https://example.invalid/guide 调整界面',
		]) {
			assert.equal(parseTeamModeAssignment(text, models), undefined, text);
		}
	});
});

suite('Direct model assignment syntax', () => {
	test('a named roster and a shared task preserve model names, IDs and task content', () => {
		const gemini = choice('Gemini');
		for (const [text, members, prompt] of [
			['让 Claude 和 GPT 一起实现登录限流', [claude, gpt], '实现登录限流'],
			['请让 Claude、GPT、Gemini 协作完成登录改造', [claude, gpt, gemini], '完成登录改造'],
			['团队：Claude 和 GPT 一起检查登录', [claude, gpt], '检查登录'],
			['请用 claude-3 与 gpt-4.1 一起梳理 `login.ts`', [claude, gpt], '梳理 `login.ts`'],
			['让 开发 助手 和 松鼠 协作：改进注册和登录', [models[2], models[3]], '改进注册和登录'],
			['[@Claude] [@GPT] 一起完成登录改造', [claude, gpt], '完成登录改造'],
			['[@Claude] [@GPT] 一起修改“登录”按钮并更新文案', [claude, gpt], '修改“登录”按钮并更新文案'],
			['[@Claude] [@GPT] 一起检查 `a.ts` 的处理，为什么失败？', [claude, gpt], '检查 `a.ts` 的处理，为什么失败？'],
			['团队：[@开发 助手] [@gpt-4.1] 协作：\n检查登录，修复问题。\n  补充测试和文档。', [models[2], gpt], '检查登录，修复问题。\n  补充测试和文档。'],
		] as const) {
			const available = [...models, gemini];
			assert.ok(isTeamAssignment(text), text);
			const group = parseTeamCoordination(text, available);
			assert.equal(group?.coordination, prompt, text);
			assert.deepEqual(group?.orders.map(order => order.choices), members.map(member => [member]));
			assert.equal(parseTeamAssignment(text, available), undefined);
		}
	});

	test('shared task examples, questions, snippets and passive text do not select extra providers', () => {
		for (const text of [
			'Claude 和 GPT 一起实现登录', '可以让 Claude 和 GPT 一起检查登录吗', '让 Claude 和 GPT 一起检查登录可以吗？',
			'让 Claude 和 GPT 一起写登录接口只是示例', '例如让 Claude 和 GPT 一起实现登录', '“让 Claude 和 GPT 一起检查登录”',
			'请解释 [@Claude] [@GPT] 一起实现登录这个例子', '> [@Claude] [@GPT] 一起检查登录',
			'`让 Claude 和 GPT 一起检查登录`', '```\n[@Claude] [@GPT] 一起执行任务\n```',
		]) {
			assert.equal(isTeamAssignment(text), false, text);
			assert.equal(parseTeamCoordination(text, models), undefined, text);
			assert.equal(parseTeamAssignment(text, models), undefined, text);
		}
	});

	test('a separate named assignment cannot be passed on as part of a shared prompt', async () => {
		for (const text of [
			'让 Claude 和 GPT 一起修改登录页，模型C 写测试',
			'[@Claude] [@GPT] 一起检查登录，然后 Gemini 写文档',
			'[@Claude] [@GPT] 一起检查登录然后让 Gemini 写文档',
			'团队：Claude 和 GPT 一起检查登录，接着让 松鼠 做测试',
			'让 Claude 和 GPT 一起检查登录；随后由 开发 助手 修复问题',
			'[@Claude] [@GPT] 一起检查登录\n让 gpt-4.1 写文档',
			'[@Claude] [@GPT] 一起修改“登录，模型C 写测试”，Claude 写文档',
			'让 Claude 和 GPT 一起检查 `a.ts`，最后由 模型甲 测试接口',
		]) {
			await assert.rejects(planTeamTurn(text, models, () => assert.fail('no preset'), async () => assert.fail('no picker')),
				/共同任务中不能追加单独分工/u, text);
		}
	});

	test('ordinary follow-ups and quoted instructions stay intact in the shared task', () => {
		for (const task of [
			'检查登录，修复问题，补充测试', '实现登录限流，然后检查登录，最后整理文档',
			'检查登录，GPT 的测试结果应显示在报告中', '检查登录，模型C 的测试结果也要核对',
			'检查“登录，模型C 写测试”按钮，修改「角色，然后 Gemini 写文档」的文案',
			'检查 `fn(a, GPT 写测试)` 与 `[@模型C] 写文档` 的处理，为什么失败？',
			'解释以下引用\n> 检查登录，然后 Gemini 写文档\n再补充测试',
			'处理示例\n```txt\n[@松鼠] 修复测试\n检查登录，模型C 写测试\n```\n验证结果',
		]) {
			const text = '[@Claude] [@GPT] 一起' + task;
			const group = parseTeamCoordination(text, models);
			assert.equal(group?.coordination, task);
			assert.deepEqual(group?.orders.map(order => order.prompt), [task, task]);
		}
		const task = '检查 `fn(a, GPT 写测试)`，修复问题，补充测试';
		assert.equal(parseTeamCoordination('让 Claude 和 GPT 一起' + task, models)?.coordination, task);
	});

	test('individual assignments can mention collaboration without changing the dispatch mode', () => {
		for (const text of [
			'让 Claude 写协作指南，GPT 做测试', '让 Claude 写 `一起协作`，GPT 写测试',
			'[@Claude] 写协作指南\n[@GPT] 一起整理文档', '团队：[后端] 写协作指南\n[测试] 跑测试',
		]) {
			assert.equal(parseTeamCoordination(text, models), undefined, text);
			if (!text.startsWith('团队：')) { assert.equal(parseTeamAssignment(text, models)?.length, 2); }
		}
	});

	test('explicit syntax accepts names and IDs, retains order, punctuation and line boundaries', () => {
		const text = '  [@开发 助手] 后端、前端，全部检查；分别报告。\r\n\n[@gpt-4.1] 写测试\n[@松鼠]写文档 ';
		assert.equal(isTeamAssignment(text), true);
		assert.deepEqual(parseTeamAssignment(text, models), [
			{ name: '开发 助手', prompt: '后端、前端，全部检查；分别报告。', choices: [models[2]] },
			{ name: 'gpt-4.1', prompt: '写测试', choices: [gpt] },
			{ name: '松鼠', prompt: '写文档', choices: [models[3]] },
		]);
	});

	test('natural Chinese orders keep the action and bind only exact names', () => {
		const four = ['模型A', '模型B', '模型C', '模型D'].map(name => choice(name));
		for (const prefix of ['', '请让']) {
			const text = prefix + '模型A干后端开发、模型B写前端文档、模型C做测试、模型D写文档';
			assert.equal(isTeamAssignment(text), true);
			assert.deepEqual(parseTeamAssignment(text, four), four.map((model, i) => ({
				name: model.name, prompt: ['干后端开发', '写前端文档', '做测试', '写文档'][i], choices: [model],
			})));
		}
		for (const sentence of ['让 Claude 做后端，GPT 做测试', '请用 Claude 做后端, 让 GPT 做测试。', '让Claude做后端；\n用GPT做测试']) {
			assert.deepEqual(parseTeamAssignment(sentence, models), [
				{ name: 'Claude', prompt: '做后端', choices: [claude] },
				{ name: 'GPT', prompt: '做测试', choices: [gpt] },
			]);
		}
	});

	test('inline code is opaque to punctuation and model matching in an imperative', () => {
		for (const prompt of [
			'写 `src/a.ts`', '修改 `f(a, b)` 和 `user?.name`', '检查 `"GPT 写测试，Claude 写文档"`', '检查 `📁/，.ts`',
		]) {
			const text = '让 Claude ' + prompt + '，然后 GPT 写测试';
			assert.equal(isTeamAssignment(text), true);
			assert.deepEqual(parseTeamAssignment(text, models), [
				{ name: 'Claude', prompt, choices: [claude] },
				{ name: 'GPT', prompt: '写测试', choices: [gpt] },
			]);
		}
	});

	test('a comma may continue a clear detail, preserving its original punctuation', () => {
		for (const prompt of ['写登录接口，包括鉴权', '做后端, 包含限流和日志', '验证接口，涵盖 `fn(a,b)`']) {
			for (const next of ['GPT', '然后 GPT', '接着让 GPT', '随后用 GPT', '最后由 GPT', '再让 GPT']) {
				assert.deepEqual(parseTeamAssignment('让 Claude ' + prompt + '，' + next + ' 写测试。', models), [
					{ name: 'Claude', prompt, choices: [claude] },
					{ name: 'GPT', prompt: '写测试', choices: [gpt] },
				]);
			}
		}
		const alias = choice('然后 GPT');
		const overlap = '让 Claude 写接口，然后 GPT 写测试';
		assert.deepEqual(parseTeamAssignment(overlap, [claude, alias])?.[1].choices, [alias]);
		assert.throws(() => parseTeamAssignment(overlap, [...models, alias]), ExpectedError);
		assert.deepEqual(parseTeamAssignment('[@Claude] 写接口\n[@然后 GPT] 写测试', [...models, alias])?.[1].choices, [alias]);
	});

	test('uncertain continuations never deliver a possible assignment to the preceding model', async () => {
		for (const tail of [
			'，然后 Ghost 写文档', '，然后 GPT Plus 写文档', '，然后 gpt 写文档', '，包括让 Ghost 写测试', '，包括松鼠写文档',
			'，包括 Orion 跑脚本', '，包括模型乙', '，包括鉴权，然后 Ghost 实现审计', '，补上限流', '；包括鉴权',
			' 然后 Ghost 写测试', ' GPT 写测试并说明 GPT', '，然后 `GPT` 写测试',
		]) {
			const text = '让 Claude 写 `src/a.ts`' + tail;
			await assert.rejects(planTeamTurn(text, models, () => assert.fail('no preset fallback'), async () => assert.fail('no partial dispatch')),
				/找不到模型|每行/u, text);
		}
	});

	test('code examples, malformed spans, quotations and questions do not count as an active assignment', () => {
		for (const text of [
			'`让 Claude 写接口，GPT 写测试`', '用 `让 Claude 写接口，GPT 写测试` 作为示例', '让 `Claude` 写接口，GPT 写测试',
			'```text\n让 Claude 写接口，GPT 写测试\n```', '让 Claude 写接口，\n```ts\nGPT 写测试\n```',
			'让 Claude 写 `src/a.ts，GPT 写测试', '让 Claude 写 `src/a\n.ts`，GPT 写测试',
			'> 让 Claude 写 `src/a.ts`，然后 GPT 写测试', '让 Claude 写接口\n> GPT 写测试', '让 Claude 写“GPT 写测试”',
			'让 Claude 写 `src/a.ts`，然后 GPT 写测试可以吗', '让 Claude 写 `src/a.ts` 吗，然后 GPT 写测试',
			'让 Claude 写 `src/a.ts`，然后 GPT 写测试？', '让 Claude 写 `src/a.ts`，然后 GPT 写测试只是个例子',
			'让 Claude 写 `src/a.ts`，然后 GPT 写测试只是示范', '让 Claude 写 `src/a.ts` 可以吗\nGPT 写测试',
		]) {
			assert.equal(isTeamAssignment(text), false, text);
			assert.equal(parseTeamAssignment(text, models), undefined, text);
		}
	});

	test('without an imperative every clause must be a numbered assignment and there must be multiple tasks', () => {
		for (const text of [
			'模型A写文档', '模型A做后端，用户做测试', '模型A做后端，模型B做测试合适吗？', '模型A可以做后端，模型B也能写代码',
			'模型A做后端、模型B做测试这种情况', 'Claude 写后端，GPT 写前端',
		]) { assert.equal(isTeamAssignment(text), false, text); }
		assert.deepEqual(parseTeamAssignment('模型甲 做后端，模型乙 做测试。', [])?.map(item => item.name), ['模型甲', '模型乙']);
	});

	test('single assignments and names containing spaces or action words retain the submit gesture', () => {
		for (const model of [...models, choice('Atlas 3 Pro'), choice('Claude开发版'), choice('松鼠测试助手')]) {
			for (const name of [model.name, model.modelId]) {
				const text = '请让' + name + '负责后端';
				assert.equal(isTeamAssignment(text), true);
				assert.deepEqual(parseTeamAssignment(text, [...new Set([...models, model])]), [{ name, prompt: '负责后端', choices: [model] }]);
			}
		}
	});

	test('unknown names remain unresolved even alongside known models, no prefix or case fallback', () => {
		for (const text of ['让 Claude Plus 开发接口，GPT写文档', '让claude做接口，GPT写文档', '让claude-3.5实现登录，GPT写文档', '让Claude开发版实现登录，GPT写文档', '[@陌生] 自检\n[@GPT] 写文档']) {
			assert.deepEqual(parseTeamAssignment(text, models)?.map(item => item.choices), [[], [gpt]]);
		}
		assert.deepEqual(parseTeamAssignment('让 Claude 做后端', [])?.[0].choices, []);
		assert.deepEqual(parseTeamAssignment('让模型甲写接口、模型乙写测试', [])?.map(item => item.choices), [[], []]);
	});

	test('duplicate IDs and collisions between names and IDs require explicit disambiguation', () => {
		const choices = [choice('配置一', 'shared'), choice('配置二', 'shared'), choice('shared', 'other')];
		assert.deepEqual(parseTeamAssignment('[@shared] 审核', choices)?.[0].choices, choices);
		assert.deepEqual(parseTeamAssignment('请让 shared 审查改动', choices)?.[0].choices, choices);
	});

	test('questions, ordinary chat, quoted examples, markdown and the existing role format stay untouched', () => {
		for (const text of [
			'让用户做选择', '用户写的代码', '用模型做测试', '用 Python 实现后端，React 实现前端', '让团队做决定', '让 Claude 做后端，GPT 做测试可以吗？',
			'让 Claude 做后端合适吗', '“让 Claude 做后端，GPT 做测试”', '例如让Claude写后端，GPT做测试', '我希望支持让模型A干后端开发、模型B写文档',
			'请解释 [@GPT] 示例', '> [@GPT] 文档', '[@GPT](https://link.invalid)', '[后端] 写接口', '团队：由协调者分工', '这里有一个示例\n[@GPT] 写文档',
		]) { assert.equal(parseTeamAssignment(text, models), undefined, text); }
	});

	test('invalid or mixed formats fail before any subset can be selected', () => {
		for (const text of [
			'[@GPT]', '[@] 写', '[@GPT 任务', '[@GPT] 任务\n其他正文', '[@GPT] 任务\n[@Claude]', '[@GPT] 任务 [@Claude] 任务',
			'[@ GPT] 任务', '[@GPT\u200b] 任务', '让 Claude 做后端，GPT', '让 Claude 做后端，', '让 Claude 做，GPT 做测试',
			'让 Claude 做后端 GPT 写文档', '让Claude做后端让GPT做测试', '[@https://provider.invalid] 任务',
		]) {
			assert.equal(isTeamAssignment(text), true);
			assert.throws(() => parseTeamAssignment(text, models), ExpectedError, text);
		}
	});
});
