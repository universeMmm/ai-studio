/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { URI } from '../../../base/common/uri.js';
import type { AttemptRange } from '../common/attemptComparison.js';
import { isAttemptText, maxAttemptTextLength, readAttemptSelection } from '../common/attemptSelection.js';
import type { AttemptProposal } from '../common/attemptSession.js';
import type { NativeFileRevision } from '../common/nativeFileTypes.js';
import type { ToolMutationQueue } from '../common/toolMutationQueue.js';
import { type IStudioFileEdits, type StudioEditorSnapshot, StudioFileChanged, StudioFileDenied, nativeFileOperation } from './studioFileEdits.js';

interface Target {
	readonly root: URI;
	readonly uri: URI;
	readonly path: string;
	readonly before: string;
	readonly signal: AbortSignal;
	current(): boolean;
	/** Checks both copies and the source's non-target files and index. */
	verify(): Promise<void>;
}

interface State {
	readonly disk: NativeFileRevision;
	readonly bom: boolean;
	readonly editor?: StudioEditorSnapshot;
	readonly value: string;
}

function equal(a: State, b: State) {
	return a.disk.identity === b.disk.identity && a.disk.version === b.disk.version && a.bom === b.bom
		&& a.value === b.value && a.editor?.id === b.editor?.id && a.editor?.version === b.editor?.version;
}

/** Recreate the proposal on a later value only when the authorized text
 * still has one unambiguous location. Never guess at overlapping edits. */
export function refreshTurnEdit(before: string, after: string, range: AttemptRange, value: string): string | undefined {
	const selected = readAttemptSelection(before, range.path, range);
	if (!selected || !isAttemptText(value) || !isAttemptText(after) || value.length > maxAttemptTextLength) { return; }
	const { start, end, text } = selected;
	const suffix = before.slice(end);
	if (!text || before === after || after.length < start + suffix.length
		|| !after.startsWith(before.slice(0, start)) || !after.endsWith(suffix)) { return; }
	const position = value === before ? start : value.indexOf(text);
	if (position < 0 || value !== before && (before.indexOf(text) !== before.lastIndexOf(text) || value.lastIndexOf(text) !== position)) { return; }
	const result = value.slice(0, position) + after.slice(start, after.length - suffix.length) + value.slice(position + text.length);
	return isAttemptText(result) && result !== value && result.length <= maxAttemptTextLength ? result : undefined;
}

/** Bound to one URI, one native identity and one original turn. Only the
 * selected, validated worktree output is available to the caller. */
export class TurnAdoption {
	private initial?: State;
	private applied?: { ticket: string; before: State; after: State };

	constructor(private readonly target: Target, private readonly edits: IStudioFileEdits, private readonly queue: ToolMutationQueue) { }

	private guard() {
		this.target.signal.throwIfAborted();
		if (!this.edits.useNative || !this.target.current()) { throw new StudioFileDenied(); }
	}

	private async read(): Promise<State> {
		this.guard();
		const { root, uri, signal } = this.target;
		const file = await nativeFileOperation([root], uri, signal);
		this.guard();
		if (!file?.native || file.value.byteLength > 65536) { throw new StudioFileDenied(); }
		const bytes = file.value.buffer;
		const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
		const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		const editor = await this.edits.dirtyDocument(uri, [uri]);
		this.guard();
		if (editor ? editor.uri.toString() !== uri.toString() || !editor.isCurrent() : this.edits.isDirty(uri, [uri])) {
			throw new StudioFileChanged();
		}
		if (!isAttemptText(text)) { throw new StudioFileDenied(); }
		return { disk: file.native, bom, editor, value: editor?.value ?? text };
	}

	async bind(): Promise<void> {
		const { root, uri, path, before } = this.target;
		if (this.initial || uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment
			|| !path || root.with({ path: root.path.replace(/\/$/, '') + '/' + path }).toString() !== uri.toString()) { throw new StudioFileDenied(); }
		const state = await this.read();
		if (state.editor || state.value !== before) { throw new StudioFileChanged(); }
		this.initial = state;
	}

