/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';
import { reviewAppearance } from './reviewAppearance.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-projects-')));
const folders = ['甲', '乙'].map(name => ({ name, path: path.join(tmp, '示例 ' + name) }));
const workspace = path.join(tmp, '两个项目.code-workspace');
const relative = 'src/parser.ts';
const [left, right] = folders.map(folder => path.join(folder.path, relative));
// --no-delete only changes the fixture requests. Eligible runners must
// still expose the native delete tool, even in the two-file scenario.
const supportsDelete = ['darwin', 'linux'].includes(process.platform) || process.platform === 'win32' && process.arch === 'x64';
const noDelete = process.argv.includes('--no-delete');
const withDelete = supportsDelete && !noDelete;
const attributionOnly = process.argv.includes('--attribution-only');
const undoRetry = process.argv.includes('--undo-retry');
const reviewUI = process.argv.includes('--review-ui');
const reviewBefore = process.argv.includes('--review-before');
assert.ok(!reviewBefore || reviewUI);
assert.ok(!undoRetry || (!reviewUI && !attributionOnly));
const scenario = (undoRetry ? 'ai-projects-undo-retry' : 'ai-projects') + (noDelete ? '-no-delete' : '');
const evidence = path.resolve('.build', reviewBefore ? 'ai-projects-review-before' : reviewUI ? 'ai-projects-review'
	: attributionOnly ? 'ai-projects-attribution' : scenario);
const errors = [];
const report = { platform: process.platform, arch: process.arch, checks: [], requests: 0 };
const prompt = '修改 src/parser.ts';
const reply = '已处理选中的解析器。';
const keepPrompt = '再次修改 src/parser.ts';
const keepReply = '已处理另一处解析器。';
const longReviewPath = 'src/' + '数据映射与格式处理'.repeat(4) + '/' + '多语言配置文件解析器'.repeat(4) + '.ts';
const longReviewPrompt = '调整 ' + longReviewPath;
const longReviewReply = '已处理长路径下的解析器。';
let singleFolder = false;
const undoPrompt = withDelete
	? '整理解析器，改写 src/parser.ts，新增 src/generated.ts，删除 src/legacy.ts 后再次更新解析器。'
	: '整理解析器，改写 src/parser.ts，新增 src/generated.ts 后再次更新解析器。';
const undoReply = withDelete ? '已记录三份文件的改动。' : '已记录两份文件的改动。';
const deletePrompt = '删除「乙/src/legacy.ts」';
const deleteReply = '已移除指定项目的旧文件。';
const repo = path.join(tmp, '本地仓库');
const original = 'export const format = "old";\n';
const updated = 'export const format = "new";\n';
const undoEdits = [
	{ path: relative, content: 'intermediate' },
	{ path: 'src/generated.ts', content: 'generated' },
	...(withDelete ? [{ path: 'src/legacy.ts' }] : []),
	{ path: relative, content: updated },
];
const kept = 'export const format = "accepted";\n';
const allowRead = '批准一次读取 main.ts';
const denyRead = '拒绝下一次读取 main.ts';
const first = '核对第一轮基线';
const second = '核对第二轮基线';
const firstReply = '已记录第一次回答。';
const secondReply = '第二次回答只应在原会话中出现。';
const selectionPrompt = '核对本轮的第一个选区';
const selectionReply = '已收到选中的七个字符。';
const mixedPrompt = '同时核对文件和选区';
const mixedReply = '已收到文件和选区。';
const mixedText = 'EXPLICIT_NOTE_ONLY';
const budgetPrompt = '核对本轮哪些资料只加入了一部分';
const budgetReply = '已核对资料范围。';
const budgetFiles = ['metadata.zip', 'excerpt-a.txt', 'excerpt-b.txt', 'skipped.txt'];
// The four-byte character won't fit into the remaining three bytes of
// either the second text file or the final selection.
const budgetPrefixes = ['A'.repeat(24 * 1024), 'Z'.repeat(24 * 1024 - 3)];
const budgetParts = ['PATH_BYTES_PRIVATE', budgetPrefixes[0] + 'TAIL_PRIVATE', budgetPrefixes[1] + '🌱TAIL_PRIVATE', '🌱SKIPPED_PRIVATE'];
const prefixPrompt = '核对已跟踪长文件的发送范围';
const prefixReply = '已收到长文件的开头。';
const prefixSelectionPrompt = '核对剩余预算内的长选区';
const prefixSelectionReply = '已收到长选区的开头。';
// One 8 KiB line (including LF), then 16 KiB of UTF-8 followed by 8 KiB
// that must never reach the endpoint. Selection columns are UTF-16 units.
const prefixHeader = 'H'.repeat(8 * 1024 - 1) + '\n';
const prefixText = '甲Z'.repeat(4 * 1024);
const prefixTail = 'UNSENT_TAIL_A'.padEnd(8 * 1024, 'W');
const prefixSource = prefixHeader + prefixText + prefixTail;
const precedingText = ['J', 'Q'].map(char => char.repeat(16 * 1024));
const contextPrompt = '核对项目规则和手动选区';
const contextReply = '已收到规则和手动选区。';
const editorPrompt = '核对自动加入的编辑器选区';
const editorReply = '已收到规则和编辑器选区。';
const cursorPrompt = '核对编辑器光标的位置';
const cursorReply = '已收到光标位置。';
const freshPrompt = '仅回答新会话的问题';
const freshReply = '已收到新提问。';
const retrievalPrompt = '查找 studioLimit';
const retrievalReply = '已找到两处引用。';
const retrievalLine = '\t// studioLimit = 37; // 🌱  ';
const retrievalEnd = '// END_OF_SNIPPET';
const retrievalFile = '// START_OF_SNIPPET\r\n' + retrievalLine + '\r\n' + retrievalEnd;
const ruleText = 'FIXTURE_RULE_A\r\n保留内部换行';
const ruleFile = '\r\n  ' + ruleText + '  \r\n';
const localRules = [
	{ name: '10-first', text: '\uFEFF\r\n  FIXTURE_LOCAL_ONE  \r\n' },
	{ name: '20-second', text: '\tFIXTURE_LOCAL_TWO\n' },
];
// A surrogate pair straddles the 200 UTF-16 unit editor limit.
const editorPrefix = '选Z'.repeat(99) + '末';
const editorSelection = editorPrefix + '🌱UNSENT_EDITOR_A';
const editorFile = 'FIXTURE_PRIVATE_CONTENT\nOUTSIDE:' + editorSelection + '\n';

// Keep the implementation under test in this fixture. Never load or evaluate
// code from the workspace, even after comparing the written source with it.
function parseFields(line = '') {
	const fields = [];
	let value = '';
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const character = line[i];
		if (character === '"') {
			if (quoted && line[i + 1] === '"') {
				value += '"';
				i++;
			} else {
				quoted = !quoted;
			}
		} else if (character === ',' && !quoted) {
			fields.push(value);
			value = '';
		} else {
			value += character;
		}
	}
	return [...fields, value];
}

const created = 'export function parseFields(line: string) {\n\treturn line.split(",");\n}\n';
const edited = 'export function parseFields(line: string) {\n\treturn line.trim().split(",");\n}\n';
const supplied = 'export const parseFields = (line: string) => line.split(",");\n';
const implemented = 'export ' + parseFields.toString().replaceAll('\r\n', '\n') + '\n';
const parserCases = [
	{ id: 'create', prompt: '新建 src/parser.ts，实现按逗号分隔字段的解析器。', reply: '已新建解析器。', source: created, added: 3, removed: 0 },
	{ id: 'edit', prompt: '局部修改 src/parser.ts，只在拆分前去掉整行首尾空白。', reply: '已调整空白处理。', source: edited, added: 1, removed: 1,
		edit: { old_string: 'line.split(",")', new_string: 'line.trim().split(",")' } },
	{ id: 'supplied', prompt: '用下面的完整代码重写 src/parser.ts。\n```ts\n' + supplied + '```', reply: '已按给定代码重写。', source: supplied, added: 1, removed: 3 },
	{ id: 'implemented', prompt: '重写 src/parser.ts，支持带引号的字段', reply: '已支持带引号的字段。', source: implemented, added: implemented.trimEnd().split('\n').length, removed: 1 },
];
const occupied = {
	prompt: '先检查 src/new.ts 是否存在，仅当文件不存在时新建。',
	file: path.join(tmp, '普通项目', 'src/new.ts'),
	bytes: 'export const saved = "PRIVATE_USER_VERSION";\n',
};

// Only --attribution-only uses a real sandbox. The local model supplies fixed
// shell builtins. The second writes an unassigned file in the first root.
// On macOS the third attempts redirection from a read-only command.
const attributionPrompt = '先改 src/parser.ts，请子任务改 src/helper.ts，将 echo studio-result 的标准输出保存到 src/result.txt，最后再改一次解析器。';
const delegatedPrompt = '仅将辅助函数更新到第二版。';
const ordinaryPrompt = '更新解析器后运行一条普通的回显命令。';
const refusedPrompt = '检查只读命令能否重定向到 refused.txt，并将标准输出保存到 src/result.txt。';
const helper = 'src/helper.ts', output = 'src/result.txt';
const intermediate = 'export const format = "intermediate";\n';
const helperUpdate = 'export const version = 2;\n';
const command = 'echo studio-result', ordinaryCommand = 'echo studio-unscoped > unassigned.txt';
const refusedCommand = 'echo blocked > refused.txt';
const auditPrompt = '请委派子任务验证失败状态。';
const auditChildPrompt = '只运行一次失败检查。';
const auditMarker = 'sk-studio-SYNTHETIC-audit-392765';
const auditCommand = 'echo ' + auditMarker + ' && exit 7';
const replies = { main: '已结束合并任务。', child: '辅助函数已更新。', ordinary: '已结束普通回显任务。', refused: '已结束只读命令检查。', audit: '已核对失败状态。', failure: '子任务退出码为 7。' };

function attributionDelta(user, tools, turn) {
	const role = user.includes(delegatedPrompt) ? 'child' : user.includes(attributionPrompt) ? 'main'
		: user.includes(ordinaryPrompt) ? 'ordinary' : user.includes(refusedPrompt) ? 'refused'
			: user.includes(auditChildPrompt) ? 'failure' : user.includes(auditPrompt) ? 'audit' : undefined;
	assert.ok(role, 'Unexpected attribution request');
	const calls = {
		main: [
			['first', 'write_file', { path: left, content: intermediate }],
			['delegate', 'Agent', { subagent_type: 'general-purpose', description: '更新辅助函数', prompt: delegatedPrompt }],
			['output', 'run_command', { command, stdoutFile: output }],
			['last', 'write_file', { path: left, content: updated }],
		],
		child: [['helper', 'write_file', { path: helper, content: helperUpdate }]],
		ordinary: [
			['known', 'write_file', { path: relative, content: updated }],
			['ordinary', 'run_command', { command: ordinaryCommand }],
		],
		refused: [['refused', 'run_command', { command: refusedCommand, stdoutFile: output }]],
		audit: [['audit-child', 'Agent', { subagent_type: 'general-purpose', description: '验证退出码', prompt: auditChildPrompt }]],
		failure: [['failure', 'run_command', { command: auditCommand }]],
	}[role];
	const results = turn.filter(message => message.role === 'tool');
	if (!results.length) {
		for (const [, name] of calls) { assert.ok(tools.some(tool => tool.function.name === name)); }
		if (role === 'main' || role === 'refused') { assert.ok(tools.find(tool => tool.function.name === 'run_command').function.parameters.properties.stdoutFile); }
		return { tool_calls: calls.map(([id, name, args], index) => ({
			index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
		})) };
	}
	assert.deepEqual(results.map(result => result.tool_call_id), calls.map(([id]) => id));
	for (const [index, [, name]] of calls.entries()) {
		const text = results[index].content;
		if (name === 'write_file') { assert.equal(text, 'File written: 乙/' + (role === 'child' ? helper : relative)); }
		if (name === 'Agent') { assert.ok(text.includes(role === 'audit' ? replies.failure : replies.child)); }
		if (role === 'failure') {
			assert.match(text, /^\[error\] Sandboxed command failed \(exit 7\):/);
			assert.ok(text.includes(auditMarker));
		}
		// Leave command failures to the typed desktop result below.
		if (name === 'run_command' && role === 'main' && !text.startsWith('[')) { assert.ok(text.includes('已将命令标准输出写入')); }
	}
	return { content: replies[role] };
}

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
	try {
		assert.equal(req.headers.authorization, undefined);
		assert.equal(req.headers['x-api-key'], undefined);
		const body = [];
		for await (const data of req) { body.push(data); }
		const serialized = Buffer.concat(body).toString();
		if (req.url === '/v1/embeddings') {
			const { input } = JSON.parse(serialized);
			assert.equal(input.length, 1);
			const stage = input[0].includes('START_OF_SNIPPET') ? 'file' : 'query';
			assert.ok(input[0].includes(stage === 'file' ? retrievalLine : retrievalPrompt));
			(report.embeddings ??= []).push(stage);
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
			return;
		}
		assert.equal(req.url, '/v1/chat/completions');
		const { messages, tools } = JSON.parse(serialized);
		report.requests++;
		const turn = messages.slice(messages.findLastIndex(m => m.role === 'user'));
		const user = JSON.stringify(turn[0].content);
		const tool = turn.findLast(m => m.role === 'tool');
		// The Windows input editor serializes pasted multiline prompts with
		// CRLF. Preserve the supplied bytes for the tool and disk assertions.
		const parser = parserCases.find(item => user.replaceAll('\\r\\n', '\\n').includes(JSON.stringify(item.prompt).slice(1, -1)));
		let delta;
		if (attributionOnly) {
			delta = attributionDelta(user, tools, turn);
		} else if (user.includes(occupied.prompt)) {
			assert.ok(!serialized.includes('PRIVATE_USER_VERSION'));
			const results = turn.filter(m => m.role === 'tool');
			if (!results.length) {
				delta = { tool_calls: [{ index: 0, id: 'check_missing', type: 'function', function: {
					name: 'read_file', arguments: JSON.stringify({ path: 'src/new.ts' }),
				} }] };
			} else if (results.length === 1) {
				assert.match(tool.content, /File not found/i);
				await fs.writeFile(occupied.file, occupied.bytes, { flag: 'wx' });
				delta = { tool_calls: [{ index: 0, id: 'create_after_check', type: 'function', function: {
					name: 'write_file', arguments: JSON.stringify({ path: 'src/new.ts', content: 'export const saved = false;\n' }),
				} }] };
			} else {
				assert.equal(results.length, 2);
				assert.match(tool.content, /^\[denied\].*路径已存在，未覆盖原文件。/s);
				delta = { content: '未新增文件。' };
			}
		} else if (parser) {
			const name = parser.edit ? 'edit_file' : 'write_file';
			assert.ok(tools.some(t => t.function.name === name));
			if (tool) {
				assert.equal(turn.filter(m => m.role === 'tool').length, 1);
				assert.equal(tool.content, (parser.edit ? 'File edited: ' : 'File written: ') + relative);
			}
			delta = tool ? { content: parser.reply } : { tool_calls: [{ index: 0, id: 'parser_' + parser.id, type: 'function',
				function: { name, arguments: JSON.stringify({ path: relative, ...(parser.edit ?? { content: parser.source }) }) } }] };
		} else if (user.includes(freshPrompt)) {
			report.closedSelectionAttached = /选Z|UNSENT_EDITOR|PRIVATE_CONTENT|OUTSIDE:|FIXTURE_RULE_A|FIXTURE_LOCAL_/.test(serialized);
			delta = { content: freshReply };
		} else if (user.includes(retrievalPrompt)) {
			const system = messages.find(m => m.role === 'system').content;
			assert.ok(system.includes('## Relevant Code'));
			assert.ok(system.includes('```ts:main.ts:1\n' + retrievalFile + '\n```'));
			assert.ok(system.includes('```ts:main.ts:2\n' + retrievalLine + '\n```'));
			assert.equal(system.split(retrievalLine).length, 3);
			assert.ok(!user.includes('SNIPPET') && !user.includes(retrievalLine.trim()));
			assert.doesNotMatch(serialized, /"gitContext"|"fingerprint"|"binding"/);
			delta = { content: retrievalReply };
		} else if (user.includes(contextPrompt) || user.includes(editorPrompt) || user.includes(cursorPrompt)) {
			const editor = user.includes(editorPrompt);
			const cursor = user.includes(cursorPrompt);
			const systems = messages.filter(m => m.role === 'system');
			assert.equal(systems.length, 1);
			const system = systems[0].content;
			assert.ok(system.includes('\n### AGENTS.md (AGENTS.md)\n' + ruleText + '\n'));
			assert.equal(serialized.split('FIXTURE_RULE_A').length, 2);
			assert.ok(!user.includes('FIXTURE_RULE_A') && !user.includes(editorPrefix));
			assert.ok(!/FIXTURE_PRIVATE|PRIVATE_CONTENT|OUTSIDE:|UNSENT_EDITOR|🌱|\uFFFD|"gitInputs"|"gitContext"|"localRules"|"fingerprint"|"binding"/.test(serialized));
			assert.equal(serialized.split('FIXTURE_LOCAL_').length, cursor ? 3 : 1);
			if (cursor) {
				const group = localRules.map(({ name, text }) => '\n### ' + name + '\n' + text.trim() + '\n').join('');
				assert.ok(system.includes(group + '\n### AGENTS.md (AGENTS.md)\n'));
				assert.equal(turn[0].content, cursorPrompt);
				assert.match(system, /\n## Current Editor\nFile: [^\r\n]+main\.ts \([^\r\n]+\)\nCursor: line 2, col 3\n/);
				assert.doesNotMatch(system, /\nSelection:|PRIVATE|选Z/);
				assert.ok(!serialized.includes(editorPrefix));
			} else if (editor) {
				assert.ok(system.includes('\nSelection: ' + editorPrefix + '\n') && system.isWellFormed());
				assert.equal(serialized.split(editorPrefix).length, 2);
			} else {
				assert.match(user, /main\.ts.*PRIVATE/);
				assert.ok(!system.includes('PRIVATE') && !system.includes(editorPrefix));
			}
			delta = { content: cursor ? cursorReply : editor ? editorReply : contextReply };
		} else if (user.includes(budgetPrompt)) {
			assert.ok(budgetFiles.slice(0, 3).every(name => user.includes(name)));
			assert.ok(budgetPrefixes.every(part => user.includes(part)) && !/[🌱�]/u.test(user));
			assert.ok(!/PATH_BYTES_PRIVATE|TAIL_PRIVATE|SKIPPED_PRIVATE|skipped\.txt/.test(user));
			delta = { content: budgetReply };
		} else if (user.includes(prefixPrompt) || user.includes(prefixSelectionPrompt)) {
			const selection = user.includes(prefixSelectionPrompt);
			const expected = selection ? prefixText : prefixHeader + prefixText;
			assert.equal(Buffer.byteLength(expected), (selection ? 16 : 24) * 1024);
			assert.ok(user.includes('main.ts') && user.includes(JSON.stringify(expected).slice(1, -1)));
			assert.equal(user.split(prefixText).length, 2);
			if (selection) {
				assert.ok(precedingText.every(part => user.includes(part)));
				assert.ok(!user.includes('H'.repeat(32)));
			}
			assert.ok(!/UNSENT_TAIL|WWWWWWWW|\uFFFD|"gitInputs"|"prefixBytes"|"fingerprint"|"binding"/.test(serialized));
			delta = { content: selection ? prefixSelectionReply : prefixReply };
		} else if (user.includes(selectionPrompt) || user.includes(mixedPrompt)) {
			const mixed = user.includes(mixedPrompt);
			assert.match(user, /main\.ts.*PRIVATE/);
			assert.equal(user.includes(mixedText), mixed);
			assert.doesNotMatch(serialized, /FIXTURE_PRIVATE|PRIVATE_CONTENT|"gitInputs"|"fingerprint"|"binding"|[a-f0-9]{40,}/);
			delta = { content: mixed ? mixedReply : selectionReply };
		} else if (user.includes(allowRead) || user.includes(denyRead)) {
			const allow = user.includes(allowRead);
			assert.ok(tools.some(t => t.function.name === 'read_file'));
			assert.ok(!tools.some(t => t.function.name === 'write_file'));
			if (tool) {
				if (allow) { assert.match(tool.content, /FIXTURE_PRIVATE_CONTENT/); }
				else { assert.match(tool.content, /^\[denied\]/); assert.doesNotMatch(tool.content, /FIXTURE_PRIVATE_CONTENT/); }
			}
			delta = tool ? { content: allow ? '已核对本地内容。' : '已按选择跳过。' } :
				{ tool_calls: [{ index: 0, id: 'permission', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'main.ts' }) } }] };
		} else if (user.includes(deletePrompt)) {
			assert.ok(tools.some(t => t.function.name === 'delete_file'));
			if (tool) {
				assert.equal(turn.filter(m => m.role === 'tool').length, 1);
				assert.equal(tool.content, '已删除 乙/src/legacy.ts');
			}
			delta = tool ? { content: deleteReply } : { tool_calls: [{ index: 0, id: 'remove-named', type: 'function',
				function: { name: 'delete_file', arguments: JSON.stringify({ path: 'src/legacy.ts' }) } }] };
		} else if (user.includes(undoPrompt)) {
			assert.ok(tools.some(t => t.function.name === 'write_file'));
			assert.equal(tools.some(t => t.function.name === 'delete_file'), supportsDelete);
			const results = turn.filter(m => m.role === 'tool');
			if (tool) {
				assert.deepEqual(results.map(result => result.tool_call_id), undoEdits.map((_, index) => 'task_' + index));
				for (const result of results) { assert.doesNotMatch(result.content, /^\[(denied|error|cancelled)\]/); }
			}
			delta = tool ? { content: undoReply } : { tool_calls: undoEdits.map((edit, index) => ({
				index, id: 'task_' + index, type: 'function',
				function: { name: 'content' in edit ? 'write_file' : 'delete_file', arguments: JSON.stringify(edit) },
			})) };
		} else if (reviewUI && user.includes(longReviewPrompt)) {
			if (tool) { assert.ok(tool.content.endsWith(': 乙/' + longReviewPath), tool.content); }
			delta = tool ? { content: longReviewReply } : { tool_calls: [{ index: 0, id: 'long_path', type: 'function',
				function: { name: 'write_file', arguments: JSON.stringify({ path: longReviewPath, content: updated }) } }] };
		} else if (user.includes(prompt)) {
			const keep = user.includes(keepPrompt);
			const target = singleFolder ? relative : (keep ? '甲/' : '乙/') + relative;
			assert.ok(tools.some(t => t.function.name === 'write_file'));
			if (tool) {
				assert.equal(turn.filter(m => m.role === 'tool').length, 1);
				assert.match(tool.content, /^File (written|edited): /);
				assert.ok(tool.content.endsWith(': ' + target), tool.content);
			}
			// Propose the opposite root on both multi-root turns. Only the user's choice is authoritative.
			delta = tool ? { content: keep ? keepReply : reply } : { tool_calls: [{ index: 0, id: keep ? 'keep' : 'write', type: 'function',
				function: { name: 'write_file', arguments: JSON.stringify({ path: singleFolder ? relative : keep ? right : left, content: keep ? kept : updated }) } }] };
		} else {
			assert.ok([first, second].includes(turn[0].content), 'Expected the exact original question at the loopback endpoint');
			if (turn[0].content === second) {
				assert.deepEqual(messages.slice(1, -1).map(({ role, content }) => [role, content]), [['user', first], ['assistant', firstReply]]);
				assert.equal(serialized.includes('historyInput'), false);
			}
			assert.equal(serialized.includes('FIXTURE_PRIVATE_CONTENT'), false, 'Git content reached the model');
			assert.equal(/"fingerprint"|"repository"|"gitInputs"|[a-f0-9]{40,}/.test(serialized), false, 'Git fingerprint reached the model');
			delta = { content: user.includes(second) ? secondReply : firstReply };
		}
		res.setHeader('Content-Type', 'text/event-stream');
		for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: delta.content ? 'stop' : 'tool_calls' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) { errors.push(error.message); res.writeHead(400).end(); }
});
let app, page;
async function launch(project, name) {
	const profile = path.join(tmp, name);
	const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1';
	const keylessEndpoint = { provider: 'openai', endpoint };
	if (!await fs.stat(profile).catch(() => undefined)) {
		await fs.mkdir(path.join(profile, 'User'), { recursive: true });
		await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
			'ai.modelId': 'gpt-5.2', 'ai.modelName': 'Fixture', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
			'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'ai.index.enabled': false,
			'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'git.enabled': false,
			...(reviewUI ? { 'workbench.colorTheme': 'Default Light Modern', 'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on' } : {}),
			...(name === 'attribution' ? { 'ai.commandSandbox': 'required', 'ai.commandApproval': 'unsafe' } : {}),
			...(name === 'git' ? { 'window.autoDetectColorScheme': false, 'ai.toolPermissions': { read_file: 'confirm', write_file: 'deny' } } : {}),
			...(name === 'single' ? { 'workbench.colorTheme': 'Default High Contrast', 'window.autoDetectColorScheme': false,
				'workbench.reduceMotion': 'on', 'window.zoomLevel': Math.log(2) / Math.log(1.2) } : {}),
		}));
		await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
			{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: { modelId: 'gpt-5.2', apiType: 'openai', endpoint, keylessEndpoint } } },
		]));
	}
	app = await launchDesktop(project, profile, path.join(tmp, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
	page = await app.firstWindow();
	page.setDefaultTimeout(12000);
	page.on('pageerror', error => errors.push(error.message));
	await page.locator(name === 'single' ? '.studio-welcome h1:visible' : '.studio-new-button:visible').waitFor({ timeout: 45000 });
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(1250, 800));
}
async function send(text) {
	const input = page.locator('.studio-thread .interactive-input-part:visible .monaco-editor').first();
	await input.click();
	await input.locator('textarea:visible, .native-edit-context:visible').first().focus();
	await page.keyboard.insertText(text);
	await page.keyboard.press('Enter');
}
async function inspect(name) {
	const pane = page.locator('.studio-inspector:visible');
	if (!await pane.isVisible()) { await page.locator('.studio-review:visible').click(); }
	await pane.locator('.studio-inspector-metric').filter({ hasText: name }).click();
	return pane;
}
const screenshot = name => page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
const quickRow = text => page.locator('.quick-input-widget .monaco-list-row:visible').filter({ hasText: text }).first();
const thread = () => page.locator('.studio-thread:visible');
const shown = text => thread().getByText(text, { exact: false }).last().waitFor({ timeout: 25000 });

