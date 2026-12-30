/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../../base/common/buffer.js';
import { hash } from '../../../../base/common/hash.js';
import { deepClone, equals } from '../../../../base/common/objects.js';
import { encodeAttachmentPrefix } from '../../../../platform/ai/common/gitInput.js';
import { maxImageBytes, type InlineInputVersion, type PreparedInlineInputs } from '../../../../platform/ai/common/inlineInput.js';
import type { InputRecord, InputSource } from '../../../../platform/ai/common/inputRecord.js';
import { submittedInlineInputs } from '../../../../platform/ai/common/startReview.js';
import type { IChatRequestVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { imageMimeType, type ResolvedInlineInput, takeStudioAttachment } from './studioAttachments.js';

type Scope = Omit<InlineInputVersion, 'version'>;

type Payload = Pick<ResolvedInlineInput, 'id' | 'name'> & (
	| { kind: 'image'; data: Uint8Array; image: { media_type: string } }
	| { kind: 'paste'; text: string }
);

async function digest(session: string, request: string, scope: Scope, content: Payload): Promise<string> {
	// Encode a short, unambiguous header followed by the actual bytes.
	// Rebuilding base64 from revived images would create large temporary strings.
	const encoder = new TextEncoder();
	const header = encoder.encode(JSON.stringify(['inline-v1', session, request, scope.variable, scope.kind, scope.bytes,
		!!scope.partial, content.id, content.name, content.kind === 'image' ? content.image.media_type : 'text']) + '\n');
	const payload = content.kind === 'image' ? content.data : encoder.encode(content.text);
	const bytes = new Uint8Array(header.length + payload.length);
	bytes.set(header);
	bytes.set(payload, header.length);
	return encodeHex(VSBuffer.wrap(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}

function sameImage(expected: Uint8Array, current: unknown): boolean {
	if (!(current instanceof Uint8Array) || expected.byteLength !== current.byteLength) { return false; }
	for (let i = 0; i < expected.length; i++) {
		if (expected[i] !== current[i]) { return false; }
	}
	return true;
}

/** Receives only what the attachment builder actually appended, before the
 * composer can change. Image strings live only until the transport check. */
export class InlineInputCapture {
	private readonly pending: Promise<InlineInputVersion | undefined>[] = [];
	private readonly images: { media_type: string; data: string }[] = [];

	constructor(private readonly session: string, private readonly request: string) { }

	add(source: InputSource, content: ResolvedInlineInput): void {
		const { kind, bytes, variable, identity, treatment } = source;
		if (content.kind === 'image') { this.images.push(content.image); }
		if (!bytes || kind !== content.kind || variable === undefined || typeof content.id !== 'string' || typeof content.name !== 'string'
			|| identity !== hash(content.id) || !content.name.isWellFormed()
			|| !content.id.isWellFormed() || (content.kind === 'paste' && !content.text.isWellFormed())
			|| (treatment !== 'included' && !(treatment === 'truncated' && kind === 'paste'))) { return; }
		const scope: Scope = { kind, bytes, variable, ...(treatment === 'truncated' && { partial: true }) };
		this.pending.push(digest(this.session, this.request, scope, content).then(version => ({ ...scope, version }), () => undefined));
	}

	async finish(): Promise<PreparedInlineInputs | undefined> {
		if (!this.pending.length) { return; }
		const versions = (await Promise.all(this.pending)).filter(item => item !== undefined);
		return versions.length ? { versions, images: this.images } : undefined;
	}
}

type Match = 'same' | 'different' | 'unavailable';
export interface InlineInputCheck {
	readonly matches: ReadonlyMap<number, Match>;
	/** Resample before expanding an existing result. Image buffers are mutable. */
	current(): boolean;
}

function entries(request: IChatRequestModel, versions: readonly InlineInputVersion[]) {
	const seen = new Set<string>();
	const wanted = new Set(versions.map(value => value.variable));
	const result = new Map<number, IChatRequestVariableEntry>();
	for (const [variable, entry] of request.variableData.variables.entries()) {
		if (!entry || typeof entry.id !== 'string') { continue; }
		const selection = takeStudioAttachment(entry, seen);
		if (selection && !selection.omitted && wanted.has(variable)) { result.set(variable, entry); }
	}
	return result;
}

function prefix(text: string, scope: InlineInputVersion): string | undefined {
	if (!scope.partial) { return text.length <= scope.bytes ? text : undefined; }
	const { written, read } = encodeAttachmentPrefix(text, new Uint8Array(scope.bytes));
	return written === scope.bytes ? text.slice(0, read) : undefined;
}

function capture(scope: InlineInputVersion, entry: IChatRequestVariableEntry) {
	const { id, name } = entry;
	if (typeof name !== 'string' || !name.isWellFormed() || !id.isWellFormed()) { return; }
	if (entry.kind === 'paste' && typeof entry.code === 'string') {
		const text = prefix(entry.code, scope);
		if (!text?.isWellFormed()) { return; }
		return {
			content: { kind: 'paste', id, name, text } as const,
			current: (item: IChatRequestVariableEntry) => item.kind === 'paste' && item.id === id && item.name === name
				&& typeof item.code === 'string' && prefix(item.code, scope) === text,
		};
	}
	if (entry.kind === 'image' && entry.value instanceof Uint8Array && entry.value.byteLength <= maxImageBytes) {
		const type = imageMimeType(entry.value);
		if (!type) { return; }
		const data = Uint8Array.from(entry.value);
		return {
			content: { kind: 'image', id, name, data, image: { media_type: type } } as const,
			current: (item: IChatRequestVariableEntry) => item.kind === 'image' && item.id === id && item.name === name
				&& sameImage(data, item.value),
		};
	}
	return undefined;
}

/** Use the native attachment saved on the request. Never rehydrate a
 * missing value from a file, the clipboard, a URL or a previous prompt. */
export async function checkInlineInputs(request: IChatRequestModel, record: InputRecord | undefined): Promise<InlineInputCheck | undefined> {
	const versions = deepClone(submittedInlineInputs(record));
	if (!record || !versions.length) { return; }
	const matches = new Map<number, Match>();
	const checks = new Map<number, (item: IChatRequestVariableEntry) => boolean>();
	const session = request.session.sessionResource.toString();
	const id = request.id;
	const original = entries(request, versions);
	const identities = () => versions.map(scope => record.sources.find(value => value.variable === scope.variable)?.identity);
	const initial = identities();
	await Promise.all(versions.map(async scope => {
		const variable = scope.variable;
		const item = original.get(variable);
		const source = record.sources.find(value => value.variable === variable);
		matches.set(variable, 'unavailable');
		if (!item || item.kind !== scope.kind || source?.identity !== hash(item.id)) { return; }
		if ((item.kind === 'image' && item.value instanceof Uint8Array && item.value.byteLength !== scope.bytes)
			|| (item.kind === 'paste' && typeof item.code === 'string' && !prefix(item.code, scope))) {
			matches.set(variable, 'different');
			return;
		}
		try {
			const snapshot = capture(scope, item);
			if (!snapshot) { return; }
			if (await digest(session, id, scope, snapshot.content) !== scope.version) {
				matches.set(variable, 'different');
				return;
			}
			matches.set(variable, 'same');
			checks.set(variable, snapshot.current);
		} catch { /* Unavailable data cannot establish equality. */ }
	}));
	return {
		matches,
		current() {
			if (session !== request.session.sessionResource.toString() || id !== request.id
				|| !equals(versions, submittedInlineInputs(record)) || !equals(initial, identities())) { return false; }
			const now = entries(request, versions);
			for (const [variable, check] of checks) {
				const item = now.get(variable);
				if (!item || !check(item)) { return false; }
			}
			return true;
		},
	};
}
