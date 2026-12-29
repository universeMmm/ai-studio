/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { isValidBasename } from '../../../base/common/extpath.js';
import { StringSHA1 } from '../../../base/common/hash.js';
import { visit } from '../../../base/common/json.js';
import { isSensitiveFile } from './sensitiveFiles.js';

export interface WorkflowDefinition {
	readonly version: 1;
	readonly name: string;
	readonly steps: WorkflowStep[];
}

export type WorkflowStep = {
	readonly id: string;
	readonly title?: string;
	readonly needs?: string[];
	readonly when?: 'success' | 'failure';
} & (
	| { readonly type: 'read'; readonly path: string; readonly retries?: number }
	| { readonly type: 'check'; readonly path: string; readonly contains: string; readonly retries?: number }
	| { readonly type: 'skill'; readonly skill: string; readonly retries?: number }
	| { readonly type: 'write'; readonly path: string; readonly content: string; readonly retries?: never }
	| { readonly type: 'edit'; readonly path: string; readonly before: string; readonly after: string; readonly from: string; readonly retries?: never }
	| { readonly type: 'command'; readonly command: string; readonly retries?: never }
);

export interface WorkflowOutput {
	readonly kind: 'file' | 'summary';
	readonly fingerprint: string;
}

export function workflowOutputKind(step: WorkflowStep): WorkflowOutput['kind'] {
	return step.type === 'command' || step.type === 'skill' ? 'summary' : 'file';
}

/** Detect changes to the exact source on resume. This does not confer approval. */
export function workflowFingerprint(source: string): string {
	const hash = new StringSHA1();
	hash.update(source);
	return hash.digest();
}

export const workflowSourceLimit = 256 * 1024;
const maxSteps = 64;
const encoder = new TextEncoder();

function invalid(message: string, step?: number): never {
	throw new ExpectedError('工作流' + (step ? '第 ' + step + ' 步' : '') + message + '。');
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function id(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 64 && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(value);
}

function line(value: unknown, limit: number): value is string {
	return typeof value === 'string' && value.length <= limit && value.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value);
}

function text(value: unknown, limit: number): value is string {
	return typeof value === 'string' && value.length <= limit && !/[\0\p{Cs}]/u.test(value) && encoder.encode(value).byteLength <= limit;
}

/** Require a portable, literal project path. The executor must still check the resolved target on disk. */
function projectPath(value: unknown): value is string {
	return line(value, 4096) && !/^(?:~\/|~$)|%[0-9a-f]{2}/i.test(value)
		&& value.split('/').every(part => isValidBasename(part, true) && !/^\.(?:ai-studio|vscode|ssh|aws|gnupg)$/i.test(part))
		&& !isSensitiveFile(value);
}

/** JSON.parse silently overwrites duplicate keys, including escaped spellings. Check them before using any value. */
function checkKeys(source: string): void {
	const objects: Set<string>[] = [];
	let depth = 0;
	let step = 0;
	const begin = () => {
		// The deepest supported container is steps[i].needs.
		if (++depth > 4) { invalid('嵌套过深', step); }
	};
	visit(source, {
		onArrayBegin: begin,
		onArrayEnd() { depth--; },
		onObjectBegin() {
			begin();
			if (depth === 3) { step++; }
			objects.push(new Set());
		},
		onObjectEnd() { objects.pop(); depth--; },
		onObjectProperty(name) {
			const keys = objects[objects.length - 1];
			if (keys.has(name)) { invalid('包含重复字段', depth === 3 ? step : undefined); }
			keys.add(name);
		}
	});
}

