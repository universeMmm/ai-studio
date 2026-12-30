/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../base/common/buffer.js';
import { isHighSurrogate } from '../../../base/common/strings.js';
import { prepareSessionBatches, sessionBatchLimits, type SessionMessage, type SessionSelection, type SessionSnapshot } from './sessionBatch.js';
import { type SessionReadReceipt, validReadReceipt } from './sessionReading.js';

/** Only these request-scoped digests may outlive the transient source graph. */
export interface SessionInputVersion {
	readonly v: 1;
	readonly version: string;
	readonly sources: readonly string[];
}

interface SessionInputs {
	readonly roots: readonly SessionSelection[];
	readonly snapshots: readonly SessionSnapshot[];
	readonly resources: ReadonlyMap<string, string>;
}

const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const dense = (values: readonly unknown[]) => Object.keys(values).length === values.length && !values.includes(undefined);

async function hash(parts: readonly unknown[]): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}

export async function sessionSourceKey(session: string, requestId: string, uri: string): Promise<string> {
	return hash(['session-source-v1', session, requestId, uri]);
}

/** Without a complete, contiguous set of source ordinals we cannot map a
 * persisted key back to the source that contributed each range. */
function sourceCount(receipt: SessionReadReceipt): number {
	if (!validReadReceipt(receipt) || receipt.status !== 'completed' || !receipt.completed || receipt.missing || receipt.deleted
		|| !dense(receipt.ranges)) { return 0; }
	let count = 0;
	for (const range of receipt.ranges) {
		if (!dense(range) || range[0] > count + 1) { return 0; }
		count = range[0];
	}
	return count;
}

/** Structural validation for persisted records. Recompute the version against
 * live sources to verify their identities, graph and text. */
export function isSessionInputVersion(value: unknown, receipt: SessionReadReceipt): value is SessionInputVersion {
	const item = value as SessionInputVersion;
	if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 3
		|| !Object.hasOwn(item, 'v') || !Object.hasOwn(item, 'version') || !Object.hasOwn(item, 'sources')
		|| item.v !== 1 || !digest(item.version) || !Array.isArray(item.sources)
		|| !item.sources.length || item.sources.length > sessionBatchLimits.maxSources || item.sources.length !== sourceCount(receipt)
		|| !dense(item.sources)) { return false; }
	return item.sources.every(digest) && new Set(item.sources).size === item.sources.length;
}

/** Replay only selection and coverage. Neither the model budget nor the
 * boundaries between successful reading batches belong to the input identity. */
export async function sessionInputVersion(session: string, requestId: string, inputs: SessionInputs, receipt: SessionReadReceipt): Promise<SessionInputVersion | undefined> {
	try {
		const count = sourceCount(receipt);
		const { roots, snapshots, resources } = inputs;
		if (!count || !Array.isArray(roots) || !Array.isArray(snapshots) || snapshots.length !== count || resources.size !== count
			|| typeof session !== 'string' || !session || typeof requestId !== 'string' || !requestId) { return undefined; }
		const plan = prepareSessionBatches(roots, snapshots, { fits: () => true });
		if (plan.missing.length || plan.deleted.length) { return undefined; }

		const uris: string[] = [];
		const ordinals = new Map<string, number>();
		for (const snapshot of snapshots) {
			const uri = resources.get(snapshot.source);
			if (typeof uri !== 'string' || !uri || uri === session || uris.includes(uri)) { return undefined; }
			ordinals.set(snapshot.source, uris.push(uri));
		}
		const selection = (item: SessionSelection) => item.whole
			? [ordinals.get(item.source), 'whole']
			: [ordinals.get(item.source), item.requestId, item.role, item.start, item.end];
		const coverage = [];
		let cursor = 0;
		let previous: SessionMessage | undefined;
		let text = '';
		for (const range of plan.ranges) {
			const first = receipt.ranges[cursor];
			if (!first) { return undefined; }
			const [source, position] = first;
			const snapshot: SessionSnapshot = snapshots[source - 1];
			const message = snapshot.messages[position - 1];
			if (snapshot.source !== range.source || message?.requestId !== range.requestId || message.role !== range.role) { return undefined; }
			if (message !== previous) {
				text = message.text.replace(/\r\n?/g, '\n');
				previous = message;
			}
			let offset = range.start;
			while (offset < range.end) {
				const part = receipt.ranges[cursor++];
				if (!part || part[0] !== source || part[1] !== position || part[2] !== offset || part[3] > range.end
					|| isHighSurrogate(text.charCodeAt(part[3] - 1))) { return undefined; }
				offset = part[3];
			}
			const links = message.references?.filter(link => range.start <= link.start && link.end <= range.end)
				.map(link => [link.start, link.end, selection(link.selection)]) ?? [];
			coverage.push([source, position, range.requestId, range.role, range.start, range.end, text.slice(range.start, range.end), links]);
		}
		if (cursor !== receipt.ranges.length) { return undefined; }

		// Capture every input synchronously before yielding to Web Crypto.
		const [version, sources] = await Promise.all([
			hash(['session-input-v1', session, requestId, uris, roots.map(selection), coverage]),
			Promise.all(uris.map(uri => sessionSourceKey(session, requestId, uri))),
		]);
		return { v: 1, version, sources };
	} catch {
		// A stale excerpt or a malformed/over-limit graph cannot prove equivalence.
		return undefined;
	}
}
