/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hash } from '../../../../../base/common/hash.js';
import { equals } from '../../../../../base/common/objects.js';
import { localize } from '../../../../../nls.js';
import { readInputRecord, type InputSource } from '../../../../../platform/ai/common/inputRecord.js';
import { isSensitiveFile } from '../../../../../platform/ai/common/sensitiveFiles.js';
import { copyStudioPdfReceipt, isStudioPdfRange } from '../../../../../platform/ai/common/studioPdf.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import type { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkingCopyService } from '../../../../services/workingCopy/common/workingCopyService.js';
import type { IChatRequestVariableEntry } from '../attachments/chatVariableEntries.js';
import { pdfSelectionTarget } from '../attachments/studioFileSelection.js';
import type { IChatRequestModel } from './chatModel.js';

export const studioPdfReplayUnavailable = localize('studio.pdf.replayUnavailable', '无法核对原 PDF 的页码或文件版本。已保留原回复，请重新选择页码后发送。');

export interface StudioPdfReplay {
	readonly sourceRequestId: string;
	readonly expected: readonly InputSource[];
	readonly entries: IChatRequestVariableEntry[];
}

/** Only a native retry of a Studio PDF page selection needs this preflight.
 * Check it before restoring a snapshot or replacing the original request. */
export function prepareStudioPdfReplay(accessor: ServicesAccessor, request: IChatRequestModel): Promise<StudioPdfReplay | false> | undefined {
	const entries = request.attachedContext ?? request.variableData?.variables ?? [];
	const selected = (entry: IChatRequestVariableEntry) => entry.kind === 'file' && entry.pdfRange !== undefined;
	const metadata = request.response?.result?.metadata;
	const record = readInputRecord(metadata?.studioInput, request.session.sessionResource.toString(), request.id);
	const expected = record?.sources.flatMap(item => item.pdf ? [{ ...item, pdf: copyStudioPdfReceipt(item.pdf) }] : []);
	if (!expected?.length && !entries.some(selected) && !request.variableData?.variables.some(selected)) { return undefined; }
	if (!expected?.length || record?.cancelled || record?.limited || !request.response?.isComplete || request.response.isCanceled
		|| expected.length !== entries.filter(selected).length || request.shouldBeRemovedOnSend) { return Promise.resolve(false); }
	const files = accessor.get(IFileService);
	const copies = accessor.get(IWorkingCopyService);
	const restored = [...entries];
	const verify = async (): Promise<StudioPdfReplay | false> => {
		const seen = new Set<number>();
		for (const source of expected) {
			const { variable, pdf } = source;
			if (!pdf || variable === undefined || seen.has(variable) || !entries[variable] || source.disk === undefined) { return false; }
			seen.add(variable);
			const entry = pdfSelectionTarget(entries[variable]);
			if (!entry || source.identity !== hash(entry.id) || source.resource !== hash(entry.value.toString())
				|| !isStudioPdfRange(entry.pdfRange) || !equals(pdf.range, entry.pdfRange)) { return false; }
			const uri = entry.value;
			const real = await files.realpath(uri);
			if (!real || real.scheme !== 'file' || real.authority || real.query || real.fragment || !/\.pdf$/i.test(real.path) || isSensitiveFile(real.fsPath)) { return false; }
			const stat = await files.stat(real);
			if (!stat.isFile || !stat.etag || source.disk !== hash([real.toString(), stat.etag]) || copies.isDirty(uri) || copies.isDirty(real)) { return false; }
			restored[variable] = { kind: 'file', name: entry.name, id: entry.id, value: uri, pdfRange: { ...pdf.range } };
		}
		return { sourceRequestId: request.id, expected, entries: restored };
	};
	return verify().catch(() => false as const);
}
