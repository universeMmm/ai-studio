/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../base/common/async.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import type { IChatDiscardStreamingMarkdown, IChatMarkdownContent } from '../../chat/common/chatService/chatService.js';

/** A model reply is visible immediately. Only a confirmed tool handoff can retract it. */
export class StudioAnswerStream extends Disposable {
	private sequence = 0;
	private streamId: number | undefined;
	private receiving = false;
	private pending = '';
	private readonly batch = this._register(new RunOnceScheduler(() => this.flush(), 32));

	constructor(
		private readonly token: CancellationToken,
		private readonly progress: (parts: (IChatMarkdownContent | IChatDiscardStreamingMarkdown)[]) => void,
	) { super(); }

	get hasText(): boolean { return this.sequence > 0; }

	readonly onBeginAnswer = () => {
		// A tool-only reply must never retract a previous standalone answer.
		this.finish();
		this.streamId = undefined;
	};

	readonly onTextDelta = (text: string) => {
		if (!text || this.token.isCancellationRequested || this._store.isDisposed) { return; }
		this.pending += text;
		if (!this.receiving) {
			this.streamId = ++this.sequence;
			this.receiving = true;
			this.flush();
		} else if (!this.batch.isScheduled()) {
			this.batch.schedule();
		}
	};

	private flush(): void {
		if (!this.pending || this.token.isCancellationRequested || this._store.isDisposed) { return; }
		const value = this.pending;
		this.pending = '';
		this.progress([{ kind: 'markdownContent', markdownStreamId: this.streamId, content: new MarkdownString(value) }]);
	}

	/** Returns true if the corresponding complete step is already visible. */
	finish(): boolean {
		if (!this.receiving) { return false; }
		this.receiving = false;
		this.batch.cancel();
		this.flush();
		return true;
	}

	readonly onToolPreamble = () => {
		if (this.streamId === undefined || this.token.isCancellationRequested || this._store.isDisposed) { return; }
		const id = this.streamId;
		this.streamId = undefined;
		this.receiving = false;
		this.batch.cancel();
		this.pending = '';
		this.progress([{ kind: 'discardStreamingMarkdown', markdownStreamId: id }]);
	};
}
