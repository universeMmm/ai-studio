/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import type { InputAttempt, InputRecord } from './inputRecord.js';
import { withinAttachmentBudget } from './inlineInput.js';
import { expandSlashCommand, type SlashCommands } from './slashCommands.js';
import { parseSlashInput, readSlashSelection, slashSelectionForGroup, type StudioSlashSelection } from './slashSelection.js';
import type { slashInputBinding } from './startReview.js';

export interface SlashInput {
	readonly origin: StudioSlashSelection['source'];
	readonly bytes: number;
	readonly version: string;
}

/** The native message retains the raw command and its resolved selection.
 * Bind the exact expansion separately without retaining another copy of either. */
export async function slashInput(repository: string, question: string, root: string, profile: string,
	origin: SlashInput['origin'], expanded: string): Promise<SlashInput> {
	const encoder = new TextEncoder();
	const content = encoder.encode(JSON.stringify(['studio-slash-input-v1', repository, question, root, origin, origin === 'user' ? profile : null, expanded]));
	try {
		const version = encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', content))));
		return { origin, bytes: encoder.encode(expanded).length, version };
	} finally { content.fill(0); }
}

export type SlashInputState = 'same' | 'definitionChanged' | 'different' | 'unavailable';

/** The source comes from the current project or profile, never from a
 * persisted path. Expanding is a local substitution, not command execution. */
export async function reviewSlashInput(binding: NonNullable<ReturnType<typeof slashInputBinding>>, raw: string, marker: unknown,
	root: string, profile: string, read: () => Promise<SlashCommands | undefined>, current: () => boolean): Promise<SlashInputState> {
	const { origin, question, repository } = binding;
	const selected = readSlashSelection(marker);
	const input = parseSlashInput(raw);
	if (!selected || selected.versions.length !== 1 || selected.source !== origin || !input || input.name !== selected.name
		|| (input.source && input.source !== origin) || !current()) { return 'unavailable'; }
	try {
		const commands = await read();
		if (!current() || !commands || !Object.hasOwn(commands, selected.name)) { return 'unavailable'; }
		const command = commands[selected.name];
		const actual = slashSelectionForGroup([{ name: selected.name, source: origin, command, root: origin === 'project' ? root : undefined }]);
		// A new description or argument rule can still produce exactly the
		// submitted text. Keep the definition mismatch as a review blocker.
		const instruction = expandSlashCommand(command, input.args);
		const checked = await slashInput(repository, question, root, profile, origin, instruction);
		if (!current()) { return 'unavailable'; }
		if (checked.version !== binding.version || checked.bytes !== binding.bytes) { return 'different'; }
		return actual.versions[0] === selected.versions[0] ? 'same' : 'definitionChanged';
	} catch { return 'unavailable'; }
}

export function validSlashInput(value: SlashInput, record: InputRecord, attempt: InputAttempt): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3
		|| !['origin', 'bytes', 'version'].every(key => Object.hasOwn(value, key))
		|| (value.origin !== 'user' && value.origin !== 'project') || (value.origin === 'project' && record.project?.version !== 1)
		|| !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > 3 * 1024 * 1024
		|| typeof value.version !== 'string' || !/^[a-f0-9]{64}$/.test(value.version)) { return false; }
	const index = record.sources.findIndex(source => source.kind === 'commands');
	const source = record.sources[index];
	return !!source && index === record.sources.findLastIndex(item => item.kind === 'commands')
		&& source.treatment === 'included' && source.count === 1 && attempt.scope?.sources[index] === 'included'
		&& Object.entries(source).every(([key, field]) => field === undefined || ['kind', 'treatment', 'count'].includes(key))
		&& withinAttachmentBudget(record, attempt, record.question?.v === 2 ? 0 : value.bytes);
}
