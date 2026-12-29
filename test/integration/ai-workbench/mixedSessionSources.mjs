/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import assert from 'node:assert/strict';

export const mixedTurns = {
	sibling: ['末段的独立资料', '另一条记录 DELTA-215。'],
	parent: ['分段整理的日志', '首段 HEAD-471。'],
	middle: ['中段 MID-327 只引一小段。', '已核对片段 BODY-542。'],
	tail: ['末段 TAIL-103 整体引用。', '末段答复 END-875。'],
	limited: ['仅核对中段的提问。', '已按指定提问完成核对。'],
	full: ['完整核对分段日志', '已核对所有记录。'],
	newParent: ['再补充日志。', '日志补充 PARENT-567。'],
	newSibling: ['再补充独立资料。', '独立补充 SIBLING-663。'],
	latest: ['重读整份日志。', '已读最新日志。'],
	same: ['仍只核对中段。', '已按原范围核对。'],
	pruned: ['重新读取中段可用的文字。', '已核对中段保留的提问。'],
	surviving: ['核对剩余资料。', '剩余资料核对完成。'],
};

export const mixedOrder = ['local', 'foreign', 'sibling', 'parent', 'middle', 'tail', 'plain', 'limited', 'full',
	'newParent', 'newSibling', 'append', 'latest', 'same', 'pruned', 'surviving'];

// The expected tree below is independent of the app's range resolver. Compare
// literal source text and every interval, then check all other message roles.
export function verifyMixed(stage, messages, input, turns, fragment) {
	const parent = [...turns.parent, ...turns.middle, ...turns.tail];
	const fragmentStart = turns.foreign[1].indexOf(fragment);
	assert.ok(fragmentStart > 0);
	const piece = { values: [fragment], start: fragmentStart, reply: true };
	const current = { values: [...parent, ...turns.newParent] };
	const sibling = { values: [...turns.sibling, ...turns.newSibling] };
	const selected = [{ values: [turns.middle[0]] }, piece];
	const expected = {
		middle: [piece],
		tail: [{ values: turns.sibling }],
		limited: selected, same: selected,
		full: [{ values: parent }, piece, { values: turns.sibling }],
		latest: [current, piece, sibling],
		pruned: [selected[0]],
		surviving: [current, sibling],
	}[stage] ?? [];
	const rows = expected.flatMap(({ values, start = 0, reply = false }, source) => values.map((value, index) => {
		const role = reply || index % 2 ? '回答' : '提问';
		return '【资料 ' + (source + 1) + ' · 消息 ' + (index + 1) + ' · ' + role + ' · [' + start + ',' + (start + value.length) + ')】\n' + value;
	}));
	const all = JSON.stringify(messages);
	assert.equal((all.match(/【资料 /g) ?? []).length, rows.length, 'Unexpected quoted messages during ' + stage);
	assert.ok(input.endsWith(rows.join('\n\n')), 'Unexpected text or selection during ' + stage);
	if (['plain', 'limited', 'same', 'full', 'latest', 'pruned', 'surviving'].includes(stage)) {
		const markers = [...Object.values(turns).flat().join(' ').matchAll(/\b[A-Z-]+-\d{3}\b/g)].map(match => match[0]);
		for (const marker of markers) {
			assert.equal(all.split(marker).length - 1, Number(rows.some(row => row.includes(marker))), 'Unexpected marker ' + marker + ' during ' + stage);
		}
	}
	return { sourceMessages: expected.map(source => source.values.length) };
}
