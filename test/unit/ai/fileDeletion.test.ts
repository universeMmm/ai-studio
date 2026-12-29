/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { isSourceTarget, namedDeletionTargets } from '../../../src/vs/platform/ai/common/fileDeletion.js';
import { isSensitiveFile } from '../../../src/vs/platform/ai/common/sensitiveFiles.js';

suite('Named deletion instructions', () => {
	test('only a complete user imperative grants the named relative paths', () => {
		assert.deepEqual(namedDeletionTargets('请删除 `src/legacy.ts`。'), ['src/legacy.ts']);
		assert.deepEqual(namedDeletionTargets('请删除文件「旧 版本/页面.tsx」'), ['旧 版本/页面.tsx']);
		assert.deepEqual(namedDeletionTargets('删除「旧 版本/页面.tsx」'), ['旧 版本/页面.tsx']);
		assert.deepEqual(namedDeletionTargets('删除 src/a.ts、src/b.js、src/a.ts'), ['src/a.ts', 'src/b.js']);
		assert.deepEqual(namedDeletionTargets('Please delete the files "src/A File.ts" and src/old.py.'), ['src/A File.ts', 'src/old.py']);
	});

	test('negation, free-form prose, conditions, quotes and malformed lists require a separate decision', () => {
		for (const text of ['不要删除 src/a.ts', '如果无用，删除 src/a.ts', '请评估是否删除 src/a.ts', '删除 src/a.ts 吗？',
			'删除 src/a.ts 中的函数', '删除 src/a.ts，然后告诉我', '删除 src/a.ts\n不要删除另一个文件', '“删除 src/a.ts”',
			'do not delete src/a.ts', 'delete src/a.ts if safe', 'delete src/a.ts, not src/b.ts', 'delete /tmp/src/a.ts',
			'删除 src/*.ts', '删除 src/a.ts、../b.ts', '删除 src/.private/main.js', '删除 src/a.ts\u202e']) {
			assert.deepEqual(namedDeletionTargets(text), [], text);
		}
	});

	test('internal recovery directories and ambiguous paths are never source targets', () => {
		for (const name of ['folder/.AI-studio-rollback-abc/original', '.ai-studio-review-fixture/foo.ts', '.GIT/refs/test.ts']) {
			assert.equal(isSensitiveFile(name), true);
		}
		for (const name of ['', 'folder', 'file', '../folder.ts', 'a//file.ts', '.editor/main.ts', 'src/link.ts/', 'src/secret.ts',
			'/src/main.ts', '*.ts', 'src/m\nain.ts', 'src/a\\b.js', 'C:/src/main.ts', 'a.ts:stream.ts', 'a.txt']) {
			assert.equal(isSourceTarget(name), false, name);
		}
	});
});