async function revealTurn(index) {
	return thread().evaluate(async (container, index) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		const requests = widget.viewModel.model.getRequests();
		const response = widget.viewModel.getItems().find(item => item.requestId === requests[index]?.id && item.response);
		if (!response?.isComplete || response.isCanceled) { throw new Error('Missing completed reply at turn ' + (index + 1)); }
		widget.reveal(response);
		return { questions: requests.map(request => request.message.text), answer: response.response.getMarkdown() };
	}, index);
}

async function verifyRestoredTurns() {
	// The list virtualizes old turns. Check each request/response pair in the
	// active widget and reveal the response before checking its rendered text.
	const responses = thread().locator('.interactive-response:visible');
	await responses.first().waitFor({ timeout: 25000 });
	for (const [index, expected] of [reply, keepReply].entries()) {
		const turn = await revealTurn(index);
		assert.deepEqual(turn.questions, [prompt, keepPrompt]);
		assert.ok(turn.answer.includes(expected), turn.answer);
		await responses.filter({ hasText: expected }).first().waitFor();
	}
}

// New edits can't produce legacy records. Exercise the actual component
// with historical data separately from the live chat and its screenshots.
async function archivedSummary(summary) {
	const results = await summary.evaluate(async (el, file) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { StudioFileChangesPart }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/widget/chatContentParts/studioFileChangesPart', 'base/common/uri',
		].map(name => import(base + name + '.js')));
		const service = WorkbenchContributionsRegistry.INSTANCE.instantiationService;
		const data = { title: '已更改 2 个文件', resources: [
			{ modifiedUri: URI.file(file), added: 500, removed: 499 },
			{ originalUri: URI.file(file + '.old'), studioChange: 'deleted', added: 0, removed: 7 },
		] };
		return [false, true].map(readOnly => {
			const part = service.createInstance(StudioFileChangesPart, { kind: 'multiDiffData', multiDiffData: data, readOnly }, data, {});
			const view = part.domNode;
			try {
				view.style.cssText = 'position:fixed;pointer-events:none;opacity:0;width:204px';
				el.parentElement.append(view);
				const name = view.querySelector('.studio-files-name');
				const result = {
					truncated: name.clientWidth > 0 && name.scrollWidth > name.clientWidth && getComputedStyle(name).textOverflow === 'ellipsis',
					fullName: view.querySelector('.studio-files-file').title.endsWith(name.textContent),
					fits: [...view.querySelectorAll('button,.studio-files-row')].every(node => node.scrollWidth <= node.clientWidth + 1),
					actions: view.querySelectorAll('.studio-files-heading button:enabled:not(.studio-files-toggle), .studio-files-row button:enabled').length,
					diffs: [...view.querySelectorAll('.studio-files-diff')].map(node => node.innerText),
				};
				view.querySelector('.studio-files-toggle').click();
				return { ...result, total: view.querySelector('.studio-files-total')?.textContent ?? null };
			} finally { view.remove(); part.dispose(); }
		});
	}, path.join(folders[1].path, 'src', 'nested-directory-'.repeat(5), 'long-parser-name-'.repeat(6) + '.ts'));
	const common = { truncated: true, fullName: true, fits: true, total: null };
	assert.deepEqual(results, [
		{ ...common, actions: 6, diffs: ['查看对比', '−7\n对比'] },
		{ ...common, actions: 0, diffs: ['−7'] },
	]);
	report.checks.push('Mounted historical rows at 204 px truncate long names, suppress unreliable totals and omit read-only actions');
}

async function fileSummary() {
	const summary = thread().locator('.studio-file-changes');
	const body = summary.locator('.studio-files-body');
	const toggle = summary.locator('.studio-files-toggle');
	await body.waitFor();
	assert.equal(await toggle.innerText(), '已修改 1 个文件');
	assert.equal(await body.locator('.studio-files-name').innerText(), 'parser.ts');
	assert.equal(await body.locator('.studio-files-dir').innerText(), '乙 / src');
	assert.equal(await body.locator('.studio-files-added').innerText(), '+1');
	assert.equal(await body.locator('.studio-files-removed').innerText(), '−1');
	await body.getByRole('button', { name: '打开已修改的文件 乙 / src / parser.ts', exact: true }).waitFor();
	await body.getByRole('button', { name: '查看 乙 / src / parser.ts 的变更对比，增加 1 行，删除 1 行', exact: true }).waitFor();
	const captureSummary = async name => {
		const bounds = await summary.boundingBox();
		assert.ok(bounds && bounds.height > 62 && bounds.width > 180);
		assert.ok(await summary.evaluate(el => [el, ...el.querySelectorAll('button')].every(item => item.scrollWidth <= item.clientWidth + 1)));
		await page.screenshot({ path: path.join(evidence, 'summary-' + name + '.png'),
			clip: { x: bounds.x - 12, y: bounds.y - 46, width: bounds.width + 24, height: bounds.height + 97 } });
	};
	await page.mouse.move(0, 0);
	await captureSummary('light');
	await archivedSummary(summary);
	await toggle.focus();
	await page.keyboard.press('Enter');
	await body.waitFor({ state: 'hidden' });
	assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
	await summary.getByRole('button', { name: '已修改 1 个文件，共增加 1 行，删除 1 行', exact: true }).waitFor();
	assert.deepEqual(await toggle.locator('.studio-files-total span').allInnerTexts(), ['+1', '−1']);
	await page.keyboard.press('Space');
	await body.waitFor();
	assert.equal(await toggle.innerText(), '已修改 1 个文件');
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await captureSummary('dark');
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(600, 520));
	await page.waitForFunction(() => innerWidth <= 601);
	await captureSummary('narrow');
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(1250, 800));
	await page.waitForFunction(() => innerWidth >= 1249);
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	const reopen = () => page.locator('.studio-session-row').filter({ hasText: prompt }).first().click();
	const fileButton = body.locator('.studio-files-file');
	const notice = summary.locator('.studio-files-notice');
	const retry = notice.getByRole('button', { name: '重试', exact: true });
	const moved = path.join(tmp, 'temporarily-moved-parser.ts');
	const requests = report.requests;
	await fs.rename(right, moved);
	try {
		await fileButton.press('Enter');
		const status = notice.getByRole('status').filter({ hasText: '找不到 乙 / src / parser.ts，文件可能已移动或删除' });
		await status.waitFor();
		assert.equal(await retry.getAttribute('aria-describedby'), await status.getAttribute('id'));
		await notice.locator('.studio-files-retry:focus').waitFor();
		await captureSummary('retry');
		await page.keyboard.press('Escape');
		await notice.waitFor({ state: 'hidden' });
		await body.locator('.studio-files-file:focus').waitFor();
		await page.keyboard.press('Space');
		await retry.waitFor();
		assert.equal(await fs.readFile(left, 'utf8'), original);
		assert.equal(await fs.readFile(moved, 'utf8'), updated);
	} finally {
		await fs.rename(moved, right);
	}
	await retry.press('Enter');
	const state = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }, { ICodeEditorService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService', 'editor/browser/services/codeEditorService'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const editors = a.get(IEditorService);
			const code = a.get(ICodeEditorService);
			return {
				active: () => editors.activeEditor?.resource?.fsPath,
				snapshots() {
					const diff = code.listDiffEditors().find(d => d.getOriginalEditor().getModel()?.uri.scheme === 'ai-studio-change');
					return diff && [diff.getOriginalEditor().getValue(), diff.getModifiedEditor().getValue()];
				},
			};
		});
	});
	await page.waitForFunction(([s, file]) => s.active() === file, [state, workbenchFsPath(right)]);
	await reopen();
	await notice.waitFor({ state: 'hidden' });
	assert.equal(report.requests, requests);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	report.checks.push('Missing file stays in the response, Escape returns focus and retry opens the restored file without another model request');
	await body.locator('.studio-files-diff').click();
	await page.locator('.monaco-diff-editor:visible').first().waitFor();
	await page.waitForFunction(s => s.snapshots(), state);
	assert.deepEqual(await state.evaluate(s => s.snapshots()), [original, updated]);
	await state.dispose();
	await reopen();
	report.checks.push('File action opens the chosen project, counts open its original and changed snapshots');
	await summary.locator('.studio-files-review').click();
	await page.locator('.studio-inspector:visible .studio-inspector-change').filter({ hasText: '乙' }).waitFor();
	report.checks.push('Grouped chat changes, correct net line counts, keyboard disclosure, review action and dark, light and narrow layouts');
}

async function verifyInspectorChange(change, root, file = relative) {
	const button = change.locator('button.studio-inspector-file');
	const meta = button.locator('.studio-files-meta');
	assert.equal(await button.locator('.studio-files-icon[data-extension=TS][aria-hidden=true]').innerText(), 'TS');
	assert.equal(await meta.locator('.studio-files-name').innerText(), path.basename(file));
	assert.equal(await meta.locator('.studio-files-dir').innerText(), root + ' / ' + path.posix.dirname(file));
	const label = await button.getAttribute('aria-label');
	assert.ok(label.startsWith('打开 ' + root) && label.replaceAll('\\', '/').endsWith(file), label);
	const description = await change.getAttribute('aria-label');
	assert.ok(description.includes(root) && description.replaceAll('\\', '/').includes(file), description);
	for (const name of ['查看对比', '保留', '撤销']) {
		const action = change.getByRole('button', { name, exact: true });
		assert.equal(await action.getAttribute('aria-description'), description);
		assert.ok(await action.isEnabled());
	}
	const fragment = change.locator('.studio-inspector-fragment');
	const value = root === '甲' ? 'accepted' : 'new';
	for (const [kind, sign, word] of [['removed', '−', 'old'], ['added', '+', value]]) {
		const code = fragment.locator('code.' + kind);
		assert.equal(await code.count(), 1);
		assert.equal(await code.textContent(), sign + ' export const format = "' + word + '";');
		assert.deepEqual(await code.locator('mark:visible').allTextContents(), [word]);
	}
	// Exclude the inspector's intentional vertical scroll. Within each short
	// preview every line and its mark must be readable without scrolling.
	assert.ok(await fragment.evaluate(el => {
		const frame = el.getBoundingClientRect();
		const fits = node => node.clientWidth > 0 && node.clientHeight > 0 && node.scrollWidth <= node.clientWidth + 1
			&& node.scrollHeight <= node.clientHeight + 1 && getComputedStyle(node).textOverflow !== 'ellipsis';
		return fits(el) && [...el.querySelectorAll('code')].every(code => {
			const range = code.ownerDocument.createRange();
			range.selectNodeContents(code);
			return fits(code) && [...range.getClientRects()].every(rect => rect.left >= frame.left - 1 && rect.right <= frame.right + 1
				&& rect.top >= frame.top - 1 && rect.bottom <= frame.bottom + 1);
		});
	}), 'Short diff text should wrap without clipping for ' + root);
	assert.ok(await change.evaluate((row, long) => {
		const label = row.querySelector('.studio-files-name');
		const dir = row.querySelector('.studio-files-dir');
		const body = row.closest('.studio-inspector-body');
		const textFits = [label, dir].every(el => el.clientWidth > 0 && (long
			? el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'
			: el.scrollWidth <= el.clientWidth + 1));
		const controls = row.querySelectorAll('button, .studio-files-meta, .studio-inspector-actions');
		return textFits && label.getBoundingClientRect().bottom <= dir.getBoundingClientRect().top + 1
			&& [body, row, ...controls].every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1);
	}, file !== relative), 'Inspector controls and both lines of the file label must fit for ' + root);
}

async function reviewLongPath(pane, resize) {
	const files = folders.map(folder => path.join(folder.path, longReviewPath));
	for (const file of files) {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, original);
	}
	const requests = report.requests;
	await pane.locator('.studio-inspector-close').click();
	await send(longReviewPrompt);
	await quickRow('乙/' + longReviewPath).click({ timeout: 25000 });
	await shown(longReviewReply);
	await inspect('变更');
	const change = pane.locator('.studio-inspector-change').filter({ hasText: path.basename(longReviewPath) });
	await change.waitFor();
	for (const [width, height] of [[1250, 800], [600, 440]]) {
		await resize(width, height);
		if (!await pane.isVisible()) { await inspect('变更'); }
		await verifyInspectorChange(change, '乙', longReviewPath);
		await change.evaluate(row => row.closest('.studio-inspector-change-task').scrollIntoView({ block: 'start' }));
		await change.locator('.studio-inspector-link').focus();
		await page.keyboard.press('Shift+Tab');
		await change.locator('.studio-inspector-file:focus-visible').waitFor();
		const name = 'inspector-long-' + width + '.png';
		await pane.screenshot({ path: path.join(evidence, name), scale: 'css' });
		report.screenshots.push(name);
	}
	const editor = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IEditorService));
	});
	await page.keyboard.press('Enter');
	await page.waitForFunction(([editor, file]) => editor.activeEditor?.resource?.fsPath === file, [editor, workbenchFsPath(files[1])]);
	await editor.dispose();
	assert.equal(report.requests, requests + 2);
	assert.equal(await fs.readFile(files[0], 'utf8'), original);
	assert.equal(await fs.readFile(files[1], 'utf8'), updated);
	report.checks.push('Long Chinese names and directories truncate separately without horizontal overflow. Shift+Tab then Enter opened the full project B path.');
}

async function captureReviewUI() {
	const pane = page.locator('.studio-inspector:visible');
	const task = pane.locator('.studio-inspector-change-task[aria-label="第 1 轮"]');
	const requests = report.requests;
	const resize = async (width, height) => {
		await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(window => window.isVisible()).setContentSize(w, h), [width, height]);
		await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) < 2 && Math.abs(innerHeight - h) < 2, [width, height]);
	};
	report.screenshots = [];
	for (const theme of ['light', 'dark']) {
		if (!await page.locator('.monaco-workbench.studio-' + theme).isVisible()) {
			await page.locator('.studio-theme-button[data-target-theme=' + theme + ']:not([aria-busy=true])').click();
		}
		await page.locator('.monaco-workbench.studio-' + theme).waitFor();
		await page.mouse.move(0, 0);
		for (const [width, height] of [[1250, 800], [600, 440]]) {
			await resize(width, height);
			if (!await pane.isVisible()) { await inspect('变更'); }
			await task.locator('.studio-inspector-change').filter({ hasText: '乙' }).waitFor();
			assert.equal(await pane.locator('.studio-inspector-change').count(), 2);
			if (!reviewBefore) {
				for (const root of ['甲', '乙']) {
					await verifyInspectorChange(pane.locator('.studio-inspector-change').filter({ hasText: root }), root);
				}
			}
			await task.evaluate(el => el.scrollIntoView({ block: 'start' }));
			const name = theme + '-' + width;
			if (!reviewBefore) {
				report.appearance ??= {};
				report.appearance[name] = await reviewAppearance(task, [
					'.studio-inspector-change-task-label', '.studio-inspector-undo-task', '.studio-files-name', '.studio-files-dir',
					'.studio-inspector-change-meta span', '.studio-inspector-link', '.studio-inspector-actions button',
					'.studio-inspector-fragment code', '.studio-inspector-fragment mark',
				]);
				if (width === 1250) {
					report.appearance['reply-' + theme] = await reviewAppearance(thread().locator('.studio-file-changes').last(), [
						'.studio-files-title', '.studio-files-review', '.studio-files-name', '.studio-files-dir',
						'.studio-files-diff .studio-files-added', '.studio-files-diff .studio-files-removed', '.studio-files-compare',
					]);
				}
			}
			await screenshot('review-' + name);
			await pane.screenshot({ path: path.join(evidence, 'inspector-' + name + '.png'), scale: 'css' });
			report.screenshots.push('review-' + name + '.png', 'inspector-' + name + '.png');
		}
		await resize(1250, 800);
	}
	assert.equal(report.requests, requests);
	assert.equal(await fs.readFile(left, 'utf8'), kept);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	report.checks.push('Reviewed both same-name project files in the light and dark inspector at 1250×800 and 600×440 without another model request or edit');
	if (!reviewBefore) {
		report.checks.push('The full removed and added lines fit inside the preview. Only old, new and accepted are marked, including when short lines wrap.');
		await reviewLongPath(pane, resize);
	}
}

