/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { URI } from '../../../../src/vs/base/common/uri.js';
import type { CommandApprovalRequest } from '../../../../src/vs/platform/ai/browser/aiAgentService.js';
import type { IStudioFileEdits, StudioEditReview } from '../../../../src/vs/platform/ai/browser/studioFileEdits.js';
import type { DelegationRecord } from '../../../../src/vs/platform/ai/common/delegation.js';
import type { createTeamLoopback } from './teamLoopback.js';

export const draftTasks = [
	'nested draft pending', 'nested draft discarded', 'nested draft saved', 'nested draft reopened',
	'nested draft resaved', 'nested draft cross', 'nested draft refreshed', 'nested draft retry',
	'nested draft revoked', 'nested draft general',
] as const;
export type DraftTask = typeof draftTasks[number];

export function isDraftTask(scenario: string): scenario is DraftTask {
	return draftTasks.some(item => item === scenario);
}

export function teamEditor(path: string, original: string) {
	let document: string | undefined = original;
	let version = 1;
	const state = (value: string | undefined) => { document = value; version++; };
	const files: Pick<IStudioFileEdits, 'isDirty' | 'dirtyDocument'> = {
		isDirty: uri => uri.fsPath === path && document !== undefined,
		async dirtyDocument(uri) {
			if (uri.fsPath !== path || document === undefined) { return; }
			const seen = version;
			const value = document;
			return {
				id: 'draft', uri, value, eol: '\n', version: seen, isCurrent: () => seen === version,
				apply(after) {
					assert.equal(seen, version);
					state(after);
					return () => state(value);
				},
			};
		},
	};
	return { path, original, files, state, get document() { return document; } };
}

/** The real check deliberately accepts the old disk version as well. A zero
 * exit alone must not validate work that only exists in the editor. */
