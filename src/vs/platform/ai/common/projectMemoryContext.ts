/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hash } from '../../../base/common/hash.js';
import type { URI } from '../../../base/common/uri.js';
import type { AIMessage, AIRequestOptions, AITool } from './aiTypes.js';
import { agentInputLimit, estimateAgentInputTokens } from './contextCompaction.js';
import type { InputRecorder } from './inputRecord.js';
import { projectMemoryBlock } from './projectMemoryInput.js';
import { type ProjectMemorySnapshot, validateProjectMemory } from './projectMemoryStore.js';
import { withSystemPrompt } from './systemPrompt.js';

/** Only an explicit, single-line request can expose the proposal tool. The
 * model may select the convention, but cannot invent or import its content. */
export function memoryRequest(message: string): string | undefined {
	const match = /^(?:请(?:帮我)?|帮我)?(?:记住|保存为项目记忆|保存项目约定)|^(?:please\s+)?(?:remember\b|save (?:this )?(?:project )?(?:convention|memory)\b)/i.exec(message.trim());
	if (!match || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(message) || message.length > 300) { return undefined; }
	const body = message.trim().slice(match[0].length).replace(/^\s*(?:本?项目约定)?\s*[:：]?\s*/, '');
	return validateProjectMemory(body) ? undefined : body;
}

export function validMemoryProposal(request: string, text: unknown): text is string {
	return typeof text === 'string' && text === text.trim() && !validateProjectMemory(text)
		&& request.replace(/[。.!！]$/, '') === text.replace(/[。.!！]$/, '');
}

/** Insert a newest-first prefix only after explicit user material is allocated.
 * Fit whole entries, keeping the same system message identity for input traces. */
export function appendProjectMemory(snapshot: ProjectMemorySnapshot, root: URI, messages: AIMessage[], tools: AITool[], options: AIRequestOptions, recorder?: InputRecorder): boolean {
	const system = messages[0];
	if (!snapshot.entries.length || system?.role !== 'system' || typeof system.content !== 'string') { return false; }
	const base = system.content;
	const estimate = (suffix: string) => estimateAgentInputTokens(withSystemPrompt([{ ...system, content: base + suffix }, ...messages.slice(1)]), tools);
	const limit = agentInputLimit(options, 'chat');
	const budget = Math.min(limit, estimate('') + Math.min(1024, Math.floor(limit / 16)));

	let count = 0;
	let high = snapshot.entries.length;
	while (count < high) {
		const middle = Math.ceil((count + high) / 2);
		if (estimate(projectMemoryBlock(snapshot, middle)) <= budget) { count = middle; }
		else { high = middle - 1; }
	}
	const receipt = { kind: 'projectMemory' as const, projectId: snapshot.projectId, root: hash(root.toString()), identity: hash(snapshot.revision) };
	if (count) {
		const block = projectMemoryBlock(snapshot, count);
		system.content = base + block;
		if (recorder) {
			const source = recorder.data.sources.length;
			recorder.source({ ...receipt, treatment: 'included', count, storeId: snapshot.storeId, bytes: new TextEncoder().encode(block).length }, system);
			recorder.expectProjectMemory(source, snapshot, system.content);
		}
	}
	if (count < snapshot.entries.length) { recorder?.source({ ...receipt, treatment: 'omitted', count: snapshot.entries.length - count }); }
	return count > 0;
}
