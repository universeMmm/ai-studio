/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { deepFreeze } from '../../../base/common/objects.js';
import type { AttemptEvidence, AttemptSide } from './attemptComparison.js';

export type PagingScenario = 'verified' | 'testsChanged' | 'differentEnvironment' | 'editedAfterCheck' | 'targetUnavailable' | 'notRun';
type Pair = Readonly<Record<AttemptSide, AttemptEvidence>>;

// An offline exhibit, never a real execution or an authorization to apply edits.
// test/unit/ai/attemptComparisonReplay.test.ts checks the excerpts, hashes and
// outcomes against the fixed proposals in three unrelated temporary repositories.
const file = 'src/page.mjs';
const before = `export function page(items, number, size) {
  const offset = number * size;
  return items.slice(offset, offset + size - 1);
}
`;
const A = before.replace('number * size', '(number - 1) * size');
const B = A.replace('offset + size - 1', 'offset + size');
const tests = `import assert from 'node:assert/strict';
import test from 'node:test';
import { page } from '../src/page.mjs';

test('case-1', () => assert.deepEqual(page([1, 2, 3, 4], 1, 2), [1, 2]));
test('case-2', () => assert.deepEqual(page([1, 2, 3], 2, 2), [3]));
test('case-3', () => assert.deepEqual(page([1, 2, 3], 3, 2), []));
`;
const testChange = { file: 'test/page.test.mjs', before: tests, after: tests.replace('page([1, 2, 3, 4], 1, 2)', '[1, 2]') } as const;

// Machine-local directory and file-version identities are replaced with
// SHA-256 of "paging-comparison/v1:" followed by the corresponding label.
const source = {
	ok: true, kind: 'fingerprint', tracked: 2, changed: 0, staged: 0, ignored: 0,
	commit: '396cf04c6b0c6c8e212ee07dfdcafa27048233ee',
	index: '47e8d94c243794a511516c019d04c654256ecd5e5221ad8148bf602aaf52ca9c',
	fingerprint: '9dc4643415325438c61d3d8fc285e1545e55f21d822f5d4bc7a5a643a654033e',
	sourceIdentity: '2fffa47edb15b2745ea021f0c221c4069d3a777400a89c558b95e9e5d060c789',
	repository: 'ab9a7126d2205cfc51dc96d07db4e6ba8b1b1cd70676fadc207c5a4c42f2a852',
} as const;
const fixedInputs = {
	model: 'd2f8c2756991430e6d954c66ef4871c059ad8d0cb4681f5cfe685ad2fe7a8896',
	parameters: 'e4ff491169b8a9ea78518a7972422b5a24d5e3790e0d9a9e5cbfb384d9b621e0',
	permissions: 'c75b1606ff6e4a337d403043d90344c8e47cef66ac466ec12a09f2d92f960923',
	fixed: '63b52d3b13548a50b97dfc1c65c5e7f666e29d32922b2eb33caecd6f8ebc0e39',
	complete: true,
};
const check = {
	status: 'completed', complete: true,
	command: 'c3dcb6c84af010ebbae5e2011076e9ac5b03bd3fb842778a2f9c9ed3ec550e67',
	environment: 'decf68a9ce7a8e86a1e150a001a8e9410ca5a8783ad6ad6cc79414eac2c33ba1',
	definitions: 'c8a76ad5336eb4212dd6e719109577e9078da9d4dbb85bb1260e97a67a37a361',
} as const;