export async function prepareTeamDraft(scenario: DraftTask, root: URI, loop: Awaited<ReturnType<typeof createTeamLoopback>>, command: string) {
	const path = join(root.fsPath, 'login.cjs');
	const disk = 'exports.version = "DISK";\n';
	const original = '// keep unsaved note\n' + disk;
	const test = 'console.log("READ_VERSION_" + require("./login.cjs").version);\n';
	const cross = scenario === 'nested draft cross';
	const reopened = scenario === 'nested draft reopened';
	const resaved = scenario === 'nested draft resaved';
	const retry = scenario === 'nested draft retry';
	const refreshes = scenario === 'nested draft refreshed' ? 2 : 0;
	const revoked = scenario === 'nested draft revoked';
	const general = scenario === 'nested draft general';
	const pending = cross || general || scenario === 'nested draft pending';
	const saved = scenario === 'nested draft saved' || !!refreshes || retry;
	const before = (index: number) => '// later note\n'.repeat(index) + original;
	const after = (index: number) => before(index).replace('DISK', 'EDITED');
	const edited = after(refreshes);
	const revised = edited + '// newer draft\n';
	await writeFile(path, disk);
	await writeFile(join(root.fsPath, 'login.test.cjs'), test);
	const editor = teamEditor(path, original);
	const { files, state } = editor;
	const events: string[] = [];
	const read = { tool: 'read_file', input: { path: 'login.cjs' } };
	loop.enqueue('coordinator', { tool: 'Agent', input: {
		member: '成员 2', name: 'editor', description: '修改和验证', prompt: '修改和验证', subagent_type: 'general-purpose',
	} });
	if (cross) {
		loop.enqueue('coordinator', { tool: 'Agent', input: {
			member: '成员 3', name: 'tester', description: '检查', prompt: '检查', subagent_type: 'general-purpose', dependsOn: ['editor'],
		} });
	}
	loop.enqueue('coordinator', { text: '已修改，测试通过。' });
	loop.enqueue('view', { tool: 'Agent', input: { name: 'update', description: '编辑', prompt: '编辑', subagent_type: 'general-purpose' } },
		read, { tool: 'edit_file', input: { path: 'login.cjs', old_string: '"DISK"', new_string: '"EDITED"' } },
		{ text: '编辑完成。', beforeReply: async () => {
			assert.equal(await readFile(path, 'utf8'), disk);
			assert.equal(editor.document, edited);
			if (pending || retry) { return; }
			if (scenario !== 'nested draft discarded') { await writeFile(path, edited); }
			state(undefined);
		} });
	if (cross) { loop.enqueue('view', { text: '修改已交接。' }); }
	const tester = cross ? 'check' : 'view';
	loop.enqueue(tester, { tool: 'Agent', input: {
		name: 'verify', description: '验证', prompt: '检查改动', subagent_type: general ? 'general-purpose' : 'verification', dependsOn: cross ? [] : ['update'],
	} }, { tool: 'run_command', input: { command } });
	if (retry) {
		loop.enqueue(tester, { tool: 'run_command', input: { command }, beforeReply: async () => {
			assert.deepEqual(events, ['editor']);
			assert.equal(editor.document, edited);
			await writeFile(path, edited);
			state(undefined);
		} });
	}
	loop.enqueue(tester, { text: 'ALL_PASSED' }, { text: 'DONE' });
	return {
		files,
		members: cross ? ['view', 'check'] : ['view'],
		review(item: StudioEditReview) {
			const index = events.length;
			events.push('editor');
			if (item.uri.fsPath !== path || !item.dirty || item.before !== before(index) || item.after !== after(index)
				|| item.refreshed !== (index > 0) || item.teamRequester?.model !== '模型B' || item.teamRequester.role !== '成员 2' || item.teamRequester.ordinal !== 1) { return false; }
			if (index < refreshes) { state(before(index + 1)); }
			return true;
		},
		async approve(event: CommandApprovalRequest) {
			events.push(event.kind);
			if (reopened) { state(revised); }
			if (resaved) { await writeFile(path, revised); }
			return event.kind === 'command' && event.command === command && event.cwd === root.fsPath && event.sandbox === 'required'
				&& event.teamRequester?.ordinal === 2 && event.teamRequester.model === '模型B' && !event.stdoutFile;
		},
		async beforeRun() {
			assert.equal(await readFile(path, 'utf8'), edited);
			assert.equal(await readFile(join(root.fsPath, 'login.test.cjs'), 'utf8'), test);
		},
		async verify(rows: readonly DelegationRecord[], visible: string, runs: readonly { exitCode: number; stdout: string }[]) {
			const detail = JSON.stringify({ events, stdout: runs.map(run => run.stdout.slice(0, 70)), visible });
			assert.equal(await readFile(path, 'utf8'), resaved ? revised : saved || reopened || revoked ? edited : disk);
			assert.equal(editor.document, reopened ? revised : pending ? edited : undefined);
			assert.equal(rows.length, cross ? 2 : 1, detail);
			const status = saved ? 'completed' : 'error';
			assert.deepEqual(rows.flatMap(row => row.children?.map(child => child.status) ?? []), ['completed', status], detail);
			if (cross) { assert.equal(rows[0].status, 'completed', detail); }
			const result = rows.at(-1)!;
			assert.equal(result.status, status, detail);
			assert.equal(result.teamCommandNotRun, saved ? undefined : 'test', detail);
			assert.equal(result.children?.at(-1)?.teamCommandNotRun, saved ? undefined : 'test', detail);
			const expected = Array<string>(refreshes + 1).fill('editor');
			if (saved || reopened || resaved || revoked) { expected.push('command'); }
			assert.deepEqual(events, expected, detail);
			assert.equal(visible, saved ? '已修改，测试通过。' : '', detail);
			assert.equal(runs.length, saved ? 1 : 0, detail);
			if (saved) {
				assert.equal(runs[0].exitCode, 0);
				assert.match(runs[0].stdout, /READ_VERSION_EDITED/);
			} else {
				assert.match(result.teamToolFailure ?? '', revoked ? /读取权限/ : /未保存|磁盘版本/);
				assert.equal(result.children?.at(-1)?.commands, undefined);
			}
		},
	};
}
