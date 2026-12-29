/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { explicitWorkspacePaths, matchWorkspaceTargets, resolveUserWorkspaceTarget, resolveWorkspaceChoice, type WorkspaceTargetOptions } from '../../../src/vs/platform/ai/common/workspaceTargets.js';

const folders = [{ root: '/work/app-a', name: '甲' }, { root: '/work/应用 B', name: '乙' }];
const relative = 'src/parser.ts';
const a = '/work/app-a/' + relative;
const b = '/work/应用 B/' + relative;
const present = (...files: string[]): WorkspaceTargetOptions => ({ windows: false, exists: async path => files.includes(path) });

suite('Workspace file targets', () => {
	test('reconstructs only literal original paths for history without searching by basename', () => {
		const folder = folders[0];
		assert.deepEqual(explicitWorkspacePaths('打开“src/选中 File.ts”', folder, false), ['/work/app-a/src/选中 File.ts']);
		assert.deepEqual(explicitWorkspacePaths('read ' + a, folder, false), [a]);
		assert.deepEqual(explicitWorkspacePaths('open 甲/' + relative, folder, false), ['/work/app-a/甲/' + relative, a]);
		assert.deepEqual(explicitWorkspacePaths('edit src\\main.ts', { root: 'C:\\work', name: 'work' }, true), ['C:\\work\\src\\main.ts']);
		for (const input of ['open ' + b, 'open src/../main.ts', 'open ../main.ts', 'open src/.env', 'read a and b', 'open /work/app-ab/file.ts']) {
			assert.deepEqual(explicitWorkspacePaths(input, folder, false), [], input);
		}
	});

	test('one project, the only matching project, and no existing match stay distinct', async () => {
		const single = await matchWorkspaceTargets(relative, folders.slice(0, 1), present(a, b));
		assert.deepEqual(single, [{ ...folders[0], path: a, relativePath: relative, exists: true, label: '甲/src/parser.ts' }]);
		const unique = await matchWorkspaceTargets('./' + relative, folders, { ...present(b), allowCreate: true });
		assert.deepEqual(unique.map(t => t.path), [b]);
		assert.deepEqual(await matchWorkspaceTargets(relative, folders, present()), []);
	});

	test('an absolute path or project prefix from the model cannot resolve a conflict', async () => {
		for (const path of [relative, a, b, '甲/' + relative, '乙/' + relative, '应用 B/' + relative]) {
			const targets = await matchWorkspaceTargets(path, folders, present(a, b));
			assert.deepEqual(targets.map(t => t.label), ['甲/src/parser.ts', '乙/src/parser.ts'], path);
			for (const answer of ['乙', '应用 B', '乙/src/parser.ts', '「乙」', b]) {
				assert.equal(resolveWorkspaceChoice(targets, answer, false)?.path, b);
			}
			for (const answer of ['', '不修改', '甲、乙', '丙', '../乙', 'src/parser.ts']) {
				assert.equal(resolveWorkspaceChoice(targets, answer, false), undefined);
			}
		}
	});

	test('only a complete single project-qualified user request can select a project up front', async () => {
		const targets = await matchWorkspaceTargets(relative, folders, present(a, b));
		for (const instruction of ['乙/' + relative, b, '请修改文件“乙/src/parser.ts”。', '编辑「应用 B/src/parser.ts」', 'update "' + b + '"', 'edit \'乙/src/parser.ts\'', '读取 `乙/src/parser.ts`']) {
			assert.equal(resolveUserWorkspaceTarget(targets, instruction, false)?.path, b, instruction);
			const selected = await matchWorkspaceTargets(a, folders, { ...present(a, b), userPath: instruction });
			assert.deepEqual(selected.map(t => t.path), [b]);
		}
		for (const text of ['乙', '修改 src/parser.ts', '不要修改乙/src/parser.ts', '请修改 乙/src/parser.ts 和 甲/src/parser.ts',
			'修改乙/src/parser.ts.bak', '修改乙/src/parser.ts\n甲/src/parser.ts', '参考甲/src/parser.ts', '修改乙/../甲/src/parser.ts']) {
			assert.equal(resolveUserWorkspaceTarget(targets, text, false), undefined, text);
		}
	});

	test('new files require a project choice even for a model-provided absolute path', async () => {
		const candidates = await matchWorkspaceTargets(b, folders, { ...present(), allowCreate: true });
		assert.deepEqual(candidates.map(t => [t.path, t.exists]), [[a, false], [b, false]]);
		const conflict = await matchWorkspaceTargets(b, folders, { ...present(a), allowCreate: true });
		assert.deepEqual(conflict.map(t => [t.path, t.exists]), [[a, true], [b, false]]);
		const exact = { ...present(a), userPath: '新建 乙/src/parser.ts' };
		assert.deepEqual(await matchWorkspaceTargets(relative, folders, exact), []);
		assert.deepEqual(await matchWorkspaceTargets(relative, folders, { ...exact, allowCreate: true }), [candidates[1]]);
	});

	test('a bare user filename searches nested folders even when a model guessed a directory', async () => {
		const other = '/work/应用 B/lib/parser.ts';
		const options: WorkspaceTargetOptions = {
			...present(a, other), userPath: '修改 parser.ts',
			findByName: async (root, name) => {
				assert.equal(name, 'parser.ts');
				return root === folders[0].root ? [a, relative] : ['lib/parser.ts'];
			},
		};
		for (const modelPath of ['parser.ts', relative, a]) {
			const candidates = await matchWorkspaceTargets(modelPath, folders, options);
			assert.deepEqual(candidates.map(t => t.path), [a, other]);
			assert.equal(resolveWorkspaceChoice(candidates, '乙', false)?.path, other);
		}
	});

	test('duplicate folder labels and multiple nested filenames cannot be chosen by a shared name', async () => {
		const projects = folders.map(f => ({ ...f, name: '项目' }));
		const targets = await matchWorkspaceTargets(relative, projects, present(a, b));
		assert.notEqual(targets[0].label, targets[1].label);
		assert.equal(resolveWorkspaceChoice(targets, '项目', false), undefined);
		assert.equal(resolveWorkspaceChoice(targets, '项目/' + relative, false), undefined);
		assert.equal(resolveWorkspaceChoice(targets, targets[1].label, false)?.path, b);
		assert.equal(resolveWorkspaceChoice(targets, a, false)?.path, a);
		const extra = '/work/app-a/test/parser.ts';
		const nested = await matchWorkspaceTargets('parser.ts', folders, {
			...present(a, extra), findByName: async root => root === folders[0].root ? [a, extra] : [],
		});
		assert.equal(resolveWorkspaceChoice(nested, '甲', false), undefined);
		assert.equal(resolveWorkspaceChoice(nested, '甲/test/parser.ts', false)?.path, extra);
	});

	test('a directory named like a project remains a distinct candidate', async () => {
		const nested = '/work/app-a/乙/' + relative;
		const choices = await matchWorkspaceTargets('乙/' + relative, folders, present(nested, b));
		assert.deepEqual(choices.map(t => t.path), [nested, b]);
		assert.equal(resolveWorkspaceChoice(choices, '甲/乙/src/parser.ts', false)?.path, nested);
	});

	test('Windows accepts drive and separator variants, retaining project spelling, spaces and Chinese', async () => {
		const projects = [{ root: 'C:\\My Work\\Alpha', name: 'Frontend' }, { root: 'D:\\乙 目录', name: 'Backend' }];
		const targets = await matchWorkspaceTargets('c:/my work/ALPHA/Src/入口 文件.ts', projects, { windows: true, exists: async () => true });
		assert.deepEqual(targets.map(t => t.label), ['Frontend/Src/入口 文件.ts', 'Backend/Src/入口 文件.ts']);
		assert.equal(targets[1].path, 'D:\\乙 目录\\Src\\入口 文件.ts');
		for (const text of ['backend', 'BACKEND\\src\\入口 文件.TS', 'd:/乙 目录/SRC/入口 文件.ts']) {
			assert.equal(resolveWorkspaceChoice(targets, text, true), targets[1]);
		}
		assert.equal(resolveUserWorkspaceTarget(targets, '请修改“d:\\乙 目录\\src\\入口 文件.TS”', true), targets[1]);
		const posix = await matchWorkspaceTargets(relative, folders, present(a, b));
		assert.equal(resolveWorkspaceChoice(posix, 'APP-A', false), undefined);
	});

	test('unsafe or outside inputs cannot even probe the filesystem', async () => {
		const probes: string[] = [];
		const exists = async (path: string) => { probes.push(path); return true; };
		for (const path of ['', '.', '..', '../escape.ts', '/work/app-a-bad/src/parser.ts', '/work/app-a/../应用 B/file.ts',
			'src/../escape.ts', 'file:///work/app-a/test.ts', 'src//test.ts', '.env', 'src/xx\u0000.ts', 'src/xx\u202e.ts', '..\\escape.ts']) {
			await assert.rejects(matchWorkspaceTargets(path, folders, { exists, windows: false }), /路径无效/, path);
		}
		for (const path of ['C:src\\file.ts', '\\rooted.ts', 'D:\\repo\\x.ts', 'C:\\repo-copy\\x.ts',
			'..\\escape.ts', 'src/..\\escape.ts', 'src\\x.ts:ads', 'NUL.ts', 'src\\x.ts.', '\\\\?\\C:\\repo\\x.ts']) {
			await assert.rejects(matchWorkspaceTargets(path, [{ root: 'C:\\repo', name: 'app' }], { exists, windows: true }), /路径无效/, path);
		}
		assert.deepEqual(probes, []);
	});

	test('probe failures and invalid search results never create false uniqueness', async () => {
		await assert.rejects(matchWorkspaceTargets(relative, folders, {
			windows: false, exists: async path => { if (path === b) { throw new Error('denied'); } return true; },
		}), /denied/);
		for (const entry of ['../parser.ts', '/unrelated/parser.ts', b, 'lib/wrong.ts']) {
			await assert.rejects(matchWorkspaceTargets('parser.ts', folders, { ...present(a), findByName: async () => [entry] }));
		}
	});
});
