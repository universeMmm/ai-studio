/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { summarizeFileChanges } from '../../../../platform/ai/common/fileChangeSummary.js';
import { auditKey, undoReceipts } from '../../../../platform/ai/common/toolAudit.js';
import type { IDiffStore } from '../../aiDiffApply/browser/diffStore.js';
import type { IChatMultiDiffInnerData } from '../../chat/common/chatService/chatService.js';

/** Annotate the immutable turn with a later, locally verified review decision.
 * Missing audit records, including expired ones, never imply a rollback. */
export function studioUndoStatus(store: IDiffStore, session: string, requestId: string, paths: ReadonlySet<string>): 'all' | 'partial' | undefined {
	const receipts = undoReceipts(store.audit.list(session), session, requestId);
	if (!receipts.size) { return; }
	const seen = new Set<string>();
	let undone = 0;
	let outstanding = false;
	for (const group of store.groups) {
		if (group.sessionId !== session || group.chatMessageId !== requestId) { continue; }
		for (const hunk of group.hunks) {
			if (!paths.has(hunk.filePath)) { continue; }
			seen.add(hunk.filePath);
			if (hunk.status === 'rejected' && receipts.has(auditKey(hunk.filePath) + auditKey(hunk.id))) { undone++; }
			else { outstanding = true; }
		}
	}
	return !undone ? undefined : outstanding || seen.size !== paths.size ? 'partial' : 'all';
}

/** Use the same recorded versions for a completed turn and any later background commits. */
export function studioTurnChanges(store: IDiffStore, session: string, requestId: string): IChatMultiDiffInnerData {
	const changes = summarizeFileChanges(store.groups
		.filter(group => group.sessionId === session && group.chatMessageId === requestId)
		.flatMap(group => group.hunks));
	const count = changes.length;
	const title = changes.every(change => change.kind === 'created') ? localize('studio.created', '已新增 {0} 个文件', count)
		: changes.every(change => change.kind === 'deleted') ? localize('studio.deleted', '已删除 {0} 个文件', count)
			: changes.every(change => change.kind === 'modified') ? localize('studio.edits', '已修改 {0} 个文件', count)
				: localize('studio.changes', '已更改 {0} 个文件', count);
	return {
		studioTurnSummary: true, title,
		resources: changes.map(({ filePath, kind, added, removed }) => {
			const uri = URI.file(filePath);
			return { goToFileUri: uri, ...(kind === 'deleted' ? { originalUri: uri } : { modifiedUri: uri }), studioChange: kind, added, removed };
		}),
	};
}
