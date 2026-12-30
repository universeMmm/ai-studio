/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { StringSHA1 } from '../../../../base/common/hash.js';
import { LRUCache } from '../../../../base/common/map.js';
import { isUUID } from '../../../../base/common/uuid.js';
import type { SubAgentType } from '../../../../platform/ai/common/aiTypes.js';

export interface PeerDelegate {
	readonly id: string;
	readonly type: SubAgentType;
	readonly name: string;
}

export interface LocalDelegate extends PeerDelegate {
	readonly sessionId: string;
	readonly requestId: string;
	readonly executionId: string;
}

export type PeerReceipt = 'delivered' | 'unavailable' | 'declined';

interface Receipt {
	readonly fingerprint: string;
	readonly id: string;
	readonly answer: Promise<PeerReceipt>;
}

/** The picker exports only a small display label and the opaque child ID.
 * Keep the exact parent binding in the target renderer until delivery. */
export class StudioPeerDelegations {
	private readonly offers = new LRUCache<string, readonly LocalDelegate[]>(64);
	private readonly receipts = new Map<string, Receipt>();

	constructor(
		private readonly current: () => readonly LocalDelegate[],
		private readonly sourceLive: (client: string) => Promise<boolean>,
		private readonly confirm: (client: string, name: string, text: string, live: () => boolean) => Promise<boolean>,
		private readonly deliver: (target: LocalDelegate, text: string, messageId: string) => Promise<boolean>,
	) { }

	async serve(operation: Record<string, unknown>): Promise<readonly PeerDelegate[] | PeerReceipt> {
		const client = operation.client as { id?: unknown; name?: unknown } | undefined;
		if (typeof client?.id !== 'string' || !isUUID(client.id) || typeof client.name !== 'string' || !client.name) { return 'unavailable'; }
		const source = client.id;
		if (operation.kind === 'delegations') {
			if (!await this.sourceLive(source)) { return []; }
			const targets = this.current();
			this.offers.set(source, targets);
			return targets.map(({ id, type, name }) => ({ id, type, name }));
		}
		const { id, messageId, text } = operation;
		if (operation.kind !== 'delegationMessage' || typeof id !== 'string' || !isUUID(id) || typeof messageId !== 'string' || !isUUID(messageId)
			|| typeof text !== 'string' || !text.trim() || text.length > 4096) { return 'unavailable'; }
		const hash = new StringSHA1();
		hash.update(JSON.stringify([source, id, text]));
		const fingerprint = hash.digest();
		const previous = this.receipts.get(messageId);
		if (previous) { return previous.fingerprint === fingerprint ? previous.answer : 'unavailable'; }
		const target = this.offers.get(source)?.find(item => item.id === id);
		if (!target) { return 'unavailable'; }
		if (this.receipts.size >= 512) {
			// Never evict the receipt of a live child and repeat a confirmation.
			const live = new Set(this.current().map(item => item.id));
			for (const [key, receipt] of this.receipts) {
				if (!live.has(receipt.id)) { this.receipts.delete(key); }
			}
			if (this.receipts.size >= 512) { return 'unavailable'; }
		}
		const answer = this.decide(source, client.name, target, text, messageId).catch(() => 'unavailable' as const);
		this.receipts.set(messageId, { id, fingerprint, answer });
		return answer;
	}

	private async decide(source: string, client: string, target: LocalDelegate, text: string, messageId: string): Promise<PeerReceipt> {
		const live = () => this.current().some(item => item.id === target.id && item.name === target.name
			&& item.executionId === target.executionId && item.sessionId === target.sessionId && item.requestId === target.requestId);
		if (!live() || !await this.sourceLive(source) || !live()) { return 'unavailable'; }
		const accepted = await this.confirm(client, target.name, text, live);
		if (!live()) { return 'unavailable'; }
		if (!accepted) { return 'declined'; }
		if (!await this.sourceLive(source) || !live()) { return 'unavailable'; }
		return await this.deliver(target, text, messageId) ? 'delivered' : 'unavailable';
	}
}