function checkStep(value: unknown, index: number): asserts value is WorkflowStep {
	if (!record(value)) { invalid('必须是对象', index); }
	if (!id(value.id)) { invalid('的 id 无效', index); }
	if (value.title !== undefined && !line(value.title, 128)) { invalid('的 title 无效', index); }
	const needs = value.needs === undefined ? [] : value.needs;
	if (!Array.isArray(needs) || needs.length > maxSteps || !needs.every(id) || new Set(needs).size !== needs.length) {
		invalid('的 needs 必须是无重复的步骤 ID 列表', index);
	}
	if (value.when !== undefined && value.when !== 'success' && value.when !== 'failure') { invalid('的 when 无效', index); }
	if (value.when === 'failure' && !needs.length) { invalid('的失败分支必须指定依赖', index); }
	if (value.retries !== undefined && (typeof value.retries !== 'number' || !Number.isInteger(value.retries) || value.retries < 0 || value.retries > 2)) {
		invalid('的 retries 必须为 0 至 2 的整数', index);
	}

	const allowed = ['id', 'type', 'title', 'needs', 'when'];
	switch (value.type) {
		case 'read':
			allowed.push('path', 'retries');
			break;
		case 'check':
			allowed.push('path', 'contains', 'retries');
			if (!text(value.contains, 65536) || !value.contains) { invalid('的 contains 必须为非空文本', index); }
			break;
		case 'write':
			allowed.push('path', 'content');
			if (!text(value.content, 65536)) { invalid('的 content 无效或过长', index); }
			break;
		case 'edit':
			allowed.push('path', 'from', 'before', 'after');
			if (!id(value.from) || !needs.includes(value.from)) { invalid('的 from 必须是直接依赖的读取步骤', index); }
			if (!text(value.before, 65536) || !value.before || !text(value.after, 65536) || value.before === value.after) {
				invalid('需要非空的 before 和与其不同的 after', index);
			}
			break;
		case 'command':
			allowed.push('command');
			if (!line(value.command, 4096)) { invalid('的 command 必须为非空单行文本', index); }
			break;
		case 'skill':
			allowed.push('skill', 'retries');
			if (!line(value.skill, 128) || /[\\/]/.test(value.skill) || value.skill.trim() !== value.skill) {
				invalid('的 skill 必须是技能名称', index);
			}
			break;
		default:
			invalid('的 type 无效', index);
	}
	if (Object.keys(value).some(key => !allowed.includes(key))) { invalid('包含未知或不适用的字段', index); }
	if (allowed.includes('path') && !projectPath(value.path)) { invalid('的 path 必须是项目内的非敏感相对路径', index); }
}

function checkDependencies(steps: WorkflowStep[]): void {
	const byId = new Map<string, WorkflowStep>();
	for (const [index, step] of steps.entries()) {
		if (byId.has(step.id)) { invalid('的 id 重复', index + 1); }
		byId.set(step.id, step);
	}
	for (const [index, step] of steps.entries()) {
		for (const [position, dependency] of (step.needs ?? []).entries()) {
			if (!byId.has(dependency)) { invalid('的 needs[' + position + '] 引用了不存在的步骤', index + 1); }
		}
		if (step.type === 'edit') {
			const source = byId.get(step.from);
			if (source?.type !== 'read' || source.path !== step.path) { invalid('的 from 必须读取同一路径', index + 1); }
		}
	}

	const done = new Set<string>();
	const chain: string[] = [];
	const walk = (step: WorkflowStep): void => {
		if (done.has(step.id)) { return; }
		const start = chain.indexOf(step.id);
		if (start >= 0) { invalid('存在循环依赖（' + [...chain.slice(start), step.id].join(' → ') + '）'); }
		chain.push(step.id);
		for (const dependency of step.needs ?? []) { walk(byId.get(dependency)!); }
		chain.pop();
		done.add(step.id);
	};
	steps.forEach(walk);
}

/** Validate the entire graph before scheduling. Preserve declaration order, including forward references. */
export function parseWorkflow(source: string): WorkflowDefinition {
	if (!text(source, workflowSourceLimit)) { invalid('必须是 256 KiB 以内的有效文本'); }
	let value: unknown;
	try { value = JSON.parse(source); }
	catch { invalid('的 JSON 格式无效'); }
	checkKeys(source);
	if (!record(value) || value.version !== 1 || Object.keys(value).some(key => !['version', 'name', 'steps'].includes(key))) {
		invalid('需要 version 为 1，且只允许 version、name 和 steps 字段');
	}
	if (!line(value.name, 128)) { invalid('的 name 无效'); }
	if (!Array.isArray(value.steps) || !value.steps.length || value.steps.length > maxSteps) { invalid('需要 1 至 64 个步骤'); }
	const steps = value.steps.map((step: unknown, index) => {
		checkStep(step, index + 1);
		return step;
	});
	checkDependencies(steps);
	return { version: 1, name: value.name, steps };
}
