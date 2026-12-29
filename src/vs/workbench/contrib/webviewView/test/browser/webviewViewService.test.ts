/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { WebviewViewService, type WebviewView } from '../../browser/webviewViewService.js';

suite('Webview view resolver lifecycle', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const view = new (mock<WebviewView>());
	const type = 'studio-test-view';

	test('late registration forwards the original token and rejects the waiting request on failure', async () => {
		const service = store.add(new WebviewViewService());
		const source = store.add(new CancellationTokenSource());
		const pending = service.resolve(type, view, source.token);
		const error = new Error('first load failed');
		let attempts = 0;
		store.add(service.register(type, {
			async resolve(actual, token) {
				assert.strictEqual(actual, view);
				assert.strictEqual(token, source.token);
				if (++attempts === 1) { throw error; }
			},
		}));
		await assert.rejects(pending, failure => failure === error);
		assert.strictEqual(attempts, 1);
		await service.resolve(type, view, source.token);
		assert.strictEqual(attempts, 2);
	});

	test('cancellation frees a pending view immediately, without resolving it on later registration', async () => {
		const service = store.add(new WebviewViewService());
		const source = store.add(new CancellationTokenSource());
		const old = service.resolve(type, view, source.token);
		source.cancel();
		const replacement = new (mock<WebviewView>());
		const next = service.resolve(type, replacement, CancellationToken.None);
		const calls: WebviewView[] = [];
		store.add(service.register(type, { async resolve(current) { calls.push(current); } }));
		await Promise.all([old, next]);
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0], replacement);
	});

	test('a cancelled request never occupies the only registration slot', async () => {
		const service = store.add(new WebviewViewService());
		const old = service.resolve(type, view, CancellationToken.Cancelled);
		const pending = service.resolve(type, view, CancellationToken.None);
		let calls = 0;
		store.add(service.register(type, { async resolve() { calls++; } }));
		await Promise.all([old, pending]);
		assert.strictEqual(calls, 1);
	});

	test('disposing the service releases unresolved views and their cancellation listeners', async () => {
		const service = store.add(new WebviewViewService());
		const source = store.add(new CancellationTokenSource());
		const pending = service.resolve(type, view, source.token);
		service.dispose();
		await pending;
	});
});
