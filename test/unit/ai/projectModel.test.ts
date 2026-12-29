/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { resolveAgentContextLimits } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { resolveProjectModel } from '../../../src/vs/platform/ai/common/projectModel.js';

suite('Project model preference', () => {
	const endpoint = 'https://fixture.invalid/team/v1?deployment=alpha';
	const group = (name: string, modelId: string, settings: Record<string, unknown> = {}) => ({
		name, vendor: 'ai-studio',
		settings: { [name]: { apiType: 'openai', endpoint, modelId, contextWindowTokens: 24_000, ...settings } },
	});
	const main = group('Local', 'default', { contextWindowTokens: 96_000 });
	const alternate = group('Review', 'review');
	let config: TestConfigurationService;

	setup(() => {
		config = new TestConfigurationService({ 'ai.modelId': 'default', 'ai.modelName': 'Local', 'ai.apiType': 'openai', 'ai.apiBase': endpoint });
	});
	teardown(() => config.onDidChangeConfigurationEmitter.dispose());

	test('selects only a unique saved ID on the exact connection, keeping the current group window on fallback', () => {
		const user = resolveProjectModel(config, [main, alternate]);
		assert.strictEqual(user.modelId, 'default');
		assert.strictEqual(user.modelWindow?.contextWindowTokens, 96_000);
		assert.deepStrictEqual(resolveProjectModel(config, [main, alternate], 'default'), user);
		assert.deepStrictEqual(resolveProjectModel(config, [main, alternate], 'Review'), { ...user, reason: 'unavailable' });
		assert.deepStrictEqual(resolveProjectModel(config, [main, { ...alternate, vendor: 'foreign' }], 'review'), { ...user, reason: 'unavailable' });
		for (const changed of [
			{ apiType: 'anthropic' }, { endpoint: endpoint.replace('team', 'other') },
			{ endpoint: endpoint.replace('alpha', 'beta') }, { endpoint: 'https://other.invalid' },
		]) {
			const different = group('Elsewhere', 'review', changed);
			assert.deepStrictEqual(resolveProjectModel(config, [main, different], 'review'), { ...user, reason: 'connection' });
			assert.strictEqual(resolveProjectModel(config, [main, different, alternate], 'review').modelId, 'review');
		}
		for (const duplicate of [group('Alias', 'review'), group('Review', 'other')]) {
			assert.deepStrictEqual(resolveProjectModel(config, [main, alternate, duplicate], 'review'), { ...user, reason: 'ambiguous' });
		}
	});

	test('project requests cannot enable an unconfigured model, bypass policy or infer vision capability', async () => {
		const groups = [main, alternate];
		assert.strictEqual(resolveProjectModel(config, groups, 'review', true).reason, 'vision');
		assert.strictEqual(resolveProjectModel(config, [main, group('Vision', 'review', { vision: true })], 'review', true).modelId, 'review');
		await config.setUserConfiguration('ai.modelId', '');
		assert.strictEqual(resolveProjectModel(config, groups, 'review').modelId, '');
		await config.setUserConfiguration('ai.modelId', 'default');
		const inspect = config.inspect.bind(config);
		for (const lock of ['ai.modelId', 'ai.modelName']) {
			config.inspect = <T>(key: string) => ({ ...inspect<T>(key), policyValue: key === lock ? inspect<T>(key).userValue : undefined });
			const result = resolveProjectModel(config, groups, 'review');
			assert.strictEqual(result.reason, 'policy');
			assert.strictEqual(result.modelId, 'default');
			assert.strictEqual(result.projectModel, undefined);
		}
	});

	test('main and delegated requests share the saved project window unless the user manually overrides it', async () => {
		const selection = resolveProjectModel(config, [main, alternate], 'review');
		assert.strictEqual(selection.modelWindow?.contextWindowTokens, 24_000);
		assert.deepStrictEqual(JSON.parse(JSON.stringify(selection.projectModel)), { modelId: 'review' });
		for (const output of [16_000, 8000]) {
			const limits = resolveAgentContextLimits(config, output, selection.modelWindow, selection.projectModel);
			assert.deepStrictEqual(limits, { maxContextTokens: 24_000, maxTokens: 6000, contextWindowSource: 'model' });
		}
		const undeclared = resolveProjectModel(config, [main, group('Alternate', 'review', { contextWindowTokens: '120000' })], 'review');
		assert.strictEqual(undeclared.modelWindow, undefined);
		assert.strictEqual(resolveAgentContextLimits(config, 8000, selection.modelWindow, undeclared.projectModel).contextWindowSource, 'fallback');
		assert.strictEqual(resolveAgentContextLimits(config, 8000, selection.modelWindow).contextWindowSource, 'fallback');
		await config.setUserConfiguration('ai.modelContextTokens', 48_000);
		assert.deepStrictEqual(resolveAgentContextLimits(config, 8000, selection.modelWindow, selection.projectModel),
			{ maxContextTokens: 48_000, maxTokens: 8000, contextWindowSource: 'manual' });
		await config.setUserConfiguration('ai.modelContextTokens', undefined);
		await config.setUserConfiguration('ai.apiBase', endpoint + '-changed');
		assert.strictEqual(resolveAgentContextLimits(config, 8000, selection.modelWindow, selection.projectModel).contextWindowSource, 'fallback');
	});
});
