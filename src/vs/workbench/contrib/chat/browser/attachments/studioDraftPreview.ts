/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { renderAsPlaintext } from '../../../../../base/browser/markdownRenderer.js';
import type { CancellationToken } from '../../../../../base/common/cancellation.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import type { InputSource } from '../../../../../platform/ai/common/inputRecord.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import type { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkingCopyService } from '../../../../services/workingCopy/common/workingCopyService.js';
import { MAX_TEXT_BYTES, resolveStudioAttachments } from '../../../aiChat/browser/studioAttachments.js';
import type { IChatRequestVariableEntry } from '../../common/attachments/chatVariableEntries.js';
import { describeStudioDraft } from '../../common/attachments/studioFileSelection.js';
import { IChatService } from '../../common/chatService/chatService.js';
import type { IChatWidget } from '../chat.js';

/** Reuse send-time ordering and budgets. Expose only row summaries, never
 * the resolved documents or image bytes, to the draft pickers. */
export async function previewStudioAttachments(accessor: ServicesAccessor, widget: IChatWidget, entries: readonly IChatRequestVariableEntry[], token: CancellationToken) {
	const files = accessor.get(IFileService);
	const models = accessor.get(IModelService);
	const workingCopies = accessor.get(IWorkingCopyService);
	const chat = accessor.get(IChatService);
	const session = widget.viewModel && { current: widget.viewModel.sessionResource, chat, plainText: renderAsPlaintext };
	const sources: InputSource[] = [];
	const available = await resolveStudioAttachments(entries, files, token, {
		getModel: uri => models.getModel(uri), isDirty: uri => workingCopies.isDirty(uri)
	}, session, source => sources.push(source), () => { /* Recheck only on explicit send. */ })
		.then(() => true, () => false);
	return {
		...describeStudioDraft(entries, MAX_TEXT_BYTES, available ? sources : undefined),
		treatment: (index: number) => available ? sources.find(source => source.variable === index)?.treatment : undefined,
	};
}
