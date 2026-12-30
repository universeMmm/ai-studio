/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Event } from '../../../base/common/event.js';
import type { URI } from '../../../base/common/uri.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { ProjectMemoryOrigin, ProjectMemorySnapshot } from '../common/projectMemoryStore.js';

export const IProjectMemoryService = createDecorator<IProjectMemoryService>('studioProjectMemory');

export interface IProjectMemoryService {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<URI>;
	has(root: URI): Promise<boolean>;
	read(root: URI, expected?: ProjectMemoryOrigin, current?: () => boolean): Promise<ProjectMemorySnapshot>;
	save(root: URI, revision: string, value: { text: string; id?: string; sessionId?: string }, current?: () => boolean): Promise<ProjectMemorySnapshot>;
	remove(root: URI, revision: string, id: string): Promise<ProjectMemorySnapshot>;
}
