/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import type { IConfigurationService, IConfigurationValue } from '../../../configuration/common/configuration.js';
import { indexEmbeddingKey, isCurrentIndexEmbeddingRoute, readIndexEmbeddingRoutes, type IndexEmbeddingRoute } from '../../common/indexEmbedding.js';

suite('Index embedding route declarations', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const openai: IndexEmbeddingRoute = { provider: 'openai', endpoint: 'https://models.invalid/private/v1?revision=original', model: 'vendor/embed', dimensions: 2 };
	const extension: IndexEmbeddingRoute = { provider: 'extension', endpoint: 'ai.fixture.provider.chat/local', model: 'embed' };

	function configuration(scopes: IConfigurationValue<unknown>): IConfigurationService {
		return upcastPartial<IConfigurationService>({
			inspect<T>(key: string): IConfigurationValue<Readonly<T>> {
				assert.strictEqual(key, 'ai.index.embeddingRoutes');
				return scopes as IConfigurationValue<Readonly<T>>;
			},
		});
	}

	test('only machine-local user declarations and policy may choose a destination', () => {
		const other = { typescript: openai };
		const excluded = {
			defaultValue: other, value: other, applicationValue: other, userValue: other, userRemoteValue: other,
			workspaceValue: other, workspaceFolderValue: other, memoryValue: other,
		};
		assert.strictEqual(readIndexEmbeddingRoutes(configuration(excluded)).size, 0);
		const local = { ...excluded, userLocalValue: { Python: extension } };
		assert.deepStrictEqual([...readIndexEmbeddingRoutes(configuration(local))], [['python', extension]]);
		assert.deepStrictEqual([...readIndexEmbeddingRoutes(configuration({ ...local, policyValue: other }))], [['typescript', openai]]);
		assert.strictEqual(readIndexEmbeddingRoutes(configuration({ ...local, policyValue: {} })).size, 0);
	});

	test('invalid and ambiguous declarations keep the language blocked instead of inheriting the default', () => {
		for (const value of [
			null, false, [], {}, { ...openai, provider: 'other' }, { ...openai, apiKey: 'secret' }, { ...extension, endpoint: 'chat/local' },
			{ ...openai, model: ' ' }, { ...openai, model: 'a\nb' }, { ...openai, model: 'a'.repeat(257) },
			...['file:///tmp/a', 'https:relative', 'https://u:p@models.invalid', 'https://models.invalid#part', 'https://models.invalid/a b'].map(endpoint => ({ ...openai, endpoint })),
			...[null, '2', 0, -1, 1.5, Infinity, 65537].map(dimensions => ({ ...openai, dimensions })),
		]) {
			const routes = readIndexEmbeddingRoutes(configuration({ userLocalValue: { python: value, typescript: openai } }));
			assert.strictEqual(routes.get('python'), null);
			assert.deepStrictEqual(routes.get('typescript'), openai);
			assert.strictEqual(routes.get('go'), undefined);
		}
		const conflicting = readIndexEmbeddingRoutes(configuration({ userLocalValue: { python: extension, PYTHON: openai } }));
		assert.strictEqual(conflicting.get('python'), null);
	});

	test('equal vector spaces do not authorize another language, a copied route or a different configuration', () => {
		const settings = new Map([['python', extension], ['typescript', extension]]);
		const scopes = { userLocalValue: Object.fromEntries(settings) };
		const config = configuration(scopes);
		const routes = readIndexEmbeddingRoutes(config);
		const python = routes.get('python'), typescript = routes.get('typescript');
		assert.ok(python && typescript && Object.isFrozen(python));
		assert.notStrictEqual(python, typescript);
		assert.strictEqual(indexEmbeddingKey(python), indexEmbeddingKey(typescript));
		assert.strictEqual(isCurrentIndexEmbeddingRoute(config, { ...python }), false);
		assert.strictEqual(isCurrentIndexEmbeddingRoute(configuration(scopes), python), false);
		delete scopes.userLocalValue.python;
		assert.strictEqual(isCurrentIndexEmbeddingRoute(config, python), false);
		assert.strictEqual(isCurrentIndexEmbeddingRoute(config, typescript), true);
		scopes.userLocalValue.typescript = { ...extension, dimensions: 3 };
		assert.strictEqual(isCurrentIndexEmbeddingRoute(config, typescript), false);
	});

	test('space identity covers the full endpoint, provider, model, dimensions and chunk version without saving the address', () => {
		const key = indexEmbeddingKey(openai);
		assert.ok(key.includes('chunks-v2'));
		assert.ok(!/models\.invalid|private|revision|original/.test(key));
		assert.ok(!indexEmbeddingKey(extension).includes(extension.endpoint));
		assert.strictEqual(indexEmbeddingKey({ ...openai }), key);
		for (const change of [
			{ endpoint: openai.endpoint.replace('private', 'other') }, { endpoint: openai.endpoint.replace('original', 'next') },
			{ provider: 'extension' as const }, { model: 'other' }, { dimensions: 3 }, { dimensions: undefined },
		]) {
			assert.notStrictEqual(indexEmbeddingKey({ ...openai, ...change }), key);
		}
	});
});
