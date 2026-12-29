/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { VSBuffer } from '../../../base/common/buffer.js';
import type { Event } from '../../../base/common/event.js';
import type { URI } from '../../../base/common/uri.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import type { DiffHunk } from './aiTypes.js';

/** A receipt can outlive its bytes. Never resolve a missing key to the latest version. */
export interface StudioArtifactReference {
	readonly id: string;
	readonly key: string;
	readonly version: number;
	readonly digest: string;
}

export interface StudioArtifact extends StudioArtifactReference {
	readonly sessionId: string;
	readonly requestId: string;
	readonly toolCallId: string;
	readonly name: string;
	readonly kind: 'text' | 'markdown' | 'image';
	readonly mime: string;
	readonly bytes: number;
	readonly createdAt: number;
	readonly relativePath?: string;
	readonly root?: string;
	readonly hunkId?: string;
	readonly source: 'write' | 'edit' | 'command' | 'image';
}

export interface StudioArtifactReceipt {
	readonly artifacts?: readonly StudioArtifactReference[];
	readonly artifactIssue?: string;
}

/** Created by the host. Tool arguments cannot supply the owner, digest or archive location. */
export interface StudioArtifactTurn {
	file(callId: string, hunk: DiffHunk, source: 'write' | 'edit' | 'command', committed: VSBuffer): Promise<StudioArtifactReceipt>;
	image(callId: string, name: string, mime: string, bytes: VSBuffer): Promise<StudioArtifactReceipt>;
}

export const IStudioArtifacts = createDecorator<IStudioArtifacts>('studioArtifacts');
export interface IStudioArtifacts {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<void>;
	beginTurn(sessionId: string, requestId: string): StudioArtifactTurn;
	list(sessionId: string, requestId?: string): readonly StudioArtifact[];
	read(item: StudioArtifact): Promise<VSBuffer>;
	source(item: StudioArtifact): Promise<URI | undefined>;
	sourceMatches(item: StudioArtifact): Promise<boolean>;
	remove(item: StudioArtifact): Promise<void>;
	exportVersion(item: StudioArtifact, target: URI): Promise<void>;
}
