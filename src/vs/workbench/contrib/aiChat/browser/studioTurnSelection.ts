/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import { hash } from '../../../../base/common/hash.js';
import type { DisposableStore } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { URI } from '../../../../base/common/uri.js';
import { isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { isLocation } from '../../../../editor/common/languages.js';
import { maxAttemptTextLength, readAttemptSelection } from '../../../../platform/ai/common/attemptSelection.js';
import { isGitInputMatches, isGitInputRange, maxGitInputPrefixBytes, type GitInputMatch, type GitInputQuery } from '../../../../platform/ai/common/gitInput.js';
import type { InputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { submittedGitInputs, submittedQuestion } from '../../../../platform/ai/common/startReview.js';
import { isVerifiableStart } from '../../../../platform/ai/common/turnContents.js';
import { isTurnPairSource } from '../../../../platform/ai/common/turnPair.js';
import type { IEditorService } from '../../../services/editor/common/editorService.js';
import type { IChatRequestVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { gitInputTextMatches, inputPath } from './studioGitInputs.js';

type Interval = NonNullable<GitInputQuery['range']>;

interface OriginalSelection {
	readonly resource: string;
	readonly file: string;
	readonly version: string;
	readonly range: Interval;
	readonly bytes: number;
}

/** Fresh text-only attempts. The original question and a single explicit
 * selection must have reached the same complete, ordinary request. */
export function canCompareTurn(record: InputRecord | undefined): boolean {
	if (!record || record.limited || record.cancelled || record.stopped || record.retryOf !== undefined
		|| record.question?.v !== 1 || !submittedQuestion(record) || record.attempts.length !== 1
		|| record.question.attempt !== record.gitInputs?.attempt || submittedGitInputs(record).length !== 1
		|| record.project?.disabled || record.historyInput || record.inlineInputs || record.projectTemplate || record.projectMemory
		|| record.userMemory || record.projectSkills || record.sessionRead || record.sessionVersion || record.gitContext) { return false; }
	const attempt = record.attempts[0];
	return !attempt.images && !attempt.toolResults && !attempt.pauseUpdate && !attempt.compaction && !attempt.sessionReading
		&& record.sources.length === 2 && record.sources.some(item => item.kind === 'instruction')
		&& record.sources.some(item => item.kind === 'selection')
		&& record.sources.every((item, index) => item.treatment === 'included' && attempt.scope?.sources[index] === 'included');
}

/** Only called after matching the native attachments to the submitted
 * receipt. An incomplete or ambiguous selection cannot serve as side A. */
export function originalSelection(record: InputRecord | undefined, variables: readonly IChatRequestVariableEntry[]): OriginalSelection | undefined {
	if (!record || !isVerifiableStart(record.baseline) || !submittedQuestion(record)
		|| record.question?.attempt !== record.gitInputs?.attempt) { return; }
	const selections = record.sources.filter(item => item.kind === 'selection' && item.variable !== undefined);
	if (selections.length !== 1) { return; }
	const { variable, bytes, treatment, resource, identity } = selections[0];
	if (variable === undefined || treatment !== 'included' || !bytes || bytes > maxGitInputPrefixBytes) { return; }
	const entry = submittedGitInputs(record).find(input => input.variable === variable);
	const attachment = variables[variable];
	const location = attachment?.value;
	if (!entry || entry.query.prefixBytes !== undefined || !isLocation(location) || !isGitInputRange(entry.query.range)) { return; }
	if (resource !== hash(location.uri.toString()) || typeof attachment.id !== 'string' || identity !== hash(attachment.id)) { return; }
	const { startLineNumber, startColumn, endLineNumber, endColumn } = location.range;
	const range = [startLineNumber, startColumn, endLineNumber, endColumn] as const;
	if (!equals(range, entry.query.range)) { return; }
	return { resource: location.uri.toString(), file: entry.query.file, range, bytes, version: entry.version };
}

export interface SelectionDifference {
	readonly original: { readonly range: Interval; readonly bytes: number };
	readonly current: { readonly range: Interval; readonly bytes: number };
	readonly relation: 'same' | 'moved' | 'expanded' | 'reduced' | 'overlap' | 'separate';
}

/** The editor is only a source of coordinates and text to compare. Git
 * supplies independent bindings for the submitted range, current range and
 * entire file from one read. The comparison exposes coordinates only.
 * A separate consent action can request a reverified in-memory text copy. */
export function watchTurnSelection(editors: Pick<IEditorService, 'activeTextEditorControl' | 'onDidActiveEditorChange'>,
	root: URI, source: OriginalSelection, lifetime: DisposableStore, invalidate: () => void) {
	const editor = editors.activeTextEditorControl;
	if (!isCodeEditor(editor) || editor.getSelections()?.length !== 1) { return; }
	const model = editor.getModel();
	const selected = editor.getSelection();
	if (!model || model.isDisposed() || model.uri.toString() !== source.resource || !selected || selected.isEmpty()) { return; }
	const uri = URI.from(model.uri);
	const path = inputPath(root, uri);
	if (!path || uri.fsPath !== model.uri.fsPath || uri.toString() !== source.resource) { return; }
	const coordinates = () => {
		const range = editor.getSelection();
		return range && [range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn] as const;
	};
	const range = coordinates();
	if (!isGitInputRange(range)) { return; }
	const version = model.getVersionId();
	const current = () => !lifetime.isDisposed && editors.activeTextEditorControl === editor && editor.getModel() === model
		&& !model.isDisposed() && model.getVersionId() === version && editor.getSelections()?.length === 1 && equals(coordinates(), range);
	const changed = () => { if (!current()) { invalidate(); } };
	lifetime.add(editors.onDidActiveEditorChange(changed));
	lifetime.add(editor.onDidChangeCursorSelection(changed));
	lifetime.add(editor.onDidChangeModel(changed));
	lifetime.add(editor.onDidDispose(invalidate));
	lifetime.add(model.onWillDispose(invalidate));
	lifetime.add(model.onDidChangeContent(invalidate));
	const { file } = source;
	const queries: GitInputQuery[] = [{ file, range: source.range }, { file, range }, { file }];
	const compare = async (matches: readonly (GitInputMatch | null)[], allowed: () => boolean): Promise<SelectionDifference | undefined> => {
		if (!allowed() || !current() || !isGitInputMatches(matches, queries) || model.getValueLength() > maxAttemptTextLength) { return; }
		const [original, proposed, full] = matches;
		if (!original || original.version !== source.version || !proposed || !full || original.prefix || proposed.prefix) { return; }
		const text = model.getValue();
		const read = ([startLine, startColumn, endLine, endColumn]: Interval) => readAttemptSelection(text, path, { path, startLine, startColumn, endLine, endColumn });
		const a = read(source.range), b = read(range);
		if (!a || !b || !current() || !allowed()) { return; }
		const encoder = new TextEncoder();
		const bytes = encoder.encode(b.text).byteLength;
		if (bytes > maxGitInputPrefixBytes || encoder.encode(a.text).byteLength !== source.bytes) { return; }
		const verified = await Promise.all([gitInputTextMatches(full, text), gitInputTextMatches(original, a.text), gitInputTextMatches(proposed, b.text)]);
		if (!verified.every(Boolean) || !allowed() || !current()) { return; }
		const relation = a.start === b.start && a.end === b.end ? 'same'
			: a.text === b.text ? 'moved'
			: b.start <= a.start && b.end >= a.end ? 'expanded'
			: b.start >= a.start && b.end <= a.end ? 'reduced'
			: b.start < a.end && a.start < b.end ? 'overlap' : 'separate';
		return { original: { range: source.range, bytes: source.bytes }, current: { range, bytes }, relation };
	};
	const eligible = isTurnPairSource(path) && !equals(range, source.range);
	const read = async (matches: readonly GitInputMatch[], allowed: () => boolean) => {
		if (!eligible || !await compare(matches, allowed) || !current() || !allowed()) { return; }
		const before = model.getValue();
		return new TextEncoder().encode(before).byteLength <= maxAttemptTextLength ? { uri, path, before } : undefined;
	};
	return { queries, current, compare, read, eligible, tooLarge: model.getValueLength() > maxAttemptTextLength };
}