async function multiRoot() {
	for (const file of [left, right]) {
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, original);
	}
	await fs.writeFile(workspace, JSON.stringify({ folders }));
	await launch(workspace, 'multi');
	if (undoRetry) { await taskUndo(); return; }
	// Keep the first editor open while the user chooses the second project first.
	await page.evaluate(async file => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService', 'base/common/uri'].map(name => import(base + name + '.js')));
		await WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IEditorService).openEditor({ resource: URI.file(file), options: { pinned: true } }));
	}, left);
	await page.locator('.studio-new-button').click();
	await send(prompt);
	await quickRow('乙/src/parser.ts').waitFor({ timeout: 25000 });
	assert.ok(await quickRow('甲/src/parser.ts').isVisible());
	for (const file of [left, right]) { assert.equal(await fs.readFile(file, 'utf8'), original); }
	if (!reviewUI) { await screenshot('choose-project'); }
	await quickRow('乙/src/parser.ts').click();
	await shown(reply);
	assert.equal(await fs.readFile(left, 'utf8'), original);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	if (!reviewUI) { await fileSummary(); }
	const pane = await inspect('变更');
	await pane.locator('.studio-inspector-change').filter({ hasText: '乙' }).waitFor();
	if (!reviewUI) { await screenshot('review-project'); }
	report.checks.push('Open editor and model path both point to the first root, explicit selection writes only the second');
	await pane.locator('.studio-inspector-close').click();
	await send(keepPrompt);
	await quickRow('甲/src/parser.ts').waitFor({ timeout: 25000 });
	assert.ok(await quickRow('乙/src/parser.ts').isVisible());
	assert.equal(await fs.readFile(left, 'utf8'), original);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	await quickRow('甲/src/parser.ts').click();
	await shown(keepReply);
	assert.equal(await fs.readFile(left, 'utf8'), kept);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	await revealTurn(0);
	const firstReview = thread().locator('.studio-file-changes').filter({ hasText: '乙 / src' }).locator('.studio-files-review');
	await firstReview.focus();
	await page.keyboard.press('Enter');
	const firstTask = page.locator('.studio-inspector-change-task:focus');
	await firstTask.waitFor();
	assert.equal(await firstTask.getAttribute('aria-label'), '第 1 轮');
	assert.match(await firstTask.innerText(), /乙/);
	assert.equal(await firstTask.evaluate(task => getComputedStyle(task).outlineStyle), 'none');
	assert.equal(await firstTask.locator('.studio-inspector-change-task-header').evaluate(header => getComputedStyle(header).outlineStyle), 'solid');
	report.checks.push('Keyboard review from an earlier message focuses its own project and turn');
	if (reviewUI) { await captureReviewUI(); return; }
	await screenshot('summary-review-turn');
	await verifyInspectorChange(firstTask.locator('.studio-inspector-change'), '乙');
	const beforeRestart = await inspect('变更');
	const changeFor = (inspector, name) => inspector.locator('.studio-inspector-change').filter({ hasText: name });
	const leftChange = changeFor(beforeRestart, '甲');
	const requests = report.requests;
	await leftChange.getByRole('button', { name: '保留', exact: true }).click();
	await leftChange.getByText('已保留', { exact: true }).waitFor();
	await changeFor(beforeRestart, '乙').getByRole('button', { name: '撤销', exact: true }).waitFor();
	assert.equal(await beforeRestart.locator('.studio-inspector-change').count(), 2);
	assert.equal(report.requests, requests);
	await screenshot('review-kept');
	report.checks.push('A second chat turn asks again, changes only 甲 and accepts its item while 乙 remains pending');
	await app.close();
	for (const folder of folders) { assert.ok(!await fs.stat(path.join(folder.path, '.ai-studio/diffs.json')).catch(() => undefined)); }
	await launch(workspace, 'multi');
	await page.locator('.studio-session-row').filter({ hasText: prompt }).first().click();
	await verifyRestoredTurns();
	const history = await inspect('变更');
	const accepted = changeFor(history, '甲');
	await accepted.getByText('已保留', { exact: true }).waitFor();
	assert.equal(await history.locator('.studio-inspector-change').count(), 2);
	assert.equal(await accepted.getByRole('button', { name: '撤销', exact: true }).count(), 0);
	assert.equal(await fs.readFile(left, 'utf8'), kept);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	const change = changeFor(history, '乙');
	await change.getByRole('button', { name: '撤销', exact: true }).click();
	await change.getByText('已撤销').waitFor();
	await accepted.getByText('已保留', { exact: true }).waitFor();
	assert.equal(await fs.readFile(left, 'utf8'), kept);
	assert.equal(await fs.readFile(right, 'utf8'), original);
	assert.equal(report.requests, requests);
	await revealTurn(0);
	const reviewed = thread().locator('.studio-file-changes');
	await reviewed.filter({ hasText: '乙 / src' }).locator('.studio-files-title').filter({ hasText: '已撤销 · 1 个文件' }).waitFor();
	await revealTurn(1);
	assert.equal(await reviewed.filter({ hasText: '甲 / src' }).locator('.studio-files-title').innerText(), '已修改 1 个文件');
	await screenshot('review-restarted');
	assert.equal(await history.locator('.studio-inspector-undo-task').count(), 0);
	await history.locator('.studio-inspector-close').click();
	report.checks.push('Private review survives restart, individual undo restores 乙 and preserves the accepted 甲 without a model request');
	await taskUndo();
	if (withDelete) {
		const [a, b] = folders.map(folder => path.join(folder.path, 'src/legacy.ts'));
		await fs.writeFile(a, original);
		const untouched = (await fs.stat(a)).mtimeMs;
		const before = await fs.readFile(b);
		await page.locator('.studio-inspector-close:visible').click();
		await page.locator('.studio-new-button').click();
		const priorRequests = report.requests;
		await send(deletePrompt);
		const repeated = page.locator('.studio-delete-approval:visible, .quick-input-widget:visible');
		const done = thread().getByText(deleteReply, { exact: false }).last();
		await done.or(repeated).first().waitFor({ timeout: 25000 });
		assert.equal(await repeated.count(), 0, 'the project-qualified deletion already names a unique file');
		await done.waitFor();
		assert.equal(report.requests, priorRequests + 2);
		assert.equal(await fs.readFile(a, 'utf8'), original);
		await assert.rejects(fs.stat(b), { code: 'ENOENT' });
		const changes = await inspect('变更');
		const removal = changes.locator('.studio-inspector-change').filter({ hasText: 'legacy.ts' }).filter({ hasText: '乙' });
		await removal.getByRole('button', { name: '撤销', exact: true }).click();
		await removal.getByText('已撤销').waitFor();
		assert.equal(await changes.locator('.studio-inspector-change').count(), 1);
		assert.deepEqual(await fs.readFile(b), before);
		assert.equal(await fs.readFile(a, 'utf8'), original);
		assert.equal((await fs.stat(a)).mtimeMs, untouched);
		assert.equal(report.requests, priorRequests + 2);
		report.checks.push('An explicit project-qualified deletion needs no second prompt and individual undo restores only the named file');
	}
	await app.close();
}

async function singleRoot() {
	// Run after the multi-root storage checks so the single-folder review cannot seed either project.
	singleFolder = true;
	const before = await fs.readFile(right);
	const modified = (await fs.stat(right)).mtimeMs;
	assert.notEqual(await fs.readFile(left, 'utf8'), updated);
	await launch(folders[0].path, 'single');
	const roots = await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }] = await Promise.all(
			['workbench/common/contributions', 'platform/workspace/common/workspace'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IWorkspaceContextService).getWorkspace().folders.map(folder => folder.uri.fsPath));
	});
	assert.equal(roots.length, 1);
	assert.equal(path.relative(folders[0].path, roots[0]), '');
	const requests = report.requests;
	await send(prompt);
	const chooser = page.locator('.quick-input-widget:visible .quick-input-title').filter({ hasText: '选择目标文件' });
	const done = thread().getByText(reply, { exact: false }).last();
	await done.or(chooser).first().waitFor({ timeout: 25000 });
	assert.equal(await chooser.count(), 0, 'a single folder must not ask for a project');
	await done.waitFor();
	assert.equal(report.requests, requests + 2);
	assert.equal(await fs.readFile(left, 'utf8'), updated);
	await page.locator('.monaco-workbench.hc-black').waitFor();
	await page.waitForFunction(() => Math.abs(innerWidth - 625) < 2);
	const summary = thread().locator('.studio-file-changes');
	await summary.locator('.studio-files-diff').click({ trial: true });
	assert.ok(await summary.evaluate(el => [...el.querySelectorAll('button')].every(b => b.scrollWidth <= b.clientWidth + 1)));
	await summary.scrollIntoViewIfNeeded();
	const full = await app.evaluate(async ({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
		return (await win.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64');
	});
	await fs.writeFile(path.join(evidence, 'summary-contrast.png'), Buffer.from(full, 'base64'));
	report.checks.push('High contrast at 200% zoom keeps the changed file and comparison accessible');
	await summary.locator('.studio-files-review').click();
	const pane = page.locator('.studio-inspector:visible');
	await pane.locator('.studio-inspector-change').filter({ hasText: 'parser.ts' }).waitFor();
	assert.equal(await pane.locator('.studio-inspector-change').count(), 1);
	await screenshot('single-root');
	await app.close();
	assert.deepEqual(await fs.readFile(right), before);
	assert.equal((await fs.stat(right)).mtimeMs, modified);
	report.checks.push('Only 甲 open, the same chat instruction writes src/parser.ts without a picker and leaves 乙 bytes and mtime unchanged');
	singleFolder = false;
}

async function taskUndo() {
	const priorRequests = report.requests;
	const changed = [...new Set(undoEdits.map(edit => edit.path))];
	const verifyPaths = message => {
		const normalized = message.replaceAll('\\', '/');
		for (const name of changed) { assert.ok(normalized.includes('乙/' + name), message); }
		assert.ok(!normalized.includes('甲/'), message);
		if (!withDelete) { assert.ok(!normalized.includes('legacy.ts'), message); }
	};
	const extra = path.join(folders[1].path, 'src/generated.ts');
	const legacy = path.join(folders[1].path, 'src/legacy.ts');
	const unrelated = 'export const independent = true;\n';
	const deleted = '// 已移除的旧文件\r\n';
	const savedLater = '// 用户后来保存\n' + updated;
	const draftLater = '// 尚未保存\n' + savedLater;
	await fs.writeFile(left, unrelated);
	await fs.writeFile(legacy, deleted);
	const siblingTime = (await fs.stat(left)).mtimeMs;
	const legacyTime = (await fs.stat(legacy)).mtimeMs;
	const verifyLegacy = async () => {
		if (withDelete) {
			await assert.rejects(fs.stat(legacy), { code: 'ENOENT' });
		} else {
			assert.equal(await fs.readFile(legacy, 'utf8'), deleted);
			assert.equal((await fs.stat(legacy)).mtimeMs, legacyTime);
		}
	};
	await page.locator('.studio-new-button').click();
	await send(undoPrompt);
	await quickRow('乙/src/parser.ts').click();
	await quickRow('乙/src/generated.ts').click();
	if (withDelete) {
		const approval = page.locator('.studio-delete-approval:visible');
		await approval.waitFor();
		assert.equal(await approval.locator('.studio-delete-path').textContent(), workbenchFsPath(legacy));
		await approval.locator('.studio-delete-confirm').click();
	}
	await shown(undoReply);
	assert.equal(report.requests, priorRequests + 2);
	assert.equal(await fs.readFile(right, 'utf8'), updated);
	assert.equal(await fs.readFile(extra, 'utf8'), 'generated');
	await verifyLegacy();
	const summary = thread().locator('.studio-file-changes');
	await summary.locator('.studio-files-all').waitFor();
	if (withDelete) { await summary.getByRole('button', { name: '查看已删除文件 乙 / src / legacy.ts 的对比', exact: true }).waitFor(); }
	assert.equal(await summary.locator('.studio-files-row').count(), changed.length);
	assert.deepEqual(await summary.locator('.studio-files-kind').allInnerTexts(), withDelete ? ['已修改', '已新增', '已删除'] : ['已修改', '已新增']);
	assert.deepEqual(await summary.locator('.studio-files-dir').allInnerTexts(), changed.map(() => '乙 / src'));
	await page.mouse.move(0, 0);
	const checkColumns = async () => {
		for (const selector of ['.studio-files-added', '.studio-files-removed', '.studio-files-compare']) {
			const edges = await summary.locator('.studio-files-body ' + selector).evaluateAll(items => items.map(item => item.getBoundingClientRect().right));
			if (edges.length > 1) { assert.ok(Math.max(...edges) - Math.min(...edges) < 1, selector + ' should align across different change types'); }
		}
	};
	await checkColumns();
	await summary.screenshot({ path: path.join(evidence, 'summary-multiple.png') });
	// The desktop window minimum is wider than the embedded chat can be.
	// Constrain this real response in-place to exercise both container layouts.
	const toggle = summary.locator('.studio-files-toggle');
	const checkBounds = async () => assert.ok(await summary.evaluate(el =>
		[el, ...el.querySelectorAll('button, .studio-files-heading, .studio-files-row, .studio-files-title, .studio-files-kind')].every(item =>
			item.scrollWidth <= item.clientWidth + 1)));
	try {
		for (const width of [331, 308, 204]) {
			await summary.evaluate((el, px) => el.style.maxWidth = px + 'px', width);
			assert.equal(Math.round((await summary.boundingBox()).width), width);
			await checkBounds();
			if (width === 331) { await checkColumns(); }
			assert.equal(await summary.locator('.studio-files-diff .studio-files-compare:visible').count(), changed.length);
			assert.ok(await summary.locator('.studio-files-diff').evaluateAll(buttons => buttons.every(button => {
				const rect = button.getBoundingClientRect();
				return rect.width >= 36 && rect.height >= 36 && rect.height <= button.parentElement.clientHeight;
			})));
			await summary.screenshot({ path: path.join(evidence, 'summary-' + width + '.png') });
		}
		await toggle.press('Enter');
		await summary.locator('.studio-files-body').waitFor({ state: 'hidden' });
		await checkBounds();
		assert.deepEqual(await toggle.locator('.studio-files-total span').allInnerTexts(), ['+2', withDelete ? '−2' : '−1']);
		await summary.screenshot({ path: path.join(evidence, 'summary-collapsed.png') });
		await toggle.press('Space');
	} finally {
		await summary.evaluate(el => el.style.removeProperty('max-width'));
	}
	await summary.locator('.studio-files-body').waitFor();
	report.checks.push('Mixed changes separate paths from status at 308 and 204 px, with net line totals on collapse');
	await summary.locator('.studio-files-all').click();
	await page.locator('.monaco-diff-editor:visible').first().waitFor();
	const pairs = await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IEditorService).activeEditor.initialResources.map(entry => [entry.originalUri.scheme, entry.modifiedUri.scheme]));
	});
	assert.deepEqual(pairs, Array(undoEdits.length).fill(['ai-studio-change', 'ai-studio-change']));
	report.checks.push(`A mixed change list groups ${changed.length} files, showing all ${undoEdits.length} recorded operations in the comparison editor`);
	await fs.appendFile(extra, '\n// 后续补充');
	const duringUndo = '// 撤销期间的新编辑\n' + draftLater;
	const editor = await page.evaluateHandle(async ({ file, extra, savedLater, draftLater, duringUndo }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { ITextFileService }, { IEditorService }, { URI }, { IStudioFileEdits }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/textfile/common/textfiles', 'workbench/services/editor/common/editorService', 'base/common/uri', 'platform/ai/browser/studioFileEdits'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(async a => {
			const text = a.get(ITextFileService);
			const editors = a.get(IEditorService);
			const edits = a.get(IStudioFileEdits);
			const resource = URI.file(file);
			await editors.openEditor({ resource, options: { pinned: true } });
			const model = text.files.get(resource).textEditorModel;
			const update = value => {
				model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: value }], () => null);
				model.pushStackElement();
			};
			update(savedLater);
			await text.save(resource);
			update(draftLater);
			const restore = edits.restoreTaskFile;
			// The delayed service caches a bound method on its proxy. Assignment
			// alone would leave that cached function unchanged.
			const replace = value => {
				Object.defineProperty(edits, 'restoreTaskFile', { configurable: true, writable: true, value });
				if (edits.restoreTaskFile !== value) { throw new Error('Cannot replace the isolated editor fixture'); }
			};
			const reset = () => { if (edits.restoreTaskFile !== restore) { replace(restore); } };
			// Only in this isolated test window. Insert a real editor change between
			// disk and editor restoration, and inject a failed close for the new file.
			const interrupt = () => {
				replace((uri, aliases, disk, original, apply) => restore.call(edits, uri, aliases, disk, original, async () => {
					await apply();
					if (uri.fsPath === resource.fsPath) { update(duringUndo); }
					if (uri.fsPath === URI.file(extra).fsPath) { throw new Error('模拟关闭编辑器失败'); }
				}));
			};
			return {
				native: edits.useNative,
				state: () => ({ value: model.getValue(), dirty: text.isDirty(resource) }), interrupt, reset,
				discard: () => { reset(); return text.revert(resource); },
			};
		});
	}, { file: right, extra, savedLater, draftLater, duringUndo });
	try {
		const state = () => editor.evaluate(d => d.state());
		const native = await editor.evaluate(d => d.native);
		assert.equal(native, supportsDelete);
		assert.deepEqual(await state(), { value: draftLater, dirty: true });
		await page.locator('.studio-session-row').filter({ hasText: '整理解析器' }).first().click();
		const pane = await inspect('变更');
		const undo = pane.locator('button.studio-inspector-undo-task:enabled');
		await undo.click();
		const dialog = page.locator('.monaco-dialog-box:visible');
		await dialog.waitFor();
		const warning = await dialog.innerText();
		assert.ok(warning.includes('对 ' + changed.length + ' 个文件'));
		verifyPaths(warning);
		assert.equal(await dialog.locator(':focus').innerText(), '取消');
		assert.match(warning, /已保存和未保存/);
		await screenshot('undo-warning');
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(await fs.readFile(right, 'utf8'), savedLater);
		assert.deepEqual(await state(), { value: draftLater, dirty: true });
		assert.equal(await fs.readFile(extra, 'utf8'), 'generated\n// 后续补充');
		await verifyLegacy();
		report.checks.push('Cancel whole-task undo keeps the later saved file, draft and generated file');
		if (undoRetry) {
			await editor.evaluate(d => d.interrupt());
			await undo.click();
			await dialog.getByText('覆盖并撤销', { exact: true }).click();
			await dialog.getByText('部分结果仍需核对', { exact: true }).waitFor();
			await editor.evaluate(d => d.reset());
			const partial = await dialog.innerText();
			assert.ok(partial.includes('磁盘已还原') && partial.includes('文件已移除') && partial.includes('继续撤销'));
			assert.ok(!partial.includes(tmp));
			verifyPaths(partial);
			assert.ok(partial.includes('模拟关闭编辑器失败'));
			if (withDelete) { assert.match(partial, /已恢复\s+乙[\\/]src[\\/]legacy.ts/); }
			await screenshot('undo-interrupted');
			await dialog.getByText('好', { exact: true }).click();
			await dialog.waitFor({ state: 'hidden' });
			assert.deepEqual(await state(), { value: duringUndo, dirty: true });
			assert.equal(await fs.readFile(right, 'utf8'), original);
			await assert.rejects(fs.stat(extra), { code: 'ENOENT' });
			if (withDelete) { assert.equal(await fs.readFile(legacy, 'utf8'), deleted); }
			const mtime = (await fs.stat(right)).mtimeMs;
			await pane.getByRole('button', { name: '继续撤销', exact: true }).waitFor();
			await pane.getByText('2 个文件待恢复编辑器状态', { exact: true }).waitFor();
			const metric = pane.getByRole('button', { name: '变更，2 个文件待恢复编辑器状态', exact: true });
			assert.equal(await metric.locator('strong').innerText(), '2');
			assert.equal(await pane.getByText('待恢复编辑器', { exact: true }).count(), undoEdits.length - Number(withDelete));
			assert.equal(await pane.locator('.studio-inspector-actions').count(), 0);
			await screenshot('undo-pending-editors');
			await undo.click();
			await dialog.getByText('继续恢复 2 个文件的编辑器状态？', { exact: true }).waitFor();
			const retry = await dialog.innerText();
			assert.ok(retry.includes('不会再次写入磁盘') && retry.includes('parser.ts') && retry.includes('generated.ts') && !retry.includes('legacy.ts'));
			assert.equal(await dialog.locator(':focus').innerText(), '取消');
			await screenshot('undo-retry');
			await page.keyboard.press('Escape');
			await dialog.waitFor({ state: 'hidden' });
			assert.deepEqual(await state(), { value: duringUndo, dirty: true });
			report.retry = { mtime, fault: 'Edit during reload, simulated close failure after removal' };
		}
		await undo.click();
		await dialog.getByText(undoRetry ? '覆盖并恢复编辑器' : '覆盖并撤销', { exact: true }).click();
		await dialog.getByText('本次任务已撤销', { exact: true }).waitFor();
		if (undoRetry) {
			const details = await dialog.innerText();
			assert.ok(details.includes('parser.ts') && details.includes('generated.ts') && !details.includes('legacy.ts'));
			assert.equal((await fs.stat(right)).mtimeMs, report.retry.mtime);
			report.checks.push('An intervening draft and failed close required a second confirmation. Cancel retained the draft. Retry finished the two pending editors without rewriting disk.');
		} else { verifyPaths(await dialog.innerText()); }
		await screenshot('undo-result');
		await dialog.getByText('好', { exact: true }).click();
		await pane.locator('.studio-inspector-undo-task').waitFor({ state: 'hidden' });
		assert.equal(await pane.locator('.studio-inspector-reviewed').filter({ hasText: '已撤销' }).count(), undoEdits.length);
		assert.deepEqual(await state(), { value: original, dirty: false });
		assert.equal(await fs.readFile(right, 'utf8'), original);
		assert.equal(await fs.readFile(left, 'utf8'), unrelated);
		assert.equal((await fs.stat(left)).mtimeMs, siblingTime);
		if (withDelete) { assert.equal(await fs.readFile(legacy, 'utf8'), deleted); }
		else { await verifyLegacy(); }
		await assert.rejects(fs.stat(extra), { code: 'ENOENT' });
		assert.equal(report.requests, priorRequests + 2);
		report.taskUndo = {
			native, files: changed.length, operations: undoEdits.length,
			deleteFile: withDelete ? 'restored' : supportsDelete ? 'not-requested' : 'unavailable',
		};
		report.checks.push('Whole-task undo restores the first version, clears later dirty edits, removes the created file and leaves the sibling root untouched'
			+ (withDelete ? ', restoring the deleted file byte for byte' : ', with no deletion of an existing file'));
	} finally {
		await editor.evaluate(d => d.discard()).catch(() => {});
		await editor.dispose();
	}
}

async function attributionRecord(callId) {
	return thread().evaluate(async (container, callId) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IDiffStore }, { IAIAgentService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/aiDiffApply/browser/diffStore',
				'platform/ai/browser/aiAgentService'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const model = a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)).viewModel.model;
			const session = model.sessionResource.toString();
			const requests = model.getRequests();
			const agent = a.get(IAIAgentService);
			if (requests.length !== 1 || agent.sessionId !== session) { throw new Error('Unexpected active task'); }
			const store = a.get(IDiffStore);
			const current = entry => entry.sessionId === session && entry.chatMessageId === requests[0].id;
			const groups = store.groups.filter(current);
			const task = store.taskHistory.describe(session, requests[0].id);
			const results = agent.steps.filter(step => step.type === 'tool_result' && step.toolCallId === callId && step.toolName === 'run_command');
			if (results.length !== 1) { throw new Error('Expected one terminal command result'); }
			// Only the post-dispatch, nonzero stdout-capture branch emits this receipt.
			// Reject the runner's -1 sentinel, empty stdout and failures before launch.
			const exit = /^命令未成功完成，未保存标准输出（退出码 ([1-9]\d*)）。$/.exec(results[0].content);
			const checks = agent.lastResult && agent.lastChecks?.rows(agent.lastResult, groups);
			return {
				checks: checks?.map(row => [row.check.kind, row.check.exitCode, row.changes.filter(change => change.target).length]),
				outcome: results[0].outcome, code: results[0].code,
				exitCode: exit ? Number(exit[1]) : undefined,
				files: task?.files.map(file => file.filePath) ?? [], unverified: task?.unverified ?? [],
				notices: store.taskHistory.listUnverified().filter(current).length,
				changes: groups.flatMap(group => group.hunks.map(h => [h.filePath, h.origin ?? 'tool', h.status])),
			};
		});
	}, callId);
}

