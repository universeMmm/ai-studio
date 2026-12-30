/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import type { CancellationToken } from '../../../base/common/cancellation.js';
import type { Event } from '../../../base/common/event.js';
import type { IDisposable } from '../../../base/common/lifecycle.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

export type StudioShareKind = 'request' | 'answer' | 'status' | 'plan' | 'step' | 'check' | 'diff' | 'artifact' | 'attachment' | 'reference';
export type StudioShareFormat = 'zip' | 'html';
export type StudioSharePhase = 'preparing' | 'writing' | 'verifying';

export interface StudioShareItem {
	/** Local, opaque ID within this export only. */
	readonly id: string;
	readonly turn: number;
	readonly kind: StudioShareKind;
	readonly label: string;
	/** Already redacted plain text. Deferred items load only on explicit selection. */
	readonly text: string;
	/** Only user-selected, validated raster content. */
	readonly image?: { readonly mime: string; readonly data: VSBuffer };
	readonly selected: boolean;
	readonly disabled?: boolean;
	readonly issue?: string;
	readonly redacted?: boolean;
	/** Present on references. Always exported, even if the body is unchecked.
	 * A permanently deleted source has only the text 来源已删除. */
	readonly source?: string;
	readonly bytes?: number;
	readonly links?: readonly string[];
}

export interface StudioShareDraft extends IDisposable {
	readonly items: readonly StudioShareItem[];
	/** Re-read items after every change, including asynchronous source deletion. */
	readonly onDidChange: Event<void>;
	/** Fatal revocation. Clear the preview and disable export when present. */
	readonly invalid?: string;
	setSelected(id: string, selected: boolean, token: CancellationToken): Promise<void>;
	/** Includes a local save dialog. Undefined on picker cancellation. Returns only
	 * after the complete local output has been read back and verified. */
	save(format: StudioShareFormat, token: CancellationToken, progress: (phase: StudioSharePhase) => void): Promise<{ name: string; bytes: number } | undefined>;
}

export const IStudioShareService = createDecorator<IStudioShareService>('studioShareService');
export interface IStudioShareService {
	readonly _serviceBrand: undefined;
	prepare(sessionId: string, token: CancellationToken): Promise<StudioShareDraft>;
}
