/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isUUID } from '../../base/common/uuid.js';

export type DelegationOperation =
	| { kind: 'delegations'; workspace: string }
	| { kind: 'delegationMessage'; workspace: string; id: string; messageId: string; text: string }
	| { kind: 'delegationSource'; workspace: string };

function identifier(value: unknown): value is string {
	return typeof value === 'string' && value.length === 36 && isUUID(value);
}

/** No caller-supplied origin, session, request or tool arguments. The return
 * route uses a frame-bound token in place of the sender's workspace ID. */
export function delegationOperation(value: Record<string, unknown>, workspace: string): DelegationOperation | undefined {
	const keys = Object.keys(value);
	const { kind, id, messageId, text } = value;
	if (kind === 'delegations' && keys.length === 2) { return { kind, workspace }; }
	if (kind === 'delegationSource' && keys.length === 2 && identifier(workspace)) { return { kind, workspace }; }
	if (kind === 'delegationMessage' && keys.length === 5 && keys.includes('id') && keys.includes('messageId') && keys.includes('text')
		&& identifier(id) && identifier(messageId) && typeof text === 'string' && text.length <= 4096 && text.trim()) {
		return { kind, workspace, id, messageId, text };
	}
	return undefined;
}

/** Even a stale peer must never return a rich delegation record to the caller. */
export function delegationAnswer(kind: DelegationOperation['kind'], payload: unknown): unknown {
	if (kind === 'delegationSource') { return payload === true; }
	if (kind === 'delegationMessage') {
		return payload === 'delivered' || payload === 'declined' || payload === 'unavailable' ? payload : undefined;
	}
	if (!Array.isArray(payload) || payload.length > 64) { return []; }
	return payload.flatMap(item => {
		if (!item || typeof item !== 'object' || Array.isArray(item)) { return []; }
		const { id, name, type } = item as Record<string, unknown>;
		if (!identifier(id) || type !== 'Explore' && type !== 'Plan' && type !== 'verification' && type !== 'general-purpose') { return []; }
		const label = typeof name === 'string' && /^[\p{L}\p{N}_ .-]{1,64}$/u.test(name) && !isUUID(name) ? name.trim() : '';
		return [{ id, name: label || type, type }];
	});
}