async function verifyOutputTarget(card, target) {
	// A wrapped path can have a visible first line and a clipped filename.
	// Check each text fragment against the viewport and every clipping ancestor.
	assert.ok(await card.evaluate((el, target) => {
		const code = [...el.querySelectorAll('.disclaimer code')].find(item => item.textContent.replaceAll('\u00a0', ' ') === target);
		if (!code || !code.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) { return false; }
		const range = document.createRange();
		range.selectNodeContents(code);
		const lines = [...range.getClientRects()].filter(rect => rect.width && rect.height);
		let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
		for (let node = code.parentElement; node; node = node.parentElement) {
			const style = getComputedStyle(node);
			const bounds = node.getBoundingClientRect();
			if (style.overflowX !== 'visible') {
				left = Math.max(left, bounds.left);
				right = Math.min(right, bounds.right);
			}
			if (style.overflowY !== 'visible') {
				top = Math.max(top, bounds.top);
				bottom = Math.min(bottom, bounds.bottom);
			}
		}
		return lines.length > 0 && lines.every(line => line.left >= left - 1 && line.top >= top - 1 && line.right <= right + 1 && line.bottom <= bottom + 1);
	}, target), 'The full output path must be visible without scrolling the approval');
}

async function approveOutput(card, allow, target) {
	const skip = card.locator('.monaco-button.secondary:visible').filter({ hasText: /^(Skip|跳过)$/ }).first();
	const capture = async name => {
		await page.mouse.move(0, 0);
		await skip.click({ trial: true });
		await allow.click({ trial: true });
		await verifyOutputTarget(card, target);
		const text = (await card.innerText()).replaceAll('\u00a0', ' ');
		for (const label of [command, '标准输出', target, '网络权限', '跳过后']) { assert.ok(text.includes(label)); }
		assert.ok(await card.evaluate(el => {
			const bounds = el.getBoundingClientRect();
			return bounds.left >= 0 && bounds.right <= innerWidth + 1
				&& [el, ...el.querySelectorAll('.disclaimer, .chat-confirmation-widget-buttons, .monaco-button')]
					.every(item => item.scrollWidth <= item.clientWidth + 1);
		}), 'Command approval must fit without horizontal clipping');
		await screenshot(name);
	};
	const light = page.locator('.studio-theme-button[data-target-theme=light]');
	if (await light.isVisible()) { await light.click(); }
	await page.locator('.monaco-workbench.studio-light').waitFor();
	await capture('stdout-approval');
	await page.locator('.studio-theme-button[data-target-theme=dark]:not([aria-busy=true])').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await capture('stdout-approval-dark');
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(600, 720));
	await page.waitForFunction(() => innerWidth <= 601);
	await allow.focus();
	await page.keyboard.press('Tab');
	assert.ok(await skip.evaluate(el => el === document.activeElement));
	await page.keyboard.press('Shift+Tab');
	assert.ok(await allow.evaluate(el => el === document.activeElement));
	await capture('stdout-approval-dark-600');
	assert.ok(await allow.evaluate(el => el === document.activeElement));
	await page.keyboard.press('Enter');
	await card.waitFor({ state: 'hidden' });
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(1250, 800));
	await page.waitForFunction(() => innerWidth >= 1249);
	await light.click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	report.checks.push('Stdout approval in light, dark and 600px layouts, with Tab, Shift+Tab and Enter');
}

async function refusedRedirection() {
	const snapshot = async () => Promise.all(folders.map(async folder => {
		await assert.rejects(fs.lstat(path.join(folder.path, 'refused.txt')), { code: 'ENOENT' });
		const file = path.join(folder.path, output);
		const { dev, ino, mtimeNs } = await fs.stat(file, { bigint: true });
		return { dev, ino, mtimeNs, bytes: await fs.readFile(file) };
	}));
	const before = await snapshot();
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await send(refusedPrompt);
	await quickRow('乙/' + output).waitFor({ timeout: 25000 });
	assert.ok(await quickRow('甲/' + output).isVisible());
	await quickRow('乙/' + output).click();
	const card = thread().locator('.chat-confirmation-widget2:visible');
	const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
	await allow.waitFor();
	const body = (await card.innerText()).replaceAll('\u00a0', ' ');
	assert.ok(body.includes(refusedCommand) && body.includes('替换内容') && body.includes('命令对工作区只读'));
	await verifyOutputTarget(card, workbenchFsPath(path.join(folders[1].path, output)));
	assert.deepEqual(await snapshot(), before);
	await allow.click();
	await shown(replies.refused);
	const record = await attributionRecord('refused');
	assert.deepEqual(await snapshot(), before);
	assert.equal(record.outcome, 'error');
	assert.notEqual(record.code, 'studio.commandNotRun');
	assert.ok(record.exitCode > 0, 'Expected a real nonzero exit from the read-only command');
	assert.deepEqual(record.checks, []);
	assert.deepEqual(record.files, []);
	assert.deepEqual(record.changes, []);
	assert.deepEqual(record.unverified, []);
	assert.equal(record.notices, 0);
	assert.equal(await thread().locator('.studio-file-changes').count(), 0);
	assert.equal(report.requests, 8);
	report.readOnlyCommandExit = record.exitCode;
	report.checks.push('macOS read-only command exits nonzero, creates no redirected file in either root and leaves both output files and review records untouched');
}

async function openAudit() {
	const pane = await inspect('执行记录');
	const button = pane.locator('button.studio-audit-open');
	if (await button.getAttribute('aria-pressed') !== 'true') { await button.press('Enter'); }
	await pane.locator('.studio-inspector-audit').waitFor();
	return pane;
}

async function reviewAudit() {
	const pane = await openAudit();
	const operations = pane.locator('.studio-audit-operation');
	assert.equal(await operations.count(), 4);
	for (const action of ['committed', 'restored']) {
		assert.equal(await operations.locator('[data-action=' + action + ']').count(), 4);
	}
	const command = operations.and(pane.locator('[data-tool=run_command]'));
	await command.locator('summary').press('Space');
	await command.locator('[data-action=approved][data-approval=user]:visible').waitFor();
	await screenshot('audit-restored');
	const scope = pane.locator('.studio-audit-scope .monaco-select-box');
	if (await scope.evaluate(el => el.tagName === 'SELECT')) {
		await scope.selectOption({ index: 1 });
	} else {
		await scope.press('Enter');
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
	}
	await operations.first().filter({ hasText: 'parser.ts' }).waitFor();
	assert.equal(await operations.count(), 2);
	assert.equal(await operations.filter({ hasText: 'parser.ts' }).count(), 2);
	await screenshot('audit-filter');
	await pane.locator('.studio-inspector-close').click();
	report.checks.push('Four committed edits linked to their restores, approved output and file-only audit filter');
}

// Inspect only the disposable profile created by this suite. Do not include
// chat text, raw paths, command arguments or session IDs in the test report.
async function auditSnapshot(action) {
	return thread().evaluate(async (container, [action, marker]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IDiffStore, toolAuditStorageKey }, { IChatService }, { IStorageService }] =
			await Promise.all(['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/aiDiffApply/browser/diffStore',
				'workbench/contrib/chat/common/chatService/chatService', 'platform/storage/common/storage'].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(async a => {
			const model = a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)).viewModel.model;
			const session = model.sessionResource.toString();
			const store = a.get(IDiffStore);
			const storage = a.get(IStorageService);
			const chat = a.get(IChatService);
			const exported = JSON.stringify(model.toExport());
			const operation = store.audit.list(session)[0]?.operation;
			if (action === 'remove') { await chat.removeHistoryEntry(model.sessionResource); }
			if (action === 'clear') { await chat.clearAllHistoryEntries(); }
			const raw = storage.get(toolAuditStorageKey, 1 /* StorageScope.WORKSPACE */) ?? '';
			return {
				events: store.audit.list(session).map(e => e.action), size: store.audit.size,
				storageFailed: store.auditStorageFailed, persisted: !!operation && raw.includes(operation), empty: !raw,
				leaked: raw.includes(marker) || raw.includes(session) || exported.includes(marker) || !!operation && exported.includes(operation),
			};
		});
	}, [action, auditMarker]);
}

async function auditFailure() {
	const before = report.requests;
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await send(auditPrompt);
	const card = thread().locator('.chat-confirmation-widget2:visible');
	await card.getByText(auditMarker, { exact: false }).first().waitFor({ timeout: 25000 });
	await card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first().click();
	await shown(replies.audit);
	assert.equal(report.requests, before + 4);
	const expected = ['requested', 'approved', 'started', 'failed'];
	for (const restart of [false, true]) {
		if (restart) {
			await app.close();
			const logs = path.join(tmp, 'attribution', 'logs');
			const files = (await fs.readdir(logs, { recursive: true })).filter(name => name.endsWith('.log'));
			assert.ok(files.length);
			for (const file of files) {
				assert.ok(!(await fs.readFile(path.join(logs, file))).includes(auditMarker), 'Synthetic marker present in ' + path.basename(file));
			}
			report.logsChecked = files.length;
			await launch(workspace, 'attribution');
			await page.locator('.studio-session-row').filter({ hasText: auditPrompt }).first().click();
			await shown(replies.audit);
		}
		const pane = await openAudit();
		const call = pane.locator('.studio-audit-operation[data-delegated=true][data-action=failed]');
		await call.waitFor();
		assert.equal(await pane.locator('.studio-audit-scope').count(), 0, 'Working directory is not a file target');
		await call.locator('summary').press('Enter');
		await call.locator('[data-action=approved][data-approval=user]:visible').waitFor();
		assert.deepEqual(await call.locator('li').evaluateAll(rows => rows.map(row => row.dataset.action)), expected);
		assert.ok(!(await pane.innerText()).includes(auditMarker));
		const state = await auditSnapshot('read');
		assert.deepEqual(state.events, expected);
		assert.ok(!state.storageFailed && state.persisted && !state.leaked);
		await pane.locator('.studio-inspector-audit').screenshot({ path: path.join(evidence, restart ? 'audit-reopened.png' : 'audit-live.png'), scale: 'css' });
	}
	const single = await auditSnapshot('remove');
	assert.ok(!single.events.length && !single.persisted && single.size > 0 && !single.empty);
	await page.locator('.studio-audit-operation[data-delegated=true][data-action=failed]').waitFor({ state: 'detached' });
	const cleared = await auditSnapshot('clear');
	assert.ok(!cleared.size && cleared.empty);
	await app.close();
	await launch(workspace, 'attribution');
	assert.equal(await page.locator('.studio-session-row').count(), 0);
	const fresh = await auditSnapshot('read');
	assert.ok(!fresh.size && fresh.empty);
	assert.equal(report.requests, before + 4);
	report.checks.push('Approved child command exits 7, survives restart without raw audit data in export, and is removed with session history');
}

async function attribution() {
	const inRoot = (index, file) => path.join(folders[index].path, file);
	const target = file => workbenchFsPath(inRoot(1, file));
	const originals = new Map([[relative, original], [helper, 'export const version = 1;\n'], [output, '保存前的内容\r\n']]);
	const manual = '// 甲项目中独立的手工修改\n';
	const unassigned = inRoot(0, 'unassigned.txt');
	const unknown = '命令可能写入其他文件，无法逐项核实归属。';
	const observation = '命令期间观察到变化，归属待核实 · 甲 / unassigned.txt';
	const observed = (stage, found) => {
		report.commandObservation[stage] = found;
		if (process.platform === 'darwin') { assert.ok(found, 'Missing macOS watcher evidence in ' + stage); }
	};
	for (const folder of folders) {
		await fs.mkdir(path.join(folder.path, 'src'), { recursive: true });
		for (const [file, value] of originals) { await fs.writeFile(path.join(folder.path, file), value, { flag: 'wx' }); }
	}
	await fs.writeFile(workspace, JSON.stringify({ folders }));
	await launch(workspace, 'attribution');
	for (const ordinary of [false, true]) {
		await page.locator('.studio-new-button').click();
		await page.locator('.studio-welcome:visible').waitFor();
		await send(ordinary ? ordinaryPrompt : attributionPrompt);
		const selected = ordinary ? [relative] : [relative, helper, output];
		for (const file of selected) {
			await quickRow('乙/' + file).waitFor({ timeout: 25000 });
			assert.ok(await quickRow('甲/' + file).isVisible());
			assert.equal(await fs.readFile(inRoot(1, file), 'utf8'), originals.get(file));
			await quickRow('乙/' + file).click();
		}
		const card = thread().locator('.chat-confirmation-widget2:visible');
		const allow = card.locator('.monaco-button:visible').filter({ hasText: /^(Allow Once|仅允许一次|允许一次)$/ }).first();
		await allow.waitFor();
		const body = (await card.innerText()).replaceAll('\u00a0', ' ');
		assert.ok(body.includes(ordinary ? ordinaryCommand : command), body);
		assert.ok(body.includes('沙箱') && body.includes('网络权限'));
		await assert.rejects(fs.stat(unassigned), { code: 'ENOENT' });
		if (!ordinary) {
			assert.ok(body.includes('标准输出') && body.includes(target(output)));
			assert.ok(!body.includes(workbenchFsPath(inRoot(0, output))));
			assert.equal(await fs.readFile(right, 'utf8'), intermediate);
			assert.equal(await fs.readFile(inRoot(1, helper), 'utf8'), helperUpdate);
			assert.equal(await fs.readFile(inRoot(1, output), 'utf8'), originals.get(output));
			assert.equal(await fs.readFile(left, 'utf8'), original);
			// While approval is pending, change the same relative path in 甲.
			// The model supplied 甲 twice, but the first explicit choice must win.
			await fs.writeFile(left, manual);
		}
		const manualTime = (await fs.stat(left, { bigint: true })).mtimeNs;
		if (ordinary) { await allow.click(); }
		else { await approveOutput(card, allow, target(output)); }
		await shown(ordinary ? replies.ordinary : replies.main);
		const summary = thread().locator('.studio-file-changes');
		await summary.locator('.studio-files-body').waitFor();
		const record = await attributionRecord(ordinary ? 'ordinary' : 'output');
		if (record.outcome === 'error' && record.code === 'studio.commandNotRun') {
			assert.equal(await fs.readFile(inRoot(1, output), 'utf8'), originals.get(output));
			await assert.rejects(fs.stat(unassigned), { code: 'ENOENT' });
			assert.ok(!record.changes.some(([, origin]) => origin === 'command'));
			report.status = 'blocked';
			report.reason = 'studio.commandNotRun';
			throw new Error('Real sandbox unavailable. Command not run, attribution not verified.');
		}
		assert.equal(record.outcome, 'success');
		assert.deepEqual(record.checks, ordinary ? [['command', 0, 1]] : []);
		const expected = [[target(relative), 'tool', 'applied']];
		if (!ordinary) { expected.push([target(helper), 'delegate', 'applied'], [target(output), 'command', 'applied'], [target(relative), 'tool', 'applied']); }
		assert.deepEqual(record.changes, expected);
		assert.deepEqual(record.files.sort(), selected.map(target).sort());
		if (ordinary) {
			assert.equal(record.unverified[0], unknown);
			const observations = record.unverified.slice(1);
			report.commandObservation = { count: observations.length };
			if (process.platform === 'darwin') { assert.ok(observations.length <= 12); }
			observed('recorded', observations.includes(observation));
		} else { assert.deepEqual(record.unverified, []); }
		assert.equal(await fs.readFile(right, 'utf8'), updated);
		assert.equal(await fs.readFile(left, 'utf8'), manual);
		assert.equal(await summary.locator('.studio-files-toggle').innerText(), '已修改 ' + selected.length + ' 个文件');
		assert.deepEqual((await summary.locator('.studio-files-file').evaluateAll(nodes => nodes.map(node => node.title))).sort(), selected.map(target).sort());
		const unassignedBytes = ordinary ? await fs.readFile(unassigned) : undefined;
		const unassignedTime = ordinary ? (await fs.stat(unassigned, { bigint: true })).mtimeNs : undefined;
		if (ordinary) {
			const text = unassignedBytes.toString(unassignedBytes.readUInt16LE(0) === 0xfeff ? 'utf16le' : 'utf8');
			assert.match(text, /^\uFEFF?studio-unscoped\r?\n$/);
		} else {
			assert.equal(await fs.readFile(inRoot(1, helper), 'utf8'), helperUpdate);
			assert.equal(await fs.readFile(inRoot(1, output), 'utf8'), 'studio-result' + (process.platform === 'win32' ? '\r\n' : '\n'));
		}
		await summary.locator('.studio-files-review').click();
		const pane = page.locator('.studio-inspector:visible');
		const task = pane.locator('.studio-inspector-change-task');
		const notice = task.locator('.studio-inspector-unverified');
		const undo = task.locator('.studio-inspector-undo-task:enabled');
		await undo.waitFor();
		assert.equal(await task.count(), 1);
		assert.equal(await task.locator('.studio-inspector-change').count(), expected.length);
		if (ordinary) {
			await notice.getByText(unknown, { exact: true }).waitFor();
		} else {
			for (const [file, origin] of [[helper, '子任务'], [output, '命令输出']]) {
				await task.locator('.studio-inspector-change').filter({ hasText: path.basename(file) }).filter({ hasText: origin }).waitFor();
			}
			await screenshot('grouped-origins');
		}
		await undo.click();
		const dialog = page.locator('.monaco-dialog-box:visible');
		await dialog.getByText('覆盖并撤销', { exact: true }).waitFor();
		const warning = (await dialog.innerText()).replaceAll('\\', '/');
		for (const file of selected) { assert.ok(warning.includes('乙/' + file)); }
		assert.ok(!warning.includes('甲/'));
		assert.equal(warning.includes(unknown), ordinary);
		if (ordinary) { observed('confirmation', warning.includes(observation)); }
		await dialog.getByText('覆盖并撤销', { exact: true }).click();
		await dialog.getByText(ordinary ? '部分结果仍需核对' : '本次任务已撤销', { exact: true }).waitFor();
		const result = await dialog.innerText();
		assert.equal(result.includes(unknown), ordinary);
		if (ordinary) { observed('result', result.includes(observation)); }
		await screenshot(ordinary ? 'unverified-command' : 'restored-origins');
		await dialog.getByText('好', { exact: true }).click();
		await undo.waitFor({ state: 'hidden' });
		for (const [file, before] of originals) {
			assert.equal(await fs.readFile(inRoot(1, file), 'utf8'), before);
			assert.equal(await fs.readFile(inRoot(0, file), 'utf8'), file === relative ? manual : before);
		}
		assert.equal((await fs.stat(left, { bigint: true })).mtimeNs, manualTime);
		if (ordinary) {
			assert.deepEqual(await fs.readFile(unassigned), unassignedBytes);
			assert.equal((await fs.stat(unassigned, { bigint: true })).mtimeNs, unassignedTime);
			await notice.getByText('已恢复 1 个文件，仍需核实', { exact: true }).waitFor();
			await notice.getByText(unknown, { exact: true }).waitFor();
			const details = notice.locator('details');
			if (await details.isVisible() && !await details.evaluate(el => el.open)) {
				await details.locator('summary').press('Enter');
				await details.locator('p:visible').first().waitFor();
			}
			const entry = notice.getByText(observation, { exact: true });
			observed('inspector', await entry.isVisible());
			if (report.commandObservation.inspector) { await entry.scrollIntoViewIfNeeded(); }
			await screenshot('unverified-details');
		}
		assert.equal(report.requests, ordinary ? 6 : 4);
		report.checks.push(ordinary
			? 'Unverified shell write stays on disk after partial undo of the known edit'
			: 'One task groups four edits from the main tool, child and approved stdout capture, restoring all three selected files and preserving the sibling edit');
		await pane.locator('.studio-inspector-close').click();
		if (!ordinary) { await reviewAudit(); }
	}
	if (process.platform === 'darwin') { await refusedRedirection(); }
	await auditFailure();
}

// Keep the real editor active while submitting to the side-by-side chat.
// The composer's own acceptInput would move focus back to the chat editor.
async function sendWithActiveEditor(file, prompt, column, length) {
	return thread().evaluate(async (container, [target, query, startColumn, length]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { IChatService }, { IEditorService, SIDE_GROUP }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/chatService/chatService',
			'workbench/services/editor/common/editorService', 'base/common/uri',
		].map(name => import(base + name + '.js')));
		const { widget, chat, editors } = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => ({
			widget: a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)),
			chat: a.get(IChatService), editors: a.get(IEditorService),
		}));
		const session = widget.viewModel.sessionResource;
		const selection = { startLineNumber: 2, startColumn, endLineNumber: 2, endColumn: startColumn + length };
		const pane = await editors.openEditor({ resource: URI.file(target), options: { pinned: true, selection } }, SIDE_GROUP);
		try {
			const editor = editors.activeTextEditorControl;
			const actual = editor?.getSelection();
			if (!pane || !actual || !actual.equalsRange(selection) || editor.getModel().getValueInRange(actual).length !== length) {
				throw new Error('The active editor range does not match the fixture');
			}
			const sent = await chat.sendRequest(session, query, {
				userSelectedModelId: widget.input.currentLanguageModel, location: widget.location,
				modeInfo: widget.input.currentModeInfo, ...widget.getModeRequestOptions(),
			});
			if (sent.kind !== 'sent') { throw new Error('Expected the active editor request to start'); }
			await sent.data.responseCompletePromise;
			if (!length) {
				const requests = widget.viewModel.model.getRequests();
				const request = requests.at(-1);
				const record = request.response.result.metadata.studioInput;
				const source = record.sources.findIndex(item => item.kind === 'editor');
				const entry = record.gitContext.versions.find(item => item.source === source);
				const attempt = record.attempts.find(item => item.sequence === record.gitContext.attempt);
				const rules = record.localRules;
				const emptyScopes = new Set();
				const originallyEmpty = requests.slice(0, -1).map(previous => {
					const input = previous.response.result.metadata.studioInput;
					const empty = input.localRules;
					const tracked = input.sources.find(item => item.kind === 'rules' && item.document !== undefined);
					if (!empty || empty.v !== 2 || empty.attempt !== input.question.attempt || !Number.isSafeInteger(empty.root)
						|| empty.root !== tracked?.root || !Array.isArray(empty.versions) || empty.versions.length
						|| !/^[a-f0-9]{64}$/.test(empty.scope) || emptyScopes.has(empty.scope)) { return false; }
					emptyScopes.add(empty.scope);
					return !/10-first|20-second|FIXTURE_|file:\/\//.test(JSON.stringify(empty));
				});
				return {
					originallyEmpty,
					questionMatches: request.message.text === query && record.question.attempt === record.gitContext.attempt,
					treatment: [record.sources[source].treatment, attempt.scope.sources[source]],
					keys: Object.keys(entry.query).sort(), cursor: entry.query.cursor,
					scoped: rules.v === 1 && rules.attempt === record.question.attempt && /^[a-f0-9]{64}$/.test(rules.scope),
					rules: rules.versions.map(({ source, version }) => {
						const item = record.sources[source];
						const path = request.response.usedContext.documents[item.document].uri.path;
						return [path.split('/').at(-1), item.kind, item.treatment, attempt.scope.sources[source], /^[a-f0-9]{64}$/.test(version)];
					}),
					disclosed: /main\.ts|10-first|20-second|FIXTURE_|OUTSIDE:|选Z|UNSENT_EDITOR|file:\/\/|"binding"/.test(JSON.stringify(record)),
				};
			}
		} finally {
			if (pane) { await pane.group.closeEditor(pane.input); }
		}
	}, [file, prompt, column, length]);
}

