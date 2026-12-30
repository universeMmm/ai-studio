/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { DiffGroup } from './aiTypes.js';
import type { TaskEditHistory } from './taskEditHistory.js';
import type { ToolAudit } from './toolAudit.js';

// The host refines this token to expose the review UI's read and undo methods.
// A shared token keeps the parent, delegated tools and review on one ledger.
export const IDiffRecorder = createDecorator<IDiffRecorder>('aiDiffStore');

export interface IDiffRecorder {
	readonly _serviceBrand: undefined;
	readonly taskHistory: Pick<TaskEditHistory, 'record' | 'markUnverified'>;
	readonly audit: Pick<ToolAudit, 'begin'>;
	addGroup(group: DiffGroup): void;
}
