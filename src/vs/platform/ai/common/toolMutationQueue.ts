/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IFileService } from '../../files/common/files.js';

/**
 * A window's executors share its file service, including delegates that outlive
 * the requesting turn. A command may touch more than its cwd. Serialize only
 * the final checks and effects, never a user decision or a nested tool.
 */
export class ToolMutationQueue {
	private static readonly queues = new WeakMap<IFileService, ToolMutationQueue>();

	static forFiles(files: IFileService): ToolMutationQueue {
		let queue = this.queues.get(files);
		if (!queue) { this.queues.set(files, queue = new ToolMutationQueue()); }
		return queue;
	}

	private readonly waiting = new Set<() => void>();
	private busy = false;
	private generation = 0;

	/** A proposal prepared outside the queue may have missed another commit. */
	get revision(): number { return this.generation; }

	async run<T>(signal: AbortSignal | undefined, effect: () => Promise<T>): Promise<T> {
		signal?.throwIfAborted();
		if (this.busy) {
			await new Promise<void>((resolve, reject) => {
				const cancel = () => { this.waiting.delete(begin); reject(signal!.reason); };
				const begin = () => { signal?.removeEventListener('abort', cancel); resolve(); };
				this.waiting.add(begin);
				signal?.addEventListener('abort', cancel, { once: true });
			});
		}
		this.busy = true;
		try {
			signal?.throwIfAborted();
			return await effect();
		} finally {
			this.generation++;
			const next = this.waiting.values().next().value;
			if (next) { this.waiting.delete(next); next(); }
			else { this.busy = false; }
		}
	}
}