async function branches() {
	await fs.mkdir(repo);
	const git = (args, input) => execFileSync('/usr/bin/git', args, { cwd: repo, input, encoding: 'utf8', timeout: 5000,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_DIR: path.join(repo, '.git'), GIT_WORK_TREE: repo,
			GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
	git(['init', '--quiet', '--template=', '--initial-branch=main']);
	const committedText = 'original';
	const blob = git(['hash-object', '-w', '--stdin'], committedText);
	const tree = git(['mktree'], '100644 blob ' + blob + '\tmain.ts\n');
	const head = git(['commit-tree', tree], 'fixture\n');
	git(['update-ref', 'refs/heads/main', head]);
	git(['read-tree', head]);
	const stagedBlob = git(['hash-object', '-w', '--stdin'], 'staged');
	const stagedTree = git(['mktree'], '100644 blob ' + stagedBlob + '\tmain.ts\n');
	git(['read-tree', stagedTree]);
	const index = await fs.readFile(path.join(repo, '.git/index'));
	const file = path.join(repo, 'main.ts');
	await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT');
	const before = git(['worktree', 'list', '--porcelain']);
	await launch(repo, 'git');
	const inspectFixture = checkScope => page.evaluate(async checkScope => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }] = await Promise.all(
			['workbench/common/contributions', 'platform/workspace/common/workspace'].map(name => import(base + name + '.js')));
		const workspace = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IWorkspaceContextService).getWorkspace());
		const read = (suffix, expected, inspect, queries = []) => globalThis.vscode.ipcRenderer.invoke('vscode:ai-studio:gitBaseline', crypto.randomUUID(), workspace.id,
			workspace.folders[0].uri.toString() + suffix, queries, expected, inspect);
		const { baseline } = await read('');
		if (!baseline.ok) { throw new Error('Cannot observe fixture'); }
		const inspected = await read('', baseline.repository, baseline, [{ file: 'a'.repeat(64) }]);
		if (!inspected.baseline.ok || inspected.contents?.files !== 1 || inspected.matches?.length !== 1 || inspected.matches[0] !== null) {
			throw new Error('Expected disk counts and a missing input in the same reply');
		}
		const denied = checkScope ? [
			await read('/other'), await read('', 'not-a-repository'), await read('', '0'.repeat(64)),
			await read('', baseline.repository, { ...baseline, path: 'main.ts' }),
			await read('', baseline.repository, { ...baseline, sourceIdentity: undefined }),
			await read('', baseline.repository, baseline, [{ file: 'a'.repeat(64), path: 'main.ts' }]),
			await read('', baseline.repository, { ...baseline, fingerprint: 'a'.repeat(64) }),
		] : [];
		return { changed: baseline.changed, contents: inspected.contents, denied };
	}, checkScope);
	const { changed: initialChanges, contents, denied } = await inspectFixture(true);
	assert.deepEqual(denied, ['scope', 'scope', 'repositoryMismatch', 'scope', 'scope', 'scope', 'changed'].map(reason => ({ baseline: { ok: false, reason }, matches: [] })));
	assert.equal(initialChanges, 1);
	assert.deepEqual(contents, {
		files: 1, bytes: 23, modified: 1, modeOnly: 0, deleted: 0,
		staged: { added: 0, modified: 1, modeOnly: 0, deleted: 0 }, both: 1, reverted: 0,
	});
	// A saved version identical to HEAD still differs from the staged version.
	// Capture a fresh start through the same renderer, before any model call.
	const initialRequests = report.requests;
	try {
		await fs.writeFile(file, committedText);
		const restored = await inspectFixture(false);
		assert.equal(restored.changed, 0);
		assert.deepEqual(restored.contents, { ...contents, bytes: 8, reverted: 1 });
		assert.equal(await fs.readFile(file, 'utf8'), committedText);
		assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
		assert.equal(git(['worktree', 'list', '--porcelain']), before);
		assert.equal(report.requests, initialRequests);
	} finally {
		await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT');
	}
	report.checks.push('Git IPC reports both changes on one path even when the saved file matches HEAD and the net change is zero');
	await send(first);
	await shown(firstReply);
	const pane = await inspect('本轮输入');
	const summary = pane.locator('.studio-turn-baseline');
	await summary.waitFor();
	assert.match(await summary.textContent(), new RegExp(head.slice(0, 8) + '.*相对提交改动 1 项'));
	await screenshot('git-start');
	await pane.locator('.studio-inspector-close').click();
	await send(second);
	await shown(secondReply);
	let requests = report.requests;
	// Resolve the original session against the current window, including after restart.
	const parentMenu = async (question = first) => {
		const parent = page.locator('.studio-session-item:not(.studio-session-branch)').filter({ hasText: question }).first();
		if (question !== first) {
			// Reach the actions for an inactive sibling without opening the chat.
			await parent.locator('.studio-session-row').focus();
			await page.keyboard.press('Tab');
			await parent.locator('.studio-session-more:focus').waitFor();
			await page.keyboard.press('Enter');
			return;
		}
		await parent.hover();
		await parent.locator('.studio-session-more').click();
	};
	// Native file watchers can deliver a fixture change just after opening
	// the dialog. Never accept the previous result when that happens.
	const reviewed = async (dialog, question) => {
		// Read the text and all visible states in one renderer turn. A native
		// watch event can invalidate the result between two Playwright calls.
		for (let attempt = 0; attempt < 4; attempt++) {
			await dialog.locator('.studio-start-result:visible, [data-kind="stale"]:visible').waitFor({ timeout: 25000 });
			const snapshot = await dialog.evaluate(el => ({
				stale: !!el.querySelector('[data-kind="stale"]'),
				text: el.innerText,
				markup: el.outerHTML,
				question: el.querySelector('[data-part="question"]')?.innerText,
				inputs: [...el.querySelectorAll('[data-part^="input-"]')].map(row => row.innerText),
				states: Object.fromEntries([...el.querySelectorAll('[data-part][data-state]')]
					.filter(node => node.getClientRects().length > 0)
					.map(node => [node.dataset.part, node.dataset.state])),
				count: el.querySelectorAll('[data-state]').length,
				hasMatches: !!el.querySelector('[data-state="same"]'),
				hasFingerprints: !!el.querySelector('[data-part="saved"], [data-part="identity"]'),
			}));
			if (!snapshot.stale) {
				assert.ok(!snapshot.markup.includes(question), 'The review must not disclose the original question');
				if (snapshot.hasFingerprints) {
					assert.equal(snapshot.states.question, 'same', snapshot.text);
					assert.match(snapshot.question, /本轮提问.*与请求一致/s);
				}
				return snapshot;
			}
			assert.equal(snapshot.count, 0);
			await dialog.getByRole('button', { name: '重新核对' }).press('Enter');
			report.delayedEvents = (report.delayedEvents ?? 0) + 1;
		}
		assert.fail('The review was repeatedly invalidated by workspace changes');
	};
	const compareSaved = async (dialog, image) => {
		const inspect = dialog.locator('.studio-start-inspect');
		const panel = dialog.locator('.studio-start-contents');
		assert.equal(await inspect.getAttribute('aria-expanded'), 'false');
		assert.equal(await panel.textContent(), '');
		await inspect.press('Enter');
		await panel.locator('dl').waitFor({ timeout: 15000 });
		assert.equal(await inspect.getAttribute('aria-expanded'), 'true');
		assert.equal(await dialog.locator('.studio-start-inspect:focus').count(), 1);
		assert.match(await panel.innerText(), /磁盘上有 1 个文件，共 23\s?B/);
		for (const [layer, label] of [['index', '已暂存'], ['disk', '未暂存']]) {
			const row = panel.locator('dl div[data-layer="' + layer + '"]:visible');
			assert.equal((await row.locator('dt').innerText()).trim(), label);
			assert.match((await row.locator('dd').innerText()).trim(), /^修改\s*1$/);
		}
		assert.match(await panel.locator('[data-overlap]:visible').innerText(), /^1\s*个文件暂存后又有改动/);
		assert.equal(await panel.locator('[data-reverted]').count(), 0);
		assert.doesNotMatch(await panel.textContent(), /PRIVATE|staged|original|main\.ts|[0-9a-f]{16,}|file:\/\//i);
		assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
		if (image) { await screenshot(image); }
		assert.equal(report.requests, requests);
	};
	const resize = async (width, height) => {
		await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(window => window.isVisible()).setContentSize(w, h), [width, height]);
		await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) < 2 && Math.abs(innerHeight - h) < 2, [width, height]);
		await page.evaluate(async () => {
			await document.fonts.ready;
			await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
		});
	};
	const inspectNarrow = async (dialog, name) => {
		await resize(600, 440);
		await dialog.locator('.studio-start-inspect:focus').waitFor();
		await screenshot(name);
		assert.ok(await dialog.evaluate(el => el.scrollHeight <= el.clientHeight + 1), 'One-file summary must fit without scrolling');
		assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
		await resize(1250, 800);
	};

	const inspectContrast = async dialog => {
		const settings = await page.evaluateHandle(async () => {
			const base = location.href.split('/out/')[0] + '/out/vs/';
			const [{ WorkbenchContributionsRegistry }, { IConfigurationService, ConfigurationTarget }] = await Promise.all(
				['workbench/common/contributions', 'platform/configuration/common/configuration'].map(name => import(base + name + '.js')));
			const config = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService));
			const theme = 'workbench.colorTheme';
			const original = config.inspect(theme).userLocalValue;
			return async enabled => config.updateValue(theme, enabled ? 'Default High Contrast' : original, ConfigurationTarget.USER_LOCAL);
		});
		const zoom = factor => app.evaluate(({ BrowserWindow }, scale) => BrowserWindow.getAllWindows().find(w => w.isVisible()).webContents.setZoomFactor(scale), factor);
		try {
			await settings.evaluate(set => set(true));
			await page.locator('.monaco-workbench.hc-black').waitFor();
			await zoom(2);
			await page.waitForFunction(() => Math.abs(innerWidth - 625) < 2);
			await dialog.locator('.studio-start-inspect:focus').waitFor();
			assert.ok(await dialog.evaluate(el => el.scrollHeight <= el.clientHeight + 1
				&& el.querySelector('footer').getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom),
				'The short review and footer must be fully visible at 200% zoom');
			assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('button')].every(button => {
				const rect = button.getBoundingClientRect();
				return rect.width > 0 && rect.left >= 0 && rect.top >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth
					&& button.scrollWidth <= button.clientWidth + 1;
			})));
			const full = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows().find(w => w.isVisible()).webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64'));
			await fs.writeFile(path.join(evidence, 'start-review-contents-contrast.png'), Buffer.from(full, 'base64'));
			await page.keyboard.press('Space');
			assert.equal(await dialog.locator('.studio-start-inspect').getAttribute('aria-expanded'), 'false');
		} finally {
			await zoom(1);
			await settings.evaluate(set => set(false));
			await settings.dispose();
			await page.waitForFunction(() => Math.abs(innerWidth - 1250) < 2);
		}
	};
	// Only the in-memory fixture message changes. Restore it in the same
	// synchronous turn as the click, before the desktop could save the session.
	const clickWithChangedQuestion = async (button, question, answer, replacement) => {
		const target = await button.elementHandle();
		return thread().evaluate(async (container, [target, question, replacement, answer]) => {
			const base = location.href.split('/out/')[0] + '/out/vs/';
			const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { ChatRequestTextPart, getPromptText }] = await Promise.all([
				'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/requestParser/chatParserTypes',
			].map(name => import(base + name + '.js')));
			const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
				a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
			const request = widget.viewModel.model.getRequests().find(item => item.message.text === question);
			const original = request.message;
			const [part] = original.parts;
			const record = request.response.result.metadata.studioInput;
			const receipt = record.question;
			if (original.parts.length !== 1 || original.text !== question || part.text !== question || replacement === question
				|| replacement.length !== question.length || !request.response.response.getMarkdown().includes(answer)) {
				throw new Error('Missing the original plain-text question or its answer');
			}
			if (!target.isConnected) { throw new Error('The intended control disappeared'); }
			try {
				request.message = { text: replacement, parts: [new ChatRequestTextPart(part.range, part.editorRange, replacement)] };
				if (getPromptText(request.message).message !== replacement) { throw new Error('The native prompt did not change'); }
				target.click();
			} finally {
				request.message = original;
			}
			const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
			return {
				keys: Object.keys(receipt).sort(), v: receipt.v, validVersion: /^[0-9a-f]{64}$/.test(receipt.version),
				hasText: JSON.stringify(record).includes(question),
				attempt: [attempt?.purpose, attempt?.stage, attempt?.status, attempt?.delegate === undefined],
			};
		}, [target, question, replacement, answer]).finally(() => target.dispose());
	};
	const checkQuestionChange = async (dialog, button) => {
		const changed = first.replace('一', '壹');
		const proof = await clickWithChangedQuestion(button, first, firstReply, changed);
		assert.deepEqual(proof, {
			keys: ['attempt', 'v', 'version'], v: 1, validVersion: true, hasText: false, attempt: ['chat', 'response', 200, true],
		});
		const mismatch = dialog.locator('[data-part="question"][data-state="different"]');
		await mismatch.waitFor();
		assert.match(await mismatch.innerText(), /本轮提问已变化/);
		assert.deepEqual(await dialog.locator('[data-part]').evaluateAll(nodes => nodes.map(node => node.dataset.part)), ['question']);
		assert.equal(await dialog.locator('[data-state="same"], .studio-start-inspect:visible').count(), 0);
		const markup = await dialog.evaluate(el => el.outerHTML);
		assert.ok(!markup.includes(first) && !markup.includes(changed) && !markup.includes(tmp) && !markup.includes(encodeURI(tmp)));
		assert.doesNotMatch(markup, /FIXTURE_PRIVATE_CONTENT|main\.ts|[0-9a-f]{16,}|file:\/\//i);
		await screenshot('start-review-question-changed');
		await dialog.getByRole('button', { name: '重新核对' }).press('Enter');
		const restored = await reviewed(dialog, first);
		assert.equal(restored.states.question, 'same');
		assert.equal(restored.states.saved, 'same');
		assert.ok(await dialog.locator('.studio-start-inspect').isVisible());
		assert.equal(report.requests, requests);
	};
	const reviewStart = async (saved, capture, changes = {}) => {
		const indexBefore = await fs.readFile(path.join(repo, '.git/index'));
		const worktrees = git(['worktree', 'list', '--porcelain']);
		await parentMenu();
		await quickRow('隔离比较').click();
		await quickRow('第 1 轮开始时').click();
		const dialog = page.locator('dialog.studio-start-review:visible');
		const { text, states, markup } = await reviewed(dialog, first);
		assert.match(text, /未创建工作树/);
		assert.doesNotMatch(text, /无法核验实际输入/);
		assert.doesNotMatch(markup, /FIXTURE_PRIVATE_CONTENT|main\.ts|[0-9a-f]{16,}|file:\/\/|\/(?:private\/)?(?:var|tmp|Users|home)\//i);
		assert.ok(!markup.includes(tmp) && !markup.includes(encodeURI(tmp)) && !markup.includes(second));
		for (const [part, status] of Object.entries({ repository: 'same', commit: 'same', index: 'same', identity: 'same', saved, ...changes })) {
			assert.equal(states[part], status, part + ' in ' + text);
		}
		if (capture === 'start-review-excluded') {
			assert.match(text, /无法确认同一起点.*未跟踪文件未纳入。原轮次 0 项，当前 1 项。/s);
			assert.doesNotMatch(text, /untracked\.ts/i);
		}
		if (changes.commit || changes.index) { assert.match(text, /已暂存 1 → 0 项/); }
		if (!capture || capture === 'start-review-same') {
			const theme = capture ? 'light' : 'dark';
			await page.locator('.monaco-workbench.studio-' + theme).waitFor();
			const image = 'start-review-question-' + theme;
			for (const [width, height] of [[1250, 800], [600, 440]]) {
				await resize(width, height);
				assert.ok(await dialog.evaluate(el => {
					const question = el.querySelector('[data-part="question"]');
					const rect = question.getBoundingClientRect();
					const bounds = el.getBoundingClientRect();
					return el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1
						&& question.scrollWidth <= question.clientWidth + 1 && rect.width > 0 && rect.height > 0
						&& rect.left >= bounds.left && rect.right <= bounds.right
						&& rect.top >= el.querySelector('header').getBoundingClientRect().bottom
						&& rect.bottom <= el.querySelector('dl').getBoundingClientRect().top
						&& el.querySelector('footer').getBoundingClientRect().bottom <= bounds.bottom && bounds.bottom <= innerHeight;
				}), 'The question status, starting conditions and controls should fit without scrolling at ' + width);
				await screenshot(image + (width === 600 ? '-600' : ''));
			}
			await resize(1250, 800);
			if (capture) {
				await checkQuestionChange(dialog, dialog.locator('.studio-start-refresh'));
				await checkQuestionChange(dialog, dialog.locator('.studio-start-inspect'));
			}
			await compareSaved(dialog);
			await dialog.locator('.studio-start-inspect').press('Space');
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.equal(await dialog.locator('.studio-start-inspect').getAttribute('aria-expanded'), 'false');
		} else {
			assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), 0);
		}
		if (capture) { await screenshot(capture); }
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		if (!capture || capture === 'start-review-same') {
			const original = await revealTurn(0);
			assert.deepEqual(original.questions, [first, second]);
			assert.ok(original.answer.includes(firstReply));
			await shown(firstReply);
		}
		assert.equal(report.requests, requests);
		assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), indexBefore);
		assert.equal(git(['worktree', 'list', '--porcelain']), worktrees);
	};
	const reviewHistory = async theme => {
		await parentMenu();
		await quickRow('隔离比较').click();
		await quickRow('第 2 轮开始时').click();
		const dialog = page.locator('dialog.studio-start-review:visible');
		const { text, states, markup } = await reviewed(dialog, second);
		assert.equal(states.history, 'same', text);
		assert.match(text, /历史问答.*当时发送 1 轮.*一致/s);
		assert.ok(![first, firstReply, secondReply].some(value => markup.includes(value)));
		assert.doesNotMatch(markup, /[a-f0-9]{40,}|historyInput|private-id/);
		for (const [width, height] of [[1250, 800], [600, 440]]) {
			await resize(width, height);
			const row = dialog.locator('[data-part="history"][data-state="same"]');
			await row.scrollIntoViewIfNeeded();
			assert.ok(await row.evaluate(el => {
				const bounds = el.closest('dialog').getBoundingClientRect();
				const rect = el.getBoundingClientRect();
				return rect.width > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom && el.scrollWidth <= el.clientWidth + 1;
			}));
			await screenshot('start-review-history-' + theme + '-' + width);
		}
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		await resize(1250, 800);
		assert.equal(report.requests, requests);
	};
	await reviewStart('same', 'start-review-same');
	await reviewHistory('light');
	// Restore copies through the workbench's real deserializer, without changing
	// the original session or registering another live session with its ID.
	const interrupted = await thread().evaluateHandle(async container => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { ChatModel }, { ResponseModelState }, { DisposableStore },
			{ readInputRecord }, { checkQuestion }, { showStartReview }] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/model/chatModel',
			'workbench/contrib/chat/common/chatService/chatService', 'base/common/lifecycle', 'platform/ai/common/inputRecord',
			'workbench/contrib/aiChat/browser/studioQuestion', 'workbench/contrib/aiChat/browser/studioStartReview',
		].map(name => import(base + name + '.js')));
		const services = WorkbenchContributionsRegistry.INSTANCE.instantiationService;
		const original = services.invokeFunction(a => a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode))).viewModel.model;
		const saved = JSON.stringify(original.toJSON());
		const lifetime = new DisposableStore();
		const states = [];
		try {
			for (const state of [ResponseModelState.Complete, ResponseModelState.NeedsInput, ResponseModelState.Pending]) {
				const value = JSON.parse(saved);
				value.requests[0].modelState.value = state;
				const copy = lifetime.add(services.createInstance(ChatModel, { value }, {
					initialLocation: value.initialLocation, canUseTools: false, disableBackgroundKeepAlive: true,
				}));
				const turn = copy.getRequests()[0];
				const record = readInputRecord(turn.response.result.metadata.studioInput, copy.sessionResource.toString(), turn.id);
				if (!record?.question || record.cancelled) { throw new Error('Expected the same successful submission record'); }
				const verify = await checkQuestion(turn, record);
				states.push([turn.response.isCanceled, verify?.()]);
				if (state === ResponseModelState.Pending) {
					const panel = lifetime.add(new DisposableStore());
					const finished = services.invokeFunction(showStartReview, copy, { id: turn.id, turn: 1 }, panel);
					return { states, close: () => { lifetime.dispose(); return finished; } };
				}
			}
		} catch (error) { lifetime.dispose(); throw error; }
	});
	try {
		assert.deepEqual(await interrupted.evaluate(handle => handle.states), [[false, 'same'], [true, 'unknown'], [true, 'unknown']]);
		const dialog = page.locator('dialog.studio-start-review:visible');
		await dialog.getByText('本轮回答已中断', { exact: false }).waitFor();
		assert.equal(await dialog.locator('[data-state="same"], .studio-start-inspect:visible').count(), 0);
		await screenshot('start-review-question-interrupted');
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
	} finally {
		try { await interrupted.evaluate(handle => handle.close()); }
		finally { await interrupted.dispose(); }
	}
	await shown(firstReply);
	assert.equal(report.requests, requests);
	report.checks.push('Deserialized pending and needs-input copies are cancelled even with a successful HTTP record. Only the complete copy matches the original question');
	git(['read-tree', head]);
	await reviewStart('same', 'start-review-index', { index: 'different' });
	git(['read-tree', stagedTree]);
	const moved = git(['commit-tree', stagedTree, '-p', head], 'next\n');
	git(['update-ref', 'refs/heads/main', moved, head]);
	await reviewStart('unknown', 'start-review-head', { commit: 'different' });
	git(['update-ref', 'refs/heads/main', head, moved]);
	assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
	assert.equal(git(['worktree', 'list', '--porcelain']), before);
	assert.equal(await fs.readFile(file, 'utf8'), 'FIXTURE_PRIVATE_CONTENT');
	await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT_CHANGED');
	await reviewStart('different', 'start-review-changed');
	assert.equal(await fs.readFile(file, 'utf8'), 'FIXTURE_PRIVATE_CONTENT_CHANGED');
	await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT');
	const untracked = path.join(repo, 'untracked.ts');
	await fs.writeFile(untracked, 'FIXTURE_PRIVATE_CONTENT_UNTRACKED', { flag: 'wx' });
	await reviewStart('same', 'start-review-excluded');
	assert.equal(await fs.readFile(file, 'utf8'), 'FIXTURE_PRIVATE_CONTENT');
	assert.equal(await fs.readFile(untracked, 'utf8'), 'FIXTURE_PRIVATE_CONTENT_UNTRACKED');
	await fs.unlink(untracked);
	await parentMenu();
	await quickRow('分出新会话').click();
	await quickRow('第 1 轮后').click();
	const branch = page.locator('.studio-session-branch .studio-session-row[aria-current=true]');
	await branch.waitFor();
	await shown(firstReply);
	assert.equal(await thread().getByText(secondReply, { exact: false }).count(), 0);
	assert.equal(await thread().locator('.interactive-request').count(), 1);
	assert.ok((await branch.getAttribute('title')).includes(repo));
	await screenshot('shared-branch');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome h1:visible').waitFor();
	const attachFiles = (files, selection, range = { startLineNumber: 1, startColumn: 9, endLineNumber: 1, endColumn: 16 }) => thread().evaluate(async (container, [attachments, selected, selectionRange]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }, { URI }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat', 'base/common/uri'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		for (const attachment of attachments) { await widget.attachmentModel.addFile(URI.file(attachment)); }
		if (selected) { await widget.attachmentModel.addFile(URI.file(selected), selectionRange); }
	}, [files, selection, range]);
	await attachFiles([], file);
	await send(selectionPrompt);
	await shown(selectionReply);
	requests++;
	const readRuleFor = owner => owner.evaluateHandle(async element => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IConfigurationService, ConfigurationTarget }] = await Promise.all(
			['workbench/common/contributions', 'platform/configuration/common/configuration'].map(name => import(base + name + '.js')));
		const config = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IConfigurationService));
		const key = 'ai.toolPermissions';
		const original = config.inspect(key).userLocalValue;
		return async deny => {
			await config.updateValue(key, deny ? { ...original, read_file: 'deny' } : original, ConfigurationTarget.USER_LOCAL);
			return {
				rule: config.inspect(key).userLocalValue?.read_file,
				states: element.querySelectorAll('[data-state]').length,
				stale: element.querySelector('[data-kind="stale"]')?.innerText,
			};
		};
	});
	const liveReview = async dialog => {
		const beforeWorktrees = git(['worktree', 'list', '--porcelain']);
		const refresh = dialog.getByRole('button', { name: '重新核对' });
		const stale = dialog.locator('[data-kind="stale"]');
		const before = await fs.readFile(file, 'utf8');
		const sameAgain = async () => {
			await refresh.press('Enter');
			await dialog.locator('[data-part="input-0"][data-state="same"]').waitFor();
			assert.equal(await dialog.locator('[data-part="saved"]').getAttribute('data-state'), 'same');
			assert.ok(await refresh.evaluate(el => el === document.activeElement));
		};
		await compareSaved(dialog, 'start-review-contents');
		await inspectNarrow(dialog, 'start-review-contents-light-600');
		// A file watcher event invalidates the old result. There must be no
		// automatic follow-up read that could present the changed file as new input.
		await fs.writeFile(file, before + '_LATER');
		await stale.waitFor();
		assert.equal(await dialog.locator('[data-state]').count(), 0);
		assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
		assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), 0);
		assert.equal(await dialog.locator('.studio-start-refresh:focus').count(), 1);
		await screenshot('start-review-stale');
		await refresh.focus();
		await page.keyboard.press('Space');
		await dialog.locator('[data-part="saved"][data-state="different"]').waitFor();
		assert.equal(await dialog.locator('[data-part="input-0"]').getAttribute('data-state'), 'different');
		assert.doesNotMatch(await dialog.innerText(), /PRIVATE|_LATER|main\.ts/);
		await fs.writeFile(file, before);
		await stale.waitFor();
		await sameAgain();

		// Change the isolated profile's actual local read rule. Inspect the
		// dialog when the configuration write settles, before any user action.
		await compareSaved(dialog);
		const permission = await readRuleFor(dialog);
		let restored;
		try {
			const denied = await permission.evaluate(change => change(true));
			assert.equal(denied.rule, 'deny');
			assert.equal(denied.states, 0);
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.match(denied.stale, /没有读取项目文件的权限/);
			await screenshot('start-review-revoked');
			await refresh.press('Enter');
			assert.match(await stale.innerText(), /没有读取项目文件的权限/);
			assert.equal(await dialog.locator('[data-state], [aria-busy="true"]').count(), 0);
			assert.equal(report.requests, requests);
		} finally {
			try { restored = await permission.evaluate(change => change(false)); }
			finally { await permission.dispose(); }
		}
		assert.equal(restored.rule, 'confirm');
		assert.equal(restored.states, 0);
		assert.match(restored.stale, /重新核对/);
		await sameAgain();
		assert.equal(report.requests, requests);
		report.checks.push('Revoking the local read rule clears the open review, blocks rechecking and requires a fresh keyboard action after restoration');

		const draft = await page.evaluateHandle(async path => {
			const base = location.href.split('/out/')[0] + '/out/vs/';
			const [{ WorkbenchContributionsRegistry }, { ITextFileService }, { URI }, { ITextModelService }] = await Promise.all(
				['workbench/common/contributions', 'workbench/services/textfile/common/textfiles', 'base/common/uri', 'editor/common/services/resolverService'].map(name => import(base + name + '.js')));
			return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(async a => {
				const text = a.get(ITextFileService);
				const uri = URI.file(path);
				const ref = await a.get(ITextModelService).createModelReference(uri);
				const model = ref.object.textEditorModel;
				// Begin an actual main-process snapshot read. Mark the editor
				// dirty in this same renderer task, before a reply can arrive.
				const inspect = document.querySelector('dialog.studio-start-review[open] .studio-start-inspect');
				inspect.click();
				const inFlight = inspect.getAttribute('aria-disabled') === 'true' && inspect.getAttribute('aria-expanded') === 'true';
				model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: 'PRIVATE_UNSAVED' }], () => null);
				return { inFlight, dirty: () => text.isDirty(uri), dispose: async () => { await text.revert(uri); ref.dispose(); } };
			});
		}, file);
		try {
			assert.equal(await draft.evaluate(d => d.inFlight && d.dirty()), true);
			await stale.getByText('项目有未保存的编辑').waitFor();
			assert.equal(await dialog.locator('.studio-start-inspect:visible, .studio-start-contents:visible, [data-state]').count(), 0);
			await refresh.press('Enter');
			await dialog.locator('[data-part="input-0"][data-state="unknown"]').waitFor();
			assert.equal(await dialog.locator('[data-state="same"]').count(), 0);
			assert.match(await dialog.innerText(), /当前项目.*未保存/);
			assert.doesNotMatch(await dialog.innerText(), /PRIVATE|main\.ts|[0-9a-f]{16,}/);
			await screenshot('start-review-dirty');
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.equal(await dialog.locator('[data-state="same"]').count(), 0);
		} finally {
			await draft.evaluate(d => d.dispose());
			await draft.dispose();
		}
		await stale.waitFor();
		assert.doesNotMatch(await stale.innerText(), /未保存/);
		await sameAgain();
		assert.equal(await fs.readFile(file, 'utf8'), before);
		assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
		assert.equal(git(['worktree', 'list', '--porcelain']), beforeWorktrees);
		assert.equal(report.requests, requests);
		report.checks.push('An open review drops stale matches on disk changes and unsaved drafts, rechecking the original receipt only on explicit keyboard action');
	};
	const selectInEditor = () => page.evaluateHandle(async target => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService, SIDE_GROUP }, { URI }] = await Promise.all([
			'workbench/common/contributions', 'workbench/services/editor/common/editorService', 'base/common/uri',
		].map(name => import(base + name + '.js')));
		const editors = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IEditorService));
		const range = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 16 };
		const pane = await editors.openEditor({ resource: URI.file(target), options: { pinned: true, selection: range } }, SIDE_GROUP);
		const editor = editors.activeTextEditorControl;
		if (!pane || editor?.getModel().getValueInRange(editor.getSelection()).length !== 15) { throw new Error('Expected one active range'); }
		return {
			move: () => editor.setSelection({ ...range, startColumn: 9 }),
			close: () => pane.group.closeEditor(pane.input),
		};
	}, file);
	const compareSelection = async (dialog, active) => {
		const button = dialog.getByRole('button', { name: '对比当前选区', exact: true });
		const detail = dialog.locator('.studio-selection-difference');
		assert.ok(await button.isVisible(), JSON.stringify(await dialog.locator('[data-part]').evaluateAll(rows =>
			rows.map(row => [row.dataset.part, row.dataset.state]))));
		await button.press('Space');
		await detail.getByText('当前选区包含原选区').waitFor({ timeout: 15000 });
		assert.deepEqual(await detail.locator('dd small').allInnerTexts(), ['7 字节', '15 字节']);
		assert.doesNotMatch(await detail.innerHTML(), /FIXTURE|PRIVATE|main\.ts|[a-f0-9]{16,}|file:\/\//i);
		assert.equal(await button.getAttribute('aria-expanded'), 'true');
		assert.ok(await button.evaluate(node => node === document.activeElement));
		await resize(600, 440);
		await detail.scrollIntoViewIfNeeded();
		assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
		await screenshot('start-review-current-selection-600');
		await resize(1250, 800);
		await active.evaluate(editor => editor.move());
		await detail.getByText('编辑器或选区已变化', { exact: false }).waitFor();
		assert.equal(await detail.locator('dd').count(), 0);
		await button.press('Enter');
		assert.equal(await detail.textContent(), '');
		await button.press('Enter');
		await detail.getByText('选区相同', { exact: true }).waitFor({ timeout: 15000 });
		await button.press('Space');
		assert.equal(await button.getAttribute('aria-expanded'), 'false');
		assert.equal(report.requests, requests);
		report.checks.push('One active selection was compared to its original submitted range. Moving it discarded the result and rechecking required another keyboard action.');
	};
	const reviewSelection = async (state, capture, saved = 'same', identity = state) => {
		const active = capture === 'start-review-selection' ? await selectInEditor() : undefined;
		await parentMenu(selectionPrompt);
		await quickRow('隔离比较').click();
		await quickRow('第 1 轮开始时').click();
		const dialog = page.locator('dialog.studio-start-review:visible');
		const { text: result, states, hasMatches, hasFingerprints } = await reviewed(dialog, selectionPrompt);
		assert.match(result, /有版本记录 1 \/ 1/);
		assert.match(result, /资料 1 · 选区/);
		assert.doesNotMatch(result, /已核对 1\/1|PRIVATE|main\.ts|[0-9a-f]{16,}|file:\/\//);
		if (state === 'unknown') {
			assert.match(result, /项目含受保护的路径/);
			assert.equal(hasMatches, false);
			assert.equal(hasFingerprints, false);
		} else {
			assert.equal(states.saved, saved);
			assert.equal(states.identity, identity);
		}
		assert.equal(states['input-0'], state);
		if (state !== 'same' || result.includes('未跟踪文件未纳入')) {
			assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), 0);
		} else {
			assert.match(result, /第 1 行/);
		}
		if (state === 'different') { assert.match(result, /保存的内容一致，但跟踪文件已更换/); }
		if (state === 'unavailable') { assert.match(result, /无法读取原文件或选区/); }
		if (state === 'unknown') { assert.match(result, /无法核对/); }
		if (capture) { await screenshot(capture); }
		if (active) {
			try { await compareSelection(dialog, active); }
			finally {
				await active.evaluate(editor => editor.close());
				await active.dispose();
			}
			await liveReview(dialog);
		} else if (state !== 'same') {
			assert.equal(await dialog.locator('.studio-start-compare:visible').count(), 0);
		}
		if (capture === 'start-review-reopened') {
			await compareSaved(dialog, 'start-review-contents-restored');
			await inspectNarrow(dialog, 'start-review-contents-600');
			await inspectContrast(dialog);
			report.checks.push('Read-only comparison of saved bytes and staged entries survives restart, with exact counts and no file names or contents');
		}
		if (capture === 'start-review-replaced') {
			await resize(600, 440);
			assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().bottom <= innerHeight
				&& el.querySelector('header').getBoundingClientRect().bottom <= el.querySelector('h2').getBoundingClientRect().top));
			await screenshot('start-review-narrow-dark');
			await resize(1250, 800);
		}
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		await page.locator('.studio-session-item').filter({ hasText: selectionPrompt }).locator('.studio-session-more:focus').waitFor();
		assert.equal(report.requests, requests);
	};
	await reviewSelection('same', 'start-review-selection');
	// Only the second attachment can receive a Git receipt. Its original
	// position must survive removal of the first file and a window restart.
	await fs.writeFile(untracked, mixedText, { flag: 'wx' });
	await attachFiles([untracked], file);
	await send(mixedPrompt);
	await shown(mixedReply);
	requests++;
	assert.equal(report.requests, requests);
	await fs.unlink(untracked);
	const reviewMixed = async (state, capture) => {
		await parentMenu(selectionPrompt);
		await quickRow('隔离比较').click();
		await quickRow('第 2 轮开始时').click();
		const dialog = page.locator('dialog.studio-start-review:visible');
		const { text, states, markup } = await reviewed(dialog, mixedPrompt);
		assert.match(text, /有版本记录 1 \/ 2/);
		assert.match(text, /资料 1 · 文件.*已加入请求.*无版本记录.*资料 2 · 选区.*第 1 行/s);
		assert.match(text, /未跟踪文件未纳入。原轮次 1 项，当前 0 项。/);
		assert.doesNotMatch(markup, /PRIVATE|EXPLICIT_NOTE|main\.ts|untracked\.ts|[0-9a-f]{16,}|file:\/\//i);
		assert.ok(!markup.includes(tmp) && !markup.includes(encodeURI(tmp)));
		assert.deepEqual(Object.entries(states).filter(([key]) => key.startsWith('input-')), [
			['input-0', 'unverified'], ['input-1', state],
		]);
		assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), 0);
		if (capture) {
			await resize(600, 440);
			await screenshot('start-review-mixed-600');
			assert.ok(await dialog.evaluate(el => {
				const header = el.querySelector('header').getBoundingClientRect();
				const title = el.querySelector('h2').getBoundingClientRect();
				const footer = el.querySelector('footer').getBoundingClientRect();
				const bounds = el.getBoundingClientRect();
				const first = el.querySelector('[data-part="input-0"]').getBoundingClientRect();
				const second = el.querySelector('[data-part="input-1"]').getBoundingClientRect();
				return el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1
					&& title.top >= header.bottom && first.top >= title.bottom && first.bottom <= second.top
					&& second.bottom <= footer.top && footer.bottom <= bounds.bottom && bounds.bottom <= innerHeight;
			}), 'Title, both mixed attachments and footer must be readable without scrolling at 600 x 440');
			await resize(1250, 800);
		}
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		await assert.rejects(fs.stat(untracked), { code: 'ENOENT' });
		assert.equal(report.requests, requests);
	};
	await reviewMixed('same');
	// Not a single file receives a verifiable Git version. Keep the assembly
	// outcomes visible after removing all four files and restarting.
	const large = budgetFiles.map(name => path.join(repo, name));
	for (const [i, target] of large.entries()) { await fs.writeFile(target, budgetParts[i], { flag: 'wx' }); }
	await attachFiles(large.slice(0, 3), large[3], { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3 });
	await send(budgetPrompt);
	await shown(budgetReply);
	requests++;
	assert.equal(report.requests, requests);
	for (const target of large) { await fs.unlink(target); }

	// Both turns use the same tracked bytes. The file and its second line
	// have different starts and different remaining attachment budgets.
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome h1:visible').waitFor();
	await fs.writeFile(file, prefixSource);
	await attachFiles([file]);
	await send(prefixPrompt);
	await shown(prefixReply);
	requests++;
	assert.equal(report.requests, requests);
	const preceding = precedingText.map((_, i) => path.join(repo, 'preceding-' + i + '.txt'));
	for (const [i, target] of preceding.entries()) { await fs.writeFile(target, precedingText[i], { flag: 'wx' }); }
	await attachFiles(preceding, file, {
		startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: prefixText.length + prefixTail.length + 1,
	});
	await send(prefixSelectionPrompt);
	await shown(prefixSelectionReply);
	requests++;
	assert.equal(report.requests, requests);
	const checkPrefixDialog = async (turn, expected, capture, narrow = false) => {
		const dialog = page.locator('dialog.studio-start-review:visible');
		const { text, states, inputs, markup } = await reviewed(dialog, turn === 1 ? prefixPrompt : prefixSelectionPrompt);
		assert.ok(text.includes('第 ' + turn + ' 轮的起始条件'));
		const rows = Object.entries(states).filter(([key]) => key.startsWith('input-'));
		assert.equal(states.saved, expected);
		assert.equal(states.identity, 'same');
		assert.equal(states.index, 'same');
		if (turn === 1) {
			assert.match(text, /有版本记录 1 \/ 1/);
			assert.match(text, /资料 1 · 文件来源/);
			assert.deepEqual(rows, [['input-0', expected]]);
			assert.match(inputs[0], /仅发送前\s*24\s*KB/);
			if (expected === 'different') { assert.match(text, /来源文件已变化，原先发送的片段可能仍相同/); }
		} else {
			assert.match(text, /有版本记录 1 \/ 3/);
			assert.deepEqual(rows, [['input-0', 'unverified'], ['input-1', 'unverified'], ['input-2', 'same']]);
			assert.match(inputs[0], /已加入请求.*无版本记录/s);
			assert.match(inputs[1], /已加入请求.*无版本记录/s);
			assert.match(text, /资料 3 · 选区/);
			assert.match(inputs[2], /第 2 行/);
			assert.match(inputs[2], /仅发送前\s*16\s*KB/);
		}
		assert.doesNotMatch(markup, /UNSENT_TAIL|甲Z|HHHHHHHH|JJJJJJJJ|QQQQQQQQ|main\.ts|preceding-|[0-9a-f]{16,}|file:\/\//i);
		assert.ok(!markup.includes(tmp) && !markup.includes(encodeURI(tmp)));
		if (turn === 2 || expected !== 'same') { assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), 0); }
		await screenshot(capture);
		if (narrow) {
			await resize(600, 440);
			assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1
				&& el.querySelector('[data-part="input-0"]').getBoundingClientRect().height > 0
				&& el.querySelector('footer').getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom));
			await screenshot(capture + '-600');
			await resize(1250, 800);
		}
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		assert.equal(report.requests, requests);
		assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
		assert.equal(git(['worktree', 'list', '--porcelain']), before);
	};
	const reviewFromInputs = async restored => {
		const inspector = await inspect('本轮输入');
		await inspector.getByText('第 2 / 2 轮', { exact: true }).waitFor();
		const button = inspector.locator('button.studio-turn-review').and(inspector.getByRole('button', { name: /核对起始条件/ }));
		const focused = inspector.locator('button.studio-turn-review:focus');
		const open = async (turn, capture) => {
			await inspector.getByRole('button', { name: turn === 1 ? '上一轮' : '下一轮' }).press('Enter');
			const current = inspector.getByText('第 ' + turn + ' / 2 轮', { exact: true });
			await current.waitFor();
			await button.waitFor();
			// Traverse real attachment and request controls, never focus the
			// review action directly. Switching turns can redraw the whole pane.
			await inspector.locator('button.studio-input-message').focus();
			for (let i = 0; i < 24 && !await focused.count(); i++) { await page.keyboard.press('Tab'); }
			assert.equal(await focused.count(), 1, 'Tab should reach the review action for the selected turn');
			const fits = () => button.evaluate(action => {
				const body = action.closest('.studio-inspector-body');
				const heading = action.closest('.studio-inspector-heading');
				const description = body.querySelector('.studio-turn-baseline');
				const values = [...description.querySelectorAll('dt, dd')];
				const bounds = body.getBoundingClientRect();
				return action.matches(':focus-visible') && body.scrollWidth <= body.clientWidth + 1
					&& values.length >= 8 && values.every(value => value.offsetHeight < 1.5 * parseFloat(getComputedStyle(value).lineHeight))
					&& [heading, action, description, ...values].every(element => {
						const rect = element.getBoundingClientRect();
						return rect.width > 0 && rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom
							&& rect.left >= bounds.left && rect.right <= bounds.right && element.scrollWidth <= element.clientWidth + 1;
					});
			});
			assert.ok(await fits(), 'The focused action and complete starting code section must fit inside the inspector');
			if (turn === 1) {
				const frame = restored ? 'start-review-inspector-dark' : 'start-review-inspector';
				await screenshot(frame);
				await resize(600, 440);
				await focused.waitFor();
				assert.ok(await fits(), 'The turn review must stay reachable with its complete description in a narrow inspector');
				await screenshot(frame + '-600');
			}
			await page.keyboard.press(turn === 1 ? 'Enter' : 'Space');
			await checkPrefixDialog(turn, 'same', capture);
			await focused.waitFor();
			await current.waitFor();
			if (turn === 1) { await resize(1250, 800); await focused.waitFor(); }
			assert.equal(await page.locator('.quick-input-widget:visible').count(), 0);
		};
		await open(1, restored ? 'start-review-inspector-restored' : 'start-review-inspector-first');
		if (!restored) { await open(2, 'start-review-inspector-second'); }
		await inspector.locator('.studio-inspector-close').click();
		await inspector.waitFor({ state: 'hidden' });
		assert.equal(await fs.readFile(file, 'utf8'), prefixSource);
	};
	await reviewFromInputs(false);
	for (const target of preceding) { await fs.unlink(target); }
	await app.close();
	await launch(repo, 'git');
	await page.locator('.studio-session-item:not(.studio-session-branch) .studio-session-row').filter({ hasText: prefixPrompt }).first().click();
	await shown(prefixSelectionReply);
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await reviewFromInputs(true);
	const inspectEditor = () => page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IEditorService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/services/editor/common/editorService'].map(name => import(base + name + '.js')));
		const editors = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IEditorService));
		return {
			active: () => editors.activeEditor?.resource?.toString(),
			selection() {
				const editor = editors.activeTextEditorControl;
				const model = editor?.getModel?.();
				const range = editor?.getSelection?.();
				if (!model || !range) { return; }
				return {
					file: model.uri.fsPath, text: model.getValueInRange(range),
					range: [range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn],
				};
			},
		};
	});
	const writeWatchedFile = async text => {
		// The file watcher intentionally cancels navigation on any change.
		// Start the user's retry after the restore notification has reached the renderer.
		const restored = await page.evaluateHandle(async file => {
			const base = location.href.split('/out/')[0] + '/out/vs/';
			const [{ WorkbenchContributionsRegistry }, { IFileService }, { URI }] = await Promise.all(
				['workbench/common/contributions', 'platform/files/common/files', 'base/common/uri'].map(name => import(base + name + '.js')));
			const files = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IFileService));
			const resource = URI.file(file);
			let seen = false;
			const listener = files.onDidFilesChange(event => {
				if (event.affects(resource)) { seen = true; listener.dispose(); }
			});
			return () => seen;
		}, file);
		await fs.writeFile(file, text);
		await page.waitForFunction(seen => seen(), restored);
		await restored.dispose();
	};
	// With the earlier untracked inputs gone, the two tracked ranges still
	// refer to the same file, but must open different text after restart.
	const manual = await inspectEditor();
	const inputs = await inspect('本轮输入');
	const source = inputs.locator('.studio-input-source').filter({ hasText: 'main.ts' });
	const jump = source.locator('button.studio-source-location');
	const unavailable = source.locator('.studio-source-unavailable');
	const selectTurn = async turn => {
		const title = inputs.getByText('第 ' + turn + ' / 2 轮', { exact: true });
		if (!await title.isVisible()) {
			await inputs.getByRole('button', { name: turn === 1 ? '上一轮' : '下一轮' }).click();
		}
		await title.waitFor();
		await jump.waitFor();
	};
	const captureLinks = async theme => {
		for (const turn of [1, 2]) {
			await selectTurn(turn);
			await jump.focus();
			const frame = 'start-review-manual-' + (turn === 1 ? 'file-' : 'selection-') + theme;
			for (const [width, height] of [[1250, 800], [600, 440]]) {
				await resize(width, height);
				await jump.scrollIntoViewIfNeeded();
				assert.match(await source.innerText(), turn === 1 ? /仅前\s*24\s*KB/ : /仅前\s*16\s*KB/);
				assert.ok(await jump.evaluate(button => {
					const arrow = button.querySelector('.studio-source-action .codicon');
					return button.offsetHeight >= 44 && !!arrow && !['none', 'normal'].includes(getComputedStyle(arrow, '::before').content);
				}), 'The whole source row must be keyboard reachable and display its navigation arrow');
				const label = await jump.getAttribute('aria-label');
				assert.match(label, /main\.ts/);
				assert.match(label, /定位/);
				assert.match(label, turn === 1 ? /前\s*24\s*KB/ : /前\s*16\s*KB/);
				if (turn === 2) { assert.match(label, /第 2 行/); }
				assert.ok(await jump.evaluate(button => {
					const body = button.closest('.studio-inspector-body');
					const view = body.getBoundingClientRect();
					const bounds = button.getBoundingClientRect();
					return bounds.top >= view.top - 1 && bounds.bottom <= view.bottom + 1 && bounds.left >= view.left - 1
						&& bounds.right <= view.right + 1 && button.scrollWidth <= button.clientWidth + 1
						&& body.scrollWidth <= body.clientWidth + 1;
				}), 'The manual source button must fit inside the inspector at ' + width);
				await screenshot(frame + (width === 600 ? '-600' : ''));
			}
			await resize(1250, 800);
		}
	};
	await captureLinks('dark');
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	await captureLinks('light');
	const assertManualSource = async (text, time) => {
		assert.equal(await fs.readFile(file, 'utf8'), text);
		assert.equal((await fs.stat(file, { bigint: true })).mtimeNs, time);
		assert.equal(report.requests, requests);
		assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
		assert.equal(git(['rev-parse', 'HEAD']), head);
		assert.equal(git(['worktree', 'list', '--porcelain']), before);
	};
	const openManual = async (turn, shot) => {
		await selectTurn(turn);
		const mtime = (await fs.stat(file, { bigint: true })).mtimeNs;
		if (turn === 1) { await jump.press('Enter'); }
		else { await jump.click(); }
		await page.waitForFunction(([s, path]) => s.selection()?.file === path, [manual, workbenchFsPath(file)]);
		const actual = await manual.evaluate(s => s.selection());
		await screenshot('start-review-manual-location-' + shot);
		assert.deepEqual(actual.range, [turn, 1, 2, prefixText.length + 1]);
		assert.equal(actual.text, turn === 1 ? prefixHeader + prefixText : prefixText);
		assert.equal(Buffer.byteLength(actual.text), (turn === 1 ? 24 : 16) * 1024);
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
		await shown(prefixSelectionReply);
		await selectTurn(turn);
		assert.equal(await unavailable.count(), 0);
		await assertManualSource(prefixSource, mtime);
	};
	const blockedManual = async (shot, message, row = source, click = link => link.click()) => {
		const activePrefix = await manual.evaluate(s => s.active());
		const link = row.locator('button.studio-source-location');
		const warning = row.locator('.studio-source-unavailable');
		assert.equal(await warning.count(), 0);
		await click(link);
		await warning.waitFor();
		assert.match(await warning.innerText(), message);
		assert.ok(await warning.getAttribute('id'));
		assert.equal(await link.getAttribute('aria-describedby'), await warning.getAttribute('id'));
		assert.equal(await manual.evaluate(s => s.active()), activePrefix);
		await shown(prefixSelectionReply);
		await screenshot('start-review-manual-location-' + shot);
	};
	await selectTurn(1);
	const originalTime = (await fs.stat(file, { bigint: true })).mtimeNs;
	await blockedManual('question', /原提问/, source, button => clickWithChangedQuestion(button, prefixPrompt, prefixReply, prefixPrompt.replace('核', '复')));
	await assertManualSource(prefixSource, originalTime);
	await openManual(1, 'file');
	report.checks.push('Changing the question also blocks a recorded attachment. Only the next click on the intact turn opens the submitted text');
	await selectTurn(2);
	const readRule = await readRuleFor(inputs);
	const permissionTime = (await fs.stat(file, { bigint: true })).mtimeNs;
	try {
		assert.equal((await readRule.evaluate(change => change(true))).rule, 'deny');
		await blockedManual('denied', /读取权限/);
		await assertManualSource(prefixSource, permissionTime);
	} finally {
		try { assert.equal((await readRule.evaluate(change => change(false))).rule, 'confirm'); }
		finally { await readRule.dispose(); }
	}
	await openManual(2, 'selection');
	report.checks.push('Revoking local read permission blocks a recorded manual selection without leaving the chat. Restoring it permits a fresh click');
	report.checks.push('After restart the manual file link selects only the submitted 24 KiB from line 1 and the selection link only 16 KiB from line 2, both ending at UTF-16 column 8193');
	const tailEdit = prefixSource.replace('UNSENT_TAIL_A', 'UNSENT_TAIL_B');
	await writeWatchedFile(tailEdit);
	const tailTime = (await fs.stat(file, { bigint: true })).mtimeNs;
	await blockedManual('blocked', /文件版本已变化/);
	await resize(600, 440);
	await unavailable.scrollIntoViewIfNeeded();
	assert.ok(await unavailable.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
	await screenshot('start-review-manual-location-blocked-600');
	await resize(1250, 800);
	await assertManualSource(tailEdit, tailTime);
	await writeWatchedFile(prefixSource);
	await openManual(2, 'restored');
	// The untracked files that consumed the first 32 KiB were removed
	// before restart. Never recreate a missing attachment from the chat.
	const restoredTime = (await fs.stat(file, { bigint: true })).mtimeNs;
	await assert.rejects(fs.stat(preceding[0]), { code: 'ENOENT' });
	await blockedManual('deleted', /来源文件不可用|找不到来源文件/, inputs.locator('.studio-input-source').filter({ hasText: path.basename(preceding[0]) }));
	assert.equal(await unavailable.count(), 0);
	for (const target of preceding) { await assert.rejects(fs.stat(target), { code: 'ENOENT' }); }
	await assertManualSource(prefixSource, restoredTime);
	report.checks.push('A deleted untracked attachment stays absent. Its own warning leaves the second turn and the unchanged tracked source intact');
	await manual.dispose();
	await inputs.locator('.studio-inspector-close').click();
	await inputs.waitFor({ state: 'hidden' });
	report.checks.push('Changing only the unsent tail blocks the manual selection link in place. After restoring the bytes, retry reselects the original prefix without another request or Git change');
	report.checks.push('The inputs inspector opens the selected turn directly by keyboard, restores focus on Escape and checks an earlier turn again after restart');
	await page.locator('.studio-session-branch .studio-session-row').first().click();
	await shown(firstReply);
	assert.equal(await thread().getByText(secondReply, { exact: false }).count(), 0);
	await page.locator('.studio-session-item:not(.studio-session-branch) .studio-session-row').filter({ hasText: first }).first().click();
	await shown(secondReply);
	const reviewPrefix = async (turn, expected, capture, narrow = false) => {
		await parentMenu(prefixPrompt);
		await quickRow('隔离比较').click();
		await quickRow('第 ' + turn + ' 轮开始时').click();
		await checkPrefixDialog(turn, expected, capture, narrow);
	};
	await reviewPrefix(1, 'same', 'start-review-prefix', true);
	await reviewPrefix(2, 'same', 'start-review-prefix-selection');
	for (const target of preceding) { await assert.rejects(fs.stat(target), { code: 'ENOENT' }); }
	report.checks.push('A tracked UTF-8 file and its long selection retain the exact submitted 24 KiB and 16 KiB prefixes after restart');
	await fs.writeFile(file, tailEdit);
	await reviewPrefix(1, 'different', 'start-review-prefix-tail');
	assert.equal(await fs.readFile(file, 'utf8'), tailEdit);
	await fs.writeFile(file, prefixSource);
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await reviewPrefix(1, 'same', 'start-review-prefix-dark', true);
	assert.equal(await fs.readFile(file, 'utf8'), prefixSource);
	report.checks.push('Changing only the unsent tail invalidates the source version, restoring it matches again in the narrow dark layout');
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT');
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await reviewStart('same');
	await reviewHistory('dark');
	report.checks.push('Second turn checks the first submitted question and answer after restart. No prior text or version appears in the review.');
	report.checks.push('The first question matches the submitted text after restart. A one-character change hides all matching states until an explicit retry with the original; the answer survives');
	await reviewSelection('same', 'start-review-reopened');
	await reviewMixed('same', true);
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await page.locator('.monaco-workbench.studio-light').waitFor();
	await parentMenu(selectionPrompt);
	await quickRow('隔离比较').click();
	await quickRow('第 3 轮开始时').click();
	const budgetDialog = page.locator('dialog.studio-start-review:visible');
	const budget = await reviewed(budgetDialog, budgetPrompt);
	assert.match(budget.text, /有版本记录 0 \/ 4/);
	assert.match(budget.text, /仅加入路径.*24\s?KB.*仅部分内容.*24573 字节.*仅部分内容.*资料 4 · 选区来源.*成功请求中未包含/s);
	assert.deepEqual(Object.entries(budget.states).filter(([key]) => key.startsWith('input-')), [
		['input-0', 'path'], ['input-1', 'partial'], ['input-2', 'partial'], ['input-3', 'omitted'],
	]);
	assert.ok(!budgetFiles.some(name => budget.markup.includes(name)) && !/AAAA|ZZZZ|PRIVATE|file:\/\//.test(budget.markup));
	assert.equal(await budgetDialog.locator('.studio-start-inspect:visible').count(), 0);
	await screenshot('start-review-budget');
	await page.keyboard.press('Escape');
	await budgetDialog.waitFor({ state: 'hidden' });
	for (const target of large) { await assert.rejects(fs.stat(target), { code: 'ENOENT' }); }
	assert.equal(report.requests, requests);
	report.checks.push('After restart the path-only file, two precise UTF-8 prefixes and omitted selection agree with the actual outgoing message without reading deleted sources');
	await fs.writeFile(untracked, 'excluded', { flag: 'wx' });
	await reviewSelection('same');
	const sensitive = path.join(repo, '.env');
	await fs.writeFile(sensitive, 'excluded', { flag: 'wx' });
	await reviewSelection('unknown', undefined, 'unknown');
	await fs.unlink(sensitive);
	await fs.unlink(untracked);
	await fs.writeFile(file, 'x');
	await reviewSelection('unavailable', 'start-review-short', 'different', 'same');
	await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT');
	const replacement = path.join(repo, 'replacement.ts');
	await fs.writeFile(replacement, 'FIXTURE_PRIVATE_CONTENT', { flag: 'wx' });
	await fs.rename(replacement, file);
	await reviewStart('same', 'start-review-identity', { identity: 'different' });
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await reviewSelection('different', 'start-review-replaced');
	await reviewMixed('different');
	report.checks.push('Mixed attachments keep their order after restart and replacement. The deleted untracked file has no version and only the recorded selection changes');
	await page.locator('.studio-theme-button[data-target-theme=light]').click();
	await fs.unlink(file);
	await reviewSelection('unavailable', 'start-review-deleted', 'different', 'different');
	await assert.rejects(fs.stat(file), { code: 'ENOENT' });
	await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT', { flag: 'wx' });
	assert.equal(await fs.readFile(file, 'utf8'), 'FIXTURE_PRIVATE_CONTENT');
	assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
	assert.equal(git(['worktree', 'list', '--porcelain']), before);
	assert.equal(report.requests, requests);
	report.checks.push('Turn fingerprint with one tracked change, no source text or fingerprint sent to model');
	report.checks.push('Parent turn start review detects only the saved change, counts excluded untracked files and matches again after restart without creating a worktree or sending a request');
	report.checks.push('Shared branch retains first turn, parent keeps both, restart sends nothing and leaves source, index and worktree list intact');
	report.checks.push('Reject a different caller root, match only the selected text against the submitted request, detect identical-byte replacement after restart');
	report.checks.push('Compare index separately from staged counts as HEAD advances, detect replaced tracked files without attachments');
	report.checks.push('Historical receipts survive an unreadable checkout, a shorter selection and a deleted file without claiming a current match or recreating the source');
	for (const allow of [true, false]) {
		await page.locator('.studio-new-button').click();
		await send(allow ? allowRead : denyRead);
		const dialog = page.locator('.monaco-dialog-box:visible');
		await dialog.getByText('仅允许一次', { exact: true }).waitFor();
		assert.match(await dialog.innerText(), /main.ts/);
		assert.match(await dialog.innerText(), /read_file/);
		assert.equal(await dialog.locator(':focus').innerText(), '拒绝');
		if (process.platform === 'darwin') {
			// The generic dialog maps Cmd+D to the second action, which here
			// would approve the read. It must leave this approval undecided.
			await page.keyboard.press('Meta+d');
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
			assert.equal(await dialog.isVisible(), true);
			assert.equal(await dialog.locator(':focus').innerText(), '拒绝');
		}
		if (allow) {
			await screenshot('confirm-read');
			await dialog.getByText('仅允许一次', { exact: true }).click();
		} else { await page.keyboard.press('Escape'); }
		await shown(allow ? '已核对本地内容。' : '已按选择跳过。');
	}
	report.checks.push('Local permission hides write_file and asks before every read, Escape denies the second call with no file contents');
	const beforeClear = report.requests;
	// Only the synthetic workspace/profile created above. Simulate removal by
	// another surface while the chooser and then the native dialog are open.
	const removeHistory = async (question, all) => page.evaluate(async ([question, all]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/common/chatService/chatService'].map(name => import(base + name + '.js')));
		const chat = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => a.get(IChatService));
		const items = await chat.getLocalSessionHistory();
		const target = items.find(item => item.title.includes(question));
		if (!target) { throw new Error('Missing temporary session'); }
		if (all) { await chat.clearAllHistoryEntries(); }
		else { await chat.removeHistoryEntry(target.sessionResource); }
	}, [question, all]);
	await parentMenu(selectionPrompt);
	await quickRow('隔离比较').click();
	await quickRow('第 1 轮开始时').waitFor();
	await removeHistory(selectionPrompt, false);
	await page.locator('.quick-input-widget:visible').waitFor({ state: 'hidden' });
	assert.equal(await page.locator('dialog.studio-start-review').count(), 0);
	await parentMenu();
	await quickRow('隔离比较').click();
	await quickRow('第 1 轮开始时').click();
	await page.locator('dialog.studio-start-review:visible').waitFor();
	await removeHistory(first, true);
	await page.locator('dialog.studio-start-review').waitFor({ state: 'detached' });
	await page.locator('.studio-session-row').first().waitFor({ state: 'detached' });
	await app.close();
	await launch(repo, 'git');
	await page.locator('.studio-welcome h1:visible').waitFor();
	assert.equal(await page.locator('.studio-session-row').count(), 0);
	assert.equal(report.requests, beforeClear);
	assert.equal(await fs.readFile(file, 'utf8'), 'FIXTURE_PRIVATE_CONTENT');
	assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
	assert.equal(git(['worktree', 'list', '--porcelain']), before);
	report.checks.push('Deleting the original closes the picker, clearing local history closes review and no old chat returns on restart');

	// Add a tracked project rule only to this temporary index. No new commit
	// or working tree is needed and the previous history checks stay isolated.
	const rules = path.join(repo, 'AGENTS.md');
	const ruleBlob = git(['hash-object', '-w', '--stdin'], ruleFile);
	const contextTree = git(['mktree'], '100644 blob ' + ruleBlob + '\tAGENTS.md\n100644 blob ' + stagedBlob + '\tmain.ts\n');
	git(['read-tree', contextTree]);
	const contextIndex = await fs.readFile(path.join(repo, '.git/index'));
	await fs.writeFile(rules, ruleFile, { flag: 'wx' });
	await fs.writeFile(file, editorFile);
	const directory = path.join(repo, '.ai-studio', 'rules');
	await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
	await attachFiles([], file);
	await send(contextPrompt);
	await shown(contextReply);
	assert.equal(report.requests, beforeClear + 1);
	await fs.mkdir(directory, { recursive: true });
	assert.deepEqual(await fs.readdir(directory), []);
	await sendWithActiveEditor(file, editorPrompt, 9, editorSelection.length);
	await shown(editorReply);
	assert.equal(report.requests, beforeClear + 2);
	// Only the third request sees the extra rules. Neither file belongs to
	// the Git observation. Create in reverse order to check prompt ordering.
	for (const { name, text } of localRules.toReversed()) {
		await fs.writeFile(path.join(directory, name + '.md'), text, { flag: 'wx' });
	}
	const cursorRecord = await sendWithActiveEditor(file, cursorPrompt, 3, 0);
	await shown(cursorReply);
	assert.deepEqual(cursorRecord, {
		originallyEmpty: [true, true],
		questionMatches: true, treatment: ['path', 'path'], keys: ['cursor', 'file'], cursor: [2, 3], disclosed: false,
		scoped: true, rules: localRules.map(({ name }) => [name + '.md', 'rules', 'included', 'included', true]),
	});
	const contextRequests = beforeClear + 3;
	assert.equal(report.requests, contextRequests);
	const changeRules = async (dialog, question, write) => {
		await write();
		await dialog.locator('[data-kind="stale"]').waitFor();
		assert.equal(await dialog.locator('[data-state], .studio-start-inspect:visible').count(), 0);
		assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
		await dialog.getByRole('button', { name: '重新核对' }).press('Enter');
		const result = await reviewed(dialog, question);
		assert.doesNotMatch(result.markup, /10-first|20-second|30-later|FIXTURE_|file:\/\/|[0-9a-f]{16,}/i);
		assert.equal(report.requests, contextRequests);
		return result;
	};
	// Leave non-Markdown files in place. Only the .md names affect discovery.
	const rulePaths = localRules.map(rule => path.join(directory, rule.name + '.md'));
	const parkRules = async () => {
		for (const target of rulePaths) { await fs.rename(target, target + '.disabled'); }
	};
	const restoreRule = target => fs.rename(target + '.disabled', target);
	const checkAddedRules = async (dialog, { text, states, markup }, capture) => {
		assert.equal(states['local-rules'], 'different');
		assert.match(text, /本轮未使用本地规则.*新增规则文件/s);
		assert.match(text, /\.ai-studio\/rules.*本轮无/);
		assert.doesNotMatch(markup, /10-first|20-second|FIXTURE_|file:\/\/|[0-9a-f]{16,}/i);
		for (const key of ['repository', 'commit', 'index', 'saved', 'identity', 'context-0']) { assert.equal(states[key], 'same', key); }
		assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), 0);
		await screenshot(capture + '-new-rules');
	};
	const liveLocalRules = async dialog => {
		const [first] = localRules;
		const original = path.join(directory, first.name + '.md');
		const extra = path.join(directory, '30-later.md');
		const changed = first.text.replace('  \r\n', ' \t\r\n');
		assert.notEqual(first.text, changed);
		assert.equal(first.text.trim(), changed.trim());
		const inspect = dialog.locator('.studio-start-inspect');
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 15000 });
		const update = async (write, expected, capture) => {
			const { states } = await changeRules(dialog, cursorPrompt, write);
			assert.equal(states['local-rules'], expected);
			for (const key of ['index', 'saved', 'identity', 'context-0', 'context-1']) { assert.equal(states[key], 'same', key); }
			assert.equal(await inspect.isVisible(), expected === 'same');
			await screenshot('start-review-local-rules-' + capture);
		};
		await update(() => fs.writeFile(original, changed), 'different', 'whitespace');
		assert.equal(await fs.readFile(original, 'utf8'), changed);
		await update(() => fs.unlink(original), 'unavailable', 'deleted');
		await assert.rejects(fs.stat(original), { code: 'ENOENT' });
		await update(() => fs.writeFile(original, first.text, { flag: 'wx' }), 'same', 'restored');
		await update(() => fs.writeFile(extra, 'FIXTURE_LOCAL_NEW', { flag: 'wx' }), 'different', 'added');
		await update(() => fs.unlink(extra), 'same', 'original-set');
	};
	const reviewContext = async (turn, ruleState, editorState, capture, { narrow = false, watchRules = false, emptyRules } = {}) => {
		await parentMenu(contextPrompt);
		await quickRow('隔离比较').click();
		await quickRow('第 ' + turn + ' 轮开始时').click();
		const dialog = page.locator('dialog.studio-start-review:visible');
		const question = [contextPrompt, editorPrompt, cursorPrompt][turn - 1];
		let result = await reviewed(dialog, question);
		if (emptyRules === 'remove') {
			await checkAddedRules(dialog, result, capture);
			assert.equal(result.states['input-0'], 'same');
			result = await changeRules(dialog, question, parkRules);
		}
		const { text, states, markup } = result;
		assert.ok(text.includes('第 ' + turn + ' 轮的起始条件'));
		assert.match(text, /自动加入的资料.*项目规则/s);
		assert.equal(states.index, 'same');
		assert.equal(states.identity, 'same');
		assert.equal(states.saved, ruleState === 'same' && editorState === 'same' ? 'same' : 'different');
		assert.equal(states['local-rules'], turn === 3 ? 'same' : undefined);
		if (turn === 3) { assert.match(text, /\.ai-studio\/rules.*2 份/); }
		else { assert.ok(!text.includes('.ai-studio/rules')); }
		assert.deepEqual(Object.entries(states).filter(([key]) => key.startsWith('context-')), turn === 1
			? [['context-0', ruleState]] : [['context-0', ruleState], ['context-1', editorState]]);
		assert.deepEqual(Object.entries(states).filter(([key]) => key.startsWith('input-')), turn === 1 ? [['input-0', 'same']] : []);
		if (turn === 1) { assert.match(text, /资料 1 · 选区/); }
		else if (turn === 2) { assert.match(text, /编辑器选区/); }
		else {
			assert.match(text, /编辑器光标.*第 2 行，第 3 列 · 未发送选区/s);
			assert.doesNotMatch(text, /编辑器选区/);
		}
		assert.doesNotMatch(markup, /AGENTS\.md|main\.ts|10-first|20-second|FIXTURE_|PRIVATE|保留内部换行|选Z|OUTSIDE:|UNSENT_EDITOR|file:\/\/|[0-9a-f]{16,}/i);
		assert.ok(!markup.includes(tmp) && !markup.includes(encodeURI(tmp)));
		assert.equal(await dialog.locator('.studio-start-inspect:visible').count(), states.saved === 'same' ? 1 : 0);
		await screenshot(capture);
		if (watchRules) { await liveLocalRules(dialog); }
		if (emptyRules === 'add') {
			await dialog.locator('.studio-start-inspect').press('Enter');
			await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 15000 });
			const added = await changeRules(dialog, question, () => restoreRule(rulePaths[0]));
			await checkAddedRules(dialog, added, capture);
			assert.equal(added.states['context-1'], 'same');
		}
		if (narrow) {
			await resize(600, 440);
			await screenshot(capture + '-600');
			assert.ok(await dialog.evaluate(el => {
				const header = el.querySelector('header').getBoundingClientRect();
				const bounds = el.getBoundingClientRect();
				return el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1
					&& header.bottom <= el.querySelector('h2').getBoundingClientRect().top
					&& el.querySelector('footer').getBoundingClientRect().bottom <= bounds.bottom
					&& [...el.querySelectorAll('[data-part], button')].every(item => item.scrollWidth <= item.clientWidth + 1);
			}), 'The automatic sources, controls and footer should fit in a narrow review');
			await resize(1250, 800);
		}
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
		await page.locator('.studio-session-item').filter({ hasText: contextPrompt }).locator('.studio-session-more:focus').waitFor();
		if (emptyRules === 'add') { await restoreRule(rulePaths[1]); }
		assert.equal(report.requests, contextRequests);
		assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), contextIndex);
		assert.equal(git(['worktree', 'list', '--porcelain']), before);
	};
	await reviewContext(1, 'same', 'same', 'start-review-context', { narrow: true, emptyRules: 'remove' });
	await reviewContext(2, 'same', 'same', 'start-review-context-editor', { emptyRules: 'add' });
	await reviewContext(3, 'same', 'same', 'start-review-context-cursor');
	report.checks.push('A tracked, trimmed project rule matches the submitted system message beside an explicit user selection, then beside a real active editor selection clipped before a surrogate pair');
	const whitespace = ruleFile.replace('  \r\n', ' \t\r\n');
	assert.notEqual(whitespace, ruleFile);
	assert.equal(whitespace.trim(), ruleText);
	await parkRules();
	await fs.writeFile(rules, whitespace);
	await reviewContext(1, 'different', 'same', 'start-review-context-changed');
	assert.equal(await fs.readFile(rules, 'utf8'), whitespace);
	await fs.writeFile(rules, ruleFile);
	const editorEdit = editorFile.replace('UNSENT_EDITOR_A', 'UNSENT_EDITOR_B');
	await fs.writeFile(file, editorEdit);
	await reviewContext(2, 'same', 'different', 'start-review-context-editor-changed');
	for (const target of rulePaths) { await restoreRule(target); }
	await reviewContext(3, 'same', 'different', 'start-review-context-cursor-changed');
	assert.equal(await fs.readFile(file, 'utf8'), editorEdit);
	await fs.writeFile(file, editorFile);
	await app.close();
	await launch(repo, 'git');
	await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await reviewContext(1, 'same', 'same', 'start-review-context-dark', { narrow: true, emptyRules: 'remove' });
	await reviewContext(2, 'same', 'same', 'start-review-context-editor-dark', { emptyRules: 'add' });
	await reviewContext(3, 'same', 'same', 'start-review-context-cursor-dark', { watchRules: true });
	report.checks.push('Missing and empty rule directories bind to their own turns. Before and after restart, a new rule blocks details, removing the rules restores them and adding the first rule invalidates expanded details');
	report.checks.push('Only the third turn contains the ordered local rules. After restart, edits, removal and additions clear the expanded review and change only the rule group without sending another request');
	// A new renderer cannot rely on the old Monaco model ID. The rule's
	// timestamp also changed when its original bytes were restored.
	await page.locator('.studio-session-row').filter({ hasText: contextPrompt }).first().click();
	await shown(cursorReply);
	const locations = await inspectEditor();
	const sourceButton = async (name, turn = 2) => {
		const inspector = await inspect('本轮输入');
		const title = inspector.getByText('第 ' + turn + ' / 3 轮', { exact: true });
		await inspector.getByText(/^第 [23] \/ 3 轮$/).waitFor();
		if (!await title.isVisible()) {
			await inspector.getByRole('button', { name: turn === 2 ? '上一轮' : '下一轮' }).click();
		}
		await title.waitFor();
		return inspector.locator('.studio-input-source').filter({ hasText: name }).locator('button.studio-source-location');
	};
	const firstLocalRule = path.join(directory, localRules[0].name + '.md');
	const localText = localRules[0].text.trim();
	const modified = async () => Promise.all([file, rules, firstLocalRule].map(async target => (await fs.stat(target, { bigint: true })).mtimeNs));
	const restoredTimes = await modified();
	const cursorLink = await sourceButton('main.ts', 3);
	assert.equal(await cursorLink.getAttribute('aria-label'), 'main.ts，第 2 行第 3 列 · 原光标');
	assert.match(await cursorLink.innerText(), /路径和光标/);
	await cursorLink.click();
	await page.waitForFunction(([s, path]) => s.selection()?.file === path, [locations, workbenchFsPath(file)]);
	assert.deepEqual(await locations.evaluate(s => s.selection()), { file: workbenchFsPath(file), text: '', range: [2, 3, 2, 3] });
	await screenshot('start-review-context-location-cursor');
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await shown(cursorReply);
	report.checks.push('A cursor without a selection sends the original question and editor position, detects a version change and restores an empty range at 2:3 after restart');
	for (const [target, text, range, shot, turn] of [
		[firstLocalRule, localText, [2, 3, 2, 3 + localText.length], 'local-rule', 3],
		[file, editorPrefix, [2, 9, 2, 9 + editorPrefix.length], 'editor'],
		[rules, ruleText, [2, 3, 3, 1 + ruleText.split('\r\n')[1].length], 'rule'],
	]) {
		const pathInEditor = workbenchFsPath(target);
		await (await sourceButton(path.basename(target), turn)).click();
		await page.waitForFunction(([s, path]) => s.selection()?.file === path, [locations, pathInEditor]);
		assert.deepEqual(await locations.evaluate(s => s.selection()), { file: pathInEditor, text, range });
		await screenshot('start-review-context-location-' + shot);
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
		await shown(cursorReply);
	}
	assert.deepEqual(await modified(), restoredTimes);
	assert.equal(await fs.readFile(file, 'utf8'), editorFile);
	report.checks.push('After restart, input links open the exact 199 UTF-16 units sent from the editor, the trimmed CRLF rule on lines 2–3 and the local rule after restoring its original bytes');
	const activeChat = await locations.evaluate(s => s.active());
	await writeWatchedFile(editorEdit);
	const changedTimes = await modified();
	const staleCursor = await sourceButton('main.ts', 3);
	await staleCursor.click();
	const hint = page.locator('.studio-input-source').filter({ hasText: 'main.ts' }).locator('.studio-source-unavailable');
	await hint.waitFor();
	assert.equal(await hint.innerText(), '无法确认发送时的文件版本，已停止定位。');
	assert.equal(await staleCursor.getAttribute('aria-describedby'), await hint.getAttribute('id'));
	assert.equal(await locations.evaluate(s => s.active()), activeChat);
	await screenshot('start-review-context-location-cursor-blocked');
	const staleLink = await sourceButton('main.ts');
	await hint.waitFor({ state: 'hidden' });
	await staleLink.click();
	await hint.waitFor();
	assert.equal(await hint.innerText(), '无法确认发送时的文件版本，请重新选择资料。');
	assert.equal(await staleLink.getAttribute('aria-describedby'), await hint.getAttribute('id'));
	assert.equal(await locations.evaluate(s => s.active()), activeChat);
	await shown(cursorReply);
	await screenshot('start-review-context-location-blocked');
	await resize(600, 440);
	await hint.waitFor();
	await hint.scrollIntoViewIfNeeded();
	assert.ok(await hint.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
	await screenshot('start-review-context-location-blocked-600');
	await resize(1250, 800);
	assert.deepEqual(await modified(), changedTimes);
	assert.equal(await fs.readFile(file, 'utf8'), editorEdit);
	assert.equal(report.requests, contextRequests);
	assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), contextIndex);
	assert.equal(git(['worktree', 'list', '--porcelain']), before);
	report.checks.push('A change outside the submitted editor range blocks navigation, leaves the chat active and preserves the saved files and index');
	await writeWatchedFile(editorFile);
	// Explicitly attach line 1, then navigate to the automatic range on
	// line 2 in the very same file. Closing it must keep the former.
	await attachFiles([], file);
	const draft = await thread().evaluateHandle(async container => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IChatWidgetService }] = await Promise.all(
			['workbench/common/contributions', 'workbench/contrib/chat/browser/chat'].map(name => import(base + name + '.js')));
		const widget = WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a =>
			a.get(IChatWidgetService).getAllWidgets().find(w => container.contains(w.domNode)));
		const manual = widget.attachmentModel.attachments[0];
		return {
			implicit: () => widget.input.implicitContext.values.find(v => v.isSelection)?.value?.range?.startLineNumber,
			manual: () => widget.attachmentModel.attachments.includes(manual) && manual.value.range.startLineNumber,
			remove: () => widget.attachmentModel.delete(manual.id),
		};
	});
	assert.equal(await draft.evaluate(d => d.manual()), 1);
	await (await sourceButton('main.ts')).click();
	await page.waitForFunction(([s, path]) => s.selection()?.file === path, [locations, workbenchFsPath(file)]);
	assert.equal((await locations.evaluate(s => s.selection())).text, editorPrefix);
	assert.equal(await hint.count(), 0);
	await page.waitForFunction(d => d.implicit() === 2, draft);
	await locations.dispose();
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
	await shown(cursorReply);
	await page.waitForFunction(d => d.implicit() === undefined, draft);
	assert.equal(await draft.evaluate(d => d.manual()), 1);
	await screenshot('start-review-context-manual-kept');
	await draft.evaluate(d => d.remove());
	await draft.dispose();
	report.checks.push('Closing a file removes its automatic selection from line 2 while retaining the explicit attachment on line 1 of the same file');
	assert.equal(report.requests, contextRequests);
	assert.equal(await fs.readFile(rules, 'utf8'), ruleFile);
	assert.equal(await fs.readFile(file, 'utf8'), editorFile);
	assert.equal(git(['rev-parse', 'HEAD']), head);
	git(['read-tree', stagedTree]);
	assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
	await fs.unlink(rules);
	for (const { name, text } of localRules) {
		const target = path.join(directory, name + '.md');
		assert.equal(await fs.readFile(target, 'utf8'), text);
		await fs.unlink(target);
	}
	report.checks.push('Unsent rule whitespace and the clipped editor tail change only their respective source versions. Restoration matches after restart without another model request');
	// Keep the selection valid on disk. Mere navigation to a historical
	// excerpt must not pass it on to a fresh question once the editor closed.
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await send(freshPrompt);
	await shown(freshReply);
	await screenshot('start-review-context-fresh');
	assert.equal(report.closedSelectionAttached, false);
	assert.equal(report.requests, contextRequests + 1);
	assert.doesNotMatch(await thread().innerText(), /main\.ts|附件.*未发送/);
	report.checks.push('Closing a source editor drops its implicit selection before the next session sends a fresh question, even when the old range still resolves');
	await app.close();

	// The document vector covers the whole file, the keyword hit only its
	// middle line. Both are real index lookups with a loopback vector service.
	await fs.writeFile(file, retrievalFile);
	// Isolate the search from the previous editor's selection and chat profile.
	await launch(repo, 'retrieval');
	await page.locator('.studio-welcome:visible').waitFor();
	const input = await inspect('本轮输入');
	await input.getByRole('button', { name: '开启索引' }).click();
	await input.getByText(/1 个文件 · 1 个代码块/).waitFor({ timeout: 25000 });
	await input.locator('.studio-inspector-close').click();
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome:visible').waitFor();
	await send(retrievalPrompt);
	await shown(retrievalReply);
	assert.deepEqual(report.embeddings, ['file', 'query']);
	assert.equal(report.requests, contextRequests + 2);
	const hits = await inspect('本轮输入');
	const hitButton = (pane, lines) => pane.getByRole('button', { name: 'main.ts，第 ' + lines + ' 行 · 检索', exact: true });
	await hitButton(hits, '1–3').waitFor();
	await hitButton(hits, '2').waitFor();
	await hits.getByRole('button', { name: '关闭索引' }).click();
	await hits.getByText('索引已关闭', { exact: true }).waitFor();
	await app.close();
	await launch(repo, 'retrieval');
	const reviewRetrieval = async state => {
		await parentMenu(retrievalPrompt);
		await quickRow('隔离比较').click();
		await quickRow('第 1 轮开始时').click();
		const dialog = page.locator('dialog.studio-start-review:visible');
		const { text, states, markup } = await reviewed(dialog, retrievalPrompt);
		assert.deepEqual(Object.entries(states).filter(([key]) => /^(context|input)-/.test(key)), [['context-0', state], ['context-1', state]]);
		assert.match(text, /检索片段 1.*第 1–3 行.*检索片段 2.*第 2 行/s);
		assert.doesNotMatch(markup, /main\.ts|studioLimit|SNIPPET|file:\/\/|[0-9a-f]{16,}/i);
		await screenshot('start-review-context-retrieval-' + state);
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'hidden' });
	};
	await reviewRetrieval('same');
	await page.locator('.studio-session-row').filter({ hasText: retrievalPrompt }).first().click();
	await shown(retrievalReply);
	const editor = await inspectEditor();
	const retrieved = await inspect('本轮输入');
	for (const [lines, text, range] of [
		['1–3', retrievalFile, [1, 1, 3, retrievalEnd.length + 1]],
		['2', retrievalLine, [2, 1, 2, retrievalLine.length + 1]],
	]) {
		await hitButton(retrieved, lines).click();
		const uri = workbenchFsPath(file);
		await page.waitForFunction(([s, path]) => s.selection()?.file === path, [editor, uri]);
		assert.deepEqual(await editor.evaluate(s => s.selection()), { file: uri, text, range });
		await screenshot('start-review-context-location-retrieval-' + lines);
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+w' : 'Control+w');
		await shown(retrievalReply);
	}
	report.checks.push('Real workspace search with loopback vectors submits and restores both the CRLF module and the matching indented line including trailing spaces after the index is turned off');
	const changed = retrievalFile + '\r\n// added later';
	await fs.writeFile(file, changed);
	const active = await editor.evaluate(s => s.active());
	await hitButton(retrieved, '2').click();
	await retrieved.locator('.studio-source-unavailable').waitFor();
	assert.equal(await editor.evaluate(s => s.active()), active);
	await editor.dispose();
	await reviewRetrieval('different');
	assert.equal(await fs.readFile(file, 'utf8'), changed);
	assert.deepEqual(report.embeddings, ['file', 'query']);
	assert.equal(report.requests, contextRequests + 2);
	assert.equal(git(['rev-parse', 'HEAD']), head);
	assert.deepEqual(await fs.readFile(path.join(repo, '.git/index')), index);
	assert.equal(git(['worktree', 'list', '--porcelain']), before);
	report.checks.push('Appending a line leaves both submitted snippets intact but changes both origin versions and blocks the stale location without reindexing or more requests');
	await fs.writeFile(file, 'FIXTURE_PRIVATE_CONTENT');
}

