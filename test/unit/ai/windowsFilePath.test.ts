/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { URI } from '../../../src/vs/base/common/uri.js';
import { nativeFileOperation, normalizeFileRealpath, StudioFileDenied } from '../../../src/vs/platform/ai/browser/studioFileEdits.js';
import { nativeFilePlatform, type NativeFileRequest } from '../../../src/vs/platform/ai/common/nativeFileRequest.js';
import { isWithinFileRoot, physicalFile, samePhysicalFile } from '../../../src/vs/platform/ai/common/physicalFile.js';
import { isWindowsFileRelative, isWindowsFileRoot, sameWindowsFilePath } from '../../../src/vs/platform/ai/common/windowsFilePath.js';
import { nativeFileHelperName } from '../../../src/vs/platform/ai/node/nativeFile.js';
import { windowsGitPath } from '../../../src/vs/platform/ai/node/windowsGit.js';

suite('Windows native file path rules', () => {
	test('the host and its helper name support Windows x64 without changing POSIX names', () => {
		const windows = process.platform === 'win32';
		assert.equal(nativeFilePlatform, process.platform === 'darwin' || process.platform === 'linux' || windows && process.arch === 'x64');
		assert.equal(nativeFileHelperName, 'ai-file-' + process.platform + '-' + process.arch + (windows ? '.exe' : ''));
	});

	test('Git pointers preserve every component and normalize only slashes and drive letters', () => {
		assert.equal(windowsGitPath('D:/Git Repo/乙/.git/worktrees/Branch-A'), 'd:\\Git Repo\\乙\\.git\\worktrees\\Branch-A');
		assert.equal(windowsGitPath('d:\\Git Repo/乙/.git'), 'd:\\Git Repo\\乙\\.git');
		for (const value of ['relative', 'C:relative', 'D:/path/../dst', 'D:/path//dst', 'D:/path/NUL', 'D:/path/file:stream',
			'//server/share/repo', '//?/C:/repo', 'D:/root/PROJEC~1', 'D:/path/a\n']) {
			assert.equal(windowsGitPath(value), undefined, value);
		}
	});

	test('accepts only absolute local drives and uses slash-separated paths below the root', () => {
		for (const root of ['C:\\', 'c:\\space allowed\\乙 工作区', 'D:\\你好😀\\src']) { assert.ok(isWindowsFileRoot(root)); }
		for (const relative of ['one.ts', 'src/中文 目录/文件😀.ts', 'foo/.editorconfig', 'project/COM10.txt']) { assert.ok(isWindowsFileRelative(relative)); }
		for (const path of ['', 'C:', 'D:other', '\\local', '/file', 'C:/dir', 'C:\\dir\\', '\\\\server\\share', '//server/share',
			'\\\\?\\C:\\dir', '\\\\.\\pipe\\file', '\\??\\c:\\folder', 'C:\\\\extra', '/c:/home', 'file:///C:/root']) {
			assert.equal(isWindowsFileRoot(path), false, path);
		}
		for (const path of ['C:/dir', 'D:\\file', 'dir\\file.ts', '/outside', 'dir//file', 'src/main.ts/', './main.ts']) {
			assert.equal(isWindowsFileRelative(path), false, path);
		}
	});

	test('blocks ambiguous names, aliases, stream syntax and invisible controls before normalization', () => {
		for (const name of ['.', '..', 'foo.', 'foo ', ' name', 'x:stream', 'a|b', 'foo*', 'a"b', 'file?', 'x\u0000y', 'a\nb', 'a\u202eb', 'a\ud800b',
			'CON', 'con.txt', 'cOnIn$.tmp', 'ConOut$', 'NUL .txt', 'aux.js', 'CLOCK$', 'LPT0.txt', 'Lpt9.log', 'COM¹', 'lpt²', 'cOM³.py', 'PrN',
			'PROGRA~1', 'LONGFI~4.TXT', 'x'.repeat(256)]) {
			assert.equal(isWindowsFileRelative('src/' + name + '/child.txt'), false, name);
			assert.equal(isWindowsFileRoot('C:\\workspace\\' + name + '\\child.txt'), false, name);
		}
		assert.ok(isWindowsFileRelative('a/'.repeat(63) + 'b'));
		assert.equal(isWindowsFileRelative('a/'.repeat(64) + 'b'), false);
	});

	test('folds drive case only and refuses equal aliases or equal malformed roots', () => {
		assert.ok(sameWindowsFilePath('C:\\项目\\Source', 'c:\\项目\\Source'));
		assert.ok(sameWindowsFilePath('D:\\', 'd:\\'));
		assert.equal(sameWindowsFilePath('C:\\项目\\Source', 'c:\\项目\\source'), false);
		assert.equal(sameWindowsFilePath('C:\\项目', 'D:\\项目'), false);
		for (const path of ['', '\\\\server\\share', 'C:relative', 'c:\\..\\file']) {
			assert.equal(sameWindowsFilePath(path, path), false);
		}
	});

	test('Windows provider realpaths with native separators reach the most specific root as one relative path', async function () {
		if (process.platform !== 'win32' || process.arch !== 'x64') { this.skip(); }
		const outer = URI.file('C:\\workspace');
		const root = normalizeFileRealpath(outer.with({ path: 'C:\\workspace\\乙' }));
		const file = normalizeFileRealpath(outer.with({ path: 'c:\\workspace\\乙\\src\\页面.ts' }));
		assert.ok(root && file);
		assert.equal(file.path, '/c:/workspace/乙/src/页面.ts');
		const url = URI.file('C:\\workspace\\乙\\src\\页面.ts');
		assert.equal(isWithinFileRoot(file, outer), true);
		assert.equal(isWithinFileRoot(url, root), true);
		assert.equal(isWithinFileRoot(url, URI.file('c:\\Workspace\\乙')), false);
		assert.equal(isWithinFileRoot(url, URI.file('c:\\work')), false);
		assert.equal(isWithinFileRoot(url.with({ query: 'x' }), outer), false);
		assert.equal(isWithinFileRoot(url.with({ scheme: 'remote' }), outer), false);
		assert.equal(isWithinFileRoot(URI.file('C:\\workspace\\..\\private.txt'), outer), false);
		const provider = { realpath: async () => url.with({ path: 'C:\\workspace\\乙\\src\\页面.ts' }) };
		assert.equal((await physicalFile(provider, url))?.path, file.path);
		assert.equal(await samePhysicalFile(provider, url), true);
		assert.equal(await samePhysicalFile(provider, URI.file('C:\\workspace\\乙\\SRC\\页面.ts')), false);
		assert.equal(normalizeFileRealpath(outer.with({ path: '\\\\server\\share\\doc' })), undefined);
		assert.equal(normalizeFileRealpath(outer.with({ fragment: 'part' })), undefined);
		const prior = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		const calls: NativeFileRequest[] = [];
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: {
			async invoke(channel: string, request: NativeFileRequest) {
				assert.equal(channel, 'vscode:ai-studio:workspaceFile');
				calls.push(request);
				return { ok: false, reason: 'notFound' };
			},
		} } });
		try {
			assert.equal(await nativeFileOperation([outer, root], file), undefined);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].root, 'c:\\workspace\\乙');
			assert.equal(calls[0].path, 'src/页面.ts');
		} finally {
			if (prior) { Object.defineProperty(globalThis, 'vscode', prior); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});

	test('physical source checks do not accept missing, redirected or nonlocal results', async () => {
		const file = URI.file(process.platform === 'win32' ? 'C:\\workspace\\main.ts' : '/workspace/main.ts');
		const same = (result?: URI) => samePhysicalFile({ realpath: async () => result }, file);
		assert.equal(await same(file), true);
		assert.equal(await same(), false);
		for (const invalid of [file.with({ authority: 'remote' }), file.with({ query: 'q' }), file.with({ fragment: 'f' }),
			file.with({ scheme: 'other' }), URI.joinPath(file, '../other.ts')]) {
			assert.equal(await same(invalid), false);
			assert.equal(await samePhysicalFile({ realpath: async () => undefined }, invalid), false);
		}
	});

	test('decorated and non-local resources cannot be converted to ordinary workspace IPC operations', async () => {
		const root = URI.file(process.platform === 'win32' ? 'C:\\project' : '/project');
		const file = URI.joinPath(root, 'a.txt');
		const prior = Object.getOwnPropertyDescriptor(globalThis, 'vscode');
		let calls = 0;
		Object.defineProperty(globalThis, 'vscode', { configurable: true, value: { ipcRenderer: { invoke() { calls++; } } } });
		try {
			for (const patch of [{ query: 'q' }, { fragment: 'f' }, { authority: 'host' }, { scheme: 'vscode-remote' }]) {
				await assert.rejects(nativeFileOperation([root], file.with(patch)), StudioFileDenied);
				await assert.rejects(nativeFileOperation([root.with(patch)], file), StudioFileDenied);
			}
			assert.equal(calls, 0);
		} finally {
			if (prior) { Object.defineProperty(globalThis, 'vscode', prior); }
			else { Reflect.deleteProperty(globalThis, 'vscode'); }
		}
	});
});
