/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import type { AIMessage } from './aiTypes.js';
import type { ConversationTurn, NativeHistoryTurn } from './conversationMemory.js';
import { withinAttachmentBudget } from './inlineInput.js';
import type { InputRecord } from './inputRecord.js';
import { sessionBatchLimits } from './sessionBatch.js';

export interface HistoryInputReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly source: number;
	readonly bytes: number;
	readonly version: string;
}

/** Snapshot only ordinary question/answer text. Never hash an archive,
 * hidden reasoning, a session reference or a provider's tool messages. */
export function historySnapshot(turns: readonly NativeHistoryTurn[]) {
	if (!turns.length || turns.length * 2 > sessionBatchLimits.maxMessages) { return; }
	const seen = new Set<string>();
	const entries: [string, string, string][] = [];
	const messages: { role: 'user' | 'assistant'; content: string }[] = [];
	let length = 0;
	for (const turn of turns) {
		if (!turn) { return; }
		const { requestId, userMessage, assistantMessage } = turn;
		if (!requestId || seen.has(requestId) || !userMessage || !assistantMessage
			|| typeof requestId !== 'string' || typeof userMessage !== 'string' || typeof assistantMessage !== 'string') { return; }
		length += requestId.length + userMessage.length + assistantMessage.length;
		if (length > sessionBatchLimits.maxText || !requestId.isWellFormed() || !userMessage.isWellFormed() || !assistantMessage.isWellFormed()
			|| !userMessage.trim() || !assistantMessage.trim()) { return; }
		seen.add(requestId);
		entries.push([requestId, userMessage, assistantMessage]);
		messages.push({ role: 'user', content: userMessage }, { role: 'assistant', content: assistantMessage });
	}
	return { entries, messages };
}

type HistorySnapshot = NonNullable<ReturnType<typeof historySnapshot>>;

export function historyTextBytes(snapshot: HistorySnapshot): number {
	const encoder = new TextEncoder();
	return snapshot.messages.reduce((sum, item) => sum + encoder.encode(item.content).length, 0);
}

export async function historyVersion(snapshot: HistorySnapshot, question: string): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(['studio-history-v1', question, snapshot.entries]));
	try {
		return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
	} finally {
		bytes.fill(0);
	}
}

export function prepareHistoryInput(turns: readonly ConversationTurn[], actual: readonly AIMessage[], source: number, question: string) {
	// An archived turn may include an expanded attachment that the current
	// transcript cannot reproduce. Do not treat its display text as a match.
	if (turns.length * 2 !== actual.length || turns.some(turn => turn.userMessage !== turn.sourceUserMessage)) { return; }
	const snapshot = historySnapshot(turns);
	if (!snapshot || snapshot.messages.some(({ role, content }, i) => actual[i]?.role !== role || actual[i].content !== content)) { return; }
	const bytes = historyTextBytes(snapshot);
	return { source, bytes, messages: snapshot.messages, pending: historyVersion(snapshot, question).catch(() => undefined) };
}

export function validHistoryInput(receipt: HistoryInputReceipt, record: InputRecord): boolean {
	if (record.retryOf !== undefined || !receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== 5
		|| !['v', 'source', 'attempt', 'bytes', 'version'].every(key => Object.hasOwn(receipt, key))
		|| receipt.v !== 1 || !Number.isSafeInteger(receipt.source) || !record.question || receipt.attempt !== record.question.attempt
		|| !Number.isSafeInteger(receipt.bytes) || typeof receipt.version !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.version)) { return false; }
	const source = record.sources[receipt.source];
	const count = source?.count;
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	if (source?.kind !== 'history' || source.treatment !== 'included' || !count || count % 2 || count > sessionBatchLimits.maxMessages
		|| record.sources.filter(item => item.kind === 'history').length !== 1
		|| Object.entries(source).some(([key, value]) => value !== undefined && key !== 'kind' && key !== 'count' && key !== 'treatment')
		|| !attempt?.scope || attempt.purpose !== 'chat' || attempt.provider === 'extension' || attempt.delegate !== undefined
		|| attempt.compaction || attempt.toolResults || attempt.messages !== count + 2
		|| attempt.scope.sources[receipt.source] !== 'included' || attempt.scope.history.original !== count
		|| attempt.scope.history.summary || attempt.scope.history.omitted) { return false; }
	return receipt.bytes >= count && receipt.bytes <= sessionBatchLimits.maxText * 3 && receipt.bytes < attempt.textBytes
		&& withinAttachmentBudget(record, attempt, receipt.bytes);
}
