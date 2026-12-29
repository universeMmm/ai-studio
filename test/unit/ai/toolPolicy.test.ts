/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { getAgentTools } from '../../../src/vs/platform/ai/common/agentTools.js';
import { getBuiltInTools } from '../../../src/vs/platform/ai/common/aiTools.js';
import { allowedInPlan, allowedInReadOnly, classifyTool, isParallelRead, resolveToolPolicy } from '../../../src/vs/platform/ai/common/toolPolicy.js';

const tools = [...getBuiltInTools(), ...getAgentTools()];
const names = tools.map(tool => tool.name);
const workspaceReads = ['read_file', 'NotebookRead', 'search_content', 'search_files', 'search_pattern', 'list_directory', 'read_lints'];
const localReads = [...workspaceReads, 'TaskGet', 'TaskList', 'LocalMemoryRecall'];
const webReads = ['web_fetch', 'web_search'];

suite('Tool policy', () => {
	test('every provider-visible built-in and agent tool has an explicit capability and scope outside the schema', () => {
		const groups = [
			['read', 'workspace', workspaceReads],
			['write', 'workspace', ['write_file', 'edit_file', 'delete_file', 'NotebookEdit']],
			['execute', 'workspace', ['run_command']],
			['network', 'web', webReads],
			['read', 'task', ['TaskGet', 'TaskList']],
			['write', 'task', ['TaskCreate', 'TaskUpdate']],
			['execute', 'agent', ['Agent']],
			['write', 'agent', ['SendMessage', 'BackgroundTask']],
			['read', 'memory', ['LocalMemoryRecall']],
			['read', 'skill', ['Skill']],
			['interact', 'memory', ['ProposeProjectMemory']],
			['interact', 'session', ['AskUserQuestion', 'ExitPlanMode']],
			['write', 'session', ['EnterPlanMode']],
		] as const;
		assert.deepEqual([...names].sort(), groups.flatMap(([, , group]) => [...group]).sort());
		for (const [capability, scope, group] of groups) {
			for (const name of group) {
				const policy = classifyTool(name);
				assert.equal(policy.capability, capability, name);
				assert.equal(policy.scope, scope, name);
			}
		}
		for (const tool of tools) {
			assert.deepEqual(Object.keys(tool).sort(), ['description', 'input_schema', 'name'], tool.name);
		}
	});

	test('parallel, planning and local read-only permissions match their independent existing lists', () => {
		assert.deepEqual(names.filter(name => isParallelRead(name)).sort(), [...localReads, ...webReads].sort());
		assert.deepEqual(names.filter(name => allowedInPlan(name)).sort(), [...localReads, ...webReads, 'AskUserQuestion', 'ExitPlanMode'].sort());
		assert.deepEqual(names.filter(name => allowedInReadOnly(name)).sort(), [...localReads, 'AskUserQuestion'].sort());
		for (const name of names) {
			const expected = localReads.includes(name) || name === 'AskUserQuestion' ? 'allow' : 'deny';
			assert.equal(resolveToolPolicy(name, { readOnly: true, planMode: true, rule: 'allow', verifiedExistence: 'present' }), expected, name);
		}
		assert.equal(resolveToolPolicy('web_fetch', { planMode: true }), 'allow');
		assert.equal(resolveToolPolicy('ExitPlanMode', { planMode: true }), 'allow');
		assert.equal(resolveToolPolicy('ExitPlanMode', { rule: 'allow' }), 'deny');
	});

	test('verified absence permits only a new write and never turns a patch into a creation', () => {
		const create = { verifiedExistence: 'absent' } as const;
		const exists = { verifiedExistence: 'present' } as const;
		assert.equal(classifyTool('write_file').fileOperation, 'unverified');
		assert.equal(resolveToolPolicy('write_file', { rule: 'allow' }), 'deny');
		assert.equal(classifyTool('write_file', create).fileOperation, 'create');
		assert.equal(resolveToolPolicy('write_file', create), 'allow');
		assert.equal(classifyTool('write_file', exists).fileOperation, 'overwrite');
		assert.equal(resolveToolPolicy('write_file', exists), 'allow');
		assert.equal(resolveToolPolicy('write_file', { ...exists, required: 'confirm', rule: 'allow' }), 'confirm');
		assert.equal(classifyTool('edit_file', exists).fileOperation, 'edit');
		assert.equal(resolveToolPolicy('edit_file', exists), 'allow');
		assert.equal(resolveToolPolicy('edit_file', create), 'deny');
		assert.equal(resolveToolPolicy('edit_file'), 'deny');
		assert.equal(resolveToolPolicy('NotebookEdit', exists), 'confirm');
		assert.equal(resolveToolPolicy('NotebookEdit', { ...exists, rule: 'allow' }), 'confirm');
		assert.equal(resolveToolPolicy('NotebookEdit', create), 'deny');
		assert.equal(resolveToolPolicy('delete_file', create), 'deny');
		assert.equal(resolveToolPolicy('delete_file', exists), 'confirm');
		assert.equal(resolveToolPolicy('delete_file', { ...exists, required: 'allow' }), 'allow');
		assert.equal(resolveToolPolicy('delete_file', { ...exists, required: 'allow', readOnly: true }), 'deny');
		assert.equal(classifyTool('TaskCreate', create).fileOperation, undefined);
		assert.equal(classifyTool('write_file').fileOperation, 'unverified');
	});

	test('unknown names including object keys fail closed even with permissive rules', () => {
		for (const name of ['', 'Read_File', 'read_file ', 'constructor', '__proto__', 'toString', 'unregistered']) {
			assert.deepEqual(classifyTool(name), { scope: 'unknown', capability: 'untrusted' }, name);
			assert.equal(isParallelRead(name), false, name);
			assert.equal(allowedInPlan(name), false, name);
			assert.equal(allowedInReadOnly(name), false, name);
			assert.equal(resolveToolPolicy(name, { rule: 'allow', required: 'allow' }), 'deny', name);
		}
	});

	test('an external tool cannot inherit privileges from a matching name or its own annotations', () => {
		const external = { external: true, readOnlyHint: true, verifiedExistence: 'absent', rule: 'allow' } as const;
		for (const name of ['read_file', 'write_file', 'TaskGet', 'web_fetch', 'mcp_lookup']) {
			assert.deepEqual(classifyTool(name, external), { scope: 'external', capability: 'untrusted' }, name);
			assert.equal(isParallelRead(name, external), false, name);
			assert.equal(allowedInPlan(name, external), false, name);
			assert.equal(allowedInReadOnly(name, external), false, name);
			assert.equal(resolveToolPolicy(name, external), 'confirm', name);
			assert.equal(resolveToolPolicy(name, { ...external, readOnly: true }), 'deny', name);
			assert.equal(resolveToolPolicy(name, { ...external, planMode: true }), 'deny', name);
			assert.equal(resolveToolPolicy(name, { ...external, required: 'deny' }), 'deny', name);
		}
	});

	test('one dispatch cannot lower mandatory restrictions or persist its override into the next', () => {
		const decisions = ['allow', 'confirm', 'deny'] as const;
		for (const [i, required] of decisions.entries()) {
			for (const [j, rule] of decisions.entries()) {
				assert.equal(resolveToolPolicy('read_file', { required, rule }), decisions[Math.max(i, j)]);
			}
		}
		assert.equal(resolveToolPolicy('read_file'), 'allow');
		assert.equal(resolveToolPolicy('run_command', { rule: 'allow' }), 'confirm');
		assert.equal(resolveToolPolicy('run_command', { required: 'allow' }), 'allow');
		assert.equal(resolveToolPolicy('run_command', { required: 'allow', rule: 'confirm' }), 'confirm');
		assert.equal(resolveToolPolicy('Agent', { planMode: true, rule: 'allow' }), 'deny');
	});
});
