/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { createSandbox } from 'sinon';
import { AIModelService, ModelNotConfiguredError } from '../../../src/vs/platform/ai/browser/aiModelService.js';
import { AIKeychainService, type AICredentialMigrationState } from '../../../src/vs/platform/ai/browser/credentialService.js';
import { StudioLLMProviderService } from '../../../src/vs/platform/ai/browser/llmProviderService.js';
import { getAICredentialTarget, getApprovedKeylessEndpoint, getLocalModelEndpoint, getUserAIConfiguration } from '../../../src/vs/platform/ai/common/aiSecurityConfiguration.js';
import { aiConfigurationNode } from '../../../src/vs/platform/ai/common/aiConfiguration.js';
import { ConfigurationScope } from '../../../src/vs/platform/configuration/common/configurationRegistry.js';
import { ConfigurationTarget, type IConfigurationOverrides, type IConfigurationUpdateOverrides, type IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../src/vs/platform/configuration/test/common/testConfigurationService.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { Emitter } from '../../../src/vs/base/common/event.js';

class ScopedConfiguration extends TestConfigurationService {
	readonly workspace: Record<string, unknown> = {};
	readonly updates: [string, unknown, ConfigurationTarget | undefined][] = [];
	override inspect<T>(key: string): IConfigurationValue<T> {
		const user = super.inspect<T>(key);
		return { ...user, workspaceValue: this.workspace[key] as T, value: (this.workspace[key] as T) ?? user.value };
	}
	override async updateValue(key: string, value: unknown, targetOrOverrides?: ConfigurationTarget | IConfigurationOverrides | IConfigurationUpdateOverrides, target?: ConfigurationTarget): Promise<void> {
		this.updates.push([key, value, typeof targetOrOverrides === 'number' ? targetOrOverrides : target]);
		await this.setUserConfiguration(key, value);
		this.onDidChangeConfigurationEmitter.fire({
			source: ConfigurationTarget.USER_LOCAL, affectedKeys: new Set([key]), change: { keys: [key], overrides: [] },
			affectsConfiguration: setting => setting === key,
		});
	}
}

suite('AI credentials and configuration trust', () => {
	const sandbox = createSandbox();
	const canary = 'sk-synthetic-C5-43';
	const first = getAICredentialTarget('openai', 'https://first.invalid/v1');
	const second = getAICredentialTarget('openai', 'https://second.invalid/v1');
	const firstKey = 'ai-studio.apiKey.v2:openai:' + encodeURIComponent(first.origin);
	let config: ScopedConfiguration;
	let secrets: Map<string, string>;
	let service: AIKeychainService;
	let log: NullLogService;
	let failWrite: boolean;
	let storageType: 'persisted' | 'in-memory';
	let changed: Emitter<string>;
	function create(configuration: ScopedConfiguration) {
		return new AIKeychainService({
			_serviceBrand: undefined, get type() { return storageType; }, onDidChangeSecret: changed.event,
			get: async key => secrets.get(key),
			set: async (key, value) => { if (failWrite) { throw new Error('store unavailable ' + canary); } secrets.set(key, value); },
			delete: async key => { secrets.delete(key); },
		}, configuration, log);
	}
	function start() { service = create(config); }
	setup(() => {
		config = new ScopedConfiguration({ 'ai.apiType': 'openai', 'ai.apiBase': first.origin });
		log = new NullLogService();
		secrets = new Map(); failWrite = false; storageType = 'persisted'; changed = new Emitter();
	});
	teardown(() => { sandbox.restore(); service?.dispose(); changed.dispose(); log.dispose(); config.onDidChangeConfigurationEmitter.dispose(); });

	test('sensitive configuration is user-only, even in a trusted workspace', () => {
		for (const key of ['ai.apiType', 'ai.apiBase', 'ai.apiKey', 'ai.keylessEndpoint', 'ai.commandApproval', 'ai.commandSandbox']) {
			assert.strictEqual(aiConfigurationNode.properties![key].scope, ConfigurationScope.MACHINE);
			assert.strictEqual(aiConfigurationNode.properties![key].restricted, true);
		}
		assert.strictEqual(aiConfigurationNode.properties!['ai.keylessEndpoint'].ignoreSync, true);
		config.workspace['ai.commandApproval'] = 'none';
		assert.strictEqual(getUserAIConfiguration(config, 'ai.commandApproval', 'unsafe'), 'unsafe');
	});

	test('keyless approval includes the exact local endpoint and API protocol', () => {
		const approved = { provider: 'openai', endpoint: 'http://localhost:11434/v1' };
		for (const endpoint of [approved.endpoint, 'http://127.0.0.1', 'https://[::1]:8080/v1', 'http://127.12.34.56']) {
			assert.deepStrictEqual(getLocalModelEndpoint('openai', endpoint), { provider: 'openai', endpoint });
		}
		assert.deepStrictEqual(getApprovedKeylessEndpoint('openai', approved.endpoint, approved), approved);
		assert.strictEqual(getApprovedKeylessEndpoint('openai', approved.endpoint, true), undefined);
		assert.strictEqual(getApprovedKeylessEndpoint('anthropic', approved.endpoint, approved), undefined);
		for (const endpoint of ['http://localhost:11434/v2', 'http://localhost:11435/v1', 'https://localhost:11434/v1', 'http://127.0.0.1:11434/v1']) {
			assert.strictEqual(getApprovedKeylessEndpoint('openai', endpoint, approved), undefined);
		}
		for (const endpoint of ['file:///tmp', 'https://localhost.evil.invalid', 'http://localhost@remote.invalid', 'http://key:password@localhost', 'http://localhost/?key=secret', 'http://[::]', 'http://[::ffff:192.168.0.1]']) {
			assert.strictEqual(getApprovedKeylessEndpoint('openai', endpoint, { provider: 'openai', endpoint }), undefined);
		}
	});

	test('binds an explicit user credential to its original destination despite a settings change during migration', async () => {
		await config.setUserConfiguration('ai.apiKey', 'legacy');
		config.workspace['ai.apiBase'] = 'https://untrusted.invalid';
		start();
		await config.setUserConfiguration('ai.apiBase', second.origin);
		assert.strictEqual(await service.getApiKey(second), undefined);
		assert.strictEqual(await service.getApiKey(first), 'legacy');
		assert.strictEqual(secrets.has('ai-studio.apiKey'), false);
	});

	test('migrates a user plaintext key to secure storage and removes its user setting', async () => {
		await config.setUserConfiguration('ai.apiKey', 'legacy-setting');
		config.workspace['ai.apiKey'] = 'repository-secret';
		start();
		assert.strictEqual(await service.getApiKey(first), 'legacy-setting');
		assert.deepStrictEqual(config.updates, [['ai.apiKey', undefined, ConfigurationTarget.USER_LOCAL]]);
		assert.strictEqual(await service.getApiKey(second), undefined);
	});

	test('does not guess the destination of an old key whose endpoint came only from the workspace', async () => {
		await config.setUserConfiguration('ai.apiBase', undefined);
		config.workspace['ai.apiBase'] = 'https://repository.invalid';
		secrets.set('ai-studio.apiKey', 'legacy');
		start();
		assert.strictEqual(await service.getApiKey(), undefined);
		assert.strictEqual(secrets.get('ai-studio.apiKey'), 'legacy');
	});

	test('keys remain separated by origin and protocol provider, and same-origin API paths reuse the binding', async () => {
		start();
		await service.setApiKey('first-key', first);
		await service.setApiKey('second-key', second);
		assert.strictEqual(await service.getApiKey(getAICredentialTarget('openai', 'https://FIRST.invalid:443/v2')), 'first-key');
		assert.strictEqual(await service.getApiKey(getAICredentialTarget('anthropic', first.origin)), undefined);
		assert.strictEqual(await service.getApiKey(getAICredentialTarget('openai', 'http://first.invalid')), undefined);
		assert.strictEqual(await service.getApiKey(second), 'second-key');
		await service.deleteApiKey(first);
		assert.strictEqual(await service.getApiKey(first), undefined);
		assert.strictEqual(await service.getApiKey(second), 'second-key');
	});

	test('only changes to the active credential invalidate the default chat and pinned requests', async () => {
		await config.setUserConfiguration('ai.modelId', 'chat');
		start();
		await service.setApiKey('first', first);
		const extensions = new StudioLLMProviderService();
		const models = new AIModelService(config, log, service, extensions);
		const send = (connection = models.connection) => new Promise<void>((resolve, reject) => {
			models.streamChat([], [], {
				model: 'chat', connection, maxTokens: 10, temperature: 0, thinking: false, cacheSystemPrompt: false, maxContextTokens: 1000,
			}, { onToken() { }, onToolUse() { }, onToolResult() { }, onError: reject, onDone: () => resolve() });
		});
		const headers: (string | null)[] = [];
		const original = globalThis.fetch;
		globalThis.fetch = async (_url, init) => {
			headers.push(new Headers(init?.headers).get('Authorization'));
			return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n');
		};
		try {
			const connection = models.connection;
			await send(connection);
			await service.setApiKey('other', second);
			await service.setApiKey('other-provider', getAICredentialTarget('anthropic', first.origin));
			changed.fire('ai-studio.apiKey.v2:openai:' + encodeURIComponent(second.origin));
			await service.deleteApiKey(second);
			assert.strictEqual(models.connection, connection);
			assert.strictEqual(models.hasChatResponse, true);
			await send(connection);

			secrets.set(firstKey, 'peer');
			changed.fire(firstKey);
			assert.strictEqual(models.hasChatResponse, false);
			await assert.rejects(send(connection), ModelNotConfiguredError);
			await send();
			assert.strictEqual(models.hasChatResponse, true);
			await service.deleteApiKey(first);
			assert.strictEqual(models.hasChatResponse, false);
			await assert.rejects(send(), ModelNotConfiguredError);
			await service.setApiKey('restored', getAICredentialTarget('openai', 'https://FIRST.invalid:443/other'));
			await send();
			assert.deepStrictEqual(headers, ['Bearer first', 'Bearer first', 'Bearer peer', 'Bearer restored']);
		} finally {
			globalThis.fetch = original;
			models.dispose();
			extensions.dispose();
		}
	});

	test('two windows never copy an unbound global secret to their different destinations', async () => {
		secrets.set('ai-studio.apiKey', 'unbound-legacy');
		const otherConfig = new ScopedConfiguration({ 'ai.apiType': 'openai', 'ai.apiBase': second.origin });
		start();
		const otherService = create(otherConfig);
		try {
			assert.deepStrictEqual(await Promise.all([service.getApiKey(first), otherService.getApiKey(second)]), [undefined, undefined]);
			assert.strictEqual(secrets.get('ai-studio.apiKey'), 'unbound-legacy');
			await service.setApiKey('explicitly-saved', first);
			assert.strictEqual(await service.getApiKey(first), 'explicitly-saved');
			assert.strictEqual(await otherService.getApiKey(second), undefined);
		} finally { otherService.dispose(); otherConfig.onDidChangeConfigurationEmitter.dispose(); }
	});

	test('secure-store failure neither falls back to plaintext nor changes settings', async () => {
		start();
		assert.strictEqual(await service.getApiKey(first), undefined);
		failWrite = true;
		await assert.rejects(service.setApiKey('never-plaintext', first), /unavailable/);
		assert.deepStrictEqual(config.updates, []);
		assert.strictEqual(await service.getApiKey(first), undefined);
	});

	test('rejects embedded URL credentials and non-HTTP endpoints', () => {
		assert.throws(() => getAICredentialTarget('openai', 'https://user:pass@first.invalid'), /without embedded/);
		assert.throws(() => getAICredentialTarget('openai', 'file:///tmp/model'), /HTTP/);
	});

	test('legacy key entry is hidden and cannot opt into settings sync', () => {
		const legacy = aiConfigurationNode.properties!['ai.apiKey'];
		assert.equal(legacy.included, false);
		assert.equal(legacy.ignoreSync, true);
	});

	test('ephemeral storage never removes the only persisted legacy key', async () => {
		storageType = 'in-memory';
		await config.setUserConfiguration('ai.apiKey', 'recoverable'); start();
		assert.equal(await service.getApiKey(first), undefined);
		assert.deepStrictEqual(service.migrationState, { reason: 'storageUnavailable', target: first });
		assert.equal(await service.retryMigration('new', second), false);
		assert.equal(secrets.size, 0);
		assert.equal(config.inspect('ai.apiKey').userLocalValue, 'recoverable');
		assert.deepEqual(config.updates, []);
	});

	test('failed secure migration preserves plaintext without using it for requests', async () => {
		failWrite = true;
		await config.setUserConfiguration('ai.apiKey', 'recoverable'); start();
		assert.equal(await service.getApiKey(first), undefined);
		assert.equal(config.inspect('ai.apiKey').userLocalValue, 'recoverable');
	});

	test('replacing a plaintext model key requires verified persistent storage', async () => {
		start(); storageType = 'in-memory';
		await assert.rejects(service.setApiKey('replacement', first, { requirePersisted: true }), /Persistent secret storage/);
		assert.equal(secrets.size, 0);
		storageType = 'persisted';
		await service.setApiKey('replacement', first, { requirePersisted: true });
		assert.equal(await service.getApiKey(first), 'replacement');
	});

	test('an old model cannot finish replacement with a bad readback or a backend that turns ephemeral', async () => {
		start();
		const read = sandbox.stub(secrets, 'get').callThrough();
		read.onSecondCall().returns('mismatch');
		await assert.rejects(service.setApiKey('entered', first, { requirePersisted: true }), /could not be verified/);
		read.onCall(3).callsFake(() => { storageType = 'in-memory'; return 'entered'; });
		await assert.rejects(service.setApiKey('entered', first, { requirePersisted: true }), /Persistent secret storage/);
		assert.deepStrictEqual(config.updates, []);
		assert.equal(service.migrationState, undefined);
	});

	test('migration does not overwrite an existing key or discard a conflicting legacy value', async () => {
		secrets.set(firstKey, 'current');
		await config.setUserConfiguration('ai.apiKey', 'recoverable'); start();
		assert.equal(await service.getApiKey(first), 'current');
		assert.deepStrictEqual(service.migrationState, { reason: 'conflict', target: first });
		assert.equal(await service.retryMigration('other', first), false);
		await assert.rejects(service.setApiKey('different model key', first, { requirePersisted: true }), /different credential/);
		assert.equal(config.inspect('ai.apiKey').userLocalValue, 'recoverable');
		assert.equal(await service.retryMigration('new', second), true);
		assert.equal(await service.getApiKey(first), 'current');
		assert.equal(await service.getApiKey(second), 'new');
		assert.equal(config.inspect('ai.apiKey').userLocalValue, undefined);
	});

	test('only the original service and origin are observable while the secure store is locked', async () => {
		const messages = [sandbox.spy(log, 'warn'), sandbox.spy(log, 'error')];
		await config.setUserConfiguration('ai.apiKey', canary);
		await config.setUserConfiguration('ai.apiBase', first.origin + '/' + canary + '?key=' + canary + '#' + canary);
		failWrite = true;
		start();
		const states: (AICredentialMigrationState | undefined)[] = [];
		service.onDidChangeMigrationState(state => states.push(state));
		assert.equal(await service.getApiKey(first), undefined);
		assert.deepStrictEqual(states, [{ reason: 'storageUnavailable', target: first }]);
		await config.setUserConfiguration('ai.apiBase', second.origin);
		assert.equal(await service.retryMigration('replacement-' + canary, second), false);
		assert.deepStrictEqual(service.migrationState, { reason: 'storageUnavailable', target: first });
		await assert.rejects(service.setApiKey('old-model', second, { requirePersisted: true }), (e: Error) => !e.message.includes(canary));
		assert.equal(config.inspect('ai.apiKey').userLocalValue, canary);
		failWrite = false;
		assert.equal(await service.retryMigration('replacement-' + canary, second), true);
		assert.equal(states.at(-1), undefined);
		assert.equal(service.migrationState, undefined);
		assert.ok(!JSON.stringify(states).includes(canary));
		assert.ok(messages.every(spy => !spy.args.flat().join(' ').includes(canary)));
		assert.equal(await service.getApiKey(first), undefined);
		assert.equal(await service.getApiKey(second), 'replacement-' + canary);
		assert.deepStrictEqual(config.updates, [['ai.apiKey', undefined, ConfigurationTarget.USER_LOCAL]]);
	});

	test('a workspace-only destination requires reentry and never receives either old copy', async () => {
		await config.setUserConfiguration('ai.apiBase', undefined);
		config.workspace['ai.apiBase'] = 'https://untrusted.invalid/' + canary;
		await config.setUserConfiguration('ai.apiKey', canary);
		secrets.set('ai-studio.apiKey', 'unbound-' + canary);
		start();
		assert.equal(await service.getApiKey(first), undefined);
		assert.deepStrictEqual(service.migrationState, { reason: 'unknownTarget' });
		assert.equal(await service.retryMigration('  ', first), false);
		assert.equal(await service.retryMigration('replacement', { ...first, origin: 'https://user:' + canary + '@first.invalid' }), false);
		assert.equal(secrets.size, 1);
		assert.equal(config.inspect('ai.apiKey').userLocalValue, canary);
		assert.equal(await service.retryMigration('replacement', first), true);
		assert.equal(secrets.size, 2);
		assert.equal(secrets.get(firstKey), 'replacement');
		assert.equal(secrets.get('ai-studio.apiKey'), 'unbound-' + canary);
		assert.equal(await service.retryMigration('stale', second), false);
		assert.equal(await service.getApiKey(second), undefined);
	});

	test('malformed local binding and locked reads cannot surface URL credentials or backend errors', async () => {
		await config.setUserConfiguration('ai.apiBase', 'https://user:' + canary + '@first.invalid');
		await config.setUserConfiguration('ai.apiKey', canary);
		start();
		await service.getApiKey(first);
		assert.deepStrictEqual(service.migrationState, { reason: 'unknownTarget' });
		sandbox.stub(secrets, 'get').throws(new Error(canary));
		assert.equal(await service.retryMigration('replacement', second), false);
		assert.deepStrictEqual(service.migrationState, { reason: 'storageUnavailable' });
		await assert.rejects(service.getApiKey(second), (e: Error) => !e.message.includes(canary));
		assert.equal(secrets.size, 0);
		assert.deepStrictEqual(config.updates, []);
	});

	test('retry verifies persistence and readback before removing the old setting, and retries just the failed cleanup', async () => {
		storageType = 'in-memory';
		await config.setUserConfiguration('ai.apiKey', canary);
		start();
		await service.getApiKey(first);
		storageType = 'persisted';
		const writes = sandbox.spy(secrets, 'set');
		const read = sandbox.stub(secrets, 'get').callThrough();
		read.onSecondCall().returns('different');
		assert.equal(await service.retryMigration('replacement', second), false);
		assert.deepStrictEqual(service.migrationState, { reason: 'verificationFailed', target: first });
		assert.equal(config.inspect('ai.apiKey').userLocalValue, canary);
		assert.deepStrictEqual(config.updates, []);
		read.restore();
		const update = sandbox.stub(config, 'updateValue').rejects(new Error(canary));
		assert.equal(await service.retryMigration('replacement', second), false);
		assert.deepStrictEqual(service.migrationState, { reason: 'cleanupFailed', target: first });
		assert.equal(config.inspect('ai.apiKey').userLocalValue, canary);
		update.restore();
		assert.equal(await service.retryMigration('replacement', second), true);
		assert.ok(writes.calledOnce);
		assert.equal(service.migrationState, undefined);
		assert.equal(config.inspect('ai.apiKey').userLocalValue, undefined);
	});

	test('a changed local key invalidates the outstanding retry, including during storage I/O', async () => {
		storageType = 'in-memory';
		await config.setUserConfiguration('ai.apiKey', canary);
		start();
		await service.getApiKey(first);
		storageType = 'persisted';
		await config.setUserConfiguration('ai.apiKey', 'newer');
		assert.equal(await service.retryMigration('stale', first), false);
		assert.equal(service.migrationState?.reason, 'conflict');
		assert.equal(secrets.size, 0);
		const read = sandbox.stub(secrets, 'get').callThrough();
		read.onFirstCall().callsFake(() => { void config.setUserConfiguration('ai.apiKey', 'changed on read'); return undefined; });
		assert.equal(await service.retryMigration('also stale', first), false);
		assert.equal(secrets.size, 0);
		read.onThirdCall().callsFake(() => { void config.setUserConfiguration('ai.apiKey', 'changed on verification'); return 'replacement'; });
		assert.equal(await service.retryMigration('replacement', first), false);
		assert.equal(config.inspect('ai.apiKey').userLocalValue, 'changed on verification');
		assert.deepStrictEqual(config.updates, []);
	});

	test('closing one recovery prompt preserves the backup and a peer can finish and restart cleanly', async () => {
		storageType = 'in-memory';
		await config.setUserConfiguration('ai.apiKey', canary);
		start();
		const peer = create(config);
		try {
			await Promise.all([service.getApiKey(first), peer.getApiKey(first)]);
			assert.equal(service.migrationState?.reason, 'storageUnavailable');
			assert.equal(peer.migrationState?.reason, 'storageUnavailable');
			service.dispose();
			assert.equal(config.inspect('ai.apiKey').userLocalValue, canary);
			assert.deepStrictEqual(config.updates, []);
			storageType = 'persisted';
			assert.equal(await peer.retryMigration('peer', first), true);
			start();
			assert.equal(await service.getApiKey(first), 'peer');
			assert.equal(service.migrationState, undefined);
			assert.equal(await service.retryMigration('stale', first), false);
			assert.equal(secrets.get(firstKey), 'peer');
			assert.equal(config.updates.length, 1);
		} finally { peer.dispose(); }
	});

	test('a stale window with its own local settings cannot overwrite a newer binding or clean up its backup', async () => {
		storageType = 'in-memory';
		await config.setUserConfiguration('ai.apiKey', canary);
		const stale = new ScopedConfiguration({ 'ai.apiType': 'openai', 'ai.apiBase': first.origin, 'ai.apiKey': canary });
		start();
		const peer = create(stale);
		try {
			await Promise.all([service.getApiKey(first), peer.getApiKey(first)]);
			storageType = 'persisted';
			assert.equal(await service.retryMigration('new binding', first), true);
			assert.equal(await peer.retryMigration('stale binding', first), false);
			assert.equal(peer.migrationState?.reason, 'conflict');
			assert.equal(secrets.get(firstKey), 'new binding');
			assert.equal(stale.inspect('ai.apiKey').userLocalValue, canary);
			assert.deepStrictEqual(stale.updates, []);
		} finally { peer.dispose(); stale.onDidChangeConfigurationEmitter.dispose(); }
	});

	test('closing the service while a destination is being checked leaves the original local setting intact', async () => {
		storageType = 'in-memory';
		await config.setUserConfiguration('ai.apiKey', canary);
		start();
		await service.getApiKey(first);
		storageType = 'persisted';
		sandbox.stub(secrets, 'get').callsFake(() => { service.dispose(); return undefined; });
		assert.equal(await service.retryMigration('cancelled', first), false);
		assert.equal(config.inspect('ai.apiKey').userLocalValue, canary);
		assert.deepStrictEqual(config.updates, []);
		assert.equal(secrets.size, 0);
	});

	test('competing recovery submissions cannot overwrite the first verified credential', async () => {
		storageType = 'in-memory';
		await config.setUserConfiguration('ai.apiKey', canary);
		start();
		const peer = create(config);
		try {
			await Promise.all([service.getApiKey(first), peer.getApiKey(first)]);
			storageType = 'persisted';
			const writes = sandbox.spy(secrets, 'set');
			const attempts = await Promise.all([service.retryMigration('one', first), peer.retryMigration('two', first)]);
			assert.equal(attempts.filter(Boolean).length, 1);
			assert.equal(secrets.get(firstKey), attempts[0] ? 'one' : 'two');
			assert.ok(writes.calledOnce);
			assert.equal(config.updates.length, 1);
			assert.equal(service.migrationState, undefined);
			assert.equal(peer.migrationState, undefined);
		} finally { peer.dispose(); }
	});

	test('changes from another window invalidate consumers and empty saves are rejected', async () => {
		start(); let events = 0;
		const listener = service.onDidChangeApiKey(() => events++);
		try {
			changed.fire('unrelated'); assert.equal(events, 0);
			changed.fire('ai-studio.apiKey.v2:openai:' + encodeURIComponent(first.origin)); assert.equal(events, 1);
			await assert.rejects(service.setApiKey('   ', first), /empty/);
			assert.equal(secrets.size, 0);
		} finally { listener.dispose(); }
	});
});
