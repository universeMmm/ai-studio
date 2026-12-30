/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { resolveChatTurnModel } from '../../../src/vs/platform/ai/common/chatTurnModel.js';
import { chatModelPlan } from '../../../src/vs/platform/ai/common/modelPlan.js';
import { selectAIModel } from '../../../src/vs/platform/ai/common/modelSelection.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';

suite('Chat model for team requests', () => {
	const endpoint = 'https://example.invalid/deployments/a/v1';
	const group = (name: string, modelId: string, settings: Record<string, unknown> = {}) => ({
		name, vendor: 'ai-studio', settings: { [name]: { modelId, endpoint, apiType: 'openai', contextWindowTokens: 48_000, ...settings } },
	});
	const selected = (name: string, family: string) => ({
		identifier: 'ai-studio:' + name, metadata: { id: name, name, vendor: 'ai-studio', family },
	});
	const chat = group('Current', 'shared');
	const other = group('Other', 'shared', { endpoint: 'https://example.invalid/deployments/b/v1' });
	const preferred = group('Review', 'review', { contextWindowTokens: 24_000 });
	const groups = [chat, other, preferred];
	const current = selected('Current', 'shared');
	let config: TestConfigurationService;
	setup(() => {
		config = new TestConfigurationService({ 'ai.modelName': 'Current', 'ai.modelId': 'shared', 'ai.apiBase': endpoint, 'ai.apiType': 'openai' });
	});
	teardown(() => config.onDidChangeConfigurationEmitter.dispose());

	test('team coordination and the recorded plan use the active connection even with a same-endpoint project preference', () => {
		for (const team of [current, {}]) {
			const result = resolveChatTurnModel(config, groups, 'review', false, team)!;
			assert.equal(result.selection.modelId, 'shared');
			assert.equal(result.selection.projectModel, undefined);
			assert.equal(result.selection.modelWindow?.contextWindowTokens, 48_000);
			assert.equal(result.preferredModelId, undefined);
			const plan = chatModelPlan(config, result.selection, result.preferredModelId);
			assert.equal(plan?.fields.model, 'shared');
			assert.equal(plan?.source, 'user');
		}
	});

	test('ordinary chat without a picker ID retains project preferences and image compatibility checks', () => {
		const result = resolveChatTurnModel(config, groups, 'review', false)!;
		assert.equal(result.selection.projectModel?.modelId, 'review');
		assert.equal(result.preferredModelId, 'review');
		assert.equal(chatModelPlan(config, result.selection, result.preferredModelId)?.source, 'project');
		assert.equal(resolveChatTurnModel(config, groups, 'review', true)?.selection.reason, 'vision');
		assert.equal(resolveChatTurnModel(config, [], undefined, false)?.selection.modelId, 'shared');
	});

	test('duplicate provider IDs are valid, duplicate names and mismatched identities are rejected', () => {
		for (const team of [
			selected('Other', 'shared'), selected('Current', 'review'), { identifier: current.identifier },
			{ ...current, identifier: 'shared' }, { ...current, identifier: 'ai-studio:shared' },
			{ ...current, metadata: { ...current.metadata, vendor: 'another' } },
			{ ...current, metadata: { ...current.metadata, id: 'Other' } },
			{ ...current, metadata: { ...current.metadata, name: 'Other' } },
			{ ...current, metadata: { ...current.metadata, studioExtension: { key: 'x', available: true } } },
		]) {
			assert.equal(resolveChatTurnModel(config, groups, undefined, false, team), undefined);
		}
		for (const entries of [
			[other], [chat, chat], [chat, group('Current', 'review')], [group('Current', 'review')],
			[group('Current', 'shared', { apiType: 'anthropic' })], [group('Current', 'shared', { endpoint: endpoint + '/other' })],
			[group('Current', 'shared', { endpoint: endpoint + '?other' })],
		]) {
			assert.equal(resolveChatTurnModel(config, entries, undefined, false, current), undefined);
		}
		assert.equal(resolveChatTurnModel(config, groups, undefined, false, current)?.selection.modelId, 'shared');
	});

	test('a pending switch and a failed switch cannot send the draft to the previous model', async () => {
		config.updateValue = async (key, value) => {
			if (key === 'ai.modelName' && value === 'Review') { throw new Error('write failed'); }
			await config.setUserConfiguration(key, value);
		};
		const target = { name: 'Review', apiType: 'openai', endpoint, modelId: 'review' };
		const switching = selectAIModel(config, target);
		assert.equal(resolveChatTurnModel(config, groups, 'review', false, current), undefined);
		await assert.rejects(switching, /write failed/);
		const review = selected('Review', 'review');
		assert.equal(resolveChatTurnModel(config, groups, 'review', false, review), undefined);
		config.updateValue = (key, value) => config.setUserConfiguration(key, value);
		await selectAIModel(config, target);
		assert.equal(resolveChatTurnModel(config, groups, 'shared', false, review)?.selection.modelId, 'review');
		assert.equal(resolveChatTurnModel(config, groups, 'shared', false, current), undefined);
	});

	test('an extension coordinator must be available and bound to the exact current extension target', async () => {
		const key = 'ai.test.vendor.model/chat';
		await config.setUserConfiguration('ai.apiType', 'extension');
		await config.setUserConfiguration('ai.apiBase', key);
		const entries = [group('Current', 'shared', { apiType: 'extension', endpoint: key })];
		const resolve = (available: boolean, target: string) => resolveChatTurnModel(config, entries, 'review', false, {
			...current, metadata: { ...current.metadata, studioExtension: { key: target, available } },
		});
		assert.equal(resolve(true, key)?.selection.modelId, 'shared');
		assert.equal(resolve(false, key), undefined);
		assert.equal(resolve(true, key + '2'), undefined);
		assert.equal(resolveChatTurnModel(config, entries, undefined, false, current), undefined);
		await config.setUserConfiguration('ai.modelId', '');
		assert.equal(resolveChatTurnModel(config, entries, undefined, false, {}), undefined);
	});
});