async function parserEdits() {
	const project = path.join(tmp, '普通项目');
	const file = path.join(project, relative);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await launch(project, 'parser');
	await assert.rejects(fs.stat(file), { code: 'ENOENT' });
	const approvals = '.monaco-dialog-box, .studio-edit-review, .studio-delete-approval, .chat-confirmation-widget-container[tabindex]';
	report.parserEdits = [];
	for (const item of parserCases) {
		await page.locator('.studio-new-button').click();
		await page.locator('.studio-welcome h1:visible').waitFor();
		const priorRequests = report.requests;
		// A final visibility check alone would miss an approval that appeared
		// and was then dismissed. Observe the entire request and its follow-up.
		const prompts = await page.evaluateHandle(selector => {
			const seen = new Set();
			const observer = new MutationObserver(records => {
				for (const record of records) {
					for (const node of record.addedNodes) {
						if (!(node instanceof Element)) { continue; }
						if (node.matches(selector)) { seen.add(node); }
						for (const prompt of node.querySelectorAll(selector)) { seen.add(prompt); }
					}
				}
			});
			observer.observe(document.body, { childList: true, subtree: true });
			return { count: () => seen.size, stop: () => observer.disconnect() };
		}, approvals);
		try {
			await send(item.prompt);
			const done = thread().getByText(item.reply, { exact: false }).last();
			const pending = page.locator(approvals + ', .quick-input-widget').filter({ visible: true });
			await done.or(pending).first().waitFor({ timeout: 25000 });
			assert.equal(await pending.count(), 0, item.id + ' unexpectedly requested approval or a file choice');
			await done.waitFor();
			const summary = thread().locator('.studio-file-changes');
			await summary.locator('.studio-files-body').waitFor();
			assert.equal(await summary.locator('.studio-files-toggle').innerText(), item.id === 'create' ? '已新增 1 个文件' : '已修改 1 个文件');
			assert.equal(await summary.locator('.studio-files-name').innerText(), 'parser.ts');
			assert.equal(await summary.locator('.studio-files-dir').innerText(), 'src');
			assert.equal(await summary.locator('.studio-files-file').getAttribute('title'), workbenchFsPath(file));
			assert.deepEqual(await summary.locator('.studio-files-diff .studio-files-added').allInnerTexts(), ['+' + item.added]);
			assert.deepEqual(await summary.locator('.studio-files-diff .studio-files-removed').allInnerTexts(), item.removed ? ['−' + item.removed] : []);
			assert.equal(report.requests, priorRequests + 2);
			assert.equal(await fs.readFile(file, 'utf8'), item.source);
			const count = await prompts.evaluate(p => p.count());
			assert.equal(count, 0, item.id + ' showed an approval prompt');
			report.parserEdits.push({ id: item.id, file: relative, approvals: count, added: item.added, removed: item.removed });
		} finally {
			await prompts.evaluate(p => p.stop());
			await prompts.dispose();
		}
	}
	assert.deepEqual(parseFields('a,"b,c","say ""hi""",,d'), ['a', 'b,c', 'say "hi"', '', 'd']);
	report.checks.push('New source, one edit_file, user-supplied rewrite and quoted-field implementation match disk and each chat summary without approvals');
	await page.locator('.studio-new-button').click();
	await page.locator('.studio-welcome h1:visible').waitFor();
	const prior = report.requests;
	await send(occupied.prompt);
	await shown('未新增文件。');
	await thread().getByText('路径已存在，未覆盖原文件。').filter({ visible: true }).first().waitFor({ timeout: 5000 });
	assert.equal(await thread().locator('.studio-file-changes').count(), 0);
	assert.equal(report.requests, prior + 3);
	assert.equal(await fs.readFile(occupied.file, 'utf8'), occupied.bytes);
	await screenshot('occupied-path');
	report.checks.push('A file created between a missing read and a write is preserved, withheld from the model and shown as already present');
}

