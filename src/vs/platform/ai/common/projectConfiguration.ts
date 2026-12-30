/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { parseTree, type ParseError } from '../../../base/common/json.js';
import type { URI } from '../../../base/common/uri.js';
import { readSlashCommands, type SlashCommands } from './slashCommands.js';
import { externalToolPermissionPattern } from './toolPermissions.js';
import { registeredToolNames } from './toolPolicy.js';

export const projectConfigPath = '.ai-studio/config.json';
export const projectConfigBytes = 64 * 1024;

/** Repository-controlled data. No provider credentials, approval rules or executable commands. */
export interface ProjectConfiguration {
	readonly version: 1;
	readonly promptTemplate?: string;
	readonly preferredModelId?: string;
	readonly slashCommands?: SlashCommands;
	readonly disabledTools: readonly string[];
}

export interface TurnProject {
	readonly trusted: boolean;
	readonly root?: URI;
	readonly target?: URI;
	readonly configUri?: URI;
	readonly configDisk?: number;
	readonly configDigest?: string;
	readonly config?: ProjectConfiguration;
	readonly restrictRoot?: boolean;
}

const allowed = new Set(['version', 'promptTemplate', 'preferredModelId', 'disabledTools', 'slashCommands']);
const control = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** Reject the entire document instead of silently dropping a restriction. Never echo arbitrary source text. */
export function parseProjectConfiguration(text: string): ProjectConfiguration {
	const errors: ParseError[] = [];
	let parsed: Record<string, unknown>;
	try {
		// JSON.parse also rejects invalid escapes and raw control characters.
		parsed = JSON.parse(text);
	} catch {
		try { parseTree(text, errors, { disallowComments: true, allowTrailingComma: false }); } catch { /* deep input */ }
		const line = text.slice(0, errors[0]?.offset ?? 0).split(/\r\n|\r|\n/).length;
		throw new ExpectedError(errors.length ? '第 ' + line + ' 行附近的 JSON 格式无效。' : 'JSON 格式无效。');
	}
	let document;
	try { document = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false }); }
	catch { throw new ExpectedError('JSON 嵌套过深。'); }
	if (errors.length || document.type !== 'object') { throw new ExpectedError('配置必须是 JSON 对象。'); }
	// JSON.parse keeps only the last occurrence. Check decoded keys at every
	// object level, including command names and the fields of each definition.
	const objects = [document];
	while (objects.length) {
		const object = objects.pop()!;
		const names = new Set<string>();
		for (const property of object.children ?? []) {
			const [key, value] = property.children!;
			if (object === document && !allowed.has(key.value)) { throw new ExpectedError('只支持 version、promptTemplate、preferredModelId、disabledTools 和 slashCommands。'); }
			if (names.has(key.value)) { throw new ExpectedError('配置字段重复。'); }
			names.add(key.value);
			if (value.type === 'object') { objects.push(value); }
		}
	}
	const fields = new Map(Object.entries(parsed));
	if (fields.get('version') !== 1) { throw new ExpectedError('version 必须为数字 1。'); }
	const promptTemplate = fields.get('promptTemplate');
	if (fields.has('promptTemplate') && (typeof promptTemplate !== 'string' || !promptTemplate.trim() || promptTemplate.length > 16384 || promptTemplate.includes('\0'))) {
		throw new ExpectedError('promptTemplate 必须是 1 到 16384 个字符的文本。');
	}
	const preferredModelId = fields.get('preferredModelId');
	if (fields.has('preferredModelId') && (typeof preferredModelId !== 'string' || !preferredModelId || preferredModelId !== preferredModelId.trim()
		|| preferredModelId.length > 256 || control.test(preferredModelId) || preferredModelId.includes('://'))) {
		throw new ExpectedError('preferredModelId 只能填写已保存的模型 ID。');
	}
	const tools = fields.has('disabledTools') ? fields.get('disabledTools') : [];
	if (!Array.isArray(tools) || tools.length > 128 || tools.some(name => typeof name !== 'string' || name.length > 512 || control.test(name)
		|| (!registeredToolNames.includes(name) && !externalToolPermissionPattern.test(name))) || new Set(tools).size !== tools.length) {
		throw new ExpectedError('disabledTools 需填写不重复的内置工具名、mcp:ID 或 extension:ID，最多 128 项。');
	}
	return Object.freeze({
		version: 1,
		...(typeof promptTemplate === 'string' ? { promptTemplate } : {}),
		...(typeof preferredModelId === 'string' ? { preferredModelId } : {}),
		...(fields.has('slashCommands') ? { slashCommands: readSlashCommands(fields.get('slashCommands'), 'project') } : {}),
		disabledTools: Object.freeze(tools),
	});
}
