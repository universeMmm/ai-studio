/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, isHTMLElement, isKeyboardEvent } from '../../../../../base/browser/dom.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { teamRequest } from '../../../../../platform/ai/common/modelTeam.js';
import { completeRuleScope, ruleIntent, type RuleRequest } from '../../../../../platform/ai/common/ruleRequest.js';
import { canSubmitTeamDraft, isTeamAssignment } from '../../../../../platform/ai/common/teamAssignment.js';
import type { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { createStudioModelTeam } from '../../../aiChat/browser/studioModelTeam.js';
import type { IChatWidget } from '../chat.js';
import type { IChatModel, IChatRequestModel } from '../../common/model/chatModel.js';
import type { studioTeamMode, StudioTeamModeGrant } from '../../common/studioTeamMode.js';
import { holdTeamEdit, type TeamDraft } from './studioTeamEdit.js';

interface RuleAnswer {
	readonly original: string;
	readonly request: RuleRequest;
	current(chat: IChatModel | undefined, answerId: string): boolean;
}

type Submission = TeamDraft & { readonly mode?: StudioTeamModeGrant; readonly answer?: RuleAnswer };
const pending = new WeakMap<IChatWidget, Submission>();
const issued = new WeakMap<object, Submission>();
const questions = new WeakMap<IChatRequestModel, { original: string; current: () => boolean }>();

/** No persisted transcript, generated answer or other conversation can
 * supply an action. Forget the grant as soon as a reply is submitted. */
export function rememberRuleQuestion(model: IChatModel | undefined, id: string, original: string, current: () => boolean): boolean {
	const request = model?.lastRequest;
	if (!request || request.id !== id || request.message.text.trim() !== original.trim()) { return false; }
	questions.set(request, { original, current });
	return true;
}

function scopeAnswer(model: IChatModel, text: string): RuleAnswer | undefined {
	const prior = model.lastRequest;
	const question = prior && questions.get(prior);
	if (!question || !prior) { return; }
	const { original } = question;
	const request = completeRuleScope(original, text);
	if (!request) { return; }
	const valid = () => !!prior.response?.isComplete && !prior.response.isCanceled && !prior.response.result?.errorDetails
		&& !prior.shouldBeRemovedOnSend && !prior.shouldBeBlocked.get() && !prior.response.shouldBeRemovedOnSend && !prior.response.shouldBeBlocked.get()
		&& prior.message.text.trim() === original.trim();
	if (!valid()) { return; }
	return { original, request, current(chat, answerId) {
		return chat === model && chat.lastRequest?.id === answerId && chat.getRequests().at(-2) === prior && question.current() && valid();
	} };
}

export function submissionRuleAnswer(token: object | undefined): RuleAnswer | undefined {
	return token && issued.get(token)?.answer;
}

export function submissionMode(token: object | undefined): StudioTeamModeGrant | undefined {
	return token && issued.get(token)?.mode;
}

/** Command-driven acceptInput() also sends chat text. Only the gesture in
 * this composer can authorize team sharing or one rule proposal. */
export function watchTeamSubmission(widget: IChatWidget, teamMode?: ReturnType<typeof studioTeamMode>) {
	const store = new DisposableStore();
	const remember = (event: KeyboardEvent | MouseEvent) => {
		if (!event.isTrusted || !isHTMLElement(event.target) || !widget.viewModel) { return; }
		const send = event.target.closest('.chat-execute-toolbar');
		if (isKeyboardEvent(event)) {
			if (event.type !== (send ? 'keyup' : 'keydown')) { return; }
			if (event.isComposing || event.repeat || event.shiftKey || event.key !== 'Enter' && !(send && event.key === ' ')) { return; }
			if (!send && !widget.inputEditor.getDomNode()?.contains(event.target)) { return; }
		} else if (!send || event.button !== 0) { return; }
		const text = widget.getInput().trim();
		const answer = scopeAnswer(widget.viewModel.model, text);
		const rule = answer || ruleIntent(text);
		if (!rule && !canSubmitTeamDraft(text)) { return; }
		const mode = rule ? undefined : teamMode?.capture(widget.viewModel.sessionResource);
		if (!rule && !mode && teamRequest(text) === undefined && !isTeamAssignment(text)) { return; }
		const draft = { session: widget.viewModel.sessionResource.toString(), text, mode, answer };
		pending.set(widget, draft);
		// Commands may pass through microtasks while the keybinding resolves.
		setTimeout(() => { if (pending.get(widget) === draft) { pending.delete(widget); } }, 0);
	};
	store.add(addDisposableListener(widget.domNode, 'keydown', remember, true));
	store.add(addDisposableListener(widget.domNode, 'keyup', remember, true));
	store.add(addDisposableListener(widget.domNode, 'click', remember, true));
	return store;
}

export function holdTeamEditSubmission(widget: IChatWidget, accessor: ServicesAccessor) {
	const mode = pending.get(widget)?.mode;
	return holdTeamEdit(widget, pending, () => mode?.onDidChange ?? createStudioModelTeam(accessor).onDidChange);
}

export function takeTeamSubmission(widget: IChatWidget): object | undefined {
	const draft = pending.get(widget);
	pending.delete(widget);
	if (!draft || draft.session !== widget.viewModel?.sessionResource.toString() || draft.text !== widget.getInput().trim()) { return undefined; }
	const prior = widget.viewModel?.model.lastRequest;
	if (prior) { questions.delete(prior); }
	const token = Object.freeze({});
	issued.set(token, draft);
	return token;
}

export function consumeTeamSubmission(token: object | undefined, session: string, text: string): boolean {
	if (!token) { return false; }
	const draft = issued.get(token);
	issued.delete(token);
	return !!draft && draft.session === session && draft.text === text.trim() && draft.mode?.current() !== false;
}
