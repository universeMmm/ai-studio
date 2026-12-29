/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { completeRuleScope, ruleIntent } from '../../../src/vs/platform/ai/common/ruleRequest.js';

suite('Foreground rule requests', () => {
	test('only the user names one operation and destination', () => {
		for (const text of ['给这个项目增加一条规则，以后用 pnpm', '请帮我加一条项目规则：以后用 pnpm', '本项目新增规则 以后用 pnpm', '在当前仓库里添加一个新规则：以后用 pnpm']) {
			assert.deepEqual(ruleIntent(text), { scope: 'project', action: 'add', body: '以后用 pnpm' }, text);
		}
		assert.deepEqual(ruleIntent('新增全局规则：用中文回答'), { scope: 'global', action: 'add', body: '用中文回答' });
		assert.deepEqual(ruleIntent('请将全局规则中的 A 改为 B'), { scope: 'global', action: 'edit', body: 'A 改为 B' });
		assert.deepEqual(ruleIntent('修改项目规则：把 X 改成 Y'), { scope: 'project', action: 'edit', body: '把 X 改成 Y' });
		assert.deepEqual(ruleIntent('删除会话规则 X'), { scope: 'session', action: 'remove', body: 'X' });
		assert.deepEqual(ruleIntent('给当前会话添加规则\n先跑测试'), { scope: 'session', action: 'add', body: '先跑测试' });
		assert.deepEqual(ruleIntent('Please update the session rule: A to B'), { scope: 'session', action: 'edit', body: 'A to B' });
		assert.deepEqual(ruleIntent('Remove a project rule: X'), { scope: 'project', action: 'remove', body: 'X' });
	});

	test('incomplete, ambiguous and bulk operations cannot grant a write', () => {
		for (const text of ['增加规则', '增加一条规则：先构建', '删除会话规则', '给项目添加全局规则：X', '删除全局规则：全部', '添加项目规则：X\n删除项目规则：Y', 'Add a rule: tests']) {
			assert.ok(Object.hasOwn(ruleIntent(text) ?? {}, 'clarification'), text);
		}
	});

	test('only a narrowly scoped reply can complete a real prior instruction', () => {
		const original = '我想添加一条规则，以后用 pnpm';
		for (const text of ['项目', '当前项目规则', '设为本项目。', 'project']) {
			assert.deepEqual(completeRuleScope(original, text), { action: 'add', scope: 'project', body: '以后用 pnpm' });
			assert.equal(ruleIntent(text), undefined);
		}
		for (const reply of ['项目的用户', '全局？', '当前会话，顺便删掉测试', '项目\n全局', '“全局”']) {
			assert.equal(completeRuleScope(original, reply), undefined);
		}
		for (const old of ['增加规则', '用 pnpm', '给项目添加全局规则：X', '增加全局规则：X', '你能添加规则吗？']) {
			assert.equal(completeRuleScope(old, '项目'), undefined);
		}
	});

	test('a bare operation needs one explicit scope and a single rule in its follow-up', () => {
		assert.deepEqual(completeRuleScope('增加规则', '项目：使用 pnpm'), { scope: 'project', action: 'add', body: '使用 pnpm' });
		assert.deepEqual(completeRuleScope('修改全局规则', '内容：把用 npm 改为用 pnpm'), { scope: 'global', action: 'edit', body: '把用 npm 改为用 pnpm' });
		assert.deepEqual(completeRuleScope('删除会话规则', '会话规则：使用 pnpm'), { scope: 'session', action: 'remove', body: '使用 pnpm' });
		assert.deepEqual(completeRuleScope('Add a rule', 'session: run tests'), { scope: 'session', action: 'add', body: 'run tests' });
		for (const reply of ['项目', '内容：用 pnpm', '项目：能否用 pnpm？', '项目：X\nY', '项目：X，然后增加全局规则：Y', '全局：全部', '让 GPT 负责测试']) {
			assert.equal(completeRuleScope('增加规则', reply), undefined, reply);
		}
		for (const original of ['删除项目规则', '增加规则：用 pnpm', '增加规则时再触发', '不要修改规则', '删除规则：全部', '增加项目规则：X，删除会话规则：Y']) {
			assert.equal(completeRuleScope(original, '全局：用 npm'), undefined, original);
		}
	});

	test('a discussion, ordinary preference or team instruction never opts into saving', () => {
		for (const text of [
			'应该是当用户说增加规则时 才会触发', '增加规则时再触发', '增加规则的逻辑和团队模式很像', '增加规则功能', '修改规则文件', '如何新增全局规则？',
			'新增全局规则：全部用中文可以吗', '新增全局规则？', '不要增加规则', '只讨论增加项目规则', '“增加项目规则：用 pnpm”', '> 添加全局规则：X',
			'```\n添加全局规则：X\n```', '参考这个文件\n增加规则：A', '/dev 增加项目规则 X', '以后都用中文回答', '共同规则：不改接口',
			'让 Claude 负责测试，GPT 负责增加项目规则', '[@A] 增加项目规则 X', 'Add rule support', 'Do not add a session rule: A',
		]) { assert.equal(ruleIntent(text), undefined, text); }
	});
});