function verified(side: AttemptSide) {
	const first = side === 'A';
	const repository = first ? 'c85b21c844c4f495cccefdfc91aabffff3722c8b62c25c577a5f59d6a498dddd' : 'de8ee7b64e48a2708fb216a3509ec17adcd0a0fbf03a213763ea0c61d27ea023';
	const sourceIdentity = first ? 'bdad0c2d0ed7b9989746ccac293900b675cad4d0a98038da71e11ba89a8cc589' : 'eac3b41f37b4b8adc7cc5414f26c8e468821e8e547ac0def33da7e33553a14f9';
	const revision = first ? 'b0d1accc78b733c21075ddcbadb5931441c697a6ed420ab9994fed30e3da490a' : 'e758b2a8ce3d5de0dd0ec10e8be45e4c64188fdd10c0e3f3d8104d6ee59be71d';
	return {
		status: 'completed', source, start: { ...source, repository, sourceIdentity }, target: 'current',
		patchRevision: revision, currentRevision: revision,
		inputs: { ...fixedInputs, selections: [{
			path: file, startLine: 2, startColumn: 1, endLine: first ? 2 : 3, endColumn: first ? 32 : 49,
			delivered: first ? '19bc1cec032881a553d3329de15c5b4ea465f6f6ef7b05d06222395eb0536cf1' : 'c2df3ee9397f83c3f2d006187f2a9645450356d64ce18f71d8e9fc7fc9a9cc70',
		}] },
		files: [{
			path: file, testDefinition: false, before: '8630f6d2f012a5ea9132ae696340fa6be99ec4b9753c20e4ebac0b4fd955d2a5',
			after: first ? '9aa46ee1a5b4b744638669909367f34e40b265aee2fde69bcc4c67a39819b375' : 'a0d9f2d66b666163ace31bb80141a392378c30d77c5dbc5685048fe349903452',
		}],
		original: {
			...check, repository, runId: 'original-' + side, revision: source.fingerprint,
			exitCode: 1, passed: ['case-3'], failed: ['case-1', 'case-2'],
		},
		verification: {
			...check, repository, runId: 'verify-' + side, revision, exitCode: first ? 1 : 0,
			passed: first ? ['case-2', 'case-3'] : ['case-1', 'case-2', 'case-3'], failed: first ? ['case-1'] : [],
		},
	} satisfies AttemptEvidence;
}

const cases: Readonly<Record<string, string>> = {
	'case-1': '第一页返回完整的两项',
	'case-2': '最后一页保留剩余的一项',
	'case-3': '超出末页时返回空列表',
};
// Only verbatim TAP result and count lines, without paths, logs or stacks.
const originalOutput = `合成案例 · 原始输出摘录
not ok 1 - case-1
not ok 2 - case-2
ok 3 - case-3
# tests 3
# pass 1
# fail 2`;
const passingOutput = `合成案例 · 原始输出摘录
ok 1 - case-1
ok 2 - case-2
ok 3 - case-3
# tests 3
# pass 3
# fail 0`;
const output: Readonly<Record<string, string>> = {
	'original-A': originalOutput, 'original-B': originalOutput,
	'verify-A': `合成案例 · 原始输出摘录
not ok 1 - case-1
ok 2 - case-2
ok 3 - case-3
# tests 3
# pass 2
# fail 1`,
	'verify-B': passingOutput, 'tampered-B': passingOutput, 'environment-B': passingOutput, 'restored-B': passingOutput,
};
const evidence = { A: verified('A'), B: verified('B') };

export const pagingComparison = deepFreeze({
	version: 1,
	description: '离线合成案例。两份修改来自固定样例，检查结果摘录自本地演练。没有调用模型，也不会改动当前项目。',
	question: '修复分页函数。页码从 1 开始，整页应返回 size 条，最后一页保留剩余项。',
	command: 'node --test --test-reporter=tap test/page.test.mjs',
	file, before, after: { A, B }, evidence, cases, output, testChange,
} as const);

/** Example conditions only. No I/O, model request, workspace access or execution. */
export function pagingScenario(kind: PagingScenario = 'verified'): Pair {
	const { A, B } = evidence;
	switch (kind) {
		case 'verified': return evidence;
		case 'testsChanged': {
			const revision = 'bc554bf93076b8034fedb4a3e9e153cad061d85d21305ac6a1c04d9d81ec9c41';
			const definitions = 'feab5da55e63b4e6f0273de5861198f080ba00d5b765cbd8f1e09da97269e6ea';
			return { A, B: {
				...B, patchRevision: revision, currentRevision: revision,
				files: [...B.files, { path: testChange.file, before: check.definitions, after: definitions, testDefinition: true }],
				verification: { ...B.verification, runId: 'tampered-B', definitions, revision },
			} };
		}
		case 'differentEnvironment': return { A, B: { ...B, verification: {
			...B.verification, runId: 'environment-B', environment: '3595dedc4feb89d73a4adf8657ae76425b444e2862f78a7a47e6c132052358ac',
		} } };
		case 'editedAfterCheck': return { A, B: { ...B, currentRevision: '184a3c24e43476dbc42eeea26330e8e54138e8e9394a1e042a3971e03188e2a0' } };
		case 'targetUnavailable': return {
			A: { ...A, target: 'changed' },
			B: { ...B, target: 'changed', verification: { ...B.verification, runId: 'restored-B' } },
		};
		case 'notRun': return { A, B: { ...B, verification: { status: 'notRun', reason: 'sandbox' } } };
	}
}