	async status() {
		const state = await this.read();
		if (this.initial?.disk.identity !== state.disk.identity) { throw new StudioFileDenied(); }
		return state.editor ? 'dirty' as const : equal(this.initial, state) ? 'current' as const : 'changed' as const;
	}

	private async replace(state: State, value: string, checkPair: boolean): Promise<State | 'conflict' | 'incomplete'> {
		const { uri, root, signal } = this.target;
		let dispatched = false;
		let editorApplied = false;
		try {
			return await this.queue.run(signal, async () => {
				this.guard();
				if (checkPair) { await this.target.verify(); }
				const fresh = await this.read();
				if (!equal(state, fresh)) { return 'conflict'; }
				this.guard();
				if (fresh.editor) {
					if (!fresh.editor.isCurrent()) { return 'conflict'; }
					dispatched = true;
					fresh.editor.apply(value);
					editorApplied = true;
					const result = await this.read();
					if (result.editor?.id !== fresh.editor.id || result.disk.identity !== state.disk.identity
						|| result.disk.version !== state.disk.version || result.value !== value) { return 'incomplete'; }
					return result;
				}
				if (this.edits.isDirty(uri, [uri])) { return 'conflict'; }
				const bytes = new TextEncoder().encode((fresh.bom ? '\uFEFF' : '') + value);
				if (bytes.byteLength > 65536) { return 'conflict'; }
				const result = await nativeFileOperation([root], uri, signal, { expected: fresh.disk, bytes }, () => {
					this.guard();
					if (this.edits.isDirty(uri, [uri])) { throw new StudioFileChanged(); }
					dispatched = true;
				});
				if (!result?.native) { return 'incomplete'; }
				return { disk: result.native, value, bom: fresh.bom };
			});
		} catch (error) {
			return editorApplied || dispatched && !(error instanceof StudioFileChanged || error instanceof StudioFileDenied) ? 'incomplete' : 'conflict';
		}
	}

	async apply(proposal: AttemptProposal, after: string, review: boolean): Promise<'applied' | 'incomplete' | 'conflict'> {
		const range = proposal.run.inputs.selections[0];
		const { uri, before, path, signal } = this.target;
		if (this.applied || !this.initial || proposal.files.length !== 1 || proposal.files[0].path !== path
			|| proposal.files[0].testDefinition || range?.path !== path) { return 'conflict'; }
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const state = await this.read();
				if (state.disk.identity !== this.initial.disk.identity) { return 'conflict'; }
				const updated = refreshTurnEdit(before, after, range, state.value);
				if (!updated) { return 'conflict'; }
				if (review || !equal(state, this.initial)) {
					const validate = async () => {
						if (!equal(state, await this.read())) { throw new StudioFileChanged(); }
					};
					this.guard();
					const confirmed = await this.edits.review({
						uri, before: state.value, after: updated, dirty: !!state.editor, refreshed: true, source: { resources: [uri], validate },
					}, signal);
					if (!confirmed) { return 'conflict'; }
					await validate();
				}
				const result = await this.replace(state, updated, true);
				if (typeof result === 'string') { return result; }
				this.applied = { ticket: proposal.id, before: state, after: result };
				return 'applied';
			} catch (error) {
				if (!(error instanceof StudioFileChanged)) { return 'conflict'; }
				review = true;
			}
		}
		return 'conflict';
	}

	async undo(proposal: AttemptProposal): Promise<'undone' | 'incomplete' | 'conflict'> {
		const applied = this.applied;
		if (!applied || applied.ticket !== proposal.id) { return 'conflict'; }
		const restored = await this.replace(applied.after, applied.before.value, false);
		if (restored === 'conflict') { return restored; }
		this.applied = undefined;
		return restored === 'incomplete' ? restored : 'undone';
	}
}
