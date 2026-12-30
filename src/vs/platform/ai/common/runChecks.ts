/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { AgentRunResult } from './agentRunResult.js';
import type { DiffGroup, DiffHunk } from './aiTypes.js';
import type { CheckFileVersions } from './checkFileVersions.js';
import { nodeTestResults, type TestResult } from './nodeTestResults.js';
import { auditKey, type AuditEvent, undoReceipts } from './toolAudit.js';
import type { ToolCheck } from './toolCheck.js';

type Evidence = ToolCheck | { readonly kind: 'notRun'; readonly command: string };
type Diagnostic = Extract<ToolCheck, { kind: 'diagnostics' }>['items'][number];
type Sample = { readonly check: Evidence; readonly step: number; readonly output: string; readonly clipped: boolean; readonly versions?: CheckFileVersions; readonly cases?: readonly TestResult[] };
type Change = { readonly id: string; readonly fileKey: string; readonly target?: { groupId: string; hunk: DiffHunk } };
export interface RunCheckRow extends Sample {
	readonly previous?: number;
	readonly caseChanges?: ReadonlyMap<string, boolean>;
	readonly testEdits?: boolean;
	readonly rolledBack?: boolean;
	readonly markerChanges?: readonly ('added' | 'remaining')[];
	readonly environmentChanged: boolean;
	readonly changes: readonly Change[];
	readonly laterEdits: boolean;
	readonly added?: number;
	readonly absent?: number;
}

function diagnosisKey(item: Diagnostic): string {
	return JSON.stringify([item.path, item.line, item.column, item.severity, item.source, item.message]);
}

/** Compare multisets, not individual test cases. Positions and messages can move,
 * so a missing marker never implies a successful fix. */
function difference(before: readonly Diagnostic[], after: readonly Diagnostic[]) {
	const counts = new Map<string, number>();
	for (const item of before) {
		const key = diagnosisKey(item);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const markerChanges: ('added' | 'remaining')[] = [];
	let added = 0;
	for (const item of after) {
		const key = diagnosisKey(item);
		const count = counts.get(key) ?? 0;
		markerChanges.push(count ? 'remaining' : 'added');
		if (count) { counts.set(key, count - 1); } else { added++; }
	}
	return { added, absent: before.length + added - after.length, markerChanges };
}

/** Private to the latest local execution. Do not put diagnostic messages,
 * command output or paths in AgentRunArchive, metadata or the audit store. */
export class RunChecks {
	private readonly samples = new Map<number, Sample>();
	private readonly edits = new Set<string>();
	get editedFiles(): ReadonlySet<string> { return this.edits; }
	constructor(readonly runId: string) { }

	edited(path: string): void { this.edits.add(path); }

	record(step: number, check: Evidence, output: string, versions?: CheckFileVersions): void {
		if (!Number.isSafeInteger(step) || step < 1 || this.samples.has(step)) { return; }
		if (this.samples.size === 32) { this.samples.delete(this.samples.keys().next().value!); }
		const cases = check.kind === 'command' ? nodeTestResults(check, output) : undefined;
		this.samples.set(step, { step, check, output: output.slice(0, 16384).toWellFormed(), clipped: output.length > 16384, versions, cases });
	}

	rows(run: AgentRunResult, groups: readonly DiffGroup[], audit: readonly AuditEvent[] = []): RunCheckRow[] {
		if (!run.ended || !this.samples.size || run.runId !== this.runId || !run.chatSessionId || !run.requestId) { return []; }
		const targets = new Map<string, { groupId: string; hunk: DiffHunk }>();
		for (const group of groups) {
			if (group.sessionId !== run.chatSessionId || group.chatMessageId !== run.requestId) { continue; }
			for (const hunk of group.hunks) { targets.set(hunk.id, { groupId: group.id, hunk }); }
		}
		const restored = undoReceipts(audit, run.chatSessionId, run.requestId);
		const edits: Change[] = [];
		const last = new Map<string, { sample: Sample; offset: number }>();
		const lastCommand = new Map<string, string>();
		const rows: (RunCheckRow & { end: number })[] = [];
		for (const event of run.timeline) {
			if (event.type === 'change') {
				const target = targets.get(event.change.id);
				edits.push({ id: event.change.id, fileKey: event.fileKey, target: target && auditKey(target.hunk.filePath) === event.fileKey ? target : undefined });
				continue;
			}
			if (event.type !== 'step' || event.step.type !== 'tool_result') { continue; }
			const sample = this.samples.get(event.step.stepNumber);
			if (!sample) { continue; }
			const { check } = sample;
			const diagnostic = check.kind === 'diagnostics';
			if (event.step.toolName !== (diagnostic ? 'read_lints' : 'run_command')) { continue; }
			if (check.kind === 'notRun') {
				if (event.step.code === 'studio.commandNotRun') {
					rows.push({ ...sample, changes: [], end: edits.length, laterEdits: false, environmentChanged: false });
				}
				continue;
			}
			if (event.step.outcome !== (check.kind === 'command' && check.exitCode !== 0 ? 'error' : 'success')) { continue; }
			const key = diagnostic ? JSON.stringify(['markers', check.path])
				: JSON.stringify(['command', check.cwd, check.command, check.sandbox, check.taskId]);
			const previous = last.get(key);
			const earlier = previous?.sample.check;
			const environmentChanged = !diagnostic && lastCommand.has(check.command) && lastCommand.get(check.command) !== key;
			if (!diagnostic) { lastCommand.set(check.command, key); }
			last.set(key, { sample, offset: edits.length });
			const filter = diagnostic && check.path ? auditKey(check.path) : undefined;
			const changes = edits.slice(previous?.offset ?? 0).filter(change => !filter || filter === change.fileKey);
			const testEdits = check.kind === 'command' && check.test && changes.some(change =>
				!change.target || /([./\\]|^)(?:__tests__|tests?|specs?|package\.json|pytest\.ini)(?:[./\\]|$)/i.test(change.target.hunk.filePath));
			const prior = previous?.sample.cases;
			const sameCases = !environmentChanged && !testEdits && sample.cases && prior && prior.length === sample.cases.length
				&& sample.cases.every(item => prior.some(p => p.name === item.name));
			const caseChanges = sameCases ? new Map(prior.map(item => [item.name, item.failed])) : undefined;
			const rolledBack = edits.some(change => (!filter || change.fileKey === filter) && change.target?.hunk.status === 'rejected'
				&& (restored.get(change.fileKey + auditKey(change.id)) ?? -1) >= event.step.timestamp);
			rows.push({
				...sample, previous: previous?.sample.step, changes, end: edits.length, laterEdits: false, environmentChanged,
				caseChanges, testEdits, rolledBack,
				...(diagnostic && !check.truncated && earlier?.kind === 'diagnostics' && !earlier.truncated && difference(earlier.items, check.items))
			});
		}
		return rows.map(({ end, ...row }) => {
			const path = row.check.kind === 'diagnostics' && row.check.path;
			const fileKey = path && auditKey(path);
			return { ...row, laterEdits: edits.slice(end).some(change => !fileKey || fileKey === change.fileKey) };
		});
	}
}
