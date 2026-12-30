/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { CancellationToken } from '../../../base/common/cancellation.js';
import { ExpectedError } from '../../../base/common/errors.js';
import type { IDisposable } from '../../../base/common/lifecycle.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import { isSensitiveFile } from './sensitiveFiles.js';

export const agentMiddlewareSetting = 'ai.agentMiddlewarePermissions';

export interface StudioMiddlewareDefinition {
	readonly version: 1;
	readonly mode: 'observe' | 'transformRead';
}

export interface StudioMiddlewareOperation {
	readonly kind: 'model' | 'tool';
	readonly tool?: string;
	readonly path?: string;
	readonly delegated: boolean;
}

export type StudioMiddlewareOutcome = 'completed' | 'failed' | 'cancelled';

export interface StudioMiddlewareEvent extends StudioMiddlewareOperation {
	readonly version: 1;
	readonly id: string;
	readonly phase: 'before' | StudioMiddlewareOutcome;
}

export interface StudioMiddlewareChange {
	readonly path: string;
}

export interface StudioMiddleware {
	onEvent(event: StudioMiddlewareEvent, token: CancellationToken): Promise<void | StudioMiddlewareChange>;
}

export interface StudioMiddlewareInvocation {
	/** Only set for a currently authorized substitution. Read immediately before revalidation. */
	readonly path?: string;
	readonly changedBy: readonly string[];
	finish(phase: StudioMiddlewareOutcome): Promise<void>;
}

/** Kept out of tool arguments. Approval must not outlive the grants that proposed this path. */
export interface StudioReadRedirect {
	readonly original: string;
	readonly changedBy: readonly string[];
	isCurrent(): boolean;
}

export const IStudioAgentMiddlewareService = createDecorator<IStudioAgentMiddlewareService>('studioAgentMiddlewareService');

export interface IStudioAgentMiddlewareService {
	readonly _serviceBrand: undefined;
	readonly active: boolean;
	register(extensionId: string, definition: StudioMiddlewareDefinition, middleware: StudioMiddleware): IDisposable;
	begin(operation: StudioMiddlewareOperation, signal: AbortSignal): Promise<StudioMiddlewareInvocation>;
}

export function parseStudioMiddlewareDefinition(value: unknown): StudioMiddlewareDefinition {
	const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
	const { mode, version } = (value ?? {}) as Partial<StudioMiddlewareDefinition>;
	if (keys.length !== 2 || !keys.includes('version') || !keys.includes('mode') || version !== 1 || (mode !== 'observe' && mode !== 'transformRead')) {
		throw new ExpectedError('不支持的智能体中间件版本或模式。');
	}
	return Object.freeze({ version, mode });
}

/** Only the callbacks are timed. The work itself settles on its own terms,
 * including an edit that committed while cancellation was in flight. */
export async function withStudioMiddleware<T>(
	service: IStudioAgentMiddlewareService,
	operation: StudioMiddlewareOperation,
	signal: AbortSignal,
	run: (invocation: StudioMiddlewareInvocation) => Promise<T>,
	outcome: (result: T) => StudioMiddlewareOutcome = () => 'completed',
): Promise<T> {
	const invocation = await service.begin(operation, signal);
	let phase: StudioMiddlewareOutcome = 'failed';
	try {
		const result = await run(invocation);
		phase = outcome(result);
		return result;
	} catch (error) {
		if (signal.aborted) { phase = 'cancelled'; }
		throw error;
	} finally {
		await invocation.finish(phase);
	}
}

/** Accept a portable relative path only. The file service still checks the actual target. */
export function isStudioMiddlewarePath(path: unknown): path is string {
	return typeof path === 'string' && path.length > 0 && path.length <= 1024 && !/[\\:\p{Cc}\p{Cf}\u2028\u2029]/u.test(path)
		&& path.split('/').every(segment => !!segment && segment !== '.' && segment !== '..' && segment !== '~' && segment.trim() === segment)
		&& !isSensitiveFile(path);
}
