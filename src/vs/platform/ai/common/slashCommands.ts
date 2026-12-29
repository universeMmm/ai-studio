/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import type { IJSONSchema } from '../../../base/common/jsonSchema.js';
import { localize } from '../../../nls.js';

export interface SlashCommandDefinition {
	readonly prompt: string;
	readonly description?: string;
	readonly arguments?: 'raw' | 'split';
}

export type SlashCommands = Readonly<Record<string, SlashCommandDefinition>>;

const commandName = /^(?!(?:__proto__|constructor|prototype)$)[\p{L}0-9_.-]{1,64}$/u;
const descriptionControl = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const promptLimit = 16384;
const descriptionLimit = 256;

export function isSlashCommandName(value: unknown): value is string {
	return typeof value === 'string' && commandName.test(value);
}

export const slashCommandsSchema: IJSONSchema = {
	type: 'object',
	propertyNames: {
		pattern: commandName.source,
		patternErrorMessage: localize('studio.commands.name', '命令名支持 1 到 64 个字母、汉字、数字、下划线、点或短横线，省略开头的 /。'),
	},
	additionalProperties: {
		type: 'object', additionalProperties: false, required: ['prompt'],
		properties: {
			prompt: {
				type: 'string', minLength: 1, maxLength: promptLimit,
				description: localize('studio.commands.prompt', '用 $ARGUMENTS 插入参数原文。没有占位符时，参数另起一段追加。'),
			},
			description: {
				type: 'string', maxLength: descriptionLimit,
				description: localize('studio.commands.description', '在输入框命令候选中显示的单行说明。'),
			},
			arguments: {
				type: 'string', enum: ['raw', 'split'], default: 'raw',
				enumDescriptions: [
					localize('studio.commands.raw', '保留参数原文，包括空格、引号和换行。'),
					localize('studio.commands.split', '按空白分隔参数，使用 $1 到 $99 引用。单引号或双引号可包住含空格的参数。'),
				],
			},
		},
	},
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function definition(value: unknown): SlashCommandDefinition | undefined {
	if (!isRecord(value) || !Object.hasOwn(value, 'prompt') || Object.keys(value).some(key => key !== 'prompt' && key !== 'description' && key !== 'arguments')) {
		return undefined;
	}
	const { prompt } = value;
	const description = Object.hasOwn(value, 'description') ? value.description : undefined;
	const mode = Object.hasOwn(value, 'arguments') ? value.arguments : undefined;
	if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > promptLimit || prompt.includes('\0')
		|| description !== undefined && (typeof description !== 'string' || description.length > descriptionLimit || descriptionControl.test(description))
		|| mode !== undefined && mode !== 'raw' && mode !== 'split') { return undefined; }
	return Object.freeze<SlashCommandDefinition>({
		prompt,
		...(description !== undefined ? { description } : {}),
		...(mode !== undefined ? { arguments: mode } : {}),
	});
}

/** Ignore invalid individual user settings. Project policy is loaded as one strict document. */
export function readSlashCommands(value: unknown, source: 'user' | 'project' = 'user'): SlashCommands {
	const commands: Record<string, SlashCommandDefinition> = Object.create(null);
	if (!isRecord(value)) {
		if (source === 'project') { throw new ExpectedError('slashCommands 必须是以命令名为键的对象。'); }
		return Object.freeze(commands);
	}
	for (const [name, item] of Object.entries(value)) {
		const valid = isSlashCommandName(name) && definition(item);
		if (valid) {
			commands[name] = valid;
		} else if (source === 'project') {
			throw new ExpectedError('slashCommands 需要有效的命令名和非空 prompt，可选字段为 description 和 arguments。');
		}
	}
	return Object.freeze(commands);
}

/** Quotes group words. Backslashes, including a trailing Windows directory separator, are literal. */
function splitArguments(args: string): { value: string; raw: string }[] {
	const words: { value: string; raw: string }[] = [];
	let i = 0;
	while (i < args.length) {
		if (/\s/.test(args[i])) { i++; continue; }
		const start = i;
		let value = '';
		while (i < args.length && !/\s/.test(args[i])) {
			const c = args[i++];
			if (c === '"' || c === '\'') {
				const end = args.indexOf(c, i);
				if (end === -1) { throw new ExpectedError('请补全命令参数中的引号。'); }
				value += args.slice(i, end);
				i = end + 1;
			} else {
				value += c;
			}
		}
		words.push({ value, raw: args.slice(start, i) });
	}
	return words;
}

/** Walk the template once. Never interpret the user's values as replacement strings or new placeholders. */
function processArguments(command: SlashCommandDefinition, args: string, write?: (chunk: string) => void): void {
	const limit = 1024 * 1024;
	const tooLong = () => new ExpectedError('命令展开后的内容过长，请缩短参数。');
	if (args.length > limit) { throw tooLong(); }
	let length = 0;
	let hasContent = false;
	const emit = (chunk: string) => {
		length += chunk.length;
		if (length > limit) { throw tooLong(); }
		hasContent ||= /\S/.test(chunk);
		write?.(chunk);
	};
	const words = command.arguments === 'split' ? splitArguments(args) : undefined;
	const used = new Set<number>();
	let all = false;
	let start = 0;
	for (const match of command.prompt.matchAll(/\$(?:ARGUMENTS|[1-9][0-9]?)\b/g)) {
		const token = match[0];
		if (!words && token !== '$ARGUMENTS') { continue; }
		emit(command.prompt.slice(start, match.index));
		start = match.index + token.length;
		if (token === '$ARGUMENTS') {
			all = true;
			emit(args);
		} else if (words) {
			const index = Number(token.slice(1)) - 1;
			used.add(index);
			emit(words[index]?.value ?? '');
		}
	}
	emit(command.prompt.slice(start));
	if (!all && args) {
		if (words && used.size) {
			let separator = '\n\n';
			for (const [index, word] of words.entries()) {
				if (used.has(index)) { continue; }
				emit(separator);
				emit(word.raw);
				separator = ' ';
			}
		} else {
			emit('\n\n');
			emit(args);
		}
	}
	if (!hasContent) { throw new ExpectedError('该命令需要参数。'); }
}

/** Preflight the draft without building a model request or a copy of the expanded prompt. */
export function validateSlashArguments(command: SlashCommandDefinition, args: string): void {
	processArguments(command, args);
}

export function expandSlashCommand(command: SlashCommandDefinition, args: string): string {
	const chunks: string[] = [];
	processArguments(command, args, chunk => chunks.push(chunk));
	return chunks.join('');
}
