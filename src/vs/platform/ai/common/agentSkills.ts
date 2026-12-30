/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import { CancellationTokenSource, type CancellationToken } from '../../../base/common/cancellation.js';
import { ExpectedError, isCancellationError } from '../../../base/common/errors.js';
import { hash } from '../../../base/common/hash.js';
import type { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import type { AIMessage, AIRequestOptions, AITool } from './aiTypes.js';
import { agentInputLimit, estimateAgentInputTokens } from './contextCompaction.js';
import type { InputRecorder } from './inputRecord.js';
import { skillBlock } from './projectSkillInput.js';
import { withSystemPrompt } from './systemPrompt.js';
import { toolResult } from './toolRuntime.js';

export interface SkillReceipt {
	readonly name: string;
	readonly source: string;
	readonly scope: 'project' | 'user' | 'extension' | 'plugin';
	readonly mode: 'manual' | 'automatic';
}

export interface AgentSkill extends Omit<SkillReceipt, 'mode'> {
	readonly uri: URI;
	readonly description: string;
	readonly automatic: boolean;
	readonly manual: boolean;
	readonly selected?: boolean;
	load(token: CancellationToken, observeProjectFile?: (root: URI, raw: VSBuffer) => void): Promise<string>;
}

const label = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max
	&& !/[\p{Cc}\p{Cf}\u2028\u2029]|(?:^|\s)(?:\/|[A-Za-z]:\\)|:\/\//u.test(value);

export function isSkillReceipt(value: unknown): value is SkillReceipt {
	const item = value as SkillReceipt;
	return !!item && Object.keys(item).length === 4 && label(item.name, 128) && label(item.source, 320)
		&& ['project', 'user', 'extension', 'plugin'].includes(item.scope) && ['manual', 'automatic'].includes(item.mode);
}

/** The host owns these callbacks. There is no path or command supplied by the model. */
export interface SkillInvocation {
	readonly receipt: SkillReceipt;
	run(signal: AbortSignal, interrupt: AbortSignal, permitted: () => boolean): Promise<string>;
}

interface SkillInput {
	messages: AIMessage[];
	tools: AITool[];
	options: AIRequestOptions;
	recorder?: InputRecorder;
}

/** Each instance exists for exactly one foreground turn. Only opaque ids from
 * this catalog can resolve, even if names collide or a source disappears. */
export class TurnSkills {
	private readonly skills = new Map<string, AgentSkill>();
	private readonly loaded = new Set<string>();
	private readonly offered = new Set<string>();
	readonly manual: string[] = [];

	constructor(skills: readonly AgentSkill[]) {
		const seen = new Set<string>();
		for (const skill of skills) {
			const uri = skill.uri.toString();
			if (seen.has(uri)) { continue; }
			seen.add(uri);
			const { name, source, scope } = skill;
			if (!isSkillReceipt({ name, source, scope, mode: 'manual' })) {
				if (skill.selected) { throw new ExpectedError('技能名称或来源不可用，请检查选择。'); }
				continue;
			}
			// Do not reuse a position in a later catalog for another source.
			const id = generateUuid();
			this.skills.set(id, skill);
			if (skill.selected && skill.manual) { this.manual.push(id); }
		}
	}

	get hasLoaded(): boolean { return !!this.loaded.size; }

	/** Bound the catalog independently from the body budget. Never truncate a skill body. */
	definition(tool: AITool, options: AIRequestOptions): AITool | undefined {
		let remaining = Math.min(12000, Math.floor(agentInputLimit(options, 'chat') / 4));
		const lines: string[] = [];
		this.offered.clear();
		for (const [id, skill] of this.skills) {
			if (!skill.automatic || !skill.description.trim()) { continue; }
			const { name, source, scope } = skill;
			const description = skill.description.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim().slice(0, 320);
			const line = JSON.stringify({ id, name, description, source, scope });
			if (line.length + id.length > remaining) { continue; }
			this.offered.add(id);
			lines.push(line);
			remaining -= line.length + id.length + 4;
		}
		if (!lines.length) { return undefined; }
		return { name: tool.name, description: tool.description + '\n' + lines.join('\n'),
			input_schema: { type: 'object', properties: { id: { type: 'string', enum: [...this.offered] } }, required: ['id'] } };
	}

	invocation(id: unknown, mode: SkillReceipt['mode'], callId: string, input: SkillInput): SkillInvocation | undefined {
		if (typeof id !== 'string' || !(mode === 'manual' ? this.manual.includes(id) : this.offered.has(id))) { return undefined; }
		const skill = this.skills.get(id);
		if (!skill) { return undefined; }
		const { name, source, scope } = skill;
		const receipt: SkillReceipt = { name, source, scope, mode };
		return { receipt, run: async (signal, interrupt, permitted) => {
			if (this.loaded.has(id)) { return '已在本轮加载 ' + name + ' · ' + source; }
			const cancellation = new CancellationTokenSource();
			const cancel = () => cancellation.cancel();
			signal.addEventListener('abort', cancel);
			interrupt.addEventListener('abort', cancel);
			const check = () => {
				if (signal.aborted || interrupt.aborted || !permitted()) { throw new ExpectedError('技能调用已中断或权限已变化。'); }
			};
			try {
				check();
				let selected: { root: URI; raw: VSBuffer } | undefined;
				const text = await skill.load(cancellation.token, mode === 'manual' && scope === 'project' && input.recorder
					? (root, raw) => { selected = { root, raw }; } : undefined);
				check();
				const { messages, options, tools, recorder } = input;
				const system = messages[0];
				if (!text.trim() || system?.role !== 'system' || typeof system.content !== 'string') { throw new ExpectedError('无法完整加载技能。'); }
				const result = '已加载 ' + name + ' · ' + source;
				const offset = system.content.length;
				const content = system.content + skillBlock(receipt, text);
				const next: AIMessage[] = [{ ...system, content }, ...messages.slice(1)];
				if (mode === 'automatic') { next.push({ role: 'tool', content: [toolResult(callId, result, 'success')] }); }
				if (estimateAgentInputTokens(withSystemPrompt(next), tools) > agentInputLimit(options, 'chat')) {
					throw new ExpectedError('上下文预算不足，未加载技能。请减少附件或缩短技能正文。');
				}
				system.content = content;
				this.loaded.add(id);
				if (recorder) {
					const index = recorder.data.sources.length;
					recorder.source({ kind: 'skill', treatment: 'included', skill: receipt, identity: hash(skill.uri.toString()), bytes: new TextEncoder().encode(text).byteLength }, system);
					if (selected) { recorder.projectSkill(index, selected.root, skill.uri, selected.raw, text, offset); }
				}
				return result;
			} catch (error) {
				input.recorder?.source({ kind: 'skill', treatment: 'omitted', skill: receipt, identity: hash(skill.uri.toString()) });
				if (isCancellationError(error) || error instanceof ExpectedError) { throw error; }
				throw new ExpectedError('技能来源无法读取，请检查后重新选择。');
			} finally {
				signal.removeEventListener('abort', cancel);
				interrupt.removeEventListener('abort', cancel);
				cancellation.dispose();
			}
		} };
	}
}
