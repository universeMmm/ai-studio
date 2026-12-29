/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isHTMLButtonElement, isMouseEvent } from '../../../../base/browser/dom.js';
import type { DelegationRecord } from '../../../../platform/ai/common/delegation.js';

interface Grant {
	readonly session: string;
	readonly request: string;
	readonly id: string;
	readonly expires: number;
}

// Both the public command and the chat entry point need proof of the same
// user action. The command consumes the click and issues a separate receipt.
const used = new WeakSet<MouseEvent>();
const clicks = new WeakMap<object, Grant & { binding: string }>();
const submissions = new WeakMap<object, Grant>();

function binding(record: DelegationRecord | undefined): string | undefined {
	if (!record?.member || !record.retryable || (record.status !== 'error' && record.status !== 'blocked')) { return; }
	const { role, model, modelId, apiType } = record.member;
	return JSON.stringify([record.status, role, model, modelId, apiType]);
}

export function issueTeamRetryClick(event: MouseEvent, record: DelegationRecord): object | undefined {
	const button = event.currentTarget;
	const target = binding(record);
	if (!target || !record.sessionId || !record.requestId || !isMouseEvent(event) || !event.isTrusted || event.type !== 'click'
		|| event.button !== 0 || used.has(event) || !isHTMLButtonElement(button) || !button.isConnected || button.disabled
		|| !button.classList.contains('studio-delegation-retry') || button.closest('[data-delegation-id]')?.getAttribute('data-delegation-id') !== record.id) {
		return;
	}
	used.add(event);
	const token = Object.freeze({});
	clicks.set(token, { session: record.sessionId, request: record.requestId, id: record.id, binding: target, expires: performance.now() + 15_000 });
	return token;
}

export function claimTeamRetryClick(token: object | undefined, record: DelegationRecord | undefined): object | undefined {
	if (!token) { return; }
	const grant = clicks.get(token);
	clicks.delete(token);
	if (!grant || performance.now() >= grant.expires || !record || grant.session !== record.sessionId || grant.request !== record.requestId
		|| grant.id !== record.id || grant.binding !== binding(record)) { return; }
	const submission = Object.freeze({});
	submissions.set(submission, grant);
	return submission;
}

export function consumeTeamRetry(token: object | undefined, sessionId: string, requestId: string, id: string): boolean {
	if (!token) { return false; }
	const grant = submissions.get(token);
	submissions.delete(token);
	return !!grant && performance.now() < grant.expires && grant.session === sessionId && grant.request === requestId && grant.id === id;
}
