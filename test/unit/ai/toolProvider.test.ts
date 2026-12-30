/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import type { IJSONSchema } from '../../../src/vs/base/common/jsonSchema.js';
import { isToolProviderId, parseToolProviderDefinition, validateToolProviderInput } from '../../../src/vs/platform/ai/common/toolProvider.js';

const source = 'Fixture.Http';
const definition = () => ({
	name: 'search', description: 'Search project records', capabilities: ['read', 'network'],
	inputSchema: {
		type: 'object', additionalProperties: false, required: ['query'],
		properties: {
			query: { type: 'string', minLength: 1, maxLength: 8, description: 'Search text' },
			filters: {
				type: 'array', minItems: 1, maxItems: 3, items: {
					type: 'object', required: ['limit'], additionalProperties: false,
					properties: {
						limit: { type: 'integer', minimum: 1, maximum: 10 },
						sort: { type: 'string', enum: ['ascending', 'descending'] },
					},
				},
			},
		},
	},
});

suite('Extension tool provider contract', () => {
	test('namespaces by extension, preserves short name case and reserves only provider ids', () => {
		const first = parseToolProviderDefinition(source, definition());
		const second = parseToolProviderDefinition('fixture.data', { ...definition(), timeoutMs: 120000 });
		assert.equal(first.id, 'ai.fixture.http.search');
		assert.equal(second.id, 'ai.fixture.data.search');
		assert.equal(first.timeoutMs, 30000);
		assert.equal(second.timeoutMs, 120000);
		assert.ok(isToolProviderId(first.id.toUpperCase()));
		const name = 'Query_2-' + 'x'.repeat(40);
		assert.equal(parseToolProviderDefinition(source, { ...definition(), name, timeoutMs: 100 }).id, 'ai.fixture.http.' + name);
		for (const id of ['ai.search', 'ai.a.search', 'ai.a.b.c.search', 'ai.a.b.1', 'ai.a.b.', 'ai.a.b.' + name + 'x', 'mcp.a.b.search']) {
			assert.equal(isToolProviderId(id), false, id);
		}
		for (const owner of ['', 'a', 'a.b.c', 'a b.c', 'one..two']) {
			assert.throws(() => parseToolProviderDefinition(owner, definition()), ExpectedError);
		}
	});

	test('binds a deep frozen copy and never freezes or relies on the provider’s original objects', () => {
		const original = definition();
		const parsed = parseToolProviderDefinition(source, original);
		original.inputSchema.required.length = 0;
		original.inputSchema.properties.filters.items.properties.sort.enum.push('mixed');
		original.capabilities.push('write');
		assert.deepEqual(parsed.capabilities, ['read', 'network']);
		assert.ok(Object.isFrozen(parsed) && Object.isFrozen(parsed.capabilities));
		assert.ok(Object.isFrozen(parsed.inputSchema.properties?.filters.items));
		assert.match(validateToolProviderInput(parsed.inputSchema, {})!, /^\$\.query /);
		assert.match(validateToolProviderInput(parsed.inputSchema, { query: 'a', filters: [{ limit: 2, sort: 'mixed' }] })!, /^\$\.filters\[0\]\.sort /);
	});

	test('requires explicit capabilities, a bounded timeout and a name supplied without the owner', () => {
		for (const invalid of [
			{ id: 'ai.elsewhere.test.search' }, { scope: 'local' }, { name: 'ai.search' }, { name: '1x' },
			{ name: 'a'.repeat(49) }, { name: 'foo\nbar' }, { description: ' \t ' }, { description: 'a'.repeat(4097) },
			{ capabilities: [] }, { capabilities: ['execute', 'execute'] }, { capabilities: 'read' }, { capabilities: ['delete'] },
			{ timeoutMs: 99 }, { timeoutMs: 120001 }, { timeoutMs: 100.1 }, { timeoutMs: '100' }, { timeoutMs: NaN }, { timeoutMs: null },
		]) {
			assert.throws(() => parseToolProviderDefinition(source, { ...definition(), ...invalid }), ExpectedError);
		}
	});

	test('rejects malformed or unsupported constraints at registration and again at an untrusted boundary', () => {
		const badNodes = [
			{}, { type: ['number', 'string'] }, { type: 'date' }, { type: 'string', pattern: 'abc' },
			{ type: 'string', title: false }, { type: 'integer', minimum: 10, maximum: 5 },
			{ type: 'string', minLength: 0.5 }, { type: 'string', maxLength: -1 }, { type: 'string', maxItems: 10 },
			{ type: 'object', required: 'name' }, { type: 'object', required: ['q', 'q'] },
			{ type: 'object', required: ['x'], additionalProperties: false }, { type: 'object', additionalProperties: null },
			{ type: 'object', properties: [] }, { type: 'array', items: [{ type: 'integer' }] },
			{ type: 'number', enum: [] }, { type: 'boolean', enum: [true, true] }, { type: 'integer', enum: [1.25] },
			{ type: 'null', enum: ['null'] }, { type: 'string', enum: ['a', 1] }, { type: 'object', $ref: 'file' },
			{ type: 'array', items: { type: 'string', format: 'email' } }, { type: 'object', anyOf: [{ type: 'object' }] },
		];
		for (const bad of badNodes) {
			const inputSchema = { type: 'object', properties: { bad } };
			assert.throws(() => parseToolProviderDefinition(source, { ...definition(), inputSchema }), ExpectedError);
			assert.ok(validateToolProviderInput(inputSchema as IJSONSchema, {}));
		}
		for (const inputSchema of [null, false, { type: 'string' }, { type: 'array' }]) {
			assert.throws(() => parseToolProviderDefinition(source, { ...definition(), inputSchema }), ExpectedError);
		}
	});

	test('reports a nested field without its actual value or allowed values and never coerces input', () => {
		const { inputSchema } = parseToolProviderDefinition(source, definition());
		const good = { query: '中文', filters: [{ limit: 1, sort: 'ascending' }, { limit: 10 }] };
		assert.equal(validateToolProviderInput(inputSchema, good), undefined);
		for (const [input, path] of [
			[[], '$'], [{}, '$.query'], [{ query: '' }, '$.query'], [{ query: 'PRIVATE_MARKER' }, '$.query'],
			[{ ...good, extra: 'PRIVATE_MARKER' }, '$.extra'], [{ ...good, filters: [] }, '$.filters'],
			[{ ...good, filters: Array(4).fill({ limit: 1 }) }, '$.filters'],
			[{ ...good, filters: [{ limit: 1 }, { sort: 'ascending' }] }, '$.filters[1].limit'],
			[{ ...good, filters: [{ limit: 3, sort: 'PRIVATE_MARKER' }] }, '$.filters[0].sort'],
		] as const) {
			const error = validateToolProviderInput(inputSchema, input);
			assert.ok(error?.startsWith(path + ' '), error);
			assert.doesNotMatch(error!, /PRIVATE_MARKER|ascending|descending/);
		}
		for (const limit of ['5', 3.1, 0, 11, null, NaN, Infinity]) {
			assert.match(validateToolProviderInput(inputSchema, { query: 'q', filters: [{ limit }] })!, /^\$\.filters\[0\]\.limit /);
		}
	});

	test('supports typed additional properties, scalar enums and Unicode code-point lengths', () => {
		const inputSchema: IJSONSchema = {
			type: 'object', minProperties: 2, maxProperties: 4, additionalProperties: { type: 'number', minimum: 0, maximum: 1 },
			properties: { emoji: { type: 'string', maxLength: 1 }, flag: { type: 'boolean', enum: [false] }, item: { type: 'null', enum: [null] } }
		};
		const valid = { emoji: '🌿', flag: false, item: null, weight: 0.5 };
		assert.equal(validateToolProviderInput(inputSchema, valid), undefined);
		for (const invalid of [{ flag: true }, { item: 'null' }, { weight: '0.5' }, { emoji: '🌿🌿' }, { other: 1 }]) {
			assert.ok(validateToolProviderInput(inputSchema, { ...valid, ...invalid }));
		}
		assert.ok(validateToolProviderInput(inputSchema, {}));
		assert.equal(validateToolProviderInput({ type: 'object' }, { free: [{ nested: true }, null] }), undefined);
	});

	test('never invokes getters or forwards reserved RPC fields, lossy data, cycles or excessive structures', () => {
		let calls = 0;
		const getter = { get field() { calls++; return 'PRIVATE_MARKER'; } };
		const cycle: Record<string, unknown> = {};
		cycle.child = cycle;
		for (const extra of [getter, cycle, { $mid: 1 }, JSON.parse('{"__proto__":null}'), { f: undefined }, { f: BigInt(1) },
			{ fn() { calls++; } }, { a: new Array(4) }, new Date(), { a: new Array(8200).fill(2) }, { data: 'x'.repeat(262145) }]) {
			assert.ok(validateToolProviderInput({ type: 'object' }, extra));
			assert.throws(() => parseToolProviderDefinition(source, { ...definition(), inputSchema: extra }), ExpectedError);
		}
		assert.equal(calls, 0);
	});
});
