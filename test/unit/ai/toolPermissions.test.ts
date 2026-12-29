/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { getAgentTools } from '../../../src/vs/platform/ai/common/agentTools.js';
import { aiConfigurationNode } from '../../../src/vs/platform/ai/common/aiConfiguration.js';
import { getBuiltInTools } from '../../../src/vs/platform/ai/common/aiTools.js';
import { builtInToolRules, getToolRule, resolveConfiguredToolPolicy, toolPermissionKey, toolPermissionsSetting, type ExternalToolIdentity } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { resolveToolPolicy } from '../../../src/vs/platform/ai/common/toolPolicy.js';
import type { IConfigurationService, IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import { ConfigurationScope } from '../../../src/vs/platform/configuration/common/configurationRegistry.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';

const names = [...getBuiltInTools(), ...getAgentTools()].map(tool => tool.name);
const mcp = { type: 'mcp', id: 'catalog_search' } as const;
const extension = { type: 'extension', id: 'catalog_search' } as const;
const decisions = ['allow', 'confirm', 'deny'] as const;

function configuration(values: IConfigurationValue<unknown>): IConfigurationService {
	return upcastPartial<IConfigurationService>({
		inspect: <T>(key: string) => {
			assert.equal(key, 'ai.toolPermissions');
			return values as IConfigurationValue<T>;
		},
	});
}

suite('Local tool permissions', () => {
	test('a single inspection reproduces the live built-in decisions including policy and notebook inheritance', () => {
		const settings = {
			userLocalValue: { read_file: 'confirm', edit_file: 'allow', run_command: 'deny', 'extension:ignored': 'allow' },
			policyValue: { edit_file: 'deny', run_command: 'allow' }, workspaceValue: { Agent: 'deny' },
		};
		let calls = 0;
		const rules = builtInToolRules(upcastPartial<IConfigurationService>({
			inspect: <T>(key: string) => {
				calls++;
				assert.equal(key, toolPermissionsSetting);
				return settings as IConfigurationValue<T>;
			},
		}));
		assert.equal(calls, 1);
		assert.deepEqual(Object.keys(rules), [...names].sort());
		const service = configuration(settings);
		for (const name of names) { assert.equal(rules[name], getToolRule(service, name) ?? 'default', name); }
		assert.equal(rules.NotebookRead, 'confirm');
		assert.equal(rules.NotebookEdit, 'deny');
		assert.equal(rules.Agent, 'default');
		assert.equal(rules.run_command, 'deny');
	});

	test('the machine setting offers every registered name and distinct, explicit external namespaces', () => {
		const schema = aiConfigurationNode.properties![toolPermissionsSetting];
		assert.equal(schema.scope, ConfigurationScope.MACHINE);
		assert.equal(schema.restricted, true);
		assert.equal(schema.ignoreSync, true);
		assert.equal(schema.disallowConfigurationDefault, true);
		assert.deepEqual(schema.default, {});
		assert.equal(schema.additionalProperties, false);
		assert.deepEqual(Object.keys(schema.properties!).sort(), [...names].sort());
		for (const name of names) {
			assert.equal(toolPermissionKey(name), name);
			assert.deepEqual(schema.properties![name].enum, decisions);
		}
		const [[pattern, externalSchema]] = Object.entries(schema.patternProperties!);
		assert.deepEqual(externalSchema.enum, decisions);
		for (const key of ['mcp:catalog_search', 'extension:catalog_search']) {
			assert.match(key, new RegExp(pattern));
		}
		for (const key of ['catalog_search', 'MCP:catalog_search', 'mcp:', 'other:read_file']) {
			assert.doesNotMatch(key, new RegExp(pattern));
		}
	});

	test('unset permissions exactly preserve each existing host decision', () => {
		const config = configuration({});
		const contexts = [
			{}, { readOnly: true }, { planMode: true }, { required: 'deny' },
			{ verifiedExistence: 'present', required: 'allow' }, { verifiedExistence: 'absent' },
			{ verifiedExistence: 'present', required: 'confirm' },
		] as const;
		for (const name of names) {
			assert.equal(getToolRule(config, name), undefined);
			for (const context of contexts) {
				assert.equal(resolveConfiguredToolPolicy(config, name, context), resolveToolPolicy(name, context), name);
			}
		}
		assert.equal(resolveConfiguredToolPolicy(config, 'alias', { external: mcp }), 'confirm');
	});

	test('does not consult merged, extension-default, remote, workspace, folder or memory settings', () => {
		const injected = { read_file: 'deny', edit_file: 'allow', 'mcp:catalog_search': 'confirm' };
		const unsafe = {
			defaultValue: injected, userValue: injected, userRemoteValue: injected,
			workspaceValue: injected, workspaceFolderValue: injected, memoryValue: injected, value: injected,
		};
		const config = configuration(unsafe);
		assert.equal(getToolRule(config, 'read_file'), undefined);
		assert.equal(getToolRule(config, 'edit_file'), undefined);
		assert.equal(getToolRule(config, 'alias', mcp), undefined);
		const local = configuration({ ...unsafe, userLocalValue: { edit_file: 'deny', read_file: 'confirm' } });
		assert.equal(getToolRule(local, 'edit_file'), 'deny');
		assert.equal(getToolRule(local, 'read_file'), 'confirm');
	});

	test('uses the strictest matching rule without discarding unrelated local restrictions', () => {
		for (const [i, local] of decisions.entries()) {
			for (const [j, policy] of decisions.entries()) {
				const config = configuration({
					userLocalValue: { read_file: local, Agent: 'deny' },
					policyValue: { read_file: policy, web_fetch: 'confirm' },
				});
				assert.equal(resolveConfiguredToolPolicy(config, 'read_file'), decisions[Math.max(i, j)]);
				assert.equal(resolveConfiguredToolPolicy(config, 'Agent'), 'deny');
				assert.equal(resolveConfiguredToolPolicy(config, 'web_fetch'), 'confirm');
			}
		}
	});

	test('allow never relaxes version, deletion, approval, plan or read-only checks', () => {
		const config = configuration({ userLocalValue: Object.fromEntries(names.map(name => [name, 'allow'])) });
		assert.equal(resolveConfiguredToolPolicy(config, 'write_file'), 'deny');
		assert.equal(resolveConfiguredToolPolicy(config, 'write_file', { verifiedExistence: 'absent' }), 'allow');
		assert.equal(resolveConfiguredToolPolicy(config, 'edit_file', { verifiedExistence: 'present', required: 'confirm' }), 'confirm');
		assert.equal(resolveConfiguredToolPolicy(config, 'delete_file', { verifiedExistence: 'present' }), 'confirm');
		assert.equal(resolveConfiguredToolPolicy(config, 'delete_file', { verifiedExistence: 'present', required: 'allow' }), 'allow');
		assert.equal(resolveConfiguredToolPolicy(config, 'run_command', { required: 'confirm' }), 'confirm');
		assert.equal(resolveConfiguredToolPolicy(config, 'run_command', { required: 'deny' }), 'deny');
		assert.equal(resolveConfiguredToolPolicy(config, 'TaskUpdate', { planMode: true }), 'deny');
		assert.equal(resolveConfiguredToolPolicy(config, 'web_fetch', { readOnly: true }), 'deny');
	});

	test('external rules match the registered type and full ID, ignoring model aliases and built-in homonyms', () => {
		const config = configuration({ userLocalValue: {
			read_file: 'allow', 'mcp:catalog_search': 'deny', 'extension:catalog_search': 'confirm',
			'mcp:read_file': 'allow', 'mcp:*': 'deny',
		} });
		assert.equal(toolPermissionKey('alias', mcp), 'mcp:catalog_search');
		assert.equal(toolPermissionKey('alias', extension), 'extension:catalog_search');
		assert.equal(resolveConfiguredToolPolicy(config, 'read_file'), 'allow');
		for (const name of ['provider_alias', 'read_file', 'extension:catalog_search']) {
			assert.equal(resolveConfiguredToolPolicy(config, name, { external: mcp }), 'deny');
			assert.equal(getToolRule(config, name, extension), 'confirm');
			assert.equal(getToolRule(config, name, { type: 'mcp', id: 'catalog_Search' }), undefined);
		}
		const external = { type: 'mcp', id: 'read_file' } as const;
		assert.equal(getToolRule(config, 'alias', external), 'allow');
		assert.equal(resolveConfiguredToolPolicy(config, 'alias', { external, required: 'allow' }), 'confirm');
		assert.equal(resolveConfiguredToolPolicy(config, 'read_file', { external, readOnly: true }), 'deny');
		assert.equal(resolveConfiguredToolPolicy(config, 'read_file', { external, planMode: true }), 'deny');
	});

	test('unknown tools and malformed external identities cannot acquire a local allow rule', () => {
		const config = configuration({ userLocalValue: { read_file: 'allow', unknown: 'allow', 'mcp:read_file': 'allow' } });
		for (const name of ['unknown', 'Read_File', 'read_file ', 'mcp:read_file', 'constructor', '__proto__']) {
			assert.equal(toolPermissionKey(name), undefined);
			assert.equal(resolveConfiguredToolPolicy(config, name), 'deny');
		}
		assert.equal(getToolRule(config, 'read_file', true), undefined);
		assert.equal(resolveConfiguredToolPolicy(config, 'read_file', { external: true }), 'confirm');
		for (const external of [{ type: 'other', id: 'read_file' }, { type: 'mcp', id: '' }, { type: 'mcp', id: ' read_file' }, { type: 'mcp' }] as ExternalToolIdentity[]) {
			assert.equal(toolPermissionKey('read_file', external), undefined);
			assert.equal(resolveConfiguredToolPolicy(config, 'read_file', { external }), 'deny');
		}
	});

	test('ignores inherited entries and rejects malformed explicit rules', () => {
		const inherited = Object.create({ read_file: 'allow', 'mcp:catalog_search': 'allow' });
		assert.equal(getToolRule(configuration({ userLocalValue: inherited }), 'read_file'), undefined);
		assert.equal(getToolRule(configuration({ userLocalValue: inherited }), 'alias', mcp), undefined);
		for (const value of [true, null, ['allow'], 'ALLOW', {}, 'allow ']) {
			const config = configuration({ userLocalValue: { read_file: value, web_fetch: 'confirm' } });
			assert.equal(resolveConfiguredToolPolicy(config, 'read_file'), 'deny');
			assert.equal(resolveConfiguredToolPolicy(config, 'web_fetch'), 'confirm');
		}
		for (const userLocalValue of [false, null, ['allow'], 'allow']) {
			assert.equal(resolveConfiguredToolPolicy(configuration({ userLocalValue }), 'read_file'), 'deny');
		}
	});

	test('changes and removal take effect on the next lookup, including after approval', async () => {
		const config = new TestConfigurationService();
		try {
			const context = { verifiedExistence: 'present', required: 'allow' } as const;
			for (const decision of ['confirm', 'deny', 'allow'] as const) {
				await config.setUserConfiguration(toolPermissionsSetting, { delete_file: decision });
				assert.equal(resolveConfiguredToolPolicy(config, 'delete_file', context), decision);
			}
			await config.setUserConfiguration(toolPermissionsSetting, {});
			assert.equal(getToolRule(config, 'delete_file'), undefined);
			assert.equal(resolveConfiguredToolPolicy(config, 'delete_file', { ...context, required: 'confirm' }), 'confirm');
		} finally { config.onDidChangeConfigurationEmitter.dispose(); }
	});
});
