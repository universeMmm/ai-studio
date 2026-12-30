/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { isEqualOrParent } from '../../../src/vs/base/common/resources.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { DiffGroup } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { auditKey, ToolAudit } from '../../../src/vs/platform/ai/common/toolAudit.js';
import { type IWorkspaceContextService, WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { auditAction, auditView } from '../../../src/vs/workbench/contrib/aiContextView/browser/studioAudit.js';

const session = 'session-private', request = 'request-private', call = 'call-private';
const canary = 'sk-studio-SYNTHETIC-audit-392765';
const base = URI.file(isWindows ? 'C:\\private root' : '/private root');
const path = (index: number, name = 'src/parser.ts') => URI.joinPath(base, String(index), name).fsPath;
const left = path(0), right = path(1);

function workspace(...names: string[]) {
	const folders = names.map((name, index) => new WorkspaceFolder({ name, index, uri: URI.joinPath(base, String(index)) }));
	return upcastPartial<IWorkspaceContextService>({
		getWorkspace: () => ({ id: 'fixture', folders }),
		getWorkspaceFolder: uri => folders.find(folder => isEqualOrParent(uri, folder.uri)) ?? null,
	});
}

function group(sessionId: string, ...paths: string[]): DiffGroup {
	return {
		id: 'group', sessionId, chatMessageId: request, createdAt: Date.now(),
		hunks: paths.map((filePath, index) => ({
			id: 'hunk-' + index, filePath, relativePath: canary, status: 'applied', originalText: canary, modifiedText: canary,
			originalStartLine: 1, originalEndLine: 1, modifiedStartLine: 1, modifiedEndLine: 1,
		})),
	};
}

suite('Studio audit presentation', () => {
	let audit: ToolAudit;
	setup(() => { audit = new ToolAudit(); });
	teardown(() => audit.dispose());

	test('a restarted session separates concurrent calls with a repeated tool ID and keeps approvals distinct from outcomes', () => {
		const write = audit.begin(session, request, call, 'write_file', 'workspace', false)!;
		const child = audit.begin(session, request, call, 'run_command', 'isolated', true)!;
		write.record('requested', 'review', left);
		child.record('requested', 'user');
		child.record('approved', 'user');
		write.record('approved', 'review', left);
		write.record('started');
		child.record('started');
		child.record('failed');
		write.record('committed', undefined, left, 'hunk-0');
		write.record('completed');
		audit.review(session, request, left, 'hunk-0', 'restored');
		const saved = audit.serialize();
		audit.dispose();
		audit = new ToolAudit();
		audit.load(saved);
		const groups = [group(session, left)];
		const view = () => auditView(session, audit.list(session), groups, ['previous', request], workspace('甲'));
		const { files, operations, source } = view();
		assert.deepEqual([...files.values()], ['src/parser.ts']);
		assert.deepEqual(operations.map(item => [item.turn, item.scope, item.number]), [['第 2 轮', '工作区', 1], ['第 2 轮', '隔离目录', 2]]);
		const [edited, failed] = operations.map(item => item.events);
		assert.deepEqual(edited.map(auditAction), ['已请求', '已批准', '开始执行', '已写入', '已完成', '已恢复']);
		assert.deepEqual(edited.map(source), ['', '差异审查', '', '差异 1', '', '差异 1']);
		assert.ok(failed.every(event => event.delegated));
		assert.deepEqual(failed.map(auditAction), ['已请求', '已批准', '开始执行', '执行失败']);
		assert.deepEqual(failed.map(source), ['', '用户确认', '', '']);
		audit.forget(session);
		assert.equal(view().files.size, 0);
		assert.deepEqual(view().operations, []);
	});

	test('file filters preserve unscoped decisions and sort by the latest visible event across interleaved operations', () => {
		const write = audit.begin(session, request, call, 'write_file', 'workspace', false)!;
		const read = audit.begin(session, 'unknown', 'read', 'read_file', 'workspace', false)!;
		write.record('approved', 'policy');
		write.record('started');
		write.record('committed', undefined, left, 'first');
		write.record('committed', undefined, right, 'second');
		write.record('completed');
		read.record('requested', 'user', left);
		read.record('denied', 'user');
		audit.review(session, request, right, 'second', 'reverted');
		const view = (file?: string) => auditView(session, audit.list(session), [group(session, left, right)], [request], workspace('甲', '乙'), file);
		assert.deepEqual([...view().files.values()], ['甲 / src/parser.ts', '乙 / src/parser.ts']);
		const selection = view(auditKey(left));
		assert.deepEqual(selection.operations.map(item => item.number), [2, 1]);
		assert.equal(selection.operations[0].turn, '请求 2');
		assert.deepEqual(selection.operations[0].events.map(selection.source), ['', '']);
		assert.deepEqual(selection.operations[1].events.map(event => event.sequence), [1, 2, 3, 5]);
		assert.deepEqual(view(auditKey(right)).operations.map(item => item.events), [audit.list(session, right)]);
		assert.deepEqual(view(auditKey('removed')).operations, view().operations);
	});

	test('duplicates stay distinct even when the third filename matches an alias and the diff order changes', () => {
		const paths = [left, right, path(0, 'src/parser.ts（文件 2）')];
		for (const file of paths) { audit.begin(session, request, call, 'write_file', 'workspace', false)!.record('approved', 'policy', file); }
		const view = (order: string[]) => auditView(session, audit.list(session), [group(session, ...order)], [request], workspace('同名', '同名'));
		const names = [...view(paths).files.values()];
		assert.equal(new Set(names).size, paths.length);
		assert.ok(names.every(label => label.includes('同名 / src/parser.ts')));
		assert.deepEqual(names, [...view([...paths].reverse()).files.values()]);
	});

	test('foreign sessions, protected paths, synthetic secrets, control characters and missing diffs never supply file labels', () => {
		const missing = path(0, 'unlinked.txt');
		const blocked = ['.env', '.git/config', 'credentials.txt', 'hidden\u202e.txt', canary, 'ACCESS_TOKEN=private'].map(name => path(0, name));
		blocked.push(URI.joinPath(base, 'outside.txt').fsPath);
		for (const file of [missing, ...blocked]) { audit.begin(session, request, call, 'read_file', 'workspace', false)!.record('requested', 'user', file); }
		audit.begin('foreign', request, call, 'read_file', 'workspace', false)!.record('requested', 'user', left);
		const events = [...audit.list(session), ...audit.list('foreign')];
		const view = auditView(session, events, [group('foreign', missing), group(session, ...blocked)], [], workspace('甲'));
		assert.equal(view.operations.length, blocked.length + 1);
		assert.equal(view.files.size, blocked.length + 1);
		assert.ok([...view.files.values()].every(label => /^文件 \d+$/.test(label)));
		assert.ok(!JSON.stringify(view.operations).includes(canary));
	});
});
