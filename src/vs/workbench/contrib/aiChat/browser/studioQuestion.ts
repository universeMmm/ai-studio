/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeHex, VSBuffer } from '../../../../base/common/buffer.js';
import { equals } from '../../../../base/common/objects.js';
import type { InputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { slashInput, type SlashInput } from '../../../../platform/ai/common/slashInput.js';
import { parseSlashInput, readSlashSelection, type StudioSlashSelection } from '../../../../platform/ai/common/slashSelection.js';
import { submittedQuestion } from '../../../../platform/ai/common/startReview.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import { ChatRequestAgentPart, ChatRequestAgentSubcommandPart, getPromptText } from '../../chat/common/requestParser/chatParserTypes.js';

interface QuestionSnapshot {
	readonly session: string;
	readonly id: string;
	readonly display: string;
	readonly text: string;
}

// The displayed message and the parsed agent prompt are serialized separately.
// Keep the routing prefix in the former, and use the same parser as chat dispatch.
function snapshot(request: IChatRequestModel): QuestionSnapshot | undefined {
	const { session: { sessionResource }, id, message } = request;
	if (!LocalChatSessionUri.isLocalSession(sessionResource) || !id || request.isSystemInitiated || request.attempt
		|| request.confirmation || request.shouldBeRemovedOnSend || request.shouldBeBlocked.get()
		|| !message.text?.isWellFormed() || message.parts.some(part => typeof part.promptText !== 'string'
			|| part.kind === ChatRequestAgentSubcommandPart.Kind
			|| part.kind === ChatRequestAgentPart.Kind && (!(part instanceof ChatRequestAgentPart) || part.agent.id !== 'ai-studio.chat'))) { return; }
	const text = getPromptText(message).message;
	if (!text || !text.isWellFormed()) { return; }
	return { session: sessionResource.toString(), id, display: message.text, text };
}

async function version(value: QuestionSnapshot, selection?: StudioSlashSelection): Promise<string> {
	const { session, id, display, text } = value;
	const bytes = new TextEncoder().encode(JSON.stringify(selection
		? ['studio-slash-question-v1', session, id, display, text, selection.source, selection.name, selection.versions[0]]
		: ['studio-question-v1', session, id, display, text]));
	try {
		const digest = await crypto.subtle.digest('SHA-256', bytes);
		return encodeHex(VSBuffer.wrap(new Uint8Array(digest)));
	} finally {
		bytes.fill(0);
	}
}

interface CommandExpansion {
	readonly repository: string;
	readonly root: string;
	readonly profile: string;
	readonly selection: StudioSlashSelection;
	readonly instruction: string;
}

/** Only the version goes into the receipt. The recorder independently checks
 * the whole assembled user message at the actual serialization boundary. */
export async function captureQuestion(request: IChatRequestModel | undefined, sent: string, expansion?: CommandExpansion):
	Promise<{ text: string; version: string; slash?: SlashInput } | undefined> {
	const value = request && snapshot(request);
	if (!value || value.text !== sent) { return; }
	if (expansion) {
		const { root, repository, profile, instruction } = expansion;
		const selection = readSlashSelection(expansion.selection);
		const input = parseSlashInput(sent);
		if (!selection || selection.versions.length !== 1 || !input || selection.name !== input.name
			|| (input.source && selection.source !== input.source) || !instruction.trim() || !instruction.isWellFormed()
			|| !root || (selection.source === 'user' && !profile)) { return; }
		const question = await version(value, selection);
		return { text: instruction, version: question, slash: await slashInput(repository, question, root, profile, selection.source, instruction) };
	}
	return { text: sent, version: await version(value) };
}

export type QuestionCheck = () => 'same' | 'different' | 'unknown';

/** Capture synchronously before any I/O. Recheck both forms after each await,
 * including when expanding an earlier result. Old turns have no such claim. */
export async function checkQuestion(request: IChatRequestModel, record: InputRecord | undefined): Promise<QuestionCheck | undefined> {
	const expected = submittedQuestion(record);
	if (!expected) { return; }
	const attempt = record?.question?.attempt;
	try {
		const original = snapshot(request);
		if (!original) { return () => 'unknown'; }
		const selection = () => request.response?.result?.metadata?.studioSlash;
		const slash = record?.question?.v === 2 ? record.question.slash : undefined;
		const marker = readSlashSelection(selection());
		// An invalid command marker must not be mistaken for an ordinary turn
		// simply because the selection parser returned undefined.
		const matchesSelection = () => slash ? equals(marker, readSlashSelection(selection())) : selection() === undefined;
		if (slash ? !marker || marker.versions.length !== 1 || marker.source !== slash.origin : !matchesSelection()) { return () => 'unknown'; }
		if (await version(original, marker) !== expected) { return () => 'different'; }
		return () => {
			try {
				const response = request.response;
				if (!response?.isComplete || response.isCanceled || response.requestId !== request.id || response.shouldBeRemovedOnSend
					|| (response.agent && response.agent.id !== 'ai-studio.chat') || response.result?.errorDetails?.responseIsFiltered
					|| response.result?.metadata?.studioInput !== record || record?.question?.attempt !== attempt
					|| submittedQuestion(record) !== expected || !matchesSelection()) { return 'unknown'; }
				const now = snapshot(request);
				if (!now || now.id !== original.id || now.session !== original.session) { return 'unknown'; }
				return now.text === original.text && now.display === original.display ? 'same' : 'different';
			} catch { return 'unknown'; }
		};
	} catch { return () => 'unknown'; }
}
