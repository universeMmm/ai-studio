/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { prepareRuleEdit } from '../../../src/vs/platform/ai/common/ruleDocument.js';
import type { RuleAction } from '../../../src/vs/platform/ai/common/ruleRequest.js';

suite('Chat rule suggestions', () => {
	const propose = (action: RuleAction, original = '') => prepareRuleEdit({ action, scope: 'project', body: '指定任务' }, original);
	const call = (input: Record<string, unknown>) => ({ name: 'ProposeRuleChange', input, id: 'suggestion' });
	const old = '\uFEFF# 约定\r\n\r\n* 中文回复  \r\n- 运行测试\r\n';
	test('preserves the BOM, line endings, comments and other rules', () => {
		assert.equal(propose('add', old).apply([call({ after: '文档使用中文' })]).document, old + '- 文档使用中文\r\n');
		assert.equal(propose('edit', old).apply([call({ before: '中文回复', after: '英文回复' })]).document, old.replace('中文回复', '英文回复'));
		assert.equal(propose('remove', old).apply([call({ before: '运行测试' })]).document, old.replace('- 运行测试\r\n', ''));
		assert.equal(propose('remove', '- 最后一条\n').apply([call({ before: '最后一条' })]).document, '');
		assert.equal(propose('add', '# Header').apply([call({ after: 'A' })]).document, '# Header\n- A\n');
		assert.equal(propose('edit', 'Plain text').apply([call({ before: 'Plain text', after: 'Other' })]).document, 'Other');
	});
	test('only edit and remove see eligible rules in their own scope, never comments or code', () => {
		const body = '# Header\n- 这是原文\n<!--\n- Private\n-->\n```\nSecret\n```\n- token=123456789\n';
		assert.doesNotMatch(JSON.stringify(propose('add', body).messages), /这是原文|Private|Secret|Header|12345/);
		const remove = propose('remove', body);
		assert.match(JSON.stringify(remove.messages), /这是原文/);
		assert.doesNotMatch(JSON.stringify(remove.messages), /Private|Secret|Header|12345/);
		for (const before of ['Header', 'Secret', 'Private', 'token=123456789', '原文', '']) {
			assert.throws(() => remove.apply([call({ before })]));
		}
		assert.throws(() => propose('remove', '- A\n- A').apply([call({ before: 'A' })]));
		assert.throws(() => propose('add', '```\nPrivate'));
		assert.throws(() => propose('add', '<!--\nPrivate'));
	});
	test('no mutation on fabricated, ambiguous, repeated or out of scope calls', () => {
		const { apply } = propose('add', old);
		const ok = call({ after: 'A' });
		for (const calls of [[], [ok, ok], [{ ...ok, name: 'write_file' }], [{ ...ok, inputError: 'truncated' }],
			[call({})], [call({ after: [], scope: 'global' })], [call({ after: 'A', path: '/tmp/OTHER' })]]) {
			assert.throws(() => apply(calls));
		}
		for (const after of ['', '中文回复', 'A\nB', '# Chapter', 'A\u202eB', 'token=abcdef', 'sk-123456789', 'A'.repeat(513)]) {
			assert.throws(() => apply([call({ after })]), after);
		}
	});
});
