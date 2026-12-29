/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentRunResult } from '../../../../platform/ai/common/agentRunResult.js';
import type { RunCheckRow } from '../../../../platform/ai/common/runChecks.js';
import { auditKey } from '../../../../platform/ai/common/toolAudit.js';
import { shareToolId } from './studioToolLabels.js';

interface CheckSummary {
	readonly kind: 'command' | 'test' | 'diagnostics' | 'notRun';
	readonly exit?: number;
	readonly errors?: number;
	readonly warnings?: number;
	readonly partial?: boolean;
	readonly after: boolean;
	readonly previous?: number;
	readonly changed: boolean;
}

interface StepSummary {
	readonly number: number;
	readonly tool: string;
	readonly call?: string;
	readonly outcome: 'success' | 'error' | 'denied' | 'cancelled' | 'unknown';
	readonly check?: CheckSummary;
}

export interface StudioShareHistory {
	readonly binding: string;
	readonly version: 1;
	readonly steps: readonly StepSummary[];
}

function summarizeCheck(row: RunCheckRow): CheckSummary {
	const { check, laterEdits, previous, environmentChanged } = row;
	const flags = { after: laterEdits, previous, changed: environmentChanged };
	if (check.kind === 'diagnostics') {
		return { kind: 'diagnostics', errors: check.items.filter(item => item.severity === 'error').length,
			warnings: check.items.filter(item => item.severity === 'warning').length, partial: check.truncated, ...flags };
	}
	if (check.kind === 'notRun') { return { kind: 'notRun', ...flags }; }
	return { kind: check.test ? 'test' : 'command', exit: check.exitCode, ...flags };
}

/** Only fixed tool codes, outcomes, counts and local correlation hashes survive.
 * No terminal output, arguments, plans, paths, model content or diagnostic text. */
export function summarizeShareHistory(run: AgentRunResult, binding: string, checks: readonly RunCheckRow[]): StudioShareHistory {
	const results = new Set(run.steps.filter(step => step.type === 'tool_result').map(step => step.toolCallId));
	const steps: StepSummary[] = [];
	for (const step of run.steps) {
		if (step.type !== 'tool_result' && !(step.type === 'tool_use' && !results.has(step.toolCallId))) { continue; }
		const row = checks.find(row => row.step === step.stepNumber);
		steps.push({ number: step.stepNumber, call: step.toolCallId ? auditKey(step.toolCallId) : undefined, tool: shareToolId(step.toolName),
			outcome: step.outcome ?? 'unknown', check: row && summarizeCheck(row) });
	}
	return { binding, version: 1, steps };
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

// Restored metadata may contain fields from other versions. Rebuild each
// variant so command output, diagnostics and unrelated properties stay local.
function readCheck(value: CheckSummary, step: number): CheckSummary | undefined {
	if (!value || typeof value.after !== 'boolean' || typeof value.changed !== 'boolean'
		|| value.previous !== undefined && (!count(value.previous) || value.previous === 0 || value.previous >= step)) { return undefined; }
	const flags = { after: value.after, previous: value.previous, changed: value.changed };
	switch (value.kind) {
		case 'diagnostics':
			if (!count(value.errors) || !count(value.warnings) || typeof value.partial !== 'boolean') { return undefined; }
			return { kind: value.kind, errors: value.errors, warnings: value.warnings, partial: value.partial, ...flags };
		case 'notRun':
			return { kind: value.kind, ...flags };
		case 'command':
		case 'test':
			return Number.isSafeInteger(value.exit) ? { kind: value.kind, exit: value.exit, ...flags } : undefined;
		default:
			return undefined;
	}
}

export function readShareHistory(raw: unknown, binding: string): readonly StepSummary[] | undefined {
	const history = raw as StudioShareHistory | undefined;
	if (!history || history.binding !== binding || history.version !== 1 || !Array.isArray(history.steps) || history.steps.length > 2000) { return undefined; }
	const result: StepSummary[] = [];
	for (const step of history.steps as readonly StepSummary[]) {
		if (!step || !count(step.number) || step.number <= (result.at(-1)?.number ?? 0)
			|| step.call !== undefined && (typeof step.call !== 'string' || !/^[a-f0-9]{40}$/.test(step.call))
			|| !['success', 'error', 'denied', 'cancelled', 'unknown'].includes(step.outcome) || typeof step.tool !== 'string') { return undefined; }
		const check = step.check === undefined ? undefined : readCheck(step.check, step.number);
		if (step.check !== undefined && !check) { return undefined; }
		result.push({ number: step.number, tool: shareToolId(step.tool), call: step.call, outcome: step.outcome, check });
	}
	return result;
}

export function shareCheckText(check: CheckSummary): string {
	const message = check.kind === 'notRun' ? '检查未运行' : check.kind === 'diagnostics'
		? `诊断结果 · ${check.errors} 个错误 · ${check.warnings} 个警告${check.partial ? '（部分结果）' : ''}`
		: (check.kind === 'test' ? '测试命令' : '命令') + ' · 退出码 ' + check.exit;
	return [message, check.previous ? '再次检查' : '', check.changed ? '执行环境有变' : '', check.after ? '检查后又有改动' : ''].filter(Boolean).join(' · ');
}
