/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentRunResult, AgentRunStatus } from './agentRunResult.js';
import { auditKey } from './toolAudit.js';

// Native chat outlives the rotating workspace step archive. Keep only counts,
// the disposition and a local binding. Never persist tool arguments, response
// text, audit entries or paths here. This summary cannot authorize any action.
export interface RunSummary {
	readonly v: 1;
	readonly binding: string;
	readonly status: AgentRunStatus;
	readonly files: number;
	readonly errors: number;
	readonly sent: number;
	readonly received: number;
	readonly hasAnswer: boolean;
	readonly usage: AgentRunResult['usage'];
}

const binding = (session: string, request: string) => auditKey(JSON.stringify([session, request]));

export function summarizeRun(result: AgentRunResult | undefined, session: string, request: string): RunSummary | undefined {
	if (!result?.ended || result.chatSessionId !== session || result.requestId !== request) { return undefined; }
	return {
		v: 1, binding: binding(session, request), status: result.status,
		files: result.changedFiles.length, errors: result.errors.length,
		sent: result.attempts.filter(attempt => attempt.phase === 'sent').length,
		received: result.attempts.filter(attempt => attempt.phase === 'received').length,
		hasAnswer: !!result.finalMessage,
		usage: result.usage && { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens },
	};
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export function readRunSummary(value: unknown, session: string, request: string): RunSummary | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) { return undefined; }
	const { v, binding: id, status, files, errors, sent, received, hasAnswer, usage } = value as RunSummary;
	if (v !== 1 || id !== binding(session, request) || !['success', 'failed', 'cancelled', 'partial', 'unknown'].includes(status)
		|| !count(files) || !count(errors) || !count(sent) || !count(received) || typeof hasAnswer !== 'boolean'
		|| usage !== null && (!usage || !count(usage.inputTokens) || !count(usage.outputTokens))) { return undefined; }
	return {
		v, binding: id, status, files, errors, sent, received, hasAnswer,
		usage: usage && { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
	};
}
