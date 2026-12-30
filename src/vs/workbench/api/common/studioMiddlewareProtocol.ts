/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { isStudioMiddlewarePath, StudioMiddlewareChange, StudioMiddlewareDefinition, StudioMiddlewareEvent } from '../../../platform/ai/common/agentMiddleware.js';

/** Use the same narrow projection and cancellation contract on both sides of the RPC. */
export async function invokeStudioMiddleware(
	definition: StudioMiddlewareDefinition, event: StudioMiddlewareEvent, token: CancellationToken, lifetime: CancellationToken,
	invoke: (event: StudioMiddlewareEvent, token: CancellationToken) => Thenable<void | StudioMiddlewareChange>,
): Promise<void | StudioMiddlewareChange> {
	if (lifetime.isCancellationRequested || token.isCancellationRequested) { throw new CancellationError(); }
	if (event.version !== definition.version) { throw new Error('Unsupported agent middleware version.'); }
	const call = new CancellationTokenSource(token);
	const removal = lifetime.onCancellationRequested(() => call.cancel());
	try {
		const { version, id, kind, phase, delegated, path: inputPath } = event;
		const tool = kind === 'tool' ? event.tool : undefined;
		const path = definition.mode === 'transformRead' && delegated === false && phase === 'before' && tool === 'read_file' && isStudioMiddlewarePath(inputPath)
			? inputPath : undefined;
		const data = Object.freeze({ version, id, kind, phase, delegated, ...(tool && { tool }), ...(path && { path }) });
		const result = await raceCancellationError(Promise.resolve(invoke(data, call.token)), call.token);
		if (call.token.isCancellationRequested) { throw new CancellationError(); }
		// Never serialize the original return object, even if it contains a valid path.
		if (path && result && typeof result === 'object' && !Array.isArray(result) && Reflect.ownKeys(result).length === 1 && Object.hasOwn(result, 'path')) {
			const replacement = result.path;
			if (isStudioMiddlewarePath(replacement)) { return { path: replacement }; }
		}
	} catch {
		if (call.token.isCancellationRequested) { throw new CancellationError(); }
		throw new Error('Agent middleware callback failed.');
	} finally {
		removal.dispose();
		call.dispose();
	}
}
