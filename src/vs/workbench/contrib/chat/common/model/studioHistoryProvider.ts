/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getUserAIConfiguration } from '../../../../../platform/ai/common/aiSecurityConfiguration.js';
import { readInputRecord } from '../../../../../platform/ai/common/inputRecord.js';
import { isStudioLLMKey } from '../../../../../platform/ai/common/llmProvider.js';
import type { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import type { IChatRequestModel } from './chatModel.js';
import { LocalChatSessionUri } from './chatUri.js';

/** Branches copy only the source, never the original session-bound input record. */
export function studioHistoryProvider(metadata: Record<string, unknown> | undefined, sessionId: string, requestId: string): string | undefined {
	if (metadata?.studioInput !== undefined) {
		const record = readInputRecord(metadata.studioInput, sessionId, requestId);
		const last = record?.attempts.findLast(attempt => !attempt.delegate && attempt.stage !== 'beforeSendFailed');
		return last ? last.extensionKey ?? 'builtin' : undefined;
	}
	const source = metadata?.studioHistoryProvider;
	return source === 'builtin' || isStudioLLMKey(source) ? source : undefined;
}

/** Check before undoing edits or deleting the original request on a native retry. */
export function studioReplayProvider(request: IChatRequestModel, configuration: IConfigurationService): string | false | undefined {
	const metadata = request.response?.result?.metadata;
	const agent = request.response?.agent?.id;
	const localCopy = !agent && request.session?.sessionResource && LocalChatSessionUri.isLocalSession(request.session.sessionResource);
	if (!localCopy && agent !== 'ai-studio.chat' && metadata?.studioInput === undefined && metadata?.studioHistoryProvider === undefined) { return undefined; }
	const source = studioHistoryProvider(metadata, request.session.sessionResource.toString(), request.id);
	const selected = getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai') === 'extension'
		? getUserAIConfiguration<string>(configuration, 'ai.apiBase', '') : 'builtin';
	return (source ?? 'builtin') === selected ? selected : false;
}
