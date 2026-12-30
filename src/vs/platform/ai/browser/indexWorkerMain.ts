/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IWebWorkerServerRequestHandler } from '../../../base/common/worker/webWorker.js';
import { bootstrapWebWorker } from '../../../base/common/worker/webWorkerBootstrap.js';
import { type IIndexWorker, scoreIndexBatch } from '../common/indexWorkerProtocol.js';

function create(): IIndexWorker & IWebWorkerServerRequestHandler {
	return {
		_requestHandlerBrand: undefined,
		$score: async (generation, batch, query, vectors, count) => scoreIndexBatch(generation, batch, query, vectors, count),
	};
}

bootstrapWebWorker(create);
