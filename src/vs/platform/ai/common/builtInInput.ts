/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import { getAgentTools } from './agentTools.js';
import { getBuiltInTools, withoutCommandOutputFile } from './aiTools.js';
import type { AITool } from './aiTypes.js';
import { projectConfigDigest } from './projectTemplateInput.js';
import { SYSTEM_PROMPT } from './systemPrompt.js';

/** Versions of the static portions of a verified request. This cannot
 * reconstruct tool inputs, user instructions, or data supplied by a skill. */
export interface BuiltInInput {
	readonly prompt: string;
	readonly definitions: readonly string[];
}

export type BuiltInInputState = 'same' | 'promptChanged' | 'toolsChanged' | 'bothChanged' | 'unavailable';

const maxDefinitions = 64;
const version = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const definition = ({ name, description, input_schema }: AITool) => JSON.stringify([name, description, input_schema]);

export function validBuiltInInput(input: BuiltInInput, count: number): boolean {
	if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2
		|| !Object.hasOwn(input, 'prompt') || !Object.hasOwn(input, 'definitions') || !version(input.prompt)
		|| !Array.isArray(input.definitions) || !count || count > maxDefinitions || input.definitions.length !== count
		|| Object.keys(input.definitions).length !== count) { return false; }
	const unique = new Set(input.definitions);
	return unique.size === count && Array.from(unique).every(version);
}

// Prepare only shipped definitions. The restricted command tool has a
// different schema and must not be equated with its unrestricted variant.
export async function prepareBuiltIns(repository: string, question: string) {
	if (!version(repository) || !version(question)) { return; }
	const digest = async (kind: string, value: string) => {
		const bytes = VSBuffer.fromString(JSON.stringify([kind, repository, question, value]));
		try { return await projectConfigDigest(bytes); }
		finally { bytes.buffer.fill(0); }
	};
	try {
		const catalog = [...getBuiltInTools(), ...getAgentTools()].flatMap(tool => {
			const restricted = withoutCommandOutputFile(tool);
			return restricted === tool ? [tool] : [tool, restricted];
		});
		const [prompt, entries] = await Promise.all([
			digest('studio-base-prompt-v1', SYSTEM_PROMPT),
			Promise.all(catalog.map(async tool => {
				const key = definition(tool);
				return [key, await digest('studio-tool-definition-v1', key)] as const;
			})),
		]);
		return { prompt, catalog: new Map(entries) };
	} catch { return; }
}

/** The caller additionally checks the complete system text and the exact
 * projected tool array against the same submitted transport attempt. */
export function submittedBuiltIns(prepared: Awaited<ReturnType<typeof prepareBuiltIns>>, system: unknown, tools: readonly AITool[]): BuiltInInput | undefined {
	if (!prepared || typeof system !== 'string' || system !== SYSTEM_PROMPT && !system.startsWith(SYSTEM_PROMPT + '\n')
		|| !tools.length || tools.length > maxDefinitions) { return; }
	const definitions: string[] = [];
	for (const tool of tools) {
		const digest = prepared.catalog.get(definition(tool));
		if (!digest) { return; }
		definitions.push(digest);
	}
	return { prompt: prepared.prompt, definitions };
}

/** Check only the definitions offered then. A newly shipped unrelated tool
 * does not change the result. This is not a check of current availability. */
export async function reviewBuiltIns(repository: string, question: string, input: BuiltInInput): Promise<BuiltInInputState> {
	if (!validBuiltInInput(input, input?.definitions?.length)) { return 'unavailable'; }
	const current = await prepareBuiltIns(repository, question);
	if (!current) { return 'unavailable'; }
	const known = new Set(current.catalog.values());
	const prompt = current.prompt === input.prompt;
	const tools = input.definitions.every(key => known.has(key));
	return prompt ? tools ? 'same' : 'toolsChanged' : tools ? 'promptChanged' : 'bothChanged';
}
