/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import { Emitter } from '../../../../base/common/event.js';
import { Disposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { deepFreeze, equals } from '../../../../base/common/objects.js';
import type { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { attemptDigest, type prepareAttemptModel } from '../../../../platform/ai/browser/attemptModel.js';
import type { AttemptEvidence, AttemptSide } from '../../../../platform/ai/common/attemptComparison.js';
import { AttemptSession, type AttemptPlan, type AttemptRun, type AttemptSessionHost } from '../../../../platform/ai/common/attemptSession.js';
import type { ComparisonActions, ComparisonDocument, FileSnapshot } from './studioComparisonView.js';

type Model = Awaited<ReturnType<typeof prepareAttemptModel>>;
interface AttemptHost extends Pick<AttemptSessionHost, 'authorize' | 'inspect' | 'apply' | 'reviewAndApply' | 'undo'> {
	dispose?(): void;
	/** Only a trusted host may validate, apply and check the proposed text in an isolated copy. */
	checkReplacement(run: AttemptRun, after: string, signal: AbortSignal): ReturnType<AttemptSessionHost['run']>;
}

type Result = Pick<ComparisonDocument, 'title' | 'caption' | 'description' | 'question' | 'cases' | 'command' | 'output'> & {
	readonly snapshots: readonly FileSnapshot[];
};

/** The initial host contract covers ordinary, modified UTF-8 files only.
 * Do not offer a preview for an omitted, substituted or unsupported patch. */
async function validateSnapshots(snapshots: readonly FileSnapshot[], pair: Record<AttemptSide, AttemptEvidence>): Promise<void> {
	const paths = new Set([...pair.A.files, ...pair.B.files].map(file => file.path));
	for (const { path, before, after } of snapshots) {
		if (!paths.delete(path)) {
			if (before === after.A && before === after.B && pair.A.inputs.selections.some(entry => entry.path === path)) { continue; }
			throw new Error('Unexpected comparison file');
		}
		const original = await attemptDigest(['100644', before]);
		for (const side of ['A', 'B'] as const) {
			const file = pair[side].files.find(entry => entry.path === path);
			if (file ? file.before !== original || file.after !== await attemptDigest(['100644', after[side]]) : before !== after[side]) {
				throw new Error('Comparison file does not match the checked patch');
			}
		}
	}
	if (paths.size) { throw new Error('Missing comparison files'); }
}

/** Memory-only bridge. No command, serialized input or offline example can
 * supply the host capabilities. Closing the input ends the session. */
export class StudioAttemptComparison extends Disposable implements ComparisonActions {
	private readonly session: AttemptSession;
	private readonly expired = this._register(new Emitter<void>());
	readonly onDidExpire = this.expired.event;
	private readonly changes = this._register(new Emitter<void>());
	readonly onDidChangeAdoption = this.changes.event;
	private presented = false;
	previewReview?: 'dirty' | 'changed';
	private readonly question: string;

	constructor(agent: IAIAgentService, plan: AttemptPlan, model: Model, host: AttemptHost) {
		super();
		if (!equals(plan.A.inputs, model.inputs.A) || !equals(plan.B.inputs, model.inputs.B)) {
			throw new Error('Attempt inputs do not match the prepared requests');
		}
		this.question = model.question;
		this.session = this._register(new AttemptSession(plan, {
			tryAcquire: () => agent.tryAcquireTaskSlot(),
			authorize: async (run, signal) => model.current() && await host.authorize(run, signal) && model.current(),
			run: async (run, signal) => {
				const replacement = await model.propose(run, signal);
				signal.throwIfAborted();
				const result = await host.checkReplacement(run, replacement, signal);
				const path = run.inputs.selections[0].path;
				const file = result.evidence.files.find(entry => entry.path === path);
				const digest = await attemptDigest(['100644', replacement]);
				if (file ? file.before !== model.original || file.after !== digest : digest !== model.original) { throw new Error('Checked a different replacement'); }
				return result;
			},
			inspect: runs => host.inspect(runs),
			// A ticket only opens the requested preview. A second, explicit
			// action in that preview is required to consume it.
			confirmPreview: async proposal => this.presented && proposal.side === this.session.selected,
			apply: proposal => host.apply(proposal),
			reviewAndApply: host.reviewAndApply?.bind(host),
			undo: host.undo?.bind(host),
		}));
		if (host.dispose) { this._register(toDisposable(() => host.dispose?.())); }
	}

	get active() { return this.session.active; }
	get adoption() { return this.session.adoption; }
	run(side: AttemptSide) { return this.session.run(side); }
	cancel(runId: string) { return this.session.cancel(runId); }
	invalidate() { this.session.invalidate(); }
	expire() { this.invalidate(); this.expired.fire(); }
	compare() { return this.session.compare(); }

	async document(result: Result): Promise<ComparisonDocument> {
		const A = this.session.evidence('A'), B = this.session.evidence('B');
		if (!A || !B || result.question !== this.question) { throw new Error('Missing or unrelated comparison runs'); }
		const { snapshots, ...meta } = deepFreeze(structuredClone(result));
		const observation = deepFreeze({ pair: { A, B }, snapshots });
		await validateSnapshots(snapshots, observation.pair);
		if (this.presented || this._store.isDisposed) { throw new Error('Comparison unavailable'); }
		this.presented = true;
		return { ...meta, live: this, options: [], read: () => observation };
	}

	async preview(side: AttemptSide) {
		if (!this.presented || !this.session.select(side)) { return undefined; }
		const ticket = await this.session.preview();
		this.previewReview = ticket?.requiresReview;
		return ticket?.id;
	}

	async adopt(id: string) {
		try { return await this.session.adopt(id); }
		finally { this.changes.fire(); }
	}

	async undo() {
		try { return await this.session.undo(); }
		finally { this.changes.fire(); }
	}
}
