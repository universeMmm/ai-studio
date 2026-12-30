/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import type { IJSONSchema, JSONSchemaType } from '../../../base/common/jsonSchema.js';
import { deepFreeze } from '../../../base/common/objects.js';
import { EXTENSION_IDENTIFIER_REGEX } from '../../extensionManagement/common/extensionManagement.js';

const capabilities = ['read', 'write', 'network', 'execute'] as const;
const shortName = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const fields = new Set(['name', 'description', 'inputSchema', 'capabilities', 'timeoutMs']);

export interface ToolProviderMetadata {
	readonly name: string;
	readonly capabilities: readonly (typeof capabilities)[number][];
	readonly timeoutMs: number;
}

export function studioProviderCapabilities(provider: Pick<ToolProviderMetadata, 'capabilities'>): string {
	const labels = { read: '读取', write: '写入', network: '联网', execute: '执行' };
	return provider.capabilities.map(value => labels[value]).join('、');
}

export interface ToolProviderReceipt extends Pick<ToolProviderMetadata, 'name' | 'capabilities'> {
	readonly extensionId: string;
	readonly isError: boolean;
}

export function isToolProviderReceipt(value: unknown): value is ToolProviderReceipt {
	if (!record(value) || Object.keys(value).length !== 4) { return false; }
	const { extensionId, name, capabilities: declared, isError } = value;
	return typeof extensionId === 'string' && extensionId.length <= 256 && EXTENSION_IDENTIFIER_REGEX.test(extensionId)
		&& typeof name === 'string' && shortName.test(name) && typeof isError === 'boolean'
		&& Array.isArray(declared) && declared.length > 0 && declared.length <= capabilities.length
		&& declared.every(c => capabilities.includes(c)) && new Set(declared).size === declared.length;
}

interface ToolProviderDefinition extends ToolProviderMetadata {
	readonly id: string;
	readonly description: string;
	readonly inputSchema: IJSONSchema;
}

/** Only the namespaced dynamic ids are reserved. Other ai.* contributions still work. */
export function isToolProviderId(id: string): boolean {
	const dot = id.lastIndexOf('.');
	return /^ai\./i.test(id) && EXTENSION_IDENTIFIER_REGEX.test(id.slice(3, dot)) && shortName.test(id.slice(dot + 1));
}

class ProviderError extends ExpectedError { }

function check(valid: unknown, path: string, message: string): asserts valid {
	if (!valid) { throw new ProviderError(path + ' ' + message); }
}

