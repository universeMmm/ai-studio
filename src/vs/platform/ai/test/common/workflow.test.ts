/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { ExpectedError } from '../../../../base/common/errors.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { parseWorkflow, workflowFingerprint, workflowOutputKind, workflowSourceLimit, type WorkflowDefinition } from '../../common/workflow.js';

const read = { id: 'snapshot', type: 'read', path: 'src/示例.ts' } as const;
const edit = { id: 'replace', type: 'edit', path: read.path, from: read.id, needs: [read.id], before: 'old', after: 'new' } as const;
const write = { id: 'create', type: 'write', path: 'docs/new.md', content: '' } as const;
const check = { id: 'check', type: 'check', path: read.path, contains: 'new' } as const;
const command = { id: 'test', type: 'command', command: 'demo --version' } as const;
const skill = { id: 'inspect', type: 'skill', skill: '代码审阅' } as const;

function source(...steps: unknown[]): string {
	return JSON.stringify({ version: 1, name: '项目检查', steps });
}

suite('Workflow declarations', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('accepts all six steps, preserves a forward diamond and derives outputs from step types', () => {
		const definition: WorkflowDefinition = {
			version: 1, name: '项目检查',
			steps: [
				{ ...command, needs: [check.id, write.id], when: 'success' },
				{ ...check, needs: [edit.id], retries: 1 },
				{ ...write, needs: [edit.id], content: '  第一行 🌙\r\n第二行\n' },
				{ ...edit, needs: [read.id], title: '更新文件' },
				{ ...read, retries: 2 },
				{ ...skill, needs: [command.id], when: 'failure', retries: 0 },
			],
		};
		const parsed = parseWorkflow(JSON.stringify(definition));
		assert.deepStrictEqual(parsed, definition);
		assert.deepStrictEqual(parsed.steps.map(workflowOutputKind), ['summary', 'file', 'file', 'file', 'file', 'summary']);
	});

	test('requires strict JSON, a supported schema and unique keys even with escaped field names', () => {
		const valid = source(read);
		for (const invalid of [
			'', 'null', '[]', '{}', valid + ',', '/* note */' + valid, valid.slice(0, -1) + ',}',
			valid.replace('"version":1', '"version":"1"'), valid.replace('"version":1', '"version":2'),
			valid.replace('"name":', '"n\\u0061me":"first","name":'), valid.replace('"name":', '"__proto__":{},"name":'),
			'['.repeat(20000) + ']'.repeat(20000),
			source(), source(null), source([]), source({}), source({ ...read, type: 'run' }),
		]) {
			assert.throws(() => parseWorkflow(invalid), ExpectedError);
		}
		const duplicate = source(read, command).replace('"command":"demo', '"command":"discarded","comm\\u0061nd":"demo');
		assert.throws(() => parseWorkflow(duplicate), /第 2 步.*重复字段/);
	});

	test('rejects undeclared inputs, incompatible parameters and supplied execution state', () => {
		for (const invalid of [
			{ ...read, id: 'abc xyz' }, { ...read, id: 'a'.repeat(65) }, { ...read, title: null }, { ...read, title: '\u202e' },
			{ ...read, when: 'always' }, { ...read, path: undefined }, { ...read, content: '' }, { ...check, contains: '' },
			{ ...write, content: 123 }, { ...write, overwrite: true }, { ...command, approved: true }, { ...skill, output: 'file' },
			{ ...skill, fingerprint: 'old' }, { ...skill, path: 'demo' }, { ...read, needs: null }, { ...read, needs: 'a' },
			{ ...read, needs: [false] }, { ...read, needs: ['a', 'a'] }, { ...read, needs: [], when: 'failure' },
		]) {
			assert.throws(() => parseWorkflow(source(invalid)), /第 1 步/);
		}
	});

	test('checks omitted, duplicate and missing references at the declaring step', () => {
		assert.throws(() => parseWorkflow(source(read, { ...command, id: read.id })), /第 2 步.*id 重复/);
		assert.throws(() => parseWorkflow(source(read, { ...command, needs: [read.id, 'missing'] })), /第 2 步.*needs\[1\].*不存在/);
		assert.throws(() => parseWorkflow(source({ ...skill, when: 'failure' })), /第 1 步.*依赖/);
	});

	test('reports the exact directed cycle without its acyclic callers or finished siblings', () => {
		const node = (id: string, ...needs: string[]) => ({ ...read, id, needs });
		assert.throws(() => parseWorkflow(source(
			node('outer', 'leaf', 'inner'), node('leaf'), node('inner', 'a'), node('a', 'b'), node('b', 'leaf', 'c'), node('c', 'a')
		)), /循环依赖（a → b → c → a）/);
		assert.throws(() => parseWorkflow(source(node('自环', '自环'))), /循环依赖（自环 → 自环）/);
	});

	test('edits must directly depend on a read of the exact path and describe an actual replacement', () => {
		const via = { ...check, needs: [read.id] };
		for (const invalid of [
			{ ...edit, from: undefined }, { ...edit, from: via.id, needs: [via.id] }, { ...edit, needs: [via.id] },
			{ ...edit, path: read.path.toUpperCase() }, { ...edit, before: '' }, { ...edit, before: undefined },
			{ ...edit, after: undefined }, { ...edit, after: edit.before },
		]) {
			assert.throws(() => parseWorkflow(source(read, via, invalid)), /第 3 步/);
		}
		assert.strictEqual(parseWorkflow(source(read, { ...edit, after: '' }, write)).steps.length, 3);
	});

	test('limits retries to read, check and skill and never allows them on side effects', () => {
		for (const step of [read, check, skill]) {
			for (const retries of [-1, 3, 0.5, '1', null, false]) {
				assert.throws(() => parseWorkflow(source({ ...step, retries })), /retries/);
			}
		}
		for (const step of [edit, write, command]) {
			assert.throws(() => parseWorkflow(source(read, { ...step, retries: 0 })), /第 2 步/);
		}
	});

	test('only accepts literal, portable, non-sensitive project paths', () => {
		for (const path of [
			'', '.', '..', './a', 'src/../a', 'src//a', 'src/', '~/file', '/tmp/file', '\\\\share\\a', 'C:file', 'c:/file',
			'file:///x', 'vscode-remote://host/x', 'a\\b', 'a:b', 'a/%2e%2e/b', 'a/\0b', 'a/\u202eb', 'con.txt', 'a/b.',
			'a'.repeat(256), 'src/.GIT/config', 'dir/.env.local', '.ssh/config', 'cert.key', '.vscode/tasks.json', '.ai-studio/cache',
		]) {
			assert.throws(() => parseWorkflow(source({ ...read, path })), /第 1 步.*path/);
		}
		for (const step of [check, edit, write]) {
			assert.throws(() => parseWorkflow(source(read, { ...step, path: '.env' })), /第 2 步.*path/);
		}
	});

	test('bounds UTF-8 source and field sizes, step count and display labels', () => {
		const valid = source(read);
		const padded = valid + ' '.repeat(workflowSourceLimit - new TextEncoder().encode(valid).length);
		assert.strictEqual(parseWorkflow(padded).steps.length, 1);
		assert.throws(() => parseWorkflow(padded + ' '), /256 KiB/);
		const chain = Array.from({ length: 65 }, (_, i) => ({ ...read, id: 's' + i, needs: i < 63 ? ['s' + (i + 1)] : [] }));
		assert.strictEqual(parseWorkflow(source(...chain.slice(0, 64))).steps.length, 64);
		assert.throws(() => parseWorkflow(source(...chain)), /64/);
		const content = '🌙'.repeat(16384);
		assert.strictEqual(parseWorkflow(source({ ...write, content })).steps.length, 1);
		assert.throws(() => parseWorkflow(source({ ...write, content: content + 'x' })), /content/);
		for (const name of [' ', 'a'.repeat(129), '\n', '\ud800', null]) {
			assert.throws(() => parseWorkflow(JSON.stringify({ version: 1, name, steps: [read] })), /name/);
		}
	});

	test('commands stay on a single line and skills are bounded names', () => {
		for (const value of ['', ' ', 'x\ny', 'x\r', 'x\u2028y', 'x\0y', 'a'.repeat(4097)]) {
			assert.throws(() => parseWorkflow(source({ ...command, command: value })), /command/);
		}
		for (const value of ['', ' name', 'a/b', 'file:///a', 'a\\b', 'a'.repeat(129)]) {
			assert.throws(() => parseWorkflow(source({ ...skill, skill: value })), /skill/);
		}
	});

	test('never interpolates untrusted payloads in parse diagnostics', () => {
		const marker = 'PRIVATE_VALUE';
		for (const invalid of [
			'{"name":' + marker + '}', source({ ...read, path: '/tmp/' + marker }),
			source({ ...write, content: marker, [marker]: true }), source({ ...command, command: marker + '\n' }),
			source({ ...read, needs: [marker] }), source({ ...read, type: marker }),
		]) {
			assert.throws(() => parseWorkflow(invalid), error => error instanceof ExpectedError && !error.message.includes(marker));
		}
	});

	test('fingerprints the exact source including whitespace and non-ASCII changes', () => {
		const original = source(read);
		const fingerprint = workflowFingerprint(original);
		assert.match(fingerprint, /^[a-f0-9]{40}$/);
		assert.strictEqual(workflowFingerprint(source(read)), fingerprint);
		assert.notStrictEqual(workflowFingerprint(original + '\n'), fingerprint);
		assert.notStrictEqual(workflowFingerprint(original.replace('示例', '示范')), fingerprint);
	});
});
