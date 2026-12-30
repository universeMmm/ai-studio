/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IDisposable } from '../../../../base/common/lifecycle.js';
import type { URI } from '../../../../base/common/uri.js';
import type { TurnPairStart } from '../../../../platform/ai/common/turnPair.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import type { IChatModel } from '../../chat/common/model/chatModel.js';

export interface TurnRunSource {
	readonly start: TurnPairStart;
	readonly root: URI;
	readonly model: IChatModel;
	readonly question: string;
	/** Only after the user confirms preparing two new worktrees. */
	read(): Promise<{ uri: URI; path: string; before: string } | undefined>;
	current(): boolean;
	/** Close the parent review without restoring focus over the result. */
	leave(): void;
}

export const IStudioTurnComparison = createDecorator<IStudioTurnComparison>('studioTurnComparison');
export interface IStudioTurnComparison {
	readonly _serviceBrand: undefined;
	offer(trigger: HTMLButtonElement, source: TurnRunSource): IDisposable;
}