function field(path: string, key: string): string {
	return /^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u.test(key) ? path + '.' + key : path + '[*]';
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Snapshot plain data before registration. JSON.stringify alone would drop
// unsupported values, invoke accessors or turn a non-finite number into null.
function snapshot(value: unknown, path: string, maxNodes: number, maxChars: number): unknown {
	function copy(item: unknown, path: string, depth: number): unknown {
		if (typeof item === 'string') { maxChars -= item.length; }
		check(--maxNodes >= 0 && maxChars >= 0 && depth <= 32, path, '超过数据大小或嵌套层级限制。');
		if (item === null || typeof item === 'boolean' || typeof item === 'string' || Number.isFinite(item)) { return item; }
		check(item && typeof item === 'object', path, '必须是有效的 JSON 数据。');
		const array = Array.isArray(item);
		const prototype = Object.getPrototypeOf(item);
		check(array || prototype === Object.prototype || prototype === null, path, '只支持普通 JSON 对象。');
		const keys = Reflect.ownKeys(item);
		check(keys.length <= maxNodes + Number(array), path, '超过数据大小限制。');
		const result: Record<string, unknown> = {};
		const list: unknown[] = [];
		for (const key of keys) {
			if (array && key === 'length') { continue; }
			// $mid is reserved by the workbench's RPC reviver.
			check(typeof key === 'string' && key !== '__proto__' && key !== '$mid', path, '包含不支持的字段名。');
			maxChars -= key.length;
			const descriptor = Object.getOwnPropertyDescriptor(item, key);
			check(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'), path, '只支持可枚举的数据字段。');
			if (array) {
				check(key === String(list.length), path, '必须是连续数组。');
				list.push(copy(descriptor.value, path + '[' + key + ']', depth + 1));
			} else {
				result[key] = copy(descriptor.value, field(path, key), depth + 1);
			}
		}
		if (!array) { return result; }
		check(list.length === item.length, path, '必须是连续数组。');
		return list;
	}
	return copy(value, path, 0);
}

const keywords: Record<JSONSchemaType, readonly string[]> = {
	object: ['properties', 'required', 'additionalProperties', 'minProperties', 'maxProperties'],
	array: ['items', 'minItems', 'maxItems'],
	string: ['enum', 'minLength', 'maxLength'],
	number: ['enum', 'minimum', 'maximum'],
	integer: ['enum', 'minimum', 'maximum'],
	boolean: ['enum'],
	null: ['enum'],
};

function matches(type: JSONSchemaType, value: unknown): boolean {
	switch (type) {
		case 'array': return Array.isArray(value);
		case 'object': return record(value);
		case 'integer': return Number.isInteger(value);
		case 'null': return value === null;
		default: return typeof value === type;
	}
}

function schemaNode(value: unknown, path: string): asserts value is IJSONSchema {
	check(record(value) && typeof value.type === 'string' && Object.hasOwn(keywords, value.type), path, '必须指定支持的单一类型。');
	const type = value.type as JSONSchemaType;
	for (const key of Object.keys(value)) {
		if (key === 'title' || key === 'description') {
			check(typeof value[key] === 'string', field(path, key), '必须是文本。');
		} else {
			check(key === 'type' || keywords[type].includes(key), field(path, key), '不是该类型支持的约束。');
		}
	}
	const schema: IJSONSchema = value;
	for (const [min, max] of [[schema.minItems, schema.maxItems], [schema.minLength, schema.maxLength], [schema.minProperties, schema.maxProperties]]) {
		check([min, max].every(n => n === undefined || (Number.isSafeInteger(n) && n >= 0))
			&& (min === undefined || max === undefined || min <= max), path, '数量上下限应为有序的非负整数。');
	}
	check((schema.minimum === undefined || Number.isFinite(schema.minimum)) && (schema.maximum === undefined || Number.isFinite(schema.maximum))
		&& (schema.minimum === undefined || schema.maximum === undefined || schema.minimum <= schema.maximum), path, '数值上下限无效。');
	if (schema.enum !== undefined) {
		check(Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.length <= 256
			&& schema.enum.every(v => matches(type, v)) && new Set(schema.enum).size === schema.enum.length, path + '.enum', '枚举应为不重复的同类型值。');
	}
	if (schema.properties !== undefined) {
		check(record(schema.properties), path + '.properties', '必须是对象。');
		for (const [key, child] of Object.entries(schema.properties)) { schemaNode(child, field(path + '.properties', key)); }
	}
	if (schema.required !== undefined) {
		check(Array.isArray(schema.required) && schema.required.every(name => typeof name === 'string'
			&& (schema.additionalProperties !== false || Object.hasOwn(schema.properties ?? {}, name)))
			&& new Set(schema.required).size === schema.required.length, path + '.required', '必填字段列表无效。');
	}
	if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
		schemaNode(schema.additionalProperties, path + '.additionalProperties');
	}
	if (schema.items !== undefined) { schemaNode(schema.items, path + '.items'); }
}

function rootSchema(value: unknown): asserts value is IJSONSchema {
	schemaNode(value, 'inputSchema');
	check(value.type === 'object', 'inputSchema', '根类型必须是对象。');
}

/** Both sides of the extension boundary derive the id from the host's owner. */
export function parseToolProviderDefinition(extensionId: string, value: unknown): ToolProviderDefinition {
	try {
		const data = snapshot(value, 'definition', 2048, 64 * 1024);
		check(typeof extensionId === 'string' && extensionId.length <= 256 && EXTENSION_IDENTIFIER_REGEX.test(extensionId), 'extensionId', '扩展标识无效。');
		check(record(data) && Object.keys(data).every(key => fields.has(key)), 'definition', '工具定义包含不支持的字段。');
		const { name, description, capabilities: declared, timeoutMs = 30000, inputSchema } = data;
		check(typeof name === 'string' && shortName.test(name), 'name', '工具名应以英文字母开头，限 48 个英文字母、数字、下划线或短横线。');
		check(typeof description === 'string' && description.trim().length > 0 && description.length <= 4096
			&& !/[\p{Cc}\p{Cf}]/u.test(description.replace(/[\r\n\t]/g, '')), 'description', '请提供不超过 4096 个字符的工具说明。');
		check(Array.isArray(declared) && declared.length > 0 && declared.every(c => capabilities.includes(c))
			&& new Set(declared).size === declared.length, 'capabilities', '至少声明一项受支持的能力，不能重复。');
		check(typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 120000,
			'timeoutMs', '超时时间应为 100 至 120000 毫秒之间的整数。');
		rootSchema(inputSchema);
		return deepFreeze({ id: 'ai.' + extensionId.toLowerCase() + '.' + name, name, description, capabilities: declared, timeoutMs, inputSchema });
	} catch (error) {
		if (error instanceof ProviderError) { throw error; }
		throw new ProviderError('无法读取扩展工具定义。');
	}
}

function validate(schema: IJSONSchema, value: unknown, path: string): void {
	check(matches(schema.type as JSONSchemaType, value), path, '类型不符，需要 ' + schema.type + '。');
	if (schema.enum) { check(schema.enum.includes(value), path, '不在允许的枚举范围内。'); }
	if (typeof value === 'number') {
		check((schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum), path, '数值超出允许范围。');
	} else if (typeof value === 'string') {
		const length = Array.from(value).length;
		check((schema.minLength === undefined || length >= schema.minLength) && (schema.maxLength === undefined || length <= schema.maxLength), path, '文本长度超出允许范围。');
	} else if (Array.isArray(value)) {
		check((schema.minItems === undefined || value.length >= schema.minItems) && (schema.maxItems === undefined || value.length <= schema.maxItems), path, '数组长度超出允许范围。');
		if (schema.items && !Array.isArray(schema.items)) {
			for (const [i, child] of value.entries()) { validate(schema.items, child, path + '[' + i + ']'); }
		}
	} else if (record(value)) {
		for (const key of schema.required ?? []) { check(Object.hasOwn(value, key), field(path, key), '缺少必填字段。'); }
		const keys = Object.keys(value);
		check((schema.minProperties === undefined || keys.length >= schema.minProperties)
			&& (schema.maxProperties === undefined || keys.length <= schema.maxProperties), path, '字段数量超出允许范围。');
		for (const key of keys) {
			const child = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : schema.additionalProperties;
			check(child !== false, field(path, key), '不允许额外字段。');
			if (typeof child === 'object') { validate(child, value[key], field(path, key)); }
		}
	}
}

/** Report the first failing field, never the value, schema enum or raw extension error. */
export function validateToolProviderInput(schema: IJSONSchema, input: unknown): string | undefined {
	try {
		const spec = snapshot(schema, 'inputSchema', 2048, 64 * 1024);
		rootSchema(spec);
		validate(spec, snapshot(input, '$', 8192, 256 * 1024), '$');
		return undefined;
	} catch (error) {
		return error instanceof ProviderError ? error.message : '$ 无法读取工具参数。';
	}
}