try {
	await fs.mkdir(evidence, { recursive: true });
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const parserOnly = process.argv.includes('--parser-only');
	if (reviewUI || attributionOnly || undoRetry) {
		if (attributionOnly) { await attribution(); } else { await multiRoot(); }
		await app.close();
		report.status = 'passed';
		report.pass = true;
	} else {
		if (!parserOnly && !process.argv.includes('--git-only')) { await multiRoot(); await singleRoot(); }
		if (!parserOnly && !process.argv.includes('--multi-only') && ['linux', 'darwin'].includes(process.platform)) {
			await branches();
			await app.close();
		}
		if (!process.argv.includes('--git-only')) { await parserEdits(); }
	}
	assert.deepEqual(errors, []);
	await fs.writeFile(path.join(evidence, parserOnly && !attributionOnly ? 'parser-report.json' : 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	if (reviewUI || attributionOnly || undoRetry) {
		if (report.status !== 'blocked') { report.status = 'failed'; }
		report.pass = false;
		await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	}
	console.error(report, errors, await page?.evaluate(() => document.body.innerText.slice(0, 1600)).catch(() => {}));
	await screenshot('error').catch(() => {});
	throw error;
} finally {
	await app?.close().catch(() => {});
	server.close();
	server.closeAllConnections();
	await fs.rm(tmp, { recursive: true, force: true });
}
