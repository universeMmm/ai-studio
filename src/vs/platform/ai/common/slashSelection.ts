/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { computeLevenshteinDistance } from '../../../base/common/diff/diff.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { StringSHA1 } from '../../../base/common/hash.js';
import type { TurnProject } from './projectConfiguration.js';
import { expandSlashCommand, isSlashCommandName, validateSlashArguments, type SlashCommandDefinition, type SlashCommands } from './slashCommands.js';

/** Pending requests and retries retain a version, never a second copy of the template or arguments. */
export interface StudioSlashSelection {
	readonly source: 'user' | 'project';
	readonly name: string;
	readonly versions: readonly string[];
}

export interface StudioSlashEntry {
	readonly source: StudioSlashSelection['source'];
	readonly name: string;
	readonly command: SlashCommandDefinition;
	readonly root?: string;
	readonly folder?: string;
}

export function readSlashSelection(value: unknown): StudioSlashSelection | undefined {
	if (!value || typeof value !== 'object') { return undefined; }
	const { source, name, versions } = value as Partial<StudioSlashSelection>;
	if ((source !== 'user' && source !== 'project') || !isSlashCommandName(name)
		|| !Array.isArray(versions) || !versions.length || versions.length > (source === 'user' ? 1 : 128)) { return undefined; }
	for (const version of versions) {
		if (typeof version !== 'string' || !/^[a-f0-9]{40}$/.test(version)) { return undefined; }
	}
	return { source, name, versions: [...versions] };
}

/** A command occupies the first token. A slash inside a path or following an escape stays literal. */
export function parseSlashInput(text: string) {
	const match = /^\s*\/([\p{L}\d_.:-]*)(?:\s+([\s\S]*))?$/u.exec(text);
	if (!match) { return undefined; }
	const key = match[1];
	const source = key.startsWith('user:') ? 'user' as const : key.startsWith('project:') ? 'project' as const : undefined;
	return { key, source, name: source ? key.slice(source.length + 1) : key, args: match[2] ?? '' };
}

type Invocation = NonNullable<ReturnType<typeof parseSlashInput>>;

function version({ source, name, command, root }: StudioSlashEntry): string {
	const digest = new StringSHA1();
	digest.update(JSON.stringify([source, name, root, command.prompt, command.arguments ?? 'raw', command.description]));
	return digest.digest();
}

export function qualifiedSlashName(entry: Pick<StudioSlashEntry, 'source' | 'name'>): string {
	return '/' + entry.source + ':' + entry.name;
}

export class SlashChoiceError extends ExpectedError {
	constructor(message: string, readonly choices: readonly string[]) { super(message); }
}

export function slashSelectionForGroup(entries: readonly StudioSlashEntry[]): StudioSlashSelection {
	if (entries.length > 128) { throw new ExpectedError('匹配的项目过多，请缩小工作区范围。'); }
	const { source, name } = entries[0];
	return { source, name, versions: entries.map(version).sort() };
}

/** The normal project picker selects the final root, based on the raw input and explicit attachments. */
export function selectSlashCommand(input: Invocation, entries: readonly StudioSlashEntry[], reserved: readonly string[] = []): StudioSlashSelection {
	const matches = entries.filter(entry => input.name === entry.name && (!input.source || input.source === entry.source));
	if (!matches.length) {
		const keys = new Set([...entries.map(qualifiedSlashName), ...reserved.map(name => '/' + name)]);
		const query = input.name.slice(0, 64).toLowerCase();
		const nearest = [...keys].map(label => {
			const name = label.slice(label.lastIndexOf(':') + 1).replace(/^\//, '').toLowerCase();
			return { label, score: computeLevenshteinDistance(query, name) };
		}).filter(item => !query || item.score <= Math.max(2, query.length / 2)).sort((a, b) => a.score - b.score).slice(0, 3);
		throw new SlashChoiceError(query ? '未知命令' : '请选择命令', nearest.map(item => item.label));
	}
	const { source, name } = matches[0];
	if (matches.some(entry => entry.source !== source)) {
		throw new SlashChoiceError('请选择来源', ['/user:' + name, '/project:' + name]);
	}
	// Check arguments before consuming the draft when the target is known.
	if (matches.length === 1) { validateSlashArguments(matches[0].command, input.args); }
	return slashSelectionForGroup(matches);
}

export function resolveSlashCommand(text: string, marker: StudioSlashSelection, users: SlashCommands, project: TurnProject) {
	const selection = readSlashSelection(marker);
	const input = parseSlashInput(text);
	if (!selection || !input || input.name !== selection.name || (input.source && input.source !== selection.source)) {
		throw new ExpectedError('命令与原提问不一致，请重新选择。');
	}
	const { name, source } = selection;
	const root = source === 'project' && project.trusted ? project.root?.toString() : undefined;
	const commands = source === 'user' ? users : root ? project.config?.slashCommands : undefined;
	const command = commands && Object.hasOwn(commands, name) ? commands[name] : undefined;
	const actual = command && version({ source, name, command, root });
	if (!command || !actual || !selection.versions.includes(actual)) {
		throw new ExpectedError('命令已变更或在所选项目中不可用，请重新选择。');
	}
	return { instruction: expandSlashCommand(command, input.args), selection: { source, name, versions: [actual] } };
}
