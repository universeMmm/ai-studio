/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { useFakeTimers } from 'sinon';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { AICompletionService, isAICompletionEnabled } from '../../../src/vs/platform/ai/browser/aiCompletionService.js';
import { aiConfigurationNode } from '../../../src/vs/platform/ai/common/aiConfiguration.js';
import type { AICompletionCallbacks, FileContext } from '../../../src/vs/platform/ai/common/aiTypes.js';
import type { IConfigurationChangeEvent, IConfigurationService, IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import { ConfigurationScope } from '../../../src/vs/platform/configuration/common/configurationRegistry.js';
import type { IFileService } from '../../../src/vs/platform/files/common/files.js';
import type { IWorkspaceContextService } from '../../../src/vs/platform/workspace/common/workspace.js';
import { MockAIModelService, MockConfigurationService, MockWorkspaceContextService } from './helpers/testMocks.js';

const root = '/tmp/test-workspace/';
const file = root + 'demo.ts';

function fixture() {
	const config = new MockConfigurationService();
	config.setValue('ai.completion.enabled', true);
	config.setValue('ai.completion.delay', 50);
	const model = new MockAIModelService();
	const sent: { prefix: string; suffix: string; context: FileContext; cb: AICompletionCallbacks; signal: AbortSignal }[] = [];
	model.streamCompletion = (prefix, suffix, context, _options, cb) => {
		const request = new AbortController();
		sent.push({ prefix, suffix, context, cb, signal: request.signal });
		return request;
	};
	const checked: URI[] = [];
	const files = upcastPartial<IFileService>({ realpath: async uri => { checked.push(uri); return uri; } });
	const service = new AICompletionService(model, config, files, upcastPartial<IWorkspaceContextService>(new MockWorkspaceContextService()));
	const ask = (filePath = file, token = CancellationToken.None) => service.provideInlineCompletion('const x = ', ';', {
		filePath, languageId: 'typescript', content: 'PRIVATE_UNRELATED_TEXT', cursorLine: 1, cursorColumn: 11,
	}, token);
	return { config, model, files, checked, sent, service, ask };
}

suite('AICompletionService', () => {
	let clock: ReturnType<typeof useFakeTimers>;
	let f: ReturnType<typeof fixture>;
	setup(() => {
		clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		f = fixture();
	});
	teardown(() => {
		f.service.dispose();
		clock.restore();
	});

	test('automatic requests require local opt-in, never inherited, remote or synchronized defaults', () => {
		const setting = aiConfigurationNode.properties!['ai.completion.enabled'];
		assert.equal(setting.scope, ConfigurationScope.MACHINE);
		assert.equal(setting.default, false);
		assert.ok(setting.restricted && setting.ignoreSync && setting.disallowConfigurationDefault);
		const enabled = (values: Partial<IConfigurationValue<boolean>>) => isAICompletionEnabled(upcastPartial<IConfigurationService>({
			inspect: <T>() => values as IConfigurationValue<T>,
		}));
		assert.equal(enabled({ value: true, defaultValue: true, userValue: true, userRemoteValue: true, applicationValue: true,
			workspaceValue: true, workspaceFolderValue: true, policyValue: true }), false);
		assert.equal(enabled({ userLocalValue: true, policyValue: false }), false);
		assert.equal(enabled({ userLocalValue: true }), true);
	});

	test('disabled and pre-cancelled requests do not inspect paths or contact the model', async () => {
		assert.doesNotThrow(() => f.service.cancelCurrentCompletion());
		assert.equal(await f.ask(file, CancellationToken.Cancelled), null);
		f.config.setValue('ai.completion.enabled', false);
		assert.equal(await f.ask(), null);
		assert.deepEqual([f.checked.length, f.sent.length], [0, 0]);
	});

	test('only editor text reaches the model, without paths, neighbors or an unrelated full buffer', async () => {
		const answer = f.ask();
		await clock.tickAsync(49);
		assert.equal(f.checked.length, 0);
		await clock.tickAsync(1);
		assert.equal(f.checked.length, 1);
		assert.equal(f.sent.length, 1);
		const { prefix, suffix, context, cb } = f.sent[0];
		assert.equal(prefix, 'const x = ');
		assert.equal(suffix, ';');
		assert.deepEqual(context, { filePath: '', languageId: 'typescript', content: '', cursorLine: 1, cursorColumn: 11 });
		cb.onToken('ignoring partial text');
		cb.onDone('completed()');
		assert.deepEqual(await answer, { text: 'completed()' });
	});

	test('untitled editors need no file access and an empty reply produces no suggestion', async () => {
		const answer = f.ask('');
		await clock.tickAsync(50);
		assert.equal(f.checked.length, 0);
		f.sent[0].cb.onDone('');
		assert.equal(await answer, null);
	});

	test('sensitive names, canonical aliases and user exclusions fail closed', async () => {
		f.config.setValue('ai.index.exclude', ['private/**']);
		f.config.setValue('files.exclude', { 'ignored': true });
		f.config.setValue('search.exclude', { '**/generated': true });
		for (const path of ['.env', 'src/.env.test', 'key.pem', 'secrets/password', 'private/a.ts', 'ignored/a.ts', 'generated/b.ts', 'node_modules/mod/index.js']) {
			const pending = f.ask(root + path);
			await clock.tickAsync(50);
			assert.equal(await pending, null, path);
		}
		assert.equal(f.checked.length, 0);
		for (const canonical of [URI.file(root + '.env.local'), URI.file(root + 'private/key.ts'), URI.parse('file://remote/a'), undefined]) {
			f.files.realpath = async uri => uri.path.endsWith('/demo.ts') ? canonical : uri;
			const pending = f.ask();
			await clock.tickAsync(50);
			assert.equal(await pending, null);
		}
		assert.equal(f.sent.length, 0);
	});

	test('a project cannot remove local file, search or index exclusions by overriding its own configuration', async () => {
		const project = URI.file('/tmp/test-workspace');
		f.config.setValue('ai.index.exclude', ['private/**']);
		f.config.setValue('files.exclude', { 'ignored': true });
		f.config.setValue('search.exclude', { 'generated': true });
		await f.config.setUserConfiguration('ai.index.exclude', [], project);
		await f.config.setUserConfiguration('files.exclude', { 'ignored': false }, project);
		await f.config.setUserConfiguration('search.exclude', { 'generated': false }, project);
		for (const directory of ['private', 'ignored', 'generated']) {
			const answer = f.ask(root + directory + '/demo.ts');
			await clock.tickAsync(50);
			assert.equal(await answer, null);
		}
		assert.deepEqual([f.checked.length, f.sent.length], [0, 0]);
	});

	test('an external editor, a sibling sharing the root prefix and a symlink escaping the root never send code', async () => {
		for (const path of ['/home/other/demo.ts', '/tmp/test-workspace-other/demo.ts', root + '../other/demo.ts']) {
			const answer = f.ask(path);
			await clock.tickAsync(50);
			assert.equal(await answer, null, path);
		}
		assert.equal(f.checked.length, 0);
		f.files.realpath = async uri => uri.path.endsWith('/demo.ts') ? URI.file('/tmp/other/demo.ts') : uri;
		const linked = f.ask();
		await clock.tickAsync(50);
		assert.equal(await linked, null);
		assert.equal(f.sent.length, 0);
	});

	test('symlinked roots allow the corresponding physical directory, but never its siblings or excluded targets', async () => {
		f.config.setValue('ai.index.exclude', ['private/**']);
		const physicalRoot = '/private/tmp/test-workspace';
		for (const target of [physicalRoot + '/private/code.ts', physicalRoot + '-other/demo.ts', physicalRoot + '/demo.ts']) {
			f.files.realpath = async uri => URI.file(uri.path.endsWith('/demo.ts') ? target : physicalRoot);
			const pending = f.ask();
			await clock.tickAsync(50);
			const accepted = target === physicalRoot + '/demo.ts';
			assert.equal(f.sent.length, accepted ? 1 : 0);
			if (accepted) { f.sent[0].cb.onDone('ok'); }
			assert.deepEqual(await pending, accepted ? { text: 'ok' } : null);
		}
	});

	test('cancellation during debounce or an unresolved realpath settles promptly and ignores the late result', async () => {
		const first = f.ask();
		const path = new DeferredPromise<URI>();
		f.files.realpath = () => path.p;
		const source = new CancellationTokenSource();
		const second = f.ask(file, source.token);
		assert.equal(await first, null);
		await clock.tickAsync(50);
		source.cancel();
		assert.equal(await second, null);
		source.dispose();
		await path.complete(URI.file(file));
		await clock.tickAsync(100);
		assert.equal(f.sent.length, 0);
	});

	test('late callbacks from a superseded transport cannot detach the new request', async () => {
		const first = f.ask();
		await clock.tickAsync(50);
		const second = f.ask();
		assert.equal(await first, null);
		assert.ok(f.sent[0].signal.aborted);
		await clock.tickAsync(50);
		f.sent[0].cb.onDone('stale');
		f.sent[0].cb.onError(new Error('late failure'));
		f.service.cancelCurrentCompletion();
		assert.ok(f.sent[1].signal.aborted);
		assert.equal(await second, null);
	});

	test('model changes, opt-out and disposal abort streaming, even when the model never settles', async () => {
		for (const key of ['ai.modelId', 'ai.completion.enabled', 'dispose']) {
			const answer = f.ask();
			await clock.tickAsync(50);
			const sent = f.sent.at(-1)!;
			if (key === 'dispose') { f.service.dispose(); }
			else {
				if (key === 'ai.completion.enabled') { f.config.setValue(key, false); }
				f.config.onDidChangeConfigurationEmitter.fire(upcastPartial<IConfigurationChangeEvent>({
					affectsConfiguration: name => key === name || key.startsWith(name + '.'),
				}));
			}
			assert.ok(sent.signal.aborted);
			assert.equal(await answer, null);
			f.config.setValue('ai.completion.enabled', true);
		}
	});

	test('a failed stream, including a failure after partial text, never becomes a suggestion', async () => {
		const answer = f.ask();
		await clock.tickAsync(50);
		f.sent[0].cb.onToken('private');
		f.sent[0].cb.onError(new Error('PRIVATE_FAILURE'));
		f.sent[0].cb.onDone('late');
		assert.equal(await answer, null);
	});
});
